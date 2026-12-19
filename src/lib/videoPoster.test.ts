import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The module reads the page's bridge and peer link at import: stand-ins.
vi.mock("@/lib/bridge", () => ({ mediaUrl: (path: string) => path }));
vi.mock("@/lib/peerMedia", () => ({
  fetchPeerFile: vi.fn(),
  wasPeerUrlRevoked: () => false,
}));

import { formatDuration, gateOnPresentedFrame } from "./videoPoster";

describe("formatDuration", () => {
  it("counts whole seconds like the player, hours only when there are some", () => {
    expect(formatDuration(13.8)).toBe("0:13");
    expect(formatDuration(65)).toBe("1:05");
    expect(formatDuration(3725)).toBe("1:02:05");
  });
});

describe("gateOnPresentedFrame", () => {
  type Callback = (now: number, metadata: { mediaTime: number }) => void;
  /** A video whose presented frames the test announces by hand. */
  function fakeVideo() {
    const pending: Callback[] = [];
    return {
      source: {
        requestVideoFrameCallback: (cb: Callback) => pending.push(cb),
      },
      present: (mediaTime: number) =>
        pending.splice(0).forEach((cb) => cb(0, { mediaTime })),
    };
  }

  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal("window", globalThis);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("draws at once when the frame came before `seeked` (Chromium)", () => {
    const { source, present } = fakeVideo();
    const ready = vi.fn();
    const gate = gateOnPresentedFrame(source, ready, 600);
    present(2);
    expect(ready).not.toHaveBeenCalled();
    gate.seeked();
    expect(ready).toHaveBeenCalledTimes(1);
  });

  it("holds the draw past `seeked` until a frame is presented (WebKit)", () => {
    const { source, present } = fakeVideo();
    const ready = vi.fn();
    const gate = gateOnPresentedFrame(source, ready, 600);
    gate.seeked();
    vi.advanceTimersByTime(300);
    expect(ready).not.toHaveBeenCalled();
    present(2);
    expect(ready).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1000);
    expect(ready).toHaveBeenCalledTimes(1);
  });

  it("does not take the file's first frame for the sought one", () => {
    const { source, present } = fakeVideo();
    const ready = vi.fn();
    const gate = gateOnPresentedFrame(source, ready, 600);
    present(0);
    gate.seeked();
    expect(ready).not.toHaveBeenCalled();
    present(2);
    expect(ready).toHaveBeenCalledTimes(1);
  });

  it("takes a frame at time 0 once the seek is done (a long first frame)", () => {
    const { source, present } = fakeVideo();
    const ready = vi.fn();
    const gate = gateOnPresentedFrame(source, ready, 600);
    gate.seeked();
    present(0);
    expect(ready).toHaveBeenCalledTimes(1);
  });

  it("draws anyway once the wait runs out", () => {
    const { source } = fakeVideo();
    const ready = vi.fn();
    gateOnPresentedFrame(source, ready, 600).seeked();
    vi.advanceTimersByTime(599);
    expect(ready).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(ready).toHaveBeenCalledTimes(1);
  });

  it("draws at once where the engine has no frame callback", () => {
    const ready = vi.fn();
    gateOnPresentedFrame({}, ready, 600).seeked();
    expect(ready).toHaveBeenCalledTimes(1);
  });

  it("draws nothing once cancelled", () => {
    const { source, present } = fakeVideo();
    const ready = vi.fn();
    const gate = gateOnPresentedFrame(source, ready, 600);
    gate.seeked();
    gate.cancel();
    present(2);
    vi.advanceTimersByTime(1000);
    expect(ready).not.toHaveBeenCalled();
  });
});
