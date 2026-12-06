import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import {
  clearOccurrences,
  collectOccurrences,
  paintOccurrences,
  type HighlightNames,
  type Occurrence,
} from "@/lib/domHighlight";
import { foldText } from "@/lib/searchTerms";

/** The overlay's own highlight names: the registry is the page's, and a chat pane
 *  mounting or closing its search clears its names, not these. */
export const SESSIONS_HIGHLIGHT: HighlightNames = {
  all: "sessions-match",
  current: "sessions-match-current",
};

/** What the search walks: the user's and Claude's words (`ChatTimeline` marks them). */
const PROSE_ATTR = "data-chat-prose";
const ID_ATTR = "data-chat-id";
/** What says the reader took the view: the wheel, a touch, a key, a click. */
const TAKEN_BY = ["wheel", "touchstart", "keydown", "pointerdown"] as const;
/** Frames a centring may keep correcting itself while rows settle. */
const MAX_AIM_FRAMES = 30;
/** Quiet time without a change in the column before it counts as drawn. */
const SETTLE_MS = 250;

/** A request to bring one message of the conversation to the middle. */
export interface PreviewJump {
  /** `data-chat-id` of the message (empty: the first match). */
  key: string;
  /** Distinguishes two clicks on the same message. */
  nonce: number;
}

/** Never a registry name in use: `paintOccurrences` wants a name for the current match. */
const UNUSED_NAME = "sessions-match-unused";

/** Where a passage is, to find it again once the column is drawn anew. */
export interface Anchor {
  node: unknown;
  offset: number;
}

/**
 * The scrollTop that puts a box in the middle of its scroller; all positions
 * are viewport ones. Only the scroller moves: `scrollIntoView` would slide
 * every scrollable ancestor too, the whole overlay with them.
 */
export function centeredScrollTop(a: {
  scrollTop: number;
  boxTop: number;
  targetTop: number;
  targetHeight: number;
  clientHeight: number;
}): number {
  const middle = (a.clientHeight - a.targetHeight) / 2;
  return Math.max(0, a.scrollTop + (a.targetTop - a.boxTop) - middle);
}

/** `index` moved by `dir`, looping over `total`. */
export function stepIndex(index: number, dir: 1 | -1, total: number): number {
  return total === 0 ? 0 : (index + dir + total) % total;
}

/**
 * Which match is current after the column was counted again: the one that
 * starts where the current one did (a streamed or late-drawn row shifts every
 * index but not the matches); failing that, the same place in the list.
 */
export function indexAfterRecount(
  anchor: Anchor | null,
  found: Anchor[],
  index: number,
): number {
  if (found.length === 0) return 0;
  if (anchor) {
    const same = found.findIndex(
      (f) => f.node === anchor.node && f.offset === anchor.offset,
    );
    if (same >= 0) return same;
  }
  return Math.min(index, found.length - 1);
}

/** Each match's height as a share of the scrolled content, for the ruler. */
export function rulerPositions(tops: number[], scrollHeight: number): number[] {
  const h = Math.max(scrollHeight, 1);
  return tops.map((t) => Math.min(1, Math.max(0, t / h)));
}

/** True when the (folded) text holds every term: the rule of a passage. */
export function holdsAllTerms(folded: string, terms: string[]): boolean {
  return terms.length > 0 && terms.every((t) => folded.includes(t));
}

/** A run of occurrences `[from, to)` that sit in the same prose element. */
export interface PassageSpan {
  rowIndex: number;
  from: number;
  to: number;
}

/**
 * Gathers the occurrences (in reading order, each tagged with its prose
 * element's index) into one span per element: a passage is a message, not a word.
 */
export function groupPassages(rowIndexes: number[]): PassageSpan[] {
  const spans: PassageSpan[] = [];
  rowIndexes.forEach((rowIndex, i) => {
    const last = spans[spans.length - 1];
    if (last && last.rowIndex === rowIndex) last.to = i + 1;
    else spans.push({ rowIndex, from: i, to: i + 1 });
  });
  return spans;
}

/** One message holding every term, with all the words to paint in it. */
interface Passage {
  el: HTMLElement;
  occurrences: Occurrence[];
}

const anchorOf = (p: Passage): Anchor => ({ node: p.el, offset: 0 });

