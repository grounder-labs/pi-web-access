import { existsSync, readFileSync } from "node:fs";
import { activityMonitor } from "./activity.ts";
import { redactCredential, resolveCredential } from "./credential-source.ts";
import { applyDomainFilter, normalizeDomain } from "./domain-filter-normalization.ts";
import type { ExtractedContent, ExtractOptions } from "./extract.ts";
import { NO_LIST_REQUEST, recordSearch, usageContext } from "./grounder-answer.ts";
import { CITE_REMINDER, citation, creditText, fallbackWhy, fromOf, headings, oneLine, providerName, TRIED_HEADING, triedNotUsed, WAYS, wayFrom, wayTimes } from "./grounder-display.ts";
import type { SearchOptions, SearchResponse } from "./perplexity.ts";
import { formatSearchResultsAsAnswer } from "./search-answer-formatting.ts";
import { normalizeSearchResultCount } from "./search-result-count-normalization.ts";
import { loadConfiguredFetchContentUserAgent, loadFetchContentDomainPolicy, loadSsrfConfig, validateRemoteUrl } from "./ssrf-protection.ts";
import { fetchWithCredentialRedirects, getWebSearchConfigPath, isRecord, resolveProviderApiUrl } from "./utils.ts";

// Grounder sends each question to sources it chose by hand.
// Without a key it uses Grounder's free searches, which are limited per day; a key searches on the
// person's Grounder account.
const GROUNDER_SEARCH_URL = "https://api.grounder.net/v1/search";
const GROUNDER_SETTINGS_URL = "https://api.grounder.net/v1/search/settings";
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
	grounderFormat?: unknown;
	grounderUserAgent?: unknown;
	grounderShareUsageContext?: unknown;
}

interface GrounderResult {
	title?: unknown;
	url?: unknown;
	text?: unknown;
	published_date?: unknown;
	provenance?: unknown;
}

/** The parts of a search's reply the display reads, each kept only when it has the expected shape. */
interface DisplayBody {
	routing?: { mode?: string | null };
	usage?: { steps?: unknown };
	note?: unknown;
	topics?: Array<Record<string, never>>;
	direct?: { format?: string | null; pages?: Array<Record<string, never>>; note?: unknown };
	closed?: Array<Record<string, never>>;
	unread?: Array<Record<string, unknown>>;
	citation_request?: unknown;
}

export interface GrounderSearchOptions extends SearchOptions {
	/** Return each result's whole page text as inline content, so its page need not be fetched again. */
	includeContent?: boolean;
	/** The goal the search serves, sent as Grounder's `purpose`. */
	objective?: string;
	/** The pi context of the tool call, when there is one: its session, model and prompt. */
	extensionContext?: unknown;
}

