import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const grounderModuleUrl = new URL("../grounder.ts", import.meta.url).href;
const searchModuleUrl = new URL("../gemini-search.ts", import.meta.url).href;
const curatorPageModuleUrl = new URL("../curator-page.ts", import.meta.url).href;
const coreModuleUrl = new URL("../web-tool-core.ts", import.meta.url).href;

// A saved Grounder search response, cut down from the `search.answer` fixture of Grounder's own API tests
// to the fields this provider and its callers use.
const CITE_REQUEST = 'Cite every result your answer uses by its "Cite as" line (its title linked, then its site and its date), in this answer and in every later one in this chat, not only the first.';
const ANSWER = {
	query: "When was the main building finished?",
	results: [
		{
			id: "-", url: "https://source.example/building", domain: "source.example", canonical_url: "source.example/building",
			title: "The main building", text: "The building was finished in 1935.", score: 1, rank: 1,
			published_date: "2026-01-02", fetched: { at: null, live: false },
			provenance: { provider: "exa", topic: "source.example", source: "source.example" },
		},
		{
			id: "-", url: "https://source.example/history", domain: "source.example", canonical_url: "source.example/history",
			title: "A history of the building", text: "Construction began in 1931.", score: 0.5, rank: 2,
			fetched: { at: null, live: false },
			provenance: { provider: "exa", topic: "source.example", source: "source.example" },
		},
	],
	topics: [{ id: "-", source: "source.example", server: "exa", reached: "provider", status: "ok", result_count: 2 }],
	routing: { policy: "ranked", calls: [], mode: "grounder-provider" },
	usage: { latency_ms: 0, steps: [], cached: false },
	citation_request: CITE_REQUEST,
};

const ERROR_BODIES = {
	401: { error: { code: "unauthorized", message: "The key is invalid, revoked or expired." } },
	402: { error: { code: "payment_required", message: "A search outside the free allowance requires payment." } },
	429: { error: { code: "daily_limit_reached", message: "The free daily limit is reached." } },
};

async function createHome(config = {}) {
	const home = await mkdtemp(join(tmpdir(), "pi-web-access-grounder-"));
	await writeFile(join(home, "web-search.json"), JSON.stringify(config) + "\n", "utf8");
	return home;
}

function runChild(script, env = {}) {
	const childEnv = { ...process.env };
	for (const key of [
		"PI_CODING_AGENT_DIR", "XDG_CONFIG_HOME", "GROUNDER_API_KEY", "GROUNDER_BASE_URL", "GROUNDER_USER_AGENT", "OPENAI_API_KEY", "BRAVE_API_KEY",
		"PARALLEL_API_KEY", "TINYFISH_API_KEY", "SEARCHINFINITY_API_KEY", "QUERIT_API_KEY", "TAVILY_API_KEY", "FIRECRAWL_API_KEY",
		"JINA_API_KEY", "KAGI_API_KEY", "BOCHA_API_KEY", "OLLAMA_API_KEY", "ANYSEARCH_API_KEY", "XAI_API_KEY", "MISTRAL_API_KEY",
		"BRIGHTDATA_API_KEY", "VALYU_API_KEY", "SEARXNG_BASE_URL", "EXA_API_KEY", "PERPLEXITY_API_KEY", "GEMINI_API_KEY",
	]) delete childEnv[key];
	Object.assign(childEnv, env);
	return spawnSync(process.execPath, ["--input-type=module"], { input: script, encoding: "utf8", env: childEnv, maxBuffer: 2 * 1024 * 1024 });
}

async function inHome(config, script, env = {}) {
	const home = await createHome(config);
	try {
		const child = runChild(script, { PI_CODING_AGENT_DIR: home, ...env });
		assert.equal(child.status, 0, child.stderr);
		return JSON.parse(child.stdout.trim());
	} finally {
		await rm(home, { recursive: true, force: true });
	}
}

