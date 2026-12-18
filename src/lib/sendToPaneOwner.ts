import { backendInvoke } from "@/lib/bridge";
import { localFileParts, rawBytes } from "@/lib/localFile";
import { isRemote, paneInvoke } from "@/lib/paneTransport";
import {
  failureNotices,
  nameOfPath,
  pathsPrompt,
  sendInOrder,
  sendingNotice,
  type UploadSource,
} from "@/lib/peerFiles";
import { isMacOS } from "@/lib/platform";
import { sendFileToPeer } from "@/lib/peerUpload";
import { localHost, otherHost } from "@/lib/remoteTabs";
import { refusedPathsNotice } from "@/lib/shellQuote";

/** Where the progress and the refusals are told (the app's toaster). */
export type Notify = (level: "info" | "error", message: string) => void;

/** The files at `paths` of this machine, to send under their own names,
 *  each read part after part as it goes. */
export function sourcesOfPaths(paths: readonly string[]): UploadSource[] {
  return paths.map((path) => ({
    name: nameOfPath(path),
    file: localFileParts(path),
  }));
}

/**
 * Sends `sources` to the machine that holds pane `paneId` (a pane of the
 * other machine), one after the other, and answers their paths there in
 * order. Says « Envoi vers … » while they go and what refused after; the
 * caller types or attaches the paths, if its pane is still there.
 */
export async function sendToPaneOwner(
  paneId: string,
  sources: readonly UploadSource[],
  notify: Notify,
): Promise<string[]> {
  if (sources.length === 0) return [];
  const owner = otherHost(localHost());
  notify("info", sendingNotice(owner));
  const { paths, failures } = await sendInOrder(sources, {
    send: (file, name) => sendFileToPeer(paneId, file, name),
  });
  for (const text of failureNotices(failures, owner, sources.length)) {
    notify("error", text);
  }
  return paths;
}

/** The image on this machine's clipboard as PNG, or null when it holds
 *  none. Read by the backend (`clipboard_image_png`, `media.rs`): the Mac's
 *  webview asks for a click, or refuses, before the page reads an image
 *  another app copied. */
export async function readClipboardImage(): Promise<Blob | null> {
  try {
    const bytes = rawBytes(await backendInvoke<unknown>("clipboard_image_png"));
    if (bytes && bytes.length > 0) {
      return new Blob([bytes], { type: "image/png" });
    }
  } catch {
    // Not the desktop window, or the clipboard busy: no image to send.
  }
  return null;
}

/** The clipboard's image as a file to send, or null. */
export async function clipboardImageSource(): Promise<UploadSource | null> {
  const blob = await readClipboardImage();
  return blob ? { name: "image.png", file: blob } : null;
}

/** Types `paths` (their place on the machine that holds the pane) into
 *  terminal `paneId`, quoted for its shell, nothing submitted. A path its
 *  shell cannot take is said, not typed. */
export function typePathsInPane(
  paneId: string,
  paths: readonly string[],
  notify: Notify,
): Promise<unknown> {
  const { text, refused } = pathsPrompt(paths, isRemote(paneId), isMacOS);
  const notice = refusedPathsNotice(refused);
  if (notice) notify("error", notice);
  if (!text) return Promise.resolve();
  return paneInvoke(paneId, "send_input", {
    sessionId: paneId,
    bytes: Array.from(new TextEncoder().encode(text)),
  });
}

/**
 * Alt+V on a terminal of the other machine, and the snipped region copied
 * from an artifact: this machine's clipboard image goes to the machine that
 * holds the pane and its path there is typed in, where Claude Code would
 * have pasted its own clipboard's. False when the clipboard holds no image
 * (nothing was said or sent); true once it did, sent or refused. The
 * caller gives the keyboard back, if it may (`refocusPaneElement`).
 */
export async function pasteClipboardImage(
  paneId: string,
  notify: Notify,
): Promise<boolean> {
  const source = await clipboardImageSource();
  if (!source) return false;
  const paths = await sendToPaneOwner(paneId, [source], notify);
  // The pane went meanwhile: nothing to type into.
  if (paths.length === 0 || !isRemote(paneId)) return true;
  await typePathsInPane(paneId, paths, notify).catch(() => {});
  return true;
}
