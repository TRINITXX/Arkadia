import { describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  answerDeadline,
  askedMarker,
  askFits,
  browserToSelect,
  callShowsTab,
  chromeBrowsersOf,
  CHROME_SWITCH_IDLE_MS,
  chromeFound,
  chromeToTell,
  chromeWhere,
  chromeWhereToSend,
  controlFits,
  CHROME_HOOK_BUDGET_MS,
  inboxPaired,
  needsPc1Window,
  parseChromeAnswer,
  recentChromeCall,
} from "@chat-server/chromePanel";

describe("answerDeadline", () => {
  it("waits for a window being launched far longer than for a plain answer", () => {
    // Chrome reopened after going down: the profile took over 12 s to
    // start, the call went on and Claude's tabs opened outside the panel
    // (13/11/2026).
    expect(answerDeadline(1_000, false)).toBe(13_000);
    expect(answerDeadline(1_000, true)).toBeGreaterThanOrEqual(1_000 + 40_000);
  });
});

describe("callShowsTab", () => {
  it("counts a call whose result names one of the session's tabs", () => {
    // tabs_context_mcp with createIfEmpty, then a navigate (06/11/2026).
    expect(
      callShowsTab([
        {
          type: "text",
          text: '{"availableTabs":[{"tabId":879386302,"title":"New Tab"}],"tabGroupId":1404881381}',
        },
      ]),
    ).toBe(true);
    expect(
      callShowsTab({
        content: [
          {
            type: "text",
            text: "Navigated to https://example.com/\n- Executed on tabId: 879386302",
          },
        ],
      }),
    ).toBe(true);
    expect(callShowsTab("Created new tab. Tab ID: 879386149")).toBe(true);
  });

  it("never counts a call that opened no tab: the launch tab is the window's only one", () => {
    // The first call of the Cockpit session closed its window (06/11/2026).
    expect(
      callShowsTab([
        {
          type: "text",
          text: '[{"deviceId":"b1602f70","name":"Browser 1","osPlatform":"Windows","isLocal":true,"inUse":true}]',
        },
      ]),
    ).toBe(false);
    expect(
      callShowsTab([
        {
          type: "text",
          text: "No MCP tab groups found. Use createIfEmpty: true to create a group.",
        },
      ]),
    ).toBe(false);
    expect(callShowsTab('{"tabGroupId":1}')).toBe(false);
    expect(
      callShowsTab([
        {
          type: "text",
          text: "Browser extension is not connected. Please ensure the Claude browser extension is installed and running.",
        },
      ]),
    ).toBe(false);
    expect(
      callShowsTab([
        {
          type: "text",
          text: "The hidden tabs_context_mcp lookup did not respond within 8s; call tabs_context_mcp explicitly to get a tabId first.",
        },
      ]),
    ).toBe(false);
    expect(callShowsTab(undefined)).toBe(false);
  });
});

describe("askedMarker", () => {
  it("names the 20 s marker as the PowerShell hook and Arkadia do", () => {
    // `$env:ARKADIA_PANE_ID -replace '[^\w-]', ''`, and `asked_marker`.
    expect(askedMarker("T", "631e166b-34b4-424e-81da-6deed7dea66e")).toBe(
      join("T", "claude-chrome-panel", "631e166b-34b4-424e-81da-6deed7dea66e"),
    );
    expect(askedMarker("T", "../a b")).toBe(
      join("T", "claude-chrome-panel", "ab"),
    );
  });
});

describe("parseChromeAnswer", () => {
  it("reads the Mac's target and device, and an older Arkadia's answer without them", () => {
    expect(
      parseChromeAnswer(
        '{"profile":"A","steered":false,"profileStarted":false,"target":"mac","deviceId":"d-mac"}',
      ),
    ).toEqual({ profileStarted: false, target: "mac", deviceId: "d-mac" });
    expect(
      parseChromeAnswer('{"profile":"A","steered":true,"profileStarted":true}'),
    ).toEqual({ profileStarted: true });
    expect(parseChromeAnswer("not json")).toEqual({ profileStarted: false });
  });
});

