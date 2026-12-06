// @vitest-environment happy-dom
import { act, createElement, Fragment, useRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import { ChatMinimap } from "@/components/chat/chat-minimap";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
const realObserver = globalThis.ResizeObserver;

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  document.body.innerHTML = "";
  globalThis.ResizeObserver = realObserver;
});

/** The view's order: the map before the column it reads (`ChatView`). */
function View() {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const innerRef = useRef<HTMLDivElement | null>(null);
  return createElement(
    Fragment,
    null,
    createElement(ChatMinimap, {
      scrollRef,
      innerRef,
      version: 12,
      onLeave: () => {},
    }),
    createElement(
      "div",
      { ref: scrollRef, className: "chat-scroll" },
      createElement("div", { ref: innerRef, className: "chat-col" }),
    ),
  );
}

describe("ChatMinimap", () => {
  it("watches its column from the view's first render, before any new message", () => {
    // Without StrictMode, as in the built app: its second run of the
    // effects hid that the map looked before the column was there.
    const observed: string[] = [];
    globalThis.ResizeObserver = class {
      observe(el: Element) {
        observed.push(el.className);
      }
      unobserve() {}
      disconnect() {}
    } as unknown as typeof ResizeObserver;
    const host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
    act(() => root?.render(createElement(View)));
    expect(observed).toEqual(["chat-scroll", "chat-col"]);
  });
});
