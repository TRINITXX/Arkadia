/**
 * The Chrome of Claude on the Mac, told to pc1 (lot 9c of
 * `docs/portage-mac.md`): which of its profiles is signed in to which Claude
 * account, as which browser (`chrome_mac_report`, src-tauri
 * `chrome_pairing`), so pc1 pairs each account with the Mac's Chrome while
 * Alexis is in front of it. pc1 asks for a profile it lacks
 * (`chrome-mac-setup`): the shell creates it and opens it on the
 * extension's page, then the page watches for its sign-in.
 *
 * The shell's commands (`mac_chrome_*`) run natively (`tauriShim.ts`). One
 * missing (an older shell) or failing changes nothing and shows nothing.
 * Outside the shell (Safari), none of it runs.
 */

import type { ClientLink } from "@/client/clientLink";
import {
  inMacShell,
  MAC_STATE_EVENT,
  type MacShellTarget,
} from "@/client/macShell";

/** pc1 → page, `{ email, name }` (`chrome_pairing::MAC_SETUP_EVENT`). */
export const MAC_CHROME_SETUP_EVENT = "chrome-mac-setup";
/** How often the profiles are read while Alexis is in front of the Mac. */
export const PROFILES_POLL_MS = 60_000;
/** How often a profile being set up is read, and for how long. */
export const SETUP_POLL_MS = 10_000;
export const SETUP_WATCH_MS = 10 * 60_000;

/** A profile of the Chrome of Claude, as `mac_chrome_profiles` gives it. */
export interface MacChromeProfile {
  dir: string;
  /** The Claude account its extension is signed in to, if any. */
  accountUuid: string | null;
  /** Its browser's id (`bridgeDeviceId`), if the extension ran. */
  deviceId: string | null;
  /**
   * Its extension's storage could not be read and the shell has no earlier
   * read of it: its ids are unknown, not absent. False from an older shell.
   */
  unread: boolean;
}

/** `mac_chrome_profiles`' whole answer. */
export interface MacChromeState {
  /** The Chrome of Claude runs. Unsaid (an older shell): taken as yes. */
  running: boolean;
  profiles: MacChromeProfile[];
}

/** A signed-in profile, as `chrome_mac_report` takes it. */
export interface ReportedProfile {
  accountUuid: string;
  deviceId: string;
}

/** pc1's ask for an account's profile. */
export interface MacChromeSetup {
  email: string;
  name: string;
}

/** Runs a command: the shell's `mac_chrome_*`, pc1's `chrome_mac_report`. */
export type MacChromeCall = (
  cmd: string,
  args?: Record<string, unknown>,
) => Promise<unknown>;

const record = (v: unknown): Record<string, unknown> | null =>
  typeof v === "object" && v !== null && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : null;

const idOrNull = (v: unknown): string | null =>
  typeof v === "string" && v ? v : null;

/** `mac_chrome_profiles`' answer, null when it is not one. */
export function parseProfiles(answer: unknown): MacChromeState | null {
  const state = record(answer);
  const profiles = state?.profiles;
  if (!Array.isArray(profiles)) return null;
  return {
    running: state?.running !== false,
    profiles: profiles.flatMap((entry) => {
      const p = record(entry);
      if (!p || typeof p.dir !== "string") return [];
      return [
        {
          dir: p.dir,
          accountUuid: idOrNull(p.accountUuid),
          deviceId: idOrNull(p.deviceId),
          unread: p.unread === true,
        },
      ];
    }),
  };
}

/**
 * Whether a read may be told to pc1: no profile unread. One unread could
 * be a signed-in profile left out, and pc1 would unready its account.
 */
export function readWhole(state: MacChromeState): boolean {
  return !state.profiles.some((p) => p.unread);
}

/**
 * Whether the Chrome of Claude must be started again: it stopped (quit,
 * crashed) while a profile of it is signed in.
 */
export function mustRestart(state: MacChromeState): boolean {
  return !state.running && signedIn(state.profiles).length > 0;
}

/** The profiles with both ids, in a stable order: what pc1 is told. */
export function signedIn(profiles: MacChromeProfile[]): ReportedProfile[] {
  return profiles
    .flatMap(({ accountUuid, deviceId }) =>
      accountUuid && deviceId ? [{ accountUuid, deviceId }] : [],
    )
    .sort(
      (a, b) =>
        a.accountUuid.localeCompare(b.accountUuid) ||
        a.deviceId.localeCompare(b.deviceId),
    );
}

/** Whether pc1 applied a report whole: only `{ complete: false }` says no. */
export function reportComplete(answer: unknown): boolean {
  return !(
    typeof answer === "object" &&
    answer !== null &&
    (answer as { complete?: unknown }).complete === false
  );
}

/** Whether pc1 must hear `next`: it is not the list it last took. */
export function reportChanged(
  last: ReportedProfile[] | null,
  next: ReportedProfile[],
): boolean {
  return last === null || JSON.stringify(last) !== JSON.stringify(next);
}

