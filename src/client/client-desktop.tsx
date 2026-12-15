import { useCallback, useEffect, useMemo, useRef } from "react";
import { AccountsPanel } from "@/components/AccountsPanel";
import { FloatingPromptBar } from "@/components/PromptBar";
import { RemindersButton } from "@/components/RemindersButton";
import { Sidepanel } from "@/components/Sidepanel";
import { SessionsOverlay } from "@/components/sessions/sessions-overlay";
import { TabBar } from "@/components/TabBar";
import { Toolbar } from "@/components/Toolbar";
import { ClientArtifactPanel } from "@/client/client-artifact-panel";
import { ClientConfirm } from "@/client/client-confirm";
import { ClientPaneTree } from "@/client/client-pane-tree";
import { toolbarButtonsOf } from "@/client/clientActions";
import type { ClientLink, ClientStatus } from "@/client/clientLink";
import { sidebarFromSnapshot } from "@/client/clientSidebar";
import { useClientAccounts } from "@/client/useClientAccounts";
import { useClientArtifacts } from "@/client/useClientArtifacts";
import { useClientDrop } from "@/client/useClientDrop";
import { useClientActions } from "@/client/useClientActions";
import { useClientReminders } from "@/client/useClientReminders";
import { useClientSelection } from "@/client/useClientSelection";
import { useClientSessions } from "@/client/useClientSessions";
import { useClientTerminals } from "@/client/useClientTerminals";
import { useMacNotifications } from "@/client/useMacNotifications";
import type { RemotePane, RemoteSnapshot } from "@/lib/remoteSnapshot";
import { useReclaimSize } from "@/lib/useReclaimSize";

// Callbacks of what the page does not do yet (moving, menus): the
// real components call them, nothing happens.
function noop() {}
const NO_HIDDEN_TABS: ReadonlySet<string> = new Set();
/** Only « Retirer » reads it, and the Mac page has none. */
const NO_OPEN_PANES: Record<string, number> = {};

/**
 * The desktop's layout on pc1's snapshot: its real sidebar, tab bar and
 * panes. The project, tab and pane shown are this page's own choice.
 */
