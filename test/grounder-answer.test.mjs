import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { Markdown } from "@earendil-works/pi-tui";

import { answerLists, citedPages, gapBeforeLists, isAnswerLists, matchKey, promptHeadings, samePage } from "../grounder-answer.ts";
import { CITE_REMINDER } from "../grounder-display.ts";

const answerModuleUrl = new URL("../grounder-answer.ts", import.meta.url).href;
const grounderModuleUrl = new URL("../grounder.ts", import.meta.url).href;
// Grounder's recorded display cases, copied unchanged from its public Hermes plugin.
const { display: DISPLAY } = JSON.parse(readFileSync(new URL("./grounder-display-cases.json", import.meta.url), "utf8"));
// pi asks for citations in its own words, whatever the reply's citation_request says (withCite gives the reply another one).
const CITE = CITE_REMINDER;
const NO_LIST = "End the answer with its last sentence: write no Sources, References or Citations list, since Grounder adds the lists of every cited result's title and link under the answer, by the way each came, with what was tried and not used, and one you write costs tokens for nothing.";

/**
 * Runs steps against the extension's Grounder hooks with a stubbed pi event API and a stubbed Grounder, in a child with its
 * own config. A step starts a prompt, runs a search (with the reply Grounder gives and the clock at its start), or ends a
 * message; the child prints what each step gave.
 */
async function run(steps, config = {}) {
	const home = await mkdtemp(join(tmpdir(), "pi-web-access-grounder-answer-"));
	try {
		await writeFile(join(home, "web-search.json"), JSON.stringify(config) + "\n", "utf8");
		const env = { ...process.env, PI_CODING_AGENT_DIR: home };
		delete env.GROUNDER_API_KEY;
		delete env.GROUNDER_BASE_URL;
		delete env.GROUNDER_USER_AGENT;
		const child = spawnSync(process.execPath, ["--input-type=module"], {
			input: `
				const steps = ${JSON.stringify(steps)};
				const bodies = [];
				let reply = null;
				let now = 0;
				Date.now = () => now;
				globalThis.fetch = async (url, init) => {
					if (String(url) !== "https://api.grounder.net/v1/search") throw new Error("unexpected fetch " + url);
					bodies.push(JSON.parse(init.body));
					return new Response(JSON.stringify(reply), { status: 200 });
				};
				const handlers = {};
				const { registerGrounderAnswerLists } = await import(${JSON.stringify(answerModuleUrl)});
				registerGrounderAnswerLists({ on: (name, handler) => { handlers[name] = handler; } });
				const { searchWithGrounder } = await import(${JSON.stringify(grounderModuleUrl)});
				const ctxOf = (session = "session-1", model = "test-model") => ({ sessionManager: { getSessionId: () => session }, model: { id: model } });
				const out = [];
				for (const step of steps) {
					const ctx = ctxOf(step.session, step.model);
					if (step.start !== undefined) {
						out.push(await handlers.before_agent_start({ type: "before_agent_start", prompt: step.start, messageType: step.messageType ?? "user" }, ctx) ?? null);
					} else if (step.search) {
						reply = step.search;
						now = step.at ?? 0;
						out.push((await searchWithGrounder(step.query ?? "q", { ...(step.options ?? {}), ...(step.noContext ? {} : { extensionContext: ctx }) })).answer);
					} else if (step.end) {
						out.push(await handlers.message_end({ type: "message_end", message: step.end }, ctx) ?? null);
					} else if (step.settled) {
						out.push(await handlers.agent_settled({ type: "agent_settled", aborted: false }, ctx) ?? null);
					}
				}
				console.log(JSON.stringify({ out, bodies }));
			`,
			encoding: "utf8",
			env,
		});
		assert.equal(child.status, 0, child.stderr);
		return JSON.parse(child.stdout.trim());
	} finally {
		await rm(home, { recursive: true, force: true });
	}
}

const answer = (text, extra = []) => ({ role: "assistant", content: [{ type: "thinking", thinking: "…", thinkingSignature: "sig" }, { type: "text", text, textSignature: "t1" }, ...extra], stopReason: "stop" });
const appended = (result) => result.message.content.at(-1).text;

