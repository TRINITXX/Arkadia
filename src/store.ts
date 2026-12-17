import { invoke } from "@tauri-apps/api/core";
import { Store } from "@tauri-apps/plugin-store";
import { DEFAULT_CUSTOM_PALETTE } from "@/lib/palettes";
import { resolveBackgroundId } from "@/lib/backgrounds";
import { lastParts } from "@/lib/paths";
import { isMacOS } from "@/lib/platform";
import {
  DEFAULT_BACKGROUND_ID,
  DEFAULT_EDITOR_PROTOCOL,
  DEFAULT_NOTIF_STYLE,
  DEFAULT_NOTIF_WIDTH,
  DEFAULT_PALETTE_ID,
  DEFAULT_TERMINAL_FONT,
  DEFAULT_TOOL_DENSITY,
  MAX_FOLDER_DEPTH,
  NOTIF_WIDTH_MAX,
  NOTIF_WIDTH_MIN,
  SCROLLBACK_LINES_DEFAULT,
  SCROLLBACK_LINES_MAX,
  SCROLLBACK_LINES_MIN,
  type ActionButton,
  type BackgroundId,
  type CustomPalette,
  type EditorProtocol,
  type Host,
  type NotifStyle,
  type PaletteId,
  type Project,
  type TerminalFont,
  type ToolbarButton,
  type ToolDensity,
  type Workspace,
} from "@/types";
import {
  DAY_MS,
  HOUR_MS,
  ensureDurableOnLoad,
  pushBackupIfHealthy,
  type BackupFiles,
  type DurableSpec,
  type Entries,
  type KvStore,
} from "@/lib/durableStore";
import {
  normalizeSessionSnapshot,
  type SessionSnapshot,
} from "@/lib/sessionSnapshot";
import { storeIsHealthy } from "@/lib/storeHealth";
import {
  readSettingDates,
  type SettingDates,
  type SharedSettingKey,
} from "@/lib/sharedSettings";
import { validateButtons } from "@/lib/sharedButtons";
import {
  NO_PROJECT_SYNC,
  readProjectSync,
  type ProjectSync,
} from "@/lib/sharedProjects";
import { dedupeProjectsByPath } from "@/lib/externalAction";
import { isDebugBuild } from "@/lib/buildKind";
import { SLEEP_CHOICES } from "@chat-server/sleep";

// A `tauri dev` copy keeps its own file: it must never rewrite the daily
// instance's store.json (the tabs to restore, the usage-limit bookkeeping).
const STORE_BASE = import.meta.env.DEV ? "store.dev" : "store";
const STORE_FILE = `${STORE_BASE}.json`;
const LEGACY_LOCAL_STORAGE_KEY = "arkadia.v1";

const KEY_PROJECTS = "projects";
const KEY_WORKSPACES = "workspaces";
const KEY_ACTIVE_PROJECT = "activeProjectId";
const KEY_TOOLBAR_BUTTONS = "toolbarButtons";
const KEY_PROMPT_BUTTONS = "promptButtons";
const KEY_PROMPT_BAR_ENABLED = "promptBarEnabled";
const KEY_FONT = "font";
const KEY_PALETTE_ID = "paletteId";
const KEY_BACKGROUND_ID = "backgroundId";
const KEY_USE_WEBGPU = "useWebGPU";
const KEY_CUSTOM_PALETTE = "customPalette";
const KEY_EDITOR_PROTOCOL = "editorProtocol";
// Legacy on/off key, kept for read-only migration into KEY_NOTIF_STYLE.
const KEY_POPUP_ENABLED = "popupEnabled";
const KEY_NOTIF_STYLE = "notifStyle";
const KEY_NOTIF_FULLSCREEN = "notifFullscreen";
const KEY_NOTIF_WIDTH = "notifWidth";
const KEY_NAV_RAIL_ENABLED = "navRailEnabled";
const KEY_MESSAGE_FRAMES_ENABLED = "messageFramesEnabled";
const KEY_AUTO_SCROLL_REPLY = "autoScrollReplyEnabled";
const KEY_TOOL_DENSITY = "toolDensity";
const KEY_SIDEPANEL_OPEN = "sidepanelOpen";
const KEY_SCROLLBACK_LINES = "scrollbackLines";
const KEY_SESSION_SNAPSHOT = "sessionSnapshot";
const KEY_AUTO_RESTORE_SESSION = "autoRestoreSession";
const KEY_AUTO_SWITCH_ON_LIMIT = "autoSwitchOnLimit";
const KEY_NEW_TAB_HOST = "newTabHost";
const KEY_LIMIT_STATE = "limitState";
const KEY_SHARED_SETTING_DATES = "sharedSettingDates";
const KEY_PROJECT_SYNC = "projectSync";
/** A debug build's dates and tombstones (`isDebugBuild`): the Mac's debug
 *  app shares the installed one's store.json, and a test deletion saved
 *  under `projectSync` would be sent to pc1 by the installed app. */
