import { beforeEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { reportChatUsage, usageOfLimits } from "@/lib/chat/chatUsageReport";

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(() => Promise.resolve()),
}));

describe("usageOfLimits", () => {
  it("gives the chat's windows in percent, as the accounts store them", () => {
    expect(
      usageOfLimits({ fiveHour: { utilization: 1, resetsAt: 1_793_586_000 } }),
    ).toEqual({
      fiveHour: { pct: 100, resetsAt: 1_793_586_000 },
      sevenDay: null,
    });
  });

  it("reports nothing before any window is known", () => {
    expect(usageOfLimits({})).toBeNull();
  });
});

describe("reportChatUsage", () => {
  const limits = { fiveHour: { utilization: 0.4, resetsAt: 1_000 } };
  beforeEach(() => vi.mocked(invoke).mockClear());

  it("tells a subscription account's new figures", () => {
    reportChatUsage("1e37cada", {}, limits);
    expect(invoke).toHaveBeenCalledWith("account_report_usage", {
      id: "1e37cada",
      fiveHour: { pct: 40, resetsAt: 1_000 },
      sevenDay: null,
    });
  });

  it("tells nothing for a pseudo-account: Rust knows no such account", () => {
    reportChatUsage("api", {}, limits);
    reportChatUsage("local", {}, limits);
    expect(invoke).not.toHaveBeenCalled();
  });
});
