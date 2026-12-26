// Draft the minutes from pasted notes (docs/ai/MEETING_MINUTES_AGENT.md). The "Meeting minutes"
// Blocks Agent turns the writer's rough notes or a call transcript into a summary, decisions,
// actions (owner, due date, the sentence each came from) and open questions, as JSON (the schema is
// set on the agent). The call goes through the app's Blocks client as the signed-in user, like the
// voice daily log, so no key is in the page. The agent has no tools and sees only the text it is
// sent. Nothing is saved until the person saves the draft, and nothing is sent until they issue it.
import { askAgent, replyText } from "../../lib/ai/agents";
import type { MeetingPerson } from "./meetingsApi";

/** The Blocks Agent "Meeting minutes" (project Construction PM, Dev). Empty until it is created in
 *  the Agents console; the "Draft with AI" button stays hidden while it is. */
// "Meeting minutes" Blocks Agent on Buildnexa Dev (docs/ai/MEETING_MINUTES_AGENT.md), created 2026-12-20.
export const MINUTES_AGENT_ID = "d5a07ebc-1543-47ca-b95d-36b4d4827e0a";
export const minutesAiReady = Boolean(MINUTES_AGENT_ID);

/** Notes are read in parts of this many characters (one agent call each), at most this many parts. */
const PART_CHARS = 12_000;
const MAX_PARTS = 4;
/** The most characters the AI reads; longer notes are read up to here and the screen says so. */
export const AI_NOTES_LIMIT = PART_CHARS * MAX_PARTS;
const AGENT_TIMEOUT_MS = 60_000;

export type DraftAction = { title: string; details: string; ownerName: string; ownerUserId: string; dueDate: string; source: string };
export type MinutesDraft = { summary: string; decisions: string[]; actions: DraftAction[]; openQuestions: string[]; attendeeUserIds: string[]; unmatchedNames: string[]; truncated: boolean };

export type MinutesErrorCode = "credits" | "failed" | "empty";
export class MinutesError extends Error {
  constructor(readonly code: MinutesErrorCode, detail?: string) {
    super(detail ?? code);
  }
}

/** The message the agent expects: the meeting's date, the people to match names against, the notes. */
const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

/** The meeting's week and the three after it, as dated days. Models are poor at working out
 *  weekdays ("next week Friday" from a Friday came back a week late in the console test), so the
 *  message carries a small calendar to read the date from instead of computing it. */
export function calendarLines(heldOn: string): string[] {
  const day = new Date(`${heldOn}T12:00:00Z`);
  if (Number.isNaN(day.getTime())) return [];
  const monday = new Date(day);
  monday.setUTCDate(day.getUTCDate() - ((day.getUTCDay() + 6) % 7));
  const names = ["this week", "next week", "in two weeks", "in three weeks"];
  return names.map((name, w) => {
    const days = Array.from({ length: 7 }, (_, d) => {
      const x = new Date(monday);
      x.setUTCDate(monday.getUTCDate() + w * 7 + d);
      return `${(WEEKDAYS[x.getUTCDay()] ?? "").slice(0, 3)} ${x.toISOString().slice(0, 10)}`;
    });
    return `${name}: ${days.join(", ")}`;
  });
}

export function agentMessage(heldOn: string, people: MeetingPerson[], notes: string, part?: { index: number; of: number }): string {
  const weekday = WEEKDAYS[new Date(`${heldOn}T12:00:00Z`).getUTCDay()];
  return [
    `MEETING DATE: ${heldOn}${weekday ? ` (${weekday})` : ""}`,
    // In the console test the model moved "next week Friday" off Christmas Day and New Year's Day;
    // a site's own dates aren't ours to move, so the message says so. (Measured: the wording "never
    // move it" next to the calendar is refused by the Blocks firewall; this one passes.)
    "CALENDAR (Take dates from here. Weeks start on Monday. Keep the day the notes say, even on a public holiday.):",
    ...calendarLines(heldOn),
    "PEOPLE:",
    ...people.slice(0, 150).map((p) => `${p.displayName} | ${p.companyName}`),
    ...(part && part.of > 1 ? [`PART: ${part.index} of ${part.of}`] : []),
    "NOTES:",
    notes.trim()
  ].join("\n");
}

/** Cuts long notes at paragraph or line ends into parts of at most PART_CHARS. */
export function splitNotes(notes: string): { parts: string[]; truncated: boolean } {
  const text = notes.trim();
  const parts: string[] = [];
  let rest = text;
  while (rest && parts.length < MAX_PARTS) {
    if (rest.length <= PART_CHARS) {
      parts.push(rest);
      rest = "";
      break;
    }
    const window = rest.slice(0, PART_CHARS);
    const cut = Math.max(window.lastIndexOf("\n\n"), window.lastIndexOf("\n"), window.lastIndexOf(". "));
    const at = cut > PART_CHARS / 2 ? cut + 1 : PART_CHARS;
    parts.push(rest.slice(0, at).trim());
    rest = rest.slice(at).trim();
  }
  return { parts, truncated: Boolean(rest) };
}

