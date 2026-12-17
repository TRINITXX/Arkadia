import { describe, expect, it } from "vitest";
import {
  addressText,
  applyViewEvent,
  chromeViewId,
  classifyKey,
  clickCountOf,
  createInputQueue,
  findInput,
  FIND_MAX,
  fitViewSize,
  GONE_DEFAULT,
  inMacChromeView,
  isFindChord,
  INITIAL_VIEW_STATE,
  isMissingCommand,
  isSecureUrl,
  isCompositionKey,
  keyInput,
  keyInputs,
  modifiersOf,
  mouseButton,
  pagePoint,
  parseViewEvent,
  tabIconSrc,
  tabLabel,
  textInputs,
  TEXT_MAX,
  VIEW_ID_MAX,
  wheelDeltas,
  type ChromeInput,
  type KeyLike,
} from "@/lib/macChromeView";

const none = { altKey: false, ctrlKey: false, metaKey: false, shiftKey: false };
const press = (key: string, extra: Partial<KeyLike> = {}): KeyLike => ({
  key,
  code: "",
  ...none,
  ...extra,
});

describe("chromeViewId", () => {
  it("keeps a valid key and cleans the others, with a mark of the whole", () => {
    expect(chromeViewId("pane-12_a")).toBe("pane-12_a");
    const id = chromeViewId("chrome:pane 1");
    expect(id).toMatch(/^chrome_pane_1-[0-9a-f]{8}$/);
    expect(chromeViewId("chrome:pane 1")).toBe(id);
    // Same cleaned text, other key: another id.
    expect(chromeViewId("chrome:pane_1")).not.toBe(id);
    expect(chromeViewId("chrome:pane_1")).not.toBe(
      chromeViewId("chrome_pane_1"),
    );
  });

  it("is always 1 to 64 of [A-Za-z0-9_-]", () => {
    const valid = /^[A-Za-z0-9_-]{1,64}$/;
    for (const key of [
      "",
      "é",
      "chrome:" + "a".repeat(200),
      "a".repeat(VIEW_ID_MAX),
      "a".repeat(VIEW_ID_MAX + 1),
      "👍/..\\x",
    ]) {
      const id = chromeViewId(key);
      expect(id, key).toMatch(valid);
      expect(id.length).toBeLessThanOrEqual(VIEW_ID_MAX);
    }
    expect(chromeViewId("a".repeat(VIEW_ID_MAX))).toBe("a".repeat(VIEW_ID_MAX));
    expect(chromeViewId("a".repeat(VIEW_ID_MAX + 1))).not.toBe(
      chromeViewId("a".repeat(VIEW_ID_MAX + 2)),
    );
  });
});

describe("fitViewSize", () => {
  it("rounds and holds the size to what the shell takes", () => {
    expect(fitViewSize(512.4, 300.6)).toEqual({ width: 512, height: 301 });
    expect(fitViewSize(120, 9000)).toEqual({ width: 200, height: 4000 });
  });

  it("waits for an area that is laid out", () => {
    expect(fitViewSize(0, 300)).toBeNull();
    expect(fitViewSize(300, 0)).toBeNull();
    expect(fitViewSize(Number.NaN, 300)).toBeNull();
  });
});

describe("parseViewEvent", () => {
  it("reads the three events", () => {
    expect(
      parseViewEvent({
        type: "frame",
        data: "/9j/",
        width: 699.6,
        height: 500,
      }),
    ).toEqual({ type: "frame", data: "/9j/", width: 699.6, height: 500 });
    expect(
      parseViewEvent({
        type: "tabs",
        shownTabId: 7,
        tabs: [
          {
            tabId: 7,
            title: "Ex",
            url: "https://example.com/",
            favIconUrl: null,
            active: true,
          },
          { title: "no id" },
        ],
      }),
    ).toEqual({
      type: "tabs",
      shownTabId: 7,
      tabs: [
        {
          tabId: 7,
          title: "Ex",
          url: "https://example.com/",
          favIconUrl: null,
          active: true,
        },
      ],
    });
    expect(parseViewEvent({ type: "gone", reason: "Fenêtre fermée." })).toEqual(
      {
        type: "gone",
        reason: "Fenêtre fermée.",
      },
    );
  });

  it("gives a frame's unknown size as 0 and a reasonless end a reason", () => {
    expect(parseViewEvent({ type: "frame", data: "x", width: -3 })).toEqual({
      type: "frame",
      data: "x",
      width: 0,
      height: 0,
    });
    expect(parseViewEvent({ type: "gone" })).toEqual({
      type: "gone",
      reason: GONE_DEFAULT,
    });
  });

  it("drops what is not an event", () => {
    for (const raw of [
      null,
      "frame",
      [],
      { type: "frame" },
      { type: "frame", data: "" },
      { type: "tabs", tabs: [] },
      { type: "tabs", shownTabId: 1 },
      { type: "other" },
    ])
      expect(parseViewEvent(raw), JSON.stringify(raw)).toBeNull();
  });
});

