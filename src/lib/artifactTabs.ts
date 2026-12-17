/**
 * The artifacts of each Arkadia tab, shown as tabs of the artifact panel.
 * Pure state: the native windows (`artifact_view.rs`) follow it from
 * `ArtifactPanel` and from the keys these functions report as closed.
 *
 * A pane's Chrome window (`chrome_view.rs`) is a tab of the same panel, a
 * `kind: "chrome"` item. It belongs to its pane, not to the panel: closing
 * its tab or the panel only parks it, it is never parked here nor reported
 * as closed, and it does not count among the artifacts of a tab. OpenCLI's
 * window (X and Reddit) is one too, a `kind: "opencli"` item: one window for
 * every session, shown in the tab of the session that ran it last.
 *
 * The Mac's iOS simulator is a `kind: "simulator"` item: serve-sim's preview
 * page in a native window like an artifact's (`artifact_view.rs`), but no
 * claude.ai page: never parked nor counted among the artifacts, and its
 * window is reported as closed whenever its tab leaves.
 */

/** Oldest artifact of a tab closes beyond this: each one is a live page. */
export const MAX_ARTIFACTS_PER_TAB = 8;

export interface ArtifactItem {
  /** Unique for the app's lifetime; names the native window. */
  key: string;
  url: string;
  /** Claude account the page is signed in to (its own claude.ai session). */
  accountId: string;
  /** The page's own title, once it has loaded. */
  title: string | null;
  /** Bumped when Claude publishes the link again: the page reloads. */
  nonce: number;
  /** A pane's Chrome window rather than a claude.ai page (no url): Claude
   *  in Chrome's, or OpenCLI's. Or the Mac's iOS simulator (serve-sim). */
  kind?: "chrome" | "opencli" | "simulator";
  /** The pane whose Chrome window this is. */
  paneId?: string;
  /** The simulator's device (its UDID) once a command named one; absent,
   *  the device serve-sim serves. */
  udid?: string;
  /** Said above the window: Claude may browse in another window. */
  note?: string | null;
  /** A Chrome item whose Claude in Chrome drives the Mac's Chrome: that
   *  browser's id (a lowercase UUID). No pc1 window shows then. */
  macDevice?: string;
  /** On the Mac, a Chrome item of a pc1 pane: pc1's window filmed in the
   *  panel (lot 10 of `docs/portage-mac.md`), never a window of the Mac. */
  pc1Mirror?: boolean;
  /** The pane whose Claude published the page, else the one it was opened
   *  from: a reply sent from the page goes to that pane's chat. */
  fromPaneId?: string;
}

/** A Chrome window, not a page: Claude in Chrome's or OpenCLI's. */
export function isChrome(item: ArtifactItem | undefined): boolean {
  return item?.kind === "chrome" || item?.kind === "opencli";
}

/** A pane's Chrome item whose Claude browses in the Mac's Chrome. */
export function isMacChrome(item: ArtifactItem | undefined): boolean {
  return item?.kind === "chrome" && isChromeDevice(item.macDevice);
}

/** On the Mac, a pc1 pane's Chrome window filmed in the panel. */
export function isPc1Chrome(item: ArtifactItem | undefined): boolean {
  return item?.kind === "chrome" && item.pc1Mirror === true;
}

/** The Mac browser a Chrome item shows live in the panel: its `macDevice`
 *  on macOS (`mac`), where Claude's Chrome runs beside Arkadia
 *  (`mac_chrome`). None on Windows: that tab only says so. */
export function liveMacChrome(
  item: ArtifactItem | undefined,
  mac: boolean,
): string | undefined {
  return mac && item && isMacChrome(item) ? item.macDevice : undefined;
}

/** A Chrome tab on macOS that no session has taken to the Mac's Chrome
 *  yet: no window of pc1 is laid on the Mac's panel (`chrome_view`). */
export const MAC_CHROME_NONE =
  "Claude n'a pas encore navigué dans le Chrome du Mac.";

const CHROME_DEVICE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** A Claude in Chrome browser's id: a lowercase UUID, nothing else. */
export function isChromeDevice(value: unknown): value is string {
  return typeof value === "string" && CHROME_DEVICE.test(value);
}

/** The Mac's iOS simulator, serve-sim's preview page in a native window. */
export function isSimulator(item: ArtifactItem | undefined): boolean {
  return item?.kind === "simulator";
}

