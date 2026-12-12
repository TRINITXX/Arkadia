import { folderOf } from "@/lib/chat/chatLabels";

/**
 * Reminders `rappel.mjs` leaves for Arkadia (`src-tauri/src/reminders.rs`):
 * those that fell due wait beside the sidebar (« Rappels »), each launched
 * in a new chat of its conversation's project or put off; the others wait
 * « À venir », and what was launched, dismissed or stopped is the history.
 */
export type RepeatUnit = "day" | "week" | "month";

/** A series: one file that is re-armed after each passage. */
export interface Repeat {
  /** At least 1. */
  every: number;
  unit: RepeatUnit;
  /** Passages left, the next one included; absent: the series never ends. */
  times?: number;
}

export interface Reminder {
  id: string;
  /** The conversation (project) its prompt is for. */
  conversation: string;
  subject: string;
  prompt: string;
  /** ISO UTC. */
  at: string;
  createdAt?: string | null;
  repeat?: Repeat;
  /**
   * A series' rhythm origin: local date and time, no zone (« 2026-12-07T09:00:00 »).
   * `at` is only the next passage, which may be put off to another day.
   */
  anchorAt?: string;
}

export type ReminderOutcome = "launched" | "dismissed" | "stopped";

/** A file of the history (`done\`); `id` is that file's name. */
export interface HistoryEntry extends Reminder {
  /** The series this is one passage of (its live file's id). */
  seriesId?: string;
  outcome: ReminderOutcome;
  /** ISO UTC; the oldest entries have none: `at` stands in. */
  doneAt?: string;
  /** The pane of the chat a launch opened. */
  paneId?: string;
}

const isReminder = (x: unknown): x is Reminder => {
  if (!x || typeof x !== "object") return false;
  const r = x as Record<string, unknown>;
  return ["id", "conversation", "subject", "prompt", "at"].every(
    (key) => typeof r[key] === "string",
  );
};

const UNITS: readonly unknown[] = ["day", "week", "month"];

/** A rhythm, or undefined for anything that is not one. A `times` that is
 *  not an integer from 1 up is dropped: the series reads as endless. */
export function readRepeat(raw: unknown): Repeat | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const { every, unit, times } = raw as Record<string, unknown>;
  if (typeof every !== "number" || !Number.isInteger(every) || every < 1)
    return undefined;
  if (!UNITS.includes(unit)) return undefined;
  return {
    every,
    unit: unit as RepeatUnit,
    ...(typeof times === "number" && Number.isInteger(times) && times >= 1
      ? { times }
      : {}),
  };
}

const pad = (n: number) => String(n).padStart(2, "0");

const text = (x: unknown): string | undefined =>
  typeof x === "string" ? x : undefined;

const ANCHOR_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/;

/** An `anchorAt` as a date, read as local time (not UTC); null if unreadable. */
function anchorDate(anchorAt: string): Date | null {
  const match = ANCHOR_RE.exec(anchorAt);
  if (!match) return null;
  const [year, month, day, hour, minute, second] = match.slice(1).map(Number);
  const date = new Date(year, month - 1, day, hour, minute, second || 0);
  return Number.isNaN(date.getTime()) ? null : date;
}

