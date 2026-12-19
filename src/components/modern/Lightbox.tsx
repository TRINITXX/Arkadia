import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { ChevronLeft, ChevronRight } from "lucide-react";
import { LIGHTBOX_CSS } from "@/components/modern/css";
import type { LightboxContent } from "@/components/modern/ImageThumb";
import type { ImageRef } from "@/lib/imageGallery";
import { fetchImageUrl } from "@/lib/imageUrlCache";
import { isVideoPath } from "@/lib/imagePaths";
import { fetchPeerFile, PEER_VIDEO_MAX, usePaneMedia } from "@/lib/peerMedia";
import type { PathPlatform } from "@/lib/paths";
import { fetchVideoPoster } from "@/lib/videoPoster";
import { mediaUrl } from "@/lib/bridge";
import { IDENTITY_VIEW, zoomAt, type ZoomView } from "@/lib/zoomPan";
import { useOverlay } from "@/lib/overlays";

interface LightboxProps {
  content: LightboxContent;
  /** Every image of the conversation, in reading order, for ←/→ navigation. */
  gallery: ImageRef[];
  onClose: () => void;
}

/** A pointer move past this many pixels is a pan, not a click. */
const DRAG_THRESHOLD = 4;

/**
 * Cursor position relative to the centre of the zoom layer as laid out,
 * before its transform (`offset*` ignore transforms). The caption above the
 * image moves that centre off the stage's.
 */
function fromCentre(
  stage: HTMLElement,
  layer: HTMLElement,
  clientX: number,
  clientY: number,
): [number, number] {
  const r = stage.getBoundingClientRect();
  return [
    clientX - r.left - layer.offsetLeft - layer.offsetWidth / 2,
    clientY - r.top - layer.offsetTop - layer.offsetHeight / 2,
  ];
}

/** Whether a mouse drag just selected text: its closing click is no click. */
function hasSelection(): boolean {
  const sel = window.getSelection();
  return sel !== null && !sel.isCollapsed;
}

/** What the lightbox shows of the gallery: an image, or a video it plays. */
interface Media {
  kind: "image" | "video";
  /** The image's bytes, or where the video streams from. */
  url: string;
  path?: string;
  caption?: string;
  /** A video's still, shown until its first frame is in. */
  poster?: string;
}

/** `remoteId`: the video's file is on the other machine, read once the
 *  lightbox is up (the effect in `Lightbox`): no URL yet. */
function initialMedia(
  content: LightboxContent,
  remoteId: string | null,
): Media | null {
  if (content.kind === "image") {
    return {
      kind: "image",
      url: content.url,
      path: content.path,
      caption: content.caption,
    };
  }
  if (content.kind === "video") {
    return {
      kind: "video",
      url: remoteId ? "" : mediaUrl(content.path),
      path: content.path,
      caption: content.caption,
      poster: content.poster,
    };
  }
  return null;
}

/** Why the other machine's video at `path` does not play: it did not come
 *  (the link cut, no such file), it is past `PEER_VIDEO_MAX`, or it came and
 *  this view cannot decode it. */
interface VideoFailure {
  path: string;
  kind: "unreadable" | "tooBig" | "undecodable";
}

/**
 * The line under a video of the other machine: « Chargement… » while it is
 * read (`waiting`: its path, as long as it has no bytes), or what went wrong
 * with `playing`, the video shown.
 */
function videoNote(
  waiting: string | undefined,
  playing: string | undefined,
  failure: VideoFailure | null,
): string | null {
  const path = waiting ?? playing;
  if (!path) return null;
  if (!failure || failure.path !== path) return waiting ? "Chargement…" : null;
  switch (failure.kind) {
    case "unreadable":
      return "Vidéo illisible depuis l'autre machine.";
    case "tooBig":
      return "Vidéo trop lourde pour passer d'une machine à l'autre (plus de 100 Mo).";
    case "undecodable":
      return "Cette vidéo ne se lit pas ici.";
  }
}

/**
 * The gallery entry `ref` as the lightbox shows it; null when it no longer
 * loads, or is a local video this view can't decode (it opens from its
 * thumbnail). A video of the other machine that does not come (too heavy, the
 * link down) is not null: it comes back without bytes, as when opened from
 * its own link, and the lightbox reads it and says why it does not play.
 */
