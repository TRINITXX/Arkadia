import { readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * Whether a Claude in Chrome call's result names one of the session's tabs:
 * only then does the session's group exist, so the pane's window may close
 * its launch tab (`note_ran` in `src-tauri/src/chrome_view.rs`). A call that
 * opens none (`list_connected_browsers`, `select_browser`, a
 * `tabs_context_mcp` before any group) proves nothing: the launch tab was
 * then the window's only tab, and closing it closed the window, Claude's
 * group landing in another one (06/11/2026). `~/.claude/hooks/chrome-profile-open.ps1`
 * applies the same test in a terminal.
 */
export function callShowsTab(response: unknown): boolean {
  let text: string;
  try {
    text =
      typeof response === "string"
        ? response
        : (JSON.stringify(response) ?? "");
  } catch {
    return false;
  }
  // A tab's number, not the bare word: an error tells Claude to « get a
  // tabId first » with no tab anywhere.
  return /\btab ?id\b\\?"?\s*[:=]?\s*\d/i.test(text);
}

/**
 * When a pane stops waiting for Arkadia's answer to its Chrome request:
 * 12 s, or 60 s once Arkadia said it launches a window (`<id>.wait`,
 * `write_wait` in `src-tauri/src/chrome_view.rs`). A profile that is not
 * running takes seconds to start: at 12 s, the call went on without its
 * window and Claude's tabs opened outside the panel (13/11/2026).
 */
export function answerDeadline(askedAt: number, launching: boolean): number {
  return askedAt + (launching ? 60_000 : 12_000);
}

/**
 * The file whose age lets a pane ask for its Chrome window at most every
 * 20 s: the marker `~/.claude/hooks/chrome-profile-open.ps1` keeps for a
 * terminal, same folder, same name. Arkadia deletes it when the pane's
 * window closes (`forget_asked` in `src-tauri/src/chrome_view.rs`): Claude's
 * next call asks for a new window at once, else its new tab group was born
 * in the profile's last-focused window, the parked anchor or another
 * session's (12/11/2026).
 */
export function askedMarker(tmp: string, paneId: string): string {
  return join(tmp, "claude-chrome-panel", paneId.replace(/[^\w-]/g, ""));
}

/** The pid a chrome inbox marker (`ready`, `pairing`) holds, while that Arkadia runs; null otherwise. */
export function livePid(file: string): number | null {
  try {
    const pid = Number(readFileSync(file, "utf8").trim());
    if (!Number.isInteger(pid) || pid <= 0) return null;
    // Throws when no such process: an Arkadia gone since.
    process.kill(pid, 0);
    return pid;
  } catch {
    return null;
  }
}

/**
 * Whether the Arkadia answering an inbox (`readyPid`, its `ready` marker)
 * keeps the accounts' Chrome pairing: its `pairing` marker holds the same
 * live pid (`chrome_view.rs`, 15/12/2026). Only then is a request sent its
 * `engaged`, and its answer's `target` followed. An older Arkadia, or one
 * sharing the folder from before the Mac's Chrome, answers as it always did.
 */
export function inboxPaired(inbox: string, readyPid: number): boolean {
  return livePid(join(inbox, "pairing")) === readyPid;
}

/**
 * Arkadia's answer to a pane's Chrome request (`<id>.ack`, written by
 * `chrome_view.rs`). `target` and `deviceId` came with the Mac's Chrome
 * (15/12/2026): `target` "pc1" iff Arkadia prepared the pane's window on
 * pc1, "mac" when it prepared none there. `deviceId` is the browser the
 * account wants, whatever the target. Since 16/12/2026 a session of pc1
 * takes pc1's Chrome (the answer of a pc1 Arkadia names pc1's browser, and
 * "mac" only for a session still engaged on the Mac's Chrome, which the chat
 * then moves back); a session of the Mac takes the Mac's (the Mac's Arkadia
 * answers "mac" with its profile's browser). A chat switches to `deviceId`
 * (`browserToSelect`), which serves the Mac's chats on the Mac as well. An
 * older Arkadia leaves both out. The answer also carries `macDeviceId` on
 * "mac" (lot 9d), from the Mac's Arkadia only: the session's browser in the
 * Mac's Chrome, which marks the page's Chrome tab; never a browser to switch
 * to, it is not read here.
 */
export interface ChromeAnswer {
  profileStarted: boolean;
  target?: "pc1" | "mac";
  deviceId?: string;
}

/** The `<id>.ack` file's text as a `ChromeAnswer`; anything unreadable reads as an empty answer. */
export function parseChromeAnswer(raw: string): ChromeAnswer {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return { profileStarted: false };
  }
  if (typeof value !== "object" || value === null)
    return { profileStarted: false };
  const fields = value as Record<string, unknown>;
  const answer: ChromeAnswer = {
    profileStarted: fields.profileStarted === true,
  };
  if (fields.target === "pc1" || fields.target === "mac")
    answer.target = fields.target;
  if (typeof fields.deviceId === "string" && fields.deviceId !== "") {
    answer.deviceId = fields.deviceId;
  }
  return answer;
}