/** One mapped result, with the page text and date kept until the reply is built. */
interface MappedResult {
	title: string;
	url: string;
	snippet: string;
	content: string;
	publishedDate: string | null;
	/** The title and date as Grounder sent them, for the citation. */
	citeTitle: string;
	citeDate: string | null;
	/** Where the result came from, which puts it under its Sources heading. */
	from: string;
	/** The credit the source's terms ask for, or "". */
	credit: string;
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

function parseResponse(value: unknown): { entries: GrounderResult[]; body: DisplayBody } {
	if (!value || typeof value !== "object" || Array.isArray(value)) throw invalidResponse("expected an object envelope");
	const envelope = value as Record<string, unknown>;
	if (!Array.isArray(envelope.results)) throw invalidResponse("expected results array");
	return { entries: envelope.results as GrounderResult[], body: displayBody(envelope) };
}

const records = (value: unknown): Array<Record<string, never>> | undefined =>
	Array.isArray(value) ? value.filter(isRecord) as Array<Record<string, never>> : undefined;
const textOrNull = (value: unknown): string | null => (typeof value === "string" ? value : null);

function displayBody(envelope: Record<string, unknown>): DisplayBody {
	const direct = isRecord(envelope.direct) ? envelope.direct : null;
	return {
		...(isRecord(envelope.routing) ? { routing: { mode: textOrNull(envelope.routing.mode) } } : {}),
		...(isRecord(envelope.usage) ? { usage: { steps: envelope.usage.steps } } : {}),
		note: envelope.note,
		...(records(envelope.topics) ? { topics: records(envelope.topics) } : {}),
		...(direct ? { direct: { format: textOrNull(direct.format), ...(records(direct.pages) ? { pages: records(direct.pages) } : {}), note: direct.note } } : {}),
		...(records(envelope.closed) ? { closed: records(envelope.closed) } : {}),
		...(records(envelope.unread) ? { unread: records(envelope.unread) } : {}),
		citation_request: envelope.citation_request,
	};
}

/** The credit a result's licence asks for, as one line, or "". */
function creditOf(entry: GrounderResult): string {
	const provenance = isRecord(entry.provenance) ? entry.provenance : {};
	const licence = isRecord(provenance.licence) ? provenance.licence : {};
	const credit = oneLine(licence.credit);
	if (!credit) return "";
	const name = oneLine(licence.name);
	return creditText({ credit, ...(name ? { name } : {}) });
}

function fromOfEntry(entry: GrounderResult, body: DisplayBody): string {
	const provenance = isRecord(entry.provenance) ? entry.provenance : {};
	return fromOf({ provenance: { provider: textOrNull(provenance.provider), topic: textOrNull(provenance.topic) } }, providerName, body.direct?.format);
}

/** One result in the answer: its text and source line, its date, how to cite it, and where it came from. */
function answerEntry(result: MappedResult): string {
	return [
		formatSearchResultsAsAnswer([result]),
		...(result.publishedDate ? [`Published: ${result.publishedDate}`] : []),
		`Cite as: ${citation({ title: result.citeTitle, url: result.url, published_date: result.citeDate })}`,
		...(result.credit ? [`Credit: ${result.credit}`] : []),
		...(result.from ? [`From: ${result.from}`] : []),
	].join("\n");
}

// Why Grounder could not read a page, by the reason the reply's `unread` gives: the words of Grounder's Hermes plugin.
const UNREAD_NOTES: Readonly<Record<string, string>> = {
	not_found: "Grounder could not read this page: it does not exist (the site answers 404). Search for its right address.",
	refused: "Grounder could not read this page: its site does not allow readers.",
	timed_out: "Grounder could not read this page in time: the site was too slow. Try again.",
};
const NOT_READ_NOTE = "Grounder could not read this page, or its site does not allow it.";
const NOT_READ_MIXED_NOTE = "Grounder could not read these pages, or their sites do not allow it.";
const FOUND_NO_PAGE_NOTE = "Grounder found no page it could read. It made no other search.";

/** Why no page was read, one sentence for all of them: the reason they share, or the sentence that covers every reason. */
function unreadNote(unread: ReadonlyArray<Record<string, unknown>>): string | null {
	if (!unread.length) return null;
	const reasons = new Set(unread.map(page => (typeof page.reason === "string" ? page.reason : "")));
	if (unread.length > 1 && reasons.size > 1) return NOT_READ_MIXED_NOTE;
	const [reason = ""] = reasons;
	const note = Object.hasOwn(UNREAD_NOTES, reason) ? UNREAD_NOTES[reason]! : NOT_READ_NOTE;
	return unread.length === 1 ? note : note.replace("this page", "these pages");
}

/** Whether the reply says something of its own about a search that showed nothing: a source's note, its own note, or a closed site. */
function saysWhy(body: DisplayBody): boolean {
	return Boolean((body.topics ?? []).some(topic => text((topic as Record<string, unknown>).note))
		|| text(body.direct?.note) || text(body.note)
		|| (body.closed ?? []).some(entry => text((entry as Record<string, unknown>).site) && text((entry as Record<string, unknown>).reason)));
}

/** What the answer says when the search showed no result: why no page was read, or, for a site search, that none was found. */
function emptyNotes(body: DisplayBody, readingSite: boolean): string[] {
	const unread = unreadNote(body.unread ?? []);
	if (unread) return [unread];
	return readingSite && !saysWhy(body) ? [FOUND_NO_PAGE_NOTE] : [];
}

/**
 * The answer text: the results under the Sources heading of the way each came, then "Tried, not used" when the
 * reply gives lines for it, then the sentence that asks the model to cite each result it uses. A search that showed
 * no result says why, when it can.
 */
function buildAnswer(kept: readonly MappedResult[], body: DisplayBody, askNoList = false, readingSite = false): string {
	const heads = headings(body);
	const blocks = WAYS.flatMap(way => {
		const entries = kept.filter(result => wayFrom(result.from) === way).map(answerEntry);
		return entries.length ? [`${heads[way]}\n${entries.join("\n\n")}`] : [];
	});
	const tried = triedNotUsed(body, providerName);
	if (tried.length) blocks.push([TRIED_HEADING, ...tried.map(line => `- ${line}`)].join("\n"));
	if (!kept.length) blocks.push(...emptyNotes(body, readingSite));
	// pi's own words, which name the "Cite as" line it prints; a reply's own citation request may not.
	if (kept.length) blocks.push(`${CITE_REMINDER}${askNoList ? ` ${NO_LIST_REQUEST}` : ""}`);
	return blocks.join("\n\n");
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

/** The headers of every Grounder request: JSON both ways, this extension's name, and the key as a Bearer token when there is one. */
function grounderHeaders(apiKey: string | null): Record<string, string> {
	return {
		Accept: "application/json",
		"Content-Type": "application/json",
		"User-Agent": GROUNDER_CLIENT,
		...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
	};
}

// Grounder answers 400 to a longer site.
const MAX_SITE_CHARS = 253;

/**
 * The one site a domain filter names, sent as Grounder's `site` so Grounder finds the page on it: only when exactly one
 * domain is included. Exclusions do not count, and the whole filter is still applied to the reply.
 */
function siteOf(domainFilter: readonly string[] | undefined): string | null {
	const included = new Set((domainFilter ?? [])
		.filter(raw => !raw.trim().startsWith("-"))
		.map(raw => normalizeDomain(raw))
		.filter((domain): domain is string => Boolean(domain)));
	const [site] = included;
	return included.size === 1 && site && site.length <= MAX_SITE_CHARS ? site : null;
}

/**
 * A one-site search has Grounder read the page it finds, so it goes as a read does: with the person's own user agent,
 * found as a read finds it, and the read's format. With no user agent the site is not sent and the search goes out without it.
 */
async function siteReadOf(site: string | null, apiKey: string | null, signal?: AbortSignal): Promise<{ site: string; user_agent?: string; format: GrounderFormat } | null> {
	if (!site) return null;
	const format = loadGrounderFormat();
	let agent: { send: string | undefined } | null;
	try {
		const timeout = AbortSignal.timeout(SEARCH_TIMEOUT_MS);
		agent = await readUserAgent(apiKey, signal ? AbortSignal.any([timeout, signal]) : timeout);
	} catch (err) {
		// A setting that is not a user agent stops the search, as it stops a read; a settings call that failed sends no site.
		if (signal?.aborted) throw new Error("Aborted");
		if (isGrounderConfigError(err)) throw err;
		agent = null;
	}
	if (!agent) return null;
	return { site, ...(agent.send ? { user_agent: agent.send } : {}), format };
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
	const siteRead = await siteReadOf(siteOf(options.domainFilter), apiKey, options.signal);
	const headers = grounderHeaders(apiKey);
	// Usage context goes only with the person's own `true` for grounderShareUsageContext.
	const context = loadConfig().grounderShareUsageContext === true ? usageContext(options.extensionContext) : null;
	const startedAt = Date.now();
	const activityId = activityMonitor.logStart({ type: "api", query });
	const timeoutSignal = AbortSignal.timeout(SEARCH_TIMEOUT_MS);
	let response: Response;
	let entries: GrounderResult[];
	let body: DisplayBody;
	try {
		response = await fetchWithCredentialRedirects(resolveProviderApiUrl("grounder", GROUNDER_SEARCH_URL, loadConfig().grounderBaseUrl), {
			method: "POST",
			headers,
			// The question, a one-site domain filter as `site`, and the objective as `purpose` when there is one.
			// Grounder returns at most 5 results and takes no count or recency, so numResults trims the reply here and
			// the whole domain filter is applied to the returned addresses.
			body: JSON.stringify({ query, ...(siteRead ?? {}), ...(purpose ? { purpose } : {}), ...(context ? { context } : {}) }),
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
		({ entries, body } = parseResponse(rawData));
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
			citeTitle: typeof entry.title === "string" ? entry.title : "",
			citeDate: typeof entry.published_date === "string" && entry.published_date.trim() ? entry.published_date.trim() : null,
			from: fromOfEntry(entry, body),
			credit: creditOf(entry),
		});
	}
	const kept = applyDomainFilter(mapped, options.domainFilter)
		.slice(0, numResults)
		.map((result, index) => ({ ...result, title: result.title || `Source ${index + 1}` }));
	const results: SearchResponse["results"] = kept.map(({ title, url, snippet }) => ({ title, url, snippet }));
	const askNoList = recordSearch(options.extensionContext, {
		from: startedAt,
		ways: wayTimes(body),
		why: fallbackWhy(body.note),
		tried: triedNotUsed(body, providerName),
		results: kept.map(result => ({ url: result.url, title: result.citeTitle, date: result.citeDate, from: result.from })),
	});
	const answer = buildAnswer(kept, body, askNoList, Boolean(siteRead));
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

// ---- fetch_content: reading named pages through Grounder ----

const GROUNDER_FORMATS = ["full-page", "highlights", "summary"] as const;
export type GrounderFormat = typeof GROUNDER_FORMATS[number];
// fetch_content asks for a page, so the whole page is the default; a summary or highlights is an opt-in.
const DEFAULT_GROUNDER_FORMAT: GrounderFormat = "full-page";
const READ_TIMEOUT_MS = 60_000;
const SAVED_AGENT_TTL_MS = 30_000;
const UNREAD_REASONS: Record<string, string> = {
	not_found: "the page was not found",
	refused: "the site refuses readers",
	timed_out: "the read timed out",
	unreadable: "no text came back",
};

/** A setting of the Grounder fetch provider that is not valid. It stops the read instead of moving on to the next provider. */
export class GrounderConfigError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "GrounderConfigError";
	}
}

export function isGrounderConfigError(err: unknown): boolean {
	return err instanceof GrounderConfigError;
}

/** `grounderFormat` from web-search.json: the shape Grounder returns a read page in. */
export function loadGrounderFormat(): GrounderFormat {
	const value = loadConfig().grounderFormat;
	if (value === undefined) return DEFAULT_GROUNDER_FORMAT;
	if (typeof value !== "string" || !GROUNDER_FORMATS.includes(value as GrounderFormat)) {
		throw new GrounderConfigError(`grounderFormat in ${CONFIG_PATH} must be one of: ${GROUNDER_FORMATS.join(", ")}`);
	}
	return value as GrounderFormat;
}

function userAgentSetting(value: unknown, label: string): string | undefined {
	if (value === undefined || value === null) return undefined;
	if (typeof value !== "string" || value.trim().length === 0 || value.trim().length > 512 || !/^[\x20-\x7e]+$/.test(value.trim())) {
		throw new GrounderConfigError(`${label} must be a non-empty string of at most 512 printable ASCII characters`);
	}
	return value.trim();
}

let savedAgentCache: { key: string; at: number; userAgent: string | null } | null = null;

/** The user agent saved on the person's Grounder account, or null when none is saved. Kept for a short while per key. */
async function savedUserAgent(apiKey: string, signal: AbortSignal): Promise<string | null> {
	if (savedAgentCache && savedAgentCache.key === apiKey && Date.now() - savedAgentCache.at < SAVED_AGENT_TTL_MS) return savedAgentCache.userAgent;
	const response = await fetchWithCredentialRedirects(resolveProviderApiUrl("grounder", GROUNDER_SETTINGS_URL, loadConfig().grounderBaseUrl), {
		method: "GET",
		headers: { Accept: "application/json", "User-Agent": GROUNDER_CLIENT, Authorization: `Bearer ${apiKey}` },
		signal,
	}, ["Authorization"]);
	if (!response.ok) {
		const errorText = redactCredential(describeError(await response.text()), apiKey).slice(0, 300);
		throw new Error(`Grounder settings error ${response.status}: ${errorText}${failureHint(response.status, true)}`);
	}
	const data: unknown = await response.json().catch(() => null);
	const direct = isRecord(data) && isRecord(data.direct) ? data.direct : null;
	const userAgent = direct && typeof direct.user_agent === "string" && direct.user_agent.trim() ? direct.user_agent : null;
	savedAgentCache = { key: apiKey, at: Date.now(), userAgent };
	return userAgent;
}

/**
 * The user agent a read sends. Grounder reads a page with the reader's own user agent, never one it makes up:
 * 1. `GROUNDER_USER_AGENT`, else `grounderUserAgent` in web-search.json (the variable wins, as API keys' do);
 * 2. `fetchContent.userAgent`, when the person set it (this extension's built-in default is not theirs, so it never counts);
 * 3. with a key, the one saved on the person's Grounder account: the read then sends none and Grounder uses the saved one.
 * With none of these the page is not sent to Grounder at all.
 */
async function readUserAgent(apiKey: string | null, signal: AbortSignal): Promise<{ send: string | undefined } | null> {
	const own = userAgentSetting(process.env.GROUNDER_USER_AGENT, "GROUNDER_USER_AGENT")
		?? userAgentSetting(loadConfig().grounderUserAgent, `grounderUserAgent in ${CONFIG_PATH}`)
		?? loadConfiguredFetchContentUserAgent();
	if (own) return { send: own };
	if (apiKey && await savedUserAgent(apiKey, signal)) return { send: undefined };
	return null;
}

const NO_USER_AGENT = "Grounder reads a page with your own browser's user agent, and none is set. Set grounderUserAgent in "
	+ `${CONFIG_PATH} or GROUNDER_USER_AGENT to your browser's user agent, or save one on your Grounder account and set a key`;

function hostAndPath(value: string): string | null {
	const url = URL.parse(value.trim()) ?? URL.parse(`https://${value.trim()}`);
	if (!url) return null;
	return `${url.hostname.toLowerCase().replace(/^www\./, "")}${url.pathname.replace(/\/+$/, "")}${url.search}`;
}

/** The read's pages that are this address: the address as asked, the address it ended at, or the same host and path. */
function pageMatches(asked: string, finalUrl: string | null) {
	const forms = new Set([asked, ...(finalUrl ? [finalUrl] : [])].map(hostAndPath).filter((form): form is string => form !== null));
	return (url: unknown, canonical?: unknown): boolean => [url, canonical].some(value => {
		if (typeof value !== "string" || !value) return false;
		const form = hostAndPath(value);
		return form !== null && forms.has(form);
	});
}

function unreadReason(data: Record<string, unknown>, matches: (url: unknown) => boolean): string | null {
	const unread = Array.isArray(data.unread) ? data.unread : [];
	const entry = unread.find((item): item is Record<string, unknown> => isRecord(item) && matches(item.url));
	if (entry) return UNREAD_REASONS[String(entry.reason)] ?? String(entry.reason ?? "unknown reason");
	const pages = isRecord(data.direct) && Array.isArray(data.direct.pages) ? data.direct.pages : [];
	const page = pages.find((item): item is Record<string, unknown> => isRecord(item) && matches(item.url) && item.status === "not_read");
	if (page) return text(page.problem) || text(page.reason) || "no text came back";
	return null;
}

/**
 * Read one page through Grounder (`POST /v1/search` with `urls`). pi-web-access fetches each address on its own, so every
 * request names one page and Grounder's limit of pages a request is never reached. A page Grounder could not read is an error
 * naming why, not an empty page, so fetchRouting moves on to its next provider.
 */
export async function extractWithGrounder(
	url: string,
	signal?: AbortSignal,
	options: Pick<ExtractOptions, "timeoutMs" | "lookup" | "prompt"> = {},
): Promise<ExtractedContent> {
	const format = loadGrounderFormat();
	const apiKey = await getApiKey(signal);
	const timeoutMs = options.timeoutMs ?? READ_TIMEOUT_MS;
	const timeoutSignal = AbortSignal.timeout(timeoutMs);
	const requestSignal = signal ? AbortSignal.any([timeoutSignal, signal]) : timeoutSignal;
	const activityId = activityMonitor.logStart({ type: "fetch", url });
	try {
		const agent = await readUserAgent(apiKey, requestSignal);
		if (!agent) throw new Error(NO_USER_AGENT);
		const ssrf = loadSsrfConfig();
		await validateRemoteUrl(url, {
			allowRanges: ssrf.allowRanges,
			trustEnvProxy: ssrf.trustEnvProxy,
			domainPolicy: loadFetchContentDomainPolicy(),
			...(options.lookup ? { lookup: options.lookup } : {}),
		});
		// The question the page is read for: the call's prompt, else one that names the page and asks nothing more.
		const query = prepareQuery(options.prompt ?? "") || prepareQuery(`What does ${url} say?`);
		const response = await fetchWithCredentialRedirects(resolveProviderApiUrl("grounder", GROUNDER_SEARCH_URL, loadConfig().grounderBaseUrl), {
			method: "POST",
			headers: grounderHeaders(apiKey),
			body: JSON.stringify({ query, urls: [url], ...(agent.send !== undefined ? { user_agent: agent.send } : {}), format }),
			signal: requestSignal,
		}, ["Authorization"]);
		if (!response.ok) {
			const errorText = redactCredential(describeError(await response.text()), apiKey).slice(0, 300);
			throw new Error(`Grounder read error ${response.status}: ${errorText}${failureHint(response.status, Boolean(apiKey))}`);
		}
		let data: unknown;
		try {
			data = await response.json();
		} catch (err) {
			if (!(err instanceof SyntaxError)) throw err;
			throw new Error("Grounder returned invalid JSON");
		}
		if (!isRecord(data) || !Array.isArray(data.results)) throw invalidResponse("expected results array");
		const pages = isRecord(data.direct) && Array.isArray(data.direct.pages) ? data.direct.pages : [];
		const asked = pages.find((page): page is Record<string, unknown> => isRecord(page) && typeof page.url === "string" && hostAndPath(page.url) === hostAndPath(url));
		const matches = pageMatches(url, asked && typeof asked.final_url === "string" ? asked.final_url : null);
		const why = unreadReason(data, matches);
		if (why) throw new Error(`Grounder could not read ${url}: ${why}`);
		// Highlights can come back as several parts of one page; they are joined in order.
		const parts = (data.results as unknown[]).filter((result): result is Record<string, unknown> =>
			isRecord(result) && matches(result.url, result.canonical_url) && typeof result.text === "string" && result.text.trim().length > 0);
		const content = parts.map(part => (part.text as string).trim()).join("\n\n");
		if (!content) throw new Error(`Grounder could not read ${url}: no text came back`);
		activityMonitor.logComplete(activityId, response.status);
		const title = parts.map(part => text(part.title)).find(Boolean) || (asked ? text(asked.title) : "");
		return { url, title, content, error: null };
	} catch (err) {
		if (signal?.aborted) {
			activityMonitor.logComplete(activityId, 0);
			throw new Error("Aborted");
		}
		const message = timeoutSignal.aborted || (err instanceof Error && err.name === "TimeoutError")
			? `Grounder read timed out after ${Math.round(timeoutMs / 1000)}s`
			: redactCredential(errorMessage(err), apiKey);
		activityMonitor.logError(activityId, message);
		if (err instanceof GrounderConfigError) throw err;
		throw new Error(message);
	}
}