/** pc1's `chrome-mac-setup` payload, null when it is not one. */
export function parseSetup(payload: unknown): MacChromeSetup | null {
  const p = record(payload);
  if (!p || typeof p.email !== "string" || !p.email) return null;
  const name = typeof p.name === "string" && p.name ? p.name : p.email;
  return { email: p.email, name };
}

/** The profile folder `mac_chrome_setup` answers with. */
function setupDir(answer: unknown): string | null {
  return idOrNull(record(answer)?.dir);
}

/**
 * In the Mac shell: while Alexis is in front of the Mac, the Chrome of
 * Claude's signed-in profiles are loaded (`mac_chrome_start`) and reported
 * to pc1, at once then every `PROFILES_POLL_MS` when the list changed
 * (always the first after a load or a new socket, never a read with a
 * profile unread), the Chrome started again when it stopped; a profile pc1
 * asks for is set up and watched until it signs in. Returns the watch's end.
 */
export function watchMacChrome(
  target: MacShellTarget,
  link: Pick<ClientLink, "listen" | "subscribe" | "getView">,
  call: MacChromeCall,
): () => void {
  if (!inMacShell(target)) return () => {};
  let stopped = false;
  let present = false;
  let poll: ReturnType<typeof setInterval> | null = null;
  // The list pc1 last took; null: tell it the next one whatever it is.
  let lastSent: ReportedProfile[] | null = null;
  // Profiles being set up, by email: their reads and their deadline.
  const setups = new Map<string, () => void>();
  // One step at a time: two reports never cross on the way to pc1.
  let queue: Promise<void> = Promise.resolve();
  const serial = (step: () => Promise<void>) => {
    queue = queue.then(() => (stopped ? undefined : step()));
  };

  /** The shell's answer, undefined when it failed or does not exist. */
  async function quiet(cmd: string, args?: Record<string, unknown>) {
    try {
      return await call(cmd, args);
    } catch {
      return undefined;
    }
  }

  async function readProfiles(): Promise<MacChromeState | null> {
    return parseProfiles(await quiet("mac_chrome_profiles"));
  }

  /** A read with a profile unread is not told: pc1 keeps what it has. */
  async function report(state: MacChromeState): Promise<void> {
    if (!readWhole(state)) return;
    const next = signedIn(state.profiles);
    if (!reportChanged(lastSent, next)) return;
    try {
      const answer = await call("chrome_mac_report", { profiles: next });
      // Applied in part on pc1: sent again at the next read.
      lastSent = reportComplete(answer) ? next : null;
    } catch {
      // pc1 unreachable: told again at the next read.
      lastSent = null;
    }
  }

  // The Chrome of Claude stopped while Alexis is there (Cmd+Q, a crash):
  // started again, then read again.
  const tick = () =>
    serial(async () => {
      let state = await readProfiles();
      if (state && mustRestart(state)) {
        await quiet("mac_chrome_start");
        state = await readProfiles();
      }
      if (state) await report(state);
    });

  function arrive() {
    lastSent = null;
    serial(async () => {
      await quiet("mac_chrome_start");
    });
    tick();
    poll ??= setInterval(tick, PROFILES_POLL_MS);
  }

  function leave() {
    if (poll !== null) clearInterval(poll);
    poll = null;
  }

  const onState = (e: Event) => {
    const detail = record((e as CustomEvent<unknown>).detail);
    if (stopped || typeof detail?.present !== "boolean") return;
    if (detail.present === present) return;
    present = detail.present;
    if (present) arrive();
    else leave();
  };
  target.addEventListener(MAC_STATE_EVENT, onState);

  // A new socket to pc1 (its first included): the next list goes whatever
  // it is, read now while Alexis is there.
  let status = link.getView().status;
  const unsubscribe = link.subscribe(() => {
    const next = link.getView().status;
    const opened = next === "open" && status !== "open";
    status = next;
    if (!opened || stopped) return;
    lastSent = null;
    if (present) tick();
  });

  async function setUp({ email, name }: MacChromeSetup) {
    const dir = setupDir(await quiet("mac_chrome_setup", { email, name }));
    if (!dir || stopped) return;
    setups.get(email)?.();
    const check = () =>
      serial(async () => {
        const state = await readProfiles();
        const profile = state?.profiles.find((p) => p.dir === dir);
        if (!profile?.accountUuid || !profile.deviceId) return;
        // Another profile unread: no report yet, read again in 10 s.
        if (!state || !readWhole(state)) return;
        end();
        await quiet("mac_chrome_start");
        await report(state);
      });
    const reads = setInterval(check, SETUP_POLL_MS);
    const deadline = setTimeout(() => end(), SETUP_WATCH_MS);
    const end = () => {
      clearInterval(reads);
      clearTimeout(deadline);
      if (setups.get(email) === end) setups.delete(email);
    };
    setups.set(email, end);
    check();
  }

  const unlisten = link.listen(MAC_CHROME_SETUP_EVENT, (payload) => {
    const setup = parseSetup(payload);
    if (setup && !stopped) void setUp(setup);
  });

  return () => {
    stopped = true;
    leave();
    for (const end of [...setups.values()]) end();
    target.removeEventListener?.(MAC_STATE_EVENT, onState);
    unsubscribe();
    unlisten();
  };
}
