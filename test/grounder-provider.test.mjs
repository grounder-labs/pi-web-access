import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const grounderModuleUrl = new URL("../grounder.ts", import.meta.url).href;
const searchModuleUrl = new URL("../gemini-search.ts", import.meta.url).href;
const curatorPageModuleUrl = new URL("../curator-page.ts", import.meta.url).href;

// A saved Grounder search response, cut down from the `search.answer` fixture of Grounder's own API tests
// to the fields this provider and its callers use.
const ANSWER = {
	query: "When was the main building finished?",
	results: [
		{
			id: "-", url: "https://source.example/building", domain: "source.example", canonical_url: "source.example/building",
			title: "The main building", text: "The building was finished in 1935.", score: 1, rank: 1,
			published_date: "2026-01-02", fetched: { at: null, live: false },
		},
		{
			id: "-", url: "https://source.example/history", domain: "source.example", canonical_url: "source.example/history",
			title: "A history of the building", text: "Construction began in 1931.", score: 0.5, rank: 2,
			fetched: { at: null, live: false },
		},
	],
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
		"PI_CODING_AGENT_DIR", "XDG_CONFIG_HOME", "GROUNDER_API_KEY", "GROUNDER_BASE_URL", "OPENAI_API_KEY", "BRAVE_API_KEY",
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
		"The building was finished in 1935.\nSource: The main building (https://source.example/building)\n\n"
			+ "Construction began in 1931.\nSource: A history of the building (https://source.example/history)",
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
