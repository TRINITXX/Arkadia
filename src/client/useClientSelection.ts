import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { RemoteSnapshot } from "@/lib/remoteSnapshot";
import {
  expectTab as newExpectedTab,
  initialSelection,
  pickPane,
  pickProject,
  pickTab,
  resolveSelection,
  revealPane,
  settleExpected,
  showExpected,
  shownTabIds,
  type ClientSelection,
  type ExpectedTab,
  type ResolvedSelection,
} from "@/client/clientSelection";

export interface ClientSelectionApi extends ResolvedSelection {
  selectProject: (projectId: string) => void;
  selectTab: (projectId: string, tabId: string) => void;
  selectPane: (tabId: string, paneId: string) => void;
  /** A tab pc1 was asked for: shown once it is in the snapshot, its project
   *  too with `focus`. */
  expectTab: (tabId: string, focus?: boolean) => void;
  /** Shows the project, tab and pane of `paneId`; false when it is gone. */
  showPane: (paneId: string) => boolean;
  /** The tab shown of each project, for the sidebar's highlight. */
  tabByProject: Record<string, string>;
}

/**
 * The page's own project, tab and pane (`clientSelection.ts`), seeded from
 * pc1's with the first snapshot. Nothing here is sent to pc1. A tab this
 * page asked for (`expectTab`) is shown when it arrives, or forgotten after
 * a few seconds, in its own project, which is not switched to unless asked
 * (`focus`).
 */
export function useClientSelection(
  snapshot: RemoteSnapshot,
): ClientSelectionApi {
  // Seeded once; the setters below only ever replace it.
  const [selection, setSelection] = useState<ClientSelection>(() =>
    initialSelection(snapshot),
  );
  const [expected, setExpected] = useState<ExpectedTab | null>(null);
  const resolved = useMemo(
    () => resolveSelection(snapshot, selection),
    [snapshot, selection],
  );
  const selectProject = useCallback(
    (projectId: string) => setSelection((s) => pickProject(s, projectId)),
    [],
  );
  const selectTab = useCallback(
    (projectId: string, tabId: string) =>
      setSelection((s) => pickTab(s, projectId, tabId)),
    [],
  );
  const selectPane = useCallback(
    (tabId: string, paneId: string) =>
      setSelection((s) => pickPane(s, tabId, paneId)),
    [],
  );
  const expectTab = useCallback(
    (tabId: string, focus = false) =>
      setExpected(newExpectedTab(tabId, Date.now(), focus)),
    [],
  );
  // Read from the latest snapshot: the answer is needed at once.
  const snapshotRef = useRef(snapshot);
  useEffect(() => {
    snapshotRef.current = snapshot;
  }, [snapshot]);
  const showPane = useCallback((paneId: string) => {
    const shown = snapshotRef.current;
    if (!revealPane(shown, initialSelection(shown), paneId)) return false;
    setSelection((s) => revealPane(shown, s, paneId) ?? s);
    return true;
  }, []);
  useEffect(() => {
    if (!expected) return;
    const arrival = settleExpected(snapshot, expected, Date.now());
    if (arrival.status === "waiting") {
      const timer = setTimeout(
        () => setExpected(null),
        Math.max(0, expected.until - Date.now()),
      );
      return () => clearTimeout(timer);
    }
    if (arrival.status === "arrived")
      setSelection((s) => showExpected(s, expected, arrival.projectId));
    setExpected(null);
  }, [snapshot, expected]);
  const tabByProject = useMemo(
    () => shownTabIds(snapshot, selection),
    [snapshot, selection],
  );
  return {
    ...resolved,
    selectProject,
    selectTab,
    selectPane,
    expectTab,
    showPane,
    tabByProject,
  };
}