/** A claude.ai page, not a Chrome window nor the simulator: the only items
 *  parked and evicted by the panel. */
export function isPage(item: ArtifactItem | undefined): boolean {
  return !isChrome(item) && !isSimulator(item);
}

/** OpenCLI's window, in an « X / Reddit » tab. */
export function isOpenCli(item: ArtifactItem | undefined): boolean {
  return item?.kind === "opencli";
}

/** The key of pane `paneId`'s « X / Reddit » item. */
export function opencliKey(paneId: string): string {
  return `opencli:${paneId}`;
}

export const OPENCLI_WAITING =
  "La fenêtre d'OpenCLI s'affiche ici pendant ses recherches.";

/** Said in an « X / Reddit » tab: the window shows over it in the tab of
 *  the session that ran OpenCLI last (`owner`, its key), never in another. */
export function opencliText(key: string, owner: string | null): string {
  return key === owner
    ? OPENCLI_WAITING
    : "Fenêtre utilisée par une autre session";
}

/** Whether the panel holds a claude.ai page, not only a pane's Chrome. */
export function hasPages(tab: TabArtifacts | undefined): boolean {
  return (tab?.items ?? []).some(isPage);
}

/** Where serve-sim's preview page listens: on the Mac itself, and on the PC
 *  through an SSH tunnel to the Mac. Never framed by Arkadia's page: shown in
 *  a window that cannot call commands (`artifact_view.rs`). */
export const SIMULATOR_URL = "http://localhost:3200";

/** The same page over https, for the Mac page: WebKit refuses an http frame
 *  in pc1's https page, localhost included. A relay of the Mac's own,
 *  loopback only, with a certificate for localhost trusted by the Mac
 *  (`mac/sim-https/`). */
export const CLIENT_SIMULATOR_URL = "https://localhost:3201";

const UDID = /^[0-9A-F]{8}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{12}$/i;

/** A simulator's UDID (8-4-4-4-12 hexadecimal digits), nothing else. */
export function isUdid(value: unknown): value is string {
  return typeof value === "string" && UDID.test(value);
}

/** serve-sim's page at `base` showing device `udid` (`?device=`, the only
 *  query the Mac's relay lets another site load), else the device it
 *  serves. Anything but a UDID is ignored. */
export function simulatorUrl(base: string, udid: string | undefined): string {
  return isUdid(udid) ? `${base}/?device=${udid.toUpperCase()}` : base;
}

/** The key of pane `paneId`'s simulator item. */
export function simulatorKey(paneId: string): string {
  return `simulator:${paneId}`;
}

/** The simulator tab's body once serve-sim never answered. On the Mac it
 *  runs on that very Mac (the hook starts it with the next command on the
 *  simulator); on the PC it is reached through the Mac. */
export function simulatorUnreachableText(onMac: boolean): string {
  return onMac
    ? "Simulateur injoignable. serve-sim ne répond pas sur ce Mac : lancez une commande sur le simulateur, puis rechargez."
    : "Simulateur injoignable. Vérifiez que le Mac est allumé, puis rechargez.";
}

/** Said in the simulator tab when the device's name is not known yet. */
export const SIMULATOR_LABEL = "iPhone";

export type SimulatorKind = "iphone" | "ipad" | "duo";

/** The family of a device by its name: its width is remembered per family. */
export function simulatorKind(device: string | null): SimulatorKind {
  if (device && /\bDuo\b/i.test(device)) return "duo";
  return device?.startsWith("iPad") ? "ipad" : "iphone";
}

/** The least the panel may be dragged to while it shows the simulator, below
 *  the other tabs' 360 px: the device just shrinks. */
export const SIMULATOR_WIDTH_MIN = 280;

/** The panel's default width while it shows the simulator, plus the 6 px
 *  resize strip. With serve-sim's wordmark hidden, its device-name pill fits
 *  between the side buttons: measured on serve-sim 0.1.50 on 15/12/2026, an
 *  iPhone 17 Pro Max is clean from 364 px, an iPad Pro 13" from 400, and the
 *  iPhone Duo scales: serve-sim keeps a box of (width - 144) for its widest
 *  pose (open flat), so in the book pose it fills ~75 % of it; at 560 that is
 *  ~315 px wide, still usable, and wider leaves empty sides. */
