import { useMemo } from "react";
import { Sidepanel } from "@/components/Sidepanel";
import { TabBar } from "@/components/TabBar";
import { ClientPaneTree } from "@/client/client-pane-tree";
import type { ClientLink, ClientStatus } from "@/client/clientLink";
import { sidebarFromSnapshot } from "@/client/clientSidebar";
import { useClientSelection } from "@/client/useClientSelection";
import type { RemotePane, RemoteSnapshot } from "@/lib/remoteSnapshot";

// Callbacks of what the page does not do yet (opening, closing, moving,
// menus, sessions): the real components call them, nothing happens.
function noop() {}
const NO_HIDDEN_TABS: ReadonlySet<string> = new Set();
const NO_BELLS: Record<string, true> = {};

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
  const sidebar = useMemo(() => sidebarFromSnapshot(snapshot), [snapshot]);
  const { project, tab, activePaneId } = selection;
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
        onActivateTab={selection.selectTab}
        tabs={sidebar.tabs}
        paneAgentStates={sidebar.paneAgentStates}
        activeTabIdByProject={selection.tabByProject}
        activeProjectIds={sidebar.activeProjectIds}
        hiddenTabIds={NO_HIDDEN_TABS}
        accountMarks={sidebar.accountMarks}
        accountsPanel={null}
        remindersPanel={null}
      />
      <div className="flex min-w-0 flex-1 flex-col overflow-hidden">
        {status !== "open" && (
          <p className="bg-amber-500/10 px-3 py-1 text-xs text-amber-400">
            Connexion perdue, reprise…
          </p>
        )}
        <TabBar
          tabs={projectTabs}
          activeTabId={tab?.id ?? null}
          bellTabs={NO_BELLS}
          accountMarks={sidebar.accountMarks}
          onActivate={(tabId) =>
            project && selection.selectTab(project.id, tabId)
          }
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
