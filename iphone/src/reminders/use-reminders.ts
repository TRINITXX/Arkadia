import { useCallback, useEffect, useRef, useState } from "react";
import { router, useFocusEffect } from "expo-router";
import { defaultTab, type ReminderTab } from "@/lib/reminderMenu";
import type { Repeat } from "@/lib/reminders";
import type { RemoteAction, RemoteActionResult } from "@/lib/remoteActions";
import type { PhoneReminders } from "@/lib/remoteReminders";
import { act, useRemoteView } from "~/remote/connection";
import { showFailure } from "~/ui/notice";
import { useAppActive } from "~/ui/use-app-active";

/** Typing pause before the PC filters « À venir » or « Faits ». */
const SEARCH_DELAY_MS = 350;

type SearchTab = Exclude<ReminderTab, "due">;
type Queries = Record<SearchTab, string>;

/**
 * `loading`: nothing read yet. `outdated`: the PC was built before the tab
 * (no `reminders` in its snapshot or its answer). `failed`: nothing to show
 * and the PC did not answer.
 */
export type RemindersPhase = "loading" | "ready" | "outdated" | "failed";

const messageOf = (e: unknown) => (e instanceof Error ? e.message : String(e));

/**
 * The « Rappels » tab's data (`remoteReminders`): the PC builds every list,
 * display-ready, and runs every action. Read again on arrival, each time the
 * tab comes back on screen, when the snapshot's `reminders.stamp` changes,
 * when the segment or the search changes, back in the foreground and back
 * online. The last list stays on screen while the next one is read; a read
 * older than the last one asked for is dropped.
 */
