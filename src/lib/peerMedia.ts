import { createContext, useContext } from "react";
import { peerInvoke } from "@/lib/paneTransport";
import { currentPathPlatform, type PathPlatform } from "@/lib/paths";

/**
 * The images and videos of a chat of the other machine (lot 3a of « Égalité
 * pc1 / Mac », `docs/portage-mac.md`): their paths are that machine's
 * (`C:\…` on pc1, `/Users/…` on the Mac), recognised with its platform, and
 * their bytes read there through the peer link (`peer_media_read`, checked
 * by `src-tauri/src/media.rs`), one part at a time, into a blob of this page.
 */

/** Largest video read from the other machine: `PEER_VIDEO_MAX` in
 *  `src-tauri/src/media.rs`. It plays from memory here. */
export const PEER_VIDEO_MAX = 100 * 1024 * 1024;

/** Where the files a pane's chat names live. */
export interface PaneMedia {
  /** The platform its paths are written for. */
  platform: PathPlatform;
  /** The pane, when it runs on the other machine: its files are read there. */
  remoteId: string | null;
}

/** A pane of this machine. */
export const LOCAL_MEDIA: PaneMedia = {
  platform: currentPathPlatform,
  remoteId: null,
};

/** The platform of the other machine: pc1 is Windows, the Mac macOS. */
export function otherPlatform(platform: PathPlatform): PathPlatform {
  return platform === "mac" ? "windows" : "mac";
}

/** Where pane `paneId`'s files live, seen from a page on `here`. */
export function paneMediaOf(
  paneId: string,
  remote: boolean,
  here: PathPlatform = currentPathPlatform,
): PaneMedia {
  if (!remote) {
    return here === LOCAL_MEDIA.platform
      ? LOCAL_MEDIA
      : { platform: here, remoteId: null };
  }
  return { platform: otherPlatform(here), remoteId: paneId };
}

/** What a click on a file of the other machine says: it opens there only. */
export function elsewhereMessage(
  here: PathPlatform = currentPathPlatform,
): string {
  return here === "mac"
    ? "Ce fichier est sur pc1."
    : "Ce fichier est sur le Mac.";
}

/** What a click on an image of the other machine's terminal says when its
 *  bytes did not come (the link down, the file gone or too big). */
export function unreadableMessage(
  here: PathPlatform = currentPathPlatform,
): string {
  return here === "mac"
    ? "Image illisible depuis pc1."
    : "Image illisible depuis le Mac.";
}

/** The chat's pane, for the views that draw its files. A pane of this
 *  machine by default (the reading view, the sessions preview). */
export const PaneMediaContext = createContext<PaneMedia>(LOCAL_MEDIA);

export function usePaneMedia(): PaneMedia {
  return useContext(PaneMediaContext);
}

/** One part of a file, as `peer_media_read` answers. */
interface PeerChunk {
  total: number;
  offset: number;
  mime: string;
  /** Its bytes, in base64. */
  data: string;
}

/** A file of the other machine, held here as a blob. */
export interface PeerFile {
  url: string;
  size: number;
  mime: string;
}

/** What reading a file of the other machine gave: the file, or its size
 *  when past the limit asked (nothing more read). Null: no such file, not
 *  an image or video, or the link failed. */
export type PeerRead = PeerFile | { tooBig: number } | null;

/** Files kept at most, and their bytes: the oldest go first. */
const CACHE_MAX = 80;
const CACHE_BYTES = 256 * 1024 * 1024;
/** A failure (the link down, a file not written yet) is asked again after this. */
const MISS_KEPT_MS = 10_000;

/** Files read at once: the parts share the link with the keystrokes. */
const MAX_READS = 2;
/** Existence checks at once (a few bytes each, they never wait for a video). */
const MAX_EXISTS = 4;
/** A path found (or not) on the other machine is asked again after this. */
const EXISTS_KEPT_MS = 3 * 60_000;
/** Existence answers kept, the oldest dropped first. */
const EXISTS_MAX = 500;
/** URLs the cache revoked, to tell a decode that failed for that (kept short). */
const REVOKED_MAX = 500;

const cache = new Map<string, Promise<PeerFile | null>>();
const sizes = new Map<string, number>();
const inflight = new Map<string, Promise<PeerRead>>();
const revoked = new Set<string>();
const existence = new Map<string, Promise<boolean>>();

/** Runs tasks `max` at a time, the rest waiting in order. */
export function gate(max: number): <T>(task: () => Promise<T>) => Promise<T> {
  let running = 0;
  const waiting: (() => void)[] = [];
  return async <T>(task: () => Promise<T>): Promise<T> => {
    // A finishing task hands its slot straight to the next in line.
    if (running < max) running++;
    else await new Promise<void>((resolve) => waiting.push(resolve));
    try {
      return await task();
    } finally {
      const next = waiting.shift();
      if (next) next();
      else running--;
    }
  };
}

const readSlot = gate(MAX_READS);
const existsSlot = gate(MAX_EXISTS);

function decodeBase64(data: string): Uint8Array<ArrayBuffer> {
  const text = window.atob(data);
  const bytes = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i++) bytes[i] = text.charCodeAt(i);
  return bytes;
}

/**
 * Reads `path` of the other machine, by the pane `paneId` of its chat, part
 * after part (one call at a time per file, and two files at most at once:
 * the parts share the link with the keystrokes). Stops after the first part
 * when the file is bigger than `limit`.
 */