/** The `anchorAt` of an instant (ISO UTC): its local date and time. */
export function anchorOf(at: string): string {
  const d = new Date(at);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

/**
 * Where a series' rhythm sits, as ISO UTC: its `anchorAt` (a passage put off
 * has an `at` on another day), else its `at`.
 */
export function rhythmAt(r: Pick<Reminder, "at" | "anchorAt">): string {
  const anchor = r.anchorAt ? anchorDate(r.anchorAt) : null;
  return anchor ? anchor.toISOString() : r.at;
}

/** `repeat` and `anchorAt` read, the nulls Rust writes for absent fields dropped. */
function readReminder(r: Reminder): Reminder {
  const { repeat, anchorAt, ...rest } = r as Reminder & {
    repeat?: unknown;
    anchorAt?: unknown;
  };
  const rhythm = readRepeat(repeat);
  if (!rhythm) return rest;
  const anchor = text(anchorAt);
  return {
    ...rest,
    repeat: rhythm,
    ...(anchor && anchorDate(anchor) ? { anchorAt: anchor } : {}),
  };
}

/** What `reminders_list` returned, its malformed entries (an `at` that is
 *  no date included: it could be neither launched nor dismissed) left out. */
export function readReminders(raw: unknown): Reminder[] {
  return Array.isArray(raw)
    ? raw
        .filter((r) => isReminder(r) && !Number.isNaN(Date.parse(r.at)))
        .map(readReminder)
    : [];
}

/** What `reminders_history` returned, its malformed entries left out. */
export function readHistory(raw: unknown): HistoryEntry[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter(isReminder).map((r) => {
    const x = r as unknown as Record<string, unknown>;
    const { seriesId, doneAt, paneId, outcome, ...base } = x;
    return {
      ...readReminder(base as unknown as Reminder),
      outcome:
        outcome === "dismissed" || outcome === "stopped" ? outcome : "launched",
      ...(text(seriesId) ? { seriesId: text(seriesId) } : {}),
      ...(text(doneAt) ? { doneAt: text(doneAt) } : {}),
      ...(text(paneId) ? { paneId: text(paneId) } : {}),
    };
  });
}

const byDate = (a: Reminder, b: Reminder) =>
  Date.parse(a.at) - Date.parse(b.at) || a.subject.localeCompare(b.subject);

/** Those due at `now` (epoch ms), the oldest first. */
export function dueReminders(
  reminders: readonly Reminder[],
  now: number,
): Reminder[] {
  return reminders.filter((r) => Date.parse(r.at) <= now).sort(byDate);
}

/** Those not due yet at `now` (epoch ms), the soonest first. */
export function upcomingReminders(
  reminders: readonly Reminder[],
  now: number,
): Reminder[] {
  return reminders.filter((r) => !(Date.parse(r.at) <= now)).sort(byDate);
}

/** « Demain »: tomorrow at 9:00 local time, as ISO UTC. */
export function tomorrowAtNine(now: Date): string {
  return new Date(
    now.getFullYear(),
    now.getMonth(),
    now.getDate() + 1,
    9,
  ).toISOString();
}

/** The subject without its « Rappel : » (the list says it already), its
 *  first letter up: « lire la sonde » reads « Lire la sonde ». */
export function reminderTitle(subject: string): string {
  const title = subject.replace(/^\s*rappel\s*:\s*/i, "") || subject;
  return title.charAt(0).toUpperCase() + title.slice(1);
}

const WEEKDAYS = [
  "dimanche",
  "lundi",
  "mardi",
  "mercredi",
  "jeudi",
  "vendredi",
  "samedi",
];

const MONTHS = [
  "janvier",
  "février",
  "mars",
  "avril",
  "mai",
  "juin",
  "juillet",
  "août",
  "septembre",
  "octobre",
  "novembre",
  "décembre",
];

/** « 9 h », « 9 h 23 »: the local time of an ISO date. */
export function hourLabel(iso: string): string {
  const d = new Date(iso);
  return d.getMinutes() === 0
    ? `${d.getHours()} h`
    : `${d.getHours()} h ${pad(d.getMinutes())}`;
}

/** Calendar days from `from`'s day to `to`'s (local), negative before. */
function daysBetween(from: Date, to: Date): number {
  const day = (d: Date) =>
    Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()) / 86_400_000;
  return Math.round(day(to) - day(from));
}

/** « chaque jour », « tous les 2 jours », « chaque lundi » (the weekday of
 *  `at`: pass `rhythmAt`) for a week, « toutes les 2 semaines », « chaque mois ». */
export function rhythmLabel(repeat: Repeat, at: string): string {
  const { every, unit } = repeat;
  if (unit === "day")
    return every === 1 ? "chaque jour" : `tous les ${every} jours`;
  if (unit === "month")
    return every === 1 ? "chaque mois" : `tous les ${every} mois`;
  return every === 1
    ? `chaque ${WEEKDAYS[new Date(at).getDay()]}`
    : `toutes les ${every} semaines`;
}

