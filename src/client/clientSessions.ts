/**
 * Claude session id → the pane of pc1's snapshot already running it, as the
 * desktop's `livePanesBySession` (App.tsx): the sessions overlay's « go to
 * the tab » and « Ouvrir » on a launched reminder. Read when needed: panes
 * come and go. The readers are passed in, so it is tested without pc1.
 */

import type { RemoteSnapshot } from "@/lib/remoteSnapshot";
import { allProjects } from "@/client/clientSidebar";

export interface SessionReaders {
  /** A chat's live session (`liveSessionId`), null before it has one. */
  chatSession: (paneId: string) => string | null;
  /** A terminal's session from pc1's pane map (`pane_session_id`). */
  paneSession: (paneId: string) => Promise<string | null>;
}

export async function livePanesBySession(
  snapshot: RemoteSnapshot,
  { chatSession, paneSession }: SessionReaders,
): Promise<Record<string, string>> {
  const panes = allProjects(snapshot).flatMap((p) =>
    p.tabs.flatMap((t) => t.panes),
  );
  const pairs = await Promise.all(
    panes.map(async (pane) => {
      // A chat's session is its own, never its pane map's (a terminal
      // session may have run there before the chat).
      const sid = pane.chat
        ? (chatSession(pane.id) ?? pane.chatPane?.resume ?? null)
        : await paneSession(pane.id).catch(() => null);
      return sid ? ([sid, pane.id] as const) : null;
    }),
  );
  return Object.fromEntries(pairs.filter((p) => p !== null));
}
