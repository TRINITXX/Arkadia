// Detection of on-disk image paths mentioned in conversation text, so the
// modern view can try to render them inline. Absolute paths of the platform
// (Windows drive paths, or macOS ones under a known root or `~/`): tool inputs
// are near-always absolute; relative would need cwd plumbing. Every function
// takes the platform last, defaulting to the page's own (`@/lib/paths`).
// Videos count as images here: they show as a still of themselves and the
// lightbox plays them (`isVideoPath` tells them apart).

import {
  currentPathPlatform,
  isAbsoluteLocalPath,
  pathNameCharSource,
  pathSlashSource,
  pathSeparator,
  pathStartSource,
  type PathPlatform,
} from "@/lib/paths";

const IMAGE_EXT_RE = /\.(?:png|jpe?g|gif|webp|bmp)$/i;
/** Mirrors `video_mime` in `src-tauri/src/media.rs`. Never `.ts`: TypeScript. */
const VIDEO_EXT_RE = /\.(?:mp4|m4v|mov|webm|mkv|avi|wmv|flv|mpe?g|ogv|3gp)$/i;

const MEDIA_EXTS =
  "png|jpe?g|gif|webp|bmp|mp4|m4v|mov|webm|mkv|avi|wmv|flv|mpe?g|ogv|3gp";

/**
 * The patterns of one platform's absolute paths (all `u` ones), built once.
 * Name characters and starts come from `@/lib/paths`.
 *
 * - `img`: paths ending in an image or video extension, both slash styles on
 *   Windows. Spaces are allowed (`…\Claude Desktop\…` is a real project
 *   root): the match is lazy from the start to the first extension, and `:`
 *   can only follow a Windows drive letter, so two paths on one line never
 *   merge. An extension that goes on (`demo.mp4.png`, `clip.mov-frames\1.png`)
 *   is not the end. A prose false positive (`C:\dir then shot.png`) just
 *   fails its probe silently.
 * - `file`: paths to any file: lazy to the first extension that ends a name,
 *   never a folder's (`v1.2\`). Spaces are allowed, as in `img`: a prose
 *   false positive (`C:\proj holds app.ts`) fails its probe (`path_exists`)
 *   and stays text. A name that starts with its dot (`.claude`, `.gitignore`)
 *   is no file's: often a folder.
 * - `clickable`: a whole path, a `:line:col` suffix aside. Colons only follow
 *   the drive letter, so `https://…` never matches.
 */
interface PathPatterns {
  img: RegExp;
  file: RegExp;
  clickable: RegExp;
}

const patternCache = new Map<PathPlatform, PathPatterns>();

function patternsFor(platform: PathPlatform): PathPatterns {
  const cached = patternCache.get(platform);
  if (cached) return cached;
  const start = pathStartSource(platform);
  const nameChar = pathNameCharSource(platform);
  const slash = pathSlashSource(platform);
  const made: PathPatterns = {
    img: new RegExp(
      String.raw`${start}${nameChar}*?\.(?:${MEDIA_EXTS})\b(?![.-]\w)`,
      "giu",
    ),
    file: new RegExp(
      String.raw`${start}${nameChar}*?(?<!${slash})\.[A-Za-z0-9]{1,8}(?![\w\\/])(?![.-]\w)`,
      "gu",
    ),
    clickable: new RegExp(
      String.raw`^(${start}${nameChar}+?)(?::\d+(?::\d+)?)?$`,
      "u",
    ),
  };
  patternCache.set(platform, made);
  return made;
}

/**
 * `text` cut around the absolute paths of files other than images and videos
 * (those are `splitImagePaths`'), so the chat can draw each as a tag with its
 * name. Segments cover the whole input, in order.
 */
export function splitFilePaths(
  text: string,
  platform: PathPlatform = currentPathPlatform,
): PathSegment[] {
  const out: PathSegment[] = [];
  let cursor = 0;
  for (const m of text.matchAll(patternsFor(platform).file)) {
    if (isImagePath(m[0], platform) || isVideoPath(m[0], platform)) continue;
    if (m.index > cursor) out.push({ text: text.slice(cursor, m.index) });
    out.push({ text: m[0], path: m[0] });
    cursor = m.index + m[0].length;
  }
  if (cursor < text.length || out.length === 0) {
    out.push({ text: text.slice(cursor) });
  }
  return out;
}

/** `text` when it is one file's absolute path alone (`splitFilePaths`). */
export function filePathAlone(
  text: string,
  platform: PathPlatform = currentPathPlatform,
): string | null {
  const segments = splitFilePaths(text.trim(), platform);
  return segments.length === 1 ? (segments[0].path ?? null) : null;
}

/**
 * `text` when it is an absolute path of the platform, whole (a `:line:col` suffix
 * stripped), else `null`: what a click on inline code or a tool's header
 * opens.
 */
