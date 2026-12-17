import {
  useEffect,
  useRef,
  useState,
  type ComponentRef,
  type KeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type SyntheticEvent,
} from "react";
import { Pc1ChromeOverlay } from "@/components/pc1-chrome-overlay";
import {
  clickCountOf,
  MAC_CHROME_VIEW_ATTR,
  modifiersOf,
  mouseButton,
  textInputs,
  wheelDeltas,
  type KeyLike,
} from "@/lib/macChromeView";
import {
  captionCover,
  containRect,
  imageFraction,
  inCaptionCover,
  mirrorKeyAction,
  mirrorOverlay,
} from "@/lib/pc1ChromeView";
import type { Pc1ChromeViewApi } from "@/lib/usePc1ChromeView";

/** Under the cover when no pixel of the picture could be read. */
const COVER_FALLBACK = "rgb(39 39 42)";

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

/** The colour of the picture just left of its caption buttons, null when
 *  it cannot be read. */
function captionColour(img: HTMLImageElement, dipWidth: number): string | null {
  const cover = captionCover(img.naturalWidth, img.naturalHeight, dipWidth);
  if (!cover) return null;
  try {
    const canvas = document.createElement("canvas");
    canvas.width = 1;
    canvas.height = 1;
    const ctx = canvas.getContext("2d");
    if (!ctx) return null;
    const x = Math.max(0, Math.floor(cover.left) - 3);
    const y = Math.floor(cover.height / 2);
    ctx.drawImage(img, x, y, 1, 1, 0, 0, 1, 1);
    const [r, g, b] = ctx.getImageData(0, 0, 1, 1).data;
    return `rgb(${r} ${g} ${b})`;
  } catch {
    return null;
  }
}

/**
 * pc1's Chrome window filmed in the Mac's panel (lot 10): its latest
 * picture, whole and centred in the area, and what is clicked, scrolled and
 * typed on it sent back as fractions of the picture. The window's caption
 * buttons stay under an opaque cover (pc1 ignores clicks there). Typing goes
 * through a hidden field, as in the Mac's own Chrome view; Cmd+V types the
 * Mac's clipboard. A pause, a lock, a missing window or a silent pc1 lay
 * their word over the last picture. Presentation only: `usePc1ChromeView`
 * feeds it (the preview page feeds it made-up states).
 */
