/**
 * What Grounder shows with a search's results: the Sources lists, one per way a result came, "Tried, not used", and how a result
 * is cited. The rules and every word are Grounder's own, ported unchanged from its reference implementation so that this
 * extension says what Grounder's other integrations say. The test replays Grounder's published display cases against them.
 */

/** A time as a person reads it: whole milliseconds under a second, else seconds to one decimal, a half rounded up. */
export function duration(ms: number): string {
	return ms >= 1000 ? `${(Math.floor((ms + 50) / 100) / 10).toFixed(1)} s` : `${ms} ms`;
}

const wholeMs = (value: unknown): number => (typeof value === "number" && Number.isInteger(value) && value > 0 ? value : 0);

type Maybe<T> = T | null | undefined;

const stepsOf = (body: { usage?: Maybe<{ steps?: unknown }> }): Array<{ step: string; ms: number }> =>
	(Array.isArray(body.usage?.steps) ? body.usage.steps as unknown[] : [])
		.map((one) => (one && typeof one === "object" ? one as { step?: unknown; latency_ms?: unknown } : {}))
		.filter((one) => typeof one.step === "string" && wholeMs(one.latency_ms))
		.map((one) => ({ step: one.step as string, ms: wholeMs(one.latency_ms) }));

export type FallbackFrom = "low_score" | "no_results" | "no_site" | "all_failed";
/** The sentence a search's `note` carries for each of these. */
export const WEB_NOTES: Readonly<Record<FallbackFrom, string>> = {
	low_score: "The sources Grounder chose for this kind of question did not hold the answer, so these results come from a web search.",
	no_results: "The sources Grounder chose for this kind of question returned nothing, so these results come from a web search.",
	no_site: "No source Grounder chose fits this question, so these results come from a web search.",
	all_failed: "The sources Grounder chose for this kind of question could not be reached, so these results come from a web search.",
};
/** The same, as a heading says it. */
export const FALLBACK_WHY: Readonly<Record<FallbackFrom, string>> = {
	low_score: "sources missed the answer", no_results: "sources found nothing", no_site: "no source fits", all_failed: "sources unreachable",
};
/** The heading's words for a search's `note`; "" for any other note. */
export function fallbackWhy(note: unknown): string {
	const from = (Object.keys(WEB_NOTES) as FallbackFrom[]).find((key) => WEB_NOTES[key] === note);
	return from ? FALLBACK_WHY[from] : "";
}

export type Way = "direct" | "provider" | "web";
export const WAYS: readonly Way[] = ["direct", "provider", "web"];
const WAY_WORDS: Readonly<Record<Way, string>> = { direct: "Grounder direct", provider: "provider", web: "web fallback" };
const WEB_TOPIC = "web";
const DIRECT = "Grounder direct";
const WEB_FROM = "web fallback · ";

/** A result's From, which the Sources lists go by. `name` turns a server id into its name. */
export function fromOf(result: { provenance?: Maybe<{ provider?: Maybe<string>; topic?: Maybe<string> }> }, name: (id: string) => string, format?: Maybe<string>): string {
	const provider = result.provenance?.provider ?? "";
	if (provider === "grounder-direct") return format ? `${DIRECT} · ${format}` : DIRECT;
	return result.provenance?.topic === WEB_TOPIC ? `${WEB_FROM}${name(provider)}` : name(provider);
}
/** The list a From puts its result in. */
export function wayFrom(from: string): Way {
	return from === DIRECT || from.startsWith(`${DIRECT} · `) ? "direct" : from.startsWith(WEB_FROM) ? "web" : "provider";
}