const KEY_PROJECT_SYNC_DEBUG = "projectSyncDebug";

const FONT_SIZE_MIN = 10;
const FONT_SIZE_MAX = 28;
const VALID_PALETTE_IDS: PaletteId[] = [
  "wez",
  "wezterm",
  "dracula",
  "solarized-dark",
  "tokyo-night",
  "custom",
];
const VALID_EDITOR_PROTOCOLS: EditorProtocol[] = [
  "vscode",
  "cursor",
  "idea",
  "fleet",
];
const VALID_TOOL_DENSITIES: ToolDensity[] = ["compact", "preview", "full"];
const VALID_NOTIF_STYLES: NotifStyle[] = ["off", "mirror", "compact"];
const HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/;

export interface PersistedState {
  projects: Project[];
  workspaces: Workspace[];
  activeProjectId: string | null;
  toolbarButtons: ToolbarButton[];
  /** Bottom prompt-bar buttons: type/send text into the active Claude pane. */
  promptButtons: ToolbarButton[];
  /** Show the bottom prompt bar (on Claude panes only). */
  promptBarEnabled: boolean;
  font: TerminalFont;
  paletteId: PaletteId;
  /** Selected app-background preset (gradient + frosted glass, or "noir"). */
  backgroundId: BackgroundId;
  useWebGPU: boolean;
  customPalette: CustomPalette;
  editorProtocol: EditorProtocol;
  /**
   * Style of the background notification when Claude finishes / asks while
   * Arkadia is backgrounded: off / mirror (full popup) / compact (project·tab).
   */
  notifStyle: NotifStyle;
  /** Let the notification show even over a fullscreen app (game/video). */
  notifFullscreen: boolean;
  /** Compact-notification window width (logical px). */
  notifWidth: number;
  /** Show the message-navigation rail on the right of the terminal. */
  navRailEnabled: boolean;
  /** Draw the green/purple frames around conversation messages. */
  messageFramesEnabled: boolean;
  /** Scroll to the start of Claude's reply when it finishes. */
  autoScrollReplyEnabled: boolean;
  /** Default expand state of tool-call cards in the modern view. */
  toolDensity: ToolDensity;
  /** Show the project sidepanel (toggled from the toolbar). */
  sidepanelOpen: boolean;
  /** Per-pane scrollback line cap (mirrored to the Rust backend). */
  scrollbackLines: number;
  /** Open tabs at last save, for the on-demand "restore previous session". */
  sessionSnapshot: SessionSnapshot | null;
  /** Restore the previous session's tabs at launch, without the button. */
  autoRestoreSession: boolean;
  /** Move a Claude paused on a usage limit to the account with most room. */
  autoSwitchOnLimit: boolean;
  /** Which machine new tabs open on (the sidebar's two-logo switch). */
  newTabHost: Host;
  /**
   * When each shared taste last changed here (`SHARED_SETTINGS`): the other
   * machine's copy wins only when its date is newer. No date reads as 0.
   */
  sharedSettingDates: SettingDates;
  /**
   * When each project and workspace of the list common to pc1 and the Mac
   * last changed here, and the tombstones of the deleted ones
   * (`sharedProjects.ts`).
   */
  projectSync: ProjectSync;
}

const DEFAULT_STATE: PersistedState = {
  projects: [],
  workspaces: [],
  activeProjectId: null,
  toolbarButtons: [],
  promptButtons: [],
  promptBarEnabled: true,
  font: DEFAULT_TERMINAL_FONT,
  paletteId: DEFAULT_PALETTE_ID,
  backgroundId: DEFAULT_BACKGROUND_ID,
  useWebGPU: false,
  customPalette: DEFAULT_CUSTOM_PALETTE,
  editorProtocol: DEFAULT_EDITOR_PROTOCOL,
  notifStyle: DEFAULT_NOTIF_STYLE,
  notifFullscreen: false,
  notifWidth: DEFAULT_NOTIF_WIDTH,
  navRailEnabled: true,
  messageFramesEnabled: true,
  autoScrollReplyEnabled: true,
  toolDensity: DEFAULT_TOOL_DENSITY,
  sidepanelOpen: true,
  scrollbackLines: SCROLLBACK_LINES_DEFAULT,
  sessionSnapshot: null,
  autoRestoreSession: false,
  autoSwitchOnLimit: true,
  newTabHost: isMacOS ? "mac" : "pc1",
  sharedSettingDates: {},
  projectSync: NO_PROJECT_SYNC,
};