describe("applyViewEvent", () => {
  const tab = (tabId: number) => ({
    tabId,
    title: "",
    url: "",
    favIconUrl: null,
    active: false,
  });

  it("shows each image in place of the last, as a data URL", () => {
    const first = applyViewEvent(INITIAL_VIEW_STATE, {
      type: "frame",
      data: "AAA",
      width: 700,
      height: 500,
    });
    expect(first.phase).toBe("live");
    expect(first.frame).toEqual({
      src: "data:image/jpeg;base64,AAA",
      width: 700,
      height: 500,
    });
    const second = applyViewEvent(first, {
      type: "frame",
      data: "BBB",
      width: 700,
      height: 500,
    });
    expect(second.frame?.src).toBe("data:image/jpeg;base64,BBB");
  });

  it("keeps the tabs, and the image, while they change", () => {
    const live = applyViewEvent(INITIAL_VIEW_STATE, {
      type: "frame",
      data: "AAA",
      width: 1,
      height: 1,
    });
    const next = applyViewEvent(live, {
      type: "tabs",
      tabs: [tab(1), tab(2)],
      shownTabId: 2,
    });
    expect(next.tabs.map((t) => t.tabId)).toEqual([1, 2]);
    expect(next.shownTabId).toBe(2);
    expect(next.frame).toEqual(live.frame);
    expect(next.phase).toBe("live");
  });

  it("drops the image when no tab is left, until one comes back", () => {
    const live = applyViewEvent(INITIAL_VIEW_STATE, {
      type: "frame",
      data: "AAA",
      width: 700,
      height: 500,
    });
    const empty = applyViewEvent(live, {
      type: "tabs",
      tabs: [],
      shownTabId: 0,
    });
    expect(empty).toMatchObject({
      phase: "loading",
      frame: null,
      tabs: [],
      shownTabId: null,
    });
  });

  it("ends on gone, with its reason and no image, and hears nothing after", () => {
    const live = applyViewEvent(
      applyViewEvent(INITIAL_VIEW_STATE, {
        type: "tabs",
        tabs: [tab(1)],
        shownTabId: 1,
      }),
      { type: "frame", data: "AAA", width: 1, height: 1 },
    );
    const gone = applyViewEvent(live, {
      type: "gone",
      reason: "Plus de Chrome.",
    });
    expect(gone).toEqual({
      phase: "gone",
      frame: null,
      tabs: [],
      shownTabId: null,
      reason: "Plus de Chrome.",
    });
    expect(
      applyViewEvent(gone, { type: "frame", data: "B", width: 1, height: 1 }),
    ).toBe(gone);
  });
});

describe("isMissingCommand", () => {
  it("knows Tauri's answer for a command the shell does not have", () => {
    expect(isMissingCommand("Command mac_chrome_view_open not found")).toBe(
      true,
    );
    expect(
      isMissingCommand(
        new Error("mac_chrome_view_open not allowed. Command not found"),
      ),
    ).toBe(true);
    expect(isMissingCommand("4 vues ouvertes au plus")).toBe(false);
    expect(isMissingCommand(new Error("taille hors de 200..4000"))).toBe(false);
  });
});

