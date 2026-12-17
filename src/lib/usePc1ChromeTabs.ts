import { useEffect, useRef } from "react";
import {
  chromeKey,
  closeArtifactByKey,
  isPc1Chrome,
  shownArtifact,
  showPc1Chrome,
  type ArtifactChange,
  type ArtifactsByTab,
} from "@/lib/artifactTabs";
import { remoteTabOfPane } from "@/lib/hostTabs";
import { subscribePeerEvent, usePeerState } from "@/lib/paneTransport";
import {
  mirrorPaneOf,
  pc1ChromePanes,
  unlistedPanes,
} from "@/lib/pc1ChromeView";
import type { MirrorSubscribe } from "@/lib/usePc1ChromeView";
import type { Tab } from "@/types";

/**
 * On the Mac, the « Chrome de pc1 » tabs of the panel (lot 10 of
 * `docs/portage-mac.md`). pc1 announces a pane's Chrome window
 * (`chrome-mirror-ready`): its tab comes forward in the panel of pc1's tab
 * that holds the pane, once, as `comeForwardOnce` does for the Mac's own
 * panes; a pane whose tab is not known yet waits for `remoteTabs`. Its
 * window gone (`chrome-mirror-gone`), the tab leaves. pc1 announces no
 * window already open when the link comes (back): the first snapshot then
 * lists them (`pc1ChromePanes`), their tabs are added without coming forward.
 * A pane it no longer lists is no longer counted as offered: its
 * `chrome-mirror-gone` may have been lost with the link, and its next
 * `chrome-mirror-ready` must bring its tab forward again. Its tab stays: pc1
 * lists only the Chrome tabs of its panels, and a tab closed there leaves the
 * window parked, alive.
 */
export function usePc1ChromeTabs({
  enabled,
  remoteTabs,
  changeArtifacts,
  subscribe = subscribePeerEvent,
}: {
  /** macOS only: pc1 films its windows for the Mac alone. */
  enabled: boolean;
  /** pc1's tabs as the Mac shows them (`remote.tabs`). */
  remoteTabs: Tab[];
  changeArtifacts: (change: (state: ArtifactsByTab) => ArtifactChange) => void;
  subscribe?: MirrorSubscribe;
}): void {
  const { connected, state } = usePeerState();
  const remoteTabsRef = useRef(remoteTabs);
  const changeRef = useRef(changeArtifacts);
  // Panes whose tab was offered: never brought forward again until their
  // window is gone, even once Alexis closed the tab.
  const offered = useRef(new Set<string>());
  // Panes heard of before their tab was known: whether to bring it forward.
  const waiting = useRef(new Map<string, boolean>());
  // The next snapshot heard with the link up lists the windows open.
  const syncPending = useRef(true);

  /** Pane `paneId`'s tab offered once; false while its pc1 tab is unknown. */
  const offerRef = useRef((paneId: string, forward: boolean): boolean => {
    if (offered.current.has(paneId)) return true;
    const owner = remoteTabOfPane(remoteTabsRef.current, paneId);
    if (!owner) return false;
    offered.current.add(paneId);
    changeRef.current((s) => ({
      state: showPc1Chrome(s, owner.id, paneId, forward),
      closed: [],
    }));
    return true;
  });

  /** Pane `paneId`'s window is gone: its « Chrome de pc1 » tab leaves. */
  const dropRef = useRef((paneId: string) => {
    waiting.current.delete(paneId);
    offered.current.delete(paneId);
    const key = chromeKey(paneId);
    // Only pc1's filmed window: never a tab of the Mac's own.
    changeRef.current((s) =>
      isPc1Chrome(shownArtifact(s, key))
        ? closeArtifactByKey(s, key)
        : { state: s, closed: [] },
    );
  });

  useEffect(() => {
    changeRef.current = changeArtifacts;
  }, [changeArtifacts]);

  useEffect(() => {
    remoteTabsRef.current = remoteTabs;
    if (!enabled) return;
    for (const [paneId, forward] of [...waiting.current]) {
      if (offerRef.current(paneId, forward)) waiting.current.delete(paneId);
    }
  }, [enabled, remoteTabs]);

  useEffect(() => {
    if (!enabled) return;
    const stops = [
      subscribe("chrome-mirror-ready", (payload) => {
        const paneId = mirrorPaneOf(payload);
        if (!paneId) return;
        if (offerRef.current(paneId, true)) waiting.current.delete(paneId);
        else waiting.current.set(paneId, true);
      }),
      subscribe("chrome-mirror-gone", (payload) => {
        const paneId = mirrorPaneOf(payload);
        if (paneId) dropRef.current(paneId);
      }),
    ];
    return () => stops.forEach((stop) => stop());
  }, [enabled, subscribe]);

  useEffect(() => {
    if (!enabled) return;
    if (!connected) {
      syncPending.current = true;
      return;
    }
    // On the Mac the link reports up only once pc1's fresh snapshot came
    // (`receive_state`): this one is never the snapshot kept through the
    // outage.
    if (!state || !syncPending.current) return;
    syncPending.current = false;
    const open = pc1ChromePanes(state.artifacts);
    const known = [...offered.current, ...waiting.current.keys()];
    for (const paneId of unlistedPanes(known, open)) {
      offered.current.delete(paneId);
      waiting.current.delete(paneId);
    }
    for (const paneId of open) {
      if (!offerRef.current(paneId, false) && !waiting.current.has(paneId))
        waiting.current.set(paneId, false);
    }
  }, [enabled, connected, state]);
}
