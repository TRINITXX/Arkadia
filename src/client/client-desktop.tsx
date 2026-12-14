import { useCallback, useEffect, useMemo, useRef } from "react";
import { Sidepanel } from "@/components/Sidepanel";
import { TabBar } from "@/components/TabBar";
import { ClientPaneTree } from "@/client/client-pane-tree";
import type { ClientLink, ClientStatus } from "@/client/clientLink";
import { sidebarFromSnapshot } from "@/client/clientSidebar";
import { useClientSelection } from "@/client/useClientSelection";
import { useClientTerminals } from "@/client/useClientTerminals";
import type { RemotePane, RemoteSnapshot } from "@/lib/remoteSnapshot";
import { useReclaimSize } from "@/lib/useReclaimSize";

// Callbacks of what the page does not do yet (opening, closing, moving,
// menus, sessions): the real components call them, nothing happens.
function noop() {}
const NO_HIDDEN_TABS: ReadonlySet<string> = new Set();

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

  return (
    <div className="relative flex h-screen w-screen bg-zinc-950 text-zinc-100">
      <Sidepanel
        projects={sidebar.projects}
        workspaces={sidebar.workspaces}
        activeProjectId={project?.id ?? null}
        onActivate={selection.selectProject}
        onAdd={noop}
        onAddWorkspace={noop}
        onProjectContextMenu={noop}
        onTabContextMenu={noop}
        onCloseProjectTabs={noop}
        onCloseTab={noop}
        onWorkspaceContextMenu={noop}
        onMoveProject={noop}
        onPlaceProjectInRoot={noop}
        onReorderWorkspaces={noop}
        onPlaceWorkspaceInRoot={noop}
        onToggleWorkspaceCollapsed={noop}
        onReorderActive={noop}
        onRestoreSession={null}
        onOpenSessions={noop}
        onActivateTab={showTab}
        tabs={sidebar.tabs}
        paneAgentStates={sidebar.paneAgentStates}
        activeTabIdByProject={selection.tabByProject}
        activeProjectIds={sidebar.activeProjectIds}
        hiddenTabIds={NO_HIDDEN_TABS}
        accountMarks={sidebar.accountMarks}
        accountsPanel={null}
        remindersPanel={null}
      />
      {/* Relative: the notice floats over the content, so it never changes a
          pane's size (the terminal would send this window's size back). */}
      <div className="relative flex min-w-0 flex-1 flex-col overflow-hidden">
        {status !== "open" && (
          <p className="pointer-events-none absolute inset-x-0 top-0 z-10 bg-zinc-950/90 px-3 py-1 text-xs text-amber-400">
            Connexion perdue, reprise…
          </p>
        )}
        <TabBar
          tabs={projectTabs}
          activeTabId={tab?.id ?? null}
          bellTabs={terminals.bellTabs}
          accountMarks={sidebar.accountMarks}
          onActivate={(tabId) => project && showTab(project.id, tabId)}
          onClose={noop}
          onContextMenu={noop}
          onSpawn={noop}
          onReorder={noop}
          disabled
          windowControls={false}
        />
        {/* Positioned: the chat panes fill this box, not the window. */}
        <div className="relative flex min-h-0 flex-1 overflow-hidden">
          {tab ? (
            <ClientPaneTree
              key={tab.id}
              link={link}
              tree={tab.tree}
              panes={panes}
              palette={snapshot.palette}
              activePaneId={activePaneId}
              onActivate={(paneId) => selection.selectPane(tab.id, paneId)}
            />
          ) : (
            <p className="m-auto px-6 text-center text-sm text-zinc-500">
              {project
                ? "Aucun onglet ouvert dans ce projet."
                : "Choisissez un projet dans la barre latérale."}
            </p>
          )}
        </div>
      </div>
    </div>
  );
}