export function simulatorPanelWidth(device: string | null): number {
  const content = { iphone: 360, ipad: 420, duo: 560 }[simulatorKind(device)];
  return content + 6;
}

/** The widths dragged per device family, as read from a store: only finite
 *  numbers under the three known keys, the rest dropped. */
export function parseSimulatorWidths(
  raw: unknown,
): Partial<Record<SimulatorKind, number>> {
  const out: Partial<Record<SimulatorKind, number>> = {};
  if (typeof raw !== "object" || raw === null) return out;
  const record = raw as Record<string, unknown>;
  for (const kind of ["iphone", "ipad", "duo"] as const) {
    const w = record[kind];
    if (typeof w === "number" && Number.isFinite(w)) out[kind] = w;
  }
  return out;
}

/** Whether `change` closed the last simulator tab of every Arkadia tab:
 *  nobody watches the Mac's simulator any more, it may shut down. */
export function closesLastSimulator(change: ArtifactChange): boolean {
  return (
    change.closed.some((key) => key.startsWith(simulatorKey(""))) &&
    !Object.values(change.state).some((tab) => tab.items.some(isSimulator))
  );
}

/** The key of pane `paneId`'s Chrome item (and native window). */
export function chromeKey(paneId: string): string {
  return `chrome:${paneId}`;
}

export interface TabArtifacts {
  /** The panel's tabs; none once the panel is closed. */
  items: ArtifactItem[];
  activeKey: string;
  /** The artifact on screen when the panel closed, kept loaded and hidden:
   *  its link opens it again at once. */
  parked?: ArtifactItem;
}

export type ArtifactsByTab = Record<string, TabArtifacts>;

export interface ArtifactChange {
  state: ArtifactsByTab;
  /** Native windows to close. */
  closed: string[];
}

/** Whether the tab shows the artifact panel (it may hold only a parked one). */
export function hasPanel(tab: TabArtifacts | undefined): boolean {
  return (tab?.items.length ?? 0) > 0;
}

/** How a link reaches the panel: clicked in a terminal, opened by Claude Code
 *  on a first publish, or republished (relayed by the `artifact-refresh`
 *  Claude Code hook, as Claude Code itself never reopens a republish). */
export type OpenSource = "click" | "publish" | "republish";

/** Opens `url` in tab `tabId`. A link already open there, or parked, comes
 *  forward: as it was on a click, reloaded when Claude published it. A new
 *  one becomes the tab's last and active artifact. A republish only reloads
 *  what the tab holds: a parked page reloads when it comes back, and a page
 *  the user closed stays closed. `paneId` is the pane the link comes from:
 *  the one that publishes it owns the page, a click only names an owner to
 *  a page that has none. */
export function openArtifact(
  state: ArtifactsByTab,
  tabId: string,
  url: string,
  accountId: string,
  newKey: () => string,
  source: OpenSource,
  paneId?: string,
): ArtifactChange {
  const current = state[tabId];
  const owned = (i: ArtifactItem): ArtifactItem => {
    const fromPaneId =
      source === "click" ? (i.fromPaneId ?? paneId) : (paneId ?? i.fromPaneId);
    return fromPaneId === i.fromPaneId ? i : { ...i, fromPaneId };
  };
  const bump = (i: ArtifactItem) =>
    source === "click" ? owned(i) : { ...owned(i), nonce: i.nonce + 1 };
  const same = current?.items.find((i) => i.url === url);
  if (current && same) {
    const items = current.items.map((i) => (i === same ? bump(i) : i));
    return {
      state: { ...state, [tabId]: { ...current, items, activeKey: same.key } },
      closed: [],
    };
  }
  const parked = current?.parked?.url === url ? current.parked : undefined;
  if (source === "republish") {
    if (!current || !parked) return { state, closed: [] };
    return {
      state: { ...state, [tabId]: { ...current, parked: bump(parked) } },
      closed: [],
    };
  }
  const added: ArtifactItem = parked
    ? bump(parked)
    : owned({ key: newKey(), url, accountId, title: null, nonce: 1 });
  const all = [...(current?.items ?? []), added];
  const pages = all.filter(isPage);
  const evicted = pages.slice(
    0,
    Math.max(0, pages.length - MAX_ARTIFACTS_PER_TAB),
  );
  return {
    state: {
      ...state,
      [tabId]: {
        items: all.filter((i) => !evicted.includes(i)),
        activeKey: added.key,
        parked: parked ? undefined : current?.parked,
      },
    },
    closed: evicted.map((i) => i.key),
  };
}