/** A browser Claude in Chrome reaches, as `Query.getChromeBrowsers` lists it. */
export interface ChromeBrowser {
  device_id: string;
  /** "macOS" for the Mac's Chrome (measured 15/12/2026). */
  os_platform: string;
  current: boolean;
}

/** The browsers of a `getChromeBrowsers` response; [] for any other shape. */
export function chromeBrowsersOf(response: unknown): ChromeBrowser[] {
  if (typeof response !== "object" || response === null) return [];
  const list = (response as { browsers?: unknown }).browsers;
  if (!Array.isArray(list)) return [];
  const browsers: ChromeBrowser[] = [];
  for (const item of list as unknown[]) {
    if (typeof item !== "object" || item === null) continue;
    const { device_id, os_platform, current } = item as Record<string, unknown>;
    if (typeof device_id === "string") {
      browsers.push({
        device_id,
        os_platform: typeof os_platform === "string" ? os_platform : "",
        current: current === true,
      });
    }
  }
  return browsers;
}

/**
 * How long a chat's Chrome must sit unused before it moves to the browser
 * Arkadia names (Alexis, 15/12/2026): a browser task under way keeps its
 * tabs, the move waits for its next call after this pause.
 */
export const CHROME_SWITCH_IDLE_MS = 2 * 60_000;

/**
 * Whether a chat's previous Chrome call (`lastCallAt`, its hook's start) is
 * recent enough to keep its browser for the call starting `now`: Arkadia is
 * then told the browser it is engaged in (`engaged`), and nothing switches.
 */
export function recentChromeCall(
  lastCallAt: number | undefined,
  now: number,
): boolean {
  return lastCallAt !== undefined && now - lastCallAt < CHROME_SWITCH_IDLE_MS;
}

/**
 * The browser a chat's running session should move to before its Chrome
 * call, or null to leave it where it is. Claude Code reads the account's
 * pairing only at a session's first Chrome call (measured 15/12/2026): a
 * chat already engaged needs `selectChromeBrowser` to move. Since
 * 16/12/2026 the browser Arkadia names is the machine's own (a chat of pc1
 * wants pc1's Chrome, a chat of the Mac the Mac's), so it moves a chat only
 * when the pairing changed under it, or back from the Mac's Chrome it was
 * engaged in before that day. Only to a connected browser that is not
 * already the session's, and only when the chat's previous Chrome call
 * (`lastCallAt`) is absent or older than `CHROME_SWITCH_IDLE_MS`.
 */
export function browserToSelect(
  wanted: string | undefined,
  browsers: readonly ChromeBrowser[],
  lastCallAt: number | undefined,
  now: number,
): string | null {
  if (!wanted) return null;
  const browser = browsers.find((b) => b.device_id === wanted);
  if (!browser || browser.current) return null;
  return recentChromeCall(lastCallAt, now) ? null : wanted;
}

/** Which machine's Chrome a chat's session browses in, for its chip. */
export type ChromeWhere = "mac" | "pc1";

/** The browser a chat's session browses in: its machine and its id. */
export interface ChromeFound {
  where: ChromeWhere;
  deviceId: string;
}