/** Reads a boolean store key, defaulting to `fallback`. */
function boolOr(raw: unknown, fallback: boolean): boolean {
  return typeof raw === "boolean" ? raw : fallback;
}

/** Validates the persisted machine for new tabs, falling back to this one. */
function normalizeNewTabHost(raw: unknown): Host {
  return raw === "pc1" || raw === "mac" ? raw : DEFAULT_STATE.newTabHost;
}

/** Validates a persisted tool-density value, falling back to the default. */
function normalizeToolDensity(raw: unknown): ToolDensity {
  if (
    typeof raw === "string" &&
    (VALID_TOOL_DENSITIES as string[]).includes(raw)
  ) {
    return raw as ToolDensity;
  }
  return DEFAULT_TOOL_DENSITY;
}

/**
 * Resolves the notification style. When the new `notifStyle` key is absent,
 * migrates from the legacy boolean `popupEnabled` (true/absent → "mirror",
 * false → "off") so existing users keep their prior behavior.
 */
function normalizeNotifStyle(
  raw: unknown,
  legacyPopupEnabled: unknown,
): NotifStyle {
  if (
    typeof raw === "string" &&
    (VALID_NOTIF_STYLES as string[]).includes(raw)
  ) {
    return raw as NotifStyle;
  }
  if (typeof legacyPopupEnabled === "boolean") {
    return legacyPopupEnabled ? "mirror" : "off";
  }
  return DEFAULT_NOTIF_STYLE;
}

/** Clamps the persisted compact-notification width to its allowed range. */
function normalizeNotifWidth(raw: unknown): number {
  if (typeof raw !== "number" || Number.isNaN(raw)) return DEFAULT_NOTIF_WIDTH;
  return Math.min(NOTIF_WIDTH_MAX, Math.max(NOTIF_WIDTH_MIN, Math.round(raw)));
}

/** Clamps the persisted scrollback line cap to its allowed range. */
function normalizeScrollbackLines(raw: unknown): number {
  if (typeof raw !== "number" || Number.isNaN(raw)) {
    return SCROLLBACK_LINES_DEFAULT;
  }
  return Math.min(
    SCROLLBACK_LINES_MAX,
    Math.max(SCROLLBACK_LINES_MIN, Math.round(raw)),
  );
}

/**
 * A shared taste received from the other machine, validated as `loadState`
 * reads it: the value as the store would hold it, or `undefined` when it is
 * not acceptable (wrong type, unknown id, bad colour). A number out of range
 * is clamped, as at load.
 */
export function validateSharedSetting(
  key: SharedSettingKey,
  raw: unknown,
): unknown | undefined {
  // The normalizers answer a default for what they refuse: a value that does
  // not come back as itself was not valid.
  const same = <T>(normalized: T): T | undefined =>
    normalized === raw ? normalized : undefined;
  const count = (normalize: (n: unknown) => number): number | undefined =>
    typeof raw === "number" && Number.isFinite(raw)
      ? normalize(raw)
      : undefined;
  switch (key) {
    case "autoRestoreSession":
    case "autoScrollReplyEnabled":
    case "messageFramesEnabled":
    case "navRailEnabled":
    case "notifFullscreen":
    case "promptBarEnabled":
      return typeof raw === "boolean" ? raw : undefined;
    case "backgroundId":
      // `resolveBackgroundId` tests with `in`: refuse names of Object.prototype.
      return typeof raw === "string" && !(raw in Object.prototype)
        ? same(resolveBackgroundId(raw))
        : undefined;
    case "paletteId":
      return same(normalizePaletteId(raw));
    case "editorProtocol":
      return same(normalizeEditorProtocol(raw));
    case "notifStyle":
      return same(normalizeNotifStyle(raw, undefined));
    case "toolDensity":
      return same(normalizeToolDensity(raw));
    case "notifWidth":
      return count(normalizeNotifWidth);
    case "scrollbackLines":
      return count(normalizeScrollbackLines);
    case "toolbarButtons":
    case "promptButtons":
      return validateButtons(raw);
    case "sleepAfterMs":
      // `null` is « never »: a value of its own, not a refusal.
      return raw === null ||
        (typeof raw === "number" && SLEEP_CHOICES.includes(raw))
        ? raw
        : undefined;
    case "customPalette": {
      if (typeof raw !== "object" || raw === null) return undefined;
      const x = raw as Record<string, unknown>;
      const palette = normalizeCustomPalette(raw);
      const ansi = Array.isArray(x.ansi) ? x.ansi : [];
      const exact =
        x.bg === palette.bg &&
        x.fg === palette.fg &&
        ansi.length === palette.ansi.length &&
        palette.ansi.every((c, i) => ansi[i] === c);
      return exact ? palette : undefined;
    }
  }
}

