import { describe, expect, it } from "vitest";
import {
  isPc1Chrome,
  pc1GlobeAction,
  showChrome,
  showPc1Chrome,
} from "@/lib/artifactTabs";
import type { KeyLike } from "@/lib/macChromeView";
import {
  applyMirrorEvent,
  CAPTION_HEIGHT_DIP,
  CAPTION_WIDTH_DIP,
  captionCover,
  containRect,
  imageFraction,
  inCaptionCover,
  INITIAL_MIRROR_VIEW,
  MIRROR_SIZE_MAX,
  MIRROR_SIZE_MIN,
  mirrorKeyAction,
  mirrorOverlay,
  parseMirrorClipboard,
  refusalOf,
  mirrorSize,
  pc1ChromePanes,
  unlistedPanes,
  type MirrorEvent,
  type MirrorFrame,
  type MirrorView,
} from "@/lib/pc1ChromeView";

const frame = (n: number): MirrorFrame => ({
  src: `data:image/jpeg;base64,${n}`,
  width: 1000,
  height: 500,
});

const run = (events: MirrorEvent[], from: MirrorView = INITIAL_MIRROR_VIEW) =>
  events.reduce(applyMirrorEvent, from);

const press = (key: string, extra: Partial<KeyLike> = {}): KeyLike => ({
  key,
  code: "",
  altKey: false,
  ctrlKey: false,
  metaKey: false,
  shiftKey: false,
  ...extra,
});

describe("containRect and imageFraction", () => {
  it("centres a wide picture between empty bands above and below", () => {
    const shown = containRect({ width: 400, height: 400 }, 1000, 500);
    expect(shown).toEqual({ left: 0, top: 100, width: 400, height: 200 });
  });

  it("reads a point as fractions of the picture, none in the bands", () => {
    const shown = { left: 0, top: 100, width: 400, height: 200 };
    expect(imageFraction(100, 150, shown)).toEqual({ x: 0.25, y: 0.25 });
    expect(imageFraction(100, 50, shown)).toBeNull();
  });

  it("holds a drag that leaves the picture to its edge", () => {
    const shown = { left: 0, top: 100, width: 400, height: 200 };
    expect(imageFraction(500, 50, shown, true)).toEqual({ x: 1, y: 0 });
  });
});

describe("mirrorSize", () => {
  it("asks whole sizes, held to what pc1 accepts", () => {
    expect(mirrorSize(640.6, 50)).toEqual({
      width: 641,
      height: MIRROR_SIZE_MIN,
    });
    expect(mirrorSize(9000, 480)).toEqual({
      width: MIRROR_SIZE_MAX,
      height: 480,
    });
  });

  it("asks nothing for an area not laid out", () => {
    expect(mirrorSize(0, 300)).toBeNull();
  });
});

describe("applyMirrorEvent", () => {
  it("drops a picture heard after a pause, a close or the window gone", () => {
    for (const stop of [
      { type: "state", state: "paused-local" },
      { type: "state", state: "closed" },
      { type: "gone" },
    ] as MirrorEvent[]) {
      const view = run([{ type: "frame", frame: frame(1) }, stop]);
      expect(run([{ type: "frame", frame: frame(2) }], view)).toBe(view);
    }
  });

  it("shows a picture heard before its open's answer once accepted", () => {
    const stopped = run([
      { type: "frame", frame: frame(1) },
      { type: "state", state: "closed" },
    ]);
    const asked = run(
      [
        { type: "asked", epoch: stopped.epoch },
        { type: "frame", frame: frame(2) },
      ],
      stopped,
    );
    expect(asked.frame).toEqual(frame(1));
    const accepted = run(
      [{ type: "accepted", epoch: stopped.epoch, resumed: false }],
      asked,
    );
    expect(accepted.phase).toBe("live");
    expect(accepted.frame).toEqual(frame(2));
    expect(accepted.accepting).toBe(true);
  });

  it("ignores an answer to a request sent before the last stop", () => {
    const asked = run([{ type: "asked", epoch: 0 }]);
    const paused = run([{ type: "state", state: "paused-local" }], asked);
    expect(run([{ type: "accepted", epoch: 0, resumed: false }], paused)).toBe(
      paused,
    );
  });

  it("shows pc1 as not answering when it cannot watch its own input", () => {
    const refused = run([{ type: "state", state: "hooks" }]);
    expect(mirrorOverlay(refused, true)).toBe("unreachable");
    expect(refusalOf(new Error("hooks"))).toBe("hooks");
  });

  it("keeps the pause through the open asked every 10 s, not a resume", () => {
    const paused = run([
      { type: "frame", frame: frame(1) },
      { type: "state", state: "paused-local" },
    ]);
    const kept = run(
      [{ type: "accepted", epoch: paused.epoch, resumed: false }],
      paused,
    );
    expect(kept.phase).toBe("paused-local");
    expect(mirrorOverlay(kept, true)).toBe("paused");
    const resumed = run(
      [{ type: "accepted", epoch: paused.epoch, resumed: true }],
      paused,
    );
    expect(resumed.phase).toBe("live");
  });
});