/** The rhythm and, for a series that ends, what is left of it: « chaque jour ·
 *  encore 3 fois », « chaque jour · dernière fois ». */
export function repeatLabel(repeat: Repeat, at: string): string {
  const rhythm = rhythmLabel(repeat, at);
  const { times } = repeat;
  if (times === undefined) return rhythm;
  return `${rhythm} · ${times === 1 ? "dernière fois" : `encore ${times} fois`}`;
}

/** The heading of a day in « À venir » and « Faits »: « Aujourd'hui »,
 *  « Demain », « Hier », « Avant-hier », else « Dimanche 13 décembre »,
 *  the year added when it is not `now`'s. */
export function dayHeading(date: Date, now: Date): string {
  const days = daysBetween(now, date);
  if (days === 0) return "Aujourd'hui";
  if (days === 1) return "Demain";
  if (days === -1) return "Hier";
  if (days === -2) return "Avant-hier";
  const weekday = WEEKDAYS[date.getDay()];
  const year =
    date.getFullYear() === now.getFullYear() ? "" : ` ${date.getFullYear()}`;
  return `${weekday.charAt(0).toUpperCase()}${weekday.slice(1)} ${date.getDate()} ${MONTHS[date.getMonth()]}${year}`;
}

/** « Dans une semaine »: 7 days on at 9:00 local time, as ISO UTC. */
export function inOneWeek(now: Date): string {
  return new Date(
    now.getFullYear(),
    now.getMonth(),
    now.getDate() + 7,
    9,
  ).toISOString();
}

/** « 1 rappel à lancer », « 3 rappels à lancer ». */
export function remindersHeader(count: number): string {
  return `${count} rappel${count > 1 ? "s" : ""} à lancer`;
}

/** Case and accents aside: « Énergie » is « energie ». */
const fold = (s: string) =>
  s.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().trim();

/** Where a reminder's prompt goes when its conversation names no project. */
export const FALLBACK_PROJECT = "Claude Desktop";

/** The project named `name`, else the one whose folder is named so. */
export function projectNamed<P extends { name: string; path: string }>(
  projects: readonly P[],
  name: string,
): P | null {
  const wanted = fold(name);
  if (!wanted) return null;
  return (
    projects.find((p) => fold(p.name) === wanted) ??
    projects.find((p) => fold(folderOf(p.path)) === wanted) ??
    null
  );
}

/**
 * Where « Lancer » opens a reminder: its conversation's project, else
 * « Claude Desktop » (`fallback`); null when neither exists.
 */
export function reminderProject<P extends { name: string; path: string }>(
  projects: readonly P[],
  conversation: string,
): { project: P; fallback: boolean } | null {
  const own = projectNamed(projects, conversation);
  if (own) return { project: own, fallback: false };
  const fallback = projectNamed(projects, FALLBACK_PROJECT);
  return fallback ? { project: fallback, fallback: true } : null;
}

export interface ProjectGroup<T, P> {
  /** The project's name, else the conversation as the reminder wrote it. */
  name: string;
  /** The project the conversation names; null when none does. */
  project: P | null;
  items: T[];
}

/**
 * The items by project, the groups in alphabetical order of their name, the
 * items in the order received. « arkadia » and « Arkadia » are one group.
 * The groups' order hangs on their names only: launching, putting off or
 * giving back a reminder never moves the other cards.
 */
export function groupByProject<
  T extends { conversation: string },
  P extends { name: string; path: string },
>(items: readonly T[], projects: readonly P[]): ProjectGroup<T, P>[] {
  const groups = new Map<string, ProjectGroup<T, P>>();
  for (const item of items) {
    const project = projectNamed(projects, item.conversation);
    const name = project?.name ?? item.conversation;
    const key = fold(name);
    const group = groups.get(key);
    if (group) group.items.push(item);
    else groups.set(key, { name, project, items: [item] });
  }
  return [...groups.values()].sort((a, b) =>
    a.name.localeCompare(b.name, "fr", { sensitivity: "base", numeric: true }),
  );
}
