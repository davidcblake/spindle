import TALKS_JSON from "@/lib/talks.json";

/**
 * Checking that every conference talk a model cites is a real one
 * (docs/accuracy-options.md, option B).
 *
 * `talks.json` lists every general conference talk in Gospel Library since
 * 1971 — speaker, title, conference and address, facts only, no talk text —
 * built by `scripts/update-talks.mjs` and refreshed after each conference.
 * A cited talk counts as real when the list has that title by a speaker with
 * that surname. A real one comes back with the list's title, conference and
 * address, so a wrong session is corrected and the link goes straight to the
 * talk instead of to a search.
 */

export interface Talk {
  speaker: string;
  title: string;
  session: string;
  url: string;
}

export const TALKS: readonly Talk[] = TALKS_JSON;

/** A title as it is compared: case, quotation marks and punctuation ignored. */
export function normalizedTitle(title: string): string {
  return title
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[“”"‘’'`]/g, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

/** The part of a speaker's name that is compared: "President Russell M.
 *  Nelson" and "Russell M. Nelson" are both "nelson". */
export function surname(speaker: string): string {
  const words = speaker
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/,?\s+(jr|sr|ii|iii)\.?$/i, "")
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);
  return (words.at(-1) ?? "").replace(/[^a-z-]/g, "");
}

const byTitle = new Map<string, Talk[]>();
for (const talk of TALKS) {
  const key = normalizedTitle(talk.title);
  byTitle.set(key, [...(byTitle.get(key) ?? []), talk]);
}

function year(session: string): number | null {
  const found = session.match(/\d{4}/);
  return found ? Number(found[0]) : null;
}

/** The real talk a citation names, or null if there is none. Where one
 *  speaker gave two talks with the same title, the one nearest the cited
 *  year. */
export function findTalk(speaker: string, title: string, session = ""): Talk | null {
  const sameSpeaker = (byTitle.get(normalizedTitle(title)) ?? []).filter(
    (talk) => surname(talk.speaker) === surname(speaker),
  );
  if (sameSpeaker.length <= 1) return sameSpeaker[0] ?? null;
  const exact = sameSpeaker.find((talk) => talk.session === session.trim());
  if (exact) return exact;
  const cited = year(session);
  if (cited === null) return sameSpeaker[0];
  return [...sameSpeaker].sort((a, b) => Math.abs(year(a.session)! - cited) - Math.abs(year(b.session)! - cited))[0];
}

/** A study's conference entry, as the model writes it. */
export interface CitedTalk {
  speaker: string;
  talk: string;
  session: string;
  point: string;
}

/** Real talks with the list's title, conference and address; the rest are
 *  the citations that are not on the list. */
export function checkTalks<T extends CitedTalk>(cited: T[]): { real: (T & { url: string })[]; unreal: T[] } {
  const real: (T & { url: string })[] = [];
  const unreal: T[] = [];
  for (const entry of cited) {
    const talk = findTalk(entry.speaker, entry.talk, entry.session);
    if (talk) real.push({ ...entry, talk: talk.title.replace(/^[“"]|[”"]$/g, ""), session: talk.session, url: talk.url });
    else unreal.push(entry);
  }
  return { real, unreal };
}

/**
 * What a second try is told when the first cited talks that are not real:
 * which ones, and the real talks those speakers gave, newest first, to choose
 * from. Capped so a prolific speaker does not crowd out the study.
 */
export function talkCorrectionNote(unreal: CitedTalk[], perSpeaker = 60): string {
  const listed = unreal.map((t) => `${t.speaker} — "${t.talk}" (${t.session})`).join("; ");
  const speakers = [...new Set(unreal.map((t) => surname(t.speaker)))].filter(Boolean);
  const real = speakers
    .map((name) => {
      const theirs = TALKS.filter((talk) => surname(talk.speaker) === name)
        .slice()
        .reverse()
        .slice(0, perSpeaker);
      if (theirs.length === 0) return "";
      return `Real general conference talks by ${theirs[0].speaker}: ${theirs
        .map((talk) => `"${talk.title.replace(/^[“"]|[”"]$/g, "")}" (${talk.session})`)
        .join("; ")}.`;
    })
    .filter(Boolean)
    .join("\n");
  return (
    `\n\nA previous draft cited conference talks that are not real general conference talks: ${listed}. ` +
    `Cite only real general conference talks, with the title exactly as published.` +
    (real ? `\n${real}` : "")
  );
}

