import { describe, expect, it } from "vitest";
import type { RemotePane, RemoteSnapshot } from "@/lib/remoteSnapshot";
import { livePanesBySession } from "@/client/clientSessions";

function pane(id: string, extra: Partial<RemotePane> = {}): RemotePane {
  return {
    id,
    title: id,
    badge: null,
    question: false,
    claude: true,
    chat: false,
    ...extra,
  };
}

const world = {
  active: [
    {
      id: "a",
      tabs: [
        {
          id: "a1",
          panes: [
            pane("live-chat", {
              chat: true,
              chatPane: { cwd: "C:/a", resume: "old" },
            }),
            pane("term"),
          ],
        },
      ],
    },
  ],
  groups: [
    {
      name: null,
      projects: [
        {
          id: "b",
          tabs: [
            {
              id: "b1",
              panes: [
                pane("asleep-chat", {
                  chat: true,
                  chatPane: { cwd: "C:/b", resume: "s-resume" },
                }),
                pane("new-chat", { chat: true, chatPane: { cwd: "C:/b" } }),
                pane("shell"),
              ],
            },
          ],
        },
      ],
    },
  ],
} as unknown as RemoteSnapshot;

describe("livePanesBySession", () => {
  it("maps each session to its pane: a chat's own, a terminal's from pc1", async () => {
    const asked: string[] = [];
    const map = await livePanesBySession(world, {
      chatSession: (id) => (id === "live-chat" ? "s-live" : null),
      paneSession: async (id) => {
        asked.push(id);
        if (id === "shell") throw new Error("gone");
        return id === "term" ? "s-term" : null;
      },
    });
    expect(map).toEqual({
      "s-live": "live-chat",
      "s-term": "term",
      "s-resume": "asleep-chat",
    });
    // A chat's pane map is never read: a terminal may have run there before.
    expect(asked.sort()).toEqual(["shell", "term"]);
  });
});