export async function loadMedia(
  ref: ImageRef,
  platform: PathPlatform,
  remoteId: string | null,
): Promise<Media | null> {
  if (ref.url) return { kind: "image", url: ref.url, path: ref.path };
  if (isVideoPath(ref.path, platform)) {
    if (remoteId) {
      // The other machine's video plays from the bytes read through the
      // link; a long one has no still, it plays all the same.
      const read = await fetchPeerFile(remoteId, ref.path, PEER_VIDEO_MAX);
      if (!read || "tooBig" in read) {
        return { kind: "video", url: "", path: ref.path };
      }
      const still = await fetchVideoPoster(ref.path, remoteId);
      return {
        kind: "video",
        url: read.url,
        path: ref.path,
        poster: still?.url ?? undefined,
      };
    }
    const poster = await fetchVideoPoster(ref.path);
    if (!poster?.url) return null;
    return {
      kind: "video",
      url: mediaUrl(ref.path),
      path: ref.path,
      poster: poster.url,
    };
  }
  const url = await fetchImageUrl(ref.path, ref.mediaType, remoteId);
  return url ? { kind: "image", url, path: ref.path } : null;
}

/**
 * Full-screen zoom overlay for images and mermaid SVGs, and player for
 * videos (no zoom: they play at the size that fits). Follows the app's
 * overlay idiom (fixed inset-0, no portal). Keyboard is captured on `window`
 * while open so Escape (and anything else) never leaks into the focused
 * terminal's PTY.
 *
 * Wheel zooms around the cursor, drag pans once zoomed, double-click toggles
 * a 2.5× zoom. An image or video that belongs to the gallery steps through it
 * with the arrow keys or the side buttons, skipping paths that no longer load
 * (a video of the other machine that cannot be read is stopped on, with its
 * note). Above it sit the prose its message wrote around it and its file name, which
 * expands to the full path on click. Space plays or pauses a video.
 */