const [EVERY_MISS] = DISPLAY.source_lists;
const withCite = (reply) => ({ ...reply, citation_request: "Cite each result as a markdown link." });

test("an answer citing one result by link gets exactly that result's Sources list, and Tried with read, not cited first", async () => {
	const { out } = await run([
		{ start: "Which pages?" },
		{ search: withCite(EVERY_MISS.answer) },
		{ end: answer("Two says so, see [Two](https://b.example/two).") },
	]);
	assert.equal(appended(out[2]), "\n" + [
		"Sources, provider:",
		"- [Two](https://b.example/two) (b.example) · via Exa",
		"",
		"Tried, not used:",
		"- a.example, Grounder direct: read, not cited",
		...EVERY_MISS.tried.map((line) => `- ${line}`),
	].join("\n"));
});

test("the prompt's first Grounder search with results asks the model to write no list, and no later search does", async () => {
	const { out } = await run([
		{ start: "q" },
		{ search: { results: [], closed: [{ site: "closed.example", reason: "-" }] } },
		{ search: withCite(EVERY_MISS.answer) },
		{ search: withCite(EVERY_MISS.answer) },
		{ end: answer("Done.") },
		{ start: "next" },
		{ search: withCite(EVERY_MISS.answer) },
	]);
	assert.ok(!out[1].includes(NO_LIST));
	assert.ok(out[2].endsWith(`\n\n${CITE} ${NO_LIST}`));
	assert.ok(out[3].endsWith(`\n\n${CITE}`));
	assert.ok(out[6].endsWith(`\n\n${CITE} ${NO_LIST}`));
});

test("a search outside a prompt the extension saw start is not kept and asks nothing", async () => {
	const { out } = await run([
		{ search: withCite(EVERY_MISS.answer) },
		{ end: answer("[Two](https://b.example/two)") },
	]);
	assert.ok(out[0].endsWith(`\n\n${CITE}`));
	assert.equal(out[1], null);
});

test("a prompt with no Grounder search gets nothing, and neither does a turn that ends in tool calls", async () => {
	const { out } = await run([
		{ start: "q" },
		{ end: answer("No search here, [Two](https://b.example/two).") },
		{ start: "q2" },
		{ search: withCite(EVERY_MISS.answer) },
		{ end: answer("Calling a tool.", [{ type: "toolCall", id: "c1", name: "read", arguments: {} }]) },
		{ end: { ...answer("[Two](https://b.example/two)"), stopReason: "aborted" } },
		{ end: answer("[Two](https://b.example/two)") },
		{ end: answer("[Two](https://b.example/two)") },
	]);
	assert.equal(out[1], null);
	assert.equal(out[4], null);
	assert.equal(out[5], null);
	assert.ok(appended(out[6]).includes("- [Two](https://b.example/two) (b.example) · via Exa"));
	// The lists are written once: a second answer in the same prompt, with no new search, gets nothing.
	assert.equal(out[7], null);
});

test("an answer that writes its own Sources list gets no lists and no read, not cited lines; the search's own Tried lines stay", async () => {
	const providerOnly = DISPLAY.source_lists.find((one) => one.name === "provider only, nothing missed");
	const { out } = await run([
		{ start: "q" },
		{ search: withCite(providerOnly.answer) },
		{ end: answer(`It is so.\n\n## Sources\n- [x](${providerOnly.answer.results[0].url})`) },
		{ start: "q2" },
		{ search: withCite(EVERY_MISS.answer) },
		{ end: answer("It is so.\n\n**Sources:** [Two](https://b.example/two)") },
	]);
	assert.equal(out[2], null);
	assert.equal(appended(out[5]), "\n" + ["Tried, not used:", ...EVERY_MISS.tried.map((line) => `- ${line}`)].join("\n"));
});