export function ClientDesktop({
  link,
  status,
  snapshot,
}: {
  link: ClientLink;
  status: ClientStatus;
  snapshot: RemoteSnapshot;
}) {
  const selection = useClientSelection(snapshot);
  const terminals = useClientTerminals(snapshot);
  const { clearBell } = terminals;
  const sidebar = useMemo(() => sidebarFromSnapshot(snapshot), [snapshot]);
  const actions = useClientActions(link, sidebar, selection);
  const sessions = useClientSessions(link, snapshot, selection, actions.say);
  const reminders = useClientReminders(link, selection, sessions, actions.say);
  const accounts = useClientAccounts(link, actions.say);
  const artifacts = useClientArtifacts(
    link,
    snapshot,
    selection.tab?.id,
    actions.say,
  );
  useClientDrop(selection.activePaneId, actions.say);
  useMacNotifications(link, selection.showPane);
  const toolbar = useMemo(
    () => toolbarButtonsOf(snapshot.toolbar),
    [snapshot.toolbar],
  );
  const promptButtons = useMemo(
    () =>
      snapshot.promptButtons ? toolbarButtonsOf(snapshot.promptButtons) : null,
    [snapshot.promptButtons],
  );
  const paneHostRef = useRef<HTMLDivElement>(null);
  const { project, tab, activePaneId } = selection;
  // A tab shown is a bell heard, as the desktop's `onActivateTab`.
  const { selectTab } = selection;
  const showTab = useCallback(
    (projectId: string, tabId: string) => {
      selectTab(projectId, tabId);
      clearBell(tabId);
    },
    [selectTab, clearBell],
  );
  // This window's size goes back to a pane a phone or the desktop resized.
  const activePaneIdRef = useRef(activePaneId);
  useEffect(() => {
    activePaneIdRef.current = activePaneId;
  }, [activePaneId]);
  useReclaimSize(activePaneIdRef);
  const projectTabs = useMemo(
    () => sidebar.tabs.filter((t) => t.projectId === project?.id),
    [sidebar, project?.id],
  );
  const panes = useMemo(
    () => new Map<string, RemotePane>(tab?.panes.map((p) => [p.id, p])),
    [tab],
  );
  // The desktop's rule: the floating prompt bar floats over a Claude terminal
  // (a chat has its own input, which this page does not feed from it yet).
  const activePane = activePaneId ? panes.get(activePaneId) : undefined;
  const promptBarShown =
    !!promptButtons && !!activePane?.claude && !activePane.chat;

  return (
    <div className="relative flex h-screen w-screen bg-zinc-950 text-zinc-100">
      <Sidepanel
        projects={sidebar.projects}
        workspaces={sidebar.workspaces}
        activeProjectId={project?.id ?? null}
        onActivate={actions.openProject}
        onAdd={noop}
        onAddWorkspace={noop}
        onProjectContextMenu={noop}
        onTabContextMenu={noop}
        onCloseProjectTabs={actions.requestCloseProjectTabs}
        onCloseTab={actions.requestCloseTab}
        onWorkspaceContextMenu={noop}
        onMoveProject={noop}
        onPlaceProjectInRoot={noop}
        onReorderWorkspaces={noop}
        onPlaceWorkspaceInRoot={noop}
        onToggleWorkspaceCollapsed={noop}
        onReorderActive={noop}
        onRestoreSession={null}
        onOpenSessions={() => sessions.openSessions()}
        onActivateTab={showTab}
        tabs={sidebar.tabs}
        paneAgentStates={sidebar.paneAgentStates}
        activeTabIdByProject={selection.tabByProject}
        activeProjectIds={sidebar.activeProjectIds}
        hiddenTabIds={NO_HIDDEN_TABS}
        accountMarks={sidebar.accountMarks}
        accountsPanel={
          accounts.state && (
            <AccountsPanel
              state={accounts.state}
              onSelect={accounts.onSelect}
              onRename={accounts.onRename}
              onRecolor={accounts.onRecolor}
              openPanesByAccount={NO_OPEN_PANES}
            />
          )
        }
        remindersPanel={
          <RemindersButton projects={sidebar.projects} {...reminders} />
        }
      />
      {/* Relative: the notice floats over the content, so it never changes a
          pane's size (the terminal would send this window's size back). */}
      <div className="relative flex min-w-0 flex-1 flex-col overflow-hidden">
        {(status !== "open" || actions.notice) && (
          <p className="pointer-events-none absolute inset-x-0 top-0 z-10 bg-zinc-950/90 px-3 py-1 text-xs text-amber-400">
            {status !== "open" ? "Connexion perdue, reprise…" : actions.notice}
          </p>
        )}
        <TabBar
          tabs={projectTabs}
          activeTabId={tab?.id ?? null}
          bellTabs={terminals.bellTabs}
          accountMarks={sidebar.accountMarks}
          onActivate={(tabId) => project && showTab(project.id, tabId)}
          onClose={actions.requestCloseTab}
          onContextMenu={noop}
          onSpawn={actions.newTab}
          onReorder={noop}
          disabled={!project}
          windowControls={false}
        />
        {/* The artifact panel opens below the tab bar, beside the toolbar
            and the panes, as on the desktop. */}
        <div className="flex min-h-0 flex-1 overflow-hidden">
          <div className="flex min-w-0 flex-1 flex-col overflow-hidden">
            {/* No settings, Chrome, sidepanel, account or chat switch yet: the
            buttons only run on pc1. */}
            <Toolbar
              buttons={toolbar}
              onRunAction={actions.runToolbarButton}
              disabled={!project}
              sidepanelOpen
            />
            {/* Positioned: the chat panes fill this box, not the window. */}
            <div
              ref={paneHostRef}
              className="relative flex min-h-0 flex-1 overflow-hidden"
            >
              {tab ? (
                <ClientPaneTree
                  key={tab.id}
                  link={link}
                  tree={tab.tree}
                  panes={panes}
                  palette={snapshot.palette}
                  activePaneId={activePaneId}
                  onActivate={(paneId) => selection.selectPane(tab.id, paneId)}
                  say={actions.say}
                />
              ) : (
                <div className="m-auto px-6 text-center text-sm text-zinc-500">
                  {project ? (
                    <>
                      <p>Aucun onglet ouvert dans ce projet.</p>
                      <button
                        type="button"
                        onClick={actions.newTab}
                        className="mt-3 rounded border border-zinc-800 bg-zinc-900 px-3 py-1.5 text-xs text-zinc-200 hover:border-zinc-700 hover:bg-zinc-800"
                      >
                        Ouvrir un onglet
                      </button>
                    </>
                  ) : (
                    <p>Choisissez un projet dans la barre latérale.</p>
                  )}
                </div>
              )}
              {promptBarShown && promptButtons && (
                <FloatingPromptBar
                  hostRef={paneHostRef}
                  buttons={promptButtons}
                  onRunAction={actions.runPromptButton}
                  background={snapshot.palette.bg}
                />
              )}
            </div>
          </div>
          {tab && artifacts.items.length > 0 && (
            <ClientArtifactPanel key={tab.id} artifacts={artifacts} />
          )}
        </div>
      </div>
      <SessionsOverlay
        open={sessions.open}
        onClose={sessions.close}
        initialSession={sessions.initialSession}
        onResume={sessions.onResume}
        livePaneBySession={sessions.livePaneBySession}
        onFocusPane={sessions.onFocusPane}
        projects={sidebar.projects}
      />
      {actions.confirm?.message && (
        <ClientConfirm
          title={actions.confirm.title}
          message={actions.confirm.message}
          confirmLabel="Fermer"
          onConfirm={actions.confirmClose}
          onCancel={actions.cancelClose}
        />
      )}
    </div>
  );
}
