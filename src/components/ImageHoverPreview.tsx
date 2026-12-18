import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Play } from "lucide-react";
import { fetchImageUrl } from "@/lib/imageUrlCache";
import { isVideoPath } from "@/lib/imagePaths";
import { usePaneMedia, type PaneMedia } from "@/lib/peerMedia";
import { fetchVideoPoster, formatDuration } from "@/lib/videoPoster";

/** Viewport box (CSS px) of the hovered path the preview hangs from. */
export interface PreviewAnchor {
  left: number;
  top: number;
  bottom: number;
  /**
   * Set, the card goes beside the box (left of it, or right when there is more
   * room there) instead of under or over it: for a box in a panel the card
   * must not cover, `left`/`right` being the panel's and `top` the item's.
   */
  right?: number;
}

interface PreviewState {
  path: string;
  /** The image, or a still of the video. */
  url: string;
  anchor: PreviewAnchor;
  video?: boolean;
  /** A video's length in seconds, when known. */
  duration?: number;
}

/** What hovering `path` shows; null when it doesn't load (or won't play).
 *  `media`: where the chat names it, here or on the other machine. */
async function loadPreview(
  path: string,
  { platform, remoteId }: PaneMedia,
): Promise<Pick<PreviewState, "url" | "video" | "duration"> | null> {
  if (!isVideoPath(path, platform)) {
    const url = await fetchImageUrl(path, undefined, remoteId);
    return url ? { url } : null;
  }
  const poster = await fetchVideoPoster(path, remoteId);
  if (!poster?.url) return null;
  return { url: poster.url, video: true, duration: poster.duration };
}

/** Hover this long before the preview shows: sweeping the mouse must not flash images. */
const SHOW_DELAY_MS = 250;
/** Grace to travel from the path onto the preview without it vanishing. */
const HIDE_DELAY_MS = 200;
/** Medium size: big enough to read small UI text, never the whole window. */
const MAX_WIDTH_PX = 860;
const MAX_HEIGHT_PX = 720;
const GAP_PX = 6;
const MARGIN_PX = 12;
/** Narrowest card worth putting beside an anchor; less, it goes under or over. */
const MIN_SIDE_PX = 160;
/** The card's padding and border, around the image's own max width. */
const CARD_CHROME_PX = 10;

/**
 * Hover preview of an image path, driven imperatively — by the terminal's
 * window-level hover loop, or by the file picker's thumbnails: `hover` is fed
 * the hovered image path (or null) on every evaluation, `keep` holds the
 * preview while the pointer sits on it. The returned `api` is stable, so
 * long-lived listener closures can hold it.
 */
export function useImageHoverPreview() {
  const [preview, setPreview] = useState<PreviewState | null>(null);
  const elRef = useRef<HTMLDivElement>(null);
  // The chat's pane the paths belong to (this machine's, off a chat): the
  // api below is stable, it reads the latest.
  const media = usePaneMedia();
  const mediaRef = useRef(media);
  useEffect(() => {
    mediaRef.current = media;
  }, [media]);

  // Timers, the path the pointer currently asks for (null = none) and the one
  // shown. Mutable, read only from the api's callbacks.
  const st = useRef<{
    showTimer: number | null;
    hideTimer: number | null;
    wanted: string | null;
    shown: string | null;
  }>({ showTimer: null, hideTimer: null, wanted: null, shown: null });

  const api = useMemo(() => {
    const clearShow = () => {
      if (st.current.showTimer !== null)
        window.clearTimeout(st.current.showTimer);
      st.current.showTimer = null;
    };
    const clearHide = () => {
      if (st.current.hideTimer !== null)
        window.clearTimeout(st.current.hideTimer);
      st.current.hideTimer = null;
    };
    const hide = () => {
      clearShow();
      clearHide();
      st.current.wanted = null;
      st.current.shown = null;
      setPreview(null);
    };

    return {
      hover(path: string | null, anchor?: PreviewAnchor) {
        const cur = st.current;
        if (path !== null && path === cur.wanted) {
          clearHide();
          return;
        }
        if (path === null || !anchor) {
          clearShow();
          cur.wanted = null;
          if (cur.shown !== null && cur.hideTimer === null) {
            cur.hideTimer = window.setTimeout(hide, HIDE_DELAY_MS);
          }
          return;
        }
        clearShow();
        clearHide();
        cur.wanted = path;
        cur.shown = null;
        setPreview(null);
        cur.showTimer = window.setTimeout(() => {
          cur.showTimer = null;
          void loadPreview(path, mediaRef.current).then((got) => {
            if (cur.wanted !== path || !got) return;
            cur.shown = path;
            setPreview({ path, anchor, ...got });
          });
        }, SHOW_DELAY_MS);
      },
      /** Pointer entered the preview: cancel the pending hide. */
      keep() {
        clearHide();
        st.current.wanted = st.current.shown;
      },
      hide,
    };
  }, []);

  useEffect(() => api.hide, [api]);

  return { preview, api, elRef };
}

interface ImageHoverPreviewProps {
  preview: PreviewState;
  elRef: React.RefObject<HTMLDivElement>;
  /** Pointer entered the card; only reachable when the card has `onOpen`. */
  onEnter?: () => void;
  /**
   * Left out, the card is look-only: the pointer passes through it to
   * whatever lies beneath, and nothing has to hide it on leaving.
   */
  onOpen?: (path: string) => void;
}