describe("tabs and address", () => {
  it("shows an address without its scheme or a lone slash", () => {
    expect(addressText("https://example.com/")).toBe("example.com");
    expect(addressText("https://example.com/a?b=1")).toBe("example.com/a?b=1");
    expect(addressText("http://localhost:3000/")).toBe("localhost:3000");
    expect(addressText("")).toBe("");
    expect(isSecureUrl("https://example.com/")).toBe(true);
    expect(isSecureUrl("http://example.com/")).toBe(false);
  });

  it("labels a tab by its title, its address, or « Nouvel onglet »", () => {
    expect(tabLabel({ title: " Doc ", url: "https://a.fr/" })).toBe("Doc");
    expect(tabLabel({ title: "", url: "https://a.fr/x" })).toBe("a.fr/x");
    expect(tabLabel({ title: "  ", url: "" })).toBe("Nouvel onglet");
  });

  it("takes an icon that is a web address, else a globe", () => {
    expect(tabIconSrc({ favIconUrl: "https://a.fr/i.ico" })).toBe(
      "https://a.fr/i.ico",
    );
    expect(tabIconSrc({ favIconUrl: "http://a.fr/i.ico" })).toBe(
      "http://a.fr/i.ico",
    );
    // The shell lets an inline image through too.
    expect(tabIconSrc({ favIconUrl: "data:image/png;base64,AAAA" })).toBe(
      "data:image/png;base64,AAAA",
    );
    expect(tabIconSrc({ favIconUrl: "data:text/html,<b>x" })).toBeNull();
    expect(tabIconSrc({ favIconUrl: "" })).toBeNull();
    expect(tabIconSrc({ favIconUrl: null })).toBeNull();
  });
});

describe("modifiers", () => {
  it("are CDP's bits: Alt 1, Ctrl 2, Cmd 4, Shift 8", () => {
    expect(modifiersOf(none)).toBe(0);
    expect(modifiersOf({ ...none, altKey: true })).toBe(1);
    expect(modifiersOf({ ...none, ctrlKey: true })).toBe(2);
    expect(modifiersOf({ ...none, metaKey: true })).toBe(4);
    expect(modifiersOf({ ...none, shiftKey: true })).toBe(8);
    expect(
      modifiersOf({
        altKey: true,
        ctrlKey: true,
        metaKey: true,
        shiftKey: true,
      }),
    ).toBe(15);
    expect(modifiersOf({ ...none, metaKey: true, shiftKey: true })).toBe(12);
  });
});

describe("pointer", () => {
  const rect = { left: 100, top: 50, width: 700, height: 500 };

  it("is the place in the page, the image being drawn at its page's size", () => {
    expect(pagePoint(150, 80, rect, { width: 700, height: 500 })).toEqual({
      x: 50,
      y: 30,
    });
  });

  it("is scaled when the image is drawn at another size", () => {
    expect(pagePoint(450, 300, rect, { width: 1400, height: 1000 })).toEqual({
      x: 700,
      y: 500,
    });
    expect(pagePoint(150, 80, rect, { width: 350, height: 250 })).toEqual({
      x: 25,
      y: 15,
    });
  });

  it("stays inside the page, and survives an image with no size", () => {
    const page = { width: 700, height: 500 };
    expect(pagePoint(-20, 9000, rect, page)).toEqual({ x: 0, y: 500 });
    expect(pagePoint(5000, 0, rect, page)).toEqual({ x: 700, y: 0 });
    expect(
      pagePoint(10, 10, { left: 0, top: 0, width: 0, height: 0 }, page),
    ).toEqual({ x: 10, y: 10 });
  });

  it("names the buttons and the clicks as the shell takes them", () => {
    expect(mouseButton(0)).toBe("left");
    expect(mouseButton(1)).toBe("middle");
    expect(mouseButton(2)).toBe("right");
    expect(mouseButton(3)).toBeNull();
    expect(mouseButton(4)).toBeNull();
    expect([0, 1, 2, 3, 9, Number.NaN].map(clickCountOf)).toEqual([
      1, 1, 2, 3, 3, 1,
    ]);
  });

  it("gives the wheel in px, held to the shell's bounds", () => {
    expect(wheelDeltas({ deltaX: 0, deltaY: 120, deltaMode: 0 }, 500)).toEqual({
      dx: 0,
      dy: 120,
    });
    expect(wheelDeltas({ deltaX: 1, deltaY: -3, deltaMode: 1 }, 500)).toEqual({
      dx: 16,
      dy: -48,
    });
    expect(wheelDeltas({ deltaX: 0, deltaY: 1, deltaMode: 2 }, 500)).toEqual({
      dx: 0,
      dy: 500,
    });
    expect(
      wheelDeltas({ deltaX: -99999, deltaY: 99999, deltaMode: 0 }, 500),
    ).toEqual({ dx: -10_000, dy: 10_000 });
  });
});

