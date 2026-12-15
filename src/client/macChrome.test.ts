import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ClientStatus } from "@/client/clientLink";
import {
  MAC_CHROME_SETUP_EVENT,
  mustRestart,
  parseProfiles,
  parseSetup,
  PROFILES_POLL_MS,
  readWhole,
  reportChanged,
  reportComplete,
  SETUP_POLL_MS,
  SETUP_WATCH_MS,
  signedIn,
  watchMacChrome,
  type MacChromeProfile,
} from "@/client/macChrome";
import { MAC_STATE_EVENT, type MacShellTarget } from "@/client/macShell";

const A = "0f1e2d3c-4b5a-4968-8778-695a4b3c2d1e";
const B = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
const DEV_A = "f3ca8448-d8c4-4fce-af37-e86631744e33";
const DEV_B = "43992401-827e-44a5-86b9-b79253c0cc09";

const profile = (
  dir: string,
  accountUuid: string | null,
  deviceId: string | null,
  unread = false,
): MacChromeProfile => ({ dir, accountUuid, deviceId, unread });

describe("parseProfiles", () => {
  it("reads the shell's answer and drops what is not a profile", () => {
    expect(
      parseProfiles({
        running: false,
        profiles: [
          { dir: "Profile 1", accountUuid: A, deviceId: DEV_A, unread: false },
          { dir: "Profile 2", accountUuid: null, deviceId: "", unread: true },
          { accountUuid: B, deviceId: DEV_B },
          "Profile 3",
        ],
      }),
    ).toEqual({
      running: false,
      profiles: [
        profile("Profile 1", A, DEV_A),
        profile("Profile 2", null, null, true),
      ],
    });
  });

  it("reads an older shell's answer: running, nothing unread", () => {
    expect(
      parseProfiles({
        profiles: [{ dir: "Profile 1", accountUuid: A, deviceId: DEV_A }],
      }),
    ).toEqual({ running: true, profiles: [profile("Profile 1", A, DEV_A)] });
  });

  it("refuses an answer without a list", () => {
    expect(parseProfiles(undefined)).toBeNull();
    expect(parseProfiles({ running: false })).toBeNull();
    expect(parseProfiles([profile("Profile 1", A, DEV_A)])).toBeNull();
  });
});

describe("signedIn", () => {
  it("keeps the profiles with both ids, in a stable order", () => {
    expect(
      signedIn([
        profile("Profile 2", B, DEV_B),
        profile("Profile 3", A, null),
        profile("Profile 4", null, DEV_A),
        profile("Profile 1", A, DEV_A),
      ]),
    ).toEqual([
      { accountUuid: A, deviceId: DEV_A },
      { accountUuid: B, deviceId: DEV_B },
    ]);
  });
});

describe("readWhole", () => {
  it("refuses a read with a profile unread", () => {
    const one = [profile("Profile 1", A, DEV_A)];
    expect(readWhole({ running: true, profiles: one })).toBe(true);
    expect(readWhole({ running: true, profiles: [] })).toBe(true);
    expect(
      readWhole({
        running: true,
        profiles: [...one, profile("Profile 2", null, null, true)],
      }),
    ).toBe(false);
  });
});

describe("mustRestart", () => {
  it("starts a stopped Chrome that has a signed-in profile", () => {
    const one = [profile("Profile 1", A, DEV_A)];
    expect(mustRestart({ running: false, profiles: one })).toBe(true);
    expect(mustRestart({ running: true, profiles: one })).toBe(false);
    expect(
      mustRestart({
        running: false,
        profiles: [
          profile("Profile 1", A, null),
          profile("Profile 2", null, null),
        ],
      }),
    ).toBe(false);
  });
});

describe("reportChanged", () => {
  const list = [{ accountUuid: A, deviceId: DEV_A }];

  it("tells pc1 a new list, and the first one whatever it is", () => {
    expect(reportChanged(null, [])).toBe(true);
    expect(reportChanged(list, [])).toBe(true);
    expect(reportChanged(list, [{ accountUuid: A, deviceId: DEV_B }])).toBe(
      true,
    );
    expect(reportChanged(list, [{ accountUuid: A, deviceId: DEV_A }])).toBe(
      false,
    );
  });
});

describe("parseSetup", () => {
  it("reads pc1's ask, the email standing for a missing name", () => {
    expect(parseSetup({ email: "a@x.fr", name: "Minifashion" })).toEqual({
      email: "a@x.fr",
      name: "Minifashion",
    });
    expect(parseSetup({ email: "a@x.fr" })).toEqual({
      email: "a@x.fr",
      name: "a@x.fr",
    });
    expect(parseSetup({ name: "x" })).toBeNull();
    expect(parseSetup(null)).toBeNull();
  });
});

