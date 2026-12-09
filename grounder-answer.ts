import { createHash, randomBytes } from "node:crypto";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { citation, heading, readNotCited, sourceLists, WAYS, wayFrom, type Way } from "./grounder-display.ts";

/**
 * Grounder's two boxes under a finished answer: the Sources lists of the Grounder results the answer cites, by the way each
 * came, and "Tried, not used". The searches of one prompt are kept in memory for its session, and the lists are added to the
 * answer itself when it ends, so the person sees them and later turns keep them. A prompt that made no Grounder search gets
 * nothing. The rules are those of Grounder's Hermes plugin.
 */

/** Asked of the model once a prompt, on its first Grounder search, since the lists are written under the answer. */
export const NO_LIST_REQUEST = "End the answer with its last sentence: write no Sources, References or Citations list, since Grounder adds the lists of every cited result's title and link under the answer, by the way each came, with what was tried and not used, and one you write costs tokens for nothing.";

/** One kept result of a search, as its citation and its Sources line need it. */
export interface RecordedResult {
	url: string;
	title: string;
	date: string | null;
	from: string;
}

/** One Grounder search of a prompt. */
export interface RecordedSearch {
	/** When it started, in milliseconds since the epoch. */
	from: number;
	/** The milliseconds each way took in it. */
	ways: Record<Way, number>;
	/** The heading words for why its web fallback ran, or "". */
	why: string;
	tried: string[];
	results: RecordedResult[];
}

interface PromptState {
	token: string;
	prompt: string;
	searches: RecordedSearch[];
	asked: boolean;
}

const KEPT_SESSIONS = 64;
const MAX_PROMPT_CHARS = 2_000;
const MAX_MODEL_CHARS = 80;
const prompts = new Map<string, PromptState>();
// Makes the tokens below random to everyone: they cannot be worked back to a pi id, and last only as long as this process.
const SALT = randomBytes(16);

function sessionOf(ctx: unknown): string {
	try {
		const id = (ctx as ExtensionContext | undefined)?.sessionManager?.getSessionId?.();
		return typeof id === "string" ? id : "";
	} catch {
		return "";
	}
}

function cut(text: string, max: number): string {
	let kept = text.trim().slice(0, max);
	const last = kept.charCodeAt(kept.length - 1);
	if (last >= 0xd800 && last <= 0xdbff) kept = kept.slice(0, -1);
	return kept.trim();
}

/** Starts a prompt's state for its session: a new random token, and the user's words when a person sent the prompt. */
export function startPrompt(sessionId: string, prompt: string): void {
	if (!sessionId) return;
	prompts.delete(sessionId);
	prompts.set(sessionId, { token: randomBytes(16).toString("hex"), prompt: cut(prompt, MAX_PROMPT_CHARS), searches: [], asked: false });
	while (prompts.size > KEPT_SESSIONS) prompts.delete(prompts.keys().next().value!);
}

export function endPrompt(sessionId: string): void {
	prompts.delete(sessionId);
}

/**
 * Keeps a search for the prompt the call runs in. True when the model should be asked, in this search's text, to write no
 * list of its own: the prompt's first search. Nothing is kept, and nothing asked, outside a prompt this extension saw start.
 */
export function recordSearch(ctx: unknown, search: RecordedSearch): boolean {
	const state = prompts.get(sessionOf(ctx));
	if (!state) return false;
	state.searches.push(search);
	// The request goes with a search that shows results, after its citation request.
	if (state.asked || !search.results.length) return false;
	state.asked = true;
	return true;
}

const token = (...parts: string[]): string => createHash("sha256").update(Buffer.concat([SALT, Buffer.from(parts.join("\0"))])).digest("hex").slice(0, 32);

/** The usage context of a search: a token for the session and one for the prompt, the model, and the user's words. */
export function usageContext(ctx: unknown): Record<string, unknown> | null {
	const session = sessionOf(ctx);
	if (!session) return null;
	const state = prompts.get(session);
	const model = (ctx as ExtensionContext | undefined)?.model?.id;
	const context: Record<string, unknown> = {
		session_ref: token(session),
		...(state ? { prompt_ref: token(session, state.token) } : {}),
		...(typeof model === "string" && model.trim() ? { agent: { model: model.trim().slice(0, MAX_MODEL_CHARS) } } : {}),
		...(state?.prompt ? { prompt_content: state.prompt } : {}),
	};
	return context;
}

