import { existsSync, readFileSync } from "node:fs";
import { activityMonitor } from "./activity.ts";
import { redactCredential, resolveCredential } from "./credential-source.ts";
import { applyDomainFilter } from "./domain-filter-normalization.ts";
import type { ExtractedContent } from "./extract.ts";
import type { SearchOptions, SearchResponse } from "./perplexity.ts";
import { formatSearchResultsAsAnswer } from "./search-answer-formatting.ts";
import { normalizeSearchResultCount } from "./search-result-count-normalization.ts";
import { fetchWithCredentialRedirects, getWebSearchConfigPath, resolveProviderApiUrl } from "./utils.ts";

// Grounder sends each question to sources it chose by hand.
// Without a key it uses Grounder's free searches, which are limited per day; a key searches on the
// person's Grounder account.
const GROUNDER_SEARCH_URL = "https://api.grounder.net/v1/search";
const GROUNDER_CLIENT = "pi-web-access";
const GROUNDER_KEYS_URL = "https://grounder.net/account/keys";
const CONFIG_PATH = getWebSearchConfigPath();
const SEARCH_TIMEOUT_MS = 60_000;
const MAX_SNIPPET_CHARS = 2_000;
// Grounder answers 400 to a longer query.
const MAX_QUERY_CHARS = 2_000;

interface WebSearchConfig {
	grounderBaseUrl?: unknown;
	grounderApiKey?: unknown;
}

interface GrounderResult {
	title?: unknown;
	url?: unknown;
	text?: unknown;
	published_date?: unknown;
}

export interface GrounderSearchOptions extends SearchOptions {
	/** Return each result's whole page text as inline content, so its page need not be fetched again. */
	includeContent?: boolean;
	/** The goal the search serves, sent as Grounder's `purpose`. */
	objective?: string;
}

/** One mapped result, with the page text and date kept until the reply is built. */
interface MappedResult {
	title: string;
	url: string;
	snippet: string;
	content: string;
	publishedDate: string | null;
}

let cachedConfig: WebSearchConfig | null = null;

function loadConfig(): WebSearchConfig {
	if (cachedConfig) return cachedConfig;
	if (!existsSync(CONFIG_PATH)) return cachedConfig = {};
	let parsed: unknown;
	try {
		parsed = JSON.parse(readFileSync(CONFIG_PATH, "utf-8"));
	} catch {
		// JSON parse errors can quote credentials from the config file.
		throw new Error(`Failed to parse ${CONFIG_PATH}: expected valid JSON`);
	}
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
		throw new Error(`Invalid config in ${CONFIG_PATH}: expected a JSON object`);
	}
	return cachedConfig = parsed as WebSearchConfig;
}

async function getApiKey(signal?: AbortSignal): Promise<string | null> {
	return resolveCredential({
		provider: "Grounder",
		configuredValue: loadConfig().grounderApiKey,
		environmentValue: process.env.GROUNDER_API_KEY,
		signal,
	});
}

function text(value: unknown): string {
	return typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "";
}

function errorMessage(err: unknown): string {
	return err instanceof Error ? err.message : String(err);
}

function invalidResponse(message: string): Error {
	return new Error(`Grounder returned invalid response: ${message}`);
}

function parseResponse(value: unknown): GrounderResult[] {
	if (!value || typeof value !== "object" || Array.isArray(value)) throw invalidResponse("expected an object envelope");
	const envelope = value as Record<string, unknown>;
	if (!Array.isArray(envelope.results)) throw invalidResponse("expected results array");
	return envelope.results as GrounderResult[];
}

/** Grounder's error envelope is `{ error: { code, message } }`; anything else is quoted as plain text. */
function describeError(body: string): string {
	try {
		const error = (JSON.parse(body) as { error?: { code?: unknown; message?: unknown } }).error;
		const code = text(error?.code);
		const message = text(error?.message);
		if (code || message) return [code, message].filter(Boolean).join(": ");
	} catch {
		// Not JSON: fall through to the raw text.
	}
	return body;
}

function failureHint(status: number, hasKey: boolean): string {
	const getKey = `set grounderApiKey in ${CONFIG_PATH} or GROUNDER_API_KEY to search on your Grounder account, with a key from ${GROUNDER_KEYS_URL}`;
	if (status === 402) return ` (the free searches are used up and Grounder is asking for payment; pi-web-access never pays, so ${getKey})`;
	if (status === 401) return hasKey ? ` (the key was refused; check it at ${GROUNDER_KEYS_URL})` : ` (Grounder wants a key here; ${getKey})`;
	if (status === 429 && !hasKey) return ` (the free searches for today may be used up; ${getKey})`;
	return "";
}

// No key is needed, so the provider is always usable once it is named.
export function isGrounderAvailable(): boolean {
	return true;
}

/** Strip the query and cut it to Grounder's limit, without leaving half a surrogate pair at the end. */
function prepareQuery(query: string): string {
	let prepared = query.trim().slice(0, MAX_QUERY_CHARS);
	const last = prepared.charCodeAt(prepared.length - 1);
	if (last >= 0xd800 && last <= 0xdbff) prepared = prepared.slice(0, -1);
	return prepared.trim();
}

