import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  firstPrompt,
  headless,
  ownSessions,
  ranHeadless,
} from "@chat-server/sessionList";

const line = (entry: Record<string, unknown>) => JSON.stringify(entry);
const user = (content: unknown, more: Record<string, unknown> = {}) =>
  line({ type: "user", message: { role: "user", content }, ...more });
/** As the server reads a prompt: its text blocks, an image's label left out. */
const textOf = (message: unknown) => {
  const content = (message as { content: unknown }).content;
  const text =
    typeof content === "string"
      ? content
      : (content as { type: string; text?: string }[])
          .filter(
            (b) => b.type === "text" && !/^\[Image #\d+\]$/.test(b.text ?? ""),
          )
          .map((b) => b.text)
          .join("\n");
  return text.startsWith("<") ? null : text || null;
};

let dir: string | null = null;
function transcript(lines: string[]): string {
  dir ??= mkdtempSync(join(tmpdir(), "session-list-"));
  const file = join(dir, `${Math.random()}.jsonl`);
  writeFileSync(file, `${lines.join("\n")}\n`);
  return file;
}
afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = null;
});

describe("headless", () => {
  it("is an automation's run (`claude -p`), unless a chat or a terminal took it up since", () => {
    const auto = user("Passage automatique", { entrypoint: "sdk-cli" });
    expect(headless(auto, auto)).toBe(true);
    // An end naming no entry point (a long tool result): the start says.
    expect(headless(auto, line({ type: "last-prompt" }))).toBe(true);
    // Resumed in the chat since.
    expect(headless(auto, user("Et ensuite ?", { entrypoint: "sdk-ts" }))).toBe(
      false,
    );
    // The chat's own (a reminder's too), the terminal's.
    const chat = user("Vérifie le pack", { entrypoint: "sdk-ts" });
    expect(headless(chat, chat)).toBe(false);
    expect(headless(user("x", { entrypoint: "cli" }), "")).toBe(false);
  });

  it("reads a transcript's start and end, false when there is none", async () => {
    const file = transcript([
      line({ type: "queue-operation" }),
      user("Passage automatique des packs", { entrypoint: "sdk-cli" }),
      line({ type: "assistant", entrypoint: "sdk-cli" }),
    ]);
    expect(await ranHeadless(file)).toBe(true);
    expect(await ranHeadless(join(tmpdir(), "absent.jsonl"))).toBe(false);
  });
});

describe("firstPrompt", () => {
  it("is the first message the user wrote, whole, past Claude Code's own and the image", async () => {
    const long = `Je ne veux plus voir ${"les conversations automatiques ".repeat(20)}`;
    const file = transcript([
      line({ type: "session-owner" }),
      user("<command-name>/clear</command-name>"),
      user("Caveat", { isMeta: true }),
      user("Tâche finie", { origin: { kind: "task-notification" } }),
      user([
        { type: "text", text: "[Image #1]" },
        { type: "image", source: { data: "A".repeat(300_000) } },
        { type: "text", text: long },
      ]),
      user("Deuxième message"),
    ]);
    expect(await firstPrompt(file, textOf)).toBe(long);
  });

  it("is null in a transcript the user wrote nothing in", async () => {
    const file = transcript([line({ type: "summary", summary: "Vide" })]);
    expect(await firstPrompt(file, textOf)).toBeNull();
  });
});

describe("ownSessions", () => {
  /** A folder of `count` sessions, newest first, every `autoEvery`-th an automation's. */
  const folder = (count: number, autoEvery: number) =>
    Array.from({ length: count }, (_, i) => ({
      sessionId: `s${i}`,
      auto: i % autoEvery !== 0,
    }));
  const lister = (sessions: { sessionId: string; auto: boolean }[]) => {
    const pages: number[] = [];
    return {
      pages,
      page: async (offset: number, limit: number) => {
        pages.push(offset);
        return sessions.slice(offset, offset + limit);
      },
    };
  };
  const automated = async (s: { auto: boolean }) => s.auto;

  it("reads past pages of automations until the user's own are found", async () => {
    // One of the user's own in 10: 60 of them span 600 sessions.
    const { page, pages } = lister(folder(2000, 10));
    const own = await ownSessions(page, automated, 60);
    expect(own).toHaveLength(60);
    expect(own.every((s) => !s.auto)).toBe(true);
    expect(own[59].sessionId).toBe("s590");
    expect(pages).toEqual([0, 300]);
  });

  it("stops at the folder's end, and after its last page read", async () => {
    const short = lister(folder(141, 5));
    expect(await ownSessions(short.page, automated, 60)).toHaveLength(29);
    expect(short.pages).toEqual([0]);
    // Automations alone: 5 pages read, never the whole folder.
    const busy = lister(
      folder(5000, 100_000).map((s) => ({ ...s, auto: true })),
    );
    expect(await ownSessions(busy.page, automated, 60)).toEqual([]);
    expect(busy.pages).toHaveLength(5);
  });
});
