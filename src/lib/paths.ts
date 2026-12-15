import { isMacOS } from "@/lib/platform";

/**
 * Local file paths for the two systems the page runs on: Windows (`C:\a\b`,
 * both slash styles typed) and macOS (`/Users/me/b`, `~/b`). Pure functions;
 * the platform is a trailing parameter that defaults to the one the page runs
 * on, so a test can pin either.
 */

export type PathPlatform = "windows" | "mac";

/** The platform of this page, read once. */
export const currentPathPlatform: PathPlatform = isMacOS ? "mac" : "windows";

/** The separator the platform writes between a path's parts. */
export function pathSeparator(
  platform: PathPlatform = currentPathPlatform,
): string {
  return platform === "mac" ? "/" : "\\";
}

/** The top of the file system, for a folder that is none. */
export function pathRoot(platform: PathPlatform = currentPathPlatform): string {
  return platform === "mac" ? "/" : "C:\\";
}

/**
 * True for a path that starts from a root: a drive (`C:\`, `C:/`) on Windows;
 * `/…` or `~/…` on macOS (a `//host` URL tail is none). UNC shares are not
 * recognised, as everywhere else in the page.
 */
export function isAbsoluteLocalPath(
  path: string,
  platform: PathPlatform = currentPathPlatform,
): boolean {
  return platform === "mac"
    ? /^(?:\/(?!\/)|~\/)/.test(path)
    : /^[A-Za-z]:[\\/]/.test(path);
}

/**
 * `parts` joined with the platform's separator: the slashes that end a part or
 * start the next one are dropped at the joints, empty parts skipped. The first
 * part keeps a root's own (`/`, `C:\`), and nothing else is rewritten.
 */
export function joinPath(
  parts: readonly string[],
  platform: PathPlatform = currentPathPlatform,
): string {
  const sep = pathSeparator(platform);
  const kept = parts.filter((p, i) => i === 0 || p !== "");
  const trimmed = kept.map((p, i) => {
    const head = i === 0 ? p : p.replace(/^[\\/]+/, "");
    return i === kept.length - 1 ? head : head.replace(/[\\/]+$/, "");
  });
  return trimmed.join(sep);
}

/** The slashes a path's parts are split on. */
function splitter(platform: PathPlatform): RegExp {
  return platform === "mac" ? /\/+/ : /[\\/]+/;
}

/** The last part of `path` (a trailing slash ignored), or `path` itself. */
export function basename(
  path: string,
  platform: PathPlatform = currentPathPlatform,
): string {
  const parts = path.split(splitter(platform)).filter(Boolean);
  return parts[parts.length - 1] ?? path;
}

/** `path` without its last part (a trailing slash ignored); a top-level entry
 *  gives the root (`/`, `C:\`), and a bare name itself. */
export function dirname(
  path: string,
  platform: PathPlatform = currentPathPlatform,
): string {
  const trimmed = path.replace(/[\\/]+$/, "");
  const cut = Math.max(
    trimmed.lastIndexOf("/"),
    platform === "windows" ? trimmed.lastIndexOf("\\") : -1,
  );
  if (cut < 0) return path;
  if (cut === 0) return trimmed.slice(0, 1);
  const head = trimmed.slice(0, cut);
  return platform === "windows" && /^[A-Za-z]:$/.test(head)
    ? trimmed.slice(0, cut + 1)
    : head;
}

/** The last two parts of `path`, joined with the platform's separator. */
export function lastParts(
  path: string,
  platform: PathPlatform = currentPathPlatform,
): string {
  const parts = path.split(splitter(platform)).filter(Boolean);
  return parts.slice(-2).join(pathSeparator(platform));
}

/**
 * `path` with the user's home folder written `~`: `C:\Users\<u>` on Windows
 * (either slash), `/Users/<u>` on macOS.
 */
export function shortenHome(
  path: string,
  platform: PathPlatform = currentPathPlatform,
): string {
  return platform === "mac"
    ? path.replace(/^\/Users\/[^/]+/, "~")
    : path.replace(/^[A-Za-z]:[\\/]Users[\\/][^\\/]+/, "~");
}

/**
 * The top-level folders of a Mac. A bare `/word` in prose or a URL's path
 * (`/api/img/logo.png`) is no file, so a macOS path in running text must start
 * at one of these (or at `~/`).
 */
const MAC_ROOTS =
  "Users|Volumes|private|tmp|var|opt|Applications|Library|System|usr|etc|bin|sbin|cores|Network";

/**
 * The regex source a path in running text starts with, up to and past its
 * first separator (a `u` pattern): `C:\` or `C:/` on Windows, with no letter
 * before the drive; `~/` or `/<known root>/` on macOS, with nothing path-like
 * before (so `https://x/Users/a.png` and `and/or` never start one).
 */
export function pathStartSource(
  platform: PathPlatform = currentPathPlatform,
): string {
  return platform === "mac"
    ? String.raw`(?<![\w.\\/:~-])(?:~|\/(?:${MAC_ROOTS}))\/`
    : String.raw`(?<![A-Za-z])[A-Za-z]:[\\/]`;
}

/**
 * One character of a path's name, for every pattern of paths in running text
 * (a `u` one): anything the system allows in a name but `:`, the backtick and
 * `'`. An apostrophe between two letters belongs to the name (Windows' own
 * `Capture d'écran ….png`); any other one closes a quote around the path.
 * Backslash is a separator on Windows only.
 */
export function pathNameCharSource(
  platform: PathPlatform = currentPathPlatform,
): string {
  const forbidden = platform === "mac" ? String.raw`\\` : "";
  return String.raw`(?:[^\n\r"'\x60<>|?*:${forbidden}]|(?<=\p{L})'(?=\p{L}))`;
}

/** The slash class that ends a folder in a pattern of the platform. */
export function pathSlashSource(
  platform: PathPlatform = currentPathPlatform,
): string {
  return platform === "mac" ? "/" : String.raw`[\\/]`;
}
