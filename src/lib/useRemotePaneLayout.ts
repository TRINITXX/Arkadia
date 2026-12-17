import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  answeredError,
  dragRatio,
  dropRatio,
  reconcileRatios,
  settleRatio,
  withPendingRatios,
  type PendingRatios,
} from "@/lib/hostTabs";
import {
  closePaneAction,
  peerRequest,
  setRatioAction,
  splitPaneAction,
} from "@/lib/peerActions";
import type { RemoteAction } from "@/lib/remoteActions";
import type { SplitDirection, Tab } from "@/types";

type Toast = (level: "info" | "error", message: string) => void;

/**
 * A tab of the other machine laid out from here, as a local one: its pane
 * menu's split and close, and its splits dragged, run there over the link
 * (`splitPane`, `closePane`, `setRatio`). A drag shows here at once and is
 * sent on release only; its ratio stays on screen until that machine's
 * snapshot carries it (`reconcileRatios`). `tabs`: `remoteTabs` as drawn.
 */
export function useRemotePaneLayout(
  remoteTabs: readonly Tab[],
  onToast: Toast,
): {
  tabs: readonly Tab[];
  split: (tabId: string, paneId: string, direction: SplitDirection) => void;
  close: (tabId: string, paneId: string) => void;
  /** Each move of a drag: shown here only. */
  drag: (tabId: string, path: number[], ratio: number) => void;
  /** The drag released: sent to the other machine. */
  settle: (tabId: string, path: number[], ratio: number) => void;
} {
  const [pending, setPending] = useState<PendingRatios>({});
  const tabsRef = useRef(remoteTabs);
  const toastRef = useRef(onToast);
  useEffect(() => {
    tabsRef.current = remoteTabs;
    toastRef.current = onToast;
  }, [remoteTabs, onToast]);

  useEffect(() => {
    setPending((cur) => reconcileRatios(cur, remoteTabs));
  }, [remoteTabs]);

  /** Resolves true when the other machine did it; else its toast is said. */
  const request = useCallback(
    async (action: RemoteAction, failure: string): Promise<boolean> => {
      try {
        const why = answeredError(await peerRequest(action, failure));
        if (!why) return true;
        toastRef.current("error", `${failure} : ${why}`);
      } catch (e) {
        toastRef.current("error", e instanceof Error ? e.message : String(e));
      }
      return false;
    },
    [],
  );

  const split = useCallback(
    (tabId: string, paneId: string, direction: SplitDirection) =>
      void request(
        splitPaneAction(tabId, paneId, direction),
        "Séparation impossible",
      ),
    [request],
  );

  // A pane closed here asks nothing first: nor does one of the other machine.
  const close = useCallback(
    (tabId: string, paneId: string) =>
      void request(closePaneAction(tabId, paneId), "Fermeture impossible"),
    [request],
  );

  const drag = useCallback((tabId: string, path: number[], ratio: number) => {
    const tree = tabsRef.current.find((t) => t.id === tabId)?.tree;
    if (tree) setPending((cur) => dragRatio(cur, tabId, tree, path, ratio));
  }, []);

  const settle = useCallback(
    (tabId: string, path: number[], ratio: number) => {
      const action = setRatioAction(tabId, path, ratio);
      if (action?.kind !== "setRatio") return;
      setPending((cur) => settleRatio(cur, tabId, path, action.ratio));
      void request(action, "Redimensionnement impossible").then((done) => {
        if (!done)
          setPending((cur) => dropRatio(cur, tabId, path, action.ratio));
      });
    },
    [request],
  );

  const tabs = useMemo(
    () => withPendingRatios(remoteTabs, pending),
    [remoteTabs, pending],
  );
  return { tabs, split, close, drag, settle };
}
