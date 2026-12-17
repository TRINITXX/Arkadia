import { readText, writeText } from "@tauri-apps/plugin-clipboard-manager";
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type RefObject,
} from "react";
import {
  createInputQueue,
  textInputs,
  type InputQueue,
} from "@/lib/macChromeView";
import {
  peerMirrorInvoke,
  subscribePeerEvent,
  usePeerState,
} from "@/lib/paneTransport";
import {
  applyMirrorEvent,
  INITIAL_MIRROR_VIEW,
  KEEPALIVE_MS,
  mirrorPaneOf,
  mirrorSize,
  parseMirrorClipboard,
  parseMirrorFrame,
  parseMirrorState,
  pastedText,
  refusalOf,
  REOPEN_DELAY_MS,
  RESIZE_DELAY_MS,
  type MirrorEvent,
  type MirrorView,
} from "@/lib/pc1ChromeView";
import type {
  ChromeMirrorCommand,
  ChromeMirrorInput,
} from "@/lib/remoteProtocol";

/** Runs a mirror command on pc1 (`peerMirrorInvoke`). */
export type MirrorCall = (
  cmd: ChromeMirrorCommand,
  args: Record<string, unknown>,
) => Promise<unknown>;

/** Hears an event of pc1's (`subscribePeerEvent`). */
export type MirrorSubscribe = (
  name:
    | "chrome-mirror-frame"
    | "chrome-mirror-state"
    | "chrome-mirror-ready"
    | "chrome-mirror-gone"
    | "chrome-mirror-clipboard",
  cb: (payload: unknown) => void,
) => () => void;

/**
 * The end of each pane's last run: a view of the same pane asks again only
 * once the close before it has left (a late close would end the new view).
 */
const teardowns = new Map<string, Promise<void>>();

export interface Pc1ChromeViewApi {
  /** The picture's area: its size is what pc1 is asked for. */
  areaRef: RefObject<HTMLDivElement>;
  /** The area's size in CSS px, 0 before it is laid out. */
  areaSize: { width: number; height: number };
  /** The size pc1 was last asked for (its window's, in DIP). */
  asked: { width: number; height: number } | null;
  view: MirrorView;
  /** The peer link is up. */
  connected: boolean;
  input: (event: ChromeMirrorInput) => void;
  /** Cmd+V: the Mac's clipboard, typed on pc1 in order with the rest. */
  paste: () => void;
  /** « Reprendre la main » after someone used pc1. */
  resume: () => void;
}

/**
 * pc1's Chrome window for pane `paneId`, filmed while this is mounted and
 * the page is visible (`pc1ChromeView.ts`): asked at the area's whole size
 * once laid out, again every `KEEPALIVE_MS` and `RESIZE_DELAY_MS` after a
 * size change; closed on unmount or when the page hides.
 */
