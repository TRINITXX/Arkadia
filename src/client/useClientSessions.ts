import { useCallback, useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import type { ClientLink } from "@/client/clientLink";
import {
  livePanesBySession,
  type SessionReaders,
} from "@/client/clientSessions";
import type { ClientSelectionApi } from "@/client/useClientSelection";
import { liveSessionId } from "@/lib/chat/chatLive";
import type { RemoteSnapshot } from "@/lib/remoteSnapshot";
import type { ClaudeSession } from "@/lib/sessionsIndex";
import { useMounted } from "@/lib/useMounted";

const READERS: SessionReaders = {
  chatSession: liveSessionId,
  paneSession: (paneId) => invoke<string | null>("pane_session_id", { paneId }),
};

export interface ClientSessionsApi {
  /** « Sessions récentes » shown. */
  open: boolean;
  /** The conversation it opens on (« Ouvrir » on a launched reminder). */
  initialSession: ClaudeSession | null;
  livePaneBySession: Record<string, string>;
  /** Opens the overlay, on `session` when given. */
  openSessions: (session?: ClaudeSession | null) => void;
  close: () => void;
  onResume: (session: ClaudeSession) => void;
  onFocusPane: (paneId: string) => void;
  /** The pane of pc1's snapshot that runs `session`, read now. */
  findLivePane: (session: ClaudeSession) => Promise<string | null>;
}

/**
 * The sessions overlay on the client page, as the desktop's: « Reprendre »
 * asks pc1 (`resume`, as a chat) and shows the tab it gives in its project
 * (`expectTab` with focus); a session a pane already runs goes to that pane
 * on this page only (`showPane`).
 */
export function useClientSessions(
  link: ClientLink,
  snapshot: RemoteSnapshot,
  selection: ClientSelectionApi,
  say: (message: string) => void,
): ClientSessionsApi {
  const { expectTab, showPane } = selection;
  const [open, setOpen] = useState(false);
  const [initialSession, setInitialSession] = useState<ClaudeSession | null>(
    null,
  );
  const [livePaneBySession, setLivePaneBySession] = useState<
    Record<string, string>
  >({});
  const mounted = useMounted();
  const snapshotRef = useRef(snapshot);
  useEffect(() => {
    snapshotRef.current = snapshot;
  }, [snapshot]);

  // Rebuilt on each open: panes come and go while the overlay is closed.
  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    void livePanesBySession(snapshotRef.current, READERS).then((map) => {
      if (!cancelled) setLivePaneBySession(map);
    });
    return () => {
      cancelled = true;
    };
  }, [open]);

  const openSessions = useCallback((session: ClaudeSession | null = null) => {
    setInitialSession(session);
    setOpen(true);
  }, []);
  const close = useCallback(() => {
    setOpen(false);
    setInitialSession(null);
    setLivePaneBySession({});
  }, []);

  const onResume = useCallback(
    (session: ClaudeSession) => {
      void link.act({ kind: "resume", session, chat: true }).then(
        (result) => {
          if (mounted.current && result.tabId) expectTab(result.tabId, true);
        },
        (e: unknown) => {
          if (mounted.current) say(e instanceof Error ? e.message : String(e));
        },
      );
    },
    [link, expectTab, say, mounted],
  );
  const onFocusPane = useCallback(
    (paneId: string) => {
      if (!showPane(paneId)) say("Cet onglet n'est plus ouvert");
    },
    [showPane, say],
  );
  const findLivePane = useCallback(
    async (session: ClaudeSession) =>
      (await livePanesBySession(snapshotRef.current, READERS))[session.id] ??
      null,
    [],
  );

  return {
    open,
    initialSession,
    livePaneBySession,
    openSessions,
    close,
    onResume,
    onFocusPane,
    findLivePane,
  };
}
