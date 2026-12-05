import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { CITE_REMINDER, citation, fromOf, headings, plainTitle, providerName, sourceLists, triedNotUsed, withoutWhy } from "../grounder-display.ts";

const grounderModuleUrl = new URL("../grounder.ts", import.meta.url).href;
// Grounder's recorded display cases, copied unchanged from its public Hermes plugin.
const { display: DISPLAY } = JSON.parse(readFileSync(new URL("./grounder-display-cases.json", import.meta.url), "utf8"));

for (const one of DISPLAY.headings) {
	test(`Grounder's headings case: ${one.name}`, () => {
		assert.deepEqual(headings(one.answer), one.headings);
	});
}

for (const one of DISPLAY.source_lists) {
	test(`Grounder's source lists case: ${one.name}`, () => {
		const answer = one.answer;
		const from = answer.results.map((result) => fromOf(result, providerName, answer.direct?.format));
		assert.deepEqual(from, one.from);
		assert.deepEqual(triedNotUsed(answer, providerName), one.tried);
		assert.deepEqual(headings(answer), one.headings);
		const used = answer.results.map((result, index) => ({ citation: citation(result), from: from[index], ...(one.numbered ? { n: index + 1 } : {}) }));
		assert.equal(sourceLists(used, one.tried, one.headings), one.lists);
	});
}

for (const one of DISPLAY.citations) {
	test(`Grounder's citation case: ${one.citation}`, () => {
		assert.equal(citation(one.result), one.citation);
	});
}

/** The search provider's answer for a saved reply, run in a child with its own empty config. */
function answerFor(reply) {
	return (async () => {
		const home = await mkdtemp(join(tmpdir(), "pi-web-access-grounder-display-"));
		try {
			await writeFile(join(home, "web-search.json"), "{}\n", "utf8");
			const env = { ...process.env, PI_CODING_AGENT_DIR: home };
			delete env.GROUNDER_API_KEY;
			delete env.GROUNDER_BASE_URL;
			delete env.GROUNDER_USER_AGENT;
			const child = spawnSync(process.execPath, ["--input-type=module"], {
				input: `
					globalThis.fetch = async (url) => {
						if (String(url) !== "https://api.grounder.net/v1/search") throw new Error("unexpected fetch " + url);
						return new Response(JSON.stringify(${JSON.stringify(reply)}), { status: 200 });
					};
					const { searchWithGrounder } = await import(${JSON.stringify(grounderModuleUrl)});
					console.log(JSON.stringify(await searchWithGrounder("q")));
				`,
				encoding: "utf8",
				env,
			});
			assert.equal(child.status, 0, child.stderr);
			return JSON.parse(child.stdout.trim()).answer;
		} finally {
			await rm(home, { recursive: true, force: true });
		}
	})();
}

/** The blocks of a display text, by the heading that opens each. */
function blocksOf(text) {
	return Object.fromEntries(text.split("\n\n").filter((block) => /^(Sources, .*|Tried, not used):$/m.test(block.split("\n")[0]))
		.map((block) => [block.split("\n")[0], block]));
}

for (const one of DISPLAY.source_lists) {
	test(`the Grounder answer gives the recorded headings and Tried lines: ${one.name}`, async () => {
		const answer = await answerFor({ ...one.answer, citation_request: "Cite each result." });
		const lines = answer.split("\n");
		const recorded = blocksOf(one.lists);
		// Each way the recorded lists show opens a block of the answer under this search's own heading (MCP's search text keeps
		// the web fallback's reason, which is about this search), and no other heading does.
		const shown = lines.filter((line) => line.startsWith("Sources, "));
		const listed = Object.keys(recorded).filter((head) => head.startsWith("Sources, "));
		const ways = ["direct", "provider", "web"].filter((way) => listed.some((head) => head.startsWith(`Sources, ${{ direct: "Grounder direct", provider: "provider", web: "web fallback" }[way]}`)));
		assert.deepEqual(shown, ways.map((way) => one.headings[way]));
		// Under each heading, the results of that way in order, each with its citation and From.
		for (const [i, head] of shown.entries()) {
			const cites = recorded[listed[i]].split("\n").slice(1).map((line) => line.replace(/^- \[\d+\] /, "- "));
			const body = answer.slice(answer.indexOf(head));
			const next = body.slice(head.length).search(/\n\n(Sources, |Tried, not used:)/);
			const block = next < 0 ? body : body.slice(0, head.length + next);
			const citeLines = block.split("\n").filter((line) => line.startsWith("Cite as: ")).map((line) => line.slice("Cite as: ".length));
			assert.equal(citeLines.length, cites.length);
			for (const [index, line] of cites.entries()) assert.ok(line.startsWith(`- ${citeLines[index]}`), `${line} / ${citeLines[index]}`);
		}
		// The search's own text tells the model what was tried even when nothing was used; the lists under an answer do not.
		if (one.tried.length) assert.ok(answer.includes(["Tried, not used:", ...one.tried.map((line) => `- ${line}`)].join("\n")), answer);
		else assert.ok(!answer.includes("Tried, not used:"));
		// pi's own citation request, never the reply's.
		if (one.answer.results.length) assert.ok(answer.endsWith(`\n\n${CITE_REMINDER}`));
	});
}