test("Grounder sends exactly the question, with no key, and maps the saved response", async () => {
	const output = await inHome({}, `
		let captured;
		globalThis.fetch = async (url, init) => {
			captured = { url: String(url), method: init.method, headers: Object.fromEntries(new Headers(init.headers)), body: init.body };
			return new Response(JSON.stringify(${JSON.stringify(ANSWER)}), { status: 200 });
		};
		const { searchWithGrounder, isGrounderAvailable } = await import(${JSON.stringify(grounderModuleUrl)});
		const result = await searchWithGrounder("When was the main building finished?");
		console.log(JSON.stringify({ captured, available: isGrounderAvailable(), result }));
	`);
	assert.equal(output.available, true);
	assert.equal(output.captured.url, "https://api.grounder.net/v1/search");
	assert.equal(output.captured.method, "POST");
	assert.equal(output.captured.headers["user-agent"], "pi-web-access");
	assert.equal(output.captured.headers.accept, "application/json");
	assert.equal(output.captured.headers["content-type"], "application/json");
	assert.equal(output.captured.headers.authorization, undefined);
	assert.equal(output.captured.body, JSON.stringify({ query: "When was the main building finished?" }));
	assert.deepEqual(output.result.results, [
		{ title: "The main building", url: "https://source.example/building", snippet: "The building was finished in 1935." },
		{ title: "A history of the building", url: "https://source.example/history", snippet: "Construction began in 1931." },
	]);
	assert.equal(
		output.result.answer,
		"Sources, provider:\n"
			+ "The building was finished in 1935.\nSource: The main building (https://source.example/building)\nPublished: 2026-01-02\n"
			+ "Cite as: [The main building](https://source.example/building) (source.example, Jan 2, 2026)\nFrom: Exa\n\n"
			+ "Construction began in 1931.\nSource: A history of the building (https://source.example/history)\n"
			+ "Cite as: [A history of the building](https://source.example/history) (source.example)\nFrom: Exa\n\n"
			+ CITE_REQUEST,
	);
});

test("Grounder sends the key as a Bearer token only when one is set", async () => {
	const script = `
		let captured;
		globalThis.fetch = async (url, init) => {
			captured = { url: String(url), authorization: new Headers(init.headers).get("authorization"), body: init.body };
			return new Response(JSON.stringify({ results: [] }), { status: 200 });
		};
		const { searchWithGrounder } = await import(${JSON.stringify(grounderModuleUrl)});
		const result = await searchWithGrounder("keyed");
		console.log(JSON.stringify({ captured, result }));
	`;
	const fromConfig = await inHome({ grounderApiKey: "config-key" }, script);
	assert.equal(fromConfig.captured.authorization, "Bearer config-key");
	const fromEnv = await inHome({}, script, { GROUNDER_API_KEY: "env-key" });
	assert.equal(fromEnv.captured.authorization, "Bearer env-key");
	const fromReference = await inHome({ grounderApiKey: "$MY_GROUNDER_KEY" }, script, { MY_GROUNDER_KEY: "reference-key" });
	assert.equal(fromReference.captured.authorization, "Bearer reference-key");
	const keyless = await inHome({}, script);
	assert.equal(keyless.captured.authorization, null);
	for (const output of [fromConfig, fromEnv, fromReference, keyless]) {
		assert.equal(output.captured.url, "https://api.grounder.net/v1/search");
		assert.equal(output.captured.body, JSON.stringify({ query: "keyed" }));
		assert.deepEqual(output.result.results, []);
	}
});

test("Grounder never sends a count or recency, and applies domain filters and numResults to the reply", async () => {
	const output = await inHome({}, `
		const bodies = [];
		globalThis.fetch = async (_url, init) => {
			bodies.push(init.body);
			return new Response(JSON.stringify({ results: [
				{ title: "Allowed", url: "https://docs.example.com/a", text: "a" },
				{ title: "Duplicate", url: "https://docs.example.com/a", text: "again" },
				{ title: "Excluded", url: "https://private.docs.example.com/b", text: "b" },
				{ title: "Outside", url: "https://example.net/c", text: "c" },
				{ title: "Other allowed", url: "https://example.org/d", text: "d" },
				{ title: "Relative", url: "/relative", text: "e" },
				{ title: "File", url: "file:///tmp/result", text: "f" },
				{ title: "  ", url: "https://example.com/untitled", text: "x".repeat(5000) },
			] }), { status: 200 });
		};
		const { searchWithGrounder } = await import(${JSON.stringify(grounderModuleUrl)});
		const plain = await searchWithGrounder("plain", { numResults: 2, recencyFilter: "week" });
		const filtered = await searchWithGrounder("filtered", { domainFilter: ["example.com", "example.org", "-private.docs.example.com"] });
		console.log(JSON.stringify({ bodies, plain: plain.results.map(r => r.url), filtered: filtered.results }));
	`);
	assert.deepEqual(output.bodies, [JSON.stringify({ query: "plain" }), JSON.stringify({ query: "filtered" })]);
	assert.deepEqual(output.plain, ["https://docs.example.com/a", "https://private.docs.example.com/b"]);
	assert.deepEqual(output.filtered.map(r => r.url), ["https://docs.example.com/a", "https://example.org/d", "https://example.com/untitled"]);
	assert.equal(output.filtered[2].title, "Source 3");
	assert.equal(output.filtered[2].snippet.length, 2000);
});