export function selectArtifact(
  state: ArtifactsByTab,
  tabId: string,
  key: string,
): ArtifactsByTab {
  const current = state[tabId];
  if (!current?.items.some((i) => i.key === key)) return state;
  return { ...state, [tabId]: { ...current, activeKey: key } };
}

/** Closes one artifact's tab; the neighbour on the right (else left) comes
 *  forward. The closed page stays parked, loaded and hidden, in place of the
 *  one parked before, which closes: its link opens it again at once. */
export function closeArtifact(
  state: ArtifactsByTab,
  tabId: string,
  key: string,
): ArtifactChange {
  const current = state[tabId];
  const index = current?.items.findIndex((i) => i.key === key) ?? -1;
  if (!current || index < 0) return { state, closed: [] };
  const items = current.items.filter((i) => i.key !== key);
  const activeKey =
    items.length === 0
      ? ""
      : current.activeKey === key
        ? items[Math.min(index, items.length - 1)].key
        : current.activeKey;
  if (!isPage(current.items[index])) {
    return {
      state: { ...state, [tabId]: { ...current, items, activeKey } },
      // The simulator's window goes with its tab; Chrome's stays.
      closed: isSimulator(current.items[index]) ? [key] : [],
    };
  }
  return {
    state: {
      ...state,
      [tabId]: { items, activeKey, parked: current.items[index] },
    },
    closed: current.parked ? [current.parked.key] : [],
  };
}

/** The panel closes: the artifact on screen stays parked (the one parked
 *  before closes), the others close. */
export function closePanel(
  state: ArtifactsByTab,
  tabId: string,
): ArtifactChange {
  const current = state[tabId];
  if (!current || !hasPanel(current)) return { state, closed: [] };
  const pages = current.items.filter(isPage);
  const simulators = current.items.filter(isSimulator).map((i) => i.key);
  const onScreen = current.items.find((i) => i.key === current.activeKey);
  // Chrome or the simulator on screen: the page parked before stays parked.
  if (!isPage(onScreen) || pages.length === 0) {
    return {
      state: { ...state, [tabId]: { ...current, items: [], activeKey: "" } },
      closed: [...pages.map((i) => i.key), ...simulators],
    };
  }
  const kept = onScreen ?? pages[0];
  const closed = [
    ...pages.filter((i) => i !== kept).map((i) => i.key),
    ...simulators,
  ];
  if (current.parked) closed.push(current.parked.key);
  return {
    state: { ...state, [tabId]: { items: [], activeKey: "", parked: kept } },
    closed,
  };
}

/** An Arkadia tab closed: its artifacts close with it, the parked one too. */
export function dropTab(state: ArtifactsByTab, tabId: string): ArtifactChange {
  const current = state[tabId];
  if (!current) return { state, closed: [] };
  const next = { ...state };
  delete next[tabId];
  // Every native window but a pane's Chrome.
  const keys = current.items.filter((i) => !isChrome(i)).map((i) => i.key);
  if (current.parked) keys.push(current.parked.key);
  return { state: next, closed: keys };
}

/** Artifact `key` while a panel shows it: never a parked page, which stays
 *  loaded and may still speak (its reply is said once, as it closes). */
export function shownArtifact(
  state: ArtifactsByTab,
  key: string,
): ArtifactItem | undefined {
  for (const current of Object.values(state)) {
    const item = current.items.find((i) => i.key === key);
    if (item) return item;
  }
  return undefined;
}

/** Closes artifact `key` in whichever tab shows it (it reported itself, by
 *  its key alone); nothing when no tab shows it any more. */
export function closeArtifactByKey(
  state: ArtifactsByTab,
  key: string,
): ArtifactChange {
  const tabId = Object.keys(state).find((id) =>
    state[id].items.some((i) => i.key === key),
  );
  return tabId ? closeArtifact(state, tabId, key) : { state, closed: [] };
}