/** Everything of `passages` in the soft tint, the current one's words in the strong. */
function paintPassages(passages: Passage[], current: Passage | null): void {
  const rest = passages
    .filter((p) => p !== current)
    .flatMap((p) => p.occurrences);
  paintOccurrences(rest, null, { ...SESSIONS_HIGHLIGHT, current: UNUSED_NAME });
  paintOccurrences(current?.occurrences ?? [], null, {
    all: SESSIONS_HIGHLIGHT.current,
    current: UNUSED_NAME,
  });
}

interface Snapshot {
  /** The terms these were counted for (so a stale count is never acted on). */
  termsKey: string;
  passages: Passage[];
  /** Each one's height in the column, 0..1. */
  marks: number[];
}
const NO_SNAPSHOT: Snapshot = { termsKey: "", passages: [], marks: [] };

/**
 * The searched words painted in the previewed conversation, and a cursor over
 * its passages (the header's "3 sur 24", the ruler's ticks). A passage is one
 * message (a prose element) that holds every term; only those are painted, all
 * their words, and the cursor goes from message to message.
 *
 * The column draws in steps (markdown and colouring after the text), so the
 * passages are counted again as it changes, without moving the view. The view
 * moves only for a deliberate step, or once: when the column has been quiet,
 * to the first passage or to the message a click on a card's ruler asked for
 * (`jump`).
 */
