import { useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { charIndex } from "@/client/clientFiles";
import type { LightboxContent } from "@/components/modern/ImageThumb";
import { isImagePath, isVideoPath } from "@/lib/imagePaths";
import { fetchImageUrl } from "@/lib/imageUrlCache";
import { fetchVideoPoster } from "@/lib/videoPoster";

/** What `resolve_path_in_pane` answers (`ResolvedPath`, `lib.rs`). */
interface ResolvedPath {
  abs_path: string;
}

/** The row of the terminal under a point, and the char index clicked in it. */
interface RowHit {
  line: string;
  click: number;
}

/**
 * The row (`TerminalRow`'s `div`, a child of the rows' box) and the char of
 * it under (`x`, `y`). WebKit and Chromium have `caretRangeFromPoint`,
 * Firefox `caretPositionFromPoint`.
 */
function rowHitAt(host: HTMLElement, x: number, y: number): RowHit | null {
  const doc = host.ownerDocument;
  let node: Node | null = null;
  let offset = 0;
  if (doc.caretPositionFromPoint) {
    const pos = doc.caretPositionFromPoint(x, y);
    node = pos?.offsetNode ?? null;
    offset = pos?.offset ?? 0;
  } else if (doc.caretRangeFromPoint) {
    const range = doc.caretRangeFromPoint(x, y);
    node = range?.startContainer ?? null;
    offset = range?.startOffset ?? 0;
  }
  if (!node || !host.contains(node)) return null;
  const start = node instanceof Element ? node : node.parentElement;
  const row = start?.closest<HTMLElement>(".whitespace-pre > div");
  if (!row || !host.contains(row)) return null;
  const before = doc.createRange();
  before.setStart(row, 0);
  before.setEnd(node, offset);
  const line = row.textContent ?? "";
  return { line, click: charIndex(line, before.toString().length) };
}

/**
 * The desktop terminal's image and video paths on the Mac's: a click on one
 * opens it in the lightbox, read from pc1 (`read_image_bytes`, the `/video`
 * route). The path is found as the desktop finds it (`resolve_path_in_pane`);
 * any other file stays on pc1 (`open_path` is the desktop's).
 */
export function useClientTerminalMedia(paneId: string, cwd: string | null) {
  const [lightbox, setLightbox] = useState<LightboxContent | null>(null);
  // Bumped by each click: a slow answer for an older one opens nothing.
  const tokenRef = useRef(0);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const open = async (path: string, token: number) => {
    if (isVideoPath(path)) {
      const poster = await fetchVideoPoster(path);
      if (!mounted.current || token !== tokenRef.current || !poster?.url)
        return;
      setLightbox({ kind: "video", path, poster: poster.url });
      return;
    }
    const url = await fetchImageUrl(path);
    if (!mounted.current || token !== tokenRef.current || !url) return;
    setLightbox({ kind: "image", url, path });
  };

  const onClick = (e: React.MouseEvent<HTMLElement>) => {
    const token = ++tokenRef.current;
    // A drag that selected text ends with a click too.
    if (!window.getSelection()?.isCollapsed) return;
    const hit = rowHitAt(e.currentTarget, e.clientX, e.clientY);
    if (!hit || !hit.line.trim()) return;
    void invoke<ResolvedPath | null>("resolve_path_in_pane", {
      line: hit.line,
      cwd,
      click: hit.click,
      paneId,
    })
      .then((found) => {
        const path = found?.abs_path;
        if (!path || !(isImagePath(path) || isVideoPath(path))) return;
        return open(path, token);
      })
      .catch((err: unknown) => console.warn("[arkadia] terminal path", err));
  };

  return { onClick, lightbox, close: () => setLightbox(null) };
}