export function setArtifactTitle(
  state: ArtifactsByTab,
  key: string,
  title: string,
): ArtifactsByTab {
  for (const [tabId, current] of Object.entries(state)) {
    if (current.parked?.key === key) {
      return {
        ...state,
        [tabId]: { ...current, parked: { ...current.parked, title } },
      };
    }
    if (!current.items.some((i) => i.key === key)) continue;
    const items = current.items.map((i) =>
      i.key === key ? { ...i, title } : i,
    );
    return { ...state, [tabId]: { ...current, items } };
  }
  return state;
}

/** Item `added` comes forward in tab `tabId`'s panel, added as its last tab
 *  when the panel did not show it. */
function showWindow(
  state: ArtifactsByTab,
  tabId: string,
  added: ArtifactItem,
): ArtifactsByTab {
  const current = state[tabId];
  const key = added.key;
  const items = current?.items ?? [];
  if (items.some((i) => i.key === key)) {
    return { ...state, [tabId]: { ...current!, activeKey: key } };
  }
  return {
    ...state,
    [tabId]: { ...current, items: [...items, added], activeKey: key },
  };
}

/** Pane `paneId`'s Chrome comes forward in tab `tabId`'s panel, added as
 *  its last tab when the panel did not show it: marked with `macDevice`
 *  when Claude browses in the Mac's Chrome (anything but a browser id is
 *  ignored). */
export function showChrome(
  state: ArtifactsByTab,
  tabId: string,
  paneId: string,
  accountId: string,
  macDevice?: string,
): ArtifactsByTab {
  return showWindow(state, tabId, {
    key: chromeKey(paneId),
    url: "",
    accountId,
    title: null,
    nonce: 1,
    kind: "chrome",
    paneId,
    note: null,
    ...(isChromeDevice(macDevice) ? { macDevice } : {}),
  });
}

/**
 * On the Mac, pc1 pane `paneId`'s « Chrome de pc1 » tab in tab `tabId`'s
 * panel (lot 10): it comes forward, added as the panel's last tab when it
 * did not show it. Not `forward`: only added, the panel's tab on screen
 * stays (none yet: this one), and one already there changes nothing.
 */
export function showPc1Chrome(
  state: ArtifactsByTab,
  tabId: string,
  paneId: string,
  forward = true,
): ArtifactsByTab {
  const added: ArtifactItem = {
    key: chromeKey(paneId),
    url: "",
    // pc1's window: signed in to no Claude account of the Mac's.
    accountId: "",
    title: "Chrome de pc1",
    nonce: 1,
    kind: "chrome",
    paneId,
    note: null,
    pc1Mirror: true,
  };
  if (forward) return showWindow(state, tabId, added);
  const current = state[tabId];
  const items = current?.items ?? [];
  if (items.some((i) => i.key === added.key)) return state;
  return {
    ...state,
    [tabId]: {
      ...current,
      items: [...items, added],
      activeKey: items.length > 0 ? current!.activeKey : added.key,
    },
  };
}

/** What the globe does to pc1 pane `paneId`'s « Chrome de pc1 » tab on the
 *  Mac: `hide` it while `panel` shows it, `show` it once pc1 announced the
 *  pane's window (`announced`), else `ask` pc1 to open one (its tab shows
 *  meanwhile). */
export type Pc1GlobeAction = "hide" | "show" | "ask";

export function pc1GlobeAction(
  panel: TabArtifacts | undefined,
  paneId: string,
  announced: boolean,
): Pc1GlobeAction {
  const key = chromeKey(paneId);
  const item = panel?.items.find((i) => i.key === key);
  if (panel?.activeKey === key && isPc1Chrome(item)) return "hide";
  return announced ? "show" : "ask";
}

/** Pane `paneId`'s Chrome item now browses in the Mac's Chrome, browser
 *  `macDevice`, or back on pc1 (null). The same state when nothing changes
 *  or no tab shows it; anything but a browser id reads as pc1. */
export function setChromeMac(
  state: ArtifactsByTab,
  paneId: string,
  macDevice: string | null,
): ArtifactsByTab {
  const key = chromeKey(paneId);
  const device = isChromeDevice(macDevice) ? macDevice : undefined;
  for (const [tabId, current] of Object.entries(state)) {
    const item = current.items.find((i) => i.key === key);
    if (!item) continue;
    if (item.macDevice === device) return state;
    const items = current.items.map((i) => {
      if (i.key !== key) return i;
      const { macDevice: _was, ...rest } = i;
      return device ? { ...rest, macDevice: device } : rest;
    });
    return { ...state, [tabId]: { ...current, items } };
  }
  return state;
}