/**
 * The floating preview card, under the path (or above it when there is more
 * room there), or beside an anchor that sets `right`. Portaled to `body` so no
 * pane ancestor clips or offsets it.
 */
export function ImageHoverPreview({
  preview,
  elRef,
  onEnter,
  onOpen,
}: ImageHoverPreviewProps) {
  const { anchor } = preview;
  const roomBelow = window.innerHeight - anchor.bottom - GAP_PX - MARGIN_PX;
  const roomAbove = anchor.top - GAP_PX - MARGIN_PX;
  const below = roomBelow >= roomAbove;
  const roomLeft = anchor.left - GAP_PX - MARGIN_PX - CARD_CHROME_PX;
  const roomRight =
    window.innerWidth -
    (anchor.right ?? 0) -
    GAP_PX -
    MARGIN_PX -
    CARD_CHROME_PX;
  const onLeft = roomLeft >= roomRight;
  // A window too narrow on both sides falls back to under or over the box:
  // covering part of it beats a card hanging off the screen.
  const beside =
    anchor.right !== undefined && Math.max(roomLeft, roomRight) >= MIN_SIDE_PX;
  const maxHeight = beside
    ? Math.min(MAX_HEIGHT_PX, window.innerHeight - 2 * MARGIN_PX)
    : Math.min(MAX_HEIGHT_PX, below ? roomBelow : roomAbove);
  const maxWidth = beside
    ? Math.min(MAX_WIDTH_PX, onLeft ? roomLeft : roomRight)
    : Math.min(
        MAX_WIDTH_PX,
        window.innerWidth * 0.6,
        window.innerWidth - 2 * MARGIN_PX,
      );

  // The size is only known once the image is decoded: on every size change,
  // slide the card along the anchor just enough to stay in the window — left
  // from the path, or up from the item it sits beside.
  useLayoutEffect(() => {
    const el = elRef.current;
    if (!el) return;
    const fit = () => {
      if (beside) {
        const maxTop = window.innerHeight - MARGIN_PX - el.offsetHeight;
        el.style.top = `${Math.max(MARGIN_PX, Math.min(anchor.top, maxTop))}px`;
      } else {
        const maxLeft = window.innerWidth - MARGIN_PX - el.offsetWidth;
        el.style.left = `${Math.max(MARGIN_PX, Math.min(anchor.left, maxLeft))}px`;
      }
    };
    fit();
    const ro = new ResizeObserver(fit);
    ro.observe(el);
    return () => ro.disconnect();
  }, [anchor.left, anchor.top, beside, elRef, preview.url]);

  const name = preview.path.split(/[\\/]/).pop() ?? preview.path;
  const position: React.CSSProperties = beside
    ? onLeft
      ? { top: anchor.top, right: window.innerWidth - anchor.left + GAP_PX }
      : { top: anchor.top, left: (anchor.right ?? 0) + GAP_PX }
    : below
      ? { left: anchor.left, top: anchor.bottom + GAP_PX }
      : { left: anchor.left, bottom: window.innerHeight - anchor.top + GAP_PX };

  return createPortal(
    <div
      ref={elRef}
      onMouseEnter={onEnter}
      onClick={onOpen && (() => onOpen(preview.path))}
      title={
        onOpen &&
        (preview.video ? "Cliquer pour lire" : "Cliquer pour agrandir")
      }
      style={{
        position: "fixed",
        ...position,
        // Its own width, not what is left right of `left` (shrink-to-fit
        // would squeeze it against the edge before `fit` can move it).
        width: "max-content",
        zIndex: 40,
        padding: 4,
        background: "rgba(20,20,24,0.96)",
        border: "1px solid rgba(255,255,255,0.14)",
        borderRadius: 8,
        boxShadow: "0 12px 40px rgba(0,0,0,0.55)",
        ...(onOpen
          ? { cursor: preview.video ? "pointer" : "zoom-in" }
          : { pointerEvents: "none" }),
        animation: "img-preview-in .12s ease-out both",
      }}
    >
      <style>
        {
          "@keyframes img-preview-in { from { opacity: 0; } to { opacity: 1; } }"
        }
      </style>
      <div style={{ position: "relative" }}>
        <img
          src={preview.url}
          alt=""
          draggable={false}
          style={{
            display: "block",
            maxWidth,
            maxHeight: Math.max(120, maxHeight - 26),
            borderRadius: 5,
          }}
        />
        {preview.video && (
          <span
            style={{
              position: "absolute",
              inset: 0,
              margin: "auto",
              width: 46,
              height: 46,
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              borderRadius: "50%",
              color: "#fff",
              background: "rgba(10,10,16,0.62)",
              border: "1px solid rgba(255,255,255,0.28)",
            }}
          >
            <Play size={20} fill="currentColor" style={{ marginLeft: 3 }} />
          </span>
        )}
      </div>
      <div
        style={{
          maxWidth,
          padding: "4px 2px 0",
          fontSize: 11,
          color: "#8a9099",
          overflow: "hidden",
          textOverflow: "ellipsis",
          whiteSpace: "nowrap",
        }}
      >
        {name}
        {preview.duration !== undefined &&
          ` · ${formatDuration(preview.duration)}`}
      </div>
    </div>,
    document.body,
  );
}
