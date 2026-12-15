import { useCallback, useEffect, useRef, useState } from "react";
import type { ClientLink } from "@/client/clientLink";
import {
  closeProjectRequest,
  closeTabAction,
  closeTabRequest,
  newTabAction,
  opensTabOnPick,
  promptButtonAction,
  runButtonAction,
  tabIdsToClose,
  type CloseRequest,
} from "@/client/clientActions";
import type { ClientSidebar } from "@/client/clientSidebar";
import type { ClientSelectionApi } from "@/client/useClientSelection";
import type { RemoteAction } from "@/lib/remoteActions";
import type { ActionButton } from "@/types";

const NOTICE_MS = 5000;

export interface ClientActionsApi {
  runToolbarButton: (button: ActionButton) => void;
  runPromptButton: (button: ActionButton) => void;
  /** The tab bar's « + ». */
  newTab: () => void;
  /** A sidebar click on a project: shown, and a tab opened if it has none. */
  openProject: (projectId: string) => void;
  requestCloseTab: (tabId: string) => void;
  requestCloseProjectTabs: (projectId: string) => void;
  /** A close waiting for the user's answer. */
  confirm: CloseRequest | null;
  confirmClose: () => void;
  cancelClose: () => void;
  /** What pc1 refused or the link could not carry, for a few seconds. */
  notice: string | null;
  /** Shows `message` as the notice (the sessions' and reminders' errors). */
  say: (message: string) => void;
}

/**
 * What the page does on pc1 for a click: the brain's actions (`link.act`),
 * on this page's own project and pane. A tab pc1 opens is shown when it
 * appears in the snapshot (`expectTab`); a tab it closes leaves the
 * snapshot, and the selection falls back by itself.
 */
export function useClientActions(
  link: ClientLink,
  sidebar: ClientSidebar,
  selection: ClientSelectionApi,
): ClientActionsApi {
  const { project, activePaneId, expectTab, selectProject } = selection;
  const [confirm, setConfirm] = useState<CloseRequest | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  // Projects with a new tab asked and not yet answered: a second click would
  // open another. Per project: the answer is for the project that asked.
  const opening = useRef(new Set<string>());
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => setNotice(null), NOTICE_MS);
    return () => clearTimeout(timer);
  }, [notice]);

  /** Runs one action; false when it failed (the notice says why). */
  const run = useCallback(
    async (action: RemoteAction): Promise<boolean> => {
      try {
        const result = await link.act(action);
        if (mounted.current && result.tabId) expectTab(result.tabId);
        return true;
      } catch (e) {
        if (mounted.current)
          setNotice(e instanceof Error ? e.message : String(e));
        return false;
      }
    },
    [link, expectTab],
  );

  const open = useCallback(
    async (projectId: string, chat: boolean) => {
      if (opening.current.has(projectId)) return;
      opening.current.add(projectId);
      try {
        await run(newTabAction(projectId, chat));
      } finally {
        opening.current.delete(projectId);
      }
    },
    [run],
  );

  const runToolbarButton = useCallback(
    (button: ActionButton) => {
      if (!project) return;
      void run(runButtonAction(project.id, activePaneId, button.id));
    },
    [project, activePaneId, run],
  );
  const runPromptButton = useCallback(
    (button: ActionButton) => {
      if (!activePaneId) return;
      void run(promptButtonAction(activePaneId, button.id));
    },
    [activePaneId, run],
  );
  const newTab = useCallback(() => {
    if (project) void open(project.id, false);
  }, [project, open]);
  const openProject = useCallback(
    (projectId: string) => {
      selectProject(projectId);
      if (opensTabOnPick(sidebar.tabs, project?.id ?? null, projectId))
        void open(projectId, true);
    },
    [selectProject, sidebar.tabs, project?.id, open],
  );

  const closeTabs = useCallback(
    async (tabIds: string[]) => {
      // One after the other: pc1's window closes each from the tabs it holds.
      for (const tabId of tabIds)
        if (!(await run(closeTabAction(tabId)))) return;
    },
    [run],
  );
  const ask = useCallback(
    (request: CloseRequest | null) => {
      if (!request) return;
      if (request.message) setConfirm(request);
      else void closeTabs(tabIdsToClose(request, sidebar.tabs));
    },
    [closeTabs, sidebar.tabs],
  );
  const requestCloseTab = useCallback(
    (tabId: string) =>
      ask(closeTabRequest(sidebar.tabs, sidebar.paneAgentStates, tabId)),
    [ask, sidebar.tabs, sidebar.paneAgentStates],
  );
  const requestCloseProjectTabs = useCallback(
    (projectId: string) =>
      ask(
        closeProjectRequest(sidebar.tabs, sidebar.paneAgentStates, projectId),
      ),
    [ask, sidebar.tabs, sidebar.paneAgentStates],
  );
  const confirmClose = useCallback(() => {
    if (!confirm) return;
    setConfirm(null);
    void closeTabs(tabIdsToClose(confirm, sidebar.tabs));
  }, [confirm, closeTabs, sidebar.tabs]);
  const cancelClose = useCallback(() => setConfirm(null), []);

  return {
    runToolbarButton,
    runPromptButton,
    newTab,
    openProject,
    requestCloseTab,
    requestCloseProjectTabs,
    confirm,
    confirmClose,
    cancelClose,
    notice,
    say: setNotice,
  };
}
