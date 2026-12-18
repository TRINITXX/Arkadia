import {
  dayHeading,
  groupByProject,
  rhythmLabel,
  reminderTitle,
  type HistoryEntry,
  type ProjectGroup,
  type Reminder,
  type Repeat,
} from "@/lib/reminders";
import type { ReminderView } from "@/lib/reminderStore";
import type { ClaudeSession } from "@/lib/sessionsIndex";
import { matchesAllTerms, queryTerms } from "@/lib/searchTerms";

/**
 * The logic behind the sidebar's « Rappels » menu (`RemindersButton`): which
 * tab it opens on, what each tab shows for a search, the two-click
 * confirmation, the dates picked, and where « Ouvrir » leads. Pure, so it is
 * tested apart from the components.
 */
export type ReminderTab = "due" | "next" | "done";

/** « À lancer » when something is due, « À venir » otherwise. */
export function defaultTab(dueCount: number): ReminderTab {
  return dueCount > 0 ? "due" : "next";
}

// ─── Search ─────────────────────────────────────────────────────────

/** True once the query is long enough to filter (`queryTerms`' rule). */
export function isSearching(query: string): boolean {
  return queryTerms(query).length > 0;
}

/**
 * The items whose title (as listed) and prompt hold every word of `query`,
 * case and accents aside; all of them while the query is not a search.
 */
export function searchReminders<T extends { subject: string; prompt: string }>(
  items: readonly T[],
  query: string,
): T[] {
  const terms = queryTerms(query);
  if (terms.length === 0) return [...items];
  return items.filter((item) =>
    matchesAllTerms(`${reminderTitle(item.subject)}\n${item.prompt}`, terms),
  );
}

// ─── « À venir » ────────────────────────────────────────────────────

/** The series first, then by date (the subject breaks a tie). */
export function orderUpcoming(items: readonly Reminder[]): Reminder[] {
  return [...items].sort(
    (a, b) =>
      Number(Boolean(b.repeat)) - Number(Boolean(a.repeat)) ||
      Date.parse(a.at) - Date.parse(b.at) ||
      a.subject.localeCompare(b.subject),
  );
}

/**
 * One group per project (`groupByProject`'s order), each group's items
 * ordered by `orderUpcoming`.
 */
export function groupUpcoming<P extends { name: string; path: string }>(
  items: readonly Reminder[],
  projects: readonly P[],
): ProjectGroup<Reminder, P>[] {
  return groupByProject(items, projects).map((group) => ({
    ...group,
    items: orderUpcoming(group.items),
  }));
}

// ─── By day ─────────────────────────────────────────────────────────

/** A day of « À venir » or « Faits »: its heading, then a card per project. */
export interface DayGroup<T, P> {
  /** The local day, « 2026-12-13 ». */
  key: string;
  /** `dayHeading`: « Demain », « Dimanche 13 décembre ». */
  label: string;
  /** How many items the day holds, all projects together. */
  count: number;
  projects: ProjectGroup<T, P>[];
}

const pad = (n: number) => String(n).padStart(2, "0");