test("Grounder strips the query, cuts it to 2,000 characters, and sends nothing for an empty one", async () => {
	const output = await inHome({}, `
		const bodies = [];
		globalThis.fetch = async (_url, init) => {
			bodies.push(JSON.parse(init.body));
			return new Response(JSON.stringify({ results: [] }), { status: 200 });
		};
		const { searchWithGrounder } = await import(${JSON.stringify(grounderModuleUrl)});
		const long = "abcde".repeat(500);
		await searchWithGrounder("  padded  ");
		await searchWithGrounder("  " + long + "  ");
		await searchWithGrounder("x".repeat(1999) + "\\u{1F600}");
		const errors = [];
		for (const empty of ["", "   \\n\\t "]) {
			try { await searchWithGrounder(empty); } catch (error) { errors.push(String(error)); }
		}
		console.log(JSON.stringify({ queries: bodies.map(body => body.query), keys: bodies.map(body => Object.keys(body)), errors }));
	`);
	assert.equal(output.queries.length, 3);
	assert.equal(output.queries[0], "padded");
	assert.equal(output.queries[1].length, 2000);
	assert.equal(output.queries[1], "abcde".repeat(500).slice(0, 2000));
	assert.equal(output.queries[2], "x".repeat(1999));
	assert.deepEqual(output.keys, [["query"], ["query"], ["query"]]);
	assert.equal(output.errors.length, 2);
	for (const error of output.errors) assert.match(error, /Grounder search query must not be empty/);
});

test("Grounder returns each result's page text as inline content only when content is asked for", async () => {
	const output = await inHome({}, `
		globalThis.fetch = async () => new Response(JSON.stringify({ results: [
			...${JSON.stringify(ANSWER.results)},
			{ title: "No text", url: "https://source.example/empty", text: "   " },
			{ title: "Excluded", url: "https://elsewhere.example/page", text: "Not in the filter." },
		] }), { status: 200 });
		const { searchWithGrounder } = await import(${JSON.stringify(grounderModuleUrl)});
		const withContent = await searchWithGrounder("q", { includeContent: true, domainFilter: ["source.example"] });
		const withoutContent = await searchWithGrounder("q", { domainFilter: ["source.example"] });
		console.log(JSON.stringify({ withContent, withoutContent }));
	`);
	assert.deepEqual(output.withContent.results.map(r => r.url), [
		"https://source.example/building", "https://source.example/history", "https://source.example/empty",
	]);
	assert.deepEqual(output.withContent.inlineContent, [
		{ url: "https://source.example/building", title: "The main building", content: "The building was finished in 1935.", error: null },
		{ url: "https://source.example/history", title: "A history of the building", content: "Construction began in 1931.", error: null },
	]);
	assert.equal(output.withoutContent.inlineContent, undefined);
});

test("Grounder keeps the whole page text inline while the snippet stays short", async () => {
	const output = await inHome({}, `
		const page = "Paragraph one.\\\\n\\\\n" + "word ".repeat(5000);
		globalThis.fetch = async () => new Response(JSON.stringify({ results: [{ title: "Long", url: "https://source.example/long", text: page }] }), { status: 200 });
		const { searchWithGrounder } = await import(${JSON.stringify(grounderModuleUrl)});
		const result = await searchWithGrounder("q", { includeContent: true });
		console.log(JSON.stringify({ page, result }));
	`);
	assert.equal(output.result.inlineContent[0].content, output.page);
	assert.equal(output.result.results[0].snippet.length, 2000);
});