/**
 * The browser the session browses in once its call goes on: its current
 * one, or `selected` when `selectChromeBrowser` just moved it there. null
 * when no browser is the session's yet: the chip learns nothing.
 */
export function chromeFound(
  browsers: readonly ChromeBrowser[],
  selected: string | null,
): ChromeFound | null {
  const browser = browsers.find((b) =>
    selected === null ? b.current : b.device_id === selected,
  );
  if (!browser) return null;
  return {
    where: browser.os_platform === "macOS" ? "mac" : "pc1",
    deviceId: browser.device_id,
  };
}

/** Where the session browses once its call goes on (`chromeFound`'s machine). */
export function chromeWhere(
  browsers: readonly ChromeBrowser[],
  selected: string | null,
): ChromeWhere | null {
  return chromeFound(browsers, selected)?.where ?? null;
}

/**
 * What a chat tells the page of its browser: only a change from what it
 * last said, so every Chrome call does not repeat it (« tu sais toujours où
 * Claude navigue », Alexis, 15/12/2026). Never told yet (`lastSent`
 * undefined, a relaunched chat included): always something, unknown read as
 * pc1, where a session goes when nothing could be verified
 * (`needsPc1Window`). Else the page's chip kept « Chrome du Mac » from
 * before the relaunch.
 */
export function chromeWhereToSend(
  where: ChromeWhere | null,
  lastSent: ChromeWhere | undefined,
): ChromeWhere | null {
  if (lastSent === undefined) return where ?? "pc1";
  return where !== null && where !== lastSent ? where : null;
}

/** What a chat told the page of its browser (`chrome_browser`). */
export interface ChromeTold {
  where: ChromeWhere;
  /** The Mac browser's id, on the Mac only: the panel's Chrome tab shows it (lot 9d). */
  deviceId?: string;
}

/**
 * What a chat tells the page of its browser now: the machine as
 * `chromeWhereToSend` decides, with the Mac browser's id when it is the
 * Mac's; also a change of Mac browser while the machine stays the Mac.
 * null when nothing changed.
 */
export function chromeToTell(
  found: ChromeFound | null,
  last: ChromeTold | undefined,
): ChromeTold | null {
  const where = chromeWhereToSend(found?.where ?? null, last?.where);
  const onMac = found?.where === "mac" ? found.deviceId : undefined;
  if (where === "mac") return onMac ? { where, deviceId: onMac } : { where };
  if (where !== null) return { where };
  // Still the Mac, another of its browsers: the tab follows it.
  if (onMac && last?.where === "mac" && onMac !== last.deviceId) {
    return { where: "mac", deviceId: onMac };
  }
  return null;
}

/**
 * Whether a chat must ask Arkadia again, at once, for pc1's window: Arkadia
 * sent it to the Mac (`target` "mac", no window prepared on pc1) but its
 * session browses on pc1 after the switch decision, or nowhere known
 * (`where` null: controls missing, failed or late, Mac not connected).
 * Without it, Claude's tabs land on pc1 outside any window of the pane.
 */
export function needsPc1Window(
  target: ChromeAnswer["target"],
  where: ChromeWhere | null,
): boolean {
  return target === "mac" && where !== "mac";
}

/**
 * Whether a second request to Arkadia still fits the hook's budget: at
 * least a plain answer's wait (`answerDeadline`) before `deadline`. Its
 * wait is then cut at `deadline`, a window being launched included.
 */
export function askFits(now: number, deadline: number): boolean {
  return answerDeadline(now, false) <= deadline;
}

/** Each SDK control request (`getChromeBrowsers`, `selectChromeBrowser`) waits this long at most. */
export const CHROME_CONTROL_MS = 5_000;

/**
 * What the Chrome PreToolUse hook may spend, from its start, before its last
 * control request: under the hook's 80 s timeout, which would fail the call.
 */
export const CHROME_HOOK_BUDGET_MS = 75_000;

/** Whether one more control request, at its longest, still ends by `deadline`. */
export function controlFits(now: number, deadline: number): boolean {
  return now + CHROME_CONTROL_MS <= deadline;
}
