import { messageCards } from "@/lib/chat/chatAttachments";
import { activityTools, type FoldedUnit } from "@/lib/chat/chatGroups";
import type { ChatItem } from "@/lib/chat/chatState";
import type { ImageRef } from "@/lib/imageRef";
import {
  imagePathKey,
  isImagePath,
  isVideoPath,
  resolveRelative,
  splitImagePaths,
} from "@/lib/imagePaths";
import {
  currentPathPlatform,
  isAbsoluteLocalPath,
  type PathPlatform,
} from "@/lib/paths";

/**
 * The chat's images: under each message a strip of what was pasted in it and
 * of the image files its text names, the user's or Claude's, the images
 * Claude reads; and all of them in reading order, which the lightbox's ←/→
 * walk.
 */

/** A pasted image has no file: the strip and the lightbox name it so. */
export function pastedName(n: number): string {
  return `Image collée ${n}`;
}

/** Image paths per message text, so a streamed reply re-reads only itself. */
const mentions = new WeakMap<
  ChatItem,
  { cwd: string | null; platform: PathPlatform; paths: string[] }
>();

/** A message's strip shows at most this many files it names. */
const MAX_NAMED = 12;

function mentionedPaths(
  item: ChatItem,
  cwd: string | null,
  platform: PathPlatform,
): string[] {
  if (item.kind !== "text") return [];
  const cached = mentions.get(item);
  if (cached && cached.cwd === cwd && cached.platform === platform) {
    return cached.paths;
  }
  // As the markdown marks them: a path under a folder with a space
  // (`…\Claude Desktop\x.png`) is one mention, not also a relative one.
  const seen = new Set<string>();
  const paths: string[] = [];
  for (const { path } of splitImagePaths(item.text, cwd, platform)) {
    if (!path || seen.has(imagePathKey(path))) continue;
    seen.add(imagePathKey(path));
    if (paths.push(path) >= MAX_NAMED) break;
  }
  mentions.set(item, { cwd, platform, paths });
  return paths;
}

/** A user message as its frame shows it (`messageCards`), by item. */
const userViews = new WeakMap<
  ChatItem,
  { cwd: string | null; platform: PathPlatform; view: UserMessageView }
>();

export interface UserMessageView {
  /** The text left once the attached files are cards. */
  text: string;
  /** The files it attaches or quotes. */
  paths: string[];
  /** The image and video files its prose names, left in the text: only
   *  those found get a thumbnail (a match can run over words). */
  named: string[];
}

/**
 * The user's message without its attached files (`messageCards`), the
 * cards' paths, and the images its prose names.
 */
export function userMessageView(
  item: ChatItem,
  cwd: string | null,
  platform: PathPlatform = currentPathPlatform,
): UserMessageView {
  if (item.kind !== "user") return { text: "", paths: [], named: [] };
  const cached = userViews.get(item);
  if (cached && cached.cwd === cwd && cached.platform === platform) {
    return cached.view;
  }
  const cards = messageCards(item.text, platform);
  const seen = new Set(cards.paths.map(imagePathKey));
  const named: string[] = [];
  for (const { path } of splitImagePaths(cards.text, cwd, platform)) {
    if (!path || seen.has(imagePathKey(path))) continue;
    seen.add(imagePathKey(path));
    if (named.push(path) >= MAX_NAMED) break;
  }
  const view = { text: cards.text, paths: cards.paths, named };
  userViews.set(item, { cwd, platform, view });
  return view;
}