/** How a chat's Chrome tab follows its `chrome_browser`: `device` for
 *  `setChromeMac`, `forward` when the tab may come forward. */
export interface ChromeMark {
  device: string | null;
  forward: boolean;
}

/** What a chat's `chrome_browser` (`where`, `deviceId`) does to its Chrome
 *  tab, `known` the Mac browser it is marked with: on the Mac, marked with
 *  the browser named (else the known one); back on pc1, unmarked. Only a
 *  live event brings it forward: a replay (`replaying`, page reloaded)
 *  marks it alone. null: nothing to do. */
export function chromeBrowserMark(
  where: "mac" | "pc1",
  deviceId: unknown,
  known: string | undefined,
  replaying: boolean,
): ChromeMark | null {
  if (where === "pc1") return known ? { device: null, forward: false } : null;
  const device = isChromeDevice(deviceId) ? deviceId : known;
  return device ? { device, forward: !replaying } : null;
}

/** Pane `paneId`'s « X / Reddit » tab comes forward in tab `tabId`'s panel,
 *  added as its last tab when the panel did not show it. */
export function showOpenCli(
  state: ArtifactsByTab,
  tabId: string,
  paneId: string,
): ArtifactsByTab {
  return showWindow(state, tabId, {
    key: opencliKey(paneId),
    url: "",
    // OpenCLI's profile is signed in to no Claude account.
    accountId: "",
    title: "X / Reddit",
    nonce: 1,
    kind: "opencli",
    paneId,
    note: null,
  });
}

/** Pane `paneId`'s simulator tab comes forward in tab `tabId`'s panel, added
 *  as its last tab when the panel did not show it. `device` is the
 *  simulator's name ("iPhone 17 Pro Max"), the tab's label once known;
 *  `udid` the device the command named, if any (else serve-sim's own). */
export function showSimulator(
  state: ArtifactsByTab,
  tabId: string,
  paneId: string,
  device: string | null,
  udid?: string | null,
): ArtifactsByTab {
  return showWindow(state, tabId, {
    key: simulatorKey(paneId),
    url: SIMULATOR_URL,
    // The page is served by the Mac: signed in to no Claude account.
    accountId: "",
    title: device,
    nonce: 1,
    kind: "simulator",
    paneId,
    note: null,
    ...(isUdid(udid) ? { udid: udid.toUpperCase() } : {}),
  });
}

/** A later command of pane `paneId` on the simulator: one that names a
 *  device (`udid`) moves its tab to it, label included; one that names none
 *  keeps the device the tab shows, and only names serve-sim's own device
 *  when the tab shows that one. A tab the user closed stays closed. */
export function nameSimulator(
  state: ArtifactsByTab,
  paneId: string,
  device: string | null,
  udid: string | null,
): ArtifactsByTab {
  const key = simulatorKey(paneId);
  if (isUdid(udid)) {
    return updateChrome(state, key, {
      title: device,
      udid: udid.toUpperCase(),
    });
  }
  const shown = Object.values(state)
    .flatMap((tab) => tab.items)
    .find((i) => i.key === key);
  if (!shown || shown.udid || !device) return state;
  return updateChrome(state, key, { title: device });
}

/** What Arkadia learnt of a Chrome or simulator item (profile or device
 *  name, note, the simulator's device). */
export function updateChrome(
  state: ArtifactsByTab,
  key: string,
  patch: Pick<Partial<ArtifactItem>, "title" | "note" | "udid">,
): ArtifactsByTab {
  for (const [tabId, current] of Object.entries(state)) {
    const item = current.items.find((i) => i.key === key);
    if (!item) continue;
    // Nothing new: the same state, no redraw (each Claude call tells it).
    const same = (Object.keys(patch) as (keyof typeof patch)[]).every(
      (k) => (item[k] ?? null) === (patch[k] ?? null),
    );
    if (same) return state;
    const items = current.items.map((i) =>
      i.key === key ? { ...i, ...patch } : i,
    );
    return { ...state, [tabId]: { ...current, items } };
  }
  return state;
}
