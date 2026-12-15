import { useCallback, useState } from "react";
import {
  pageUrl,
  shownArtifact,
  type ArtifactPick,
} from "@/client/clientArtifacts";
import type { ClientLink } from "@/client/clientLink";
import { openUrl } from "@/lib/bridge";
import type { RemoteAction } from "@/lib/remoteActions";
import type { RemoteArtifact, RemoteSnapshot } from "@/lib/remoteSnapshot";
import { useMounted } from "@/lib/useMounted";

export interface ClientArtifactsApi {
  /** The panel's tabs; empty: no panel (pc1 shows none for this tab). */
  items: RemoteArtifact[];
  /** The item on screen. */
  active: RemoteArtifact | undefined;
  /** A tab clicked: shown here, and a page opened in the browser. */
  select: (key: string) => void;
  /** A page in a new window (the Mac shell's default browser). */
  openPage: (item: RemoteArtifact) => void;
  /** Closed on pc1, as its own buttons close it. */
  close: (key: string) => void;
  closePanel: () => void;
}

/**
 * The artifact panel of the tab the Mac page shows, mirrored from pc1's
 * (`snapshot.artifacts`): it opens and closes with pc1's, and shows pc1's
 * item on screen until a tab is picked here (`shownArtifact`). Closing goes
 * to pc1 (`artifactClose`, `artifactClosePanel`), which the snapshot then
 * reflects.
 */
export function useClientArtifacts(
  link: ClientLink,
  snapshot: RemoteSnapshot,
  tabId: string | undefined,
  say: (message: string) => void,
): ClientArtifactsApi {
  const [pick, setPick] = useState<ArtifactPick | null>(null);
  const mounted = useMounted();
  const panel = tabId ? snapshot.artifacts?.[tabId] : undefined;
  const items = panel?.items ?? NO_ITEMS;
  const active = tabId ? shownArtifact(panel, tabId, pick) : undefined;
  const pc1Key = panel?.activeKey;

  const run = useCallback(
    (action: RemoteAction) => {
      link.act(action).catch((e: unknown) => {
        if (mounted.current) say(e instanceof Error ? e.message : String(e));
      });
    },
    [link, say, mounted],
  );
  const openPage = useCallback((item: RemoteArtifact) => {
    const url = pageUrl(item);
    if (url) void openUrl(url).catch(() => {});
  }, []);
  const select = useCallback(
    (key: string) => {
      const item = items.find((i) => i.key === key);
      if (!tabId || !item || pc1Key === undefined) return;
      setPick({ tabId, key, over: pc1Key });
      // A page cannot show here (pc1's own window per account).
      if (item.kind === "page") openPage(item);
    },
    [items, tabId, pc1Key, openPage],
  );
  const close = useCallback(
    (key: string) => {
      if (tabId) run({ kind: "artifactClose", tabId, key });
    },
    [tabId, run],
  );
  const closePanel = useCallback(() => {
    if (tabId) run({ kind: "artifactClosePanel", tabId });
  }, [tabId, run]);

  return { items, active, select, openPage, close, closePanel };
}

const NO_ITEMS: RemoteArtifact[] = [];
