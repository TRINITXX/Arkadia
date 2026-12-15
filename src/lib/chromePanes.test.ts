import { describe, expect, it } from "vitest";
import {
  chromePaneState,
  setChromePane,
  setChromePaneState,
  setChromePaneWhere,
} from "@/lib/chromePanes";

describe("chromePanes", () => {
  it("turns a pane on with pc1's window and off when it closes", () => {
    setChromePane("p1", true);
    expect(chromePaneState("p1")).toBe("pc1");
    setChromePane("p1", false);
    expect(chromePaneState("p1")).toBe("off");
  });

  it("keeps a « mac » pane when pc1's window closes: the Mac's Chrome still runs", () => {
    setChromePaneState("p2", "mac");
    setChromePane("p2", false);
    expect(chromePaneState("p2")).toBe("mac");
  });

  it("keeps a « mac » pane when pc1's window shows a tab: only the chat's server moves it", () => {
    // A ready window left from before the switch brought the chip back to
    // pc1 at the Mac's first call (review of 15/12/2026).
    setChromePaneState("p3", "mac");
    setChromePane("p3", true);
    expect(chromePaneState("p3")).toBe("mac");
  });

  it("turns a « mac » pane off when the pane goes", () => {
    setChromePaneState("p4", "mac");
    setChromePaneState("p4", "off");
    expect(chromePaneState("p4")).toBe("off");
  });

  it("follows a chat's server to the Mac and back to pc1's window", () => {
    setChromePane("p5", true);
    setChromePaneWhere("p5", "mac", true);
    expect(chromePaneState("p5")).toBe("mac");
    setChromePaneWhere("p5", "pc1", true);
    expect(chromePaneState("p5")).toBe("pc1");
  });

  it("leaves the chip off back on pc1 until its window holds Claude's tabs", () => {
    setChromePaneWhere("p6", "mac", false);
    setChromePaneWhere("p6", "pc1", false);
    expect(chromePaneState("p6")).toBe("off");
  });

  it("never touches a pc1 pane when its server says pc1", () => {
    setChromePane("p7", true);
    setChromePaneWhere("p7", "pc1", false);
    expect(chromePaneState("p7")).toBe("pc1");
  });
});