/**
 * Whole-file I/O in the app data dir (Rust `durable_file`): temp file, flush,
 * rename. Used for store.json itself and its backups, so a crash never leaves
 * a torn file. The plugin's in-place `save()` is never called on store.json;
 * the plugin still rewrites it once on exit, with the same content, and a
 * crash during that write is healed from the backups on the next launch.
 */
const durableFiles: BackupFiles = {
  read: (name) => invoke<string | null>("durable_file_read", { name }),
  write: (name, text) => invoke<void>("durable_file_write", { name, text }),
};

/**
 * Backups of store.json, alongside it: bak1 follows every save, bak2/bak3 are
 * refreshed at most once an hour, bak4/bak5 at most once a day, so one copy is
 * always at least 1 h old and one at least 24 h old. "Healthy" = the store has
 * been INITIALIZED by us (it carries a `projects` array, even an empty one). A
 * crash truncates the file so the plugin surfaces a completely empty cache (no
 * keys at all): that is the only unhealthy state, and the one that triggers a
 * restore on load. An empty `projects` list is a legitimate user state (they
 * deleted every project) and must persist — not be resurrected from an old
 * backup. See `storeIsHealthy`.
 */
const STORE_SPEC: DurableSpec = {
  base: STORE_BASE,
  tiers: [
    { slots: 1, spacingMs: 0 },
    { slots: 2, spacingMs: HOUR_MS },
    { slots: 2, spacingMs: DAY_MS },
  ],
  isHealthy: storeIsHealthy,
};

// One write of store.json at a time, each with the latest content: two saves
// racing could otherwise land the older one last.
let persistChain: Promise<void> = Promise.resolve();

/** Writes the store's whole content to its file (never in place). */
function persist(store: Store): Promise<void> {
  const run = persistChain.then(async () => {
    const data = Object.fromEntries(await store.entries());
    await durableFiles.write(STORE_FILE, JSON.stringify(data, null, 2));
  });
  persistChain = run.catch(() => {});
  return run;
}

/** The plugin store as the durable layer sees it, saved through `persist`. */
function durablePrimary(store: Store): KvStore {
  return {
    get: (key) => store.get(key),
    set: (key, value) => store.set(key, value),
    entries: () => store.entries() as Promise<Entries>,
    save: () => persist(store),
  };
}

let storePromise: Promise<Store> | null = null;

// NOTE: the popup window shares this exact Store instance — the plugin caches
// stores per path across windows. Only the main window may write it; the popup
// calls loadState({ heal: false }) so it never mutates this shared cache.
function getStore(): Promise<Store> {
  if (!storePromise) {
    storePromise = Store.load(STORE_FILE, {
      autoSave: false,
      defaults: {},
    }).then(async (store) => {
      if (import.meta.env.DEV) await seedDevStore(store);
      return store;
    });
  }
  return storePromise;
}

/**
 * First `tauri dev` run: start from the daily instance's projects and
 * settings, without its tabs to restore or its usage-limit bookkeeping.
 * store.json is only read here, never saved.
 */
async function seedDevStore(store: Store): Promise<void> {
  if ((await store.length()) > 0) return;
  const daily = await Store.load("store.json", {
    autoSave: false,
    defaults: {},
  });
  for (const [key, value] of await daily.entries()) {
    if (key === KEY_SESSION_SNAPSHOT || key === KEY_LIMIT_STATE) continue;
    await store.set(key, value);
  }
  await persist(store);
}

function normalizeAction(b: unknown): ActionButton {
  const x = (b ?? {}) as Record<string, unknown>;
  const action: ActionButton = {
    id: typeof x.id === "string" ? x.id : newButtonId(),
    kind: "action",
    label: typeof x.label === "string" ? x.label : "",
    icon: typeof x.icon === "string" ? x.icon : "",
    command: typeof x.command === "string" ? x.command : "",
    order: typeof x.order === "number" ? x.order : 0,
  };
  // Prompt-bar buttons carry a `submit` flag; the top toolbar omits it.
  if (typeof x.submit === "boolean") action.submit = x.submit;
  // Prompt-bar shortcut buttons ("keys" mode) carry captured PTY bytes + label.
  if (x.mode === "keys") action.mode = "keys";
  if (Array.isArray(x.keys)) {
    action.keys = x.keys.filter((n): n is number => typeof n === "number");
  }
  if (typeof x.keysLabel === "string") action.keysLabel = x.keysLabel;
  return action;
}

