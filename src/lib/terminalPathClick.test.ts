import { describe, expect, it } from "vitest";
import { paneMediaOf } from "@/lib/peerMedia";
import { lateProbeShows, terminalPathClick } from "@/lib/terminalPathClick";

describe("terminalPathClick", () => {
  // Seen from pc1: its own pane, and a pane of the Mac.
  const local = paneMediaOf("p1", false, "windows");
  const mac = paneMediaOf("m1", true, "windows");

  it("views an image or a video, the modifier keeps a local one's own app", () => {
    expect(terminalPathClick("C:\\a\\shot.png", local, false)).toBe("view");
    expect(terminalPathClick("C:\\a\\clip.mp4", local, false)).toBe("view");
    expect(terminalPathClick("C:\\a\\shot.png", local, true)).toBe("open");
    expect(terminalPathClick("C:\\a\\notes.md", local, false)).toBe("open");
  });

  it("recognises the other machine's media by its platform", () => {
    expect(terminalPathClick("/Users/me/shot.png", mac, false)).toBe("view");
    expect(terminalPathClick("/Users/me/clip.mov", mac, false)).toBe("view");
    // A Windows spelling is not a Mac file.
    expect(terminalPathClick("C:\\a\\shot.png", mac, false)).toBe("elsewhere");
  });

  it("never opens a file of the other machine here", () => {
    expect(terminalPathClick("/Users/me/notes.md", mac, false)).toBe(
      "elsewhere",
    );
    expect(terminalPathClick("/Users/me/shot.png", mac, true)).toBe(
      "elsewhere",
    );
  });
});

describe("lateProbeShows", () => {
  // A path on row 3, columns 5 to 19, wrapped onto row 4 up to column 8.
  const path = {
    row: 3,
    startCol: 5,
    endCol: 20,
    more: [{ row: 4, startCol: 0, endCol: 8 }],
  };

  it("shows a late answer when the mouse moved along its path", () => {
    expect(lateProbeShows(path, null, 3, 12)).toBe(true);
    expect(lateProbeShows(path, null, 4, 2)).toBe(true);
  });

  it("drops it when the mouse left the path, or there is none", () => {
    expect(lateProbeShows(path, null, 3, 20)).toBe(false);
    expect(lateProbeShows(path, null, -1, -1)).toBe(false);
    expect(lateProbeShows(null, null, 3, 12)).toBe(false);
  });

  it("never replaces what shows under the mouse already", () => {
    const url = { row: 3, startCol: 10, endCol: 15, more: [] };
    expect(lateProbeShows(path, url, 3, 12)).toBe(false);
    expect(lateProbeShows(path, url, 3, 6)).toBe(true);
  });
});
