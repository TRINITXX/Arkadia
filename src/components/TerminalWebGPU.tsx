import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { invoke } from "@tauri-apps/api/core";
import { openLink } from "@/lib/openLink";
import {
  readText as readClipboard,
  writeText as writeClipboard,
} from "@tauri-apps/plugin-clipboard-manager";
import { Renderer } from "@renderer/terminal_renderer.js";
import { ensureWasmReady, paletteToWasm } from "@/lib/wasmRenderer";
import {
  queueRendererCreate,
  registerPresenter,
  unregisterPresenter,
} from "@/lib/gpuPresenter";
import { measureCellSize } from "@/lib/cellSize";
import { clipboardChord, keyEventToBytes } from "@/lib/keymap";
import { altClick, isMacOS } from "@/lib/platform";
import { railTakesKey } from "@/lib/railEnter";
import { getFrame, rememberDesktopSize, usePaneFrame } from "@/lib/frameStore";
import {
  getPeerState,
  isRemote,
  paneFire,
  paneInvoke,
  quietWhenRemote,
  subscribePeerState,
} from "@/lib/paneTransport";
import { useElementVisible } from "@/lib/useElementVisible";
import { CLAUDE_TINT, hexToRgba, USER_TINT } from "@/lib/messageTint";
import { isChromeRow, isInputRow, isJumpPill } from "@/lib/terminalChrome";
import {
  findClickableAt,
  buildRowMapping,
  colToCharIndex,
  charRangeToCols,
  wrappedRowJoins,
  type ClickableMatch,
  type PathMatch,
} from "@/lib/urlDetect";
import { isVideoPath } from "@/lib/imagePaths";
import {
  elsewhereMessage,
  unreadableMessage,
  usePaneMedia,
} from "@/lib/peerMedia";
import {
  hoverCovers,
  isViewablePath,
  lateProbeShows,
  REMOTE_PROBE_DELAY_MS,
  terminalPathClick,
  type LinkCells,
  type RowSpan,
} from "@/lib/terminalPathClick";
import { fetchVideoPoster } from "@/lib/videoPoster";
import { imageTagAt } from "@/lib/imageTag";
import {
  galleryPathOf,
  loadPaneGallery,
  type ImageRef,
} from "@/lib/imageGallery";
import { fetchImageUrl } from "@/lib/imageUrlCache";
import {
  ImageHoverPreview,
  useImageHoverPreview,
} from "@/components/ImageHoverPreview";
import { Lightbox } from "@/components/modern/Lightbox";
import type { LightboxContent } from "@/components/modern/ImageThumb";
import type {
  CellColor,
  CellRun,
  EditorProtocol,
  PaneState,
  RenderPayload,
  SearchHit,
  TerminalFont,
  TerminalPalette,
} from "@/types";

/** Backend result of the `resolve_path_in_pane` command. */
interface ResolvedPath {
  start: number;
  end: number;
  abs_path: string;
  line: number | null;
  col: number | null;
}

const fontBytesCache = new Map<string, Promise<Uint8Array | null>>();

