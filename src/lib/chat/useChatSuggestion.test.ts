import { describe, expect, it } from "vitest";
import { ghostSuggestion } from "@/lib/chat/useChatSuggestion";

describe("ghostSuggestion", () => {
  it("shows only in the empty input of an idle Claude, back once the input is emptied", () => {
    const s = "Écris le script complet";
    expect(ghostSuggestion(s, "", false, false)).toBe(s);
    expect(ghostSuggestion(s, "É", false, false)).toBeNull();
    expect(ghostSuggestion(s, "", true, false)).toBeNull();
    // Typed over, then emptied: it shows again.
    expect(ghostSuggestion(s, "", false, false)).toBe(s);
  });

  it("shows nothing while Claude is away (asleep, or the chat ended)", () => {
    expect(ghostSuggestion("Lance les tests", "", false, true)).toBeNull();
  });
});
