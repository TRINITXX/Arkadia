import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type ComponentRef,
  type KeyboardEvent,
  type MouseEvent as ReactMouseEvent,
} from "react";
import { LoaderCircle, RotateCw } from "lucide-react";
import { MacChromeBar } from "@/components/mac-chrome-bar";
import { MacChromeFind } from "@/components/mac-chrome-find";
import { MacChromeTabs } from "@/components/mac-chrome-tabs";
import {
  classifyKey,
  clickCountOf,
  findInput,
  isFindChord,
  keyInputs,
  MAC_CHROME_VIEW_ATTR,
  modifiersOf,
  mouseButton,
  pagePoint,
  textInputs,
  wheelDeltas,
  type ChromeFrame,
  type KeyLike,
  type ViewSize,
} from "@/lib/macChromeView";
import { useMacChromeView } from "@/lib/useMacChromeView";
import { OPENCLI_WAITING } from "@/lib/artifactTabs";

export const MAC_CHROME_TEXT = "Claude navigue dans le Chrome du Mac.";
/** How soon an « X / Reddit » view that found nothing tries again. */
const OPENCLI_RETRY_MS = 3000;

/** Whether an input event belongs to a composition (IME, dead key). */
function composing(e: Event): boolean {
  return "isComposing" in e && e.isComposing === true;
}

function keyLike(e: KeyboardEvent): KeyLike {
  return {
    key: e.key,
    code: e.code,
    metaKey: e.metaKey,
    ctrlKey: e.ctrlKey,
    altKey: e.altKey,
    shiftKey: e.shiftKey,
    isComposing: e.nativeEvent.isComposing,
    keyCode: e.keyCode,
  };
}

/**
 * The Chrome of Claude on the Mac, live, in the panel's « Chrome » tab: its
 * tabs and address bar drawn like Chrome's, its image below, and what is
 * clicked, scrolled and typed on the image sent back. The view lives while
 * this is mounted. Typing goes through a hidden field that has the focus
 * once the image is clicked: named keys and Cmd+A, C, X, V, Z are sent as
 * keys, all the rest (accents, dead keys, IME, emoji) as text, never both.
 * Cmd+F opens the view's find box, never the chat's search.
 */
