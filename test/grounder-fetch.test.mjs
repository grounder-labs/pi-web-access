import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const extractUrl = new URL("../extract.ts", import.meta.url).href;

const SEARCH = "https://api.grounder.net/v1/search";
const SETTINGS = "https://api.grounder.net/v1/search/settings";
const PAGE = "https://example.com/guide";
const BROWSER = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15";
const JINA = `https://r.jina.ai/${PAGE}`;
const ALLOWED = { fetchRouting: { providers: ["grounder", "jina"], allowRemoteHostedProviders: true } };

// A read of named pages, in the shape of Grounder's SearchResponse (`results`, `direct`, `unread`), with made-up addresses.
function readOf(pages) {
	return {
		query: "q",
		results: pages.filter(page => page.text !== undefined).map((page, index) => ({
			id: page.resultUrl ?? page.url,
			url: page.resultUrl ?? page.url,
			domain: "example.com",
			canonical_url: page.canonical ?? (page.resultUrl ?? page.url).replace(/^https?:\/\//, "").replace(/^www\./, ""),
			title: page.title ?? "Guide",
			text: page.text,
			score: 1,
			rank: index + 1,
			fetched: { at: "2026-12-03T00:00:00Z", live: true },
		})),
		direct: {
			via: "request",
			format: "full-page",
			user_agent_from: "request",
			reader: "hosted",
			pages: pages.map(page => ({
				url: page.url,
				final_url: page.finalUrl ?? null,
				status: page.text === undefined ? "not_read" : "read",
				reason: page.reason ?? null,
				title: page.title ?? null,
			})),
		},
		...(pages.some(page => page.unread) ? { unread: pages.filter(page => page.unread).map(page => ({ url: page.url, reason: page.unread })) } : {}),
	};
}

const READ = readOf([{ url: PAGE, title: "Guide", text: "Step one.\n\nStep two." }]);
const NEXT = "Markdown Content:\n# Next Provider\n\n" + "This page was fetched by the next provider in the route. ".repeat(12);

/**
 * Runs `script` in a child with `config` as web-search.json and a stubbed fetch: Grounder's search address answers
 * `read` (a body, or a map from the asked address to a body), the settings address answers `settings`, Jina Reader answers
 * as the next provider, and every page itself answers 403. pi-web-access fetches a remote page directly before any hosted
 * provider, so a hosted provider such as Grounder runs only once that direct fetch has failed.
 */
async function run(config, script, { env = {}, read = READ, settings = null, status = 200, page = null } = {}) {
	const root = await mkdtemp(join(tmpdir(), "pi-grounder-fetch-"));
	try {
		await writeFile(join(root, "web-search.json"), JSON.stringify(config) + "\n", "utf8");
		const childEnv = { ...process.env, PI_CODING_AGENT_DIR: root, HOME: root, USERPROFILE: root };
		for (const key of Object.keys(childEnv)) {
			if (/_API_KEY$|_BASE_URL$|^GROUNDER_|^JINA_|^EXA_/.test(key)) delete childEnv[key];
		}
		Object.assign(childEnv, env);
		const child = spawnSync(process.execPath, ["--input-type=module"], {
			input: `
				const calls = [];
				const read = ${JSON.stringify(read)};
				globalThis.fetch = async (input, init = {}) => {
					const url = String(input instanceof Request ? input.url : input);
					const headers = Object.fromEntries(new Headers(init.headers));
					calls.push({ url, method: init.method ?? "GET", headers, body: init.body ?? null });
					if (url === ${JSON.stringify(SEARCH)}) {
						const asked = JSON.parse(init.body).urls?.[0];
						const reply = read && !read.results && asked in read ? read[asked] : read;
						return new Response(JSON.stringify(reply), { status: ${status} });
					}
					if (url === ${JSON.stringify(SETTINGS)}) return new Response(JSON.stringify(${JSON.stringify(settings)}), { status: 200 });
					if (url.startsWith("https://r.jina.ai/")) return new Response(${JSON.stringify(NEXT)}, { status: 200 });
					const page = ${JSON.stringify(page)};
					if (page) return new Response("<html><body>" + "a".repeat(page.bytes) + "</body></html>", { status: 200, headers: { "content-type": page.type } });
					return new Response("blocked", { status: 403 });
				};
				const lookup = async () => [{ address: "93.184.216.34", family: 4 }];
				const { extractContent, fetchAllContent } = await import(${JSON.stringify(extractUrl)});
				const out = await (async () => { ${script} })();
				console.log(JSON.stringify({ out, calls }));
			`,
			encoding: "utf8",
			env: childEnv,
			maxBuffer: 4 * 1024 * 1024,
		});
		assert.equal(child.status, 0, child.stderr);
		return JSON.parse(child.stdout.trim().split("\n").at(-1));
	} finally {
		await rm(root, { recursive: true, force: true });
	}
}

const grounderCalls = calls => calls.filter(call => call.url.startsWith("https://api.grounder.net/"));
const fetchPage = `return await extractContent(${JSON.stringify(PAGE)}, undefined, { lookup });`;

test("Grounder is never called without the fetchRouting opt-in", async () => {
	for (const config of [
		{ grounderUserAgent: BROWSER },
		{ grounderUserAgent: BROWSER, fetchRouting: { providers: ["grounder", "jina"] } },
		{ grounderUserAgent: BROWSER, fetchRouting: { allowRemoteHostedProviders: true } },
	]) {
		const { calls } = await run(config, fetchPage);
		assert.deepEqual(grounderCalls(calls), [], JSON.stringify(config));
	}
});

test("a listed and allowed Grounder reads one page with exactly the question, the page, the user agent and the format", async () => {
	const { out, calls } = await run({ ...ALLOWED, grounderUserAgent: BROWSER }, fetchPage);
	assert.deepEqual(grounderCalls(calls).map(call => call.url), [SEARCH]);
	const [call] = grounderCalls(calls);
	assert.equal(call.method, "POST");
	assert.equal(call.body, JSON.stringify({ query: `What does ${PAGE} say?`, urls: [PAGE], user_agent: BROWSER, format: "full-page" }));
	assert.equal(call.headers["user-agent"], "pi-web-access");
	assert.equal(call.headers.authorization, undefined);
	assert.deepEqual(out, { url: PAGE, title: "Guide", content: "Step one.\n\nStep two.", error: null });
	// The direct fetch runs first and fails; Grounder reads the page, and the next provider is not tried.
	assert.deepEqual(calls.map(c => c.url), [PAGE, SEARCH]);
});

test("the call's prompt is the question, a key is a Bearer token, and grounderFormat is sent", async () => {
	const { calls } = await run(
		{ ...ALLOWED, grounderUserAgent: BROWSER, grounderApiKey: "read-key", grounderFormat: "highlights" },
		`return await extractContent(${JSON.stringify(PAGE)}, undefined, { lookup, prompt: "  What are the install steps?  " });`,
	);
	const [call] = grounderCalls(calls);
	assert.equal(call.body, JSON.stringify({ query: "What are the install steps?", urls: [PAGE], user_agent: BROWSER, format: "highlights" }));
	assert.equal(call.headers.authorization, "Bearer read-key");
});

test("more than 5 pages are read one page a request", async () => {
	const pages = Array.from({ length: 6 }, (_, i) => `https://example.com/p${i + 1}`);
	const read = Object.fromEntries(pages.map(page => [page, readOf([{ url: page, title: page.slice(-2), text: `Text of ${page}` }])]));
	const { out, calls } = await run({ ...ALLOWED, grounderUserAgent: BROWSER },
		`return await fetchAllContent(${JSON.stringify(pages)}, undefined, { lookup });`, { read });
	const bodies = grounderCalls(calls).map(call => JSON.parse(call.body));
	assert.equal(bodies.length, 6);
	for (const body of bodies) assert.equal(body.urls.length, 1);
	assert.deepEqual(bodies.map(body => body.urls[0]).sort(), pages);
	assert.deepEqual(out.map(page => page.content), pages.map(page => `Text of ${page}`));
});

test("an unread page is that page's Grounder error, and the next provider runs", async () => {
	for (const read of [
		readOf([{ url: PAGE, unread: "refused" }]),
		{ ...readOf([{ url: PAGE }]), direct: { ...readOf([{ url: PAGE }]).direct, pages: [{ url: PAGE, status: "not_read", reason: "unreadable", problem: "The page answered 503." }] } },
	]) {
		const routed = await run({ ...ALLOWED, grounderUserAgent: BROWSER }, fetchPage, { read });
		assert.deepEqual(routed.calls.map(call => call.url), [PAGE, SEARCH, JINA]);
		assert.equal(routed.out.error, null);
		assert.match(routed.out.content, /fetched by the next provider/);

		const alone = await run({ fetchRouting: { providers: ["grounder"], allowRemoteHostedProviders: true }, grounderUserAgent: BROWSER }, fetchPage, { read });
		assert.equal(alone.out.content, "");
		assert.match(alone.out.error, /Grounder fallback failed: Grounder could not read https:\/\/example\.com\/guide: (the site refuses readers|The page answered 503\.)/);
	}
});

test("a Grounder error status is reported and the next provider runs", async () => {
	const { out, calls } = await run({ ...ALLOWED, grounderUserAgent: BROWSER }, fetchPage, {
		read: { error: { code: "payment_required", message: "A search outside the free allowance requires payment." } },
		status: 402,
	});
	assert.deepEqual(calls.map(call => call.url), [PAGE, SEARCH, JINA]);
	assert.equal(out.error, null);

	const alone = await run({ fetchRouting: { providers: ["grounder"], allowRemoteHostedProviders: true }, grounderUserAgent: BROWSER }, fetchPage, {
		read: { error: { code: "payment_required", message: "A search outside the free allowance requires payment." } },
		status: 402,
	});
	assert.match(alone.out.error, /Grounder read error 402: payment_required: .*pi-web-access never pays/);
});

test("a page answered under another address is matched by its final address or canonical form, and nothing else is", async () => {
	const canonical = await run({ ...ALLOWED, grounderUserAgent: BROWSER }, fetchPage, {
		read: readOf([{ url: PAGE, resultUrl: "https://www.example.com/guide/", canonical: "example.com/guide", text: "Canonical text." }]),
	});
	assert.deepEqual(canonical.out, { url: PAGE, title: "Guide", content: "Canonical text.", error: null });

	const moved = await run({ ...ALLOWED, grounderUserAgent: BROWSER }, fetchPage, {
		read: readOf([{ url: PAGE, finalUrl: "https://docs.example.com/new-guide", resultUrl: "https://docs.example.com/new-guide", text: "Moved text." }]),
	});
	assert.deepEqual(moved.out, { url: PAGE, title: "Guide", content: "Moved text.", error: null });

	const highlights = await run({ ...ALLOWED, grounderUserAgent: BROWSER }, fetchPage, {
		read: { ...READ, results: [{ ...READ.results[0], text: "First part." }, { ...READ.results[0], text: "Second part." }] },
	});
	assert.equal(highlights.out.content, "First part.\n\nSecond part.");

	const other = await run({ fetchRouting: { providers: ["grounder"], allowRemoteHostedProviders: true }, grounderUserAgent: BROWSER }, fetchPage, {
		read: readOf([{ url: PAGE, resultUrl: "https://elsewhere.example/other", text: "Another page's text." }]),
	});
	assert.equal(other.out.content, "");
	assert.match(other.out.error, /Grounder could not read https:\/\/example\.com\/guide: no text came back/);
});

test("the user agent comes from GROUNDER_USER_AGENT, then grounderUserAgent, then a fetchContent.userAgent the person set", async () => {
	const body = calls => JSON.parse(grounderCalls(calls).find(call => call.url === SEARCH).body);
	const fromEnv = await run({ ...ALLOWED, grounderUserAgent: "Config Agent/1.0" }, fetchPage, { env: { GROUNDER_USER_AGENT: "Env Agent/1.0" } });
	assert.equal(body(fromEnv.calls).user_agent, "Env Agent/1.0");
	const fromConfig = await run({ ...ALLOWED, grounderUserAgent: "Config Agent/1.0", fetchContent: { userAgent: "Fetch Agent/1.0" } }, fetchPage);
	assert.equal(body(fromConfig.calls).user_agent, "Config Agent/1.0");
	const fromFetchContent = await run({ ...ALLOWED, fetchContent: { userAgent: "Fetch Agent/1.0" } }, fetchPage);
	assert.equal(body(fromFetchContent.calls).user_agent, "Fetch Agent/1.0");
	for (const output of [fromEnv, fromConfig, fromFetchContent]) assert.deepEqual(grounderCalls(output.calls).map(call => call.url), [SEARCH]);
});

test("with a key and nothing set locally, the user agent saved on the account is used and none is sent", async () => {
	const { out, calls } = await run({ ...ALLOWED, grounderApiKey: "saved-key" },
		`return [await extractContent(${JSON.stringify(PAGE)}, undefined, { lookup }), await extractContent(${JSON.stringify(PAGE)}, undefined, { lookup })];`,
		{ settings: { direct: { format: "summary", user_agent: BROWSER } } });
	assert.deepEqual(grounderCalls(calls).map(call => `${call.method} ${call.url}`), [`GET ${SETTINGS}`, `POST ${SEARCH}`, `POST ${SEARCH}`]);
	assert.equal(grounderCalls(calls)[0].headers.authorization, "Bearer saved-key");
	assert.equal(grounderCalls(calls)[1].body, JSON.stringify({ query: `What does ${PAGE} say?`, urls: [PAGE], format: "full-page" }));
	assert.equal(out[0].content, "Step one.\n\nStep two.");
});

test("with no user agent anywhere, Grounder is not called, the page says how to set one, and the next provider runs", async () => {
	for (const [config, settings] of [
		[{}, null],
		[{ grounderApiKey: "no-saved-key" }, { direct: { format: "summary", user_agent: null } }],
	]) {
		const routed = await run({ ...ALLOWED, ...config }, fetchPage, { settings });
		assert.deepEqual(routed.calls.filter(call => call.url === SEARCH), []);
		assert.ok(routed.calls.some(call => call.url === JINA));
		assert.equal(routed.out.error, null);
		assert.match(routed.out.content, /fetched by the next provider/);

		const alone = await run({ fetchRouting: { providers: ["grounder"], allowRemoteHostedProviders: true }, ...config }, fetchPage, { settings });
		assert.deepEqual(alone.calls.filter(call => call.url === SEARCH), []);
		assert.match(alone.out.error, /Grounder fallback failed: Grounder reads a page with your own browser's user agent, and none is set\. Set grounderUserAgent/);
	}
});

test("pi-web-access's built-in fetch user agent is never sent to Grounder", async () => {
	const { calls } = await run({ ...ALLOWED }, fetchPage);
	assert.deepEqual(calls.filter(call => call.url === SEARCH), []);
	assert.ok(calls.every(call => !(call.body ?? "").includes("OpenAI File Downloader")));
});

test("a bad grounderFormat or grounderUserAgent stops the fetch instead of moving on", async () => {
	for (const [config, message] of [
		[{ grounderFormat: "markdown", grounderUserAgent: BROWSER }, /grounderFormat in .*web-search\.json must be one of: full-page, highlights, summary/],
		[{ grounderUserAgent: "" }, /grounderUserAgent in .*web-search\.json must be a non-empty string/],
	]) {
		const { out, calls } = await run({ ...ALLOWED, ...config }, fetchPage);
		// Only the direct fetch ran: the bad setting stopped the route before Grounder or the next provider.
		assert.deepEqual(calls.map(call => call.url), [PAGE]);
		assert.equal(out.content, "");
		assert.match(out.error, message);
	}
});

// A page larger than the direct fetch's 5 MB limit, and one of a type it does not read.
const TOO_LARGE = { bytes: 6 * 1024 * 1024, type: "text/html; charset=utf-8" };
const BINARY = { bytes: 10, type: "application/octet-stream" };
const READERS = { fetchRouting: { providers: ["http", "jina", "grounder"], allowRemoteHostedProviders: true }, grounderUserAgent: BROWSER };
const jinaCalls = calls => calls.filter(call => call.url.startsWith("https://r.jina.ai/"));
// The Grounder lines of "Fallback options" (the config path itself may hold the word, so the line's own words decide).
const hintLines = error => error.slice(error.indexOf("Fallback options:")).split("\n").filter(line => /^  • (?:Set grounderUserAgent |Enable the Grounder reader)/.test(line));

test("a page too large for the direct fetch goes on to Grounder, past every other reader", async () => {
	const { out, calls } = await run(READERS, fetchPage, { page: TOO_LARGE });
	assert.equal(out.error, null);
	assert.match(out.content, /Step one\./);
	assert.deepEqual(grounderCalls(calls).map(call => call.url), [SEARCH]);
	assert.deepEqual(jinaCalls(calls), [], "Jina is not called");
});

test("a page too large for the direct fetch ends the fetch as before when Grounder cannot run here", async () => {
	for (const config of [
		{ fetchRouting: { providers: ["http", "jina"], allowRemoteHostedProviders: true }, grounderUserAgent: BROWSER },
		{ fetchRouting: { providers: ["http", "jina", "grounder"] }, grounderUserAgent: BROWSER },
	]) {
		const { out, calls } = await run(config, fetchPage, { page: TOO_LARGE });
		assert.equal(out.error, "Response too large (5MB)", JSON.stringify(config));
		assert.deepEqual(grounderCalls(calls), []);
		assert.deepEqual(jinaCalls(calls), []);
	}
});

test("when Grounder also fails on a page too large for the direct fetch, the error names both", async () => {
	const { out, calls } = await run(READERS, fetchPage, { page: TOO_LARGE, status: 500, read: { error: { code: "internal", message: "broken" } } });
	assert.deepEqual(jinaCalls(calls), []);
	const lines = out.error.split("\n");
	assert.equal(lines[0], "Response too large (5MB)");
	assert.match(lines[1], /^Grounder fallback failed: Grounder read error 500/);
});

test("other errors that end the direct fetch still end it: an unsupported content type never reaches Grounder", async () => {
	const { out, calls } = await run(READERS, fetchPage, { page: BINARY });
	assert.equal(out.error, "Unsupported content type: application/octet-stream");
	assert.deepEqual(grounderCalls(calls), []);
	assert.deepEqual(jinaCalls(calls), []);
});

test("the Grounder line in Fallback options shows only what is missing, and none once Grounder can run", async () => {
	const setUp = '  • Set grounderUserAgent in ';
	// Not in the providers: how to add it.
	const missing = await run({ fetchRouting: { providers: ["http"] } }, fetchPage);
	assert.deepEqual(hintLines(missing.out.error).map(line => line.slice(0, setUp.length)), [setUp]);
	assert.match(hintLines(missing.out.error)[0], /add "grounder" to fetchRouting\.providers$/);
	// In the providers, but hosted readers are off for a remote address: turn them on.
	const off = await run({ fetchRouting: { providers: ["http", "grounder"] }, grounderUserAgent: BROWSER }, fetchPage);
	assert.equal(hintLines(off.out.error).length, 1);
	assert.match(hintLines(off.out.error)[0], /^  • Enable the Grounder reader: set fetchRouting\.allowRemoteHostedProviders to true in .* \(Grounder is already in your fetch provider order; /);
	// Able to run: it ran and failed, or it had no user agent, which its own error says. No line, and no network call to decide.
	const failed = await run({ fetchRouting: { providers: ["http", "grounder"], allowRemoteHostedProviders: true }, grounderUserAgent: BROWSER }, fetchPage,
		{ status: 500, read: { error: { code: "internal", message: "broken" } } });
	assert.match(failed.out.error, /Grounder fallback failed: /);
	assert.deepEqual(hintLines(failed.out.error), []);
	const noAgent = await run({ fetchRouting: { providers: ["http", "grounder"], allowRemoteHostedProviders: true } }, fetchPage);
	assert.match(noAgent.out.error, /Grounder fallback failed: Grounder reads a page with your own browser's user agent/);
	assert.deepEqual(hintLines(noAgent.out.error), []);
	assert.deepEqual(grounderCalls(noAgent.calls), []);
});
