import type { ChatDraft, DraftFile, DraftImage } from "@/lib/chat/chatDrafts";
import { imagePathKey } from "@/lib/imagePaths";
import {
  basename,
  currentPathPlatform,
  pathStartSource,
  type PathPlatform,
} from "@/lib/paths";
import { foldPastes, renumberPastes } from "@/lib/chat/chatPastes";

/**
 * Files attached to a chat message by their path: cards above the input
 * (picker, drag & drop, a pasted path), sent as the text's last line, each
 * path quoted as the terminal types it (Claude Code reads files from paths).
 * The user's frame shows them as cards again, never as text.
 */

/** Characters Windows forbids in a name, `:` past the drive letter included
 *  (a Mac's names are held to the same, for want of a looser rule). */
const PATH_BODY = String.raw`[^"<>|?*:\r\n]*`;

/** The patterns of one platform's absolute paths (`@/lib/paths`), built once. */
interface AttachmentPatterns {
  /** An absolute path, whole. */
  abs: RegExp;
  /** An absolute path in double quotes, anywhere in a text. */
  quoted: RegExp;
  /** A line made of quoted paths only. */
  quotedLine: RegExp;
  /** A bare path alone on its line, as an attachment: it ends with a file's
   *  extension, so prose after a path (« …130956.png le menu déborde ») keeps
   *  the line as text. */
  bareLine: RegExp;
}

const patternCache = new Map<PathPlatform, AttachmentPatterns>();

function patternsFor(platform: PathPlatform): AttachmentPatterns {
  const cached = patternCache.get(platform);
  if (cached) return cached;
  const start = pathStartSource(platform);
  const made: AttachmentPatterns = {
    abs: new RegExp(String.raw`^${start}${PATH_BODY}$`, "u"),
    quoted: new RegExp(String.raw`"(${start}${PATH_BODY})"`, "gu"),
    quotedLine: new RegExp(String.raw`^(?:"${start}${PATH_BODY}"\s*)+$`, "u"),
    bareLine: new RegExp(
      String.raw`^${start}${PATH_BODY}\.[A-Za-z0-9]{1,8}$`,
      "u",
    ),
  };
  patternCache.set(platform, made);
  return made;
}
/** A code fence's opening or closing line. */
const FENCE_RE = /^\s*(?:```|~~~)/;

/** A pasted text of more paths than this is no attachment. */
const MAX_PASTED_PATHS = 50;

let nextId = 0;

/** The name a card shows: the path's last part (a folder's, too). */
export function fileName(
  path: string,
  platform: PathPlatform = currentPathPlatform,
): string {
  return basename(path, platform);
}

/** `paths` deduped (case and slash style ignored), first spelling kept. */
function dedupe(paths: string[]): string[] {
  const seen = new Set<string>();
  return paths.filter((p) => {
    const key = imagePathKey(p);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** What the message says to Claude: the text, then the attached paths. */
export function withAttachedPaths(text: string, paths: string[]): string {
  if (paths.length === 0) return text;
  const line = paths.map((p) => `"${p}"`).join(" ");
  return text ? `${text}\n\n${line}` : line;
}

function quotedIn(line: string, platform: PathPlatform): string[] {
  return [...line.matchAll(patternsFor(platform).quoted)].map((m) => m[1]);
}

/** The paths an attachment line is made of (quoted paths alone, or one
 *  bare file path alone), or null for any other line. */
function attachedIn(line: string, platform: PathPlatform): string[] | null {
  const { quotedLine, bareLine } = patternsFor(platform);
  const bare = line.trim();
  if (bare && quotedLine.test(bare)) return quotedIn(bare, platform);
  return bareLine.test(bare) ? [bare] : null;
}

/** `text`'s lines, each told whether it sits in a code block (its fences
 *  included): a path there is code, never an attachment. */
function linesOf(text: string): { line: string; code: boolean }[] {
  let fenced = false;
  return text.split(/\r?\n/).map((line) => {
    if (FENCE_RE.test(line)) {
      fenced = !fenced;
      return { line, code: true };
    }
    return { line, code: fenced };
  });
}

/** `line` with `edit` applied outside its `code spans`. */
function outsideCode(line: string, edit: (part: string) => string): string {
  return line
    .split(/(`[^`]*`)/)
    .map((part, i) => (i % 2 === 1 ? part : edit(part)))
    .join("");
}