/** A fenced code block, to its closing fence or the text's end. */
const FENCE_RE =
  /^ {0,3}(`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:^ {0,3}\1[^\n]*$|(?![\s\S]))/gm;
/** Inline code on one line. */
const INLINE_CODE_RE = /`([^`\n]+)`/g;
/** A link's or an image's target: `](…)`, `](<…>)`. */
const LINK_TARGET_RE = /\]\((?:<[^>\n]*>|[^)\n]*)\)/g;

/**
 * The images (by `imagePathKey`) the chat's markdown draws as minis in
 * place of their paths (`MarkdownContent`, `inlineImages` off): those of its
 * prose, and an inline code that is a path alone. A path in a code block, in
 * a code among other words or in a link's target stays text: the strip
 * shows it.
 */
export function drawnImageKeys(
  markdown: string,
  cwd: string | null,
  platform: PathPlatform = currentPathPlatform,
): Set<string> {
  const keys = new Set<string>();
  const add = (text: string, alone = false) => {
    const segments = splitImagePaths(text, cwd, platform);
    if (alone && !(segments.length === 1 && segments[0].path)) return;
    for (const { path } of segments) {
      if (path && !isVideoPath(path, platform)) keys.add(imagePathKey(path));
    }
  };
  add(
    markdown
      .replace(FENCE_RE, "\n")
      .replace(INLINE_CODE_RE, (_, code: string) => {
        add(code, true);
        return " ";
      })
      .replace(LINK_TARGET_RE, "]"),
  );
  return keys;
}

/**
 * A message's strip once its text is drawn: its videos, and the images its
 * sentences don't show as minis (`drawnImageKeys`, the user's ask of
 * 01/11/2026). The lightbox still walks them all.
 */
export function stripRefs(
  refs: ImageRef[],
  drawn: Set<string>,
  platform: PathPlatform = currentPathPlatform,
): ImageRef[] {
  return refs.filter(
    (ref) =>
      !!ref.url ||
      isVideoPath(ref.path, platform) ||
      !drawn.has(imagePathKey(ref.path)),
  );
}

/** The image a `Read` call reads, if it is one. */
export function readImagePath(
  item: ChatItem,
  platform: PathPlatform = currentPathPlatform,
): string | null {
  if (item.kind !== "tool" || item.name !== "Read") return null;
  const path = item.input.file_path;
  return typeof path === "string" && isImagePath(path, platform) ? path : null;
}

/** A screenshot tool that saves a file: Playwright's, Chrome DevTools'. */
const SHOT_TOOL_RE = /(?:^|__)(?:browser_)?take_screenshot$/;

/**
 * The image a call looks at or makes: the one a `Read` reads, the file a
 * screenshot tool saves (named in its input, else in its result). A name
 * without a drive (a root, on the Mac) is the working folder's.
 */
export function toolImagePath(
  item: ChatItem,
  cwd: string | null,
  platform: PathPlatform = currentPathPlatform,
): string | null {
  const read = readImagePath(item, platform);
  if (read || item.kind !== "tool" || !SHOT_TOOL_RE.test(item.name))
    return read;
  if (item.result?.isError) return null;
  const named = [item.input.filename, item.input.filePath].find(
    (v): v is string => typeof v === "string" && v.trim() !== "",
  );
  if (named) {
    const path = isAbsoluteLocalPath(named, platform)
      ? named
      : cwd && resolveRelative(cwd, named, platform);
    return path && isImagePath(path, platform) ? path : null;
  }
  const saved = splitImagePaths(item.result?.text ?? "", cwd, platform).find(
    (s) => s.path && isImagePath(s.path, platform),
  );
  return saved?.path ?? null;
}

/** The images the tools behind a wrench look at or make (`placeWork`). */
export function workImagePaths(
  units: FoldedUnit[],
  cwd: string | null,
  platform: PathPlatform = currentPathPlatform,
): string[] {
  return lineImagePaths(activityTools(units), (t) =>
    toolImagePath(t, cwd, platform),
  );
}

/** A message's strip, then the images of its tools it doesn't hold yet. */
export function withToolImages(refs: ImageRef[], paths: string[]): ImageRef[] {
  const held = new Set(
    refs.filter((r) => !r.url).map((r) => imagePathKey(r.path)),
  );
  const more = paths.filter((p) => !held.has(imagePathKey(p)));
  return more.length > 0 ? [...refs, ...more.map((path) => ({ path }))] : refs;
}

/** A line shows at most this many images. */
const MAX_LINE_IMAGES = 4;

/** The latest images of these calls (`pathOf`), each once, in their order. */
export function lineImagePaths(
  tools: readonly ChatItem[],
  pathOf: (tool: ChatItem) => string | null,
): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (let i = tools.length - 1; i >= 0; i--) {
    const path = pathOf(tools[i]);
    if (!path || seen.has(imagePathKey(path))) continue;
    seen.add(imagePathKey(path));
    if (out.unshift(path) >= MAX_LINE_IMAGES) break;
  }
  return out;
}

export interface ChatGallery {
  /** Every image once, in reading order. */
  all: ImageRef[];
  /** Each message's strip, by item id: pasted first, then the paths named. */
  byItem: Map<string, ImageRef[]>;
}

export function chatGallery(
  items: ChatItem[],
  cwd: string | null,
  platform: PathPlatform = currentPathPlatform,
): ChatGallery {
  const all: ImageRef[] = [];
  const byItem = new Map<string, ImageRef[]>();
  const seen = new Set<string>();
  let pasted = 0;
  for (const item of items) {
    const refs: ImageRef[] = [];
    if (item.kind === "user") {
      // Counted even when dropped from memory: names stay put as images go.
      const kept = item.pasted ?? [];
      const firstKept = pasted + item.images - kept.length;
      kept.forEach((url, i) =>
        refs.push({ path: pastedName(firstKept + i + 1), url }),
      );
      pasted += item.images;
      // Its cards: the images and videos among them.
      const view = userMessageView(item, cwd, platform);
      for (const path of [...view.paths, ...view.named]) {
        if (isImagePath(path, platform) || isVideoPath(path, platform)) {
          refs.push({ path });
        }
      }
    }
    for (const path of mentionedPaths(item, cwd, platform)) {
      refs.push({ path });
    }
    // An image a tool looks at or makes: the lightbox's ←/→ walk it too.
    const shown = toolImagePath(item, cwd, platform);
    if (shown) refs.push({ path: shown });
    if (refs.length === 0) continue;
    byItem.set(item.id, refs);
    for (const ref of refs) {
      const key = imagePathKey(ref.path);
      if (seen.has(key)) continue;
      seen.add(key);
      all.push(ref);
    }
  }
  return { all, byItem };
}