export function useReminders() {
  const { status, snapshot } = useRemoteView();
  const appActive = useAppActive();
  const stamp = snapshot?.reminders?.stamp ?? null;
  const hasSignal = snapshot !== null && snapshot.reminders !== undefined;

  // The segment, picked once the first snapshot says how many are due:
  // « À venir » when none is, as the desktop's menu. Not at mount: the tab
  // bar mounts every tab at the app's start, before any snapshot. A tap on a
  // segment decides from then on.
  const [chosen, setChosen] = useState<ReminderTab | null>(null);
  const firstDue = snapshot?.reminders?.due;
  useEffect(() => {
    if (chosen === null && firstDue !== undefined)
      setChosen(defaultTab(firstDue));
  }, [chosen, firstDue]);
  const tab = chosen ?? "due";
  // Bumped each time the tab comes back on screen (not on its first
  // arrival, which the read below covers): a native tab stays mounted.
  const [shown, setShown] = useState(0);
  const arrived = useRef(false);
  useFocusEffect(
    useCallback(() => {
      if (arrived.current) setShown((n) => n + 1);
      arrived.current = true;
    }, []),
  );
  // One search kept per tab; `sent` is what the PC was last asked, a
  // typing pause behind.
  const [queries, setQueries] = useState<Queries>({ next: "", done: "" });
  const [sent, setSent] = useState<Queries>(queries);
  const [lists, setLists] = useState<
    Partial<Record<ReminderTab, PhoneReminders>>
  >({});
  // The latest answer, whichever tab asked: it holds the tabs' counts.
  const [latest, setLatest] = useState<PhoneReminders | null>(null);
  const [failed, setFailed] = useState(false);
  const [unsupported, setUnsupported] = useState(false);
  const [busy, setBusy] = useState<ReadonlySet<string>>(new Set());

  useEffect(() => {
    const timer = setTimeout(() => setSent(queries), SEARCH_DELAY_MS);
    return () => clearTimeout(timer);
  }, [queries]);

  const query = tab === "due" ? "" : sent[tab].trim();
  const asked = useRef(0);
  const current = useRef({ tab, query });
  current.current = { tab, query };

  // The newest read: an action frees its buttons once that one landed.
  const newest = useRef<Promise<void>>(Promise.resolve());
  const read = useCallback((which: ReminderTab, search: string) => {
    const seq = ++asked.current;
    const reading = (async () => {
      try {
        const { reminders } = await act({
          kind: "remindersList",
          history: which === "done",
          ...(search ? { query: search } : {}),
        });
        if (seq !== asked.current) return;
        if (!reminders) {
          setUnsupported(true);
          return;
        }
        setUnsupported(false);
        setFailed(false);
        setLists((prev) => ({ ...prev, [which]: reminders }));
        setLatest(reminders);
      } catch {
        if (seq === asked.current) setFailed(true);
      }
    })();
    newest.current = reading;
    return reading;
  }, []);
  /** Settles once the newest read has landed, however many came after. */
  const settled = useCallback(async () => {
    let waited: Promise<void>;
    do {
      waited = newest.current;
      await waited;
    } while (waited !== newest.current);
  }, []);

  useEffect(() => {
    if (!appActive || status !== "open" || !hasSignal || chosen === null)
      return;
    void read(tab, query);
    // `stamp`: the PC's menu shows something else; `shown`: back on screen.
  }, [read, appActive, status, hasSignal, chosen, stamp, tab, query, shown]);

  const selectTab = useCallback(
    (next: ReminderTab) => {
      setChosen(next);
      // The pause is for typing, not for a tab: its search goes out now.
      setSent(queries);
    },
    [queries],
  );

  const setQuery = useCallback(
    (text: string) => {
      if (tab !== "due") setQueries((prev) => ({ ...prev, [tab]: text }));
    },
    [tab],
  );

  /**
   * Runs an action on the PC, then reads the list again before freeing `ids`:
   * freed earlier, a line would show its old state, « Lancer » included.
   */
  const run = useCallback(
    async (
      ids: string[],
      action: RemoteAction,
    ): Promise<RemoteActionResult | null> => {
      setBusy((prev) => new Set([...prev, ...ids]));
      try {
        const result = await act(action);
        await read(current.current.tab, current.current.query);
        // A newer read may have dropped this one's list: wait for it too.
        await settled();
        return result;
      } catch (e) {
        showFailure(messageOf(e));
        return null;
      } finally {
        setBusy((prev) => {
          const next = new Set(prev);
          for (const id of ids) next.delete(id);
          return next;
        });
      }
    },
    [read, settled],
  );

  const launch = useCallback(
    (ids: string[]) => run(ids, { kind: "reminderLaunch", ids }),
    [run],
  );
  const postpone = useCallback(
    (id: string, at: string) => run([id], { kind: "reminderAt", id, at }),
    [run],
  );
  const setRepeat = useCallback(
    (id: string, repeat: Repeat | null) =>
      run([id], { kind: "reminderRepeat", id, repeat }),
    [run],
  );
  const drop = useCallback(
    (id: string, outcome: "dismissed" | "stopped") =>
      run([id], { kind: "reminderDrop", id, outcome }),
    [run],
  );
  const requeue = useCallback(
    (doneId: string) => run([doneId], { kind: "reminderRequeue", doneId }),
    [run],
  );

  /** « Ouvrir »: stays on the list when the PC finds no conversation. */
  const open = useCallback(
    async (doneId: string) => {
      const result = await run([doneId], { kind: "reminderOpen", doneId });
      if (!result) return;
      if (result.tabId)
        router.push({ pathname: "/tab/[id]", params: { id: result.tabId } });
      else showFailure("Conversation introuvable");
    },
    [run],
  );

  /** « Voir tout »: the whole prompt; throws what the PC refused with. */
  const promptOf = useCallback(
    async (id: string, done: boolean): Promise<string> => {
      const { text } = await act({ kind: "reminderPrompt", id, done });
      return text ?? "";
    },
    [],
  );

  const list = lists[tab] ?? null;
  const outdated = snapshot !== null && (!snapshot.reminders || unsupported);
  const phase: RemindersPhase = outdated
    ? "outdated"
    : list
      ? "ready"
      : failed || status === "lost"
        ? "failed"
        : "loading";

  return {
    tab,
    selectTab,
    query: tab === "due" ? "" : queries[tab],
    setQuery,
    list,
    phase,
    /** The tabs' counts, from the latest answer. */
    dueCount: latest?.dueCount ?? snapshot?.reminders?.due ?? 0,
    nextCount: latest?.nextCount ?? 0,
    /** Buttons work only while the PC is reachable. */
    online: status === "open",
    busy,
    launch,
    postpone,
    setRepeat,
    drop,
    requeue,
    open,
    promptOf,
  };
}

export type RemindersApi = ReturnType<typeof useReminders>;
