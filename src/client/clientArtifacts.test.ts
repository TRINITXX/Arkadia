import { describe, expect, it } from "vitest";
import {
  pageUrl,
  shownArtifact,
  simulatorFrameView,
} from "@/client/clientArtifacts";
import { CLIENT_SIMULATOR_URL } from "@/lib/artifactTabs";
import type { RemoteArtifacts } from "@/lib/remoteSnapshot";

const panel = (activeKey: string): RemoteArtifacts => ({
  activeKey,
  items: [
    {
      key: "artifact-1",
      kind: "page",
      title: "Plan",
      url: "https://claude.ai/artifact/abc",
    },
    { key: "simulator:p1", kind: "simulator", title: "iPhone 17 Pro" },
    { key: "chrome:p1", kind: "chrome", title: null },
  ],
});

describe("shownArtifact", () => {
  it("shows pc1's item until one is picked here", () => {
    expect(shownArtifact(panel("chrome:p1"), "t1", null)?.key).toBe(
      "chrome:p1",
    );
    const pick = { tabId: "t1", key: "artifact-1", over: "chrome:p1" };
    expect(shownArtifact(panel("chrome:p1"), "t1", pick)?.key).toBe(
      "artifact-1",
    );
  });

  it("follows pc1 again once pc1 brings another item forward", () => {
    // The iPhone tab opened by itself on pc1 while the Mac showed a page.
    const pick = { tabId: "t1", key: "artifact-1", over: "chrome:p1" };
    expect(shownArtifact(panel("simulator:p1"), "t1", pick)?.key).toBe(
      "simulator:p1",
    );
  });

  it("keeps a pick to its own tab, and drops one whose item left", () => {
    const pick = { tabId: "t2", key: "artifact-1", over: "chrome:p1" };
    expect(shownArtifact(panel("chrome:p1"), "t1", pick)?.key).toBe(
      "chrome:p1",
    );
    const gone = { tabId: "t1", key: "artifact-9", over: "chrome:p1" };
    expect(shownArtifact(panel("chrome:p1"), "t1", gone)?.key).toBe(
      "chrome:p1",
    );
  });

  it("hands the panel a Chrome tab of the Mac's Chrome with its browser", () => {
    const mac = "43992401-827e-44a5-86b9-b79253c0cc09";
    const onMac: RemoteArtifacts = {
      activeKey: "chrome:p1",
      items: [
        { key: "chrome:p1", kind: "chrome", title: null, macDevice: mac },
      ],
    };
    expect(shownArtifact(onMac, "t1", null)?.macDevice).toBe(mac);
    expect(shownArtifact(panel("chrome:p1"), "t1", null)?.macDevice).toBe(
      undefined,
    );
  });

  it("falls back to the first item as the desktop panel, none without a panel", () => {
    expect(shownArtifact(panel("artifact-9"), "t1", null)?.key).toBe(
      "artifact-1",
    );
    expect(shownArtifact(undefined, "t1", null)).toBeUndefined();
    expect(
      shownArtifact({ activeKey: "", items: [] }, "t1", null),
    ).toBeUndefined();
  });
});

describe("pageUrl", () => {
  it("opens a page's web link only", () => {
    expect(
      pageUrl({
        key: "a",
        kind: "page",
        title: null,
        url: "https://claude.ai/artifact/abc",
      }),
    ).toBe("https://claude.ai/artifact/abc");
    for (const url of ["javascript:alert(1)", "file:///etc/passwd", "nope"]) {
      expect(pageUrl({ key: "a", kind: "page", title: null, url })).toBeNull();
    }
    expect(
      pageUrl({ key: "s", kind: "simulator", title: null, url: "http://x" }),
    ).toBeNull();
    expect(pageUrl(undefined)).toBeNull();
  });
});

describe("simulatorFrameView", () => {
  it("mounts the frame only once serve-sim answers", () => {
    expect(simulatorFrameView("waiting")).toEqual({
      mountFrame: false,
      notice: "starting",
    });
    expect(simulatorFrameView("ready")).toEqual({
      mountFrame: true,
      notice: null,
    });
  });

  it("mounts it anyway with the notice once the probe gives up", () => {
    expect(simulatorFrameView("unreachable")).toEqual({
      mountFrame: true,
      notice: "unreachable",
    });
  });
  it("frames the simulator over https: WebKit refuses http in pc1's https page", () => {
    expect(new URL(CLIENT_SIMULATOR_URL).protocol).toBe("https:");
    expect(new URL(CLIENT_SIMULATOR_URL).hostname).toBe("localhost");
  });
});
