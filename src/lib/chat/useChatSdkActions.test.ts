import { describe, expect, it, vi } from "vitest";

const calls: [string, unknown][] = [];
vi.mock("@tauri-apps/api/core", () => ({
  invoke: (cmd: string, args?: unknown) => {
    calls.push([cmd, args]);
    return Promise.resolve();
  },
}));

vi.mock("@tauri-apps/api/event", () => ({
  listen: () => Promise.resolve(() => {}),
}));

const { openRemoteVisual } = await import("@/lib/chat/useChatSdkActions");

describe("openRemoteVisual", () => {
  it("opens the other machine's visual on this machine's chat server", async () => {
    await openRemoteVisual("mac:p1", "<p>hi</p>", "Plan");
    // Never `paneInvoke`: the peer link refuses `visual_open`.
    expect(calls).toEqual([
      [
        "chat_command",
        {
          accountId: null,
          command: {
            type: "visual_open",
            chatId: "mac:p1",
            html: "<p>hi</p>",
            title: "Plan",
          },
        },
      ],
    ]);
  });
});
