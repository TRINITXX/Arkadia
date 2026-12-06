import { useEffect, useRef, useState } from "react";

/** A row hovered this long shows its first prompt: none while the pointer runs down the list. */
const OPEN_MS = 400;
/** The pointer crossing the gap between the row and its bubble keeps it open. */
const LEAVE_GRACE_MS = 150;
/** The bubble's size at most (`.chat-prompt-pop`), kept inside the window. */
const WIDTH_PX = 620;
const HEIGHT_PX = 340;
/** Between the row and its bubble, and the bubble and the window's edge. */
const GAP_PX = 4;
const EDGE_PX = 8;

/**
 * Where the bubble shows for its row, at its title: above it where it fits
 * whole (the rows below stay in reach), else below, else on the roomier
 * side, as tall as the room there.
 */
export function promptPeekPlace(
  row: { left: number; top: number; bottom: number },
  viewport: { width: number; height: number },
): React.CSSProperties {
  const left = Math.max(
    EDGE_PX,
    Math.min(row.left, viewport.width - WIDTH_PX - EDGE_PX),
  );
  const above = row.top - GAP_PX - EDGE_PX;
  const below = viewport.height - row.bottom - GAP_PX - EDGE_PX;
  const up = above >= HEIGHT_PX || (below < HEIGHT_PX && above > below);
  return up
    ? {
        left,
        bottom: viewport.height - row.top + GAP_PX,
        maxHeight: Math.min(HEIGHT_PX, above),
      }
    : {
        left,
        top: row.bottom + GAP_PX,
        maxHeight: Math.min(HEIGHT_PX, below),
      };
}

/**
 * The welcome's rows: one hovered a moment shows the first message the user
 * wrote in its session, whole (the user's ask of 06/12/2026), in the bubble
 * of a pasted text (`ChatPasteChip`). Read once from the server, then kept.
 * From one row to the next, the bubble follows at once. The pointer may move
 * onto it, which scrolls when long; a wheel, a key or a click outside it
 * closes it.
 */
export function usePromptPeek(
  firstPrompt: (sessionId: string) => Promise<string | null>,
) {
  const [peek, setPeek] = useState<{
    id: string;
    text: string;
    at: React.CSSProperties;
  } | null>(null);
  const known = useRef(new Map<string, string | null>());
  const wanted = useRef<string | null>(null);
  const openTimer = useRef<number | undefined>(undefined);
  const leaveTimer = useRef<number | undefined>(undefined);
  const popRef = useRef<HTMLDivElement | null>(null);
  const open = peek !== null;

  useEffect(
    () => () => {
      window.clearTimeout(openTimer.current);
      window.clearTimeout(leaveTimer.current);
    },
    [],
  );
  useEffect(() => {
    if (!open) return;
    const close = (e: Event) => {
      // Its own scrolling, or a grab of its scrollbar: it stays.
      if (e.target instanceof Node && popRef.current?.contains(e.target))
        return;
      wanted.current = null;
      setPeek(null);
    };
    const opts = { capture: true, passive: true } as const;
    window.addEventListener("wheel", close, opts);
    window.addEventListener("keydown", close, opts);
    window.addEventListener("pointerdown", close, opts);
    return () => {
      window.removeEventListener("wheel", close, opts);
      window.removeEventListener("keydown", close, opts);
      window.removeEventListener("pointerdown", close, opts);
    };
  }, [open]);

  const show = (id: string, row: HTMLElement) => {
    if (wanted.current !== id) return;
    const text = known.current.get(id);
    // No prompt in it: no bubble, never the last row's left on it.
    if (!text) return setPeek(null);
    setPeek({
      id,
      text,
      at: promptPeekPlace(row.getBoundingClientRect(), {
        width: window.innerWidth,
        height: window.innerHeight,
      }),
    });
  };

  return {
    peek,
    popRef,
    /** The pointer on a row: its bubble after a moment, at once if one shows. */
    enter: (id: string, row: HTMLElement) => {
      window.clearTimeout(leaveTimer.current);
      window.clearTimeout(openTimer.current);
      wanted.current = id;
      if (peek?.id === id) return;
      openTimer.current = window.setTimeout(
        () => {
          if (known.current.has(id)) return show(id, row);
          firstPrompt(id).then(
            (text) => {
              known.current.set(id, text);
              show(id, row);
            },
            // No answer: no bubble, asked again at the next hover.
            () => {
              if (wanted.current === id) setPeek(null);
            },
          );
        },
        peek ? 0 : OPEN_MS,
      );
    },
    /** The pointer off a row or its bubble: gone, unless it comes back at once. */
    leave: () => {
      window.clearTimeout(openTimer.current);
      window.clearTimeout(leaveTimer.current);
      leaveTimer.current = window.setTimeout(() => {
        wanted.current = null;
        setPeek(null);
      }, LEAVE_GRACE_MS);
    },
    /** The pointer onto the bubble: it stays. */
    stay: () => window.clearTimeout(leaveTimer.current),
  };
}