export function readPeerFile(
  paneId: string,
  path: string,
  limit: number,
): Promise<PeerRead> {
  return readSlot(() => readParts(paneId, path, limit));
}

async function readParts(
  paneId: string,
  path: string,
  limit: number,
): Promise<PeerRead> {
  const parts: Uint8Array<ArrayBuffer>[] = [];
  let offset = 0;
  let total = Infinity;
  let mime = "";
  try {
    while (offset < total) {
      const chunk = await peerInvoke<PeerChunk>("peer_media_read", {
        paneId,
        path,
        offset,
      });
      if (offset === 0) {
        total = chunk.total;
        mime = chunk.mime;
        if (total > limit) return { tooBig: total };
      }
      const bytes = decodeBase64(chunk.data);
      // The file shrank meanwhile: what came is all there is.
      if (bytes.length === 0) break;
      parts.push(bytes);
      offset += bytes.length;
    }
  } catch (err) {
    // The other machine refuses past its own cap (`PEER_VIDEO_MAX`,
    // `PEER_IMAGE_MAX` in `media.rs`) before sending a byte: too big, size
    // untold, not a file it cannot read.
    return refusedAsTooLarge(err) ? { tooBig: Infinity } : null;
  }
  const url = URL.createObjectURL(new Blob(parts, { type: mime }));
  return { url, size: offset, mime };
}

/** Whether a failed `peer_media_read` is the other machine's « file too
 *  large » (`PeerRefusal::TooLarge` in `media.rs`). */
function refusedAsTooLarge(err: unknown): boolean {
  return (
    (err instanceof Error ? err.message : String(err)) === "file too large"
  );
}

/** Drops the oldest files past the caps, the newest always kept. */
function trim(): void {
  let bytes = [...sizes.values()].reduce((a, b) => a + b, 0);
  while (cache.size > 1 && (cache.size > CACHE_MAX || bytes > CACHE_BYTES)) {
    const [oldestKey, oldest] = cache.entries().next().value!;
    cache.delete(oldestKey);
    bytes -= sizes.get(oldestKey) ?? 0;
    sizes.delete(oldestKey);
    void oldest.then((file) => {
      if (!file) return;
      URL.revokeObjectURL(file.url);
      revoked.add(file.url);
      if (revoked.size > REVOKED_MAX)
        revoked.delete(revoked.values().next().value as string);
    });
  }
}

/**
 * Whether the cache revoked `url` (a file pushed out by newer ones): a
 * decode that failed on it failed for that, and the file is worth reading
 * again, never a verdict on its bytes.
 */
export function wasPeerUrlRevoked(url: string): boolean {
  return revoked.has(url);
}

/**
 * `path` of the other machine as a blob URL, read once and kept (by bytes:
 * a few videos fill the cache). `limit`: a file bigger than that is not
 * read, and comes back as its size, never cached.
 */
export function fetchPeerFile(
  paneId: string,
  path: string,
  limit: number = PEER_VIDEO_MAX,
): Promise<PeerRead> {
  const cached = cache.get(path);
  if (cached) return cached;
  // One read of a file at a time: a thumbnail and its lightbox share it,
  // unless the one running stopped short of this call's limit.
  const running = inflight.get(path);
  if (running) {
    return running.then((read) =>
      read && "tooBig" in read && read.tooBig <= limit
        ? fetchPeerFile(paneId, path, limit)
        : read,
    );
  }
  const reading = readPeerFile(paneId, path, limit).then((read) => {
    inflight.delete(path);
    if (read && "tooBig" in read) return read;
    const kept = Promise.resolve(read);
    cache.set(path, kept);
    if (read) {
      sizes.set(path, read.size);
      trim();
    } else {
      window.setTimeout(() => {
        if (cache.get(path) === kept) cache.delete(path);
      }, MISS_KEPT_MS);
    }
    return read;
  });
  inflight.set(path, reading);
  return reading;
}

/** `fetchPeerFile`'s URL, null when it did not come (missing, too big). */
export function fetchPeerUrl(
  paneId: string,
  path: string,
  limit?: number,
): Promise<string | null> {
  return fetchPeerFile(paneId, path, limit).then((read) =>
    read && "url" in read ? read.url : null,
  );
}

/**
 * Whether `path` exists on the other machine (`peer_path_exists`, by the pane
 * `paneId` of its chat), kept a few minutes when found. Not found, or a failed
 * call (the link down, a machine that does not answer): `false`, asked again
 * after `MISS_KEPT_MS`, as a failed read.
 */
export function peerPathExists(paneId: string, path: string): Promise<boolean> {
  const key = `${paneId} ${path}`;
  const cached = existence.get(key);
  if (cached) return cached;
  const asked: Promise<boolean> = existsSlot(() =>
    peerInvoke<boolean>("peer_path_exists", { paneId, path }),
  ).then(
    (found) => found === true,
    () => false,
  );
  existence.set(key, asked);
  while (existence.size > EXISTS_MAX)
    existence.delete(existence.keys().next().value as string);
  void asked.then((found) => {
    window.setTimeout(
      () => {
        if (existence.get(key) === asked) existence.delete(key);
      },
      found ? EXISTS_KEPT_MS : MISS_KEPT_MS,
    );
  });
  return asked;
}

/** Test hook: forget every file read. */
export function _resetPeerMediaForTests(): void {
  cache.clear();
  sizes.clear();
  inflight.clear();
  revoked.clear();
  existence.clear();
}
