import { describe, it, expect } from "vitest";
import { detectMacOS } from "@/lib/platform";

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