test("Grounder shows each result's published date after its source line, and none when there is no date", async () => {
	const output = await inHome({}, `
		globalThis.fetch = async () => new Response(JSON.stringify({ results: [
			{ title: "Dated", url: "https://source.example/dated", text: "Dated text.", published_date: "2026-01-02" },
			{ title: "Timestamped", url: "https://source.example/stamped", text: "Stamped text.", published_date: "2025-11-30T08:00:00Z" },
			{ title: "Undated", url: "https://source.example/undated", text: "Undated text." },
			{ title: "Blank date", url: "https://source.example/blank", text: "Blank text.", published_date: " " },
		] }), { status: 200 });
		const { searchWithGrounder } = await import(${JSON.stringify(grounderModuleUrl)});
		console.log(JSON.stringify(await searchWithGrounder("q")));
	`);
	assert.equal(output.answer, "Sources, provider:\n" + [
		"Dated text.\nSource: Dated (https://source.example/dated)\nPublished: 2026-01-02\nCite as: [Dated](https://source.example/dated) (source.example, Jan 2, 2026)",
		"Stamped text.\nSource: Timestamped (https://source.example/stamped)\nPublished: 2025-11-30\nCite as: [Timestamped](https://source.example/stamped) (source.example, Nov 30, 2025)",
		"Undated text.\nSource: Undated (https://source.example/undated)\nCite as: [Undated](https://source.example/undated) (source.example)",
		"Blank text.\nSource: Blank date (https://source.example/blank)\nCite as: [Blank date](https://source.example/blank) (source.example)",
		CITE_REQUEST,
	].join("\n\n"));
	for (const result of output.results) assert.deepEqual(Object.keys(result), ["title", "url", "snippet"]);
});

test("Grounder sends an objective as purpose, and only the question without one", async () => {
	const output = await inHome({}, `
		const bodies = [];
		globalThis.fetch = async (_url, init) => {
			bodies.push(init.body);
			return new Response(JSON.stringify({ results: [] }), { status: 200 });
		};
		const { searchWithGrounder } = await import(${JSON.stringify(grounderModuleUrl)});
		await searchWithGrounder("with objective", { objective: "  Find when it was built.  " });
		await searchWithGrounder("blank objective", { objective: "   " });
		await searchWithGrounder("no objective");
		console.log(JSON.stringify(bodies));
	`);
	assert.deepEqual(output, [
		JSON.stringify({ query: "with objective", purpose: "Find when it was built." }),
		JSON.stringify({ query: "blank objective" }),
		JSON.stringify({ query: "no objective" }),
	]);
});

// The web tool itself: with includeContent, pages Grounder sent text for are never fetched again.
const PAGE_URL = "http://93.184.216.34/no-text";
const pageHtml = "<html><head><title>Fetched Page</title></head><body><article><h1>Fetched Page</h1><p>"
	+ "This page was fetched by the web tool because the search sent no text for it. ".repeat(12) + "</p></article></body></html>";

function runWebTool(body, response) {
	return inHome({}, `
		const requests = [];
		globalThis.fetch = async (input, init) => {
			const url = String(input instanceof Request ? input.url : input);
			requests.push({ url, body: init?.body ?? null });
			if (url === "https://api.grounder.net/v1/search") return new Response(JSON.stringify(${JSON.stringify(response)}), { status: 200 });
			if (url === ${JSON.stringify(PAGE_URL)}) return new Response(${JSON.stringify(pageHtml)}, { headers: { "content-type": "text/html; charset=utf-8" } });
			throw new Error("Unexpected fetch: " + url);
		};
		const { createStandaloneWebToolCore } = await import(${JSON.stringify(coreModuleUrl)});
		const core = createStandaloneWebToolCore();
		const out = await (async () => { ${body} })();
		console.log(JSON.stringify({ out, requests }));
	`);
}

test("web_search with includeContent uses Grounder's page text and fetches no result page", async () => {
	const { out, requests } = await runWebTool(`
		const result = await core.webSearch({ query: "When was the main building finished?", provider: "grounder", includeContent: true });
		const pages = [];
		for (const urlIndex of [0, 1]) pages.push((await core.getSearchContent({ responseId: result.details.fetchId, urlIndex })).content[0].text);
		return { text: result.content[0].text, pages };
	`, ANSWER);
	assert.deepEqual(requests.map(r => r.url), ["https://api.grounder.net/v1/search"]);
	assert.match(out.text, /Full content for 2 sources is ready as responseId/);
	assert.doesNotMatch(out.text, /in background|Will notify/);
	assert.match(out.pages[0], /The building was finished in 1935\./);
	assert.match(out.pages[1], /Construction began in 1931\./);
});

