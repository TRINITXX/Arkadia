/**
 * Whether the page runs on macOS (WKWebView on the Mac), as opposed to Windows
 * or iOS. iPhone and iPad report "Mac OS X" in their user agent, so they are
 * ruled out explicitly: the mobile page keeps its own keyboard handling.
 */
export function detectMacOS(nav: {
  userAgent?: string;
  platform?: string;
  maxTouchPoints?: number;
}): boolean {
  const ua = nav.userAgent ?? "";
  if (/iPhone|iPad|iPod/.test(ua)) return false;
  // iPadOS 13+ presents itself as a Mac, but has a touch screen.
  if ((nav.maxTouchPoints ?? 0) > 1) return false;
  return /^Mac/.test(nav.platform ?? "") || /Macintosh/.test(ua);
}

/** Read once at load: the platform never changes while the page lives. */
export const isMacOS: boolean =
  typeof navigator !== "undefined" && detectMacOS(navigator);

/**
 * A shortcut's label where Cmd is its primary key on macOS and Ctrl elsewhere:
 * « ⌘T » / « ⌘ Entrée » on the Mac, « Ctrl+T » / « Ctrl+Entrée » elsewhere.
 * Only for shortcuts that really are Cmd there: Ctrl+B, Ctrl+Space and the
 * composer's Ctrl+Enter stay Ctrl on the Mac and keep their plain label.
 * A key of one character sits against the ⌘, a longer name (Entrée) after a space.
 */
export function primaryShortcut(key: string, mac: boolean = isMacOS): string {
  if (!mac) return `Ctrl+${key}`;
  return key.length > 1 ? `⌘ ${key}` : `⌘${key}`;
}

/**
 * Whether a click carries the "open another way" modifier: Cmd on macOS (where
 * Ctrl+click is a right click), Ctrl elsewhere.
 */
export function altClick(
  e: { ctrlKey: boolean; metaKey: boolean },
  mac: boolean = isMacOS,
): boolean {
  return mac ? e.metaKey : e.ctrlKey;
}

/**
 * Where a file dropped from the OS landed, in CSS pixels. Tauri hands the
 * point as a physical position, but on macOS wry fills it with the window's
 * points (`draggingLocation`), already CSS pixels: divided by the Retina
 * scale there, a drop on a terminal landed on the sidebar or the tab bar and
 * was lost (18/12/2026).
 */
export function dropPoint(
  position: { x: number; y: number },
  dpr: number,
  mac: boolean = isMacOS,
): { x: number; y: number } {
  const scale = mac ? 1 : dpr || 1;
  return { x: position.x / scale, y: position.y / scale };
}
