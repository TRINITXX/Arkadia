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