function normalizePaletteId(p: unknown): PaletteId {
  if (typeof p === "string" && (VALID_PALETTE_IDS as string[]).includes(p)) {
    return p as PaletteId;
  }
  return DEFAULT_PALETTE_ID;
}

function normalizeFont(f: unknown): TerminalFont {
  const x = (f ?? {}) as Record<string, unknown>;
  const family =
    typeof x.family === "string" && x.family.trim().length > 0
      ? x.family
      : DEFAULT_TERMINAL_FONT.family;
  const rawSize =
    typeof x.size === "number" ? x.size : DEFAULT_TERMINAL_FONT.size;
  const size = Math.min(
    FONT_SIZE_MAX,
    Math.max(FONT_SIZE_MIN, Math.round(rawSize)),
  );
  return { family, size };
}

function normalizeHex(s: unknown, fallback: string): string {
  if (typeof s !== "string") return fallback;
  return HEX_COLOR_RE.test(s) ? s : fallback;
}

function normalizeCustomPalette(p: unknown): CustomPalette {
  const x = (p ?? {}) as Record<string, unknown>;
  const ansiRaw = Array.isArray(x.ansi) ? x.ansi : [];
  const ansi: string[] = Array.from({ length: 16 }, (_, i) =>
    normalizeHex(ansiRaw[i], DEFAULT_CUSTOM_PALETTE.ansi[i]),
  );
  return {
    bg: normalizeHex(x.bg, DEFAULT_CUSTOM_PALETTE.bg),
    fg: normalizeHex(x.fg, DEFAULT_CUSTOM_PALETTE.fg),
    ansi,
  };
}

function normalizeEditorProtocol(p: unknown): EditorProtocol {
  if (
    typeof p === "string" &&
    (VALID_EDITOR_PROTOCOLS as string[]).includes(p)
  ) {
    return p as EditorProtocol;
  }
  return DEFAULT_EDITOR_PROTOCOL;
}

function normalizeProject(p: unknown): Project | null {
  const x = (p ?? {}) as Record<string, unknown>;
  if (typeof x.id !== "string" || typeof x.name !== "string") return null;
  return {
    id: x.id,
    name: x.name,
    path: typeof x.path === "string" ? x.path : "",
    color: typeof x.color === "string" ? x.color : PROJECT_COLORS[0],
    order: typeof x.order === "number" ? x.order : 0,
    workspaceId:
      typeof x.workspaceId === "string" && x.workspaceId.length > 0
        ? x.workspaceId
        : null,
    rootOrder: typeof x.rootOrder === "number" ? x.rootOrder : undefined,
    activeOrder: typeof x.activeOrder === "number" ? x.activeOrder : undefined,
  };
}

function normalizeWorkspace(w: unknown): Workspace | null {
  const x = (w ?? {}) as Record<string, unknown>;
  if (typeof x.id !== "string" || typeof x.name !== "string") return null;
  return {
    id: x.id,
    name: x.name,
    icon: typeof x.icon === "string" ? x.icon : undefined,
    order: typeof x.order === "number" ? x.order : 0,
    collapsed: typeof x.collapsed === "boolean" ? x.collapsed : false,
  };
}

function normalizeButton(b: unknown, depth = 0): ToolbarButton {
  const x = (b ?? {}) as Record<string, unknown>;
  if (x.kind === "folder") {
    const rawChildren = Array.isArray(x.children) ? x.children : [];
    const children: ToolbarButton[] =
      depth + 1 >= MAX_FOLDER_DEPTH
        ? rawChildren.map(normalizeAction)
        : rawChildren.map((c) => normalizeButton(c, depth + 1));
    return {
      id: typeof x.id === "string" ? x.id : newButtonId(),
      kind: "folder",
      label: typeof x.label === "string" ? x.label : "",
      icon: typeof x.icon === "string" ? x.icon : "folder",
      children,
      order: typeof x.order === "number" ? x.order : 0,
    };
  }
  return normalizeAction(x);
}