type Timed = { routing?: Maybe<{ mode?: Maybe<string> }>; usage?: Maybe<{ steps?: unknown }> };
/** The milliseconds of each list's heading, from the search's `usage.steps`. */
export function wayTimes(body: Timed): Record<Way, number> {
	const ms = (name: string) => stepsOf(body).filter((one) => one.step === name).reduce((sum, one) => sum + one.ms, 0);
	const found = ms("sources") + ms("licence");
	const direct = body.routing?.mode === "grounder-direct";
	return { direct: ms("pages") + ms("read") + (direct ? found : 0), provider: direct ? 0 : found, web: ms("web") };
}
/** One list's heading. */
export function heading(way: Way, ms = 0, why = ""): string {
	const about = [...(ms > 0 ? [duration(ms)] : []), ...(way === "web" && why ? [why] : [])];
	return `Sources, ${WAY_WORDS[way]}${about.length ? ` (${about.join(", ")})` : ""}:`;
}
/** The three headings of one search. */
export function headings(body: Timed & { note?: unknown }): Record<Way, string> {
	const times = wayTimes(body);
	const why = fallbackWhy(body.note);
	return { direct: heading("direct", times.direct), provider: heading("provider", times.provider), web: heading("web", times.web, why) };
}
export const TRIED_HEADING = "Tried, not used:";

/** The words for each signal a Tried line names. */
export const SIGNAL_WORDS: Readonly<Record<string, string>> = {
	"robots-rules": "its robots rules refuse it", "content-signal": "its content signals refuse it", "content-usage": "its content usage rules refuse it",
	"rsl-license": "its RSL licence refuses it", "robots-refused": "its site refuses readers", edge: "its site refuses readers", "page-read": "the page opts out",
	"page-optout": "the page opts out", "stop-list": "it is on Grounder's stop list",
};

type Tried = {
	topics?: Maybe<ReadonlyArray<{ id?: Maybe<string>; source?: Maybe<string>; server?: Maybe<string>; reached?: Maybe<string>; status?: Maybe<string>;
		dropped?: Maybe<ReadonlyArray<{ site?: Maybe<string>; signal?: Maybe<string> }>> }>>;
	direct?: Maybe<{ pages?: Maybe<ReadonlyArray<{ url?: Maybe<string>; status?: Maybe<string>; reason?: Maybe<string>; check?: Maybe<string> }>> }>;
	closed?: Maybe<ReadonlyArray<{ site?: Maybe<string> }>>;
};

const hostOf = (url: string): string => {
	try { return new URL(url).hostname.replace(/^www\./, ""); } catch { return url; }
};
const flat = (text: string): string => text.replace(/\s+/g, " ").trim().replace(/\.$/, "");

/** The Tried line of a Grounder direct page the answer did not cite. */
export const readNotCited = (url: string): string => `${hostOf(url)}, ${DIRECT}: read, not cited`;

/** The "Tried, not used" lines one search's response gives, once each. */
export function triedNotUsed(body: Tried, name: (id: string) => string): string[] {
	const refused = (body.direct?.pages ?? []).filter((page) => page.status === "not_read" && page.url && page.reason === "licence" && page.check && SIGNAL_WORDS[page.check]);
	const lines = [
		...refused.map((page) => `${hostOf(String(page.url))}, ${DIRECT}: dropped, ${SIGNAL_WORDS[String(page.check)]}`),
		...(body.topics ?? []).filter((topic) => topic.reached === "none" && topic.source).map((topic) => `${flat(String(topic.source))}, ${DIRECT}: not tried, no way in`),
		...(body.topics ?? []).flatMap((topic) => {
			const dropped = (topic.dropped ?? []).filter((one) => one.site && one.signal && SIGNAL_WORDS[one.signal]);
			const web = topic.id === WEB_TOPIC;
			const sites = new Set(dropped.map((one) => one.site)).size;
			return [
				...(web && topic.status === "empty" && sites ? [`Web fallback, ${name(String(topic.server ?? ""))}: found nothing open, results from ${sites} closed site${sites === 1 ? "" : "s"}`] : []),
				...dropped.map((one) => `${flat(String(one.site))}, ${web ? WAY_WORDS.web : name(String(topic.server ?? ""))}: dropped, ${SIGNAL_WORDS[String(one.signal)]}`),
			];
		}),
		...(body.closed ?? []).filter((one) => one.site).map((one) => `${flat(String(one.site))}: closed to Grounder`),
	];
	return [...new Set(lines)];
}

