import { describe, it, expect } from "vitest";
import { altClick, detectMacOS, primaryShortcut } from "@/lib/platform";

describe("detectMacOS", () => {
  it("is true for WKWebView on a Mac", () => {
    expect(
      detectMacOS({
        platform: "MacIntel",
        userAgent:
          "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15",
        maxTouchPoints: 0,
      }),
    ).toBe(true);
  });

  it("is false for WebView2 on Windows", () => {
    expect(
      detectMacOS({
        platform: "Win32",
        userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Edg/130.0",
        maxTouchPoints: 0,
      }),
    ).toBe(false);
  });

  it("is false for iPhone and iPad", () => {
    expect(
      detectMacOS({
        platform: "iPhone",
        userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)",
        maxTouchPoints: 5,
      }),
    ).toBe(false);
    expect(
      detectMacOS({
        platform: "MacIntel",
        userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)",
        maxTouchPoints: 5,
      }),
    ).toBe(false);
  });
});

describe("altClick", () => {
  it("is Ctrl+click on Windows, ignoring Cmd", () => {
    expect(altClick({ ctrlKey: true, metaKey: false }, false)).toBe(true);
    expect(altClick({ ctrlKey: false, metaKey: true }, false)).toBe(false);
  });

  it("is Cmd+click on macOS, where Ctrl+click is a right click", () => {
    expect(altClick({ ctrlKey: false, metaKey: true }, true)).toBe(true);
    expect(altClick({ ctrlKey: true, metaKey: false }, true)).toBe(false);
  });
});

describe("primaryShortcut", () => {
  it("says Cmd on the Mac, Ctrl elsewhere", () => {
    expect(primaryShortcut("T", true)).toBe("⌘T");
    expect(primaryShortcut("Entrée", true)).toBe("⌘ Entrée");
    expect(primaryShortcut("T", false)).toBe("Ctrl+T");
    expect(primaryShortcut("Entrée", false)).toBe("Ctrl+Entrée");
  });
});
