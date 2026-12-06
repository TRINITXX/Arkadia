import { useCallback, useEffect, useRef, useState } from "react";
import type { CSSProperties } from "react";
import { SessionMarked } from "@/components/sessions/session-marked";
import type { PassageLookup } from "@/lib/sessions/useSessionPassage";
import type { ListedSession, SessionPassage } from "@/lib/sessionsIndex";

/** Hover time on a dot before its message is asked for and shown. */
const HOVER_DELAY_MS = 120;
const TIP_WIDTH = 320;
/** Space kept between the bubble and the dot, and between it and the layer's edge. */
const TIP_GAP = 10;
const TIP_EDGE = 8;

interface Tip {
  passage: SessionPassage;
  left: number;
  width: number;
  bottom: number;
  maxHeight: number;
  /** Where the bubble's tail points, from its left edge. */
  arrow: number;
}

/**
 * A card's ruler: one dot per message found, at its place in the conversation.
 * Hovering a dot shows that message in a chat-like bubble above it; a click
 * opens the conversation on it.
 *
 * The bubble is `position: fixed`, so the list's scrolling never clips it: no
 * ancestor of it may carry a `transform` (that would make it the containing
 * block). It is kept inside the layer, whatever the card's place in the list.
 */
export function SessionSpark({
  session,
  terms,
  query,
  lookup,
  onPick,
}: {
  session: ListedSession;
  terms: string[];
  /** What the backend was asked (trimmed), for `session_passage`. */
  query: string;
  lookup: PassageLookup;
  onPick: (at: number) => void;
}) {
  const [tip, setTip] = useState<Tip | null>(null);
  const timer = useRef(0);
  // A late answer for a dot the pointer has left (or another) must not show.
  const token = useRef(0);
  const positions = session.hit?.at ?? [];
  const prose = Math.max(session.hit?.prose ?? 0, 1);

  const leave = useCallback(() => {
    window.clearTimeout(timer.current);
    token.current += 1;
    setTip(null);
  }, []);
  useEffect(() => leave, [leave]);

  const enter = (dot: HTMLElement, at: number) => {
    leave();
    const mine = token.current;
    timer.current = window.setTimeout(() => {
      void lookup(session, at, query).then((passage) => {
        if (!passage || mine !== token.current) return;
        const d = dot.getBoundingClientRect();
        const layer = (
          dot.closest(".sessions-root") ?? document.body
        ).getBoundingClientRect();
        const width = Math.min(TIP_WIDTH, layer.width - 2 * TIP_EDGE);
        const centre = d.left + d.width / 2;
        const left = Math.min(
          Math.max(centre - width / 2, layer.left + TIP_EDGE),
          layer.right - width - TIP_EDGE,
        );
        setTip({
          passage,
          left,
          width,
          bottom: window.innerHeight - d.top + TIP_GAP,
          maxHeight: Math.max(60, d.top - layer.top - TIP_GAP - TIP_EDGE),
          arrow: centre - left,
        });
      });
    }, HOVER_DELAY_MS);
  };

  return (
    <span className="spark">
      {positions.map((at, i) => (
        <button
          key={`${at}:${i}`}
          type="button"
          className="dot"
          style={{ left: `${(at / prose) * 100}%` }}
          aria-label={`Passage ${i + 1}`}
          onMouseEnter={(e) => enter(e.currentTarget, at)}
          onMouseLeave={leave}
          onFocus={(e) => enter(e.currentTarget, at)}
          onBlur={leave}
          onClick={(e) => {
            e.stopPropagation();
            onPick(at);
          }}
        />
      ))}
      {tip && (
        <span
          className="sx-tip"
          style={
            {
              left: tip.left,
              bottom: tip.bottom,
              maxHeight: tip.maxHeight,
              width: tip.width,
              "--arrow": `${tip.arrow}px`,
            } as CSSProperties
          }
        >
          <span
            className={`who${tip.passage.role === "assistant" ? " claude" : ""}`}
          >
            {tip.passage.role === "user" ? "Toi" : "✳ Claude"}
          </span>
          <span className="tx">
            <SessionMarked text={tip.passage.text} terms={terms} />
          </span>
        </span>
      )}
    </span>
  );
}
