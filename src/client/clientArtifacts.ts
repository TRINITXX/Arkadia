import type { RemoteArtifact, RemoteArtifacts } from "@/lib/remoteSnapshot";
import type { SimulatorState } from "@/lib/useSimulatorReady";

/**
 * A tab of the artifact panel picked on the Mac page: this page's own choice,
 * never pc1's (as its tab and pane). `over` is the item pc1 showed then: once
 * pc1 brings another one forward (Claude published a page, the iPhone tab
 * opened by itself), the Mac follows it again.
 */
export interface ArtifactPick {
  tabId: string;
  key: string;
  over: string;
}

/** The item the Mac's panel shows for tab `tabId`: the one picked here while
 *  pc1 shows the same one as then, else pc1's (its first when pc1's is
 *  gone, as the desktop panel). None without a panel. */
export function shownArtifact(
  panel: RemoteArtifacts | undefined,
  tabId: string,
  pick: ArtifactPick | null,
): RemoteArtifact | undefined {
  const items = panel?.items ?? [];
  if (!panel || items.length === 0) return undefined;
  const picked =
    pick && pick.tabId === tabId && pick.over === panel.activeKey
      ? items.find((i) => i.key === pick.key)
      : undefined;
  return picked ?? items.find((i) => i.key === panel.activeKey) ?? items[0];
}

/** A page's link, opened in a new window (the Mac shell's default browser):
 *  a web link only, never another scheme. */
export function pageUrl(item: RemoteArtifact | undefined): string | null {
  if (item?.kind !== "page" || !item.url) return null;
  try {
    const url = new URL(item.url);
    return url.protocol === "https:" || url.protocol === "http:"
      ? url.href
      : null;
  } catch {
    return null;
  }
}

/**
 * What the Mac page's iPhone tab shows while `useSimulatorReady` waits:
 * the frame mounts once serve-sim answers (a frame that failed to connect
 * never retries). A probe that gave up mounts it anyway, with the notice:
 * the page may only be unable to probe (WebKit may refuse an https page's
 * fetch to http://localhost as mixed content), not to frame it.
 */
export function simulatorFrameView(state: SimulatorState): {
  mountFrame: boolean;
  notice: "starting" | "unreachable" | null;
} {
  switch (state) {
    case "ready":
      return { mountFrame: true, notice: null };
    case "unreachable":
      return { mountFrame: true, notice: "unreachable" };
    case "waiting":
      return { mountFrame: false, notice: "starting" };
  }
}