const localDay = (d: Date) =>
  `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

/**
 * `items` cut into local days, in the order their days first come (pass them
 * sorted), each day's items grouped by `group`.
 */
function splitByDay<T, P>(
  items: readonly T[],
  timeOf: (item: T) => number,
  now: number,
  group: (items: readonly T[]) => ProjectGroup<T, P>[],
): DayGroup<T, P>[] {
  const days = new Map<string, { date: Date; items: T[] }>();
  for (const item of items) {
    const date = new Date(timeOf(item));
    const key = localDay(date);
    const day = days.get(key);
    if (day) day.items.push(item);
    else days.set(key, { date, items: [item] });
  }
  const today = new Date(now);
  return [...days].map(([key, day]) => ({
    key,
    label: dayHeading(day.date, today),
    count: day.items.length,
    projects: group(day.items),
  }));
}

/**
 * « À venir »: a day per date, the soonest first, then a card per project
 * (`groupUpcoming`: the series first in a card).
 */
export function upcomingByDay<P extends { name: string; path: string }>(
  items: readonly Reminder[],
  projects: readonly P[],
  now: number,
): DayGroup<Reminder, P>[] {
  const sorted = [...items].sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  return splitByDay(
    sorted,
    (r) => Date.parse(r.at),
    now,
    (dayItems) => groupUpcoming(dayItems, projects),
  );
}

/**
 * « Faits »: a day per date, the latest first, then a card per project.
 * `entries` come as `visibleHistory` gives them.
 */
export function historyByDay<P extends { name: string; path: string }>(
  entries: readonly HistoryEntry[],
  projects: readonly P[],
  now: number,
): DayGroup<HistoryEntry, P>[] {
  return splitByDay(entries, historyTime, now, (dayItems) =>
    groupByProject(dayItems, projects),
  );
}

// ─── « Faits » ──────────────────────────────────────────────────────

export const HISTORY_DAYS = 7;

/** When an entry happened, epoch ms: `doneAt`, else `at`. */
export function historyTime(entry: HistoryEntry): number {
  return Date.parse(entry.doneAt ?? entry.at);
}

/**
 * What « Faits » lists, the latest first: the last `HISTORY_DAYS` days, or
 * the whole history that matches when `query` is a search.
 */
export function visibleHistory(
  history: readonly HistoryEntry[],
  query: string,
  now: number,
): HistoryEntry[] {
  const since = now - HISTORY_DAYS * 86_400_000;
  const searching = isSearching(query);
  const inScope = searching
    ? searchReminders(history, query)
    : history.filter((entry) => historyTime(entry) >= since);
  return inScope.sort((a, b) => historyTime(b) - historyTime(a));
}

/** What the right of a « Faits » row says besides the time; null for a launch. */
export function historyOutcomeLabel(entry: HistoryEntry): string | null {
  if (entry.outcome === "dismissed") return "écarté";
  if (entry.outcome === "stopped") return "série arrêtée";
  return null;
}

/** What « Remettre en attente » says when it is refused. */
export const REQUEUE_REFUSED =
  "Impossible de le remettre en attente : un rappel attend déjà sous cet identifiant, ou son fichier a disparu.";

// ─── Two clicks to launch several ───────────────────────────────────

/** How long the first click keeps the button armed. */
export const CONFIRM_MS = 4000;

/** A second click this soon after the first is a double-click, not a confirmation. */
export const DOUBLE_CLICK_MS = 400;

/**
 * One click on a button that asks twice: the first arms it (`armedAt`), a
 * second within `CONFIRM_MS` runs; later, it is the first click again. One
 * that follows the first within `DOUBLE_CLICK_MS` (a double-click) changes
 * nothing: the button stays armed.
 */
export function confirmClick(
  armedAt: number | null,
  now: number,
): { run: boolean; armedAt: number | null } {
  if (armedAt !== null && now - armedAt < CONFIRM_MS) {
    if (now - armedAt < DOUBLE_CLICK_MS) return { run: false, armedAt };
    return { run: true, armedAt: null };
  }
  return { run: false, armedAt: now };
}

/** « Confirmer : 3 rappels ». */
export function confirmLabel(count: number): string {
  return `Confirmer : ${count} rappel${count > 1 ? "s" : ""}`;
}

// ─── Dates ──────────────────────────────────────────────────────────

/** What an `<input type="datetime-local">` takes: local « 2026-12-12T09:00 ». */
export function toDatetimeLocal(date: Date): string {
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/**
 * The ISO UTC of a picked local value; null when it is empty, not a date, or
 * not after `now` (epoch ms).
 */
export function pickedAt(value: string, now: number): string | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/.exec(value);
  if (!match) return null;
  const [year, month, day, hour, minute] = match.slice(1).map(Number);
  const date = new Date(year, month - 1, day, hour, minute);
  // « 2026-13-40 » rolls over to a real date: it is not the one typed.
  if (toDatetimeLocal(date) !== value) return null;
  return date.getTime() > now ? date.toISOString() : null;
}

// ─── Rhythms ────────────────────────────────────────────────────────

const sameRepeat = (a: Repeat, b: Repeat) =>
  a.every === b.every && a.unit === b.unit;

const REPEAT_PRESETS: { label: string; repeat: Repeat }[] = [
  { label: "Chaque jour", repeat: { every: 1, unit: "day" } },
  { label: "Tous les 2 jours", repeat: { every: 2, unit: "day" } },
  { label: "Chaque semaine", repeat: { every: 1, unit: "week" } },
  { label: "Chaque mois", repeat: { every: 1, unit: "month" } },
];

export interface RepeatPill {
  label: string;
  repeat: Repeat;
  /** The series' current rhythm. */
  active: boolean;
}

/**
 * The rhythms a series can take, its current one marked; a rhythm that is
 * none of the usual ones joins them, last.
 */
export function repeatPills(current: Repeat, at: string): RepeatPill[] {
  const pills = REPEAT_PRESETS.map((preset) => ({
    ...preset,
    active: sameRepeat(preset.repeat, current),
  }));
  if (pills.some((pill) => pill.active)) return pills;
  const label = rhythmLabel(current, at);
  return [
    ...pills,
    {
      label: label.charAt(0).toUpperCase() + label.slice(1),
      repeat: current,
      active: true,
    },
  ];
}

// ─── « Ouvrir » ─────────────────────────────────────────────────────

export interface OpenDeps {
  /** Brings the pane forward; false when it no longer exists. */
  openPane: (paneId: string) => boolean;
  /** The pane of an open tab that runs this conversation; null when none does. */
  findLivePane: (session: ClaudeSession) => Promise<string | null>;
  /** The Claude session a launch opened; null when none matches. */
  findSession: (doneId: string) => Promise<ClaudeSession | null>;
  /** Opens the read-only preview of a conversation. */
  openSession: (session: ClaudeSession) => void;
  /** False once the menu is gone: nothing opens after that. */
  alive: () => boolean;
}

export type OpenResult = "opened" | "missing" | "cancelled";

/**
 * « Ouvrir » on a launched reminder: its pane while it still exists, else
 * the pane that runs its conversation now (a chat that changed account got a
 * new one), else the read-only preview of the conversation. `missing` when
 * none is found; `cancelled` when the menu went away while it looked.
 */
export async function openHistoryEntry(
  entry: HistoryEntry,
  deps: OpenDeps,
): Promise<OpenResult> {
  if (entry.paneId && deps.openPane(entry.paneId)) return "opened";
  const session = await deps.findSession(entry.id).catch(() => null);
  if (!deps.alive()) return "cancelled";
  if (!session) return "missing";
  const paneId = await deps.findLivePane(session).catch(() => null);
  if (!deps.alive()) return "cancelled";
  if (paneId && deps.openPane(paneId)) return "opened";
  deps.openSession(session);
  return "opened";
}

// ─── « Tout lancer » on both machines ─────────────────────────────────

/**
 * A run's reminders by where their chat opens: `here`, in the list's order,
 * and each one `awayOf` gives a launcher for (the other machine, or the
 * refusal when it cannot be reached), with that launcher.
 */
export function splitByAway<R, L>(
  reminders: readonly R[],
  awayOf: (reminder: R) => L | null,
): { here: R[]; away: [R, L][] } {
  const here: R[] = [];
  const away: [R, L][] = [];
  for (const reminder of reminders) {
    const run = awayOf(reminder);
    if (run === null) here.push(reminder);
    else away.push([reminder, run]);
  }
  return { here, away };
}

// ─── « Lancer »'s tooltip ───────────────────────────────────────────

/** What « Lancer » says on hover: where it opens, or why it cannot. */
export function launchTip(
  conversation: string,
  target: { project: { name: string }; fallback: boolean } | null,
): string {
  if (!target)
    return `Projet « ${conversation} » introuvable, et pas de projet « Claude Desktop »`;
  if (target.fallback)
    return `Projet « ${conversation} » introuvable : nouvelle conversation dans ${target.project.name}`;
  return `Nouvelle conversation dans ${target.project.name}, le rappel en premier message`;
}

// ─── Closing once « À lancer » is empty ─────────────────────────────

/**
 * Whether the menu closes after a launch: `launchedDue`, the chat of a due
 * reminder (one, or each of a run's) opened, and « À lancer » is now empty
 * with nothing still opening. A failed launch, or a reminder launched before
 * its date (« À venir »), never closes it.
 */
export function closesAfterLaunch(
  launchedDue: boolean,
  view: Pick<ReminderView, "due" | "launching">,
): boolean {
  return launchedDue && view.due.length === 0 && view.launching.size === 0;
}
