import { useCallback, useEffect, useRef, useState } from "react";

/** The Mac page's own memory: pc1's width (`artifact-panel.json`) is pc1's. */
const STORAGE_KEY = "arkadia-artifact-width";
const WIDTH_DEFAULT = 560;
const WIDTH_MIN = 360;
/** Share of the window the panel may take, as on the desktop. */
const WIDTH_MAX_SHARE = 0.7;

export function clampPanelWidth(w: unknown, windowWidth: number): number {
  const max = Math.round(windowWidth * WIDTH_MAX_SHARE);
  const wanted =
    typeof w === "number" && Number.isFinite(w) ? w : WIDTH_DEFAULT;
  return Math.max(WIDTH_MIN, Math.min(max, Math.round(wanted)));
}

function savedWidth(): unknown {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    return raw === null ? undefined : Number(raw);
  } catch {
    return undefined;
  }
}

/**
 * The width of the Mac page's artifact panel, dragged from its left strip as
 * the desktop's (`ArtifactPanel`) and kept in this browser. Pointer capture
 * keeps the drag alive over the iPhone's frame; a lost capture ends it like
 * a release.
 */
export function usePanelWidth(): {
  width: number;
  onResizeStart: (e: React.PointerEvent<HTMLDivElement>) => void;
} {
  const [width, setWidth] = useState(() =>
    clampPanelWidth(savedWidth(), window.innerWidth),
  );
  const widthRef = useRef(width);
  useEffect(() => {
    widthRef.current = width;
  }, [width]);

  useEffect(() => {
    const onResize = () =>
      setWidth(clampPanelWidth(widthRef.current, window.innerWidth));
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  const onResizeStart = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    e.preventDefault();
    const handle = e.currentTarget;
    handle.setPointerCapture(e.pointerId);
    const startX = e.clientX;
    const startWidth = widthRef.current;
    const onMove = (ev: PointerEvent) => {
      setWidth(
        clampPanelWidth(startWidth + (startX - ev.clientX), window.innerWidth),
      );
    };
    // A release also loses the capture: the second call finds nothing to do.
    let done = false;
    const onUp = () => {
      if (done) return;
      done = true;
      handle.removeEventListener("pointermove", onMove);
      handle.removeEventListener("pointerup", onUp);
      handle.removeEventListener("lostpointercapture", onUp);
      try {
        window.localStorage.setItem(STORAGE_KEY, String(widthRef.current));
      } catch {
        // Private browsing: the width lasts as long as the page.
      }
    };
    handle.addEventListener("pointermove", onMove);
    handle.addEventListener("pointerup", onUp);
    handle.addEventListener("lostpointercapture", onUp);
  }, []);

  return { width, onResizeStart };
}