describe("classifyKey", () => {
  it("sends the keys Chrome acts on as named keys", () => {
    for (const key of [
      "Enter",
      "Backspace",
      "Tab",
      "Escape",
      "ArrowLeft",
      "ArrowRight",
      "ArrowUp",
      "ArrowDown",
      "Delete",
      "Home",
      "End",
      "PageUp",
      "PageDown",
      " ",
    ])
      expect(classifyKey(press(key)), key).toBe("named");
    expect(classifyKey(press("Tab", { shiftKey: true }))).toBe("named");
    expect(classifyKey(press("ArrowLeft", { metaKey: true }))).toBe("named");
  });

  it("sends Cmd+A, C, X, V, Z and Cmd+Shift+Z as commands", () => {
    for (const key of ["a", "c", "x", "v", "z"])
      expect(classifyKey(press(key, { metaKey: true })), key).toBe("command");
    expect(classifyKey(press("A", { metaKey: true }))).toBe("command");
    expect(classifyKey(press("z", { metaKey: true, shiftKey: true }))).toBe(
      "command",
    );
    expect(classifyKey(press("Z", { metaKey: true, shiftKey: true }))).toBe(
      "command",
    );
  });

  it("leaves the other Cmd and Ctrl shortcuts alone", () => {
    expect(classifyKey(press("r", { metaKey: true }))).toBe("ignore");
    expect(classifyKey(press("l", { metaKey: true }))).toBe("ignore");
    expect(classifyKey(press("a", { metaKey: true, shiftKey: true }))).toBe(
      "ignore",
    );
    expect(classifyKey(press("c", { metaKey: true, ctrlKey: true }))).toBe(
      "ignore",
    );
    expect(classifyKey(press("c", { ctrlKey: true }))).toBe("ignore");
  });

  it("gives letters, accents, dead keys and emoji to the text field", () => {
    for (const key of ["a", "A", "é", "€", "«", "👍", "Dead", "Unidentified"])
      expect(classifyKey(press(key)), key).toBe("text");
    // Option+e on a Mac types a character: text.
    expect(classifyKey(press("€", { altKey: true }))).toBe("text");
    expect(classifyKey(press("A", { shiftKey: true }))).toBe("text");
  });

  it("gives every press of a composition to the text field, whatever its key", () => {
    expect(classifyKey(press("Enter", { isComposing: true }))).toBe("text");
    expect(classifyKey(press(" ", { isComposing: true }))).toBe("text");
    expect(classifyKey(press("Process"))).toBe("text");
    // Safari's Enter that ends a composition.
    expect(classifyKey(press("Enter", { keyCode: 229 }))).toBe("text");
    expect(classifyKey(press("a", { keyCode: 229 }))).toBe("text");
  });

  it("sends nothing for a modifier alone or a function key", () => {
    for (const key of ["Shift", "Meta", "Control", "Alt", "CapsLock", "F5"])
      expect(classifyKey(press(key)), key).toBe("ignore");
  });

  it("never sends one press as a key and as text", () => {
    const presses: KeyLike[] = [
      press("a"),
      press("é"),
      press("Enter"),
      press(" "),
      press("a", { metaKey: true }),
      press("Dead"),
      press("Backspace", { keyCode: 229 }),
    ];
    for (const e of presses) {
      // A key goes only when the press is not the text field's.
      const isKey = ["named", "command"].includes(classifyKey(e));
      expect(keyInput("down", e) !== null, e.key).toBe(isKey);
    }
  });
});

