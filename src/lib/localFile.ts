import { backendInvoke } from "@/lib/bridge";
import type { FilePart, FileParts, PartRefusal } from "@/lib/peerUpload";

/**
 * A file of this machine, to send to a pane of the other machine
 * (`peerFiles.ts`). Any regular file, read part after part by the backend
 * (`local_file_part`, `src-tauri/src/media.rs`: the desktop window only, a
 * local path only, 1 Mio a part, 200 Mio at most), each part sent before
 * the next is read (`sendFileToPeer`): never held whole.
 */

/** Bytes of the file's size before a part's bytes (`LOCAL_PART_HEADER`). */
const HEADER = 8;

/** What a refusal of `local_file_part` (its code) means here. */
function refusalOf(error: unknown): PartRefusal {
  if (error === "folder") return "folder";
  if (error === "tooBig") return "tooBig";
  return "unreadable";
}

/** A command's raw answer (`tauri::ipc::Response`) as bytes: an
 *  `ArrayBuffer` over Tauri's IPC protocol, a plain number array once the
 *  window fell back to postMessage (`imageUrlCache.ts`). Null for anything
 *  else. */
export function rawBytes(data: unknown): Uint8Array<ArrayBuffer> | null {
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (ArrayBuffer.isView(data)) {
    return Uint8Array.from(
      new Uint8Array(data.buffer, data.byteOffset, data.byteLength),
    );
  }
  if (Array.isArray(data)) return Uint8Array.from(data as number[]);
  return null;
}

/** One answer of `local_file_part`: the size (8 bytes, big-endian), then
 *  the part's bytes. Null when it is not that. */
export function partOfAnswer(data: unknown): FilePart | null {
  const raw = rawBytes(data);
  if (!raw || raw.length < HEADER) return null;
  const view = new DataView(raw.buffer, raw.byteOffset, HEADER);
  const total = Number(view.getBigUint64(0));
  if (!Number.isSafeInteger(total)) return null;
  return { total, bytes: raw.subarray(HEADER) };
}

/** The part of `path` from `offset`, or why it is not there. */
export async function readLocalPart(
  path: string,
  offset: number,
): Promise<FilePart | { refused: PartRefusal }> {
  let data: unknown;
  try {
    data = await backendInvoke<unknown>("local_file_part", { path, offset });
  } catch (e) {
    return { refused: refusalOf(e) };
  }
  return partOfAnswer(data) ?? { refused: "unreadable" };
}

/** The file at `path` of this machine, as parts to send. */
export function localFileParts(path: string): FileParts {
  return { read: (offset) => readLocalPart(path, offset) };
}