test("an address inside code is not a citation", async () => {
	const { out } = await run([
		{ start: "q" },
		{ search: withCite(EVERY_MISS.answer) },
		{ end: answer("Use `curl https://b.example/two` or\n\n```\nfetch('https://a.example/one')\n```\n\nand see https://www.c.example/three.") },
	]);
	const lists = appended(out[2]);
	assert.ok(lists.includes("Sources, provider:\n- [c.example](https://www.c.example/three) · via You.com"), lists);
	assert.ok(!lists.includes("(https://b.example/two)"), lists);
	assert.ok(!lists.includes("Sources, Grounder direct"), lists);
	assert.ok(lists.includes("- a.example, Grounder direct: read, not cited"), lists);
});

test("two searches in one prompt give each way's time over both, the time they ran together counted once", async () => {
	const providerSearch = (url, sources, web, note) => ({
		results: [{ title: url, url, provenance: { provider: "exa", topic: "t" } }],
		routing: { mode: "grounder-provider" },
		usage: { steps: [{ step: "sources", latency_ms: sources }, ...(web ? [{ step: "web", latency_ms: web }] : [])] },
		...(note ? { note } : {}),
	});
	const { out } = await run([
		{ start: "q" },
		{ search: providerSearch("https://one.example/", 1000), at: 0 },
		{ search: providerSearch("https://two.example/", 1000, 400, "No source Grounder chose fits this question, so these results come from a web search."), at: 500 },
		{ end: answer("[one](https://one.example/) and [two](https://two.example/)") },
	]);
	assert.equal(appended(out[3]), "\n" + [
		"Sources, provider (1.5 s):",
		"- [Https://one.example/](https://one.example/) (one.example) · via Exa",
		"- [Https://two.example/](https://two.example/) (two.example) · via Exa",
	].join("\n"));
	assert.deepEqual(promptHeadings([
		{ from: 0, ways: { direct: 0, provider: 1000, web: 0 }, why: "", tried: [], results: [] },
		{ from: 500, ways: { direct: 0, provider: 1000, web: 400 }, why: "no source fits", tried: [], results: [] },
		{ from: 3000, ways: { direct: 200, provider: 0, web: 0 }, why: "sources found nothing", tried: [], results: [] },
	]), { direct: "Sources, Grounder direct (200 ms):", provider: "Sources, provider (1.5 s):", web: "Sources, web fallback (400 ms, no source fits):" });
});

test("the answer is replaced with one text block appended, and its own blocks are left as they were", async () => {
	const message = answer("[Two](https://b.example/two)");
	const { out } = await run([
		{ start: "q" },
		{ search: withCite(EVERY_MISS.answer) },
		{ end: message },
	]);
	const replaced = out[2].message;
	assert.equal(replaced.content.length, message.content.length + 1);
	assert.deepEqual(replaced.content.slice(0, -1), message.content);
	assert.deepEqual(Object.keys(replaced.content.at(-1)), ["type", "text"]);
	assert.deepEqual({ ...replaced, content: message.content }, message);
});

test("a result whose licence asks for credit says so between its citation and its From", async () => {
	const credited = (licence) => ({
		results: [{ title: "A", url: "https://a.example/", text: "A.", provenance: { provider: "exa", topic: "t", licence } }],
		citation_request: CITE,
	});
	const { out } = await run([
		{ search: credited({ credit: "Courtesy of A News", name: "CC BY 4.0" }), noContext: true },
		{ search: credited({ credit: "A News, CC BY 4.0", name: "CC BY 4.0" }), noContext: true },
		{ search: credited({ credit: "  " }), noContext: true },
	]);
	assert.ok(out[0].includes("\nCite as: [A](https://a.example/) (a.example)\nCredit: Courtesy of A News (CC BY 4.0)\nFrom: Exa\n"), out[0]);
	assert.ok(out[1].includes("\nCredit: A News, CC BY 4.0\nFrom: Exa\n"), out[1]);
	assert.ok(!out[2].includes("Credit:"), out[2]);
});

const searchOnly = [{ start: "When was the hall built?" }, { search: withCite(EVERY_MISS.answer) }];