export function Lightbox({ content, gallery, onClose }: LightboxProps) {
  // The artifact page steps aside while this layer is open.
  useOverlay();
  const { platform, remoteId } = usePaneMedia();
  // `caption` is the clicked mention's; a step clears it for the gallery's.
  const [image, setImage] = useState<Media | null>(() =>
    initialMedia(content, remoteId),
  );
  // Why the other machine's video at `path` does not play.
  const [failure, setFailure] = useState<VideoFailure | null>(null);
  // Image URLs already read again once (see `reloadImage`).
  const reloaded = useRef(new Set<string>());
  const videoRef = useRef<HTMLVideoElement>(null);
  const isVideo = image?.kind === "video";
  const [view, setView] = useState<ZoomView>(IDENTITY_VIEW);
  const [dragging, setDragging] = useState(false);
  const [pathExpanded, setPathExpanded] = useState(false);
  const stageRef = useRef<HTMLDivElement>(null);
  const zoomRef = useRef<HTMLDivElement>(null);
  const captionRef = useRef<HTMLDivElement>(null);
  const drag = useRef<{
    id: number;
    startX: number;
    startY: number;
    origin: ZoomView;
    moved: boolean;
  } | null>(null);
  // Set by a pan so the click that ends it neither closes nor zooms.
  const suppressClick = useRef(false);
  // Only the latest navigation may land (a slow fetch must not win late).
  const navToken = useRef(0);

  // Looked up each render: a live conversation keeps appending to the gallery.
  const index = image?.path
    ? gallery.findIndex(
        (g) => g.path.toLowerCase() === image.path!.toLowerCase(),
      )
    : -1;
  const hasPrev = index > 0;
  const hasNext = index >= 0 && index < gallery.length - 1;
  const entry = index >= 0 ? gallery[index] : undefined;
  const caption = image?.caption ?? entry?.caption;
  /** In place of the file name: an image without a file says its place (`ImageRef.label`). */
  const label = entry?.label;
  const captionShown =
    Boolean(image?.path) && (label === undefined || Boolean(label || caption));

  const step = useCallback(
    (dir: 1 | -1) => {
      if (index < 0) return;
      const token = ++navToken.current;
      const tryAt = (i: number) => {
        if (i < 0 || i >= gallery.length) return;
        void loadMedia(gallery[i], platform, remoteId).then((media) => {
          if (token !== navToken.current) return;
          if (!media) {
            tryAt(i + dir);
            return;
          }
          setImage(media);
          // A failure seen earlier on this item (link down) is no longer true.
          setFailure(null);
          setView(IDENTITY_VIEW);
          setPathExpanded(false);
        });
      };
      tryAt(index + dir);
    },
    [gallery, index, platform, remoteId],
  );

  // A video of the other machine opens without its bytes: read here, then
  // played from memory. A lightbox closed meanwhile takes nothing.
  const waitingPath =
    remoteId && image?.kind === "video" && !image.url ? image.path : undefined;
  useEffect(() => {
    if (!remoteId || !waitingPath) return;
    let mounted = true;
    void fetchPeerFile(remoteId, waitingPath, PEER_VIDEO_MAX).then((read) => {
      if (!mounted) return;
      if (!read || "tooBig" in read) {
        setFailure({
          path: waitingPath,
          kind: read ? "tooBig" : "unreadable",
        });
        return;
      }
      const { url } = read;
      setImage((cur) =>
        cur?.kind === "video" && cur.path === waitingPath
          ? { ...cur, url }
          : cur,
      );
    });
    return () => {
      mounted = false;
    };
  }, [remoteId, waitingPath]);

  // An image of the other machine whose URL the cache revoked meanwhile (past
  // its caps, a few big videos later) draws nothing: read it again, once.
  const reloadImage = (shown: Media) => {
    const { path, url } = shown;
    if (!remoteId || !path || reloaded.current.has(url)) return;
    reloaded.current.add(url);
    void fetchImageUrl(path, undefined, remoteId).then((fresh) => {
      if (!fresh || fresh === url) return;
      setImage((cur) =>
        cur?.kind === "image" && cur.url === url ? { ...cur, url: fresh } : cur,
      );
    });
  };

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      e.stopPropagation();
      // Nor does its action reach what holds the focus under the layer (the
      // input a click in a visual gives back the keyboard to): a key typed
      // would write in the draft, Enter or Space click a button. Shortcuts
      // (copying the caption) keep theirs.
      if (!e.ctrlKey && !e.metaKey && !e.altKey) e.preventDefault();
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      } else if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
        e.preventDefault();
        step(e.key === "ArrowLeft" ? -1 : 1);
      } else if (e.key === " " && videoRef.current) {
        // The player's own keys never see this event: it is stopped above.
        e.preventDefault();
        const video = videoRef.current;
        if (video.paused) void video.play().catch(() => {});
        else video.pause();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [onClose, step]);

  // The image gives up the caption's height so both fit on screen. Written
  // straight to the stage: the observer fires before paint, a re-render would
  // show one frame of overlap.
  useLayoutEffect(() => {
    const stage = stageRef.current;
    const cap = captionRef.current;
    if (!stage || !cap) return;
    const ro = new ResizeObserver(() =>
      stage.style.setProperty("--lb-cap", `${cap.offsetHeight}px`),
    );
    ro.observe(cap);
    return () => {
      ro.disconnect();
      stage.style.removeProperty("--lb-cap");
    };
  }, [captionShown]);

  // Native listener: React's onWheel is passive, and the wheel must not scroll
  // anything behind the overlay. A video plays at the size that fits.
  useEffect(() => {
    const el = stageRef.current;
    const layer = zoomRef.current;
    if (!el || !layer) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      if (isVideo) return;
      const [px, py] = fromCentre(el, layer, e.clientX, e.clientY);
      const factor = Math.exp(-e.deltaY * 0.0015);
      setView((v) => zoomAt(v, factor, px, py));
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [isVideo]);

  const onPointerDown = (e: React.PointerEvent) => {
    if (e.button !== 0) return;
    // A pan whose closing click never came must not eat this new click.
    suppressClick.current = false;
    drag.current = {
      id: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      origin: view,
      moved: false,
    };
  };

  const onPointerMove = (e: React.PointerEvent) => {
    const d = drag.current;
    if (!d || d.id !== e.pointerId || view.scale <= 1) return;
    const dx = e.clientX - d.startX;
    const dy = e.clientY - d.startY;
    if (!d.moved) {
      if (Math.hypot(dx, dy) < DRAG_THRESHOLD) return;
      d.moved = true;
      setDragging(true);
      stageRef.current?.setPointerCapture(e.pointerId);
    }
    setView({ ...d.origin, x: d.origin.x + dx, y: d.origin.y + dy });
  };

  const onPointerUp = (e: React.PointerEvent) => {
    const d = drag.current;
    if (!d || d.id !== e.pointerId) return;
    if (d.moved) suppressClick.current = true;
    drag.current = null;
    setDragging(false);
  };

  const onStageClick = (e: React.MouseEvent) => {
    if (suppressClick.current) {
      suppressClick.current = false;
      return;
    }
    // Only the backdrop closes; a click on the content itself does nothing,
    // nor does the one that ends a caption selection out on the backdrop.
    if (e.target === e.currentTarget && !hasSelection()) onClose();
  };

  const onDoubleClick = (e: React.MouseEvent) => {
    e.stopPropagation();
    const stage = stageRef.current;
    const layer = zoomRef.current;
    if (!stage || !layer) return;
    const [px, py] = fromCentre(stage, layer, e.clientX, e.clientY);
    setView((v) => (v.scale > 1 ? IDENTITY_VIEW : zoomAt(v, 2.5, px, py)));
  };

  const note = videoNote(
    waitingPath,
    image?.kind === "video" ? image.path : undefined,
    failure,
  );
  const zoomed = view.scale > 1;
  const contentCursor = dragging ? "grabbing" : zoomed ? "grab" : "zoom-in";

  return (
    <div
      ref={stageRef}
      className="modern-lightbox"
      style={dragging ? { cursor: "grabbing" } : undefined}
      onClick={onStageClick}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerCancel={onPointerUp}
    >
      <style>{LIGHTBOX_CSS}</style>
      {image?.path && captionShown && (
        <div
          ref={captionRef}
          className="lb-cap"
          onPointerDown={(e) => e.stopPropagation()}
          onClick={(e) => e.stopPropagation()}
        >
          {caption && (
            <div className="txt" title={caption}>
              {caption}
            </div>
          )}
          {label !== undefined ? (
            label ? (
              <div className="count">{label}</div>
            ) : null
          ) : (
            <div
              className={`path${pathExpanded ? " open" : ""}`}
              title={pathExpanded ? "Réduire le chemin" : image.path}
              onClick={() => {
                // Selecting the path to copy it must not fold it back.
                if (!hasSelection()) setPathExpanded((v) => !v);
              }}
            >
              {pathExpanded
                ? image.path
                : (image.path.split(/[\\/]/).pop() ?? image.path)}
            </div>
          )}
        </div>
      )}
      {/* The transform lives on a wrapper: the pop animation on the content
          animates `transform` too, and a CSS animation beats inline styles. */}
      <div
        ref={zoomRef}
        className="lb-zoom"
        style={{
          transform: `translate(${view.x}px, ${view.y}px) scale(${view.scale})`,
          // Follow the wheel instantly; ease only the double-click jumps.
          transition: dragging ? "none" : "transform .08s ease-out",
        }}
      >
        {image?.kind === "video" ? (
          <video
            key={image.url}
            ref={videoRef}
            src={image.url || undefined}
            poster={image.poster}
            controls
            autoPlay
            playsInline
            onClick={(e) => e.stopPropagation()}
            onError={() => {
              // Read through the link, but a codec this view lacks (HEVC).
              if (remoteId && image.url && image.path)
                setFailure({ path: image.path, kind: "undecodable" });
            }}
          />
        ) : image ? (
          <img
            key={image.url}
            src={image.url}
            alt=""
            draggable={false}
            onClick={(e) => {
              if (!suppressClick.current) e.stopPropagation();
            }}
            onDoubleClick={onDoubleClick}
            onError={() => reloadImage(image)}
            style={{ cursor: contentCursor }}
          />
        ) : content.kind === "svg" ? (
          <div
            className="svgbox"
            onClick={(e) => {
              if (!suppressClick.current) e.stopPropagation();
            }}
            onDoubleClick={onDoubleClick}
            style={{ cursor: contentCursor }}
            dangerouslySetInnerHTML={{ __html: content.html }}
          />
        ) : null}
      </div>
      {note && (
        <div className="lb-note" onClick={(e) => e.stopPropagation()}>
          {note}
        </div>
      )}
      {hasPrev && (
        <button
          type="button"
          className="lb-nav prev"
          title="Précédente (←)"
          aria-label="Précédente"
          onPointerDown={(e) => e.stopPropagation()}
          onClick={(e) => {
            e.stopPropagation();
            step(-1);
          }}
        >
          <ChevronLeft size={22} />
        </button>
      )}
      {hasNext && (
        <button
          type="button"
          className="lb-nav next"
          title="Suivante (→)"
          aria-label="Suivante"
          onPointerDown={(e) => e.stopPropagation()}
          onClick={(e) => {
            e.stopPropagation();
            step(1);
          }}
        >
          <ChevronRight size={22} />
        </button>
      )}
    </div>
  );
}