// A talk in a plan's `reference`, as the plan prompt asks for it:
// Speaker — "Title" (Session). The same shape `lib/links.ts` reads.
const PLAN_TALK_RE = /^(.+?)\s*[—–]\s*["“”'](.+?)["“”']\s*\(([^)]*\d{4}[^)]*)\)\s*$/;

/** A plan item, as the model writes it. */
export interface PlanItemDraft {
  title: string;
  subtitle: string;
  reference: string;
}

/**
 * Plans name talks in each item's `reference`. A real one is rewritten with
 * the list's title and conference, so a wrong date is fixed, and gains the
 * talk's own address (`url`) for a direct link; the items naming talks that are not real are
 * returned apart. Items whose reference is not a talk (scripture, or empty)
 * pass through untouched.
 */
export function checkPlanTalks<T extends PlanItemDraft>(items: T[]): { items: (T & { url?: string })[]; unreal: CitedTalk[] } {
  const checked: (T & { url?: string })[] = [];
  const unreal: CitedTalk[] = [];
  for (const item of items) {
    const match = item.reference.trim().match(PLAN_TALK_RE);
    if (!match) {
      checked.push(item);
      continue;
    }
    const [, speaker, title, session] = match;
    const talk = findTalk(speaker, title, session);
    if (talk) {
      const realTitle = talk.title.replace(/^[“"]|[”"]$/g, "");
      checked.push({ ...item, reference: `${speaker.trim()} — "${realTitle}" (${talk.session})`, url: talk.url });
    } else {
      unreal.push({ speaker: speaker.trim(), talk: title.trim(), session: session.trim(), point: item.subtitle });
    }
  }
  return { items: checked, unreal };
}

/**
 * Variety (so studies and plans don't keep returning to the same two or three
 * best-known voices). The surnames cited more than `max` times, leaving out
 * any speaker the reader asked for by name in `asked` (a plan request like
 * "Elder Maxwell's talks" is meant to repeat him).
 */
export function overusedSpeakers(speakers: string[], max: number, asked = ""): string[] {
  const named = asked.toLowerCase();
  const counts = new Map<string, { count: number; speaker: string }>();
  for (const speaker of speakers) {
    const key = surname(speaker);
    if (!key) continue;
    const seen = counts.get(key);
    counts.set(key, { count: (seen?.count ?? 0) + 1, speaker: seen?.speaker ?? speaker.trim() });
  }
  return [...counts.entries()]
    .filter(([key, { count }]) => count > max && !new RegExp(`\\b${key}\\b`).test(named))
    .map(([, { speaker }]) => speaker);
}

/** The speakers of a plan's items that name talks. */
export function planSpeakers(items: PlanItemDraft[]): string[] {
  return items.flatMap((item) => {
    const match = item.reference.trim().match(PLAN_TALK_RE);
    return match ? [match[1].trim()] : [];
  });
}

/** What a second try is told when the first leaned on too few speakers. */
export function varietyNote(overused: string[], perSpeaker: number): string {
  return (
    `\n\nA previous draft relied too heavily on ${overused.join(" and ")}. ` +
    `Use ${perSpeaker === 1 ? "a different speaker for each talk" : `no speaker more than ${perSpeaker} times`}, ` +
    `choosing other apostles, prophets, Seventies and general officers whose talks fit these specific chapters.`
  );
}

/**
 * Talks the reader's recent studies already featured, as the next study is
 * told about them. Only talks on the real list get through (by its own title
 * and speaker), so nothing but list facts ever reaches the prompt.
 */
export function recentTalksNote(recent: { speaker?: unknown; talk?: unknown }[], limit = 16): string {
  const seen = new Set<string>();
  const listed: string[] = [];
  for (const entry of recent) {
    if (typeof entry?.speaker !== "string" || typeof entry?.talk !== "string") continue;
    const talk = findTalk(entry.speaker, entry.talk);
    if (!talk || seen.has(talk.url)) continue;
    seen.add(talk.url);
    listed.push(`${talk.speaker} — "${talk.title.replace(/^[“"]|[”"]$/g, "")}"`);
    if (listed.length >= limit) break;
  }
  if (listed.length === 0) return "";
  return (
    ` The reader's recent studies already featured these conference talks: ${listed.join("; ")}. ` +
    `Choose different talks this time, and favor speakers not on that list, unless one of these is uniquely the best fit for this passage.`
  );
}