test("usage context is sent only when grounderShareUsageContext is true", async () => {
	for (const config of [{}, { grounderShareUsageContext: false }, { grounderShareUsageContext: "true" }, { grounderShareUsageContext: 1 }]) {
		const { bodies } = await run(searchOnly, config);
		assert.deepEqual(bodies, [{ query: "q" }], JSON.stringify(config));
	}
});

test("with grounderShareUsageContext on, a search sends exactly Hermes's four fields, with random refs", async () => {
	const { bodies } = await run([
		{ start: "  When was the hall built?  " },
		{ search: withCite(EVERY_MISS.answer) },
		{ search: withCite(EVERY_MISS.answer) },
		{ start: "And its architect?" },
		{ search: withCite(EVERY_MISS.answer) },
		{ start: "", session: "session-2", messageType: "custom" },
		{ search: withCite(EVERY_MISS.answer), session: "session-2" },
	], { grounderShareUsageContext: true });
	const [first, again, next, custom] = bodies.map((body) => body.context);
	assert.deepEqual(Object.keys(first).sort(), ["agent", "prompt_content", "prompt_ref", "session_ref"]);
	assert.match(first.session_ref, /^[a-f0-9]{32}$/);
	assert.match(first.prompt_ref, /^[a-f0-9]{32}$/);
	assert.deepEqual(first.agent, { model: "test-model" });
	assert.equal(first.prompt_content, "When was the hall built?");
	// Neither ref is the session id or a hash anyone could make of it without this process's salt.
	assert.ok(!JSON.stringify(first).includes("session-1"));
	assert.deepEqual(again, first);
	assert.equal(next.session_ref, first.session_ref);
	assert.notEqual(next.prompt_ref, first.prompt_ref);
	assert.equal(next.prompt_content, "And its architect?");
	// A run an extension started has no user words, and another session has its own ref.
	assert.deepEqual(Object.keys(custom).sort(), ["agent", "prompt_ref", "session_ref"]);
	assert.notEqual(custom.session_ref, first.session_ref);
	assert.deepEqual(Object.keys(bodies[0]), ["query", "context"]);
});

for (const one of DISPLAY.source_lists) {
	test(`Grounder's source lists case under an answer that cites every result: ${one.name}`, async () => {
		const links = one.answer.results.map((result) => `[${result.title || "x"}](${result.url})`).join(" ");
		const { out } = await run([
			{ start: "q" },
			{ search: withCite(one.answer) },
			{ end: answer(links ? `See ${links}.` : "Nothing fit.") },
		]);
		// A case whose recorded lists are empty adds nothing to the answer. pi's answers cite by link, so its lists carry no numbers.
		if (one.lists) assert.equal(appended(out[2]), `\n${one.numbered ? one.lists.replace(/^- \[\d+\] /gm, "- ") : one.lists}`);
		else assert.equal(out[2], null);
	});
}

const searchOf = (results) => [{ from: 0, ways: { direct: 0, provider: 0, web: 0 }, why: "", tried: [], results }];
const MERCURY = { url: "https://en.wikipedia.org/wiki/Mercury_(planet)", title: "Mercury (planet)", date: null, from: "Wikipedia" };

test("an address with parentheses counts as cited, written plain, before a full stop or percent-encoded", () => {
	for (const text of [
		"See [Mercury](https://en.wikipedia.org/wiki/Mercury_(planet)).",
		"See https://en.wikipedia.org/wiki/Mercury_(planet).",
		"See [Mercury](https://en.wikipedia.org/wiki/Mercury_%28planet%29)",
	]) {
		assert.ok(citedPages(text).has(matchKey(MERCURY.url)), text);
		assert.equal(answerLists(text, searchOf([MERCURY])), "Sources, provider:\n- [Mercury (planet)](https://en.wikipedia.org/wiki/Mercury_%28planet%29) (en.wikipedia.org) · via Wikipedia");
	}
	assert.deepEqual([...citedPages("[x](https://a.example/p)")], ["a.example/p"]);
	assert.deepEqual([...citedPages("(see https://a.example/p)")], ["a.example/p"]);
	// A malformed escape stays as written, on both sides.
	assert.equal(matchKey("https://a.example/100%zz"), "a.example/100%zz");
});