test("the Grounder answer puts each result under its way, with its From, then Tried, then the citation request", async () => {
	const [first] = DISPLAY.source_lists;
	const answer = await answerFor({
		...first.answer,
		results: first.answer.results.map((result, index) => ({ ...result, text: `Text ${index + 1}.` })),
		citation_request: "Cite every result your answer uses by its \"Cite as\" line.",
	});
	assert.equal(answer, [
		"Sources, Grounder direct (4.8 s):",
		"Text 1.",
		"Source: One (https://a.example/one)",
		"Published: 2026-11-30",
		"Cite as: [One](https://a.example/one) (a.example, Nov 30, 2026)",
		"From: Grounder direct · summary",
		"",
		"Sources, provider:",
		"Text 2.",
		"Source: Two (https://b.example/two)",
		"Cite as: [Two](https://b.example/two) (b.example)",
		"From: Exa",
		"",
		"Text 3.",
		"Source: Source 3 (https://www.c.example/three)",
		"Cite as: [c.example](https://www.c.example/three)",
		"From: You.com",
		"",
		"Tried, not used:",
		"- g.example, Grounder direct: dropped, its robots rules refuse it",
		"- q.example, Grounder direct: dropped, its site refuses readers",
		"- h.example, Grounder direct: not tried, no way in",
		"- nytimes.com: closed to Grounder",
		"",
		CITE_REMINDER,
	].join("\n"));
});

test("a title is cited in plain words in the Cite as line, and the web fallback's reason comes off its heading only beside another list", async () => {
	const answer = await answerFor({ results: [{ title: "Example Show (TV) [PDF] a\\b <i> `x` *y* _z_", url: "https://example.com/d", text: "D." }] });
	assert.ok(answer.includes("Cite as: [Example Show (TV) (PDF) a/b \u2039i\u203a 'x' *y* _z_](https://example.com/d) (example.com)"), answer);
	assert.equal(plainTitle("a [b] \\ <c> `d`"), "a (b) / \u2039c\u203a 'd'");
	assert.equal(withoutWhy("Sources, web fallback (1.2 s, no source fits):"), "Sources, web fallback (1.2 s):");
	assert.equal(withoutWhy("Sources, web fallback (no source fits):"), "Sources, web fallback:");
});

test("a reply with no citation request is asked to cite in Grounder's own words, and a reply with no results is not", async () => {
	const withResults = await answerFor({ results: [{ title: "A", url: "https://a.example/", text: "A." }] });
	assert.ok(withResults.endsWith("\n\nCite every result your answer uses by its \"Cite as\" line (its title linked, then its site and its date), in this answer and in every later one in this chat, not only the first."));
	assert.equal(await answerFor({ results: [], closed: [{ site: "closed.example", reason: "-" }] }), "Tried, not used:\n- closed.example: closed to Grounder");
	assert.equal(await answerFor({ results: [] }), "");
});

test("a reply whose display fields have the wrong shape still gives its results", async () => {
	const answer = await answerFor({
		results: [{ title: "A", url: "https://a.example/", text: "A.", provenance: "exa" }],
		topics: "none", direct: { pages: {}, format: 3 }, closed: [null, "x"], usage: { steps: "slow" }, routing: [],
	});
	assert.equal(answer.split("\n\n")[0], "Sources, provider:\nA.\nSource: A (https://a.example/)\nCite as: [A](https://a.example/) (a.example)");
});
