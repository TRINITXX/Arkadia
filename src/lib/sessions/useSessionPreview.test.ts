import { describe, it, expect } from "vitest";
import { countProseMessages } from "./useSessionPreview";
import type { JsonObject } from "@/lib/chat/chatProtocol";

const row = (content: unknown): JsonObject => ({
  type: "user",
  message: { role: "user", content },
});

describe("countProseMessages", () => {
  it("counts string and text-block messages", () => {
    expect(
      countProseMessages([
        row("bonjour"),
        row([{ type: "text", text: "salut" }]),
      ]),
    ).toBe(2);
  });

  it("skips blank strings and turns that only hold tools or thinking", () => {
    expect(
      countProseMessages([
        row("   "),
        row([{ type: "tool_use", id: "t", name: "Read", input: {} }]),
        row([{ type: "thinking", thinking: "hm" }]),
        row([{ type: "tool_result", tool_use_id: "t", content: "ok" }]),
      ]),
    ).toBe(0);
  });

  it("survives rows with no message", () => {
    expect(countProseMessages([{ type: "system" }])).toBe(0);
  });
});