export function usePreviewOccurrences(
  scrollRef: React.RefObject<HTMLElement | null>,
  options: {
    terms: string[];
    /** Changes with the session shown: everything starts over. */
    sessionKey: string | null;
    /** The conversation is mounted in the scroller. */
    ready: boolean;
    jump: PreviewJump | null;
  },
) {
  const { terms, sessionKey, ready, jump } = options;
  const termsKey = terms.join(" ");
  const [snap, setSnap] = useState<Snapshot>(NO_SNAPSHOT);
  const [index, setIndex] = useState(0);
  const [settled, setSettled] = useState(false);
  const [reach, setReach] = useState(0);
  const indexRef = useRef(0);
  const anchorRef = useRef<Anchor | null>(null);
  const placedRef = useRef<string | null>(null);
  const reachedRef = useRef(0);

  const recount = useCallback(() => {
    const root = scrollRef.current;
    if (!root || terms.length === 0) {
      setSnap((prev) => (prev.passages.length === 0 ? prev : NO_SNAPSHOT));
      return;
    }
    const prose = [...root.querySelectorAll<HTMLElement>(`[${PROSE_ATTR}]`)];
    const rows = prose
      .map((el, i) => ({ index: i, el }))
      .filter((r) => holdsAllTerms(foldText(r.el.textContent ?? ""), terms));
    const occurrences = collectOccurrences(rows, terms);
    const passages = groupPassages(occurrences.map((o) => o.rowIndex)).map(
      (span): Passage => ({
        el: prose[span.rowIndex],
        occurrences: occurrences.slice(span.from, span.to),
      }),
    );
    const top = root.getBoundingClientRect().top - root.scrollTop;
    const tops = passages.map(
      (p) => p.occurrences[0].range.getBoundingClientRect().top - top,
    );
    setIndex(
      indexAfterRecount(
        anchorRef.current,
        passages.map(anchorOf),
        indexRef.current,
      ),
    );
    setSnap({
      termsKey,
      passages,
      marks: rulerPositions(tops, root.scrollHeight),
    });
  }, [scrollRef, terms, termsKey]);

  // A new session starts over; the old one's matches are not this one's.
  // (A layout effect, ahead of the observer's: its first count must survive.)
  useLayoutEffect(() => {
    setSettled(false);
    setSnap(NO_SNAPSHOT);
    setIndex(0);
    anchorRef.current = null;
    placedRef.current = null;
  }, [sessionKey]);

  // The column is watched while it is mounted: each burst of change is counted
  // once a frame, and the column counts as drawn after a quiet moment.
  useLayoutEffect(() => {
    const root = scrollRef.current;
    if (!root || !ready) return;
    let raf = 0;
    let timer = 0;
    const onChange = () => {
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(recount);
      window.clearTimeout(timer);
      timer = window.setTimeout(() => setSettled(true), SETTLE_MS);
    };
    recount();
    onChange();
    const mutations = new MutationObserver(onChange);
    mutations.observe(root, {
      childList: true,
      subtree: true,
      characterData: true,
    });
    // Images and fonts move the matches without touching the DOM.
    const resizes = new ResizeObserver(onChange);
    if (root.firstElementChild) resizes.observe(root.firstElementChild);
    return () => {
      cancelAnimationFrame(raf);
      window.clearTimeout(timer);
      mutations.disconnect();
      resizes.disconnect();
    };
  }, [scrollRef, ready, recount, sessionKey]);

  useLayoutEffect(() => {
    indexRef.current = index;
    const current = snap.passages[index];
    anchorRef.current = current ? anchorOf(current) : null;
  }, [snap, index]);

  const current = snap.passages[index] ?? null;
  useLayoutEffect(() => {
    paintPassages(snap.passages, current);
  }, [snap, current]);
  useEffect(() => () => clearOccurrences(SESSIONS_HIGHLIGHT), []);

  // Once the column is drawn (and again for each new jump or new words): the
  // first passage, or the message the click asked for.
  useLayoutEffect(() => {
    const root = scrollRef.current;
    if (!root || !settled || terms.length === 0) return;
    if (snap.termsKey !== termsKey) return;
    const placed = `${sessionKey}|${termsKey}|${jump?.nonce ?? 0}`;
    if (placedRef.current === placed) return;
    placedRef.current = placed;
    let at = 0;
    if (jump?.key) {
      const target = [
        ...root.querySelectorAll<HTMLElement>(`[${ID_ATTR}]`),
      ].find((el) => el.getAttribute(ID_ATTR) === jump.key);
      // The element carrying the key is the passage's own, or holds it.
      const within = target
        ? snap.passages.findIndex(
            (p) => target.contains(p.el) || p.el.contains(target),
          )
        : -1;
      if (within >= 0) at = within;
    }
    setIndex(at);
    setReach((r) => r + 1);
  }, [scrollRef, settled, terms.length, termsKey, snap, sessionKey, jump]);

  // The step, the jump or the first placement brings its passage to the middle
  // (its first word); a recount alone never does. Rows off screen are only
  // estimated (`content-visibility`) until they are scrolled near: the first
  // scroll makes them real and moves the target, so the centring is repeated
  // each frame until the position holds, or the reader takes the view.
  const aimRef = useRef<Occurrence | null>(null);
  const stopAimRef = useRef<(() => void) | null>(null);
  useLayoutEffect(() => {
    aimRef.current = snap.passages[index]?.occurrences[0] ?? null;
  }, [snap, index]);
  useLayoutEffect(() => {
    const root = scrollRef.current;
    if (!root || reach === reachedRef.current) return;
    if (!aimRef.current) return;
    reachedRef.current = reach;
    stopAimRef.current?.();
    const centre = () => {
      const target = aimRef.current;
      if (!target) return;
      const rect = target.range.getBoundingClientRect();
      const next = centeredScrollTop({
        scrollTop: root.scrollTop,
        boxTop: root.getBoundingClientRect().top,
        targetTop: rect.top,
        targetHeight: rect.height,
        clientHeight: root.clientHeight,
      });
      if (Math.abs(next - root.scrollTop) >= 1) root.scrollTop = next;
    };
    let raf = 0;
    let frames = 0;
    let still = 0;
    const stop = () => {
      cancelAnimationFrame(raf);
      for (const type of TAKEN_BY) root.removeEventListener(type, stop);
      stopAimRef.current = null;
    };
    const tick = () => {
      const before = root.scrollTop;
      centre();
      still = root.scrollTop === before ? still + 1 : 0;
      frames += 1;
      if (still >= 3 || frames >= MAX_AIM_FRAMES) stop();
      else raf = requestAnimationFrame(tick);
    };
    centre();
    for (const type of TAKEN_BY) {
      root.addEventListener(type, stop, { passive: true });
    }
    stopAimRef.current = stop;
    raf = requestAnimationFrame(tick);
  }, [scrollRef, reach, snap, index]);
  useEffect(() => () => stopAimRef.current?.(), []);

  const total = snap.passages.length;
  const step = useCallback(
    (dir: 1 | -1) => {
      setIndex((i) => stepIndex(i, dir, total));
      setReach((r) => r + 1);
    },
    [total],
  );
  const goTo = useCallback((i: number) => {
    setIndex(i);
    setReach((r) => r + 1);
  }, []);

  return {
    total,
    index: total === 0 ? -1 : index,
    marks: snap.marks,
    settled,
    step,
    goTo,
  };
}
