import { useCallback, useMemo, useState } from "react";
import type { RemoteSnapshot } from "@/lib/remoteSnapshot";
import {
  initialSelection,
  pickPane,
  pickProject,
  pickTab,
  resolveSelection,
  shownTabIds,
  type ClientSelection,
  type ResolvedSelection,
} from "@/client/clientSelection";

export interface ClientSelectionApi extends ResolvedSelection {
  selectProject: (projectId: string) => void;
  selectTab: (projectId: string, tabId: string) => void;
  selectPane: (tabId: string, paneId: string) => void;
  /** The tab shown of each project, for the sidebar's highlight. */
  tabByProject: Record<string, string>;
}

/**
 * The page's own project, tab and pane (`clientSelection.ts`), seeded from
 * pc1's with the first snapshot. Nothing here is sent to pc1.
 */
export function useClientSelection(
  snapshot: RemoteSnapshot,
): ClientSelectionApi {
  // Seeded once; the setters below only ever replace it.
  const [selection, setSelection] = useState<ClientSelection>(() =>
    initialSelection(snapshot),
  );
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
  const tabByProject = useMemo(
    () => shownTabIds(snapshot, selection),
    [snapshot, selection],
  );
  return { ...resolved, selectProject, selectTab, selectPane, tabByProject };
}