describe("keyInput", () => {
  it("sends a named key as it is, with its modifiers", () => {
    expect(keyInput("down", press("Enter", { code: "Enter" }))).toEqual({
      kind: "key",
      type: "down",
      key: "Enter",
      code: "Enter",
      modifiers: 0,
    });
    expect(
      keyInput("up", press("Tab", { code: "Tab", shiftKey: true })),
    ).toEqual({
      kind: "key",
      type: "up",
      key: "Tab",
      code: "Tab",
      modifiers: 8,
    });
    expect(keyInput("down", press(" ", { code: "Space" }))?.key).toBe(" ");
  });

  it("names a command by its letter, on any keyboard layout", () => {
    // AZERTY: the A is the physical Q.
    expect(
      keyInput("down", press("a", { code: "KeyQ", metaKey: true })),
    ).toEqual({
      kind: "key",
      type: "down",
      key: "a",
      code: "KeyA",
      modifiers: 4,
    });
    expect(
      keyInput(
        "down",
        press("Z", { code: "KeyW", metaKey: true, shiftKey: true }),
      ),
    ).toEqual({
      kind: "key",
      type: "down",
      key: "z",
      code: "KeyZ",
      modifiers: 12,
    });
  });

  it("sends nothing for text or an ignored key", () => {
    expect(keyInput("down", press("é", { code: "Digit2" }))).toBeNull();
    expect(keyInput("down", press("Shift", { code: "ShiftLeft" }))).toBeNull();
    expect(keyInput("down", press("Enter", { isComposing: true }))).toBeNull();
  });
});

describe("keyInputs", () => {
  it("sends a command whole on its keydown, none on its keyup", () => {
    // macOS gives no keyup for a letter typed with Cmd held.
    const cmdA = press("a", { code: "KeyQ", metaKey: true });
    expect(
      keyInputs("down", cmdA).map((k) => [k.type, k.code, k.modifiers]),
    ).toEqual([
      ["down", "KeyA", 4],
      ["up", "KeyA", 4],
    ]);
    expect(keyInputs("up", cmdA)).toEqual([]);
  });

  it("sends a named key as it comes, down and up each on its own", () => {
    const enter = press("Enter", { code: "Enter" });
    expect(keyInputs("down", enter).map((k) => k.type)).toEqual(["down"]);
    expect(keyInputs("up", enter).map((k) => k.type)).toEqual(["up"]);
  });

  it("sends nothing for text or an ignored key", () => {
    expect(keyInputs("down", press("é", { code: "Digit2" }))).toEqual([]);
    expect(keyInputs("up", press("Shift", { code: "ShiftLeft" }))).toEqual([]);
  });
});

describe("isCompositionKey", () => {
  it("is true in a composition, Safari's 229 included", () => {
    expect(isCompositionKey({ isComposing: true })).toBe(true);
    expect(isCompositionKey({ keyCode: 229 })).toBe(true);
    expect(isCompositionKey({ isComposing: false, keyCode: 13 })).toBe(false);
    expect(isCompositionKey({})).toBe(false);
  });
});

describe("textInputs", () => {
  it("sends the text whole when it fits", () => {
    expect(textInputs("é « » 👍")).toEqual([
      { kind: "text", text: "é « » 👍" },
    ]);
    expect(textInputs("")).toEqual([]);
  });

  it("cuts a long text at the shell's bound, no character in two", () => {
    const parts = textInputs("👍".repeat(TEXT_MAX + 1));
    expect(parts.map((p) => [...p.text].length)).toEqual([TEXT_MAX, 1]);
    expect(parts.map((p) => p.text).join("")).toBe("👍".repeat(TEXT_MAX + 1));
  });
});