async function tryMigrateFromLocalStorage(
  store: Store,
): Promise<PersistedState | null> {
  try {
    const raw = localStorage.getItem(LEGACY_LOCAL_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<PersistedState>;
    // Legacy localStorage only ever held projects/activeProjectId/toolbarButtons;
    // everything else inherits the current defaults so adding a field to
    // PersistedState never silently skips the migration path.
    const state: PersistedState = {
      ...DEFAULT_STATE,
      projects: Array.isArray(parsed.projects)
        ? (parsed.projects.map(normalizeProject).filter(Boolean) as Project[])
        : [],
      activeProjectId: parsed.activeProjectId ?? null,
      toolbarButtons: Array.isArray(parsed.toolbarButtons)
        ? parsed.toolbarButtons.map((b) => normalizeButton(b))
        : [],
    };
    await store.set(KEY_PROJECTS, state.projects);
    await store.set(KEY_WORKSPACES, state.workspaces);
    await store.set(KEY_ACTIVE_PROJECT, state.activeProjectId);
    await store.set(KEY_TOOLBAR_BUTTONS, state.toolbarButtons);
    await store.set(KEY_FONT, state.font);
    await store.set(KEY_PALETTE_ID, state.paletteId);
    await store.set(KEY_USE_WEBGPU, state.useWebGPU);
    await store.set(KEY_CUSTOM_PALETTE, state.customPalette);
    await store.set(KEY_EDITOR_PROTOCOL, state.editorProtocol);
    await persist(store);
    localStorage.removeItem(LEGACY_LOCAL_STORAGE_KEY);
    return state;
  } catch {
    return null;
  }
}

export async function loadState(
  opts: { heal?: boolean } = {},
): Promise<PersistedState> {
  const store = await getStore();
  const heal = opts.heal ?? true;

  // Guard: if store.json is corrupt/empty but a healthy backup exists, restore
  // it into the store (and heal the file) before we read any keys below. The
  // popup passes { heal: false } so it only reads — never touches the shared file.
  await ensureDurableOnLoad(durableFiles, STORE_SPEC, durablePrimary(store), {
    heal,
  });

  const hasProjects = (await store.has(KEY_PROJECTS)) === true;
  if (!hasProjects) {
    const migrated = await tryMigrateFromLocalStorage(store);
    if (migrated) {
      // Seed a backup from the freshly-migrated legacy state.
      await pushBackupIfHealthy(
        durableFiles,
        STORE_SPEC,
        durablePrimary(store),
        {
          heal,
        },
      );
      return migrated;
    }
  }

  const rawProjects = (await store.get<unknown[]>(KEY_PROJECTS)) ?? [];
  const rawWorkspaces = (await store.get<unknown[]>(KEY_WORKSPACES)) ?? [];
  const activeProjectId =
    (await store.get<string | null>(KEY_ACTIVE_PROJECT)) ??
    DEFAULT_STATE.activeProjectId;
  const rawButtons = (await store.get<unknown[]>(KEY_TOOLBAR_BUTTONS)) ?? [];
  const rawPromptButtons =
    (await store.get<unknown[]>(KEY_PROMPT_BUTTONS)) ?? [];
  const rawPromptBarEnabled = await store.get<unknown>(KEY_PROMPT_BAR_ENABLED);
  const rawFont = await store.get<unknown>(KEY_FONT);
  const rawPaletteId = await store.get<unknown>(KEY_PALETTE_ID);
  const rawBackgroundId = await store.get<unknown>(KEY_BACKGROUND_ID);
  const rawUseWebGPU = await store.get<unknown>(KEY_USE_WEBGPU);
  const rawCustomPalette = await store.get<unknown>(KEY_CUSTOM_PALETTE);
  const rawEditorProtocol = await store.get<unknown>(KEY_EDITOR_PROTOCOL);
  const rawNotifStyle = await store.get<unknown>(KEY_NOTIF_STYLE);
  const rawPopupEnabled = await store.get<unknown>(KEY_POPUP_ENABLED);
  const rawNotifFullscreen = await store.get<unknown>(KEY_NOTIF_FULLSCREEN);
  const rawNotifWidth = await store.get<unknown>(KEY_NOTIF_WIDTH);
  const rawNavRailEnabled = await store.get<unknown>(KEY_NAV_RAIL_ENABLED);
  const rawMessageFrames = await store.get<unknown>(KEY_MESSAGE_FRAMES_ENABLED);
  const rawAutoScrollReply = await store.get<unknown>(KEY_AUTO_SCROLL_REPLY);
  const rawToolDensity = await store.get<unknown>(KEY_TOOL_DENSITY);
  const rawSidepanelOpen = await store.get<unknown>(KEY_SIDEPANEL_OPEN);
  const rawScrollbackLines = await store.get<unknown>(KEY_SCROLLBACK_LINES);
  const rawSessionSnapshot = await store.get<unknown>(KEY_SESSION_SNAPSHOT);
  const rawAutoRestoreSession = await store.get<unknown>(
    KEY_AUTO_RESTORE_SESSION,
  );
  const rawAutoSwitchOnLimit = await store.get<unknown>(
    KEY_AUTO_SWITCH_ON_LIMIT,
  );
  const rawNewTabHost = await store.get<unknown>(KEY_NEW_TAB_HOST);
  const rawSharedSettingDates = await store.get<unknown>(
    KEY_SHARED_SETTING_DATES,
  );
  const rawProjectSync = await store.get<unknown>(
    (await isDebugBuild()) ? KEY_PROJECT_SYNC_DEBUG : KEY_PROJECT_SYNC,
  );

  return {
    projects: dedupeProjectsByPath(
      Array.isArray(rawProjects)
        ? (rawProjects.map(normalizeProject).filter(Boolean) as Project[])
        : DEFAULT_STATE.projects,
    ),
    workspaces: Array.isArray(rawWorkspaces)
      ? (rawWorkspaces.map(normalizeWorkspace).filter(Boolean) as Workspace[])
      : DEFAULT_STATE.workspaces,
    activeProjectId,
    toolbarButtons: Array.isArray(rawButtons)
      ? rawButtons.map((b) => normalizeButton(b))
      : DEFAULT_STATE.toolbarButtons,
    promptButtons: Array.isArray(rawPromptButtons)
      ? rawPromptButtons.map((b) => normalizeButton(b))
      : DEFAULT_STATE.promptButtons,
    promptBarEnabled: boolOr(
      rawPromptBarEnabled,
      DEFAULT_STATE.promptBarEnabled,
    ),
    font: normalizeFont(rawFont),
    paletteId: normalizePaletteId(rawPaletteId),
    backgroundId: resolveBackgroundId(rawBackgroundId),
    useWebGPU:
      typeof rawUseWebGPU === "boolean"
        ? rawUseWebGPU
        : DEFAULT_STATE.useWebGPU,
    customPalette: normalizeCustomPalette(rawCustomPalette),
    editorProtocol: normalizeEditorProtocol(rawEditorProtocol),
    notifStyle: normalizeNotifStyle(rawNotifStyle, rawPopupEnabled),
    notifFullscreen: boolOr(rawNotifFullscreen, DEFAULT_STATE.notifFullscreen),
    notifWidth: normalizeNotifWidth(rawNotifWidth),
    navRailEnabled: boolOr(rawNavRailEnabled, DEFAULT_STATE.navRailEnabled),
    messageFramesEnabled: boolOr(
      rawMessageFrames,
      DEFAULT_STATE.messageFramesEnabled,
    ),
    autoScrollReplyEnabled: boolOr(
      rawAutoScrollReply,
      DEFAULT_STATE.autoScrollReplyEnabled,
    ),
    toolDensity: normalizeToolDensity(rawToolDensity),
    sidepanelOpen: boolOr(rawSidepanelOpen, DEFAULT_STATE.sidepanelOpen),
    scrollbackLines: normalizeScrollbackLines(rawScrollbackLines),
    sessionSnapshot: normalizeSessionSnapshot(rawSessionSnapshot),
    autoRestoreSession: boolOr(
      rawAutoRestoreSession,
      DEFAULT_STATE.autoRestoreSession,
    ),
    autoSwitchOnLimit: boolOr(
      rawAutoSwitchOnLimit,
      DEFAULT_STATE.autoSwitchOnLimit,
    ),
    newTabHost: normalizeNewTabHost(rawNewTabHost),
    sharedSettingDates: readSettingDates(rawSharedSettingDates),
    projectSync: readProjectSync(rawProjectSync),
  };
}

/** Usage-limit bookkeeping of the automatic account switch. */
export interface LimitState {
  /** Claude session id → Unix ms at which to resume it. */
  waits: Record<string, number>;
  /** Account id → Unix ms until which it is at its limit. */
  blocked: Record<string, number>;
  /**
   * A chat's Claude session id → Unix ms of its next look for a free
   * account (`useChatLimitSwitch`): a restart picks the wait up again.
   */
  chatWaits: Record<string, number>;
  /**
   * `LIMIT_STATE_VERSION` once written by this code: an older save may hold
   * a whole-account block taken from a « Fable limit » (12/11/2026).
   */
  version?: number;
}

/**
 * 2: a model's limit blocks that model alone (`modelBlockKey`).
 * 3: no block holds past one 5-hour window (`limitUntil`): the waits an
 * older save timed by a block till Monday are looked at again at once.
 */
export const LIMIT_STATE_VERSION = 3;

function numberRecord(raw: unknown): Record<string, number> {
  if (!raw || typeof raw !== "object") return {};
  return Object.fromEntries(
    Object.entries(raw).filter(
      ([, v]) => typeof v === "number" && Number.isFinite(v),
    ),
  ) as Record<string, number>;
}

export async function loadLimitState(): Promise<LimitState> {
  const store = await getStore();
  const raw = await store.get<{
    waits?: unknown;
    blocked?: unknown;
    chatWaits?: unknown;
    version?: unknown;
  }>(KEY_LIMIT_STATE);
  return {
    waits: numberRecord(raw?.waits),
    blocked: numberRecord(raw?.blocked),
    chatWaits: numberRecord(raw?.chatWaits),
    version: typeof raw?.version === "number" ? raw.version : undefined,
  };
}

/** Saved on each change, apart from the debounced `saveState`. */
export async function saveLimitState(state: LimitState): Promise<void> {
  const store = await getStore();
  await store.set(KEY_LIMIT_STATE, state);
  await persist(store);
}

export async function saveState(state: PersistedState): Promise<void> {
  const store = await getStore();
  await store.set(KEY_PROJECTS, state.projects);
  await store.set(KEY_WORKSPACES, state.workspaces);
  await store.set(KEY_ACTIVE_PROJECT, state.activeProjectId);
  await store.set(KEY_TOOLBAR_BUTTONS, state.toolbarButtons);
  await store.set(KEY_PROMPT_BUTTONS, state.promptButtons);
  await store.set(KEY_PROMPT_BAR_ENABLED, state.promptBarEnabled);
  await store.set(KEY_FONT, state.font);
  await store.set(KEY_PALETTE_ID, state.paletteId);
  await store.set(KEY_BACKGROUND_ID, state.backgroundId);
  await store.set(KEY_USE_WEBGPU, state.useWebGPU);
  await store.set(KEY_CUSTOM_PALETTE, state.customPalette);
  await store.set(KEY_EDITOR_PROTOCOL, state.editorProtocol);
  await store.set(KEY_NOTIF_STYLE, state.notifStyle);
  await store.set(KEY_NOTIF_FULLSCREEN, state.notifFullscreen);
  await store.set(KEY_NOTIF_WIDTH, state.notifWidth);
  await store.set(KEY_NAV_RAIL_ENABLED, state.navRailEnabled);
  await store.set(KEY_MESSAGE_FRAMES_ENABLED, state.messageFramesEnabled);
  await store.set(KEY_AUTO_SCROLL_REPLY, state.autoScrollReplyEnabled);
  await store.set(KEY_TOOL_DENSITY, state.toolDensity);
  await store.set(KEY_SIDEPANEL_OPEN, state.sidepanelOpen);
  await store.set(KEY_SCROLLBACK_LINES, state.scrollbackLines);
  await store.set(KEY_AUTO_RESTORE_SESSION, state.autoRestoreSession);
  await store.set(KEY_AUTO_SWITCH_ON_LIMIT, state.autoSwitchOnLimit);
  await store.set(KEY_NEW_TAB_HOST, state.newTabHost);
  await store.set(KEY_SHARED_SETTING_DATES, state.sharedSettingDates);
  await store.set(
    (await isDebugBuild()) ? KEY_PROJECT_SYNC_DEBUG : KEY_PROJECT_SYNC,
    state.projectSync,
  );
  // Never clobber the previous session's snapshot with an empty one: after a
  // relaunch the tabs start empty, and this key IS what "restore previous
  // session" reads.
  if (state.sessionSnapshot && state.sessionSnapshot.tabs.length > 0) {
    await store.set(KEY_SESSION_SNAPSHOT, state.sessionSnapshot);
  }
  await persist(store);
  // Copy a healthy snapshot into the time-spaced backups (main window only).
  await pushBackupIfHealthy(durableFiles, STORE_SPEC, durablePrimary(store), {
    heal: true,
  });
}

export function newProjectId() {
  return `proj-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

export function newWorkspaceId() {
  return `ws-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

export function newButtonId() {
  return `btn-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

export const PROJECT_COLORS = [
  "#ff6b6b",
  "#ee9b00",
  "#84c452",
  "#4ecdc4",
  "#4f9dff",
  "#c671ff",
  "#ff61a6",
  "#a8a8a8",
];

export function shortenPath(path: string): string {
  return lastParts(path);
}
