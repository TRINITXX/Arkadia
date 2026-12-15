/**
 * Files of the Mac sent to pc1 (`/upload`, `remote/upload.rs`): a file
 * dropped or pasted on the page lands on pc1, where the sessions run, and its
 * path there goes where the desktop puts a dropped file's own (`App`'s drag &
 * drop): a chat's cards, a terminal's prompt in quotes.
 */

import type { PaneShell } from "@/lib/shellQuote";

/** The shell of a pc1 pane the page types a path into: pc1's snapshot does
 *  not say which panes run on the Mac, so pwsh's rule, which no name escapes
 *  in zsh either (`shellQuote`). */
export const CLIENT_SHELL: PaneShell = "pwsh";

/** What an upload needs of `fetch` (a stand-in in the tests). */
export type Fetcher = (url: string, init: RequestInit) => Promise<Response>;

/** pc1's answer to an upload. */
interface UploadReply {
  path?: unknown;
}

/** pc1's limit (`upload::MAX_UPLOAD`): checked before sending, as a fetch
 *  streams the whole body before reading pc1's 413, and a browser may then
 *  report the closed connection instead. */
export const MAX_UPLOAD = 200 * 1024 * 1024;

/** pc1's path of `file`, sent to it. Throws a message for the notice. */
export async function uploadFile(
  file: File,
  fetcher: Fetcher = (url, init) => window.fetch(url, init),
): Promise<string> {
  if (file.size > MAX_UPLOAD) throw tooBig(file);
  let res: Response;
  try {
    res = await fetcher(`/upload?name=${encodeURIComponent(file.name)}`, {
      method: "POST",
      body: file,
    });
  } catch {
    throw new Error(`Envoi de ${file.name} impossible : pc1 ne répond pas`);
  }
  if (res.status === 413) throw tooBig(file);
  if (!res.ok)
    throw new Error(`Envoi de ${file.name} refusé par pc1 (${res.status})`);
  const reply = (await res.json().catch(() => ({}))) as UploadReply;
  if (typeof reply.path !== "string" || !reply.path)
    throw new Error(`Envoi de ${file.name} : réponse de pc1 illisible`);
  return reply.path;
}

function tooBig(file: File): Error {
  return new Error(`${file.name} est trop gros pour être envoyé à pc1`);
}

/** What an upload of several files came to. */
export interface Uploaded {
  /** pc1's paths of the files it took, in their order. */
  paths: string[];
  /** Why each other one did not reach it, for the notice. */
  failures: string[];
}

/**
 * `files` sent to pc1 one after the other (a few videos at once would hold
 * pc1's disk and the Mac's link together): one refused leaves the others in.
 */
export async function uploadFiles(
  files: readonly File[],
  fetcher?: Fetcher,
): Promise<Uploaded> {
  const settled: PromiseSettledResult<string>[] = [];
  for (const file of files) {
    const [result] = await Promise.allSettled([uploadFile(file, fetcher)]);
    settled.push(result);
  }
  return {
    paths: settled.flatMap((r) => (r.status === "fulfilled" ? [r.value] : [])),
    failures: settled.flatMap((r) =>
      r.status === "rejected" ? [messageOf(r.reason)] : [],
    ),
  };
}

/** The notice for the files pc1 did not take, in one line (the page shows
 *  one notice at a time), or null when it took them all. */
export function failuresNotice(failures: readonly string[]): string | null {
  return failures.length > 0 ? failures.join(" ; ") : null;
}

/** An error's text, for the notice. */
export function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** The files a drag or a paste carries (no folder: it has no bytes). */
export function filesOf(data: DataTransfer | null): File[] {
  if (!data) return [];
  const items = [...data.items].filter((i) => i.kind === "file");
  if (items.length === 0) return [...data.files];
  return items.flatMap((item) => {
    const entry = item.webkitGetAsEntry?.();
    if (entry?.isDirectory) return [];
    const file = item.getAsFile();
    return file ? [file] : [];
  });
}

/** Whether a drag carries files (its `types`, all a `dragover` can read). */
export function carriesFiles(data: DataTransfer | null): boolean {
  return !!data && [...data.types].includes("Files");
}

/**
 * Whether a drag over `target` lands in a field that takes dropped text
 * (input, textarea, editable element). Anywhere else a dropped link or text is
 * refused: the browser would otherwise open it in place of pc1's page.
 */
export function landsInField(target: EventTarget | null): boolean {
  const el = target as { closest?: (selector: string) => unknown } | null;
  return (
    typeof el?.closest === "function" &&
    el.closest(
      "input, textarea, [contenteditable]:not([contenteditable='false'])",
    ) !== null
  );
}

/**
 * The pane under (`x`, `y`) in CSS pixels, as `App`'s drop finds it: the
 * first `[data-pane-id]` whose box holds the point.
 */
export function paneAt(
  x: number,
  y: number,
  root: ParentNode = document,
): { paneId: string; el: HTMLElement } | null {
  for (const el of root.querySelectorAll<HTMLElement>("[data-pane-id]")) {
    const r = el.getBoundingClientRect();
    if (x >= r.left && x <= r.right && y >= r.top && y <= r.bottom) {
      const paneId = el.dataset.paneId;
      if (paneId) return { paneId, el };
    }
  }
  return null;
}

/**
 * The char index (Unicode scalar, as Rust's `chars` counts it for
 * `resolve_path_in_pane`) of the UTF-16 `offset` in `text`.
 */
export function charIndex(text: string, offset: number): number {
  return [...text.slice(0, offset)].length;
}