describe("chromeBrowsersOf", () => {
  it("keeps the browsers of a getChromeBrowsers response, nothing of another shape", () => {
    expect(
      chromeBrowsersOf({
        browsers: [
          {
            device_id: "a",
            name: "pc1",
            os_platform: "Windows",
            current: true,
          },
          {
            device_id: "b",
            name: "Mac",
            os_platform: "macOS",
            current: false,
          },
          { name: "no id" },
        ],
      }),
    ).toEqual([
      { device_id: "a", os_platform: "Windows", current: true },
      { device_id: "b", os_platform: "macOS", current: false },
    ]);
    expect(chromeBrowsersOf(null)).toEqual([]);
    expect(chromeBrowsersOf({ browsers: "a" })).toEqual([]);
  });
});

describe("browserToSelect", () => {
  const now = 1_000_000;
  const browsers = [
    { device_id: "pc1", os_platform: "Windows", current: true },
    { device_id: "mac", os_platform: "macOS", current: false },
  ];

  it("moves a chat that never called Chrome", () => {
    expect(browserToSelect("mac", browsers, undefined, now)).toBe("mac");
  });

  it("leaves a chat whose Chrome was used in the last 2 min: its task keeps its tabs", () => {
    expect(browserToSelect("mac", browsers, now - 30_000, now)).toBeNull();
  });

  it("moves a chat whose Chrome sat unused for 2 min", () => {
    expect(
      browserToSelect("mac", browsers, now - CHROME_SWITCH_IDLE_MS, now),
    ).toBe("mac");
  });

  it("never selects a browser that is not connected", () => {
    expect(browserToSelect("gone", browsers, undefined, now)).toBeNull();
  });

  it("leaves a chat already in the wanted browser", () => {
    expect(browserToSelect("pc1", browsers, undefined, now)).toBeNull();
  });

  it("does nothing without a device id (an older Arkadia)", () => {
    expect(browserToSelect(undefined, browsers, undefined, now)).toBeNull();
  });
});

describe("chromeWhere", () => {
  const browsers = [
    { device_id: "pc1", os_platform: "Windows", current: true },
    { device_id: "mac", os_platform: "macOS", current: false },
  ];

  it("names the session's current browser, or the one just selected", () => {
    expect(chromeWhere(browsers, null)).toBe("pc1");
    expect(chromeWhere(browsers, "mac")).toBe("mac");
  });

  it("says nothing while no browser is the session's yet", () => {
    expect(
      chromeWhere(
        browsers.map((b) => ({ ...b, current: false })),
        null,
      ),
    ).toBeNull();
  });
});

describe("chromeWhereToSend", () => {
  it("tells the page only a change of browser", () => {
    expect(chromeWhereToSend("mac", undefined)).toBe("mac");
    expect(chromeWhereToSend("mac", "mac")).toBeNull();
    expect(chromeWhereToSend("pc1", "mac")).toBe("pc1");
    expect(chromeWhereToSend(null, "mac")).toBeNull();
  });

  it("always tells a chat never told yet, unknown as pc1: a relaunch leaves no stale « Chrome du Mac »", () => {
    expect(chromeWhereToSend(null, undefined)).toBe("pc1");
    expect(chromeWhereToSend("pc1", undefined)).toBe("pc1");
  });
});

describe("chromeFound", () => {
  const MAC = "43992401-827e-44a5-86b9-b79253c0cc09";
  const browsers = [
    { device_id: "pc1", os_platform: "Windows", current: true },
    { device_id: MAC, os_platform: "macOS", current: false },
  ];

  it("names the session's browser with its id, its machine as chromeWhere", () => {
    expect(chromeFound(browsers, null)).toEqual({
      where: "pc1",
      deviceId: "pc1",
    });
    expect(chromeFound(browsers, MAC)).toEqual({ where: "mac", deviceId: MAC });
    expect(chromeFound(browsers, "gone")).toBeNull();
  });
});