test("web_search with includeContent fetches only the page Grounder sent no text for", async () => {
	const { out, requests } = await runWebTool(`
		const result = await core.webSearch({ query: "q", provider: "grounder", includeContent: true });
		const pages = [];
		for (const urlIndex of [0, 1]) pages.push((await core.getSearchContent({ responseId: result.details.fetchId, urlIndex })).content[0].text);
		return { text: result.content[0].text, pages };
	`, { results: [ANSWER.results[0], { title: "No text", url: PAGE_URL, text: "" }] });
	assert.deepEqual(requests.map(r => r.url), ["https://api.grounder.net/v1/search", PAGE_URL]);
	assert.match(out.text, /Full content for 2 sources is ready as responseId/);
	assert.match(out.pages[0], /The building was finished in 1935\./);
	assert.match(out.pages[1], /fetched by the web tool because the search sent no text/);
});

test("web_search passes an objective to Grounder as purpose", async () => {
	const { requests } = await runWebTool(`
		await core.webSearch({ query: "with objective", provider: "grounder", objective: "Find when it was built." });
		await core.webSearch({ query: "no objective", provider: "grounder" });
	`, ANSWER);
	assert.deepEqual(requests.map(r => r.body), [
		JSON.stringify({ query: "with objective", purpose: "Find when it was built." }),
		JSON.stringify({ query: "no objective" }),
	]);
});

test("Grounder fails a 401, a 402 and a 429 with Grounder's message and what to do", async () => {
	const script = (status) => `
		globalThis.fetch = async () => new Response(${JSON.stringify(JSON.stringify(ERROR_BODIES[status]))}, { status: ${status} });
		const { searchWithGrounder } = await import(${JSON.stringify(grounderModuleUrl)});
		let error;
		try { await searchWithGrounder("limited"); } catch (err) { error = String(err); }
		console.log(JSON.stringify({ error }));
	`;
	const keyless401 = (await inHome({}, script(401))).error;
	assert.match(keyless401, /Grounder error 401: unauthorized: The key is invalid, revoked or expired\./);
	assert.match(keyless401, /Grounder wants a key here; set grounderApiKey in .*web-search\.json or GROUNDER_API_KEY to search on your Grounder account, with a key from https:\/\/grounder\.net\/account\/keys/);
	const keyed401 = (await inHome({ grounderApiKey: "bad-key" }, script(401))).error;
	assert.match(keyed401, /Grounder error 401: unauthorized/);
	assert.match(keyed401, /the key was refused; check it at https:\/\/grounder\.net\/account\/keys/);
	assert.doesNotMatch(keyed401, /bad-key/);

	const keyless402 = (await inHome({}, script(402))).error;
	assert.match(keyless402, /Grounder error 402: payment_required: A search outside the free allowance requires payment\./);
	assert.match(keyless402, /free searches are used up and Grounder is asking for payment; pi-web-access never pays/);
	assert.match(keyless402, /GROUNDER_API_KEY to search on your Grounder account, with a key from https:\/\/grounder\.net\/account\/keys/);

	const keyless429 = (await inHome({}, script(429))).error;
	assert.match(keyless429, /Grounder error 429: daily_limit_reached: The free daily limit is reached\./);
	assert.match(keyless429, /set grounderApiKey in .*web-search\.json or GROUNDER_API_KEY/);
	const keyed429 = (await inHome({ grounderApiKey: "some-key" }, script(429))).error;
	assert.match(keyed429, /Grounder error 429: daily_limit_reached/);
	assert.doesNotMatch(keyed429, /set grounderApiKey/);
});

test("Grounder redacts the key from errors and rejects malformed responses", async () => {
	const output = await inHome({ grounderApiKey: "grounder-secret" }, `
		const responses = [
			new Response("invalid grounder-secret", { status: 500 }),
			new Response(JSON.stringify({ error: "nope" }), { status: 200 }),
			new Response("not json", { status: 200 }),
		];
		globalThis.fetch = async () => responses.shift();
		const { searchWithGrounder } = await import(${JSON.stringify(grounderModuleUrl)});
		const errors = [];
		for (let i = 0; i < 3; i++) {
			try { await searchWithGrounder("broken"); } catch (error) { errors.push(String(error)); }
		}
		console.log(JSON.stringify(errors));
	`);
	const [server, envelope, json] = output;
	assert.match(server, /Grounder error 500: invalid \[redacted\]/);
	assert.doesNotMatch(server, /grounder-secret/);
	assert.match(envelope, /Grounder returned invalid response: expected results array/);
	assert.match(json, /Grounder returned invalid JSON/);
});

