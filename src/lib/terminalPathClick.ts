import { isImagePath, isVideoPath } from "@/lib/imagePaths";
import type { PaneMedia } from "@/lib/peerMedia";

/**
 * What a click on a path a terminal found does: `view` shows an image or a
 * video in the lightbox, `open` hands any other file to this machine's own
 * app, `elsewhere` says the file is on the other machine (a pane of the
 * other machine: its files open there only, never with this one's app).
 */
export type TerminalPathClick = "view" | "open" | "elsewhere";

/**
 * The click on `path`, a path of the pane whose files `media` places (its
 * platform recognises the image or video). `modifier`: Ctrl+click, Cmd+click
 * on macOS (`altClick`), which keeps the system's own viewer for a local
 * image.
 */
export function terminalPathClick(
  path: string,
  media: PaneMedia,
  modifier: boolean,
): TerminalPathClick {
  if (!modifier && isViewablePath(path, media)) return "view";
  return media.remoteId ? "elsewhere" : "open";
}

/** Whether `path` is an image or a video of the pane `media` places. */
export function isViewablePath(path: string, media: PaneMedia): boolean {
  return isImagePath(path, media.platform) || isVideoPath(path, media.platform);
}

/**
 * How long the mouse rests on a cell of a pane of the other machine before
 * its path is looked for there: each look is a call over the peer link, and
 * sweeping the mouse across a line must not send one per cell.
 */
export const REMOTE_PROBE_DELAY_MS = 150;

/** Cells of one row, `endCol` exclusive. */
export interface RowSpan {
  row: number;
  startCol: number;
  endCol: number;
}

/** A link's cells in a terminal: its row, and the rest of a path wrapped
 *  onto the rows around it (`more`). */
export interface LinkCells extends RowSpan {
  more: RowSpan[];
}

/** True when `(col, row)` is on the link, any of its rows. */
export function hoverCovers(h: LinkCells, row: number, col: number): boolean {
  return [h, ...h.more].some(
    (s) => s.row === row && col >= s.startCol && col < s.endCol,
  );
}

/**
 * Whether the other machine's answer for a cell the mouse has left since
 * still shows: when the path it `found` runs under the mouse's cell
 * (`row`, `col`), the mouse having moved along it meanwhile, and what is
 * `shown` there does not already. Dropped, the path showed only once the
 * mouse rested again, plus a round trip, and a click before that opened
 * nothing.
 */
export function lateProbeShows(
  found: LinkCells | null,
  shown: LinkCells | null,
  row: number,
  col: number,
): boolean {
  if (!found || !hoverCovers(found, row, col)) return false;
  return !shown || !hoverCovers(shown, row, col);
}