describe("captionCover and inCaptionCover", () => {
  it("covers the caption buttons at the picture's scale", () => {
    // A 1000 DIP wide window drawn 500 px wide: half size.
    expect(captionCover(500, 300, 1000)).toEqual({
      left: 500 - CAPTION_WIDTH_DIP / 2,
      top: 0,
      width: CAPTION_WIDTH_DIP / 2,
      height: CAPTION_HEIGHT_DIP / 2,
    });
  });

  it("finds a point on the buttons, not one left of them or below", () => {
    expect(inCaptionCover({ x: 0.99, y: 0.01 }, 1000, 500)).toBe(true);
    expect(inCaptionCover({ x: 0.5, y: 0.01 }, 1000, 500)).toBe(false);
    expect(inCaptionCover({ x: 0.99, y: 0.5 }, 1000, 500)).toBe(false);
  });
});

describe("mirrorKeyAction", () => {
  it("pastes the Mac's clipboard on Cmd+V, sends nothing on its keyup", () => {
    expect(mirrorKeyAction("down", press("v", { metaKey: true }))).toEqual({
      kind: "paste",
    });
    expect(mirrorKeyAction("up", press("v", { metaKey: true }))).toEqual({
      kind: "keys",
      inputs: [],
    });
  });

  it("sends Cmd+F whole on its keydown, nothing on its keyup", () => {
    const down = mirrorKeyAction("down", press("f", { metaKey: true }));
    expect(down.kind === "keys" && down.inputs.map((i) => i.type)).toEqual([
      "down",
      "up",
    ]);
    expect(mirrorKeyAction("up", press("f", { metaKey: true }))).toEqual({
      kind: "keys",
      inputs: [],
    });
  });

  it("sends a named key's keyup, leaves letters to the field", () => {
    const up = mirrorKeyAction("up", press("Enter", { code: "Enter" }));
    expect(up.kind === "keys" && up.inputs).toHaveLength(1);
    expect(mirrorKeyAction("down", press("é"))).toEqual({ kind: "text" });
  });
});

describe("pc1's Chrome tabs", () => {
  it("lists the panes whose window pc1's panels show, not the Mac's Chrome", () => {
    expect(
      pc1ChromePanes({
        t1: {
          activeKey: "chrome:a",
          items: [
            { key: "chrome:a", kind: "chrome", title: null },
            { key: "chrome:b", kind: "chrome", title: null, macDevice: "x" },
            { key: "page:1", kind: "page", title: null, url: "https://a.b" },
          ],
        },
      }),
    ).toEqual(["a"]);
  });

  it("adds a tab without bringing it forward, or brings it forward", () => {
    const page = {
      key: "p",
      url: "https://a.b",
      accountId: "",
      title: null,
      nonce: 1,
    };
    const state = { t1: { items: [page], activeKey: "p" } };
    const quiet = showPc1Chrome(state, "t1", "a", false);
    expect(quiet.t1.activeKey).toBe("p");
    expect(isPc1Chrome(quiet.t1.items[1])).toBe(true);
    expect(showPc1Chrome(quiet, "t1", "a", false)).toBe(quiet);
    expect(showPc1Chrome(quiet, "t1", "a").t1.activeKey).toBe("chrome:a");
  });

  it("lets the globe hide the tab on screen, show a window announced, else ask pc1", () => {
    const page = {
      key: "p",
      url: "https://a.b",
      accountId: "",
      title: null,
      nonce: 1,
    };
    const shown = showPc1Chrome(
      { t1: { items: [page], activeKey: "p" } },
      "t1",
      "a",
    );
    // On screen: hidden, announced or not.
    expect(pc1GlobeAction(shown.t1, "a", true)).toBe("hide");
    expect(pc1GlobeAction(shown.t1, "a", false)).toBe("hide");
    // In the panel behind another tab, or not there: shown when pc1
    // announced its window, else asked of pc1.
    const behind = { ...shown.t1, activeKey: "p" };
    expect(pc1GlobeAction(behind, "a", true)).toBe("show");
    expect(pc1GlobeAction(behind, "a", false)).toBe("ask");
    expect(pc1GlobeAction(undefined, "b", true)).toBe("show");
    expect(pc1GlobeAction(undefined, "b", false)).toBe("ask");
    // The Mac's own Chrome tab of that key is never hidden as pc1's.
    const own = showChrome({}, "t1", "a", "main").t1;
    expect(pc1GlobeAction(own, "a", false)).toBe("ask");
  });
});

describe("parseMirrorClipboard", () => {
  it("gives the text of this pane's copy", () => {
    expect(parseMirrorClipboard({ paneId: "p1", text: "été" }, "p1")).toBe(
      "été",
    );
  });

  it("drops another pane's copy, an empty one and a malformed one", () => {
    expect(parseMirrorClipboard({ paneId: "p2", text: "a" }, "p1")).toBeNull();
    expect(parseMirrorClipboard({ paneId: "p1", text: "" }, "p1")).toBeNull();
    expect(parseMirrorClipboard({ paneId: "p1", text: 3 }, "p1")).toBeNull();
    expect(parseMirrorClipboard({ paneId: "p1" }, "p1")).toBeNull();
    expect(parseMirrorClipboard("a", "p1")).toBeNull();
    expect(parseMirrorClipboard(null, "p1")).toBeNull();
  });
});

describe("unlistedPanes", () => {
  it("names the known panes the fresh snapshot no longer lists", () => {
    expect(unlistedPanes(["a", "b", "c", "b"], ["b", "d"])).toEqual(["a", "c"]);
    expect(unlistedPanes([], ["a"])).toEqual([]);
  });
});
