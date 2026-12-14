import {
  historyByDay,
  historyOutcomeLabel,
  launchTip,
  repeatPills,
  searchReminders,
  upcomingByDay,
  visibleHistory,
  type RepeatPill,
} from "@/lib/reminderMenu";
import type { ReminderView } from "@/lib/reminderStore";
import {
  groupByProject,
  hourLabel,
  reminderProject,
  reminderTitle,
  repeatLabel,
  rhythmAt,
  type HistoryEntry,
  type ProjectGroup,
  type Reminder,
} from "@/lib/reminders";

/**
 * The sidebar's « Rappels » menu as the iPhone app shows it (Alexis's choice
 * of 14/12/2026: a 4th tab, « Lancer » then « Demain » on each line, the
 * phone staying on the list after a launch, no notification). The desktop
 * window owns the reminders (`reminderStore`): it builds this picture,
 * display-ready, and runs every action, so the phone re-derives nothing.
 * Asked by the `remindersList` action, asked again whenever the snapshot's
 * `reminders.stamp` changes. Shared with the app: type imports only here,
 * nothing that reaches Tauri.
 */

/** « Sauter cette fois »'s tooltip on a series' last passage, as the desktop's. */
const LAST_PASSAGE =
  "Passer ce rappel : c'était la dernière fois, la série s'arrête";

/** How much of a prompt a line carries; « Voir tout » asks for the rest
 *  (`reminderPrompt`). The whole folder and a week of history weigh 1 MB. */
export const PHONE_EXCERPT_CHARS = 400;

export interface PhoneReminderLine {
  /** The reminder's id; in « Faits », the history entry's (its `done\` file). */
  id: string;
  /** `reminderTitle(subject)`. */
  title: string;
  /** The prompt's first `PHONE_EXCERPT_CHARS`; `long`: there is more. */
  excerpt: string;
  long: boolean;
  /** A series (the ↻ beside the title). */
  series: boolean;
  /** When it falls due (ISO UTC); in « Faits », when it left the list.
   *  « Choisir une date » of « À venir » starts there, as the desktop's. */
  at: string;
  /** At the line's right: an hour (« 9 h »), a rhythm (« Chaque lundi »),
   *  an outcome (« écarté »), as the desktop's line. None in « À lancer ». */
  meta?: string;
  /** « Lancer » finds a project for it (its own, else « Claude Desktop »). */
  canLaunch: boolean;
  /** Its chat is being opened: its buttons wait. */
  launching: boolean;
  /** « À venir », a series: its rhythms as pills (`repeatPills`). */
  pills?: RepeatPill[];
  /** « Faits »: it was launched, so « Ouvrir » goes to its chat. */
  launched?: boolean;
  /** What the desktop's buttons say on hover, for the unfolded line (the
   *  phone has no hover): where « Lancer » opens when it is not the
   *  reminder's own project, or why it cannot; a series' last passage. */
  notes?: string[];
}

/** One card per project, in alphabetical order (`groupByProject`). */
export interface PhoneReminderCard {
  /** The project's name, else the conversation as the reminder wrote it. */
  name: string;
  /** The project's colour; null when no project has that name. */
  color: string | null;
  lines: PhoneReminderLine[];
}

/** « À venir » and « Faits »: by day first, then by project. */
export interface PhoneReminderDay {
  /** « Demain », « Dimanche 13 décembre », « Aujourd'hui », « Hier »… */
  heading: string;
  cards: PhoneReminderCard[];
}

export interface PhoneReminders {
  due: PhoneReminderCard[];
  /** The tabs' counts, the search aside. */
  dueCount: number;
  nextCount: number;
  next: PhoneReminderDay[];
  /** Empty unless asked with `history: true`. */
  done: PhoneReminderDay[];
  /** « Tout lancer »: the due ids a project fits, in the cards' order. The
   *  button shows from two of them, as on the desktop. */
  launchAll: string[];
}

/** What the snapshot carries for the phone: the tab's badge, and a stamp
 *  that changes whenever the menu would show something else. */
export interface RemoteRemindersSignal {
  due: number;
  stamp: string;
}

// ─── The picture ────────────────────────────────────────────────────

/** What the picture reads of the store; `now` is the view's own. */
export type PhoneRemindersView = Pick<
  ReminderView,
  "due" | "upcoming" | "history" | "now" | "launching"
>;

/** The project fields the picture reads (the desktop's `Project` has them). */
interface PhoneProject {
  name: string;
  path: string;
  color: string;
}

/** A prompt cut to `PHONE_EXCERPT_CHARS`, never in the middle of an emoji. */
function excerptOf(prompt: string): { excerpt: string; long: boolean } {
  if (prompt.length <= PHONE_EXCERPT_CHARS)
    return { excerpt: prompt, long: false };
  let end = PHONE_EXCERPT_CHARS;
  const last = prompt.charCodeAt(end - 1);
  // A high surrogate left alone at the cut is half a character.
  if (last >= 0xd800 && last <= 0xdbff) end--;
  return { excerpt: prompt.slice(0, end), long: true };
}

