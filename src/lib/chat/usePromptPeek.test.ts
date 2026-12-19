// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  PROMPT_PEEK_LEAVE_GRACE_MS,
  PROMPT_PEEK_OPEN_MS,
  promptPeekPlace,
  usePromptPeek,
} from "@/lib/chat/usePromptPeek";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const viewport = { width: 1400, height: 850 };

describe("promptPeekPlace", () => {
  it("opens above a row where it fits whole, else below, never past the window", () => {
    expect(
      promptPeekPlace({ left: 320, top: 500, bottom: 530 }, viewport),
    ).toEqual({ left: 320, bottom: 354, maxHeight: 340 });
    // 320 px above: not enough, the room below takes it.
    expect(
      promptPeekPlace({ left: 320, top: 320, bottom: 350 }, viewport),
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
      promptPeekPlace({ left: 1000, top: 500, bottom: 530 }, viewport).left,
    ).toBe(772);
  });
});

describe("usePromptPeek", () => {
  let root: Root | null = null;
  afterEach(() => {
    act(() => root?.unmount());
    root = null;
    vi.useRealTimers();
  });

  function mount() {
    const api: { current: ReturnType<typeof usePromptPeek> | null } = {
      current: null,
    };
    const firstPrompt = (id: string) => Promise.resolve(`prompt ${id}`);
    function Probe() {
      api.current = usePromptPeek(firstPrompt);
      return null;
    }
    root = createRoot(document.createElement("div"));
    act(() => root?.render(createElement(Probe)));
    return api;
  }
  const row = document.createElement("button");
  const wait = (ms: number) =>
    act(async () => {
      await vi.advanceTimersByTimeAsync(ms);
    });

  it("waits its half-second on every row, even from one open bubble to the next", async () => {
    vi.useFakeTimers();
    const api = mount();
    act(() => api.current?.enter("a", row));
    await wait(PROMPT_PEEK_OPEN_MS - 1);
    expect(api.current?.peek).toBeNull();
    await wait(1);
    expect(api.current?.peek?.text).toBe("prompt a");

    // Down to the next row: a's bubble goes after the grace, b's waits.
    act(() => {
      api.current?.leave();
      api.current?.enter("b", row);
    });
    await wait(PROMPT_PEEK_LEAVE_GRACE_MS);
    expect(api.current?.peek).toBeNull();
    await wait(PROMPT_PEEK_OPEN_MS - PROMPT_PEEK_LEAVE_GRACE_MS - 1);
    expect(api.current?.peek).toBeNull();
    await wait(1);
    expect(api.current?.peek?.text).toBe("prompt b");
  });

  it("keeps the bubble when the pointer crosses another row to reach it", async () => {
    vi.useFakeTimers();
    const api = mount();
    act(() => api.current?.enter("a", row));
    await wait(PROMPT_PEEK_OPEN_MS);
    act(() => {
      api.current?.leave();
      api.current?.enter("b", row);
      api.current?.leave();
      api.current?.stay();
    });
    await wait(PROMPT_PEEK_OPEN_MS * 2);
    expect(api.current?.peek?.text).toBe("prompt a");
  });
});
