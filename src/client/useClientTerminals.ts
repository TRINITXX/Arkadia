import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import {
  clearBell,
  acceptsFrame,
  goneFrames,
  ringBell,
  terminalIndex,
  type BellTabs,
} from "@/client/clientTerminals";
import { dropFrame, publishFrame } from "@/lib/frameStore";
import { subscribeStable } from "@/lib/tauriEvents";
import type { RemoteSnapshot } from "@/lib/remoteSnapshot";
import type { RenderPayload } from "@/types";

export interface ClientTerminals {
  /** Tabs where a terminal rang since they were last shown. */
  bellTabs: BellTabs;
  /** A tab was shown: its bell is heard. */
  clearBell: (tabId: string) => void;
}

/**
 * The terminal events of pc1 on the client page, as `App` hears them: the
 * frames go to the frame store the desktop's `Terminal` reads, a closed pane
 * drops its frame, a bell marks its tab. One listener each, subscribed once
 * (`subscribeStable`) and reading the snapshot through a ref, as `App` does:
 * a listener per snapshot would leak with every one.
 *
 * `terminal-cwd` is left unheard: a terminal's folder comes with the
 * snapshot (`shellCwd`). The pane itself is closed by pc1, the snapshot then
 * drops it.
 */
export function useClientTerminals(snapshot: RemoteSnapshot): ClientTerminals {
  const index = useMemo(() => terminalIndex(snapshot), [snapshot]);
  const indexRef = useRef(index);
  // The ids this hook put in the frame store: the ones it must release.
  const publishedRef = useRef(new Set<string>());
  useEffect(() => {
    indexRef.current = index;
    // A pane pc1 closed while the socket was down sent no `terminal-closed`:
    // its last frame goes once the snapshot stops listing it.
    for (const id of goneFrames(publishedRef.current, index.terminals)) {
      dropFrame(id);
      publishedRef.current.delete(id);
    }
  }, [index]);

  const [bellTabs, setBellTabs] = useState<BellTabs>({});

  useEffect(() => {
    const disposers = [
      subscribeStable<RenderPayload>(listen, "terminal-render", (payload) => {
        if (!acceptsFrame(payload.session_id, indexRef.current.terminals))
          return;
        publishedRef.current.add(payload.session_id);
        publishFrame(payload);
      }),
      subscribeStable<{ session_id: string }>(
        listen,
        "terminal-closed",
        (payload) => {
          publishedRef.current.delete(payload.session_id);
          dropFrame(payload.session_id);
        },
      ),
      subscribeStable<{ session_id: string }>(
        listen,
        "terminal-bell",
        (payload) => {
          const tabId = indexRef.current.tabOfPane.get(payload.session_id);
          if (tabId) setBellTabs((prev) => ringBell(prev, tabId));
        },
      ),
    ];
    return () => {
      for (const dispose of disposers) dispose();
    };
  }, []);

  const clear = useCallback(
    (tabId: string) => setBellTabs((prev) => clearBell(prev, tabId)),
    [],
  );
  return { bellTabs, clearBell: clear };
}