function cardOf<T, P extends PhoneProject>(
  group: ProjectGroup<T, P>,
  line: (item: T) => PhoneReminderLine,
): PhoneReminderCard {
  return {
    name: group.name,
    color: group.project?.color ?? null,
    lines: group.items.map(line),
  };
}

/**
 * The menu as the phone shows it: what `due-tab`, `next-tab` and `done-tab`
 * show, cut the same way (by project, by day), with the same words at the
 * right of each line. The search filters « À venir » and « Faits » only, as
 * on the desktop; the counts leave it aside. `history: false` leaves « Faits »
 * empty (the desktop reads `done\` only when its tab opens).
 */
export function phoneReminders<P extends PhoneProject>(
  view: PhoneRemindersView,
  projects: readonly P[],
  { history, query }: { history: boolean; query: string },
): PhoneReminders {
  const canLaunch = (r: Reminder) =>
    reminderProject(projects, r.conversation) !== null;
  const launching = (id: string) => view.launching.has(id);
  /** « Lancer »'s tooltip when it says more than « its project ». */
  const launchNote = (r: Reminder): string[] => {
    const target = reminderProject(projects, r.conversation);
    return target && !target.fallback
      ? []
      : [launchTip(r.conversation, target)];
  };
  const withNotes = (notes: string[]) => (notes.length > 0 ? { notes } : {});

  const dueLine = (r: Reminder): PhoneReminderLine => ({
    id: r.id,
    title: reminderTitle(r.subject),
    ...excerptOf(r.prompt),
    series: r.repeat !== undefined,
    at: r.at,
    canLaunch: canLaunch(r),
    launching: launching(r.id),
    ...withNotes([
      ...launchNote(r),
      ...(r.repeat?.times === 1 ? [LAST_PASSAGE] : []),
    ]),
  });

  const nextLine = (r: Reminder): PhoneReminderLine => ({
    id: r.id,
    title: reminderTitle(r.subject),
    ...excerptOf(r.prompt),
    series: r.repeat !== undefined,
    at: r.at,
    meta: r.repeat ? repeatLabel(r.repeat, rhythmAt(r)) : hourLabel(r.at),
    canLaunch: canLaunch(r),
    launching: launching(r.id),
    ...(r.repeat ? { pills: repeatPills(r.repeat, rhythmAt(r)) } : {}),
    ...withNotes(launchNote(r)),
  });

  const doneLine = (entry: HistoryEntry): PhoneReminderLine => ({
    id: entry.id,
    title: reminderTitle(entry.subject),
    ...excerptOf(entry.prompt),
    series: false,
    at: entry.doneAt ?? entry.at,
    meta: historyOutcomeLabel(entry) ?? hourLabel(entry.doneAt ?? entry.at),
    canLaunch: false,
    // Claimed before its chat opens, it is listed before its pane is noted:
    // « Ouvrir » would find nothing yet.
    launching:
      entry.outcome === "launched" &&
      !entry.paneId &&
      view.launching.has(entry.seriesId ?? entry.id),
    launched: entry.outcome === "launched",
  });

  const dueGroups = groupByProject(view.due, projects);
  return {
    due: dueGroups.map((group) => cardOf(group, dueLine)),
    dueCount: view.due.length,
    nextCount: view.upcoming.length,
    next: upcomingByDay(
      searchReminders(view.upcoming, query),
      projects,
      view.now,
    ).map((day) => ({
      heading: day.label,
      cards: day.projects.map((group) => cardOf(group, nextLine)),
    })),
    done: history
      ? historyByDay(
          visibleHistory(view.history, query, view.now),
          projects,
          view.now,
        ).map((day) => ({
          heading: day.label,
          cards: day.projects.map((group) => cardOf(group, doneLine)),
        }))
      : [],
    launchAll: dueGroups
      .flatMap((group) => group.items)
      .filter(canLaunch)
      .map((r) => r.id),
  };
}

// ─── The signal ─────────────────────────────────────────────────────

/** FNV-1a, 32 bits, over UTF-16 units: short, and enough to tell two
 *  pictures apart (a clash only costs the phone one missed refresh). */
function fnv1a(text: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16);
}

const identity = (r: Reminder) => [
  r.id,
  r.conversation,
  r.at,
  r.subject,
  r.prompt,
  r.repeat ?? null,
  r.anchorAt ?? null,
];

/** The local day of `now`: the day headings and the history's window turn
 *  over with it. */
function dayOf(now: number): string {
  const d = new Date(now);
  return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`;
}

/**
 * What the snapshot tells the phone: the badge, and a stamp of everything the
 * picture is made of (the reminders of « À lancer » and « À venir », those
 * being opened, the history read, the projects that name the cards and the
 * day). Not of the clock itself: `now` moves every minute, and the snapshot
 * is sent again only when it changes.
 */
export function remindersSignal<P extends PhoneProject>(
  view: PhoneRemindersView,
  projects: readonly P[],
): RemoteRemindersSignal {
  const picture = [
    view.due.map(identity),
    view.upcoming.map(identity),
    [...view.launching].sort(),
    view.history.map((entry) => [entry.id, entry.paneId ?? null]),
    projects.map((p) => [p.name, p.path, p.color]),
    dayOf(view.now),
  ];
  return { due: view.due.length, stamp: fnv1a(JSON.stringify(picture)) };
}