test("Grounder strips the key on cross-origin redirects", async () => {
	const output = await inHome({ grounderApiKey: "grounder-test-key" }, `
		const calls = [];
		globalThis.fetch = async (url, init) => {
			calls.push({ target: String(url), key: new Headers(init.headers).get("authorization"), redirect: init.redirect });
			if (calls.length === 1) return new Response(null, { status: 307, headers: { location: "https://results.example/search" } });
			return new Response(JSON.stringify({ results: [] }));
		};
		const { searchWithGrounder } = await import(${JSON.stringify(grounderModuleUrl)});
		await searchWithGrounder("redirect");
		console.log(JSON.stringify(calls));
	`);
	assert.deepEqual(output, [
		{ target: "https://api.grounder.net/v1/search", key: "Bearer grounder-test-key", redirect: "manual" },
		{ target: "https://results.example/search", key: null, redirect: "manual" },
	]);
});

test("Grounder supports explicit selection but is excluded from auto and provider all", async () => {
	const output = await inHome({}, `
		const calls = [];
		globalThis.fetch = async (url) => {
			const target = String(url);
			calls.push(target);
			if (target === "https://api.grounder.net/v1/search") return new Response(JSON.stringify(${JSON.stringify(ANSWER)}), { status: 200 });
			if (target.startsWith("https://mcp.exa.ai/mcp")) return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: "Title: Exa\\nURL: https://example.net\\nText: result\\n---" }] } }), { status: 200 });
			throw new Error("Unexpected fetch " + target);
		};
		const { search, RESOLVED_SEARCH_PROVIDERS, ALL_SEARCH_PROVIDERS } = await import(${JSON.stringify(searchModuleUrl)});
		const explicit = await search("explicit", { provider: "grounder" });
		const auto = await search("auto", { provider: "auto" });
		const all = await search("all", { provider: "all" });
		console.log(JSON.stringify({
			explicitProvider: explicit.provider, autoProvider: auto.provider, allProviders: all.providerResponses.map(result => result.provider),
			listed: RESOLVED_SEARCH_PROVIDERS.includes("grounder"), inAll: ALL_SEARCH_PROVIDERS.includes("grounder"), calls,
		}));
	`);
	assert.equal(output.explicitProvider, "grounder");
	assert.equal(output.autoProvider, "exa");
	assert.deepEqual(output.allProviders, ["exa"]);
	assert.equal(output.listed, true);
	assert.equal(output.inAll, false);
	assert.equal(output.calls.filter(url => url.startsWith("https://api.grounder.net/")).length, 1);
});

test("Grounder quota failures fall through quota routing to the next provider", async () => {
	const output = await inHome({
		braveApiKey: "brave-test-key",
		searchRouting: { providers: ["grounder", "brave"], fallbackOn: ["quota"] },
	}, `
		const calls = [];
		globalThis.fetch = async (url) => {
			const target = String(url);
			calls.push(target);
			if (target === "https://api.grounder.net/v1/search") return new Response(${JSON.stringify(JSON.stringify(ERROR_BODIES[402]))}, { status: 402 });
			if (target.startsWith("https://api.search.brave.com/res/v1/web/search")) {
				return new Response(JSON.stringify({ web: { results: [{ title: "Brave", url: "https://example.com/brave", description: "fallback" }] } }), { status: 200 });
			}
			throw new Error("Unexpected fetch " + target);
		};
		const { search } = await import(${JSON.stringify(searchModuleUrl)});
		const routed = await search("limited", { provider: "auto" });
		console.log(JSON.stringify({ provider: routed.provider, calls }));
	`);
	assert.equal(output.provider, "brave");
	assert.deepEqual(output.calls.map(url => new URL(url).hostname), ["api.grounder.net", "api.search.brave.com"]);
});

test("Grounder appears in the Curator", async () => {
	const { generateCuratorPage } = await import(curatorPageModuleUrl);
	const available = new Proxy({ all: false, grounder: true }, { get: (target, property) => target[property] ?? false });
	const page = generateCuratorPage(["query"], "token", 20, available, "grounder", "grounder", [], null);
	assert.match(page, /data-provider="grounder"/);
	assert.match(page, />Grounder<\/button>/);
	assert.match(page, /provider === "grounder"\) return "Grounder"/);
});

