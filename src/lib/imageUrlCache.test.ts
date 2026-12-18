import { describe, it, expect, vi } from "vitest";

const { JPEG_HEAD, invoke } = vi.hoisted(() => {
  const JPEG_HEAD = [0xff, 0xd8, 0xff, 0xe0];
  return {
    JPEG_HEAD,
    invoke: vi.fn(
      async (_cmd: string, _args?: unknown): Promise<unknown> => JPEG_HEAD,
    ),
  };
});

// Tauri's postMessage fallback hands raw bytes over as a number array.
vi.mock("@tauri-apps/api/core", () => ({ invoke }));

import { fetchImageUrl, fetchThumbnailUrl } from "@/lib/imageUrlCache";

describe("fetchImageUrl", () => {
  it("keeps the image bytes when IPC hands them over as a number array", async () => {
    const blobs: Blob[] = [];
    vi.spyOn(URL, "createObjectURL").mockImplementation((b) => {
      blobs.push(b as Blob);
      return "blob:x";
    });
    expect(await fetchImageUrl("C:\\shots\\kit.jpg")).toBe("blob:x");
    const bytes = new Uint8Array(await blobs[0].arrayBuffer());
    expect([...bytes]).toEqual(JPEG_HEAD);
    expect(blobs[0].type).toBe("image/jpeg");
  });
});

describe("fetchThumbnailUrl", () => {
  it("tries a library photo's failed thumbnail again", async () => {
    vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:t");
    invoke.mockClear();
    invoke.mockRejectedValueOnce("Photos took too long for this thumbnail");
    const path = "photos:8F3B2D1C-1A2B/L0/001";
    expect(await fetchThumbnailUrl(path, 1700000000000)).toBeNull();
    expect(await fetchThumbnailUrl(path, 1700000000000)).toBe("blob:t");
    expect(invoke).toHaveBeenCalledTimes(2);
  });

  it("keeps a missing file's failure: probed once", async () => {
    invoke.mockClear();
    invoke.mockRejectedValueOnce("not a file");
    const path = "C:\\roll\\IMG_9.jpg";
    expect(await fetchThumbnailUrl(path, 5)).toBeNull();
    expect(await fetchThumbnailUrl(path, 5)).toBeNull();
    expect(invoke).toHaveBeenCalledTimes(1);
  });
});