export function clickablePath(
  text: string,
  platform: PathPlatform = currentPathPlatform,
): string | null {
  const m = patternsFor(platform).clickable.exec(text.trim());
  return m ? m[1] : null;
}

/**
 * Relative image paths with at least one directory (`.screenshots/x.png`,
 * `docs\img\y.jpg`): bare names like `shot.png` are too ambiguous to probe.
 * No spaces, and the lookbehind keeps it from starting inside an absolute path
 * or a URL (`C:\a\b.png`, `https://x/y.png`).
 */
const REL_IMG_PATH_RE =
  /(?<![\w.\\/:~-])(?:[\w.-]+[\\/])+[\w.-]+\.(?:png|jpe?g|gif|webp|bmp|mp4|m4v|mov|webm|mkv|avi|wmv|flv|mpe?g|ogv|3gp)\b/gi;

/** How a path is compared: case and slash style ignored. */
export function imagePathKey(path: string): string {
  return path.replace(/\//g, "\\").toLowerCase();
}

/** True when `path` looks like an absolute path to an image file. */
export function isImagePath(
  path: string,
  platform: PathPlatform = currentPathPlatform,
): boolean {
  return isAbsoluteLocalPath(path, platform) && IMAGE_EXT_RE.test(path.trim());
}

/** True when `path` looks like an absolute path to a video file. */
export function isVideoPath(
  path: string,
  platform: PathPlatform = currentPathPlatform,
): boolean {
  return isAbsoluteLocalPath(path, platform) && VIDEO_EXT_RE.test(path.trim());
}

/**
 * The image paths mentioned in `text`, in order of appearance, deduped, capped
 * at `max`. With `baseDir` (the session's working directory), relative paths
 * are resolved against it too, so `.screenshots/x.png` and its absolute
 * spelling count once. Non-existent candidates are fine — probing happens at
 * fetch time and fails silently.
 */
export function findImagePaths(
  text: string,
  max = 12,
  baseDir?: string | null,
  platform: PathPlatform = currentPathPlatform,
): string[] {
  const found: { at: number; path: string }[] = [];
  for (const m of text.matchAll(patternsFor(platform).img)) {
    found.push({ at: m.index, path: m[0] });
  }
  if (baseDir) {
    for (const m of text.matchAll(REL_IMG_PATH_RE)) {
      found.push({
        at: m.index,
        path: resolveRelative(baseDir, m[0], platform),
      });
    }
    found.sort((a, b) => a.at - b.at);
  }
  const out: string[] = [];
  const seen = new Set<string>();
  for (const { path } of found) {
    const key = imagePathKey(path);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(path);
    if (out.length >= max) break;
  }
  return out;
}

/** A run of text, or one image path mention (`path` = resolved, `text` = as written). */
export interface PathSegment {
  text: string;
  path?: string;
}

/**
 * `text` cut around the image paths it mentions, so a renderer can swap each
 * mention for the image itself and leave the prose alone. Segments cover the
 * whole input, in order; a text with no mention yields a single segment.
 */
export function splitImagePaths(
  text: string,
  baseDir?: string | null,
  platform: PathPlatform = currentPathPlatform,
): PathSegment[] {
  const hits: { at: number; raw: string; path: string }[] = [];
  for (const m of text.matchAll(patternsFor(platform).img)) {
    hits.push({ at: m.index, raw: m[0], path: m[0] });
  }
  if (baseDir) {
    for (const m of text.matchAll(REL_IMG_PATH_RE)) {
      hits.push({
        at: m.index,
        raw: m[0],
        path: resolveRelative(baseDir, m[0], platform),
      });
    }
    hits.sort((a, b) => a.at - b.at);
  }
  const out: PathSegment[] = [];
  let cursor = 0;
  for (const hit of hits) {
    // A relative match inside an absolute one (or the reverse) is already covered.
    if (hit.at < cursor) continue;
    if (hit.at > cursor) out.push({ text: text.slice(cursor, hit.at) });
    out.push({ text: hit.raw, path: hit.path });
    cursor = hit.at + hit.raw.length;
  }
  if (cursor < text.length || out.length === 0) {
    out.push({ text: text.slice(cursor) });
  }
  return out;
}

/** `rel` joined onto `baseDir` with the platform's separators; `./` is dropped. */
export function resolveRelative(
  baseDir: string,
  rel: string,
  platform: PathPlatform = currentPathPlatform,
): string {
  const sep = pathSeparator(platform);
  const base = baseDir.replace(/[\\/]+$/, "");
  const tail = rel
    .replace(/^(?:\.[\\/])+/, "")
    .replace(platform === "mac" ? /\\/g : /\//g, sep);
  return `${base}${sep}${tail}`;
}