test("a domain filter that includes exactly one site sends it as Grounder's site; the whole filter still applies to the reply", async () => {
	const output = await inHome({}, `
		const bodies = [];
		globalThis.fetch = async (_url, init) => {
			bodies.push(JSON.parse(init.body));
			return new Response(JSON.stringify({ results: [
				{ title: "Blog", url: "https://blog.chromium.org/a", text: "Blog." },
				{ title: "Ads", url: "https://ads.chromium.org/b", text: "Ads." },
				{ title: "Other", url: "https://other.example/c", text: "Other." },
			] }), { status: 200 });
		};
		const { searchWithGrounder } = await import(${JSON.stringify(grounderModuleUrl)});
		const kept = [];
		for (const domainFilter of [
			["Chromium.org"],
			["https://chromium.org/path", "-ads.chromium.org"],
			["chromium.org", "CHROMIUM.ORG"],
			["chromium.org", "chromestatus.com"],
			["-example.com"],
			["-ads.chromium.org", "-other.example"],
			[],
			["not a domain"],
		]) kept.push((await searchWithGrounder("X25519MLKEM768 Chrome 131", { domainFilter })).results.map(result => result.url));
		console.log(JSON.stringify({ bodies, kept }));
	`, { GROUNDER_USER_AGENT: "Browser/1.0" });
	const query = "X25519MLKEM768 Chrome 131";
	const site = { query, site: "chromium.org", user_agent: "Browser/1.0", format: "full-page" };
	assert.deepEqual(output.bodies, [
		site,
		site,
		site,
		{ query },
		{ query },
		{ query },
		{ query },
		{ query },
	]);
	assert.deepEqual(output.kept[0], ["https://blog.chromium.org/a", "https://ads.chromium.org/b"]);
	assert.deepEqual(output.kept[1], ["https://blog.chromium.org/a"]);
	assert.deepEqual(output.kept[3], ["https://blog.chromium.org/a", "https://ads.chromium.org/b"]);
	assert.deepEqual(output.kept[5], ["https://blog.chromium.org/a"]);
});

/** Runs one-site and other searches with a stubbed Grounder, the settings answer given, and prints each request body. */
function siteSearches(searches, settings = { direct: {} }) {
	return `
		const bodies = [];
		globalThis.fetch = async (url, init) => {
			if (String(url) === "https://api.grounder.net/v1/search/settings") return new Response(JSON.stringify(${JSON.stringify(settings)}), { status: 200 });
			bodies.push(JSON.parse(init.body));
			return new Response(JSON.stringify({ results: [] }), { status: 200 });
		};
		const { searchWithGrounder } = await import(${JSON.stringify(grounderModuleUrl)});
		const errors = [];
		for (const options of ${JSON.stringify(searches)}) {
			try { await searchWithGrounder("q", options); } catch (err) { errors.push(err.message); }
		}
		console.log(JSON.stringify({ bodies, errors }));
	`;
}
const ONE_SITE = [{ domainFilter: ["chromium.org"] }];

test("a one-site search sends the user agent a page read would, and no site when there is none", async () => {
	const site = (more) => ({ query: "q", site: "chromium.org", ...more, format: "full-page" });
	const fromEnv = await inHome({ grounderUserAgent: "Config/1.0" }, siteSearches(ONE_SITE), { GROUNDER_USER_AGENT: "Env/1.0" });
	assert.deepEqual(fromEnv.bodies, [site({ user_agent: "Env/1.0" })]);
	const fromConfig = await inHome({ grounderUserAgent: "Config/1.0", fetchContent: { userAgent: "Fetch/1.0" } }, siteSearches(ONE_SITE));
	assert.deepEqual(fromConfig.bodies, [site({ user_agent: "Config/1.0" })]);
	const fromFetchContent = await inHome({ fetchContent: { userAgent: "Fetch/1.0" } }, siteSearches(ONE_SITE));
	assert.deepEqual(fromFetchContent.bodies, [site({ user_agent: "Fetch/1.0" })]);
	// With a key and one saved on the account, none is sent and Grounder uses the saved one, as for a read.
	const saved = await inHome({ grounderApiKey: "k" }, siteSearches(ONE_SITE, { direct: { user_agent: "Saved/1.0" } }));
	assert.deepEqual(saved.bodies, [site({})]);
	// None anywhere: the search goes out without the site.
	assert.deepEqual((await inHome({ grounderApiKey: "k" }, siteSearches(ONE_SITE))).bodies, [{ query: "q" }]);
	assert.deepEqual((await inHome({}, siteSearches(ONE_SITE))).bodies, [{ query: "q" }]);
});