function loadFontBytes(family: string): Promise<Uint8Array | null> {
  const primary =
    family
      .split(",")[0]
      ?.trim()
      .replace(/^["']|["']$/g, "") ?? "";
  if (!primary) return Promise.resolve(null);
  let promise = fontBytesCache.get(primary);
  if (!promise) {
    promise = invoke<ArrayBuffer>("get_font_data", {
      family: primary,
    })
      .then((raw) => new Uint8Array(raw))
      .catch((e) => {
        console.warn(`[arkadia] '${primary}' not found on system:`, e);
        return null;
      });
    fontBytesCache.set(primary, promise);
  }
  return promise;
}

interface HoverRange extends LinkCells {
  match: ClickableMatch;
}

interface VisibleHit {
  row: number;
  startCol: number;
  endCol: number;
  /** True for the currently-selected hit (orange instead of yellow). */
  current: boolean;
}

/**
 * Project backend hits (`total_row`) onto the visible viewport given the
 * current scroll position. `scroll_max` is the scrollback length, so visible
 * row 0 = `scroll_max - scroll_offset` in total coords.
 */
function visibleHitsForScreen(
  screen: RenderPayload,
  hits: SearchHit[],
  currentIdx: number,
): VisibleHit[] {
  const visibleStart = screen.scroll_max - screen.scroll_offset;
  const out: VisibleHit[] = [];
  for (let i = 0; i < hits.length; i++) {
    const h = hits[i];
    const visRow = h.total_row - visibleStart;
    if (visRow < 0 || visRow >= screen.rows) continue;
    out.push({
      row: visRow,
      startCol: h.start_col,
      endCol: h.end_col,
      current: i === currentIdx,
    });
  }
  return out;
}

/** Adds a yellow background over the cells covered by `hits` (orange for current). Splits affected runs. */
function applySearchHighlight(
  screen: RenderPayload,
  hits: VisibleHit[],
  highlightColor: string,
  currentColor: string,
): RenderPayload {
  if (hits.length === 0) return screen;
  const byRow = new Map<number, VisibleHit[]>();
  for (const hit of hits) {
    const arr = byRow.get(hit.row);
    if (arr) arr.push(hit);
    else byRow.set(hit.row, [hit]);
  }
  const newLines = screen.lines.slice();
  for (const [row, rowHits] of byRow) {
    const original = newLines[row];
    if (!original) continue;
    const newRuns: CellRun[] = [];
    let col = 0; // tracked in cell columns
    for (const run of original) {
      const cellWidth = run.cell_width ?? 1;
      const chars = [...run.text];
      const runEnd = col + chars.length * cellWidth;
      let charCursor = 0;
      while (charCursor < chars.length) {
        const absCol = col + charCursor * cellWidth;
        const inHit = rowHits.find(
          (h) => absCol >= h.startCol && absCol < h.endCol,
        );
        if (inHit) {
          let endChars = charCursor + 1;
          while (
            endChars < chars.length &&
            col + endChars * cellWidth < inHit.endCol
          ) {
            endChars++;
          }
          newRuns.push({
            ...run,
            text: chars.slice(charCursor, endChars).join(""),
            bg: {
              kind: "rgb",
              value: inHit.current ? currentColor : highlightColor,
            },
            fg: { kind: "rgb", value: "#000000" },
          });
          charCursor = endChars;
        } else {
          let endChars = chars.length;
          for (const h of rowHits) {
            if (h.startCol <= absCol) continue;
            const hitStartChar = Math.ceil((h.startCol - col) / cellWidth);
            if (hitStartChar > charCursor && hitStartChar < endChars) {
              endChars = hitStartChar;
            }
          }
          newRuns.push({
            ...run,
            text: chars.slice(charCursor, endChars).join(""),
          });
          charCursor = endChars;
        }
      }
      col = runEnd;
    }
    newLines[row] = newRuns;
  }
  return { ...screen, lines: newLines };
}

/**
 * Returns a shallow-cloned screen with the cells covering `hover` highlighted:
 * a background fill + contrasting foreground + underline. A 1px underline alone
 * is imperceptible over busy TUI output (e.g. Claude Code), so we fill the cell
 * background — the same mechanism the search highlight uses. Splits the affected
 * runs at the link boundaries.
 */
const HOVER_BG = "#2563eb"; // blue-600
const HOVER_FG = "#ffffff";

function applyHoverHighlight(
  screen: RenderPayload,
  hover: HoverRange | null,
): RenderPayload {
  if (!hover) return screen;
  const newLines = screen.lines.slice();
  for (const { row, startCol, endCol } of [hover, ...hover.more]) {
    if (row < 0 || row >= screen.lines.length) continue;
    newLines[row] = highlightRow(newLines[row], startCol, endCol);
  }
  return { ...screen, lines: newLines };
}

function highlightRow(
  original: CellRun[],
  startCol: number,
  endCol: number,
): CellRun[] {
  const newRuns: CellRun[] = [];
  let col = 0; // tracked in cell columns
  for (const run of original) {
    const cellWidth = run.cell_width ?? 1;
    const chars = [...run.text];
    const cellLen = chars.length * cellWidth;
    const runEnd = col + cellLen;
    if (runEnd <= startCol || col >= endCol) {
      newRuns.push(run);
    } else {
      const localStartCells = Math.max(0, startCol - col);
      const localEndCells = Math.min(cellLen, endCol - col);
      // Snap to wide-char boundaries to avoid splitting a wide grapheme.
      const localStartChars = Math.floor(localStartCells / cellWidth);
      const localEndChars = Math.ceil(localEndCells / cellWidth);
      if (localStartChars > 0) {
        newRuns.push({
          ...run,
          text: chars.slice(0, localStartChars).join(""),
        });
      }
      newRuns.push({
        ...run,
        text: chars.slice(localStartChars, localEndChars).join(""),
        underline_style: 1,
        bg: { kind: "rgb", value: HOVER_BG },
        fg: { kind: "rgb", value: HOVER_FG },
      });
      if (localEndChars < chars.length) {
        newRuns.push({ ...run, text: chars.slice(localEndChars).join("") });
      }
    }
    col = runEnd;
  }
  return newRuns;
}

/**
 * Strips Claude Code's grey user-prompt band: user rows (`line_kinds === 1`)
 * get their cell backgrounds reset to default, so only the green frame
 * (MessageBorderOverlay) marks a user message — no grey fill behind the text.
 */
function stripUserBand(screen: RenderPayload): RenderPayload {
  const kinds = screen.line_kinds;
  if (!kinds || !kinds.some((k) => k === 1)) return screen;
  const transparent: CellColor = { kind: "default" };
  const newLines = screen.lines.slice();
  for (let row = 0; row < newLines.length; row++) {
    if (kinds[row] === 1) {
      newLines[row] = newLines[row].map((run) =>
        run.bg.kind === "default" ? run : { ...run, bg: transparent },
      );
    }
  }
  return { ...screen, lines: newLines };
}

/**
 * Blanks Claude Code's floating "Jump to bottom (ctrl+End)" pill — a centred
 * overlay that clutters the transcript. Ctrl+End covers its function.
 */
function hideJumpPill(screen: RenderPayload): RenderPayload {
  let changed = false;
  const transparent: CellColor = { kind: "default" };
  const newLines = screen.lines.map((line) => {
    if (!isJumpPill(line)) return line;
    changed = true;
    return line.map((run) => ({
      ...run,
      text: " ".repeat([...run.text].length),
      bg: transparent,
    }));
  });
  return changed ? { ...screen, lines: newLines } : screen;
}

interface MessageBlock {
  /** 1 = user → green, 2 = Claude → purple. */
  kind: number;
  /** First and last visible row index (inclusive) of the contiguous block. */
  start: number;
  end: number;
}

/** Contiguous runs of same-kind rows in `line_kinds` (skipping kind 0). */
function messageBlocks(kinds: number[] | null | undefined): MessageBlock[] {
  if (!kinds) return [];
  const blocks: MessageBlock[] = [];
  let i = 0;
  while (i < kinds.length) {
    const k = kinds[i];
    if (k === 1 || k === 2) {
      let j = i;
      while (j + 1 < kinds.length && kinds[j + 1] === k) j++;
      blocks.push({ kind: k, start: i, end: j });
      i = j + 1;
    } else {
      i++;
    }
  }
  return blocks;
}

/**
 * Draws the conversation block outline (`line_kinds` from the backend: 1 = user
 * → green, 2 = Claude → purple) as a framed box per contiguous block, as a DOM
 * overlay above the canvas. A border (not a background fill) keeps the terminal
 * colors untouched; rgba alpha gives the outline its own, higher opacity. Rows
 * map to pixels via the same CSS-pixel cell height the grid is laid out with
 * (`measureCellSize`), so the box stays aligned at any font size / DPR.
 */
function MessageBorderOverlay({
  screen,
  font,
}: {
  screen: RenderPayload | null;
  font: TerminalFont;
}) {
  const blocks = messageBlocks(screen?.line_kinds);
  if (blocks.length === 0) return null;
  const lines = screen?.lines ?? [];
  const cols = screen?.cols ?? 80;
  const rows = screen?.rows ?? lines.length;
  const { height: cellH } = measureCellSize(font.family, font.size);
  // Horizontal overshoot of the frame into the pane padding.
  const GAP = 8;
  // Vertical breathing room (px) into adjacent whitespace — capped at half the
  // available gap so two stacked frames never overlap and keep a clear margin.
  const MARGIN_V = 4;

  // Column of the first non-space cell of a row, or null when blank.
  const firstContentCol = (row: number): number | null => {
    const line = lines[row];
    if (!line) return null;
    let col = 0;
    for (const r of line) {
      const w = r.cell_width ?? 1;
      for (const ch of [...r.text]) {
        if (ch.trim().length > 0) return col;
        col += w;
      }
    }
    return null;
  };
  // "Left content" = a genuine message line (starts in the left quarter). Blank
  // rows, centred pills ("Jump to bottom"), and right-aligned footers are
  // excluded, so the backend's tint bleed across empty space never gets framed.
  const isLeftContent = (row: number): boolean => {
    const idx = firstContentCol(row);
    return idx !== null && idx * 4 <= cols;
  };
  // A right-aligned row = the footer token counter. A cut-off frame stops just
  // above it.
  const isRightAligned = (row: number): boolean => {
    const idx = firstContentCol(row);
    return idx !== null && idx * 4 >= cols * 3;
  };
  // Count of consecutive non-content (blank/footer) rows from `row` in `dir`.
  const blankRun = (row: number, dir: 1 | -1): number => {
    let n = 0;
    for (let r = row; r >= 0 && r < rows && !isLeftContent(r); r += dir) n++;
    return n;
  };

  // The "Jump to bottom" pill is only present when the transcript is scrolled
  // up — i.e. the bottom-most visible message continues below the fold and must
  // keep its bottom open. Detected by its text (stable), not by position: the
  // pill is a fixed overlay that can sit on top of any content row.
  const scrolledUp = lines.some((line) => isJumpPill(line));

  // First pass: trim each block to its real content rows.
  const trimmed = blocks
    .map((b) => {
      let start = b.start;
      let end = b.end;
      while (start <= end && !isLeftContent(start)) start++;
      while (end >= start && !isLeftContent(end)) end--;
      return start <= end ? { kind: b.kind, start, end } : null;
    })
    .filter((x): x is NonNullable<typeof x> => x !== null);
  const maxEnd = trimmed.reduce((m, b) => Math.max(m, b.end), -1);

  // True when the message at `end` runs off the bottom of the viewport: scrolled
  // up, it's the bottom-most block, and nothing but chrome/footer follows it. If
  // a conversation row (e.g. a `∴` thinking line) sits below it before the
  // footer, the message actually ended on screen → not cut off.
  const runsOffBottom = (end: number): boolean => {
    if (!scrolledUp || end !== maxEnd) return false;
    for (let r = end + 1; r < rows; r++) {
      if (firstContentCol(r) === null) continue; // blank
      if (isChromeRow(lines[r], cols) || isInputRow(lines[r])) break; // footer
      return false; // real conversation content below → ended on screen
    }
    return true;
  };

  // True when `row` is the actual head of its message (Claude `●`/`⏺`, user `❯`).
  // When the head has scrolled off the top, the block's first visible row is a
  // continuation — so the frame is cut at the top and its top border is dropped.
  const startsWithHead = (row: number, kind: number): boolean => {
    const line = lines[row];
    if (!line) return false;
    let text = "";
    for (const r of line) text += r.text;
    const t = text.replace(/^\s+/u, "");
    if (kind === 2) return t.startsWith("●") || t.startsWith("⏺");
    if (kind === 1) return t.startsWith("❯");
    return true;
  };

  const boxes = trimmed.map(({ kind, start, end }) => {
    // Cut off at the bottom: the bottom-most block while scrolled up.
    const cutOff = runsOffBottom(end);
    // Cut off at the top: the message head scrolled above the viewport, so the
    // first visible row isn't the `●`/`❯` head → drop the top border.
    const cutTop = !startsWithHead(start, kind);
    // Where a cut-off frame stops: just above the token counter (right-aligned)
    // or the input separator / `❯` box (left content) — whichever comes first.
    // Never the viewport bottom, so the sides don't wrap the input/status area.
    let footerBottom = end + 1;
    while (
      footerBottom < rows &&
      !isLeftContent(footerBottom) &&
      !isRightAligned(footerBottom)
    )
      footerBottom++;
    // Reach up to MARGIN_V into adjacent whitespace for text breathing, but
    // never more than half of it — so two stacked frames (e.g. a pinned prompt
    // above a Claude reply) keep a clear gap and never overlap.
    const topExt = Math.min(MARGIN_V, (blankRun(start - 1, -1) * cellH) / 2);
    const botExt = Math.min(MARGIN_V, (blankRun(end + 1, 1) * cellH) / 2);
    return { kind, start, end, topExt, botExt, cutOff, cutTop, footerBottom };
  });

  return (
    <div
      aria-hidden="true"
      style={{
        position: "absolute",
        inset: 0,
        pointerEvents: "none",
        zIndex: 1,
      }}
    >
      {boxes.map((b) => {
        const tint = b.kind === 1 ? USER_TINT : CLAUDE_TINT;
        // Soft "glow" delimiter (vs. the old hard 1px box): a barely-there tint
        // fill + a low-alpha ring (no glow). The ring is per-side so a cut edge
        // stays open.
        const ring = `1px solid ${hexToRgba(tint, 0.2)}`;
        // No breathing room above a top-cut frame: it opens at the viewport edge.
        const tExt = b.cutTop ? 0 : b.topExt;
        const R = 10;
        const tl = b.cutTop ? 0 : R;
        const br = b.cutOff ? 0 : R;
        return (
          <div
            key={`${b.kind}:${b.start}`}
            style={{
              position: "absolute",
              top: b.start * cellH - tExt,
              // When cut off, the open frame stops just under the token count
              // (footerBottom), not at the viewport bottom — so its sides don't
              // run through the input/status area.
              height: b.cutOff
                ? (b.footerBottom - b.start) * cellH + tExt
                : (b.end - b.start + 1) * cellH + tExt + b.botExt,
              left: -GAP,
              // Clear the scrollbar overlay (6px + a small margin) on the right.
              right: 10,
              background: hexToRgba(tint, 0.05),
              borderTop: b.cutTop ? "none" : ring,
              borderLeft: ring,
              borderRight: ring,
              borderBottom: b.cutOff ? "none" : ring,
              // Square off whichever edge is open (cut at top and/or bottom).
              borderRadius: `${tl}px ${tl}px ${br}px ${br}px`,
              boxSizing: "border-box",
            }}
          />
        );
      })}
    </div>
  );
}

/** True iff the running app has activated some form of mouse tracking. */
function mouseModeActive(screen: RenderPayload | null): boolean {
  return (screen?.mouse_protocol ?? 0) > 0;
}

/**
 * If `col` lands on the right half of a wide grapheme, returns the column of
 * its main (left half) so URL/path/hyperlink lookups land on the right cell.
 * Otherwise returns `col` unchanged.
 */
function snapToWideMain(
  screen: RenderPayload | null,
  col: number,
  row: number,
): number {
  if (!screen) return col;
  const line = screen.lines[row];
  if (!line) return col;
  let c = 0;
  for (const run of line) {
    const cellWidth = run.cell_width ?? 1;
    const len = [...run.text].length * cellWidth;
    if (col >= c && col < c + len) {
      if (cellWidth === 2 && (col - c) % 2 === 1) return col - 1;
      return col;
    }
    c += len;
  }
  return col;
}

/** Packs keyboard modifiers into the bit layout the backend expects. */
function mouseModifiers(e: {
  shiftKey: boolean;
  altKey: boolean;
  ctrlKey: boolean;
}): number {
  return (e.shiftKey ? 1 : 0) | (e.altKey ? 2 : 0) | (e.ctrlKey ? 4 : 0);
}

interface Props {
  pane: PaneState;
  isActive: boolean;
  font: TerminalFont;
  palette: TerminalPalette;
  editorProtocol: EditorProtocol;
  /** Draw the green/purple conversation frames. */
  showMessageFrames: boolean;
  onActivate: () => void;
  /** Fired when the user produces real input (keystroke/paste) in this pane. */
  onUserInput?: () => void;
  onContextMenu: (x: number, y: number) => void;
  /** Says why a click on a path opened nothing here (a file of the other
   *  machine). */
  onToast?: (level: "info" | "error", message: string) => void;
}

export function TerminalWebGPU({
  pane,
  isActive,
  font,
  palette,
  showMessageFrames,
  onActivate,
  onUserInput,
  onContextMenu,
  onToast,
}: Props) {
  const outerRef = useRef<HTMLDivElement>(null);
  const wrapperRef = useRef<HTMLDivElement>(null);
  // Frames come from the external store: only THIS component re-renders per
  // frame, and a hidden pane (inactive tab) suspends its subscription — no
  // re-render, no GPU draw — resuming on the latest frame when shown again.
  const paneVisible = useElementVisible(outerRef);
  const screen = usePaneFrame(pane.id, paneVisible);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const rendererRef = useRef<Renderer | null>(null);
  const readyRef = useRef(false);
  // Font family the current renderer already holds, so the swap effect below
  // does not load and parse the same 2.4 MB font a second time per pane.
  const appliedFontRef = useRef<string | null>(null);
  const [rendererVersion, setRendererVersion] = useState(0);
  // Bumped when the GPU device is lost: re-runs the creation effect below so
  // the pane comes back on a fresh device instead of staying blank for good.
  const [gpuGeneration, setGpuGeneration] = useState(0);
  const focusedRef = useRef(false);
  const [scrollbarVisible, setScrollbarVisible] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [searchHitCount, setSearchHitCount] = useState(0);
  const [searchCurrent1, setSearchCurrent1] = useState(0); // 1-based, 0 = none
  const allHitsRef = useRef<SearchHit[]>([]);
  const currentHitIdxRef = useRef<number>(-1);
  const visibleHitsRef = useRef<VisibleHit[]>([]);
  // Latest payload, kept in a ref so the resize observer can repaint
  // without re-creating itself on every render.
  const screenRef = useRef(screen);
  useEffect(() => {
    screenRef.current = screen;
  }, [screen]);

  // Live cwd kept in a ref so the (deps: []) hover effect reads the current
  // value when resolving relative paths, not the null captured at mount.
  const cwdRef = useRef(pane.cwd);
  useEffect(() => {
    cwdRef.current = pane.cwd;
  }, [pane.cwd]);

  // Where the pane's files live (`PaneMediaContext`, `terminal-leaf.tsx`):
  // this machine, or the other one for a pane of the other machine, whose
  // paths are found and read there. In refs for the long-lived listeners.
  const media = usePaneMedia();
  const mediaRef = useRef(media);
  useEffect(() => {
    mediaRef.current = media;
  }, [media]);
  const onToastRef = useRef(onToast);
  useEffect(() => {
    onToastRef.current = onToast;
  }, [onToast]);

  // Live palette in a ref so redraws triggered from stale closures (resize
  // observer, window listeners) still tint with the current background.
  const paletteRef = useRef(palette);
  useEffect(() => {
    paletteRef.current = palette;
  }, [palette]);

  // Mouse-selection state. cellRef is the CSS-pixel cell size so we can
  // convert mouse coords → grid cells without a fresh measurement.
  const cellRef = useRef<{ w: number; h: number }>({ w: 1, h: 1 });
  // Drag anchor in *total* row coordinates (0 = oldest scrollback line) so
  // the selection stays glued to content while the viewport scrolls.
  const dragStartRef = useRef<{ col: number; row: number } | null>(null);
  const dragMovedRef = useRef(false);
  // Current selection endpoints (total rows), mirroring the renderer's
  // Selection — needed to fetch the selected text from the backend on copy.
  const selectionRef = useRef<{
    startCol: number;
    startRow: number;
    endCol: number;
    endRow: number;
  } | null>(null);
  // Last mouse position of an in-progress drag, to re-anchor the selection
  // end when the viewport scrolls under a stationary cursor.
  const lastDragPosRef = useRef<{ x: number; y: number } | null>(null);
  // Edge auto-scroll while drag-selecting past the top/bottom border.
  const autoScrollTimerRef = useRef<number | null>(null);
  const autoScrollDeltaRef = useRef(0);
  const hoveredUrlRef = useRef<HoverRange | null>(null);
  const pendingClickRef = useRef<ClickableMatch | null>(null);
  // Hovering an image or video path previews it; clicking the path or the
  // preview opens it full screen, the arrows walking the conversation's images.
  const {
    preview: imagePreview,
    api: imagePreviewApi,
    elRef: imagePreviewElRef,
  } = useImageHoverPreview();
  const [lightbox, setLightbox] = useState<{
    content: LightboxContent;
    gallery: ImageRef[];
  } | null>(null);
  // Bumped by every open and every key press: a video slow to decode must not
  // pop up (sound on, keys captured) once the user has moved on.
  const openTokenRef = useRef(0);
  const openImage = async (path: string) => {
    imagePreviewApi.hide();
    const token = ++openTokenRef.current;
    // A pane of the other machine: its file is read there (`peerMedia`), and
    // never opens with this machine's app. Its gallery would be read from
    // this machine's conversations: none, one image and no arrows.
    const { platform, remoteId } = mediaRef.current;
    const steps: Promise<ImageRef[]> = remoteId
      ? Promise.resolve([])
      : loadPaneGallery(pane.id);
    if (isVideoPath(path, platform)) {
      const [poster, gallery] = await Promise.all([
        fetchVideoPoster(path, remoteId),
        steps,
      ]);
      if (token !== openTokenRef.current) return;
      if (remoteId) {
        // The lightbox reads the video there, and says why when it can't;
        // a long one has no still and plays all the same.
        setLightbox({
          content: { kind: "video", path, poster: poster?.url ?? undefined },
          gallery,
        });
        return;
      }
      // Missing, or a format this view can't decode: the PC's own player.
      if (!poster?.url) {
        void invoke("open_path", { path }).catch(() => {});
        return;
      }
      setLightbox({
        content: {
          kind: "video",
          path: galleryPathOf(gallery, path) ?? path,
          poster: poster.url,
        },
        gallery,
      });
      return;
    }
    const [url, gallery] = await Promise.all([
      fetchImageUrl(path, undefined, remoteId),
      steps,
    ]);
    if (token !== openTokenRef.current) return;
    if (!url) {
      if (remoteId) onToastRef.current?.("info", unreadableMessage());
      else void invoke("open_path", { path }).catch(() => {});
      return;
    }
    setLightbox({
      content: {
        kind: "image",
        url,
        path: galleryPathOf(gallery, path) ?? path,
      },
      gallery,
    });
  };
  // When the running TUI has mouse tracking on and the user presses a button
  // without Shift, we forward the press to the PTY and keep the originating
  // button here so that the matching mouseup/mousemove can route too.
  const mouseEventActiveRef = useRef<{ button: number } | null>(null);
  // Dedup motion events to one per cell. Browsers fire mousemove on every
  // pixel of motion; TUIs only care when we cross a cell boundary.
  const lastMouseCellRef = useRef<{ col: number; row: number } | null>(null);

  const recomputeVisibleHits = () => {
    const screen = screenRef.current;
    if (!screen || allHitsRef.current.length === 0) {
      visibleHitsRef.current = [];
      return;
    }
    visibleHitsRef.current = visibleHitsForScreen(
      screen,
      allHitsRef.current,
      currentHitIdxRef.current,
    );
  };

  const redraw = () => {
    const r = rendererRef.current;
    const screen = screenRef.current;
    if (!readyRef.current || !r || !screen) return;
    recomputeVisibleHits();
    // Conversation block outlines are a DOM overlay (MessageBorderOverlay); the
    // only cell repaint is stripping Claude Code's grey user-prompt band so the
    // green frame stands alone. Search + hover layer on top.
    let modified = stripUserBand(screen);
    modified = hideJumpPill(modified);
    modified = applySearchHighlight(
      modified,
      visibleHitsRef.current,
      "#fde047", // yellow for non-current hits
      "#fb923c", // orange for the current hit
    );
    modified = applyHoverHighlight(modified, hoveredUrlRef.current);
    r.draw(modified);
  };

  const scrollToHit = (idx: number) => {
    const screen = screenRef.current;
    if (!screen || allHitsRef.current.length === 0) return;
    const hit = allHitsRef.current[idx];
    if (!hit) return;
    // Center the hit row in the viewport.
    const desiredOffset =
      screen.scroll_max - hit.total_row + Math.floor(screen.rows / 2);
    const target = Math.max(0, Math.min(screen.scroll_max, desiredOffset));
    const delta = target - screen.scroll_offset;
    if (delta !== 0) {
      paneFire(pane.id, "scroll_terminal", { sessionId: pane.id, delta });
    } else {
      // Already on screen — just refresh the highlight.
      redraw();
    }
  };

  const gotoHit = (idx: number) => {
    const hits = allHitsRef.current;
    if (hits.length === 0) {
      currentHitIdxRef.current = -1;
      setSearchCurrent1(0);
      return;
    }
    const realIdx = ((idx % hits.length) + hits.length) % hits.length;
    currentHitIdxRef.current = realIdx;
    setSearchCurrent1(realIdx + 1);
    scrollToHit(realIdx);
  };

  const cellAt = (clientX: number, clientY: number) => {
    const wrapper = wrapperRef.current;
    if (!wrapper) return { col: 0, row: 0 };
    const rect = wrapper.getBoundingClientRect();
    const col = Math.max(
      0,
      Math.floor((clientX - rect.left) / cellRef.current.w),
    );
    const row = Math.max(
      0,
      Math.floor((clientY - rect.top) / cellRef.current.h),
    );
    return { col, row };
  };

  // First visible row in total coordinates (same convention as SearchHit).
  const visibleStartRow = () => {
    const s = screenRef.current;
    return s ? s.scroll_max - s.scroll_offset : 0;
  };

  // cellAt clamped to the grid — selection coordinates must not run past the
  // last row/col when the pointer leaves the wrapper during a drag.
  const selectionCellAt = (clientX: number, clientY: number) => {
    const { col, row } = cellAt(clientX, clientY);
    const s = screenRef.current;
    return {
      col: Math.min(col, (s?.cols ?? 1) - 1),
      row: Math.min(row, (s?.rows ?? 1) - 1),
    };
  };

  const stopAutoScroll = () => {
    if (autoScrollTimerRef.current !== null) {
      clearInterval(autoScrollTimerRef.current);
      autoScrollTimerRef.current = null;
    }
    autoScrollDeltaRef.current = 0;
  };

  // ─── 1. Init / teardown — once per pane ─────────────────────────
  useEffect(() => {
    let cancelled = false;

    // Belt-and-suspenders: ask the backend to (re)emit the current screen.
    // Handles the case where the very first `terminal-render` event was emitted
    // before React had inserted this pane in its state, leaving the screen null.
    if (!getFrame(pane.id)) {
      const ask = () =>
        void paneInvoke(pane.id, "request_render", {
          sessionId: pane.id,
        }).catch(() => {
          /* session may not exist yet (race during spawn) — backend kick covers it */
        });
      // A remote pane is reported shown first (`shownPanes`, one microtask
      // after the mount), as the peer link does on reconnection.
      if (isRemote(pane.id)) void Promise.resolve().then(ask);
      else ask();
    }

    void (async () => {
      await ensureWasmReady();
      if (cancelled) return;
      const canvas = canvasRef.current;
      if (!canvas) return;
      try {
        const renderer = await queueRendererCreate(() => Renderer.new(canvas));
        if (cancelled) {
          renderer.free();
          return;
        }
        rendererRef.current = renderer;
        readyRef.current = true;
        registerPresenter(renderer, () => setGpuGeneration((g) => g + 1));
        renderer.set_palette(paletteToWasm(palette));
        const dpr = window.devicePixelRatio || 1;
        // Rasterize at the device-pixel size so the atlas glyphs match the
        // shader's cell_size (which is also in device pixels).
        renderer.set_font_size(Math.max(1, Math.round(font.size * dpr)));
        renderer.set_focused(focusedRef.current);
        const cell = measureCellSize(font.family, font.size);
        // Seed the swap chain with the wrapper's real pixel size. The resize
        // observer below only fires when dimensions *change* — without this,
        // the surface stays at the CSS-sized configuration set in `Renderer::new`
        // while `cell_size` is in device pixels, blowing cells up by a factor
        // of `dpr`.
        const wrapper = wrapperRef.current;
        if (wrapper) {
          const rect = wrapper.getBoundingClientRect();
          const pw = Math.max(1, Math.floor(rect.width * dpr));
          const ph = Math.max(1, Math.floor(rect.height * dpr));
          canvas.width = pw;
          canvas.height = ph;
          renderer.resize(pw, ph);
        }
        renderer.set_cell_size(cell.width * dpr, cell.height * dpr);
        const fontBytes = await loadFontBytes(font.family);
        if (cancelled) {
          renderer.free();
          return;
        }
        appliedFontRef.current = null;
        if (fontBytes) {
          const ok = renderer.set_primary_font(fontBytes);
          if (ok) {
            appliedFontRef.current = font.family;
            const cell2 = measureCellSize(font.family, font.size);
            renderer.set_cell_size(cell2.width * dpr, cell2.height * dpr);
          }
        }
        redraw();
        setRendererVersion((v) => v + 1);
      } catch (e) {
        console.error("[arkadia] Renderer.new failed:", e);
      }
    })();

    return () => {
      cancelled = true;
      readyRef.current = false;
      if (rendererRef.current) unregisterPresenter(rendererRef.current);
      rendererRef.current?.free();
      rendererRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pane.id, gpuGeneration]);

  // ─── 2. Palette change ──────────────────────────────────────────
  useEffect(() => {
    const r = rendererRef.current;
    if (!readyRef.current || !r) return;
    r.set_palette(paletteToWasm(palette));
    redraw();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [palette]);

  // ─── 3. Font size change ───────────────────────────────────────
  useEffect(() => {
    const r = rendererRef.current;
    if (!readyRef.current || !r) return;
    const dpr = window.devicePixelRatio || 1;
    r.set_font_size(Math.max(1, Math.round(font.size * dpr)));
    const cell = measureCellSize(font.family, font.size);
    r.set_cell_size(cell.width * dpr, cell.height * dpr);
    redraw();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [font.family, font.size]);

  // ─── 3b. Font family swap (load system font into the GPU atlas) ──
  // The Rust renderer bundles Cascadia by default and has no access to
  // system fonts (WASM sandbox). We resolve the font on the Tauri host
  // via `get_font_data`, then hand the raw bytes to the renderer.
  useEffect(() => {
    let cancelled = false;
    const r = rendererRef.current;
    if (!readyRef.current || !r) return;
    if (appliedFontRef.current === font.family) return;
    void (async () => {
      const bytes = await loadFontBytes(font.family);
      if (cancelled || !bytes) return;
      const live = rendererRef.current;
      if (!live || !readyRef.current) return;
      const ok = live.set_primary_font(bytes);
      if (!ok) {
        console.warn(
          `[arkadia] '${font.family}' rejected by renderer, keeping previous font`,
        );
        return;
      }
      appliedFontRef.current = font.family;
      const dpr = window.devicePixelRatio || 1;
      const cell = measureCellSize(font.family, font.size);
      live.set_cell_size(cell.width * dpr, cell.height * dpr);
      redraw();
    })();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [font.family, rendererVersion]);

  // ─── 4. New payload from backend ───────────────────────────────
  useEffect(() => {
    if (!screen) return;
    redraw();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [screen]);

  // ─── 5. Resize: update canvas pixels + PTY cols/rows ───────────
  useEffect(() => {
    const wrapper = wrapperRef.current;
    const canvas = canvasRef.current;
    if (!wrapper || !canvas) return;
    const cell = measureCellSize(font.family, font.size);
    let lastCols = -1;
    let lastRows = -1;
    let timer: ReturnType<typeof setTimeout> | null = null;

    cellRef.current = { w: cell.width, h: cell.height };

    const apply = (cssWidth: number, cssHeight: number) => {
      if (cssWidth <= 0 || cssHeight <= 0) return;
      const dpr = window.devicePixelRatio || 1;
      const pixelWidth = Math.max(1, Math.floor(cssWidth * dpr));
      const pixelHeight = Math.max(1, Math.floor(cssHeight * dpr));
      // Sync canvas backing store with the wrapper's CSS size × DPR.
      canvas.width = pixelWidth;
      canvas.height = pixelHeight;
      const r = rendererRef.current;
      if (r && readyRef.current) {
        r.resize(pixelWidth, pixelHeight);
        r.set_cell_size(cell.width * dpr, cell.height * dpr);
        redraw();
      }
      // Reserve room for ScrollbarOverlay (6 px overlay + 2 px right margin +
      // a little safety) so the last column never falls under the scrollbar.
      const SCROLLBAR_RESERVE_PX = 10;
      const cols = Math.max(
        20,
        Math.floor((cssWidth - SCROLLBAR_RESERVE_PX) / cell.width),
      );
      const rows = Math.max(5, Math.floor(cssHeight / cell.height));
      rememberDesktopSize(pane.id, cols, rows);
      if (cols === lastCols && rows === lastRows) return;
      // The grid is changing: viewport columns no longer line up with the
      // selected content — drop the selection rather than show a stale shape.
      rendererRef.current?.clear_selection();
      selectionRef.current = null;
      lastCols = cols;
      lastRows = rows;
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        void paneInvoke(pane.id, "resize_terminal", {
          sessionId: pane.id,
          cols,
          rows,
        }).catch((err) => {
          // Lost (the other machine is away or busy): sent again next time.
          if (isRemote(pane.id)) {
            lastCols = -1;
            lastRows = -1;
          }
          quietWhenRemote(pane.id)(err);
        });
      }, 50);
    };

    const observer = new ResizeObserver((entries) => {
      const e = entries[0];
      if (!e) return;
      apply(e.contentRect.width, e.contentRect.height);
    });
    observer.observe(wrapper);
    const rect = wrapper.getBoundingClientRect();
    apply(rect.width, rect.height);

    // The other machine is back: its PTY may have lost the size meanwhile.
    let linked = getPeerState().connected;
    const offLink = subscribePeerState(() => {
      const now = getPeerState().connected;
      if (now && !linked && isRemote(pane.id)) {
        lastCols = -1;
        lastRows = -1;
        const r = wrapper.getBoundingClientRect();
        apply(r.width, r.height);
      }
      linked = now;
    });

    return () => {
      offLink();
      observer.disconnect();
      if (timer) clearTimeout(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pane.id, font.family, font.size]);

  // ─── 6. Focus ─────────────────────────────────────────────────
  useEffect(() => {
    if (isActive) outerRef.current?.focus();
  }, [isActive]);

  const onKeyDown = async (e: React.KeyboardEvent<HTMLDivElement>) => {
    imagePreviewApi.hide();
    openTokenRef.current++;
    const r = rendererRef.current;

    // Ctrl+F (Cmd+F on macOS, where Ctrl+F stays readline's forward-char):
    // open search overlay.
    const searchChord = isMacOS
      ? e.metaKey && !e.ctrlKey && !e.altKey
      : e.ctrlKey && !e.altKey && !e.metaKey;
    if (searchChord && e.key.toLowerCase() === "f") {
      e.preventDefault();
      setSearchOpen(true);
      return;
    }

    // Ctrl+V (Cmd+V on macOS): read clipboard and inject into the PTY as input
    // bytes.
    // Wraps the payload with bracketed-paste markers (DEC mode 2004) when the
    // running app has activated them — without this, multi-line pastes get
    // executed line by line because each \n is treated as Enter.
    const chord = clipboardChord(e);
    if (chord === "paste") {
      e.preventDefault();
      try {
        const text = await readClipboard();
        if (text && text.length > 0) {
          const useBracketed = screenRef.current?.bracketed_paste ?? false;
          const normalized = text.replace(/\r\n/g, "\r").replace(/\n/g, "\r");
          const payload = useBracketed
            ? `\x1b[200~${normalized}\x1b[201~`
            : normalized;
          const bytes = Array.from(new TextEncoder().encode(payload));
          onUserInput?.();
          await paneInvoke(pane.id, "send_input", {
            sessionId: pane.id,
            bytes,
          });
        }
      } catch (err) {
        console.error("[arkadia] paste failed:", err);
      }
      return;
    }

    // Ctrl+C (Cmd+C on macOS): copy if a selection is active, otherwise fall
    // through to SIGINT (on macOS Ctrl+C is always ^C and Cmd+C sends nothing).
    // The selected text lives in the backend (scrollback + screen) — the
    // renderer only knows the visible payload.
    if (r && chord === "copy" && r.has_selection() && selectionRef.current) {
      e.preventDefault();
      const sel = selectionRef.current;
      try {
        const text = await paneInvoke<string>(pane.id, "get_text_range", {
          sessionId: pane.id,
          startCol: sel.startCol,
          startRow: sel.startRow,
          endCol: sel.endCol,
          endRow: sel.endRow,
        });
        if (text.length > 0) {
          await writeClipboard(text);
        }
      } catch (err) {
        // A remote pane's machine away or slow is expected: unreported.
        if (!isRemote(pane.id)) console.error("[arkadia] copy failed:", err);
      }
      // The other machine may answer late: a new selection, or a renderer
      // freed meanwhile (pane closed, GPU rebuilt), is left as it is.
      if (rendererRef.current !== r || selectionRef.current !== sel) return;
      r.clear_selection();
      selectionRef.current = null;
      redraw();
      return;
    }
    const bytes = keyEventToBytes(e);
    // Enter while the input rail dictates is the rail's: it sends once the
    // transcript is in.
    if (bytes && railTakesKey(pane.id, bytes)) {
      e.preventDefault();
      onUserInput?.();
      return;
    }
    if (bytes) {
      e.preventDefault();
      onUserInput?.();
      await paneInvoke(pane.id, "send_input", {
        sessionId: pane.id,
        bytes: Array.from(bytes),
      }).catch(quietWhenRemote(pane.id));
    }
  };

  // Window-level mousemove/up listeners so a drag continues even when the
  // cursor leaves the canvas.
  useEffect(() => {
    const onMove = (e: MouseEvent) => {
      // Mouse-mode passthrough: forward motion when the running app subscribes
      // to it (1003 always, 1002 only while a button is held). A local
      // drag-select in progress wins over passthrough — its motion never
      // reaches the app.
      const screen = screenRef.current;
      if (mouseModeActive(screen) && !dragStartRef.current) {
        const proto = screen!.mouse_protocol;
        const active = mouseEventActiveRef.current;
        const shouldMove = proto === 3 || (proto === 2 && !!active);
        if (shouldMove) {
          const { col, row } = cellAt(e.clientX, e.clientY);
          const last = lastMouseCellRef.current;
          if (last && last.col === col && last.row === row) return;
          lastMouseCellRef.current = { col, row };
          const btn = active?.button ?? 3; // 3 = no button (X11 convention)
          paneFire(pane.id, "send_mouse_event", {
            sessionId: pane.id,
            col,
            row,
            button: btn,
            modifiers: 0,
            motion: true,
            pressed: true,
          });
        }
        return;
      }

      const start = dragStartRef.current;
      const r = rendererRef.current;
      if (!start || !r) return;
      lastDragPosRef.current = { x: e.clientX, y: e.clientY };
      const { col, row } = selectionCellAt(e.clientX, e.clientY);
      const totalRow = visibleStartRow() + row;
      if (col === start.col && totalRow === start.row) return;
      // First real move: commit the start of the selection.
      if (!dragMovedRef.current) {
        dragMovedRef.current = true;
        // Drag cancels any pending click.
        pendingClickRef.current = null;
        // Clear any prior selection from a previous drag now that we know
        // this gesture is actually a drag.
        r.clear_selection();
        selectionRef.current = null;
      }
      selectionRef.current = {
        startCol: start.col,
        startRow: start.row,
        endCol: col,
        endRow: totalRow,
      };
      r.set_selection(start.col, start.row, col, totalRow);
      // Edge auto-scroll: dragging past the top/bottom edge scrolls into
      // history/live (speed ∝ overshoot, one tick per 50ms). The selection
      // end is re-anchored by the scroll_offset effect on each repaint.
      const wrapper = wrapperRef.current;
      if (wrapper) {
        const rect = wrapper.getBoundingClientRect();
        const cellH = cellRef.current.h;
        let delta = 0;
        if (e.clientY < rect.top) {
          // Backend convention: positive delta = scroll INTO history (up).
          delta = Math.ceil((rect.top - e.clientY) / cellH);
        } else if (e.clientY > rect.bottom) {
          delta = -Math.ceil((e.clientY - rect.bottom) / cellH);
        }
        autoScrollDeltaRef.current = delta;
        if (delta !== 0 && autoScrollTimerRef.current === null) {
          autoScrollTimerRef.current = window.setInterval(() => {
            const d = autoScrollDeltaRef.current;
            if (d === 0 || !dragStartRef.current) {
              stopAutoScroll();
              return;
            }
            paneFire(pane.id, "scroll_terminal", {
              sessionId: pane.id,
              delta: d,
            });
          }, 50);
        } else if (delta === 0) {
          stopAutoScroll();
        }
      }
    };
    const onUp = async (e: MouseEvent) => {
      // Mouse-mode passthrough: emit release for the press-button we recorded.
      const active = mouseEventActiveRef.current;
      if (active && mouseModeActive(screenRef.current)) {
        mouseEventActiveRef.current = null;
        lastMouseCellRef.current = null;
        const { col, row } = cellAt(e.clientX, e.clientY);
        paneFire(pane.id, "send_mouse_event", {
          sessionId: pane.id,
          col,
          row,
          button: active.button,
          modifiers: 0,
          motion: false,
          pressed: false,
        });
        return;
      }

      const start = dragStartRef.current;
      dragStartRef.current = null;
      lastDragPosRef.current = null;
      stopAutoScroll();
      const r = rendererRef.current;

      // Click-without-drag on a clickable target (URL, OSC 8, path) → open.
      if (start && !dragMovedRef.current && pendingClickRef.current) {
        const match = pendingClickRef.current;
        pendingClickRef.current = null;
        if (r) {
          r.clear_selection();
          selectionRef.current = null;
          redraw();
        }
        try {
          if (match.kind !== "path") {
            // url | hyperlink → a claude.ai artifact opens in the panel of
            // this pane's tab and account; the rest goes to the browser.
            await openLink(match.url, pane.id);
          } else {
            const click = terminalPathClick(
              match.absPath,
              mediaRef.current,
              altClick(e),
            );
            if (click === "view") {
              // Images and videos open in-app (Ctrl+click, Cmd+click on
              // macOS, keeps the OS viewer).
              await openImage(match.absPath);
            } else if (click === "elsewhere") {
              // A file of the other machine opens there only.
              onToastRef.current?.("info", elsewhereMessage());
            } else {
              // Open with the OS default app; absPath was already resolved +
              // filesystem-validated by the backend `resolve_path_in_pane`.
              await invoke("open_path", { path: match.absPath });
            }
          }
        } catch (err) {
          console.error("[arkadia] open clickable failed:", err);
        }
        dragMovedRef.current = false;
        return;
      }

      pendingClickRef.current = null;
      if (!r || !start) return;
      // Plain click (no movement) → drop any existing selection.
      if (!dragMovedRef.current) {
        r.clear_selection();
        selectionRef.current = null;
        redraw();
        // The app never saw the left press (it was held back in case a
        // drag-select followed): replay it as a press+release pair so
        // click-driven TUIs keep working under mouse mode.
        if (mouseModeActive(screenRef.current)) {
          const { col, row } = cellAt(e.clientX, e.clientY);
          const base = {
            sessionId: pane.id,
            col,
            row,
            button: 0,
            modifiers: mouseModifiers(e),
            motion: false,
          };
          if (isRemote(pane.id)) {
            // A remote pane's calls leave in order: no waiting for the press.
            paneFire(pane.id, "send_mouse_event", { ...base, pressed: true });
            paneFire(pane.id, "send_mouse_event", { ...base, pressed: false });
          } else {
            void paneInvoke(pane.id, "send_mouse_event", {
              ...base,
              pressed: true,
            }).then(() =>
              paneInvoke(pane.id, "send_mouse_event", {
                ...base,
                pressed: false,
              }),
            );
          }
        }
      }
      dragMovedRef.current = false;
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
    return () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
      stopAutoScroll();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pane.id]);

  // While a drag is in progress, a wheel or edge auto-scroll moves the
  // content under a (possibly stationary) cursor: re-anchor the selection
  // end to the cell currently under the last known mouse position so the
  // selection keeps extending past one screen.
  useEffect(() => {
    const start = dragStartRef.current;
    const pos = lastDragPosRef.current;
    const r = rendererRef.current;
    if (!start || !dragMovedRef.current || !pos || !r) return;
    const { col, row } = selectionCellAt(pos.x, pos.y);
    const totalRow = visibleStartRow() + row;
    selectionRef.current = {
      startCol: start.col,
      startRow: start.row,
      endCol: col,
      endRow: totalRow,
    };
    r.set_selection(start.col, start.row, col, totalRow);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [screen?.scroll_offset, screen?.scroll_max]);

  const onMouseDown = (e: React.MouseEvent<HTMLDivElement>) => {
    imagePreviewApi.hide();
    const { col, row } = cellAt(e.clientX, e.clientY);
    // A plain left-click landing directly on a detected link opens it — even
    // while an app captures the mouse — so paths/URLs are clickable with no
    // modifier. Shift and non-left buttons never open (selection / app behaviour).
    const snapped = screen ? snapToWideMain(screen, col, row) : col;
    const openable = e.button === 0 && !e.shiftKey && !!screen;
    // Hyperlinks/URLs are detected synchronously; file paths come from the hover
    // state (resolved asynchronously by the backend) when the click is in range.
    const hov = hoveredUrlRef.current;
    const hoveredPath: PathMatch | null =
      openable &&
      hov &&
      hov.match.kind === "path" &&
      hoverCovers(hov, row, snapped)
        ? hov.match
        : null;
    const linkHit: ClickableMatch | null = openable
      ? (findClickableAt(screen!, snapped, row) ?? hoveredPath)
      : null;

    // Mouse-mode passthrough: forward the press to the PTY and skip the local
    // drag-select / click-to-open. Selection has priority over the app: a
    // plain left press stays local (drag-select; a click without drag is
    // replayed to the app on mouseup). Shift+left hands the gesture to the
    // app; middle/right pass through as before (Shift+right keeps the panel
    // context menu).
    if (
      mouseModeActive(screen) &&
      !linkHit &&
      ((e.button === 0 && e.shiftKey) ||
        (e.button !== 0 && e.button <= 2 && !e.shiftKey))
    ) {
      e.preventDefault();
      if (!isActive) onActivate();
      outerRef.current?.focus();
      mouseEventActiveRef.current = { button: e.button };
      lastMouseCellRef.current = { col, row };
      paneFire(pane.id, "send_mouse_event", {
        sessionId: pane.id,
        col,
        row,
        button: e.button,
        modifiers: mouseModifiers(e),
        motion: false,
        pressed: true,
      });
      return;
    }

    // Local drag-select path: only the primary (left) button.
    if (e.button !== 0) return;

    if (!isActive) onActivate();
    outerRef.current?.focus();
    // Remember the link under the press; mouseup opens it iff there was no drag.
    pendingClickRef.current = linkHit;
    // Don't draw a selection yet — we wait for the first real move so a
    // pure click stays click-shaped. mousemove will commit the selection.
    dragStartRef.current = { col, row: visibleStartRow() + row };
    dragMovedRef.current = false;
  };

  // ─── Search invocation: query the backend whenever the query changes
  // (debounced 100ms). Backend search spans full scrollback + visible.
  useEffect(() => {
    if (!searchOpen || searchQuery.length === 0) {
      allHitsRef.current = [];
      currentHitIdxRef.current = -1;
      setSearchHitCount(0);
      setSearchCurrent1(0);
      redraw();
      return;
    }
    let cancelled = false;
    const timer = window.setTimeout(() => {
      void paneInvoke<SearchHit[]>(pane.id, "search_terminal", {
        sessionId: pane.id,
        query: searchQuery,
      })
        .then((hits) => {
          if (cancelled) return;
          allHitsRef.current = hits;
          setSearchHitCount(hits.length);
          if (hits.length > 0) {
            currentHitIdxRef.current = 0;
            setSearchCurrent1(1);
            scrollToHit(0);
          } else {
            currentHitIdxRef.current = -1;
            setSearchCurrent1(0);
            redraw();
          }
        })
        .catch((e) => {
          // No answer (the other machine away or slow): no hits, rather
          // than the previous query's shown for this one.
          if (!cancelled) {
            allHitsRef.current = [];
            currentHitIdxRef.current = -1;
            setSearchHitCount(0);
            setSearchCurrent1(0);
            redraw();
          }
          if (!isRemote(pane.id)) console.error("[arkadia] search failed:", e);
        });
    }, 100);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [searchOpen, searchQuery, pane.id]);

  // Re-derive visible hits + redraw on every screen update, so the highlight
  // tracks new output without re-running the backend search.
  useEffect(() => {
    if (!searchOpen) return;
    redraw();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [screen]);

  // ─── Scrollbar fade-in/out: visible when scrolled into history,
  // fades out after 1.5s of inactivity at the bottom (live).
  const lastOffsetRef = useRef(0);
  useEffect(() => {
    const offset = screen?.scroll_offset ?? 0;
    const max = screen?.scroll_max ?? 0;
    if (max === 0) {
      setScrollbarVisible(false);
      return;
    }
    if (offset !== lastOffsetRef.current) {
      lastOffsetRef.current = offset;
      setScrollbarVisible(true);
    }
    if (offset === 0) {
      const t = window.setTimeout(() => setScrollbarVisible(false), 1500);
      return () => window.clearTimeout(t);
    } else {
      setScrollbarVisible(true);
    }
  }, [screen?.scroll_offset, screen?.scroll_max]);

  // ─── 7. Wheel scroll into history ──────────────────────────────
  useEffect(() => {
    const outer = outerRef.current;
    if (!outer) return;
    let pendingDelta = 0;
    let rafScheduled = false;
    const flush = () => {
      rafScheduled = false;
      if (pendingDelta === 0) return;
      const delta = pendingDelta;
      pendingDelta = 0;
      paneFire(pane.id, "scroll_terminal", { sessionId: pane.id, delta });
    };
    const onWheel = (e: WheelEvent) => {
      if (e.deltaY === 0) return;
      // The preview hangs from a row that is about to move.
      imagePreviewApi.hide();
      e.preventDefault();
      // Mouse-mode passthrough: encode wheel up/down as buttons 64/65 at the
      // cursor's current cell. One PTY event per wheel notch (no batching).
      if (mouseModeActive(screenRef.current)) {
        // The app is about to scroll its own content (its alt screen has no
        // terminal scrollback, so `scroll_offset` never moves). A selection
        // anchored to terminal rows would freeze in place over the now-wrong
        // text — drop it, unless a drag is still committing it.
        const r = rendererRef.current;
        if (r && !dragStartRef.current && r.has_selection()) {
          r.clear_selection();
          selectionRef.current = null;
          redraw();
        }
        const button = e.deltaY > 0 ? 65 : 64;
        const { col, row } = cellAt(e.clientX, e.clientY);
        paneFire(pane.id, "send_mouse_event", {
          sessionId: pane.id,
          col,
          row,
          button,
          modifiers: mouseModifiers(e),
          motion: false,
          pressed: true,
        });
        return;
      }
      // Backend convention: positive delta = scroll INTO history.
      // Browser: deltaY > 0 = scroll DOWN (toward live) = decrement offset.
      pendingDelta += -Math.sign(e.deltaY) * 3;
      if (!rafScheduled) {
        rafScheduled = true;
        requestAnimationFrame(flush);
      }
    };
    outer.addEventListener("wheel", onWheel, { passive: false });
    return () => {
      outer.removeEventListener("wheel", onWheel);
    };
    // `redraw` is a plain function recreated every render: listing it would
    // tear down / re-add the wheel listener per frame (the same instability
    // class as the zombie-listener leak). Subscription effects stay keyed on
    // stable ids only.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pane.id]);

  // URL hover : pointer cursor + on-screen underline. Recomputed on every
  // mousemove (window-level so we still clear when the cursor leaves the
  // wrapper).
  useEffect(() => {
    const outer = outerRef.current;
    if (!outer) return;
    let cursorIsPointer = false;

    const setHover = (next: HoverRange | null) => {
      const cur = hoveredUrlRef.current;
      const key = (m: ClickableMatch) =>
        m.kind === "path" ? m.absPath : m.url;
      const same =
        cur === next ||
        (!!cur &&
          !!next &&
          cur.row === next.row &&
          cur.startCol === next.startCol &&
          cur.endCol === next.endCol &&
          cur.match.kind === next.match.kind &&
          key(cur.match) === key(next.match) &&
          JSON.stringify(cur.more) === JSON.stringify(next.more));
      if (same) return;
      hoveredUrlRef.current = next;
      redraw();
    };

    const applyMatch = (match: ClickableMatch | null, more: RowSpan[] = []) => {
      setHover(
        match
          ? {
              match,
              row: match.row,
              startCol: match.startCol,
              endCol: match.endCol,
              more,
            }
          : null,
      );
      if (
        match?.kind === "path" &&
        isViewablePath(match.absPath, mediaRef.current)
      ) {
        const rect = wrapperRef.current?.getBoundingClientRect();
        const { w, h } = cellRef.current;
        imagePreviewApi.hover(
          match.absPath,
          rect && {
            left: rect.left + match.startCol * w,
            top: rect.top + match.row * h,
            bottom: rect.top + (match.row + 1) * h,
          },
        );
      } else {
        imagePreviewApi.hover(null);
      }
      const wantPointer = !!match;
      if (wantPointer !== cursorIsPointer) {
        outer.style.cursor = wantPointer ? "pointer" : "";
        cursorIsPointer = wantPointer;
      }
    };
    const clearAffordance = () => applyMatch(null);

    // Last evaluated cell (avoid redundant work / IPC while the cursor sits in
    // one cell); `probeSeq` discards stale async path resolutions.
    let lastCell = "";
    let probeSeq = 0;
    // A pane of the other machine looks for its paths there, over the peer
    // link: only once the mouse rests on a cell (`REMOTE_PROBE_DELAY_MS`).
    let probeTimer: number | null = null;
    // The cell under the mouse (-1 off the terminal): an answer that comes
    // after it moved on still shows if the path runs under it.
    let mouseRow = -1;
    let mouseCol = -1;
    const cancelProbe = () => {
      if (probeTimer !== null) window.clearTimeout(probeTimer);
      probeTimer = null;
    };

    // Hyperlinks/URLs are detected synchronously. File paths need filesystem
    // validation (to handle spaces) so they go through the backend
    // `resolve_path_at` command asynchronously. Affordance applies with no
    // modifier, even while an app captures the mouse.
    const computeHover = (clientX: number, clientY: number) => {
      const wrapper = wrapperRef.current;
      const screen = screenRef.current;
      if (!wrapper || !screen) {
        lastCell = "";
        mouseRow = -1;
        cancelProbe();
        clearAffordance();
        return;
      }
      const rect = wrapper.getBoundingClientRect();
      if (
        clientX < rect.left ||
        clientX > rect.right ||
        clientY < rect.top ||
        clientY > rect.bottom
      ) {
        lastCell = "";
        mouseRow = -1;
        cancelProbe();
        clearAffordance();
        return;
      }
      const cw = cellRef.current.w;
      const ch = cellRef.current.h;
      if (cw <= 0 || ch <= 0) return;
      const rawCol = Math.floor((clientX - rect.left) / cw);
      const row = Math.floor((clientY - rect.top) / ch);
      const col = snapToWideMain(screen, rawCol, row);
      mouseRow = row;
      mouseCol = col;

      // Still within the currently-highlighted path → keep it (no re-probe
      // while sweeping across a multi-cell path).
      const cur = hoveredUrlRef.current;
      if (cur && cur.match.kind === "path" && hoverCovers(cur, row, col)) {
        return;
      }

      const cellKey = `${row}:${col}`;
      if (cellKey === lastCell) return;
      lastCell = cellKey;
      cancelProbe();

      // Sync: hyperlink / URL.
      const sync = findClickableAt(screen, col, row);
      if (sync) {
        applyMatch(sync);
        return;
      }

      // Async: file path via the backend (filesystem-validated, space-aware).
      const line = screen.lines[row];
      if (!line) {
        clearAffordance();
        return;
      }
      const { text, charToCol, charWidth } = buildRowMapping(line);
      const charIdx = colToCharIndex(charToCol, charWidth, col);
      if (charIdx == null) {
        clearAffordance();
        return;
      }
      // A pasted image shows as `[Image #N]`, its file in Claude Code's temp
      // dir: the tag then previews and opens like a path to that file.
      const tag = imageTagAt(text, charIdx);
      // Claude Code breaks long lines itself, so a path may run onto the rows
      // around this one: probe each break above and below as an eaten space
      // or a cut word, and keep the longest path.
      const rowText = (r: number) => {
        const l = screen.lines[r];
        return l ? buildRowMapping(l).text : null;
      };
      const joins = wrappedRowJoins(rowText(row - 1), text, rowText(row + 1));
      // Skip the IPC when there's no path separator around the cursor.
      if (!tag && joins.length === 0) {
        clearAffordance();
        return;
      }
      const seq = ++probeSeq;
      const remote = isRemote(pane.id);
      const probe = () => {
        probeTimer = null;
        const resolved: Promise<{
          start: number;
          end: number;
          abs_path: string;
          more?: RowSpan[];
        } | null> = tag
          ? paneInvoke<string | null>(pane.id, "pasted_image_path", {
              paneId: pane.id,
              n: tag.n,
            }).then((p) =>
              p ? { start: tag.start, end: tag.end, abs_path: p } : null,
            )
          : Promise.all(
              joins.map((j) => {
                const own = j.rows.find((r) => r.delta === 0)!;
                return charIdx >= own.start && charIdx < own.end
                  ? paneInvoke<ResolvedPath | null>(
                      pane.id,
                      "resolve_path_in_pane",
                      {
                        line: j.text,
                        cwd: cwdRef.current,
                        click: charIdx + own.offset,
                        paneId: pane.id,
                      },
                    ).then((r) => r && { r, j })
                  : null;
              }),
            ).then((found) => {
              const best = found.reduce(
                (b, f) =>
                  f && (!b || f.r.end - f.r.start > b.r.end - b.r.start)
                    ? f
                    : b,
                null,
              );
              if (!best) return null;
              // Back to each row: the hovered row's part, then the rest of a
              // wrapped path on the rows around it.
              const { r, j } = best;
              let start = 0;
              let end = 0;
              const more: RowSpan[] = [];
              for (const seg of j.rows) {
                const s = Math.max(r.start - seg.offset, seg.start);
                const e = Math.min(r.end - seg.offset, seg.end);
                if (s >= e) continue;
                if (seg.delta === 0) {
                  start = s;
                  end = e;
                  continue;
                }
                const l = screen.lines[row + seg.delta];
                const m = l && buildRowMapping(l);
                const cols =
                  m && charRangeToCols(m.charToCol, m.charWidth, s, e);
                if (cols) more.push({ row: row + seg.delta, ...cols });
              }
              return { start, end, abs_path: r.abs_path, more };
            });
        void resolved
          .then((res) => {
            // Superseded by a newer move. The other machine's answer comes
            // late: the mouse may be on another cell by now (a URL's, which
            // bumps no `probeSeq`).
            const late = seq !== probeSeq || (remote && lastCell !== cellKey);
            if (late && !remote) return;
            const liveLine = screenRef.current?.lines[row];
            if (!liveLine || buildRowMapping(liveLine).text !== text) return; // row changed
            const cols =
              res && charRangeToCols(charToCol, charWidth, res.start, res.end);
            if (late) {
              // Kept when the mouse moved along the path it found: no new
              // round trip before the path shows and takes a click.
              const found =
                res && cols ? { row, ...cols, more: res.more ?? [] } : null;
              if (
                !lateProbeShows(
                  found,
                  hoveredUrlRef.current,
                  mouseRow,
                  mouseCol,
                )
              )
                return;
              cancelProbe();
              probeSeq++;
            }
            if (!res || !cols) {
              clearAffordance();
              return;
            }
            applyMatch(
              {
                kind: "path",
                absPath: res.abs_path,
                startCol: cols.startCol,
                endCol: cols.endCol,
                row,
              },
              res.more,
            );
          })
          .catch(() => {});
      };
      if (!remote) {
        probe();
        return;
      }
      // Off the path it showed: no stale highlight while the other machine
      // is asked.
      clearAffordance();
      probeTimer = window.setTimeout(probe, REMOTE_PROBE_DELAY_MS);
    };

    const onMove = (e: MouseEvent) => {
      // On the image preview: keep the hovered path; re-evaluate on leaving.
      if (imagePreviewElRef.current?.contains(e.target as Node)) {
        lastCell = "";
        return;
      }
      computeHover(e.clientX, e.clientY);
    };

    window.addEventListener("mousemove", onMove);
    return () => {
      window.removeEventListener("mousemove", onMove);
      cancelProbe();
      outer.style.cursor = "";
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return (
    <>
      <div
        ref={outerRef}
        tabIndex={0}
        data-pane-id={pane.id}
        onFocus={() => {
          focusedRef.current = true;
          rendererRef.current?.set_focused(true);
          if (!isActive) onActivate();
        }}
        onBlur={() => {
          focusedRef.current = false;
          rendererRef.current?.set_focused(false);
        }}
        onKeyDown={onKeyDown}
        onMouseDown={onMouseDown}
        onContextMenu={(e) => {
          e.preventDefault();
          // Mouse-mode: onMouseDown already encoded the right-click — swallow the
          // panel menu unless Shift bypass is held.
          if (mouseModeActive(screen) && !e.shiftKey) {
            return;
          }
          if (!isActive) onActivate();
          onContextMenu(e.clientX, e.clientY);
        }}
        style={{
          backgroundColor: palette.bg,
          outline: "none",
          padding: 20,
        }}
        className="relative h-full w-full overflow-hidden"
      >
        <div ref={wrapperRef} className="relative h-full w-full">
          <canvas ref={canvasRef} className="block h-full w-full" />
          {showMessageFrames && (
            <MessageBorderOverlay screen={screen} font={font} />
          )}
          <ScrollbarOverlay
            screen={screen}
            visible={scrollbarVisible}
            fg={palette.fg}
          />
          {searchOpen && (
            <SearchOverlay
              query={searchQuery}
              onChange={setSearchQuery}
              hitCount={searchHitCount}
              currentIdx={searchCurrent1}
              onNext={() => gotoHit(currentHitIdxRef.current + 1)}
              onPrev={() => gotoHit(currentHitIdxRef.current - 1)}
              onClose={() => {
                setSearchOpen(false);
                setSearchQuery("");
                allHitsRef.current = [];
                currentHitIdxRef.current = -1;
                setSearchHitCount(0);
                setSearchCurrent1(0);
                redraw();
                outerRef.current?.focus();
              }}
              palette={palette}
            />
          )}
        </div>
      </div>
      {imagePreview && (
        <ImageHoverPreview
          preview={imagePreview}
          elRef={imagePreviewElRef}
          onEnter={imagePreviewApi.keep}
          onOpen={(path) => void openImage(path)}
        />
      )}
      {/* Portaled out of the pane: its clicks must not reach the terminal's
        mouse handlers, nor its box be clipped by the pane. */}
      {lightbox &&
        createPortal(
          <Lightbox
            content={lightbox.content}
            gallery={lightbox.gallery}
            onClose={() => {
              setLightbox(null);
              outerRef.current?.focus();
            }}
          />,
          document.body,
        )}
    </>
  );
}

function SearchOverlay({
  query,
  onChange,
  hitCount,
  currentIdx,
  onNext,
  onPrev,
  onClose,
  palette,
}: {
  query: string;
  onChange: (q: string) => void;
  hitCount: number;
  /** 1-based; 0 means "no hit". */
  currentIdx: number;
  onNext: () => void;
  onPrev: () => void;
  onClose: () => void;
  palette: TerminalPalette;
}) {
  const inputRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    inputRef.current?.focus();
  }, []);
  const btnStyle: React.CSSProperties = {
    background: "transparent",
    border: "none",
    color: palette.fg,
    opacity: hitCount === 0 ? 0.25 : 0.6,
    cursor: hitCount === 0 ? "default" : "pointer",
    padding: "0 4px",
    fontSize: 14,
    lineHeight: 1,
  };
  return (
    <div
      style={{
        position: "absolute",
        top: 8,
        right: 16,
        display: "flex",
        alignItems: "center",
        gap: 4,
        padding: "6px 10px",
        backgroundColor: "rgba(20, 20, 22, 0.92)",
        border: `1px solid ${palette.fg}33`,
        borderRadius: 6,
        boxShadow: "0 4px 12px rgba(0,0,0,0.4)",
        color: palette.fg,
        fontFamily: "inherit",
        fontSize: 13,
        zIndex: 10,
      }}
      onClick={(e) => e.stopPropagation()}
    >
      <input
        ref={inputRef}
        value={query}
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Escape") {
            e.preventDefault();
            e.stopPropagation();
            onClose();
            return;
          }
          if (e.key === "Enter" || e.key === "F3") {
            e.preventDefault();
            e.stopPropagation();
            if (e.shiftKey) onPrev();
            else onNext();
            return;
          }
          // Stop other keys from reaching the terminal handler.
          e.stopPropagation();
        }}
        placeholder="Search…"
        autoComplete="off"
        spellCheck={false}
        style={{
          background: "transparent",
          border: "none",
          outline: "none",
          color: palette.fg,
          width: 160,
          fontFamily: "inherit",
        }}
      />
      <span
        style={{
          opacity: 0.6,
          minWidth: 56,
          textAlign: "right",
          fontVariantNumeric: "tabular-nums",
        }}
      >
        {query.length === 0
          ? ""
          : hitCount === 0
            ? "no match"
            : `${currentIdx} / ${hitCount}`}
      </span>
      <button
        onClick={onPrev}
        disabled={hitCount === 0}
        style={btnStyle}
        aria-label="Previous match"
      >
        ↑
      </button>
      <button
        onClick={onNext}
        disabled={hitCount === 0}
        style={btnStyle}
        aria-label="Next match"
      >
        ↓
      </button>
      <button
        onClick={onClose}
        style={{ ...btnStyle, opacity: 0.6, cursor: "pointer", fontSize: 16 }}
        aria-label="Close search"
      >
        ×
      </button>
    </div>
  );
}

function ScrollbarOverlay({
  screen,
  visible,
  fg,
}: {
  screen: RenderPayload | null;
  visible: boolean;
  fg: string;
}) {
  if (!screen || screen.scroll_max === 0) return null;
  const total = screen.scroll_max + screen.rows;
  const thumbHeightPct = Math.max(4, (screen.rows / total) * 100);
  const thumbTopPct =
    ((screen.scroll_max - screen.scroll_offset) / total) * 100;
  return (
    <div
      aria-hidden="true"
      style={{
        position: "absolute",
        top: 2,
        right: 2,
        bottom: 2,
        width: 6,
        opacity: visible ? 0.5 : 0,
        transition: "opacity 250ms ease-out",
        pointerEvents: "none",
      }}
    >
      <div
        style={{
          position: "absolute",
          left: 0,
          right: 0,
          top: `${thumbTopPct}%`,
          height: `${thumbHeightPct}%`,
          backgroundColor: fg,
          borderRadius: 3,
          minHeight: 12,
        }}
      />
    </div>
  );
}