describe("createInputQueue", () => {
  const down = (x: number): ChromeInput => ({
    kind: "mouse",
    type: "down",
    x,
    y: 0,
    button: "left",
    clickCount: 1,
    modifiers: 0,
  });
  const move = (x: number, button: "left" | "none" = "left"): ChromeInput => ({
    kind: "mouse",
    type: "move",
    x,
    y: 0,
    button,
    clickCount: 0,
    modifiers: 0,
  });
  const wheel = (dy: number, modifiers = 0): ChromeInput => ({
    kind: "wheel",
    x: 1,
    y: 2,
    dx: 0,
    dy,
    modifiers,
  });

  /** A send that answers when told to. */
  function slowSend() {
    const sent: ChromeInput[] = [];
    const answers: (() => void)[] = [];
    let inFlight = 0;
    let most = 0;
    const send = (event: ChromeInput) => {
      sent.push(event);
      most = Math.max(most, ++inFlight);
      return new Promise<void>((resolve) =>
        answers.push(() => {
          inFlight--;
          resolve();
        }),
      );
    };
    const answer = async () => {
      answers.shift()?.();
      await Promise.resolve();
      await Promise.resolve();
    };
    return { send, sent, answer, most: () => most };
  }

  it("sends in order, one at a time", async () => {
    const out = slowSend();
    const queue = createInputQueue(out.send);
    queue.push(down(1));
    queue.push(down(2));
    queue.push(down(3));
    expect(out.sent).toEqual([down(1)]);
    await out.answer();
    expect(out.sent).toEqual([down(1), down(2)]);
    await out.answer();
    await out.answer();
    expect(out.sent).toEqual([down(1), down(2), down(3)]);
    expect(out.most()).toBe(1);
  });

  it("folds the moves of a drag and the turns of the wheel that pile up", async () => {
    const out = slowSend();
    const queue = createInputQueue(out.send);
    queue.push(down(1));
    queue.push(move(2));
    queue.push(move(3));
    queue.push(move(4));
    queue.push(wheel(10));
    queue.push(wheel(20));
    queue.push(wheel(5, 8));
    await out.answer();
    await out.answer();
    await out.answer();
    await out.answer();
    expect(out.sent).toEqual([down(1), move(4), wheel(30), wheel(5, 8)]);
  });

  it("keeps apart what must not fold", async () => {
    const out = slowSend();
    const queue = createInputQueue(out.send);
    queue.push(down(1));
    queue.push(move(2));
    queue.push({ ...down(3), type: "up" });
    queue.push(move(4));
    queue.push(move(5, "none"));
    for (let i = 0; i < 5; i++) await out.answer();
    expect(out.sent).toEqual([
      down(1),
      move(2),
      { ...down(3), type: "up" },
      move(4),
      move(5, "none"),
    ]);
  });

  it("goes on after a failed send, and forgets what waits when cleared", async () => {
    const sent: ChromeInput[] = [];
    let fail = true;
    const queue = createInputQueue((event) => {
      sent.push(event);
      if (fail) {
        fail = false;
        return Promise.reject(new Error("vue inconnue"));
      }
      return Promise.resolve();
    });
    queue.push(down(1));
    queue.push(down(2));
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(sent).toEqual([down(1), down(2)]);

    const out = slowSend();
    const second = createInputQueue(out.send);
    second.push(down(1));
    second.push(down(2));
    second.clear();
    await out.answer();
    expect(out.sent).toEqual([down(1)]);
  });
});

describe("find (Cmd+F)", () => {
  const key = (k: string, mods: Partial<KeyLike> = {}): KeyLike => ({
    key: k,
    code: "KeyF",
    metaKey: false,
    ctrlKey: false,
    altKey: false,
    shiftKey: false,
    ...mods,
  });

  it("is Cmd+F alone", () => {
    expect(isFindChord(key("f", { metaKey: true }))).toBe(true);
    expect(isFindChord(key("F", { metaKey: true }))).toBe(true);
    expect(isFindChord(key("f"))).toBe(false);
    expect(isFindChord(key("f", { ctrlKey: true }))).toBe(false);
    expect(isFindChord(key("f", { metaKey: true, shiftKey: true }))).toBe(
      false,
    );
    expect(isFindChord(key("f", { metaKey: true, altKey: true }))).toBe(false);
    expect(isFindChord(key("g", { metaKey: true }))).toBe(false);
  });

  it("sends a text without controls, cut at FIND_MAX, never an empty one", () => {
    expect(findInput("été", true)).toEqual({
      kind: "find",
      text: "été",
      backwards: true,
    });
    expect(findInput("a\nb", false)?.text).toBe("a b");
    expect([
      ...(findInput("é".repeat(FIND_MAX + 5), false)?.text ?? ""),
    ]).toHaveLength(FIND_MAX);
    expect(findInput("", false)).toBeNull();
    expect(findInput("  \t", false)).toBeNull();
  });

  it("tells the view's keys from the chat's", () => {
    const inside = {
      closest: (s: string) => (s === "[data-mac-chrome-view]" ? {} : null),
    };
    const outside = { closest: () => null };
    expect(inMacChromeView(inside as unknown as EventTarget)).toBe(true);
    expect(inMacChromeView(outside as unknown as EventTarget)).toBe(false);
    expect(inMacChromeView({} as EventTarget)).toBe(false);
    expect(inMacChromeView(null)).toBe(false);
  });
});