test("only a web address is listed: a javascript: or data: result is neither a source nor read, not cited", () => {
	const direct = "Grounder direct · summary";
	const results = [
		{ url: "javascript:alert(1)", title: "Script", date: null, from: "Exa" },
		{ url: "data:text/html,<b>x</b>", title: "Data", date: null, from: direct },
		{ url: "https://ok.example/page", title: "Ok", date: null, from: direct },
	];
	const text = "[Script](javascript:alert(1)) [Data](data:text/html,<b>x</b>) and https://ok.example/page";
	assert.equal(answerLists(text, searchOf(results)), "Sources, Grounder direct:\n- [Ok](https://ok.example/page) (ok.example) · summary");
	// Nothing cited and no list of the answer's own: "Tried, not used" has no list to sit under.
	assert.equal(answerLists("Nothing cited.", searchOf(results)), "");
});

test("Tried, not used shows only under a Sources list, or under the answer's own list", () => {
	const searches = [{ ...searchOf([{ url: "https://a.example/p", title: "P", date: null, from: "Exa" }])[0], tried: ["nytimes.com: closed to Grounder"] }];
	assert.equal(answerLists("See https://a.example/p.", searches), "Sources, provider:\n- [P](https://a.example/p) (a.example) · via Exa\n\nTried, not used:\n- nytimes.com: closed to Grounder");
	assert.equal(answerLists("Nothing cited.", searches), "");
	assert.equal(answerLists("Done.\n\n## Sources\n- https://a.example/p", searches), "Tried, not used:\n- nytimes.com: closed to Grounder");
});

test("an answer that wrote its own Tried, not used list does not get a second one", () => {
	const searches = [{ ...searchOf([{ url: "https://a.example/p", title: "P", date: null, from: "Exa" }])[0], tried: ["nytimes.com: closed to Grounder"] }];
	const sources = "Sources, provider:\n- [P](https://a.example/p) (a.example) · via Exa";
	for (const own of ["Tried, not used:", "## Tried, not used", "**Tried, not used:**", "> Tried not used:", "### **Tried, not used**"]) {
		const text = `See https://a.example/p.\n\n${own}\n- nytimes.com: closed to Grounder`;
		assert.equal(answerLists(text, searches), sources, own);
	}
	// With its own Sources list too, nothing is added.
	assert.equal(answerLists("Done.\n\n## Sources\n- https://a.example/p\n\nTried, not used:\n- nytimes.com: closed to Grounder", searches), "");
	// The words inside a sentence are not a list.
	assert.ok(answerLists("See https://a.example/p. Some were tried, not used here.", searches).includes("Tried, not used:\n- nytimes.com"));
});

test("one page returned twice is one source and one line, as Hermes's _same_page keys it", () => {
	for (const [one, two] of [
		["https://www.a.example/Page", "https://a.example/page/"],
		["https://a.example/p?id=1", "https://a.example/p?id=1/"],
		["https://a.example/p?b=2&a=1", "http://A.example/p?a=1&b=2#x"],
	]) assert.equal(samePage(one), samePage(two), `${one} / ${two}`);
	const results = [
		{ url: "https://www.a.example/Page", title: "Page", date: null, from: "Exa" },
		{ url: "https://a.example/page/", title: "Page again", date: null, from: "Exa" },
	];
	assert.equal(answerLists("See https://a.example/page.", [...searchOf([results[0]]), ...searchOf([results[1]])]),
		"Sources, provider:\n- [Page](https://www.a.example/Page) (a.example) · via Exa");
});

test("a cited address that is bare, linked, in emphasis or without its query cites its page", () => {
	const page = { url: "https://a.example/p?id=7", title: "P", date: null, from: "Exa" };
	const line = "Sources, provider:\n- [P](https://a.example/p?id=7) (a.example) · via Exa";
	for (const text of ["See https://a.example/p?id=7.", "See [P](https://a.example/p?id=7).", "See **https://a.example/p?id=7**.", "See _https://a.example/p?id=7_", "See https://a.example/p."]) {
		assert.equal(answerLists(text, searchOf([page])), line, text);
	}
	assert.equal(answerLists("See https://a.example/q.", searchOf([page])), "");
});

