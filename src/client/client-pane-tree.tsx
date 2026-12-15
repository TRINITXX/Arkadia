import { ClientChatPane } from "@/client/client-chat-pane";
import { ClientTerminalPane } from "@/client/client-terminal-pane";
import type { ClientLink } from "@/client/clientLink";
import type { RemotePane } from "@/lib/remoteSnapshot";
import type { PaneTree, TerminalPalette } from "@/types";

/**
 * A tab's splits as `PaneTreeView` draws them, on the client page: a chat
 * pane is the desktop's `ChatPane`, a terminal the desktop's `Terminal`. The
 * split's divider does not move: the ratio is pc1's.
 */
export function ClientPaneTree({
  link,
  tree,
  panes,
  palette,
  activePaneId,
  onActivate,
  say,
}: {
  link: ClientLink;
  tree: PaneTree;
  panes: ReadonlyMap<string, RemotePane>;
  palette: TerminalPalette;
  activePaneId: string | null;
  onActivate: (paneId: string) => void;
  /** The page's notice: why a file did not reach pc1. */
  say: (message: string) => void;
}) {
  if (tree.kind === "leaf") {
    const pane = panes.get(tree.paneId);
    if (!pane) return null;
    return (
      // Positioned: the chat fills this box, not the window.
      <div className="relative h-full w-full" data-pane-id={pane.id}>
        {pane.chat && pane.chatPane ? (
          <ClientChatPane
            key={pane.id}
            link={link}
            pane={pane}
            isActive={pane.id === activePaneId}
            onActivate={() => onActivate(pane.id)}
            say={say}
          />
        ) : (
          <ClientTerminalPane
            key={pane.id}
            pane={pane}
            palette={palette}
            isActive={pane.id === activePaneId}
            onActivate={() => onActivate(pane.id)}
            say={say}
          />
        )}
      </div>
    );
  }

  const horizontal = tree.direction === "horizontal";
  const children = [tree.first, tree.second].map((child, i) => (
    <div
      key={i}
      style={{
        flexBasis: `${((i === 0 ? tree.ratio : 1 - tree.ratio) * 100).toFixed(2)}%`,
      }}
      className="min-h-0 min-w-0 overflow-hidden"
    >
      <ClientPaneTree
        link={link}
        tree={child}
        panes={panes}
        palette={palette}
        activePaneId={activePaneId}
        onActivate={onActivate}
        say={say}
      />
    </div>
  ));
  return (
    <div
      className={`flex h-full w-full min-h-0 min-w-0 ${horizontal ? "flex-row" : "flex-col"}`}
    >
      {children[0]}
      <div
        className={
          horizontal ? "w-1 shrink-0 bg-zinc-900" : "h-1 shrink-0 bg-zinc-900"
        }
      />
      {children[1]}
    </div>
  );
}