export function usePc1ChromeView({
  paneId,
  call = peerMirrorInvoke,
  subscribe = subscribePeerEvent,
  readClipboard = readText,
  writeClipboard = writeText,
}: {
  paneId: string;
  call?: MirrorCall;
  subscribe?: MirrorSubscribe;
  readClipboard?: () => Promise<string>;
  writeClipboard?: (text: string) => Promise<void>;
}): Pc1ChromeViewApi {
  const areaRef = useRef<HTMLDivElement>(null);
  const [view, setView] = useState(INITIAL_MIRROR_VIEW);
  const [areaSize, setAreaSize] = useState({ width: 0, height: 0 });
  const [asked, setAsked] = useState<{ width: number; height: number } | null>(
    null,
  );
  const [visible, setVisible] = useState(
    () => typeof document === "undefined" || !document.hidden,
  );
  const { connected } = usePeerState();
  // Read and changed at once by the handlers: the epoch an answer is
  // checked against must be the one its request left with.
  const viewRef = useRef(view);
  const callRef = useRef(call);
  const clipboardRef = useRef(readClipboard);
  const writeRef = useRef(writeClipboard);
  const queueRef = useRef<InputQueue | null>(null);
  // Inputs in order, a paste's text included (the clipboard is read first).
  const chain = useRef<Promise<void>>(Promise.resolve());
  // The running request's « ask now », null while nothing runs.
  const askNow = useRef<(() => void) | null>(null);

  useEffect(() => {
    callRef.current = call;
    clipboardRef.current = readClipboard;
    writeRef.current = writeClipboard;
  }, [call, readClipboard, writeClipboard]);

  // An answer that comes after the view left changes nothing.
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  const apply = useCallback((event: MirrorEvent) => {
    if (!alive.current) return;
    const next = applyMirrorEvent(viewRef.current, event);
    if (next === viewRef.current) return;
    viewRef.current = next;
    setView(next);
  }, []);

  /** Sends `cmd` stamped with the epoch it leaves in; its answer applies
   *  only if no stop came since. */
  const request = useCallback(
    (cmd: "chrome_mirror_open" | "chrome_mirror_resume", args: object) => {
      const epoch = viewRef.current.epoch;
      apply({ type: "asked", epoch });
      return callRef.current(cmd, { paneId, ...args }).then(
        () =>
          apply({
            type: "accepted",
            epoch,
            resumed: cmd !== "chrome_mirror_open",
          }),
        (e: unknown) => {
          if (viewRef.current.epoch === epoch)
            apply({ type: "refused", reason: refusalOf(e) });
        },
      );
    },
    [apply, paneId],
  );

  useEffect(() => {
    const onVisibility = () => setVisible(!document.hidden);
    document.addEventListener("visibilitychange", onVisibility);
    return () => document.removeEventListener("visibilitychange", onVisibility);
  }, []);

  // pc1's events for this pane, heard while mounted.
  useEffect(() => {
    let reopen: ReturnType<typeof setTimeout> | null = null;
    const stops = [
      subscribe("chrome-mirror-frame", (payload) => {
        const frame = parseMirrorFrame(payload, paneId);
        if (frame) apply({ type: "frame", frame });
      }),
      subscribe("chrome-mirror-state", (payload) => {
        const state = parseMirrorState(payload, paneId);
        if (!state) return;
        apply({ type: "state", state });
        // Closed while the tab still shows (another view's close, pc1's
        // own end): asked again, once.
        if (state === "closed" && askNow.current && reopen === null) {
          reopen = setTimeout(() => {
            reopen = null;
            askNow.current?.();
          }, REOPEN_DELAY_MS);
        }
      }),
      subscribe("chrome-mirror-gone", (payload) => {
        if (mirrorPaneOf(payload) === paneId) apply({ type: "gone" });
      }),
      // Its window is (back) there: asked at once, not at the next round.
      subscribe("chrome-mirror-ready", (payload) => {
        if (mirrorPaneOf(payload) === paneId) askNow.current?.();
      }),
      // Cmd+C or « Copier » in the filmed Chrome: into the Mac's clipboard.
      subscribe("chrome-mirror-clipboard", (payload) => {
        const text = parseMirrorClipboard(payload, paneId);
        if (text !== null) void writeRef.current(text).catch(() => {});
      }),
    ];
    return () => {
      if (reopen !== null) clearTimeout(reopen);
      stops.forEach((stop) => stop());
    };
  }, [paneId, subscribe, apply]);

  // Asked while shown; closed once hidden or unmounted.
  useEffect(() => {
    const area = areaRef.current;
    if (!area || !visible) return;
    let cancelled = false;
    let started = false;
    let wanted: { width: number; height: number } | null = null;
    let resizeTimer: ReturnType<typeof setTimeout> | null = null;
    let opening: Promise<void> = Promise.resolve();

    const queue = createInputQueue((input) =>
      callRef.current("chrome_mirror_input", { paneId, input }),
    );
    queueRef.current = queue;

    const open = () => {
      if (cancelled || !wanted) return;
      const size = wanted;
      setAsked(size);
      opening = request("chrome_mirror_open", size);
    };
    const begin = async () => {
      await teardowns.get(paneId);
      if (cancelled) return;
      open();
    };
    askNow.current = () => {
      if (started) open();
    };

    // Fires once the area is laid out, then at each change of its size.
    const observer = new ResizeObserver((entries) => {
      const rect = entries[entries.length - 1]?.contentRect;
      if (!rect) return;
      setAreaSize({ width: rect.width, height: rect.height });
      const size = mirrorSize(rect.width, rect.height);
      if (!size) return;
      const changed =
        wanted?.width !== size.width || wanted?.height !== size.height;
      wanted = size;
      if (!started) {
        started = true;
        opening = begin();
      } else if (changed) {
        if (resizeTimer !== null) clearTimeout(resizeTimer);
        resizeTimer = setTimeout(() => {
          resizeTimer = null;
          open();
        }, RESIZE_DELAY_MS);
      }
    });
    observer.observe(area);
    // pc1 stops after 30 s without a request.
    const keepalive = setInterval(() => {
      if (started) open();
    }, KEEPALIVE_MS);

    return () => {
      cancelled = true;
      askNow.current = null;
      observer.disconnect();
      clearInterval(keepalive);
      if (resizeTimer !== null) clearTimeout(resizeTimer);
      queue.clear();
      if (queueRef.current === queue) queueRef.current = null;
      if (!started) return;
      // Closed once the open in flight has answered, before any reopening.
      const done = opening
        .then(() => callRef.current("chrome_mirror_close", { paneId }))
        .then(
          () => {},
          () => {},
        );
      teardowns.set(paneId, done);
      void done.then(() => {
        if (teardowns.get(paneId) === done) teardowns.delete(paneId);
      });
    };
  }, [paneId, visible, request]);

  // The link back: asked at once rather than at the next round.
  useEffect(() => {
    if (connected) askNow.current?.();
  }, [connected]);

  const input = useCallback((event: ChromeMirrorInput) => {
    chain.current = chain.current.then(() => queueRef.current?.push(event));
  }, []);

  const paste = useCallback(() => {
    chain.current = chain.current.then(async () => {
      let text: string;
      try {
        text = pastedText(await clipboardRef.current());
      } catch {
        return;
      }
      for (const part of textInputs(text)) queueRef.current?.push(part);
    });
  }, []);

  const resume = useCallback(() => {
    void request("chrome_mirror_resume", {});
  }, [request]);

  return { areaRef, areaSize, asked, view, connected, input, paste, resume };
}
