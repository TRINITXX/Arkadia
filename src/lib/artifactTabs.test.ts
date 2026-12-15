import { describe, it, expect } from "vitest";
import {
  MAX_ARTIFACTS_PER_TAB,
  closeArtifact,
  closeArtifactByKey,
  closePanel,
  closesLastSimulator,
  dropTab,
  shownArtifact,
  hasPages,
  hasPanel,
  nameSimulator,
  opencliText,
  openArtifact,
  selectArtifact,
  setArtifactTitle,
  setChromeMac,
  chromeBrowserMark,
  isChrome,
  isChromeDevice,
  isMacChrome,
  liveMacChrome,
  showChrome,
  showOpenCli,
  showSimulator,
  SIMULATOR_URL,
  parseSimulatorWidths,
  simulatorKind,
  simulatorPanelWidth,
  simulatorUnreachableText,
  simulatorUrl,
  updateChrome,
  type ArtifactsByTab,
} from "@/lib/artifactTabs";

function keys(): () => string {
  let n = 0;
  return () => `k${++n}`;
}

describe("artifact tabs", () => {
  it("adds a new link as the tab's active artifact", () => {
    const next = keys();
    const a = openArtifact(
      {},
      "t1",
      "https://claude.ai/artifact/a",
      "main",
      next,
      "click",
    );
    const b = openArtifact(
      a.state,
      "t1",
      "https://claude.ai/artifact/b",
      "main",
      next,
      "click",
    );
    expect(b.state.t1.items.map((i) => i.url)).toEqual([
      "https://claude.ai/artifact/a",
      "https://claude.ai/artifact/b",
    ]);
    expect(b.state.t1.activeKey).toBe("k2");
    expect(b.closed).toEqual([]);
  });

  it("brings a link already open forward, reloading it only when Claude publishes it again", () => {
    const next = keys();
    let state: ArtifactsByTab = {};
    state = openArtifact(
      state,
      "t1",
      "https://claude.ai/artifact/a",
      "main",
      next,
      "click",
    ).state;
    state = openArtifact(
      state,
      "t1",
      "https://claude.ai/artifact/b",
      "main",
      next,
      "click",
    ).state;
    const again = openArtifact(
      state,
      "t1",
      "https://claude.ai/artifact/a",
      "main",
      next,
      "click",
    );
    expect(again.state.t1.items).toHaveLength(2);
    expect(again.state.t1.activeKey).toBe("k1");
    expect(again.state.t1.items[0].nonce).toBe(1);
    const published = openArtifact(
      again.state,
      "t1",
      "https://claude.ai/artifact/a",
      "main",
      next,
      "publish",
    );
    expect(published.state.t1.items[0].nonce).toBe(2);
  });

  it("closes the oldest artifact beyond the limit", () => {
    const next = keys();
    let change = { state: {} as ArtifactsByTab, closed: [] as string[] };
    for (let i = 0; i <= MAX_ARTIFACTS_PER_TAB; i++) {
      change = openArtifact(
        change.state,
        "t1",
        `https://claude.ai/artifact/${i}`,
        "main",
        next,
        "click",
      );
    }
    expect(change.state.t1.items).toHaveLength(MAX_ARTIFACTS_PER_TAB);
    expect(change.closed).toEqual(["k1"]);
  });

  it("keeps each tab's artifacts apart", () => {
    const next = keys();
    const a = openArtifact(
      {},
      "t1",
      "https://claude.ai/artifact/a",
      "main",
      next,
      "click",
    );
    const b = openArtifact(
      a.state,
      "t2",
      "https://claude.ai/artifact/a",
      "other",
      next,
      "click",
    );
    expect(b.state.t1.items).toHaveLength(1);
    expect(b.state.t2.items[0].accountId).toBe("other");
  });

  it("brings the right neighbour forward on close, and parks the closed one", () => {
    const next = keys();
    let state: ArtifactsByTab = {};
    for (const id of ["a", "b", "c"]) {
      state = openArtifact(
        state,
        "t1",
        `https://claude.ai/artifact/${id}`,
        "main",
        next,
        "click",
      ).state;
    }
    state = selectArtifact(state, "t1", "k2");
    expect(state.t1.activeKey).toBe("k2");
    const closed = closeArtifact(state, "t1", "k2");
    expect(closed.state.t1.activeKey).toBe("k3");
    expect(closed.state.t1.parked?.key).toBe("k2");
    expect(closed.closed).toEqual([]);
    // Each close parks the closed page in place of the one parked before.
    let last = closeArtifact(closed.state, "t1", "k1");
    expect(last.closed).toEqual(["k2"]);
    last = closeArtifact(last.state, "t1", "k3");
    expect(hasPanel(last.state.t1)).toBe(false);
    expect(last.state.t1.parked?.key).toBe("k3");
    expect(last.closed).toEqual(["k1"]);
  });

  it("keeps the artifact on screen loaded when the panel closes", () => {
    const next = keys();
    let state: ArtifactsByTab = {};
    for (const id of ["a", "b"]) {
      state = openArtifact(
        state,
        "t1",
        `https://claude.ai/artifact/${id}`,
        "main",
        next,
        "click",
      ).state;
    }
    const closed = closePanel(state, "t1");
    expect(closed.closed).toEqual(["k1"]);
    expect(closed.state.t1.parked?.key).toBe("k2");
    // Its link brings the same page back, as it was.
    const back = openArtifact(
      closed.state,
      "t1",
      "https://claude.ai/artifact/b",
      "main",
      next,
      "click",
    );
    expect(back.state.t1.items).toEqual([closed.state.t1.parked]);
    expect(back.state.t1.parked).toBeUndefined();
    // Another artifact parked in its place closes it; the closed tab drops
    // the parked one for good.
    const other = openArtifact(
      back.state,
      "t1",
      "https://claude.ai/artifact/c",
      "main",
      next,
      "click",
    );
    const replaced = closePanel(selectArtifact(other.state, "t1", "k3"), "t1");
    expect(replaced.closed).toEqual(["k2"]);
    expect(replaced.state.t1.parked?.key).toBe("k3");
    expect(dropTab(replaced.state, "t1").closed).toEqual(["k3"]);
  });

  it("reloads on a republish only what the tab holds, without reopening it", () => {
    const next = keys();
    const open = openArtifact(
      {},
      "t1",
      "https://claude.ai/artifact/a",
      "main",
      next,
      "click",
    ).state;
    const shown = openArtifact(
      open,
      "t1",
      "https://claude.ai/artifact/a",
      "main",
      next,
      "republish",
    ).state;
    expect(shown.t1.items[0].nonce).toBe(2);
    const parked = closePanel(shown, "t1").state;
    const refreshed = openArtifact(
      parked,
      "t1",
      "https://claude.ai/artifact/a",
      "main",
      next,
      "republish",
    ).state;
    expect(hasPanel(refreshed.t1)).toBe(false);
    expect(refreshed.t1.parked?.nonce).toBe(3);
    const closed = openArtifact(
      parked,
      "t1",
      "https://claude.ai/artifact/b",
      "main",
      next,
      "republish",
    );
    expect(closed.state).toBe(parked);
  });

  it("closes every artifact of a tab that closes", () => {
    const next = keys();
    let state = openArtifact(
      {},
      "t1",
      "https://claude.ai/artifact/a",
      "main",
      next,
      "click",
    ).state;
    state = openArtifact(
      state,
      "t1",
      "https://claude.ai/artifact/b",
      "main",
      next,
      "click",
    ).state;
    const dropped = dropTab(state, "t1");
    expect(dropped.closed).toEqual(["k1", "k2"]);
    expect(dropped.state).toEqual({});
  });

  it("names a tab after its page's title", () => {
    const state = openArtifact(
      {},
      "t1",
      "https://claude.ai/artifact/a",
      "main",
      keys(),
      "click",
    ).state;
    expect(setArtifactTitle(state, "k1", "Kit visuel").t1.items[0].title).toBe(
      "Kit visuel",
    );
  });

  it("closes an artifact that reports its reply sent, in its own tab", () => {
    const next = keys();
    let state = openArtifact(
      {},
      "t1",
      "https://claude.ai/artifact/a",
      "main",
      next,
      "click",
    ).state;
    state = openArtifact(
      state,
      "t2",
      "https://claude.ai/artifact/b",
      "main",
      next,
      "click",
    ).state;
    const sent = closeArtifactByKey(state, "k2");
    expect(hasPanel(sent.state.t2)).toBe(false);
    expect(sent.state.t2.parked?.key).toBe("k2");
    expect(hasPanel(sent.state.t1)).toBe(true);
    // Already closed: nothing more happens.
    expect(closeArtifactByKey(sent.state, "k2").state).toBe(sent.state);
  });

  it("remembers the pane a page comes from: where its reply goes", () => {
    const url = "https://claude.ai/artifact/a";
    const next = keys();
    // Clicked in pane p1: it names the page's owner.
    let state = openArtifact({}, "t1", url, "main", next, "click", "p1").state;
    expect(shownArtifact(state, "k1")?.fromPaneId).toBe("p1");
    // Clicked again from another pane: the owner stays.
    const again = openArtifact(state, "t1", url, "main", next, "click", "p2");
    expect(again.state).toEqual(state);
    // Published by pane p2's Claude: the page is its.
    state = openArtifact(state, "t1", url, "main", next, "publish", "p2").state;
    expect(shownArtifact(state, "k1")?.fromPaneId).toBe("p2");
    expect(shownArtifact(state, "nope")).toBeUndefined();
  });

  it("lets a page say its reply once: parked, it is no longer shown", () => {
    const url = "https://claude.ai/artifact/a";
    const next = keys();
    let state = openArtifact(
      {},
      "t1",
      url,
      "main",
      next,
      "publish",
      "p1",
    ).state;
    // Its reply sent: the page closes, kept loaded, and may fire again.
    state = closeArtifactByKey(state, "k1").state;
    expect(state.t1.parked?.key).toBe("k1");
    expect(shownArtifact(state, "k1")).toBeUndefined();
    // Opened again by the user: shown, its owner kept.
    state = openArtifact(state, "t1", url, "main", next, "click").state;
    expect(shownArtifact(state, "k1")?.fromPaneId).toBe("p1");
  });

  describe("a pane's Chrome tab", () => {
    const url = "https://claude.ai/artifact/a";
    const withPage = () => openArtifact({}, "t1", url, "main", keys(), "click");

    it("comes forward, once, beside the artifacts", () => {
      const a = showChrome(withPage().state, "t1", "p1", "main");
      const b = showChrome(selectArtifact(a, "t1", "k1"), "t1", "p1", "main");
      expect(b.t1.items.map((i) => i.key)).toEqual(["k1", "chrome:p1"]);
      expect(b.t1.activeKey).toBe("chrome:p1");
      expect(hasPanel(showChrome({}, "t2", "p2", "alt").t2)).toBe(true);
    });

    it("never parks nor closes its window: the pane owns it", () => {
      const shown = showChrome(withPage().state, "t1", "p1", "main");
      const tabClosed = closeArtifact(shown, "t1", "chrome:p1");
      expect(tabClosed.closed).toEqual([]);
      expect(tabClosed.state.t1.parked).toBeUndefined();
      expect(tabClosed.state.t1.activeKey).toBe("k1");

      const panelClosed = closePanel(shown, "t1");
      expect(panelClosed.closed).toEqual(["k1"]);
      expect(panelClosed.state.t1.parked).toBeUndefined();

      expect(dropTab(shown, "t1").closed).toEqual(["k1"]);
    });

    it("leaves the artifact limit to the pages", () => {
      const next = keys();
      let state = showChrome({}, "t1", "p1", "main");
      for (let i = 0; i < MAX_ARTIFACTS_PER_TAB + 1; i++) {
        state = openArtifact(
          state,
          "t1",
          `${url}${i}`,
          "main",
          next,
          "click",
        ).state;
      }
      const items = state.t1.items;
      expect(items.some((i) => i.key === "chrome:p1")).toBe(true);
      expect(items.filter((i) => i.kind !== "chrome")).toHaveLength(
        MAX_ARTIFACTS_PER_TAB,
      );
    });

    it("is marked with the Mac's browser when Claude browses there", () => {
      const mac = "43992401-827e-44a5-86b9-b79253c0cc09";
      const onMac = showChrome({}, "t1", "p1", "main", mac);
      expect(onMac.t1.items[0].macDevice).toBe(mac);
      expect(isMacChrome(onMac.t1.items[0])).toBe(true);
      expect(isChrome(onMac.t1.items[0])).toBe(true);
      // pc1's tab, as before: no mark.
      const onPc1 = showChrome({}, "t1", "p1", "main");
      expect(onPc1.t1.items[0]).not.toHaveProperty("macDevice");
      expect(isMacChrome(onPc1.t1.items[0])).toBe(false);
      // Anything but a lowercase browser id is no mark.
      for (const bad of [mac.toUpperCase(), "nope", ""]) {
        expect(isChromeDevice(bad)).toBe(false);
        const shown = showChrome({}, "t1", "p1", "main", bad);
        expect(shown.t1.items[0]).not.toHaveProperty("macDevice");
      }
    });

    it("shows the Mac's Chrome live on macOS only", () => {
      const mac = "43992401-827e-44a5-86b9-b79253c0cc09";
      const onMac = showChrome({}, "t1", "p1", "main", mac).t1.items[0];
      expect(liveMacChrome(onMac, true)).toBe(mac);
      // Windows: the tab only says so.
      expect(liveMacChrome(onMac, false)).toBeUndefined();
      // No browser of the Mac yet, or not a Chrome tab: nothing live.
      const onPc1 = showChrome({}, "t1", "p1", "main").t1.items[0];
      expect(liveMacChrome(onPc1, true)).toBeUndefined();
      expect(
        liveMacChrome({ ...onMac, kind: "opencli" }, true),
      ).toBeUndefined();
      expect(liveMacChrome(undefined, true)).toBeUndefined();
    });

    it("moves to the Mac's Chrome and back, the same state when nothing changes", () => {
      const mac = "43992401-827e-44a5-86b9-b79253c0cc09";
      const shown = showChrome({}, "t1", "p1", "main");
      const onMac = setChromeMac(shown, "p1", mac);
      expect(onMac.t1.items[0].macDevice).toBe(mac);
      expect(setChromeMac(onMac, "p1", mac)).toBe(onMac);
      const back = setChromeMac(onMac, "p1", null);
      expect(back.t1.items[0]).not.toHaveProperty("macDevice");
      expect(back.t1.items[0]).toEqual(shown.t1.items[0]);
      expect(setChromeMac(shown, "p1", null)).toBe(shown);
      // A pane with no Chrome tab, or no browser id: nothing.
      expect(setChromeMac(shown, "p9", mac)).toBe(shown);
      expect(setChromeMac(shown, "p1", mac.toUpperCase())).toBe(shown);
    });

    it("comes forward on a live chrome_browser only, never on a replayed one", () => {
      const mac = "43992401-827e-44a5-86b9-b79253c0cc09";
      const other = "5b0c5d1e-1111-4a2b-9c3d-0123456789ab";
      // Live: marked, and forward (once, `comeForwardOnce`).
      expect(chromeBrowserMark("mac", mac, undefined, false)).toEqual({
        device: mac,
        forward: true,
      });
      // Replayed after a page reload: marked, left where it is.
      expect(chromeBrowserMark("mac", mac, undefined, true)).toEqual({
        device: mac,
        forward: false,
      });
      // No browser named: the known one; none known, nothing.
      expect(chromeBrowserMark("mac", undefined, other, true)).toEqual({
        device: other,
        forward: false,
      });
      expect(chromeBrowserMark("mac", "nope", undefined, false)).toBeNull();
      // Back on pc1: unmarked, never forward; never marked, nothing.
      expect(chromeBrowserMark("pc1", undefined, mac, false)).toEqual({
        device: null,
        forward: false,
      });
      expect(chromeBrowserMark("pc1", undefined, undefined, false)).toBeNull();
    });

    it("takes the profile name and the note Arkadia reports", () => {
      const shown = showChrome({}, "t1", "p1", "main");
      const named = updateChrome(shown, "chrome:p1", {
        title: "Chrome, Minifashion",
        note: "x",
      });
      expect(named.t1.items[0]).toMatchObject({
        title: "Chrome, Minifashion",
        note: "x",
      });
      expect(updateChrome(shown, "chrome:nope", { note: "x" })).toBe(shown);
      // Told again what it knows: the same state, no redraw.
      expect(
        updateChrome(named, "chrome:p1", { title: "Chrome, Minifashion" }),
      ).toBe(named);
      expect(updateChrome(shown, "chrome:p1", { note: null })).toBe(shown);
    });

    it("leaves with its window, the panel too when it held nothing else", () => {
      const alone = closeArtifactByKey(
        showChrome({}, "t1", "p1", "main"),
        "chrome:p1",
      );
      expect(hasPanel(alone.state.t1)).toBe(false);
      expect(alone.closed).toEqual([]);

      const beside = closeArtifactByKey(
        showChrome(withPage().state, "t1", "p1", "main"),
        "chrome:p1",
      );
      expect(beside.state.t1.items.map((i) => i.key)).toEqual(["k1"]);
      expect(beside.state.t1.activeKey).toBe("k1");
    });
  });

  describe("a pane's « X / Reddit » tab", () => {
    const url = "https://claude.ai/artifact/a";
    const withPage = () => openArtifact({}, "t1", url, "main", keys(), "click");

    it("comes forward, once, beside Claude in Chrome's tab", () => {
      const a = showOpenCli(showChrome({}, "t1", "p1", "main"), "t1", "p1");
      const b = showOpenCli(selectArtifact(a, "t1", "chrome:p1"), "t1", "p1");
      expect(b.t1.items.map((i) => i.key)).toEqual(["chrome:p1", "opencli:p1"]);
      expect(b.t1.activeKey).toBe("opencli:p1");
      expect(b.t1.items[1]).toMatchObject({
        kind: "opencli",
        title: "X / Reddit",
      });
      // No page to look at: no ring in the sidebar.
      expect(hasPages(b.t1)).toBe(false);
    });

    it("never closes OpenCLI's window: closing it only parks it", () => {
      const shown = showOpenCli(withPage().state, "t1", "p1");
      const tabClosed = closeArtifact(shown, "t1", "opencli:p1");
      expect(tabClosed.closed).toEqual([]);
      expect(tabClosed.state.t1.parked).toBeUndefined();
      expect(closePanel(shown, "t1").closed).toEqual(["k1"]);
      expect(dropTab(shown, "t1").closed).toEqual(["k1"]);
      // Its session ended: the tab leaves, no window to close.
      const gone = closeArtifactByKey(shown, "opencli:p1");
      expect(gone.closed).toEqual([]);
      expect(gone.state.t1.items.map((i) => i.key)).toEqual(["k1"]);
    });

    it("says the window is another session's in every other tab", () => {
      expect(opencliText("opencli:p1", "opencli:p2")).toBe(
        "Fenêtre utilisée par une autre session",
      );
      // A session Arkadia does not run has it: parked, nobody shows it.
      expect(opencliText("opencli:p1", null)).toBe(
        "Fenêtre utilisée par une autre session",
      );
      expect(opencliText("opencli:p1", "opencli:p1")).not.toBe(
        "Fenêtre utilisée par une autre session",
      );
    });
  });

  describe("a pane's simulator tab", () => {
    const url = "https://claude.ai/artifact/a";
    const withPage = () => openArtifact({}, "t1", url, "main", keys(), "click");

    it("comes forward, once, beside the other tabs, named after the device", () => {
      const a = showSimulator(
        showChrome({}, "t1", "p1", "main"),
        "t1",
        "p1",
        "iPhone 17 Pro Max",
      );
      const b = showSimulator(
        selectArtifact(a, "t1", "chrome:p1"),
        "t1",
        "p1",
        "iPhone 17 Pro Max",
      );
      expect(b.t1.items.map((i) => i.key)).toEqual([
        "chrome:p1",
        "simulator:p1",
      ]);
      expect(b.t1.activeKey).toBe("simulator:p1");
      expect(b.t1.items[1]).toMatchObject({
        kind: "simulator",
        url: SIMULATOR_URL,
        title: "iPhone 17 Pro Max",
      });
      expect(hasPanel(showSimulator({}, "t2", "p2", null).t2)).toBe(true);
    });

    it("is no page: no ring in the sidebar", () => {
      expect(hasPages(showSimulator({}, "t1", "p1", null).t1)).toBe(false);
      expect(
        hasPages(showSimulator(withPage().state, "t1", "p1", null).t1),
      ).toBe(true);
    });

    it("closes its own window, never parks, when its tab closes", () => {
      const shown = showSimulator(withPage().state, "t1", "p1", null);
      const tabClosed = closeArtifact(shown, "t1", "simulator:p1");
      expect(tabClosed.closed).toEqual(["simulator:p1"]);
      expect(tabClosed.state.t1.parked).toBeUndefined();
      expect(tabClosed.state.t1.items.map((i) => i.key)).toEqual(["k1"]);
      expect(tabClosed.state.t1.activeKey).toBe("k1");
      const gone = closeArtifactByKey(
        showSimulator({}, "t1", "p1", null),
        "simulator:p1",
      );
      expect(hasPanel(gone.state.t1)).toBe(false);
      expect(gone.closed).toEqual(["simulator:p1"]);
    });

    it("closes its window with the panel or the Arkadia tab", () => {
      const shown = showSimulator(withPage().state, "t1", "p1", null);
      const panelClosed = closePanel(shown, "t1");
      expect(panelClosed.closed).toEqual(["k1", "simulator:p1"]);
      expect(panelClosed.state.t1.parked).toBeUndefined();
      expect(dropTab(shown, "t1").closed).toEqual(["k1", "simulator:p1"]);
      // A page on screen stays parked; the simulator's window still closes.
      const pageOnScreen = closePanel(selectArtifact(shown, "t1", "k1"), "t1");
      expect(pageOnScreen.closed).toEqual(["simulator:p1"]);
      expect(pageOnScreen.state.t1.parked?.key).toBe("k1");
    });

    it("leaves the artifact limit to the pages", () => {
      const next = keys();
      let state = showSimulator({}, "t1", "p1", null);
      for (let i = 0; i < MAX_ARTIFACTS_PER_TAB + 1; i++) {
        state = openArtifact(
          state,
          "t1",
          `${url}${i}`,
          "main",
          next,
          "click",
        ).state;
      }
      const items = state.t1.items;
      expect(items.some((i) => i.key === "simulator:p1")).toBe(true);
      expect(items.filter((i) => i.kind !== "simulator")).toHaveLength(
        MAX_ARTIFACTS_PER_TAB,
      );
    });

    it("takes the device name Arkadia learns later", () => {
      const shown = showSimulator({}, "t1", "p1", null);
      const named = updateChrome(shown, "simulator:p1", {
        title: "iPhone 17 Pro Max",
      });
      expect(named.t1.items[0].title).toBe("iPhone 17 Pro Max");
      expect(
        updateChrome(named, "simulator:p1", { title: "iPhone 17 Pro Max" }),
      ).toBe(named);
    });

    it("shuts the simulator down only with the last simulator tab", () => {
      const two = showSimulator(
        showSimulator(withPage().state, "t1", "p1", null),
        "t2",
        "p2",
        null,
      );
      const first = closeArtifact(two, "t1", "simulator:p1");
      expect(closesLastSimulator(first)).toBe(false);
      expect(closesLastSimulator(dropTab(first.state, "t2"))).toBe(true);
      expect(closesLastSimulator(closePanel(first.state, "t2"))).toBe(true);
      // A page closing beside the simulator leaves it on.
      expect(closesLastSimulator(closeArtifact(two, "t1", "k1"))).toBe(false);
    });

    it("starts the panel narrow, by device", () => {
      expect(simulatorPanelWidth("iPhone 17 Pro Max")).toBe(366);
      expect(simulatorPanelWidth(null)).toBe(366);
      expect(simulatorPanelWidth("iPad Pro 13-inch (M5)")).toBe(426);
      expect(simulatorPanelWidth("iPhone Duo")).toBe(566);
    });

    it("tells a device's family by its name", () => {
      expect(simulatorKind(null)).toBe("iphone");
      expect(simulatorKind("iPhone 17 Pro Max")).toBe("iphone");
      expect(simulatorKind("iPad Pro 13-inch (M5)")).toBe("ipad");
      expect(simulatorKind("iPhone Duo")).toBe("duo");
    });

    it("keeps only numbers under the three families from a store", () => {
      expect(
        parseSimulatorWidths({ iphone: 300, ipad: 450.5, duo: 700 }),
      ).toEqual({ iphone: 300, ipad: 450.5, duo: 700 });
      expect(
        parseSimulatorWidths({
          iphone: "300",
          ipad: Number.NaN,
          duo: null,
          watch: 200,
        }),
      ).toEqual({});
      expect(parseSimulatorWidths(undefined)).toEqual({});
      expect(parseSimulatorWidths([300])).toEqual({});
      expect(parseSimulatorWidths(42)).toEqual({});
    });

    const DUO = "79BD3AD2-9911-4935-B7F0-61DCD4D1C1DF";
    const IPAD = "C2DDE787-C23E-432A-9FB0-F52119B02E68";
    const shownDevice = (state: ArtifactsByTab) => {
      const item = state.t1.items.find((i) => i.key === "simulator:p1");
      return { title: item?.title, udid: item?.udid };
    };

    it("shows the device the command names, serve-sim's own otherwise", () => {
      expect(
        shownDevice(showSimulator({}, "t1", "p1", "iPhone Duo", DUO)),
      ).toEqual({ title: "iPhone Duo", udid: DUO });
      expect(
        shownDevice(showSimulator({}, "t1", "p1", "iPhone 17 Pro Max")),
      ).toEqual({ title: "iPhone 17 Pro Max", udid: undefined });
      // Anything but a UDID is no device.
      expect(
        showSimulator({}, "t1", "p1", null, "../grid").t1.items[0].udid,
      ).toBeUndefined();
    });

    it("moves to the next device named, keeps it when none is", () => {
      const served = showSimulator({}, "t1", "p1", null);
      // serve-sim's device gets its name when it comes.
      const named = nameSimulator(served, "p1", "iPhone 17 Pro Max", null);
      expect(shownDevice(named)).toEqual({
        title: "iPhone 17 Pro Max",
        udid: undefined,
      });
      const duo = nameSimulator(named, "p1", "iPhone Duo", DUO.toLowerCase());
      expect(shownDevice(duo)).toEqual({ title: "iPhone Duo", udid: DUO });
      // A command that names none: the Duo stays.
      expect(nameSimulator(duo, "p1", "iPhone 17 Pro Max", null)).toBe(duo);
      const ipad = nameSimulator(duo, "p1", "iPad Pro 13-inch (M5)", IPAD);
      expect(shownDevice(ipad)).toEqual({
        title: "iPad Pro 13-inch (M5)",
        udid: IPAD,
      });
      // A tab the user closed stays closed.
      const closed = closeArtifact(duo, "t1", "simulator:p1").state;
      expect(nameSimulator(closed, "p1", "iPad", IPAD)).toBe(closed);
    });

    it("puts the device in serve-sim's address, a UDID only", () => {
      expect(simulatorUrl(SIMULATOR_URL, DUO.toLowerCase())).toBe(
        `${SIMULATOR_URL}/?device=${DUO}`,
      );
      expect(simulatorUrl(SIMULATOR_URL, undefined)).toBe(SIMULATOR_URL);
      expect(simulatorUrl(SIMULATOR_URL, `${DUO}&x=1`)).toBe(SIMULATOR_URL);
    });

    it("says where serve-sim is missing: this Mac, or the Mac behind the PC", () => {
      expect(simulatorUnreachableText(true)).toContain("sur ce Mac");
      expect(simulatorUnreachableText(false)).toContain("le Mac est allumé");
    });
  });
});