/** A `window` stub, a link whose socket state the test drives, a shell. */
function harness(options: { inShell?: boolean } = {}) {
  const listeners = new Map<string, ((e: Event) => void)[]>();
  const target: MacShellTarget = {
    ...(options.inShell === false
      ? {}
      : { __ARKADIA_MAC_SHELL__: { version: 1 } }),
    addEventListener(type, listener) {
      listeners.set(type, [...(listeners.get(type) ?? []), listener]);
    },
    removeEventListener(type, listener) {
      listeners.set(
        type,
        (listeners.get(type) ?? []).filter((l) => l !== listener),
      );
    },
  };
  let status: ClientStatus = "open";
  const subs = new Set<() => void>();
  const handlers = new Map<string, (payload: unknown) => void>();
  const link = {
    getView: () => ({ status, snapshot: null }),
    subscribe(cb: () => void) {
      subs.add(cb);
      return () => subs.delete(cb);
    },
    listen(event: string, handler: (payload: unknown) => void) {
      handlers.set(event, handler);
      return () => handlers.delete(event);
    },
  };
  // What the shell answers now; a command missing throws, as an older
  // shell does.
  let profiles: MacChromeProfile[] = [];
  let running = true;
  const missing = new Set<string>();
  let pc1Down = false;
  let partial = false;
  const calls: [string, unknown][] = [];
  const call = vi.fn(async (cmd: string, args?: Record<string, unknown>) => {
    calls.push([cmd, args]);
    if (missing.has(cmd)) throw new Error(`command ${cmd} not found`);
    if (cmd === "mac_chrome_profiles") return { running, profiles };
    if (cmd === "mac_chrome_start") {
      running = true;
      return { loaded: [] };
    }
    if (cmd === "mac_chrome_setup")
      return { dir: "Profile 9", created: true, opened: true };
    if (cmd === "chrome_mac_report" && pc1Down) throw "Arkadia injoignable";
    if (cmd === "chrome_mac_report") return { complete: !partial };
    return undefined;
  });
  const stop = watchMacChrome(target, link, call);
  const fire = (present: boolean) => {
    for (const l of listeners.get(MAC_STATE_EVENT) ?? [])
      l(new CustomEvent(MAC_STATE_EVENT, { detail: { present } }));
  };
  const setStatus = (next: ClientStatus) => {
    status = next;
    for (const cb of subs) cb();
  };
  const reports = () =>
    calls.filter(([cmd]) => cmd === "chrome_mac_report").map(([, a]) => a);
  const names = () => calls.map(([cmd]) => cmd);
  return {
    listeners,
    handlers,
    calls,
    call,
    stop,
    fire,
    setStatus,
    reports,
    names,
    setProfiles: (next: MacChromeProfile[]) => (profiles = next),
    setRunning: (next: boolean) => (running = next),
    missing,
    setPc1Down: (down: boolean) => (pc1Down = down),
    setPartial: (next: boolean) => (partial = next),
  };
}