/** Lines joined back, the gaps left by removed ones closed. */
function tidy(lines: string[]): string {
  return lines
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/**
 * A message's text without its attachment lines, and those paths. What the
 * input gets back: a path quoted inside a sentence stays where it was typed.
 */
export function splitAttachedLines(
  text: string,
  platform: PathPlatform = currentPathPlatform,
): {
  text: string;
  paths: string[];
} {
  const paths: string[] = [];
  const kept: string[] = [];
  for (const { line, code } of linesOf(text)) {
    const attached = code ? null : attachedIn(line, platform);
    if (attached) paths.push(...attached);
    else kept.push(line);
  }
  return { text: tidy(kept), paths: dedupe(paths) };
}

/**
 * A user message as its frame shows it: every file it attaches or quotes
 * as a card, in reading order. A path quoted inside a sentence leaves its
 * file name there, so the sentence still reads.
 */
export function messageCards(
  text: string,
  platform: PathPlatform = currentPathPlatform,
): { text: string; paths: string[] } {
  const paths: string[] = [];
  const kept: string[] = [];
  for (const { line, code } of linesOf(text)) {
    if (code) {
      kept.push(line);
      continue;
    }
    const attached = attachedIn(line, platform);
    if (attached) {
      paths.push(...attached);
      continue;
    }
    kept.push(
      outsideCode(line, (part) =>
        part.replace(patternsFor(platform).quoted, (_, path: string) => {
          paths.push(path);
          return `\`${fileName(path, platform)}\``;
        }),
      ),
    );
  }
  return { text: tidy(kept), paths: dedupe(paths) };
}

/**
 * The paths a pasted text is made of, or null when it holds anything else:
 * quoted paths (Explorer's « Copier en tant que chemin d'accès »), or one
 * bare path per line. Whether they exist is the caller's to check.
 */
export function pastedPaths(
  text: string,
  platform: PathPlatform = currentPathPlatform,
): string[] | null {
  const { quotedLine, abs } = patternsFor(platform);
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length === 0) return null;
  const paths: string[] = [];
  for (const line of lines) {
    if (quotedLine.test(line)) paths.push(...quotedIn(line, platform));
    else if (abs.test(line)) paths.push(line);
    else return null;
  }
  return paths.length <= MAX_PASTED_PATHS ? dedupe(paths) : null;
}

/** A path as a card of the input. */
export function draftFile(path: string): DraftFile {
  nextId += 1;
  return { id: `file:${nextId}`, path };
}

/** The draft with `paths` attached after its files, none twice. */
export function attachPaths(draft: ChatDraft, paths: string[]): ChatDraft {
  const files = draft.files ?? [];
  const known = new Set(files.map((f) => imagePathKey(f.path)));
  const added = dedupe(paths).filter((p) => !known.has(imagePathKey(p)));
  if (added.length === 0) return draft;
  return { ...draft, files: [...files, ...added.map(draftFile)] };
}

/** A pasted image kept as a data URL, back as an image of the input. */
function draftImage(url: string, n: number, label: number): DraftImage | null {
  const m = /^data:([^;,]+);base64,(.*)$/s.exec(url);
  if (!m) return null;
  nextId += 1;
  // Numbered as sent: its « [Image #n] » in the text names it again.
  return {
    id: `back:${nextId}:${n}`,
    url,
    mediaType: m[1],
    data: m[2],
    n: label,
  };
}

const IMAGE_TAG = /\[Image #(\d+)\]/g;

/** The image numbers a text's tags give, in order, once each. */
const imageTags = (text: string) => [
  ...new Set([...text.matchAll(IMAGE_TAG)].map((m) => Number(m[1]))),
];

/**
 * A sent message as a draft again: its text, its attachment lines as cards,
 * the pasted images the chat still keeps (`ChatItem.pasted`), and its
 * pasted texts as tags (`ChatItem.pastes`, `foldPastes`).
 */
export function messageDraft(
  text: string,
  pasted: string[] = [],
  pastes: readonly string[] = [],
): ChatDraft {
  const split = splitAttachedLines(text);
  // The numbers its text gives them, in order (« [Image #2] [Image #3] »
  // once #1 was removed); else 1, 2, …
  const named = imageTags(split.text);
  const folded = foldPastes(split.text, pastes);
  return {
    text: folded.text,
    images: pasted
      .map((url, i) => draftImage(url, i, named[i] ?? i + 1))
      .filter((img): img is DraftImage => img !== null),
    files: split.paths.map(draftFile),
    ...(folded.pastes.length > 0 ? { pastes: folded.pastes } : {}),
  };
}

/** `back` put into the input before what it holds now, one line apart. */
export function mergeDrafts(back: ChatDraft, now: ChatDraft): ChatDraft {
  // The input's images numbered after those coming back, their tags with
  // them: never two « [Image #1] ».
  const after = Math.max(
    0,
    ...back.images.map((img) => img.n ?? 0),
    ...imageTags(back.text),
  );
  const nowText = after
    ? now.text.replace(
        IMAGE_TAG,
        (_, d: string) => `[Image #${Number(d) + after}]`,
      )
    : now.text;
  // The pasted texts coming back numbered after the input's: its own keep
  // their numbers, a tag the user broke there still said at sending.
  const nowPastes = now.pastes ?? [];
  const backPastes = renumberPastes(
    back.text,
    back.pastes ?? [],
    Math.max(0, ...nowPastes.map((p) => p.id)),
  );
  const pastes = [...backPastes.pastes, ...nowPastes];
  const backText = backPastes.text;
  const text =
    backText && nowText ? `${backText}\n${nowText}` : backText || nowText;
  return attachPaths(
    {
      text,
      images: [
        ...back.images,
        ...now.images.map((img) =>
          img.n && after ? { ...img, n: img.n + after } : img,
        ),
      ],
      files: back.files,
      // Both drafts' pasted texts: their tags stay in the text.
      ...(pastes.length > 0 ? { pastes } : {}),
    },
    (now.files ?? []).map((f) => f.path),
  );
}
