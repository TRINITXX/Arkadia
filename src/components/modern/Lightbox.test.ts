import { beforeEach, describe, expect, it, vi } from "vitest";

const peer = vi.hoisted(() => ({ read: vi.fn() }));
vi.mock("@/lib/peerMedia", () => ({
  PEER_VIDEO_MAX: 100 * 1024 * 1024,
  fetchPeerFile: peer.read,
  usePaneMedia: () => ({ platform: "windows", remoteId: null }),
}));
vi.mock("@/lib/videoPoster", () => ({
  fetchVideoPoster: vi.fn(async () => ({ url: "blob:still" })),
}));
vi.mock("@/lib/imageUrlCache", () => ({ fetchImageUrl: vi.fn() }));
vi.mock("@/lib/bridge", () => ({
  mediaUrl: (path: string) => `media:${path}`,
}));

import { loadMedia } from "./Lightbox";

const video = { path: "C:\\clips\\big.mp4", mediaType: undefined, caption: "" };

describe("loadMedia, a video of the other machine", () => {
  beforeEach(() => peer.read.mockReset());

  it("plays the bytes it read", async () => {
    peer.read.mockResolvedValue({
      url: "blob:video",
      size: 10,
      mime: "video/mp4",
    });
    expect(await loadMedia(video, "windows", "pane-1")).toMatchObject({
      kind: "video",
      url: "blob:video",
      poster: "blob:still",
    });
  });

  it.each([
    ["past the cap", { tooBig: 139_000_000 }],
    ["refused by the other machine", { tooBig: Infinity }],
    ["unreadable", null],
  ])("is stepped onto, without bytes, when %s", async (_why, read) => {
    peer.read.mockResolvedValue(read);
    expect(await loadMedia(video, "windows", "pane-1")).toEqual({
      kind: "video",
      url: "",
      path: video.path,
    });
  });
});
