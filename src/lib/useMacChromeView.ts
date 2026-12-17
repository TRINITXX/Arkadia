import { Channel, invoke } from "@tauri-apps/api/core";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type RefObject,
} from "react";
import {
  applyViewEvent,
  chromeViewId,
  createInputQueue,
  fitViewSize,
  INITIAL_VIEW_STATE,
  isMissingCommand,
  parseViewEvent,
  type ChromeInput,
  type MacChromeCall,
  type ChromeViewState,
  type InputQueue,
  type ViewSize,
} from "@/lib/macChromeView";

/** How long the area's size must hold before the shell is told. */
export const RESIZE_DELAY_MS = 150;
export const OPEN_FAILED = "Impossible d'ouvrir le Chrome du Mac.";

/** The part of Tauri's `Channel` read here. */
export interface ChromeChannel {
  onmessage: (message: unknown) => void;
}

const newChannel = (): ChromeChannel => new Channel<unknown>();

/**
 * The end of each view's last run, by id: a view of the same id opens only
 * once the one before it is closed (a late close would end the new view).
 */
const teardowns = new Map<string, Promise<void>>();

const sameSize = (a: ViewSize | null, b: ViewSize | null) =>
  a?.width === b?.width && a?.height === b?.height;

export interface MacChromeViewApi {
  /** The image area, whose size is the page's. */
  areaRef: RefObject<HTMLDivElement>;
  state: ChromeViewState;
  select: (tabId: number) => void;
  closeTab: (tabId: number) => void;
  history: (action: "back" | "forward" | "reload") => void;
  navigate: (text: string) => void;
  showWindow: () => void;
  input: (event: ChromeInput) => void;
  /** Opens the view again after `gone`. */
  retry: () => void;
}

/**
 * The Chrome of Claude on the Mac, live, for the panel's « Chrome » tab
 * (`macChromeView.ts`): the view opens when this mounts, at the image
 * area's size, and closes when it unmounts. Images and tabs come through a
 * channel; the area's size changes are told after `RESIZE_DELAY_MS`. A
 * command that fails changes nothing (Back with no history, a tab already
 * gone). An older shell without the commands makes the phase `unsupported`.
 * With `opencli`, the view shows OpenCLI's window instead (the « X / Reddit »
 * tab, `mac_chrome_view_open_opencli`): no browser to name.
 */