const list = <X,>(v: unknown): X[] => (Array.isArray(v) ? (v as X[]) : []);
const str = (v: unknown) => (typeof v === "string" ? v.replace(/\s+/g, " ").trim() : "");
const DAY = /^\d{4}-\d{2}-\d{2}$/;

type RawDraft = { summary: string; decisions: string[]; actions: { title: string; details: string; owner: string; dueDate: string; source: string }[]; openQuestions: string[]; attendees: string[] };

export function parseDraft(content: unknown): RawDraft | null {
  if (typeof content !== "string") return null;
  const text = content.trim().replace(/^```(?:json)?\s*/i, "").replace(/```$/, "").trim();
  let o: Record<string, unknown>;
  try {
    o = JSON.parse(text) as Record<string, unknown>;
  } catch {
    return null;
  }
  if (!o || typeof o !== "object") return null;
  return {
    summary: typeof o.summary === "string" ? o.summary.trim() : "",
    decisions: list<unknown>(o.decisions).map(str).filter(Boolean),
    actions: list<Record<string, unknown>>(o.actions)
      .map((a) => ({ title: str(a.title), details: str(a.details), owner: str(a.owner), dueDate: DAY.test(str(a.dueDate)) ? str(a.dueDate) : "", source: str(a.source) }))
      .filter((a) => a.title),
    openQuestions: list<unknown>(o.openQuestions).map(str).filter(Boolean),
    attendees: list<unknown>(o.attendees).map(str).filter(Boolean)
  };
}

const norm = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N} ]/gu, " ").replace(/\s+/g, " ").trim();

/** The project person a name from the notes means: the exact name, else the only person whose first
 *  or last name it is. Undefined when nobody or more than one person fits. */
export function matchPerson(name: string, people: MeetingPerson[]): MeetingPerson | undefined {
  const n = norm(name);
  if (!n) return undefined;
  const exact = people.filter((p) => norm(p.displayName) === n);
  if (exact.length === 1) return exact[0];
  const partly = people.filter((p) => norm(p.displayName).split(" ").some((w) => w === n) || (n.includes(" ") && norm(p.displayName).includes(n)));
  return partly.length === 1 ? partly[0] : undefined;
}

/** One part; one quiet retry, because some turns fail on Blocks' side (as with the voice log). */
async function readPart(message: string): Promise<RawDraft> {
  let last = "";
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    const r = await askAgent(MINUTES_AGENT_ID, message, AGENT_TIMEOUT_MS);
    if (r.status === 402) throw new MinutesError("credits");
    if (r.status > 0 && r.status < 400) {
      const draft = parseDraft(replyText(r.body));
      if (draft) return draft;
      last = "the answer was not the minutes' JSON";
    } else {
      last = r.status ? `agent ${r.status}` : "agent timed out";
      if (r.status === 400 || r.status === 401 || r.status === 403) break;
    }
  }
  throw new MinutesError("failed", last);
}

/** Puts the parts' answers together and matches the names to project people. */
export function mergeDrafts(raws: RawDraft[], people: MeetingPerson[], truncated: boolean): MinutesDraft {
  const uniq = (items: string[]) => [...new Map(items.map((x) => [norm(x), x])).values()];
  const unmatched = new Set<string>();
  const actions = raws.flatMap((r) => r.actions).map((a) => {
    const person = a.owner ? matchPerson(a.owner, people) : undefined;
    if (a.owner && !person) unmatched.add(a.owner);
    return { title: a.title, details: a.details, ownerName: person?.displayName ?? a.owner, ownerUserId: person?.userId ?? "", dueDate: a.dueDate, source: a.source };
  });
  const attendeeUserIds = [...new Set(raws.flatMap((r) => r.attendees).map((n) => matchPerson(n, people)?.userId).filter((u): u is string => Boolean(u)))];
  return {
    summary: raws.map((r) => r.summary).filter(Boolean).join("\n\n"),
    decisions: uniq(raws.flatMap((r) => r.decisions)),
    actions: [...new Map(actions.map((a) => [norm(a.title), a])).values()],
    openQuestions: uniq(raws.flatMap((r) => r.openQuestions)),
    attendeeUserIds,
    unmatchedNames: [...unmatched],
    truncated
  };
}

/** Notes in, a draft of the minutes out. `onPart` reports progress for long notes. */
export async function draftMinutes(heldOn: string, people: MeetingPerson[], notes: string, onPart?: (index: number, of: number) => void): Promise<MinutesDraft> {
  const { parts, truncated } = splitNotes(notes);
  if (!parts.length) throw new MinutesError("empty");
  const raws: RawDraft[] = [];
  for (let i = 0; i < parts.length; i += 1) {
    onPart?.(i + 1, parts.length);
    raws.push(await readPart(agentMessage(heldOn, people, parts[i] ?? "", { index: i + 1, of: parts.length })));
  }
  return mergeDrafts(raws, people, truncated);
}