describe("watchMacChrome", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("does nothing outside the shell", () => {
    const h = harness({ inShell: false });
    expect(h.listeners.size).toBe(0);
    expect(h.handlers.size).toBe(0);
    h.fire(true);
    expect(h.call).not.toHaveBeenCalled();
  });

  it("loads the profiles, then reports the signed-in ones when Alexis arrives", async () => {
    const h = harness();
    h.setProfiles([
      profile("Profile 1", A, DEV_A),
      profile("Profile 2", null, null),
    ]);
    h.fire(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(h.names()).toEqual([
      "mac_chrome_start",
      "mac_chrome_profiles",
      "chrome_mac_report",
    ]);
    expect(h.reports()).toEqual([
      { profiles: [{ accountUuid: A, deviceId: DEV_A }] },
    ]);
  });

  it("reads every minute while Alexis is there, and reports a change only", async () => {
    const h = harness();
    h.setProfiles([profile("Profile 1", A, DEV_A)]);
    h.fire(true);
    // The shell's beat repeats the state: no new start.
    h.fire(true);
    await vi.advanceTimersByTimeAsync(PROFILES_POLL_MS);
    expect(h.names().filter((n) => n === "mac_chrome_start")).toHaveLength(1);
    expect(h.names().filter((n) => n === "mac_chrome_profiles")).toHaveLength(
      2,
    );
    expect(h.reports()).toHaveLength(1);

    h.setProfiles([
      profile("Profile 1", A, DEV_A),
      profile("Profile 2", B, DEV_B),
    ]);
    await vi.advanceTimersByTimeAsync(PROFILES_POLL_MS);
    expect(h.reports()).toHaveLength(2);

    // Away: no more reads.
    h.fire(false);
    const before = h.calls.length;
    await vi.advanceTimersByTimeAsync(PROFILES_POLL_MS * 3);
    expect(h.calls).toHaveLength(before);
  });

  it("sends a report pc1 applied in part again at the next read", async () => {
    const h = harness();
    h.setProfiles([profile("Profile 1", A, DEV_A)]);
    h.setPartial(true);
    h.fire(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(h.reports()).toHaveLength(1);
    h.setPartial(false);
    await vi.advanceTimersByTimeAsync(PROFILES_POLL_MS);
    expect(h.reports()).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(PROFILES_POLL_MS);
    expect(h.reports()).toHaveLength(2);
  });

  it("reads pc1's answer as complete unless it says otherwise", () => {
    expect(reportComplete({ complete: false })).toBe(false);
    expect(reportComplete({ complete: true })).toBe(true);
    expect(reportComplete(undefined)).toBe(true);
  });

  it("reports again on a new socket to pc1, and after a report pc1 missed", async () => {
    const h = harness();
    h.setProfiles([profile("Profile 1", A, DEV_A)]);
    h.setPc1Down(true);
    h.fire(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(h.reports()).toHaveLength(1);
    // pc1 back: the next read tells it, though nothing changed.
    h.setPc1Down(false);
    await vi.advanceTimersByTimeAsync(PROFILES_POLL_MS);
    expect(h.reports()).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(PROFILES_POLL_MS);
    expect(h.reports()).toHaveLength(2);

    // A reconnect reads and reports at once.
    h.setStatus("lost");
    h.setStatus("open");
    await vi.advanceTimersByTimeAsync(0);
    expect(h.reports()).toHaveLength(3);
    // A snapshot on the same socket is no reconnect.
    h.setStatus("open");
    await vi.advanceTimersByTimeAsync(0);
    expect(h.reports()).toHaveLength(3);
  });

  it("sets a profile up, then starts and reports it once signed in", async () => {
    const h = harness();
    h.setProfiles([profile("Profile 9", null, null)]);
    h.handlers.get(MAC_CHROME_SETUP_EVENT)?.({
      email: "a@x.fr",
      name: "Minifashion",
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(h.calls[0]).toEqual([
      "mac_chrome_setup",
      { email: "a@x.fr", name: "Minifashion" },
    ]);
    expect(h.reports()).toHaveLength(0);

    await vi.advanceTimersByTimeAsync(SETUP_POLL_MS * 3);
    expect(h.names().filter((n) => n === "mac_chrome_profiles")).toHaveLength(
      4,
    );
    expect(h.reports()).toHaveLength(0);

    h.setProfiles([profile("Profile 9", A, DEV_A)]);
    await vi.advanceTimersByTimeAsync(SETUP_POLL_MS);
    expect(h.names().slice(-3)).toEqual([
      "mac_chrome_profiles",
      "mac_chrome_start",
      "chrome_mac_report",
    ]);
    expect(h.reports()).toEqual([
      { profiles: [{ accountUuid: A, deviceId: DEV_A }] },
    ]);
    // Signed in: the watch ends.
    const before = h.calls.length;
    await vi.advanceTimersByTimeAsync(SETUP_POLL_MS * 5);
    expect(h.calls).toHaveLength(before);
  });

  it("stops watching a profile that never signs in after ten minutes", async () => {
    const h = harness();
    h.setProfiles([profile("Profile 9", null, null)]);
    h.handlers.get(MAC_CHROME_SETUP_EVENT)?.({ email: "a@x.fr", name: "a" });
    await vi.advanceTimersByTimeAsync(SETUP_WATCH_MS);
    const reads = h.names().filter((n) => n === "mac_chrome_profiles").length;
    // The read at once, then one every 10 s.
    expect(reads).toBe(SETUP_WATCH_MS / SETUP_POLL_MS + 1);
    await vi.advanceTimersByTimeAsync(SETUP_POLL_MS * 3);
    expect(h.names().filter((n) => n === "mac_chrome_profiles")).toHaveLength(
      reads,
    );
  });

  it("tells pc1 nothing of a read with a profile unread, then the next whole one", async () => {
    const h = harness();
    h.setProfiles([profile("Profile 1", A, DEV_A)]);
    h.fire(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(h.reports()).toHaveLength(1);

    // Profile 1's storage unread: its account is not told gone.
    h.setProfiles([profile("Profile 1", null, null, true)]);
    await vi.advanceTimersByTimeAsync(PROFILES_POLL_MS * 2);
    expect(h.reports()).toHaveLength(1);
    // Read again: still signed in, the same list, nothing to tell.
    h.setProfiles([profile("Profile 1", A, DEV_A)]);
    await vi.advanceTimersByTimeAsync(PROFILES_POLL_MS);
    expect(h.reports()).toHaveLength(1);

    // A first read unread after a new socket: the next whole one goes.
    h.setProfiles([
      profile("Profile 1", A, DEV_A),
      profile("Profile 2", null, null, true),
    ]);
    h.setStatus("lost");
    h.setStatus("open");
    await vi.advanceTimersByTimeAsync(0);
    expect(h.reports()).toHaveLength(1);
    h.setProfiles([
      profile("Profile 1", A, DEV_A),
      profile("Profile 2", B, DEV_B),
    ]);
    await vi.advanceTimersByTimeAsync(PROFILES_POLL_MS);
    expect(h.reports()).toEqual([
      { profiles: [{ accountUuid: A, deviceId: DEV_A }] },
      {
        profiles: [
          { accountUuid: A, deviceId: DEV_A },
          { accountUuid: B, deviceId: DEV_B },
        ],
      },
    ]);
  });

  it("starts the Chrome of Claude again when it stopped while Alexis is there", async () => {
    const h = harness();
    h.setProfiles([profile("Profile 1", A, DEV_A)]);
    h.fire(true);
    await vi.advanceTimersByTimeAsync(0);
    const before = h.calls.length;

    // Cmd+Q: the next read starts it, reads again and reports.
    h.setRunning(false);
    h.setStatus("lost");
    h.setStatus("open");
    await vi.advanceTimersByTimeAsync(0);
    expect(h.names().slice(before)).toEqual([
      "mac_chrome_profiles",
      "mac_chrome_start",
      "mac_chrome_profiles",
      "chrome_mac_report",
    ]);

    // Running: no start at the minute's read.
    await vi.advanceTimersByTimeAsync(PROFILES_POLL_MS);
    expect(h.names().filter((n) => n === "mac_chrome_start")).toHaveLength(2);

    // Stopped with no profile signed in: nothing to start.
    h.setRunning(false);
    h.setProfiles([profile("Profile 1", null, null)]);
    await vi.advanceTimersByTimeAsync(PROFILES_POLL_MS);
    expect(h.names().filter((n) => n === "mac_chrome_start")).toHaveLength(2);
  });

  it("keeps watching a profile signed in while another is unread", async () => {
    const h = harness();
    h.setProfiles([
      profile("Profile 9", A, DEV_A),
      profile("Profile 1", null, null, true),
    ]);
    h.handlers.get(MAC_CHROME_SETUP_EVENT)?.({ email: "a@x.fr", name: "a" });
    await vi.advanceTimersByTimeAsync(SETUP_POLL_MS);
    expect(h.reports()).toHaveLength(0);
    expect(h.names()).not.toContain("mac_chrome_start");

    h.setProfiles([
      profile("Profile 9", A, DEV_A),
      profile("Profile 1", B, DEV_B),
    ]);
    await vi.advanceTimersByTimeAsync(SETUP_POLL_MS);
    expect(h.reports()).toHaveLength(1);
  });

  it("breaks nothing with an older shell", async () => {
    const h = harness();
    for (const cmd of [
      "mac_chrome_start",
      "mac_chrome_profiles",
      "mac_chrome_setup",
    ])
      h.missing.add(cmd);
    h.fire(true);
    h.handlers.get(MAC_CHROME_SETUP_EVENT)?.({ email: "a@x.fr", name: "a" });
    await vi.advanceTimersByTimeAsync(PROFILES_POLL_MS);
    expect(h.reports()).toHaveLength(0);
    // No setup watch was started.
    expect(h.names().filter((n) => n === "mac_chrome_profiles")).toHaveLength(
      2,
    );
  });

  it("stops everything when asked", async () => {
    const h = harness();
    h.fire(true);
    await vi.advanceTimersByTimeAsync(0);
    h.stop();
    const before = h.calls.length;
    await vi.advanceTimersByTimeAsync(PROFILES_POLL_MS * 2);
    expect(h.calls).toHaveLength(before);
    expect(h.handlers.size).toBe(0);
    expect(h.listeners.get(MAC_STATE_EVENT)).toEqual([]);
  });
});
