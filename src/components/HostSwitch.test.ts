// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Host } from "@/types";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const { HostSwitch } = await import("@/components/HostSwitch");

let root: Root | null = null;
let container: HTMLDivElement | null = null;

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
});

function render(props: {
  value: Host;
  onChange: (h: Host) => void;
  disabledHost?: Host;
}): HTMLButtonElement[] {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => root?.render(createElement(HostSwitch, props)));
  return [...container.querySelectorAll("button")];
}

describe("HostSwitch", () => {
  it("shows two logo buttons named by their title, no text", () => {
    const buttons = render({ value: "pc1", onChange: () => {} });
    expect(buttons.map((b) => b.getAttribute("aria-label"))).toEqual([
      "Nouvelles sessions sur pc1",
      "Nouvelles sessions sur le Mac",
    ]);
    expect(buttons.map((b) => b.title)).toEqual([
      "Nouvelles sessions sur pc1",
      "Nouvelles sessions sur le Mac",
    ]);
    expect(buttons.map((b) => b.textContent)).toEqual(["", ""]);
    expect(buttons.map((b) => b.querySelector("svg")?.dataset.host)).toEqual([
      "pc1",
      "mac",
    ]);
    expect(container?.textContent).not.toContain("\uF8FF");
  });

  it("marks the chosen machine and reports a change to the other", () => {
    const onChange = vi.fn();
    const buttons = render({ value: "pc1", onChange });
    expect(buttons.map((b) => b.getAttribute("aria-checked"))).toEqual([
      "true",
      "false",
    ]);
    act(() => buttons[0].click());
    expect(onChange).not.toHaveBeenCalled();
    act(() => buttons[1].click());
    expect(onChange).toHaveBeenCalledWith("mac");
  });

  it("cannot pick the unreachable machine", () => {
    const onChange = vi.fn();
    const buttons = render({ value: "pc1", onChange, disabledHost: "mac" });
    expect(buttons[1].disabled).toBe(true);
    act(() => buttons[1].click());
    expect(onChange).not.toHaveBeenCalled();
  });
});