export function Pc1ChromeScreen({
  areaRef,
  areaSize,
  asked,
  view,
  connected,
  input,
  paste,
  resume,
}: Pc1ChromeViewApi) {
  const imgRef = useRef<ComponentRef<"img">>(null);
  const fieldRef = useRef<ComponentRef<"textarea">>(null);
  const stopDrag = useRef<(() => void) | null>(null);
  const [coverColour, setCoverColour] = useState<string | null>(null);

  const frame = view.frame;
  const overlay = mirrorOverlay(view, connected);
  const live = overlay === "none";
  /** The window's size in DIP: the one pc1 was asked for, else the picture's. */
  const dip: { width: number; height: number } | null =
    asked ?? (frame ? { width: frame.width, height: frame.height } : null);
  const shown = frame ? containRect(areaSize, frame.width, frame.height) : null;
  const cover =
    shown && dip ? captionCover(shown.width, shown.height, dip.width) : null;

  // Read by the handlers that outlive a render (a drag, the wheel).
  const latest = useRef({ frame, dip, live, input });
  useEffect(() => {
    latest.current = { frame, dip, live, input };
  });

  /** A pointer's place on the picture, null off it (or held to its edge). */
  function pointOf(clientX: number, clientY: number, hold = false) {
    const img = imgRef.current;
    if (!img) return null;
    return imageFraction(clientX, clientY, img.getBoundingClientRect(), hold);
  }

  // The wheel scrolls pc1's page, not this one: not passive, so that it can
  // be stopped.
  useEffect(() => {
    const area = areaRef.current;
    if (!area) return;
    const onWheel = (e: WheelEvent) => {
      const { frame: f, dip: d, live: on, input: send } = latest.current;
      const img = imgRef.current;
      if (!on || !f || !img) return;
      const point = imageFraction(
        e.clientX,
        e.clientY,
        img.getBoundingClientRect(),
      );
      if (!point) return;
      e.preventDefault();
      send({
        kind: "wheel",
        ...point,
        ...wheelDeltas(e, d?.height ?? f.height),
        modifiers: modifiersOf(e),
      });
    };
    area.addEventListener("wheel", onWheel, { passive: false });
    return () => area.removeEventListener("wheel", onWheel);
  }, [areaRef]);

  useEffect(() => () => stopDrag.current?.(), []);

  function onMouseDown(e: ReactMouseEvent) {
    const button = mouseButton(e.button);
    const point = pointOf(e.clientX, e.clientY);
    if (!live || !button || !point || !dip) return;
    // A click gives the focus to the typing field, not to the image.
    e.preventDefault();
    fieldRef.current?.focus({ preventScroll: true });
    // pc1 ignores the caption buttons: nothing leaves for them.
    if (inCaptionCover(point, dip.width, dip.height)) return;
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
      const at = pointOf(ev.clientX, ev.clientY, true);
      if (!at) return;
      last = at;
      latest.current.input({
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
      latest.current.input({
        kind: "mouse",
        type: "up",
        ...(pointOf(ev.clientX, ev.clientY, true) ?? last),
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

  /** A bare move over the picture: pc1's page shows its hovers. */
  function onMouseMove(e: ReactMouseEvent) {
    if (!live || stopDrag.current) return;
    const point = pointOf(e.clientX, e.clientY);
    if (!point) return;
    input({
      kind: "mouse",
      type: "move",
      ...point,
      button: "none",
      clickCount: 0,
      modifiers: modifiersOf(e),
    });
  }

  function onKey(type: "down" | "up", e: KeyboardEvent) {
    const action = mirrorKeyAction(type, keyLike(e));
    if (action.kind === "ignore") return;
    e.stopPropagation();
    // Text is the field's: no key goes for it.
    if (action.kind === "text") return;
    e.preventDefault();
    if (!live) return;
    if (action.kind === "paste") paste();
    else for (const event of action.inputs) input(event);
  }

  /** What was typed in the field, sent once and emptied. */
  function sendText() {
    const field = fieldRef.current;
    if (!field?.value) return;
    const text = field.value;
    field.value = "";
    if (!live) return;
    for (const part of textInputs(text)) input(part);
  }

  function onImageLoad(e: SyntheticEvent<HTMLImageElement>) {
    if (!dip) return;
    const colour = captionColour(e.currentTarget, dip.width);
    setCoverColour((was) => (was === colour ? was : colour));
  }

  return (
    <div
      ref={areaRef}
      {...{ [MAC_CHROME_VIEW_ATTR]: "" }}
      className="relative h-full w-full overflow-hidden bg-zinc-950 text-left"
    >
      {frame && shown && (
        <>
          {/* Each picture replaces the last in place: the one before stays
              until the next is ready. */}
          <img
            ref={imgRef}
            src={frame.src}
            alt="Le Chrome de pc1"
            draggable={false}
            onMouseDown={onMouseDown}
            onMouseMove={onMouseMove}
            onContextMenu={(e) => e.preventDefault()}
            onLoad={onImageLoad}
            style={{
              left: shown.left,
              top: shown.top,
              width: shown.width,
              height: shown.height,
            }}
            className="absolute block max-w-none select-none"
          />
          {cover && (
            <div
              aria-hidden
              onMouseDown={(e) => {
                e.preventDefault();
                e.stopPropagation();
              }}
              onContextMenu={(e) => e.preventDefault()}
              style={{
                left: shown.left + cover.left,
                top: shown.top + cover.top,
                width: cover.width,
                height: cover.height,
                background: coverColour ?? COVER_FALLBACK,
              }}
              className="absolute"
            />
          )}
          <textarea
            ref={fieldRef}
            aria-label="Saisie dans le Chrome de pc1"
            autoCapitalize="off"
            autoCorrect="off"
            spellCheck={false}
            tabIndex={-1}
            onKeyDown={(e) => onKey("down", e)}
            onKeyUp={(e) => onKey("up", e)}
            onInput={(e) => {
              if (!composing(e.nativeEvent)) sendText();
            }}
            // Chrome ends a composition with no input after it, Safari with
            // one: whichever comes, the text goes once.
            onCompositionEnd={() => setTimeout(sendText, 0)}
            // A paste from the Edit menu: the Mac's clipboard, typed.
            onPaste={(e) => {
              e.preventDefault();
              if (live) paste();
            }}
            className="pointer-events-none absolute left-0 top-0 size-px resize-none opacity-0"
          />
        </>
      )}
      {overlay !== "none" && (
        <Pc1ChromeOverlay overlay={overlay} frame={frame} onResume={resume} />
      )}
    </div>
  );
}