export function useMacChromeView({
  viewKey,
  deviceId,
  opencli = false,
  call = invoke,
  createChannel = newChannel,
}: {
  /** The panel item's key (`chrome:<paneId>`): the view's id comes from it. */
  viewKey: string;
  /** The Mac's Chrome browser (the panel item's `macDevice`). */
  deviceId: string;
  /** OpenCLI's window rather than a Claude profile's (`deviceId` unused). */
  opencli?: boolean;
  call?: MacChromeCall;
  createChannel?: () => ChromeChannel;
}): MacChromeViewApi {
  const viewId = useMemo(() => chromeViewId(viewKey), [viewKey]);
  const areaRef = useRef<HTMLDivElement>(null);
  const [state, setState] = useState(INITIAL_VIEW_STATE);
  const [attempt, setAttempt] = useState(0);
  const callRef = useRef(call);
  const channelRef = useRef(createChannel);
  const inputRef = useRef<InputQueue | null>(null);

  useEffect(() => {
    callRef.current = call;
    channelRef.current = createChannel;
  }, [call, createChannel]);

  useEffect(() => {
    const area = areaRef.current;
    if (!area) return;
    // Each (re)opening starts clean: a view left `gone` hears nothing.
    setState(INITIAL_VIEW_STATE);
    const run = (cmd: string, args: Record<string, unknown>) =>
      callRef.current(cmd, args);
    let cancelled = false;
    let started = false;
    let opened = false;
    let ended = false;
    // The area's latest size, and the one the shell last heard.
    let wanted: ViewSize | null = null;
    let sent: ViewSize | null = null;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let opening: Promise<void> = Promise.resolve();

    const queue = createInputQueue((event) =>
      run("mac_chrome_view_input", { viewId, event }),
    );
    inputRef.current = queue;

    const channel = channelRef.current();
    channel.onmessage = (raw) => {
      if (cancelled) return;
      const event = parseViewEvent(raw);
      if (!event) return;
      if (event.type === "gone") {
        ended = true;
        queue.clear();
        inputRef.current = null;
      }
      setState((s) => applyViewEvent(s, event));
    };

    const sendResize = () => {
      timer = null;
      if (cancelled || ended || !opened || !wanted) return;
      if (sameSize(wanted, sent)) return;
      const size = wanted;
      sent = size;
      run("mac_chrome_view_resize", { viewId, ...size }).catch(() => {
        // A size the shell never heard may be sent again.
        if (sent === size) sent = null;
      });
    };
    const scheduleResize = () => {
      if (timer !== null) clearTimeout(timer);
      timer = setTimeout(sendResize, RESIZE_DELAY_MS);
    };

    const begin = async (size: ViewSize) => {
      sent = size;
      await teardowns.get(viewId);
      if (cancelled) return;
      try {
        const sized = {
          viewId,
          width: size.width,
          height: size.height,
          onEvent: channel,
        };
        await (opencli
          ? run("mac_chrome_view_open_opencli", sized)
          : run("mac_chrome_view_open", { ...sized, deviceId }));
      } catch (e) {
        if (cancelled) return;
        ended = true;
        inputRef.current = null;
        setState((s) =>
          isMissingCommand(e)
            ? { ...s, phase: "unsupported" }
            : applyViewEvent(s, { type: "gone", reason: OPEN_FAILED }),
        );
        return;
      }
      if (cancelled) return;
      opened = true;
      if (!sameSize(wanted, sent)) scheduleResize();
    };

    // Fires once the area is laid out, then at each change of its size.
    const observer = new ResizeObserver((entries) => {
      const rect = entries[entries.length - 1]?.contentRect;
      if (!rect) return;
      const size = fitViewSize(rect.width, rect.height);
      if (!size) return;
      wanted = size;
      if (!started) {
        started = true;
        opening = begin(size);
      } else if (opened) {
        scheduleResize();
      }
    });
    observer.observe(area);

    return () => {
      cancelled = true;
      observer.disconnect();
      if (timer !== null) clearTimeout(timer);
      channel.onmessage = () => {};
      queue.clear();
      inputRef.current = null;
      if (!started) return;
      // Closed once the open in flight has answered, before any reopening.
      const done = opening
        .then(() => run("mac_chrome_view_close", { viewId }))
        .then(
          () => {},
          () => {},
        );
      teardowns.set(viewId, done);
      void done.then(() => {
        if (teardowns.get(viewId) === done) teardowns.delete(viewId);
      });
    };
  }, [viewId, deviceId, opencli, attempt]);

  const command = useCallback(
    (cmd: string, args: Record<string, unknown> = {}) => {
      callRef.current(cmd, { viewId, ...args }).catch((e: unknown) => {
        // Back with no history is no news.
        if (cmd !== "mac_chrome_view_history")
          console.warn("[arkadia]", cmd, e);
      });
    },
    [viewId],
  );

  const select = useCallback(
    (tabId: number) => command("mac_chrome_view_select", { tabId }),
    [command],
  );
  const closeTab = useCallback(
    (tabId: number) => command("mac_chrome_view_close_tab", { tabId }),
    [command],
  );
  const history = useCallback(
    (action: "back" | "forward" | "reload") =>
      command("mac_chrome_view_history", { action }),
    [command],
  );
  const navigate = useCallback(
    (text: string) => {
      if (text.trim()) command("mac_chrome_view_navigate", { url: text });
    },
    [command],
  );
  const showWindow = useCallback(
    () => command("mac_chrome_view_show_window"),
    [command],
  );
  const input = useCallback(
    (event: ChromeInput) => inputRef.current?.push(event),
    [],
  );
  const retry = useCallback(() => {
    setState(INITIAL_VIEW_STATE);
    setAttempt((n) => n + 1);
  }, []);

  return {
    areaRef,
    state,
    select,
    closeTab,
    history,
    navigate,
    showWindow,
    input,
    retry,
  };
}
