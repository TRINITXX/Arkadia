import { peerInvoke } from "@/lib/paneTransport";
import { gate } from "@/lib/peerMedia";

/**
 * A file of this machine put in a pane of the other machine (lot 3b of
 * « Égalité pc1 / Mac », `docs/portage-mac.md`): it is copied to the machine
 * that holds the pane through the peer link (`peer_upload`, checked and
 * written by `src-tauri/src/remote/upload.rs`), one part at a time, and its
 * path there is what goes into the pane.
 */

/** Largest file sent: `MAX_UPLOAD` in `src-tauri/src/remote/upload.rs`. */
export const PEER_UPLOAD_MAX = 200 * 1024 * 1024;

/** Bytes per part: `PEER_CHUNK` in `src-tauri/src/media.rs`. */
export const PEER_UPLOAD_PART = 1024 * 1024;

/** Files sent at once: every part shares the link with the keystrokes. */
const MAX_SENDS = 1;

/** Why a file did not reach the other machine. `tooBig`: past
 *  `PEER_UPLOAD_MAX`. `unreachable`: for now (any part already written
 *  there is dropped): the link is down, busy or slow, the Mac is locked, the other
 *  machine receives too many files at once or dropped this one after a
 *  pause. `refused`: the other machine said no (not one of its panes, a name
 *  it will not write, its disk). */
export type PeerUploadRefusal = "tooBig" | "unreachable" | "refused";

/** The file's path on the other machine, or why it is not there. */
export type PeerUpload = { path: string } | { refused: PeerUploadRefusal };

const sendSlot = gate(MAX_SENDS);

/** The link's own failures (`peer_link.rs`, `Side`, `peer_client.rs`),
 *  either machine's, and the other machine's passing refusals
 *  (`UploadRefusal` in `upload.rs`: `TooMany`, and `Unknown` for a file it
 *  dropped after `PEER_IDLE`): another try may go through. */
const UNREACHABLE =
  /is not connected|^(?:the Mac|pc1) left$|did not answer in time|is busy|too many calls waiting|replaced by a newer|the Mac is locked|too many files at once|no such upload/;

/** What a failed call means for the file. */
function refusalOf(err: unknown): PeerUploadRefusal {
  const text = err instanceof Error ? err.message : String(err);
  if (text === "file too large") return "tooBig";
  return UNREACHABLE.test(text) ? "unreachable" : "refused";
}

/** `bytes` in base64, as the link carries a part. */
function toBase64(bytes: Uint8Array): string {
  let text = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    text += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return window.btoa(text);
}

/** A file's own name: the last part of a path, as the other machine takes
 *  a name, never a folder. */
function baseName(name: string): string {
  return name.split(/[\\/]/).pop() ?? "";
}

/**
 * Sends `file` to the machine that holds pane `paneId`, under `name` (its
 * last part only), and answers its path there. One part at a time, one
 * file at a time for the whole page, the others waiting in order.
 */
export function sendFileToPeer(
  paneId: string,
  file: Blob,
  name: string,
): Promise<PeerUpload> {
  if (file.size > PEER_UPLOAD_MAX) {
    return Promise.resolve({ refused: "tooBig" });
  }
  const plain = baseName(name);
  if (!plain) return Promise.resolve({ refused: "refused" });
  return sendSlot(() => sendParts(paneId, file, plain));
}

async function sendParts(
  paneId: string,
  file: Blob,
  name: string,
): Promise<PeerUpload> {
  let uploadId: string | null = null;
  let offset = 0;
  try {
    for (;;) {
      const end = Math.min(offset + PEER_UPLOAD_PART, file.size);
      const bytes = new Uint8Array(await file.slice(offset, end).arrayBuffer());
      const last = end >= file.size;
      // The first part names the file, the next ones the id it got there.
      const target = uploadId === null ? { name } : { uploadId };
      const answer = await peerInvoke<unknown>("peer_upload", {
        paneId,
        ...target,
        offset,
        data: toBase64(bytes),
        last,
      });
      const got = (answer ?? {}) as { path?: unknown; uploadId?: unknown };
      if (last) {
        return typeof got.path === "string" && got.path
          ? { path: got.path }
          : { refused: "refused" };
      }
      if (typeof got.uploadId !== "string") return { refused: "refused" };
      uploadId = got.uploadId;
      offset = end;
    }
  } catch (err) {
    return { refused: refusalOf(err) };
  }
}