/** A web fallback heading without the reason it ran: `Sources, web fallback (2.5 s, no source fits):` reads `Sources, web fallback (2.5 s):`. */
export function withoutWhy(head: string): string {
	return Object.values(FALLBACK_WHY).reduce((text, why) => text.replace(`, ${why})`, ")").replace(` (${why})`, ""), head);
}

/**
 * A page's title as one line of link text: a square bracket would end the link's text, a backslash would escape its end, and an
 * angle bracket or a backtick could open markup, so each becomes a look-alike. A parenthesis, an asterisk or an underscore stays.
 */
export function plainTitle(title: string): string {
	return title.replace(/[[\]\\<>`]/g, (char) => ({ "[": "(", "]": ")", "\\": "/", "<": "\u2039", ">": "\u203a", "`": "'" })[char] ?? char);
}

/**
 * The Sources lists and "Tried, not used", each result as its citation and From. A list with nothing in it is left out.
 * An entry with a number `n` starts with it, for answers that cite by number. "Tried, not used" sits under a Sources list: with
 * no source used and no list the answer wrote itself (`listed`), it is left out. Beside another list, the web fallback's heading
 * does not say why it ran.
 */
export function sourceLists(used: ReadonlyArray<{ citation: string; from: string; n?: number }>, tried: readonly string[], heads: Partial<Record<Way, string>> = {}, listed = false): string {
	const line = (one: { citation: string; from: string; n?: number }): string => {
		const way = wayFrom(one.from);
		const lead = `- ${one.n === undefined ? "" : `[${one.n}] `}${one.citation}`;
		if (way === "direct") return `${lead}${one.from.startsWith(`${DIRECT} · `) ? ` · ${one.from.slice(DIRECT.length + 3)}` : ""}`;
		const server = way === "web" ? one.from.slice(WEB_FROM.length) : one.from;
		return `${lead}${server ? ` · via ${server}` : ""}`;
	};
	const ways = WAYS.map((way): [string, string[]] => [heads[way] ?? heading(way), used.filter((one) => wayFrom(one.from) === way).map(line)]);
	const several = ways.filter(([, lines]) => lines.length).length > 1;
	const lists: Array<[string, string[]]> = [
		...ways.map(([title, lines], i): [string, string[]] => [several && WAYS[i] === "web" ? withoutWhy(title) : title, lines]),
		...(used.length || listed ? [[TRIED_HEADING, tried.map((one) => `- ${one}`)] as [string, string[]]] : []),
	];
	return lists.filter(([, lines]) => lines.length).map(([title, lines]) => [title, ...lines].join("\n")).join("\n\n");
}

// ---- Citations ----

/** The sentence every Grounder search asks of the model that answers from it (the response's `citation_request`). */
export const CITE_REMINDER = 'Cite every result your answer uses by its "Cite as" line (its title linked, then its site and its date), in this answer and in every later one in this chat, not only the first.';
/** What a host that writes nothing under the answer also asks of the model. */
export const CITE_SOURCES_LIST = 'End the answer with its Sources lists: one line per result used, in that form: its title as a link to its page, then its site and its date when it has one. Never a bare link or a bare title. Put each result under the heading its From names: one whose From starts with Grounder direct under "Sources, Grounder direct:", its line ending with " · " and the format its From names after "Grounder direct · " when it names one; one whose From starts with web fallback under "Sources, web fallback:", its line ending with " · via " and the server its From names after "web fallback · "; and every other one under "Sources, provider:", its line ending with " · via " and its From. Leave out a heading with no results under it.';
export const CITE_REQUEST_LISTED = `${CITE_REMINDER} ${CITE_SOURCES_LIST}`;
/** One search's headings, asked of the model where no host writes them. */
export const headingsAsk = (heads: readonly string[]): string => `Write the headings word for word, as this search gives them: ${heads.map((one) => `"${one}"`).join(", ")}.`;
/** "Tried, not used", asked of the model where no host writes it. */
export function triedAsk(lines: readonly string[], direct: boolean): string {
	const unread = direct ? ' Under it, first a line "- <its site>, Grounder direct: read, not cited" for each result whose From starts with Grounder direct that the answer did not cite.' : "";
	const given = lines.length ? ` Then these lines, word for word:\n${lines.map((line) => `- ${line}`).join("\n")}` : "";
	return `Under the Sources lists, write the heading "Tried, not used:", only when a line goes under it.${unread}${given}`;
}

const INVISIBLE = /[\u0000-\u0008\u000E-\u001F\u007F-\u0084\u0086-\u009F\u00AD\u061C\u180E\u200B\u200E\u200F\u202A-\u202E\u2060-\u206F\uFEFF\uFFF9-\uFFFB\u{E0000}-\u{E007F}]/gu;
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
const BREAKS = /\r\n?|[\n\u0085\u000B\u000C\u2028\u2029]/g;

/** Text with invisible characters removed and half surrogate pairs replaced; every line break becomes `\n`. */
export function cleanText(value: unknown): string {
	if (typeof value !== "string") return "";
	return value.replace(LONE_SURROGATE, "\uFFFD").replace(BREAKS, "\n").replace(INVISIBLE, "");
}
/** One line: cleaned, every run of whitespace a single space, trimmed. */
export function oneLine(value: unknown): string {
	return cleanText(value).replace(/\s+/g, " ").trim();
}
const site = (url: string): string => {
	try { return new URL(url).hostname.replace(/^www\./, ""); } catch { return url; }
};
/** A date as a citation writes it: "Oct 12, 2026", in UTC; the text as given when it is no date. */
export const day = (date: string): string => {
	const parsed = new Date(date);
	return Number.isNaN(parsed.getTime()) ? date
		: parsed.toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" });
};
const linkTarget = (url: string): string => oneLine(url).trim().replace(/[\s()<>]/g, (char) => (char === "(" ? "%28" : char === ")" ? "%29" : encodeURIComponent(char)));

/** How an answer cites a result: its plain title linked, then its site and its date when it has one. A result with no title is linked by its site. */
export function citation(r: { title: string; url: string; published_date?: Maybe<string> }): string {
	const host = site(oneLine(r.url));
	const title = oneLine(r.title).trim();
	const named = title ? plainTitle(`${title.charAt(0).toUpperCase()}${title.slice(1)}`) : host;
	const about = [...(title && host ? [host] : []), ...(r.published_date ? [day(r.published_date)] : [])];
	const linked = r.url.trim() ? `[${named}](${linkTarget(r.url)})` : named;
	return `${linked}${about.length ? ` (${about.join(", ")})` : ""}`;
}

/** The credit a source's terms ask for, under its citation line: the credit, and the licence's name when the credit does not name it. */
export function creditText(licence: { credit: string; name?: string }): string {
	return `${licence.credit}${licence.name && !licence.credit.includes(licence.name) ? ` (${licence.name})` : ""}`;
}

// ---- Server names ----

/** The servers whose name is not their id capitalized, as Grounder's published Hermes plugin names them. */
export const PROVIDER_NAMES: Readonly<Record<string, string>> = {
	you: "You.com", xai: "xAI", newsapi: "NewsAPI.ai", tinyfish: "TinyFish", aeroapi: "FlightAware",
	"ap-elections": "AP Elections", bestbuy: "Best Buy", espn: "ESPN", fed: "Federal Reserve", mlb: "MLB",
	nws: "National Weather Service", "odds-api": "The Odds API", openf1: "OpenF1", "queue-times": "Queue-Times.com",
	seatgeek: "SeatGeek", statuspage: "Status pages", "truth-social": "Truth Social", usgs: "USGS",
	"yahoo-finance": "Yahoo Finance", youtube: "YouTube",
};
/** A server's name: from the table, else its id with the first letter capitalized, as Python's `str.capitalize` does. */
export function providerName(id: string): string {
	return Object.hasOwn(PROVIDER_NAMES, id) ? PROVIDER_NAMES[id]! : id.charAt(0).toUpperCase() + id.slice(1).toLowerCase();
}