/** The milliseconds a set of searches took, the time two that ran together shared counted once. */
function waited(spans: ReadonlyArray<{ from: number; ms: number }>): number {
	let total = 0;
	let end: number | null = null;
	for (const [start, finish] of spans.filter(span => span.ms > 0).map(span => [span.from, span.from + span.ms]).sort((a, b) => a[0]! - b[0]! || a[1]! - b[1]!)) {
		const begin = end === null ? start! : Math.max(start!, end);
		total += Math.max(0, finish! - begin);
		end = end === null ? finish! : Math.max(end, finish!);
	}
	return Math.round(total);
}

/** The headings under one answer: each way's time over the prompt's searches, and why the web fallback ran (the first search that says). */
export function promptHeadings(searches: readonly RecordedSearch[]): Record<Way, string> {
	const why = searches.find(search => search.why)?.why ?? "";
	return Object.fromEntries(WAYS.map(way => [way, heading(way, waited(searches.map(search => ({ from: search.from, ms: search.ways[way] }))), why)])) as Record<Way, string>;
}

/** A page's address as Grounder compares addresses: no scheme, `www.` or fragment, the query's parts in order. */
export function pageKey(url: string): string {
	const parsed = URL.parse(url.trim());
	if (!parsed) return url.trim();
	let host = parsed.hostname.toLowerCase().replace(/\.$/, "");
	for (const prefix of ["www.", "m.", "amp.", "mobile."]) {
		if (host.startsWith(prefix) && host.length > prefix.length + 3) {
			host = host.slice(prefix.length);
			break;
		}
	}
	const path = parsed.pathname.replace(/\/{2,}/g, "/").replace(/\/amp\/?$/i, "").replace(/\/+$/, "");
	const query = parsed.search.slice(1);
	return query ? `${host}${path}?${query.split("&").sort().join("&")}` : `${host}${path}`;
}

/**
 * A page's address as the lists under an answer tell two results apart: the page key without case and without a trailing slash,
 * so one page a search returned twice (`.../a` and `.../A/`, or `?id=1` and `?id=1/`) is one source and one line.
 */
export function samePage(url: string): string {
	return pageKey(url).toLowerCase().replace(/\/+$/, "");
}

/** Each run of percent escapes decoded, a malformed one left as written. */
function decoded(text: string): string {
	return text.replace(/(?:%[0-9a-f]{2})+/gi, (escapes) => {
		try {
			return decodeURIComponent(escapes);
		} catch {
			return escapes;
		}
	});
}

/** The key a cited address is matched on: the same-page key with its path percent-decoded, so `%28` and `(` are one address. */
export function matchKey(url: string): string {
	const key = samePage(url);
	// A key is host, then path, then `?` and query; a host holds neither `/` nor `?`.
	const queryAt = key.indexOf("?") < 0 ? key.length : key.indexOf("?");
	const pathAt = key.indexOf("/") < 0 || key.indexOf("/") > queryAt ? queryAt : key.indexOf("/");
	return `${key.slice(0, pathAt)}${decoded(key.slice(pathAt, queryAt))}${key.slice(queryAt)}`;
}

/** Only an http(s) address with a host is listed, as Hermes's plugin lists them. */
function isWebAddress(url: string): boolean {
	const parsed = URL.parse(url.trim());
	return Boolean(parsed && (parsed.protocol === "http:" || parsed.protocol === "https:") && parsed.hostname);
}

/** An address as found in text, without the punctuation or emphasis that ends its sentence or closes its markdown link. */
function trimAddress(found: string): string {
	let address = found;
	for (;;) {
		const last = address.at(-1);
		if (last && ".,;:!?]}*_".includes(last)) address = address.slice(0, -1);
		else if (last === ")" && address.split(")").length > address.split("(").length) address = address.slice(0, -1);
		else return address;
	}
}

