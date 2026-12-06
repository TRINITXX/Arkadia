import { memo, useEffect, useRef, useState } from "react";

/** A conversation shorter than this many screens needs no map. */
const MIN_SCREENS = 2;
/** Narrower than this, the map would sit on the column: none. */
const MIN_PANE_PX = 640;
/** The marks are read again at most this often (a reply streams). */
const READ_EVERY_MS = 400;
/** A jump lands, then is checked once the units on the way drew. */
const SETTLE_MS = 450;

/** What a mark stands for, in the map's words. */
const MARK_LABELS: Record<string, string> = {
  user: "Toi",
  claude: "Claude",
  question: "Question",
  visual: "Visuel",
  error: "Erreur",
};

interface Mark {
  kind: string;
  /** Its top, 0..1 of the column. */
  at: number;
  /** Its height, 0..1 of the column: drawn for a visual only. */
  size: number;
  preview: string;
  el: HTMLElement;
}

/** Where an element starts in the scroller's whole content. */
const topIn = (scroller: HTMLElement, el: HTMLElement) =>
  el.getBoundingClientRect().top -
  scroller.getBoundingClientRect().top +
  scroller.scrollTop;

/**
 * A map of the conversation on the column's right edge (the user's pick 12
 * of 01/11/2026): a tick per message, green the user's, violet Claude's
 * answers, orange its questions, red its errors, and each visual an orange
 * frame as tall as its card (the units' `data-mark`). No frame of the part
 * on screen: it read as a second scrollbar (the user's ask of 29/11/2026).
 * Hovered, a tick says what it is; clicked, the column goes there. Only for
 * a conversation of a few screens, in a pane wide enough. Light: the marks
 * are read on a slow clock, never at each scroll.
 */
export const ChatMinimap = memo(function ChatMinimap({
  scrollRef,
  innerRef,
  version,
  onLeave,
}: {
  scrollRef: React.RefObject<HTMLDivElement | null>;
  innerRef: React.RefObject<HTMLDivElement | null>;
  /** Changes when the column gets units (its item count): marks read again. */
  version: number;
  /** The column leaves its end: a jump is never pulled back down. */
  onLeave: () => void;
}) {
  const [marks, setMarks] = useState<Mark[]>([]);
  const [long, setLong] = useState(false);
  const [box, setBox] = useState({ top: 0, height: 0 });
  const [hover, setHover] = useState<Mark | null>(null);
  const timer = useRef<number | undefined>(undefined);
  const settle = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(settle.current), []);

  // After the commit, never in its layout phase: the map comes before the
  // column in the view, whose refs are still empty then. A view mounted on
  // a whole conversation had no map until its next message (StrictMode's
  // second run hid it in dev, 06/12/2026).
  useEffect(() => {
    const scroller = scrollRef.current;
    const inner = innerRef.current;
    if (!scroller || !inner) return;
    const wide = () => scroller.clientWidth >= MIN_PANE_PX;
    // The marks: each one's place in the whole column. Never while the map
    // can't show (narrow pane).
    const readMarks = () => {
      const total = Math.max(1, scroller.scrollHeight);
      setLong(wide() && total >= scroller.clientHeight * MIN_SCREENS);
      if (!wide()) return;
      setBox({ top: scroller.offsetTop, height: scroller.clientHeight });
      setMarks(
        [...inner.querySelectorAll<HTMLElement>("[data-mark]")].map((el) => ({
          kind: el.dataset.mark ?? "claude",
          at: topIn(scroller, el) / total,
          size: el.offsetHeight / total,
          preview: el.dataset.preview ?? "",
          el,
        })),
      );
    };
    const later = () => {
      if (timer.current !== undefined) return;
      timer.current = window.setTimeout(() => {
        timer.current = undefined;
        readMarks();
      }, READ_EVERY_MS);
    };
    readMarks();
    const observer = new ResizeObserver(later);
    observer.observe(scroller);
    // Its border box: the room kept under the column is its padding, trimmed
    // as the column scrolls (`trimFoldRoom`), and the total moves with it.
    observer.observe(inner, { box: "border-box" });
    return () => {
      window.clearTimeout(timer.current);
      timer.current = undefined;
      observer.disconnect();
    };
  }, [scrollRef, innerRef, version]);

  // A tick gone (a rewind) or the map gone (a short chat again): no hover
  // left behind.
  useEffect(() => {
    if (hover && (!hover.el.isConnected || !long)) setHover(null);
  }, [hover, marks, long]);

  if (!long || marks.length === 0) return null;
  // The hover's bubble faces the middle of a visual's frame, a tick itself.
  const anchor = hover
    ? hover.at + (hover.kind === "visual" ? hover.size / 2 : 0)
    : 0;
  const go = (mark: Mark) => {
    const scroller = scrollRef.current;
    if (!scroller) return;
    onLeave();
    const land = (behavior: ScrollBehavior) =>
      scroller.scrollTo({
        top: Math.max(0, topIn(scroller, mark.el) - 60),
        behavior,
      });
    land("smooth");
    // The units crossed drew at their real size on the way: land again.
    window.clearTimeout(settle.current);
    settle.current = window.setTimeout(() => {
      if (mark.el.isConnected) land("auto");
    }, SETTLE_MS);
  };
  return (
    <div
      className="chat-minimap"
      style={{ top: box.top + 12, height: Math.max(0, box.height - 24) }}
      aria-hidden
    >
      {marks.map((mark, i) => (
        <i
          // A new kind at this place (older units loaded above) is a new
          // mark: never a tick stretched into a frame.
          key={`${i}-${mark.kind}`}
          className={mark.kind}
          style={{
            top: `${mark.at * 100}%`,
            // A visual is a frame as tall as the card (the user's ask of
            // 29/11/2026), the other marks ticks.
            height: mark.kind === "visual" ? `${mark.size * 100}%` : undefined,
          }}
          onMouseEnter={() => setHover(mark)}
          onMouseLeave={() => setHover(null)}
          onClick={() => go(mark)}
        />
      ))}
      {hover && (
        <div
          className="peek"
          style={{
            top: `${anchor * 100}%`,
            // Kept inside the map's height at its two ends.
            transform:
              anchor < 0.1
                ? "none"
                : anchor > 0.9
                  ? "translateY(-100%)"
                  : "translateY(-50%)",
          }}
        >
          <b className={hover.kind}>{MARK_LABELS[hover.kind] ?? ""}</b>
          {hover.preview && <span>{hover.preview}</span>}
        </div>
      )}
    </div>
  );
});
