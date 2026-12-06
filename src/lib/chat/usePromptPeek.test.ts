import { describe, expect, it } from "vitest";
import { promptPeekPlace } from "@/lib/chat/usePromptPeek";

const window = { width: 1400, height: 850 };

describe("promptPeekPlace", () => {
  it("opens above a row where it fits whole, else below, never past the window", () => {
    expect(
      promptPeekPlace({ left: 320, top: 500, bottom: 530 }, window),
    ).toEqual({ left: 320, bottom: 354, maxHeight: 340 });
    // 320 px above: not enough, the room below takes it.
    expect(
      promptPeekPlace({ left: 320, top: 320, bottom: 350 }, window),
    ).toEqual({ left: 320, top: 354, maxHeight: 340 });
    // A short window: the roomier side, as tall as its room.
    expect(
      promptPeekPlace(
        { left: 320, top: 250, bottom: 280 },
        { width: 1400, height: 450 },
      ),
    ).toEqual({ left: 320, bottom: 204, maxHeight: 238 });
    // Kept inside the window's width.
    expect(
      promptPeekPlace({ left: 1000, top: 500, bottom: 530 }, window).left,
    ).toBe(772);
  });
});