// Code, which is never a citation: a fenced block (to its closing fence, or the end of the text) and an inline span.
const CODE = /(?:```|~~~)[\s\S]*?(?:```|~~~|$)|(`+)(?!`)(?:(?!\n\n)[\s\S])+?(?<!`)\1(?!`)/g;
const ADDRESS = /https?:\/\/[^\s<>"'`]+/gi;
// A heading or label that starts a Sources list the model wrote itself: the word alone on its line, or as a label with a colon.
const LISTED = /^[ \t>]*(?:#{1,6}[ \t]*)?(?:\*\*|__)?(?:sources|references|citations)(?:,[ \t]*(?:grounder direct|provider|web fallback)(?:[ \t]*\([^)\n]*\))?)?(?:\*\*|__)?[ \t]*(?::|$)/im;
// A "Tried, not used" heading or label the model wrote itself, from the lines Grounder's answer gave it: the list is not added a second time.
const TRIED_LISTED = /^[ \t>]*(?:#{1,6}[ \t]*)?(?:\*\*|__)?tried,?[ \t]+not[ \t]+used(?:\*\*|__)?[ \t]*(?::|$)/im;

/** The pages an answer links to or names by address, outside code. */
export function citedPages(text: string): Set<string> {
	const pages = new Set<string>();
	for (const match of text.replace(CODE, " ").matchAll(ADDRESS)) {
		pages.add(matchKey(trimAddress(match[0])));
	}
	return pages;
}

/**
 * The two boxes under an answer: each Grounder result it cites, once, under the heading of the way it came; then what was tried
 * and not used, first each Grounder direct result it did not cite. A result is cited by its address, bare or linked, or by its
 * address without the query. When the answer wrote its own Sources list, neither the lists nor those lines are added, and
 * "Tried, not used" shows only under a Sources list or the answer's own. When the answer wrote its own "Tried, not used" list,
 * that list is not added again.
 */
export function answerLists(text: string, searches: readonly RecordedSearch[]): string {
	const sources = new Map<string, RecordedResult>();
	for (const search of searches) {
		for (const result of search.results) if (isWebAddress(result.url) && !sources.has(samePage(result.url))) sources.set(samePage(result.url), result);
	}
	const listed = LISTED.test(text);
	let used: Array<{ citation: string; from: string }> = [];
	let unread: string[] = [];
	if (!listed) {
		const pages = citedPages(text);
		const cited = (url: string): boolean => pages.has(matchKey(url)) || pages.has(matchKey(url.split("?")[0]!));
		const ordered = [...sources.values()];
		used = ordered.filter(result => cited(result.url))
			.map(result => ({ citation: citation({ title: result.title, url: result.url, published_date: result.date }), from: result.from }));
		unread = ordered.filter(result => !cited(result.url) && wayFrom(result.from) === "direct").map(result => readNotCited(result.url));
	}
	const tried = TRIED_LISTED.test(text) ? [] : [...new Set([...unread, ...searches.flatMap(search => search.tried)])];
	return sourceLists(used, tried, promptHeadings(searches), listed);
}

type Content = { type: string; text?: string };

const LIST_HEADING = /^(?:Sources, (?:Grounder direct|provider|web fallback)(?: \([^)\n]*\))?:|Tried, not used:)$/;

/** True for text that is only the lists this extension writes: headings, their lines, and blank lines between. */
export function isAnswerLists(markdown: string): boolean {
	const lines = markdown.trim().split("\n");
	return LIST_HEADING.test(lines[0] ?? "") && lines.every(line => line === "" || LIST_HEADING.test(line) || line.startsWith("- "));
}

/** On screen, a blank line before the lists under an answer. */
export function gapBeforeLists(markdown: string, context?: { messageType?: string; isStreaming?: boolean }): string {
	return context?.messageType === "assistant" && !context.isStreaming && isAnswerLists(markdown) ? `\n${markdown}` : markdown;
}

/** Adds the boxes after a finished answer that made Grounder searches, as one more text block; the answer's own blocks are untouched. */
export function registerGrounderAnswerLists(pi: ExtensionAPI): void {
	pi.on("before_agent_start", (event, ctx) => {
		const custom = (event as { messageType?: string }).messageType === "custom";
		startPrompt(sessionOf(ctx), custom ? "" : event.prompt ?? "");
	});
	pi.on("message_end", (event, ctx) => {
		const message = event.message as { role?: string; content?: unknown; stopReason?: string };
		if (message.role !== "assistant" || !Array.isArray(message.content)) return;
		const content = message.content as Content[];
		if (content.some(block => block.type === "toolCall") || (message.stopReason !== "stop" && message.stopReason !== "length")) return;
		const state = prompts.get(sessionOf(ctx));
		if (!state || !state.searches.length) return;
		const searches = state.searches;
		state.searches = [];
		state.asked = false;
		const text = content.filter(block => block.type === "text" && typeof block.text === "string").map(block => block.text).join("\n\n");
		if (!text.trim()) return;
		const boxes = answerLists(text, searches);
		if (!boxes) return;
		return { message: { ...event.message, content: [...content, { type: "text", text: `\n${boxes}` }] } as typeof event.message };
	});
	// pi shows each text block of an answer trimmed, with no blank line between two of them, so the lists would run
	// on from the answer's last line. A blank line is put back before them on screen only; the stored block is as written.
	if (typeof pi.registerMarkdownTransformer === "function") pi.registerMarkdownTransformer(gapBeforeLists);
	pi.on("agent_settled", (_event, ctx) => {
		const state = prompts.get(sessionOf(ctx));
		if (state) {
			state.searches = [];
			state.asked = false;
		}
	});
}
