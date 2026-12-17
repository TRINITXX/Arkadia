// @vitest-environment happy-dom
import { act, createElement, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { RemoteSnapshot } from "@/lib/remoteSnapshot";
import { SHARED_SETTINGS, type SharedSettingKey } from "@/lib/sharedSettings";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

// Whether the build under test is a debug one: set before each mount, read
// once by `isDebugBuild` (so the module is loaded fresh each time).
const build = { debug: false };
vi.mock("@tauri-apps/api/core", () => ({
  invoke: (cmd: string) =>
    Promise.resolve(cmd === "debug_build" ? build.debug : undefined),
}));

type Api = ReturnType<
  typeof import("@/lib/useSharedSettings").useSharedSettings
>;
const api: { current: Api | null; paletteId: string } = {
  current: null,
  paletteId: "wez",
};
let root: Root | null = null;

/** A payload as it comes off the wire, `debug` marked or not. */
function wire(paletteId: string, at: number, debug: boolean): RemoteSnapshot {
  return {
    sharedSettings: JSON.parse(
      JSON.stringify({
        values: { paletteId },
        at: { paletteId: at },
        ...(debug ? { debug: true } : {}),
      }),
    ) as unknown,
  } as RemoteSnapshot;
}

async function mount(debug: boolean, peer: RemoteSnapshot | null) {
  build.debug = debug;
  vi.resetModules();
  const { useSharedSettings } = await import("@/lib/useSharedSettings");
  function Probe() {
    const [paletteId, setPaletteId] = useState("wez");
    const settings = Object.fromEntries(
      SHARED_SETTINGS.map((key: SharedSettingKey) => [
        key,
        key === "paletteId"
          ? { value: paletteId, set: setPaletteId }
          : { value: null, set: () => {} },
      ]),
    ) as Parameters<typeof useSharedSettings>[0]["settings"];
    api.current = useSharedSettings({ loaded: true, settings, peer });
    api.paletteId = paletteId;
    return null;
  }
  root = createRoot(document.createElement("div"));
  await act(async () => {
    root?.render(createElement(Probe));
  });
}

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  api.current = null;
});

describe("useSharedSettings across builds", () => {
  it("sends a debug build's settings marked, a release build's unmarked", async () => {
    await mount(true, null);
    expect(api.current?.payload?.debug).toBe(true);
    act(() => root?.unmount());
    await mount(false, null);
    expect(api.current?.payload).toBeDefined();
    expect(api.current?.payload).not.toHaveProperty("debug");
  });

  it("takes the other machine's newer setting from a build of the same kind", async () => {
    await mount(false, wire("dracula", 200, false));
    expect(api.paletteId).toBe("dracula");
    act(() => root?.unmount());
    await mount(true, wire("dracula", 200, true));
    expect(api.paletteId).toBe("dracula");
  });

  it("never takes a setting from a build of the other kind", async () => {
    await mount(false, wire("dracula", 200, true));
    expect(api.paletteId).toBe("wez");
    act(() => root?.unmount());
    await mount(true, wire("dracula", 200, false));
    expect(api.paletteId).toBe("wez");
  });
});