export async function searchWithGrounder(query: string, options: GrounderSearchOptions = {}): Promise<SearchResponse> {
	query = prepareQuery(query);
	if (!query) throw new Error("Grounder search query must not be empty");
	const apiKey = await getApiKey(options.signal);
	const numResults = normalizeSearchResultCount(options.numResults);
	const purpose = options.objective?.trim();
	const headers: Record<string, string> = {
		Accept: "application/json",
		"Content-Type": "application/json",
		"User-Agent": GROUNDER_CLIENT,
		...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
	};
	const activityId = activityMonitor.logStart({ type: "api", query });
	const timeoutSignal = AbortSignal.timeout(SEARCH_TIMEOUT_MS);
	let response: Response;
	let entries: GrounderResult[];
	try {
		response = await fetchWithCredentialRedirects(resolveProviderApiUrl("grounder", GROUNDER_SEARCH_URL, loadConfig().grounderBaseUrl), {
			method: "POST",
			headers,
			// The question, and the objective as `purpose` when there is one. Grounder returns at most 5 results and
			// takes no count or recency, so numResults trims the reply here and the domain filter is applied to the
			// returned addresses.
			body: JSON.stringify({ query, ...(purpose ? { purpose } : {}) }),
			signal: options.signal ? AbortSignal.any([timeoutSignal, options.signal]) : timeoutSignal,
		}, ["Authorization"]);
		if (!response.ok) {
			const errorText = redactCredential(describeError(await response.text()), apiKey).slice(0, 300);
			throw new Error(`Grounder error ${response.status}: ${errorText}${failureHint(response.status, Boolean(apiKey))}`);
		}
		let rawData: unknown;
		try {
			rawData = await response.json();
		} catch (err) {
			// Preserve transport and cancellation errors for routing; a syntax error can quote the body.
			if (!(err instanceof SyntaxError)) throw err;
			throw new Error("Grounder returned invalid JSON");
		}
		entries = parseResponse(rawData);
	} catch (err) {
		if (options.signal?.aborted) {
			activityMonitor.logComplete(activityId, 0);
			throw new Error("Aborted");
		}
		const message = errorMessage(err);
		const providerTimeout = timeoutSignal.aborted || (err instanceof Error && err.name === "TimeoutError");
		const outgoing = providerTimeout
			? new Error(`Grounder request timed out after ${Math.round(SEARCH_TIMEOUT_MS / 1000)}s`)
			: (() => {
				const redactedMessage = redactCredential(message, apiKey);
				if (redactedMessage === message && err instanceof Error) return err;
				const redactedError = new Error(redactedMessage);
				if (err instanceof Error) redactedError.name = err.name;
				return redactedError;
			})();
		activityMonitor.logError(activityId, redactCredential(errorMessage(outgoing), apiKey));
		throw outgoing;
	}
	activityMonitor.logComplete(activityId, response.status);
	const mapped: MappedResult[] = [];
	const seen = new Set<string>();
	for (const entry of entries) {
		if (!entry || typeof entry !== "object") continue;
		if (typeof entry.url !== "string" || !entry.url) continue;
		const resultUrl = URL.parse(entry.url.trim());
		if (!resultUrl || (resultUrl.protocol !== "http:" && resultUrl.protocol !== "https:")) continue;
		if (seen.has(resultUrl.href)) continue;
		seen.add(resultUrl.href);
		mapped.push({
			title: text(entry.title),
			url: resultUrl.href,
			snippet: text(entry.text).slice(0, MAX_SNIPPET_CHARS),
			content: typeof entry.text === "string" ? entry.text : "",
			publishedDate: typeof entry.published_date === "string" && entry.published_date.trim()
				? entry.published_date.trim().slice(0, 10)
				: null,
		});
	}
	const kept = applyDomainFilter(mapped, options.domainFilter)
		.slice(0, numResults)
		.map((result, index) => ({ ...result, title: result.title || `Source ${index + 1}` }));
	const results: SearchResponse["results"] = kept.map(({ title, url, snippet }) => ({ title, url, snippet }));
	// A result's date follows its source line in the shared `Published:` form.
	const answer = kept
		.map(result => formatSearchResultsAsAnswer([result]) + (result.publishedDate ? `\nPublished: ${result.publishedDate}` : ""))
		.join("\n\n");
	const searchResponse: SearchResponse = { answer, results };
	if (options.includeContent) {
		const inlineContent = mapInlineContent(kept);
		if (inlineContent.length > 0) searchResponse.inlineContent = inlineContent;
	}
	return searchResponse;
}

// Grounder sends each result's whole page text, so it is returned as the page's content and the page is not
// fetched again. A result with no text is left out, and only its page is fetched.
function mapInlineContent(results: readonly MappedResult[]): ExtractedContent[] {
	return results.flatMap(result => result.content.trim().length > 0
		? [{ url: result.url, title: result.title, content: result.content, error: null }]
		: []);
}
