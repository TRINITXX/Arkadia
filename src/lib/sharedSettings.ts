/**
 * Alexis's tastes, kept the same on pc1 and on the Mac (his choice of
 * 17/12/2026). One change made on a machine reaches the other through the
 * peer link: each side adds its shared settings and the date of each one's
 * last change to the snapshot it already publishes, and applies what the
 * other's snapshot has newer (« the latest wins », by the setting's own date).
 *
 * Pure and dependency-free on purpose: scripts/mac-import-from-pc1.mjs imports
 * this file under plain Node (type stripping), so no `@/` alias, no runtime
 * import and no TypeScript syntax that is not erasable.
 */

/**
 * Store keys (src/store.ts) that are Alexis's tastes, the same on every
 * machine. Left out on purpose: `font` (its size suits pc1's screen), `useWebGPU`
 * (per GPU), `autoSwitchOnLimit` (account rotation runs on pc1 only), the legacy
 * `popupEnabled` (read only when `notifStyle` is absent), and every
 * state key (projects, tabs, open panel, quota, new-tab host).
 *
 * `toolbarButtons` and `promptButtons` (Alexis's buttons, nested folders
 * included) and `sleepAfterMs` (the idle chats' sleep delay, which lives in
 * the page's storage, not the store) joined on 17/12/2026.
 */
export const SHARED_SETTINGS = [
  "autoRestoreSession",
  "autoScrollReplyEnabled",
  "backgroundId",
  "customPalette",
  "editorProtocol",
  "messageFramesEnabled",
  "navRailEnabled",
  "notifFullscreen",
  "notifStyle",
  "notifWidth",
  "paletteId",
  "promptBarEnabled",
  "promptButtons",
  "scrollbackLines",
  "sleepAfterMs",
  "toolDensity",
  "toolbarButtons",
] as const;

export type SharedSettingKey = (typeof SHARED_SETTINGS)[number];

/**
 * Settings that were never dated when they joined the list: until one machine
 * dates its own, pc1's value wins (it is where Alexis makes these changes).
 * pc1 gives each a date of 1 ms, which beats the Mac's missing date (0) and
 * loses to any real change on either machine.
 */
const PC1_FIRST: readonly SharedSettingKey[] = [
  "promptButtons",
  "sleepAfterMs",
  "toolbarButtons",
];

/** Unix ms of each setting's last change by the user; a missing key is 0. */
export type SettingDates = Partial<Record<SharedSettingKey, number>>;

/** What a snapshot carries: the values and the date of each. */
export interface SharedSettingsPayload {
  values: Partial<Record<SharedSettingKey, unknown>>;
  at: SettingDates;
  /** Sent by a debug build only (`fromSameBuild`, sharedProjects.ts). */
  debug?: true;
}

/**
 * Validates one received value: the value as the store would hold it, or
 * `undefined` when it is not acceptable (the setting is then left alone).
 * Given by the caller (`validateSharedSetting`, src/store.ts) so this file
 * stays free of the store's own imports.
 */
export type ValidateSetting = (
  key: SharedSettingKey,
  raw: unknown,
) => unknown | undefined;

function isSharedKey(key: string): key is SharedSettingKey {
  return (SHARED_SETTINGS as readonly string[]).includes(key);
}

function isRecord(raw: unknown): raw is Record<string, unknown> {
  return typeof raw === "object" && raw !== null && !Array.isArray(raw);
}

/** A saved date map, read with the store's usual caution: anything unreadable is empty. */
export function readSettingDates(raw: unknown): SettingDates {
  const dates: SettingDates = {};
  if (!isRecord(raw)) return dates;
  for (const [key, at] of Object.entries(raw)) {
    if (isSharedKey(key) && typeof at === "number" && Number.isFinite(at))
      dates[key] = at;
  }
  return dates;
}

/**
 * The saved dates, completed on pc1 for the settings in `PC1_FIRST` that have
 * none (`isMac`: this machine is the Mac, which leaves them undated).
 */
export function seedFirstSync(
  dates: SettingDates,
  isMac: boolean,
): SettingDates {
  if (isMac) return dates;
  let seeded: SettingDates | null = null;
  for (const key of PC1_FIRST) {
    if (dates[key] !== undefined) continue;
    seeded ??= { ...dates };
    seeded[key] = 1;
  }
  return seeded ?? dates;
}

/**
 * The dates with `key` changed at `now`, never at or before the date it
 * already holds: after taking the other machine's date (whose clock may run
 * ahead), the user's next change must still be the newest.
 */
export function stampSetting(
  dates: SettingDates,
  key: SharedSettingKey,
  now: number,
): SettingDates {
  return { ...dates, [key]: Math.max(now, (dates[key] ?? 0) + 1) };
}

/** The shared settings out of a bag of values (the app's current state). */
export function pickSharedSettings(
  all: Partial<Record<SharedSettingKey, unknown>>,
): SharedSettingsPayload["values"] {
  const values: SharedSettingsPayload["values"] = {};
  for (const key of SHARED_SETTINGS) if (key in all) values[key] = all[key];
  return values;
}

export interface SettingsMerge {
  /** Values to apply (through the setters, so their effects run). */
  changes: Partial<Record<SharedSettingKey, unknown>>;
  /**
   * The dates after the merge: every adopted setting takes the date it came
   * with, never a new one (a fresh date would be echoed back and forth).
   */
  dates: SettingDates;
}

/**
 * What to take from the other machine's `incoming` payload (`unknown`: it
 * comes off the wire, from a build of any age). A setting is adopted when its
 * received date is strictly newer than ours; an equal date means nothing to
 * do. An adopted setting whose validated value is already ours only takes
 * the date. A value the validator refuses, a key outside `SHARED_SETTINGS`
 * and a date that is not a positive number are ignored.
 */
export function mergeSharedSettings(
  incoming: unknown,
  current: Partial<Record<SharedSettingKey, unknown>>,
  dates: SettingDates,
  validate: ValidateSetting,
): SettingsMerge {
  const merge: SettingsMerge = { changes: {}, dates };
  if (!isRecord(incoming) || !isRecord(incoming.values)) return merge;
  const values = incoming.values;
  const theirDates = isRecord(incoming.at) ? incoming.at : {};
  let next: SettingDates | null = null;
  for (const key of SHARED_SETTINGS) {
    const at = theirDates[key];
    if (typeof at !== "number" || !Number.isFinite(at) || at <= 0) continue;
    if (at <= (dates[key] ?? 0)) continue;
    if (!(key in values)) continue;
    const value = validate(key, values[key]);
    if (value === undefined) continue;
    next ??= { ...dates };
    next[key] = at;
    if (JSON.stringify(value) !== JSON.stringify(current[key]))
      merge.changes[key] = value;
  }
  if (next) merge.dates = next;
  return merge;
}