export function MacChromeView({
  viewKey,
  deviceId,
  opencli = false,
  canFind = false,
}: {
  /** The panel item's key. */
  viewKey: string;
  /** The Mac's Chrome browser (the panel item's `macDevice`). */
  deviceId: string;
  /** OpenCLI's window, in the « X / Reddit » tab (`deviceId` unused). */
  opencli?: boolean;
  /**
   * Cmd+F opens the view's find box (the unified app's shell takes `find`
   * inputs; the thin client's shell does not, its Cmd+F stays the chat's).
   */
  canFind?: boolean;
}) {
  const view = useMacChromeView({ viewKey, deviceId, opencli });
  const { areaRef, state, input } = view;
  const imgRef = useRef<ComponentRef<"img">>(null);
  const fieldRef = useRef<ComponentRef<"textarea">>(null);
  // The latest image, read by handlers that outlive a render (a drag).
  const frameRef = useRef<ChromeFrame | null>(null);
  const stopDrag = useRef<(() => void) | null>(null);
  const [finding, setFinding] = useState(false);
  // Bumped by each Cmd+F: the open box takes the focus again.
  const [findKey, setFindKey] = useState(0);

  useEffect(() => {
    frameRef.current = state.frame;
  }, [state.frame]);

  // OpenCLI's profile may only be starting (its command just ran), or its
  // worker restart: its view tries again by itself, as pc1's window comes
  // back by itself.
  const { retry } = view;
  useEffect(() => {
    if (!opencli || state.phase !== "gone") return;
    const timer = setTimeout(retry, OPENCLI_RETRY_MS);
    return () => clearTimeout(timer);
  }, [opencli, state.phase, retry]);

  /** The page's size: its image's, else the area's. */
  const pageSize = useCallback((): ViewSize | null => {
    const frame = frameRef.current;
    if (frame && frame.width > 0 && frame.height > 0) return frame;
    const rect = areaRef.current?.getBoundingClientRect();
    return rect ? { width: rect.width, height: rect.height } : null;
  }, [areaRef]);

  /** A pointer's place in the page, null while there is no image. */
  const pagePointOf = useCallback(
    (clientX: number, clientY: number) => {
      const img = imgRef.current;
      const page = pageSize();
      if (!img || !page) return null;
      return pagePoint(clientX, clientY, img.getBoundingClientRect(), page);
    },
    [pageSize],
  );

  // The wheel scrolls the page seen, not this one: not passive, so that it
  // can be stopped.
  useEffect(() => {
    const area = areaRef.current;
    if (!area) return;
    const onWheel = (e: WheelEvent) => {
      const point = pagePointOf(e.clientX, e.clientY);
      const page = pageSize();
      if (!point || !page) return;
      e.preventDefault();
      input({
        kind: "wheel",
        ...point,
        ...wheelDeltas(e, page.height),
        modifiers: modifiersOf(e),
      });
    };
    area.addEventListener("wheel", onWheel, { passive: false });
    return () => area.removeEventListener("wheel", onWheel);
  }, [areaRef, input, pagePointOf, pageSize]);

  useEffect(() => () => stopDrag.current?.(), []);

  function onMouseDown(e: ReactMouseEvent) {
    const button = mouseButton(e.button);
    const point = pagePointOf(e.clientX, e.clientY);
    if (!button || !point) return;
    // A click gives the focus to the typing field, not to the image.
    e.preventDefault();
    fieldRef.current?.focus({ preventScroll: true });
    stopDrag.current?.();
    input({
      kind: "mouse",
      type: "down",
      ...point,
      button,
      clickCount: clickCountOf(e.detail),
      modifiers: modifiersOf(e),
    });
    let last = point;
    const onMove = (ev: MouseEvent) => {
      const at = pagePointOf(ev.clientX, ev.clientY);
      if (!at) return;
      last = at;
      input({
        kind: "mouse",
        type: "move",
        ...at,
        button,
        clickCount: 0,
        modifiers: modifiersOf(ev),
      });
    };
    const onUp = (ev: MouseEvent) => {
      if (ev.button !== e.button) return;
      stop();
      input({
        kind: "mouse",
        type: "up",
        ...(pagePointOf(ev.clientX, ev.clientY) ?? last),
        button,
        clickCount: clickCountOf(ev.detail),
        modifiers: modifiersOf(ev),
      });
    };
    const stop = () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
      stopDrag.current = null;
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
    stopDrag.current = stop;
  }

  function onKey(type: "down" | "up", e: KeyboardEvent) {
    const like = keyLike(e);
    const cls = classifyKey(like);
    if (cls === "ignore") return;
    e.stopPropagation();
    // Text is the field's: no key goes for it.
    if (cls === "text") return;
    e.preventDefault();
    // A command's keyup sends nothing: its down and up left with its keydown.
    for (const event of keyInputs(type, like)) input(event);
  }

  /** What was typed in the field, sent once and emptied. */
  function sendText() {
    const field = fieldRef.current;
    if (!field?.value) return;
    const text = field.value;
    field.value = "";
    for (const part of textInputs(text)) input(part);
  }

  const shown = state.tabs.find((t) => t.tabId === state.shownTabId);

  function find(text: string, backwards: boolean) {
    const event = findInput(text, backwards);
    if (event) input(event);
  }

  function closeFind() {
    setFinding(false);
    fieldRef.current?.focus({ preventScroll: true });
  }

  if (state.phase === "unsupported")
    return (
      <div className="flex h-full items-center justify-center px-6 text-center text-xs text-zinc-500">
        {MAC_CHROME_TEXT}
      </div>
    );

  return (
    <div
      {...(canFind ? { [MAC_CHROME_VIEW_ATTR]: "" } : {})}
      // Wherever the focus is in the view (image, address bar, tabs).
      onKeyDown={(e) => {
        if (!canFind || !isFindChord(keyLike(e))) return;
        e.preventDefault();
        e.stopPropagation();
        setFinding(true);
        setFindKey((k) => k + 1);
      }}
      className="flex h-full min-h-0 flex-col text-left"
    >
      <MacChromeTabs
        tabs={state.tabs}
        shownTabId={state.shownTabId}
        onSelect={view.select}
        onClose={view.closeTab}
      />
      <MacChromeBar
        url={shown?.url ?? ""}
        disabled={state.tabs.length === 0}
        onHistory={view.history}
        onNavigate={view.navigate}
        onShowWindow={view.showWindow}
      />
      <div
        ref={areaRef}
        className="relative min-h-0 flex-1 overflow-hidden bg-zinc-950"
      >
        {state.frame && (
          <>
            {/* Each image replaces the last in place: the one before stays
                until the next is ready. */}
            <img
              ref={imgRef}
              src={state.frame.src}
              alt="Le Chrome du Mac"
              draggable={false}
              onMouseDown={onMouseDown}
              onContextMenu={(e) => e.preventDefault()}
              style={
                state.frame.width > 0 && state.frame.height > 0
                  ? { width: state.frame.width, height: state.frame.height }
                  : { width: "100%", height: "100%" }
              }
              className="absolute left-0 top-0 block max-w-none select-none"
            />
            <textarea
              ref={fieldRef}
              aria-label="Saisie dans le Chrome du Mac"
              autoCapitalize="off"
              autoCorrect="off"
              spellCheck={false}
              tabIndex={-1}
              onKeyDown={(e) => onKey("down", e)}
              onKeyUp={(e) => onKey("up", e)}
              onInput={(e) => {
                if (!composing(e.nativeEvent)) sendText();
              }}
              // Chrome ends a composition with no input after it, Safari
              // with one: whichever comes, the text goes once.
              onCompositionEnd={() => setTimeout(sendText, 0)}
              className="pointer-events-none absolute left-0 top-0 size-px resize-none opacity-0"
            />
          </>
        )}
        {finding && state.frame && (
          <MacChromeFind focusKey={findKey} onFind={find} onClose={closeFind} />
        )}
        {state.phase === "loading" && !state.frame && (
          <div className="absolute inset-0 flex items-center justify-center gap-2 text-xs text-zinc-500">
            {opencli ? (
              OPENCLI_WAITING
            ) : (
              <>
                <LoaderCircle size={14} className="animate-spin" />
                Connexion au Chrome du Mac…
              </>
            )}
          </div>
        )}
        {state.phase === "gone" && (
          <div className="absolute inset-0 flex flex-col items-center justify-center gap-3 px-6 text-center text-xs text-zinc-400">
            <p>{state.reason}</p>
            <button
              type="button"
              onClick={view.retry}
              className="flex items-center gap-1.5 rounded border border-zinc-800 bg-zinc-900 px-3 py-1.5 text-xs text-zinc-200 hover:border-zinc-700 hover:bg-zinc-800"
            >
              <RotateCw size={12} className="shrink-0" />
              Réessayer
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