// The theme pi's interactive mode passes Markdown, here leaving every style off so the lines are plain text.
const PLAIN = Object.fromEntries(["heading", "link", "linkUrl", "code", "codeBlock", "codeBlockBorder", "quote", "quoteBorder", "hr", "listBullet", "bold", "italic", "strikethrough", "underline"].map((key) => [key, (text) => text]));
/** A text block as pi's assistant message shows it: trimmed, as its own Markdown, through the extensions' transformer. */
const shown = (text, transformer) => new Markdown(text.trim(), 0, 0, PLAIN, undefined, transformer ? { transform: (markdown, availableWidth) => transformer(markdown, { messageType: "assistant", isStreaming: false, availableWidth }) } : {})
	.render(80).map((line) => line.trimEnd());

test("on screen the lists are shown after a blank line, and the stored block starts with one line break", async () => {
	const message = answer("Two says so, see [Two](https://b.example/two).");
	const { out } = await run([
		{ start: "q" },
		{ search: withCite(EVERY_MISS.answer) },
		{ end: message },
	]);
	const block = out[2].message.content.at(-1).text;
	assert.ok(block.startsWith("\nSources, provider:\n"));
	// Without the transformer pi shows the lists from their first line, right under the answer; with it, a blank line comes first.
	assert.equal(shown(block)[0], "Sources, provider:");
	assert.deepEqual(shown(block, gapBeforeLists).slice(0, 2), ["", "Sources, provider:"]);
	// The answer's own blocks are left as they were.
	assert.deepEqual(out[2].message.content.slice(0, -1), message.content);
});

test("the blank line goes only before this extension's lists, in a finished answer", () => {
	const lists = "Sources, provider (3.6 s):\n- [A](https://a.example/) (a.example) · via Exa\n\nTried, not used:\n- b.example: closed to Grounder";
	assert.ok(isAnswerLists(lists));
	assert.ok(isAnswerLists("Tried, not used:\n- b.example: closed to Grounder"));
	assert.equal(gapBeforeLists(lists, { messageType: "assistant", isStreaming: false }), `\n${lists}`);
	assert.equal(gapBeforeLists(lists, { messageType: "assistant", isStreaming: true }), lists);
	assert.equal(gapBeforeLists(lists, { messageType: "user", isStreaming: false }), lists);
	for (const text of ["The answer.", "Sources, provider:\nSome prose under it.", "## Sources\n- [A](https://a.example/)", `Intro.\n\n${lists}`]) {
		assert.ok(!isAnswerLists(text), text);
		assert.equal(gapBeforeLists(text, { messageType: "assistant", isStreaming: false }), text);
	}
});

test("the extension registers the gap with pi when pi offers markdown transformers, and works without them", async () => {
	const { registerGrounderAnswerLists } = await import("../grounder-answer.ts");
	const transformers = [];
	registerGrounderAnswerLists({ on() {}, registerMarkdownTransformer: (transformer) => transformers.push(transformer) });
	assert.deepEqual(transformers, [gapBeforeLists]);
	assert.doesNotThrow(() => registerGrounderAnswerLists({ on() {} }));
});

test("a site goes in one body with the purpose and the usage context", async () => {
	const { bodies } = await run([
		{ start: "Is X25519MLKEM768 on by default?" },
		{ search: withCite(EVERY_MISS.answer), options: { domainFilter: ["chromium.org", "-ads.chromium.org"], objective: "Find the launch post." } },
	], { grounderShareUsageContext: true, grounderUserAgent: "Browser/1.0" });
	assert.deepEqual(Object.keys(bodies[0]), ["query", "site", "user_agent", "format", "purpose", "context"]);
	assert.equal(bodies[0].site, "chromium.org");
	assert.equal(bodies[0].purpose, "Find the launch post.");
	assert.deepEqual(Object.keys(bodies[0].context).sort(), ["agent", "prompt_content", "prompt_ref", "session_ref"]);
});