describe("chromeToTell", () => {
  const MAC = "43992401-827e-44a5-86b9-b79253c0cc09";
  const OTHER_MAC = "5b0c5d1e-1111-4a2b-9c3d-0123456789ab";
  const onMac = { where: "mac" as const, deviceId: MAC };
  const onPc1 = { where: "pc1" as const, deviceId: "pc1-id" };

  it("tells the Mac with its browser's id, pc1 without any", () => {
    expect(chromeToTell(onMac, undefined)).toEqual(onMac);
    expect(chromeToTell(onMac, { where: "pc1" })).toEqual(onMac);
    expect(chromeToTell(onPc1, onMac)).toEqual({ where: "pc1" });
    expect(chromeToTell(null, undefined)).toEqual({ where: "pc1" });
  });

  it("tells another browser of the Mac, the machine unchanged", () => {
    expect(chromeToTell({ where: "mac", deviceId: OTHER_MAC }, onMac)).toEqual({
      where: "mac",
      deviceId: OTHER_MAC,
    });
  });

  it("tells nothing when nothing changed, or nothing is known", () => {
    expect(chromeToTell(onMac, onMac)).toBeNull();
    expect(chromeToTell(onPc1, { where: "pc1" })).toBeNull();
    expect(chromeToTell(null, onMac)).toBeNull();
  });
});

describe("needsPc1Window", () => {
  it("asks again for pc1's window when sent to the Mac but staying on pc1 or nowhere known", () => {
    expect(needsPc1Window("mac", "pc1")).toBe(true);
    expect(needsPc1Window("mac", null)).toBe(true);
    expect(needsPc1Window("mac", "mac")).toBe(false);
    expect(needsPc1Window("pc1", null)).toBe(false);
  });
});

describe("askFits", () => {
  it("skips a second request to Arkadia without a plain answer's wait left in the hook's budget", () => {
    const deadline = CHROME_HOOK_BUDGET_MS;
    expect(askFits(deadline - 12_000, deadline)).toBe(true);
    expect(askFits(deadline - 11_000, deadline)).toBe(false);
  });
});

describe("inboxPaired", () => {
  it("follows Arkadia's target only when its pairing marker holds its own live pid", () => {
    const inbox = mkdtempSync(join(tmpdir(), "chrome-inbox-"));
    try {
      // An older Arkadia writes no `pairing` marker.
      expect(inboxPaired(inbox, process.pid)).toBe(false);
      writeFileSync(join(inbox, "pairing"), String(process.pid));
      expect(inboxPaired(inbox, process.pid)).toBe(true);
      // Another Arkadia sharing the folder answers through `ready`.
      expect(inboxPaired(inbox, process.pid + 1)).toBe(false);
      writeFileSync(join(inbox, "pairing"), "0");
      expect(inboxPaired(inbox, 0)).toBe(false);
    } finally {
      rmSync(inbox, { recursive: true, force: true });
    }
  });
});

describe("chromeBrowsersOf and chromeWhere", () => {
  it("reads the Mac's browser from a getChromeBrowsers response as measured", () => {
    // Shape and platforms seen on 15/12/2026 (Claude Code 2.1.347).
    const browsers = chromeBrowsersOf({
      browsers: [
        { device_id: "w", name: "pc1", os_platform: "Windows", current: false },
        { device_id: "m", name: "Mac", os_platform: "macOS", current: true },
      ],
    });
    expect(chromeWhere(browsers, null)).toBe("mac");
    expect(chromeWhere(browsers, "w")).toBe("pc1");
  });
});

describe("recentChromeCall", () => {
  it("keeps the browser of a chat that called Chrome less than 2 min before this call began", () => {
    expect(recentChromeCall(undefined, 200_000)).toBe(false);
    expect(recentChromeCall(100_000, 200_000)).toBe(true);
    expect(recentChromeCall(0, CHROME_SWITCH_IDLE_MS)).toBe(false);
  });
});

describe("controlFits", () => {
  it("skips a control request that could end past the hook's budget", () => {
    // 66 s of waiting for Arkadia leaves room for one request, not two.
    const deadline = CHROME_HOOK_BUDGET_MS;
    expect(controlFits(66_000, deadline)).toBe(true);
    expect(controlFits(71_000, deadline)).toBe(false);
  });
});
