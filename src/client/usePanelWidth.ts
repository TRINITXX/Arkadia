import { useCallback, useEffect, useRef, useState } from "react";
import {
  parseSimulatorWidths,
  SIMULATOR_WIDTH_MIN,
  simulatorKind,
  simulatorPanelWidth,
  type SimulatorKind,
} from "@/lib/artifactTabs";

/** The Mac page's own memory: pc1's width (`artifact-panel.json`) is pc1's. */
const STORAGE_KEY = "arkadia-artifact-width";
/** The widths dragged while the simulator shows, one per device kind (JSON). */
const SIMULATOR_STORAGE_KEY = "arkadia-simulator-widths";
const WIDTH_DEFAULT = 560;
const WIDTH_MIN = 360;
/** Share of the window the panel may take, as on the desktop. */
const WIDTH_MAX_SHARE = 0.7;

export function clampPanelWidth(
  w: unknown,
  windowWidth: number,
  min: number = WIDTH_MIN,
): number {
  const max = Math.round(windowWidth * WIDTH_MAX_SHARE);
  const wanted =
    typeof w === "number" && Number.isFinite(w) ? w : WIDTH_DEFAULT;
  return Math.max(min, Math.min(max, Math.round(wanted)));
}

function savedWidth(): unknown {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    return raw === null ? undefined : Number(raw);
  } catch {
    return undefined;
  }
}

function savedSimulatorWidths(): Partial<Record<SimulatorKind, number>> {
  try {
    const raw = window.localStorage.getItem(SIMULATOR_STORAGE_KEY);
    return parseSimulatorWidths(raw === null ? undefined : JSON.parse(raw));
  } catch {
    return {};
  }
}

function save(key: string, value: string): void {
  try {
    window.localStorage.setItem(key, value);
  } catch {
    // Private browsing: the width lasts as long as the page.
  }
}

/**
 * The width of the Mac page's artifact panel, dragged from its left strip as
 * the desktop's (`ArtifactPanel`) and kept in this browser. While the
 * simulator shows (`simulatorTitle`: its device's name, if known), the width
 * is the one dragged for that device kind, else the device's own; the other
 * tabs keep theirs. Pointer capture keeps the drag alive over the iPhone's
 * frame; a lost capture ends it like a release.
 */
export function usePanelWidth(
  showsSimulator: boolean,
  simulatorTitle: string | null,
): {
  width: number;
  onResizeStart: (e: React.PointerEvent<HTMLDivElement>) => void;
} {
  // The settled widths: the other tabs', and the simulator's per device kind.
  const [otherWidth, setOtherWidth] = useState(() =>
    clampPanelWidth(savedWidth(), window.innerWidth),
  );
  const [simulatorWidths, setSimulatorWidths] = useState(savedSimulatorWidths);
  // The width on screen while a drag is going on, else null.
  const [dragWidth, setDragWidth] = useState<number | null>(null);
  // Re-renders the clamp when the window resizes.
  const [windowWidth, setWindowWidth] = useState(window.innerWidth);

  const kind = showsSimulator ? simulatorKind(simulatorTitle) : null;
  const settled =
    kind === null
      ? clampPanelWidth(otherWidth, windowWidth)
      : clampPanelWidth(
          simulatorWidths[kind] ?? simulatorPanelWidth(simulatorTitle),
          windowWidth,
          SIMULATOR_WIDTH_MIN,
        );

  useEffect(() => {
    const onResize = () => {
      setOtherWidth((w) => clampPanelWidth(w, window.innerWidth));
      setWindowWidth(window.innerWidth);
    };
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  // The drag is bound at its start: it keeps the values of that render, and
  // the latest settled widths through the refs.
  const simulatorWidthsRef = useRef(simulatorWidths);
  useEffect(() => {
    simulatorWidthsRef.current = simulatorWidths;
  }, [simulatorWidths]);

  const onResizeStart = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      e.preventDefault();
      const handle = e.currentTarget;
      handle.setPointerCapture(e.pointerId);
      const startX = e.clientX;
      const startWidth = settled;
      const min = kind === null ? WIDTH_MIN : SIMULATOR_WIDTH_MIN;
      const dragged = kind;
      let latest = startWidth;
      const onMove = (ev: PointerEvent) => {
        latest = clampPanelWidth(
          startWidth + (startX - ev.clientX),
          window.innerWidth,
          min,
        );
        setDragWidth(latest);
      };
      // A release also loses the capture: the second call finds nothing to do.
      let done = false;
      const onUp = () => {
        if (done) return;
        done = true;
        handle.removeEventListener("pointermove", onMove);
        handle.removeEventListener("pointerup", onUp);
        handle.removeEventListener("lostpointercapture", onUp);
        setDragWidth(null);
        if (latest === startWidth) return;
        if (dragged === null) {
          setOtherWidth(latest);
          save(STORAGE_KEY, String(latest));
        } else {
          const next = { ...simulatorWidthsRef.current, [dragged]: latest };
          simulatorWidthsRef.current = next;
          setSimulatorWidths(next);
          save(SIMULATOR_STORAGE_KEY, JSON.stringify(next));
        }
      };
      handle.addEventListener("pointermove", onMove);
      handle.addEventListener("pointerup", onUp);
      handle.addEventListener("lostpointercapture", onUp);
    },
    [settled, kind],
  );

  return { width: dragWidth ?? settled, onResizeStart };
}