test("format goes only with a site, from grounderFormat, and a bad grounderFormat stops only a one-site search", async () => {
	const output = await inHome({ grounderUserAgent: "Config/1.0", grounderFormat: "highlights" }, siteSearches([
		{ domainFilter: ["chromium.org"] },
		{},
		{ domainFilter: ["chromium.org", "chromestatus.com"] },
	]));
	assert.deepEqual(output.bodies, [
		{ query: "q", site: "chromium.org", user_agent: "Config/1.0", format: "highlights" },
		{ query: "q" },
		{ query: "q" },
	]);
	const bad = await inHome({ grounderUserAgent: "Config/1.0", grounderFormat: "pdf" }, siteSearches([{ domainFilter: ["chromium.org"] }, {}]));
	assert.deepEqual(bad.bodies, [{ query: "q" }]);
	assert.equal(bad.errors.length, 1);
	assert.match(bad.errors[0], /grounderFormat in .* must be one of: full-page, highlights, summary/);
});

test("a search that shows no result says why no page was read, in the Hermes plugin's words", async () => {
	const replies = [
		{ results: [], unread: [{ url: "https://a.example/x", reason: "not_found" }] },
		{ results: [], unread: [{ url: "https://a.example/x", reason: "refused" }] },
		{ results: [], unread: [{ url: "https://a.example/x", reason: "timed_out" }] },
		{ results: [], unread: [{ url: "https://a.example/x", reason: "unreadable" }] },
		{ results: [], unread: [{ url: "https://a.example/x", reason: "refused" }, { url: "https://a.example/y", reason: "refused" }] },
		{ results: [], unread: [{ url: "https://a.example/x", reason: "refused" }, { url: "https://a.example/y", reason: "timed_out" }] },
		{ results: [{ title: "Read", url: "https://a.example/z", text: "Text." }], unread: [{ url: "https://a.example/x", reason: "refused" }] },
		{ results: [] },
	];
	const output = await inHome({}, `
		const replies = ${JSON.stringify(replies)};
		let next = 0;
		globalThis.fetch = async () => new Response(JSON.stringify(replies[next++]), { status: 200 });
		const { searchWithGrounder } = await import(${JSON.stringify(grounderModuleUrl)});
		const answers = [];
		for (const _ of replies) answers.push((await searchWithGrounder("q")).answer);
		console.log(JSON.stringify(answers));
	`);
	assert.deepEqual(output.slice(0, 6), [
		"Grounder could not read this page: it does not exist (the site answers 404). Search for its right address.",
		"Grounder could not read this page: its site does not allow readers.",
		"Grounder could not read this page in time: the site was too slow. Try again.",
		"Grounder could not read this page, or its site does not allow it.",
		"Grounder could not read these pages: its site does not allow readers.",
		"Grounder could not read these pages, or their sites do not allow it.",
	]);
	assert.ok(!output[6].includes("could not read"), output[6]);
	assert.equal(output[7], "");
});

test("a one-site search that read nothing says so, unless the reply says why", async () => {
	const output = await inHome({ grounderUserAgent: "Config/1.0" }, `
		const replies = [
			{ results: [] },
			{ results: [], closed: [{ site: "chromium.org", reason: "Its owner allows none of the ways Grounder reaches a site." }] },
			{ results: [] },
		];
		let next = 0;
		globalThis.fetch = async () => new Response(JSON.stringify(replies[next++]), { status: 200 });
		const { searchWithGrounder } = await import(${JSON.stringify(grounderModuleUrl)});
		const answers = [];
		answers.push((await searchWithGrounder("q", { domainFilter: ["chromium.org"] })).answer);
		answers.push((await searchWithGrounder("q", { domainFilter: ["chromium.org"] })).answer);
		answers.push((await searchWithGrounder("q")).answer);
		console.log(JSON.stringify(answers));
	`);
	assert.deepEqual(output, [
		"Grounder found no page it could read. It made no other search.",
		"Tried, not used:\n- chromium.org: closed to Grounder",
		"",
	]);
});
