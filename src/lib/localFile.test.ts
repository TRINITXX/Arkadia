import { beforeEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import {
  localFileParts,
  partOfAnswer,
  rawBytes,
  readLocalPart,
} from "@/lib/localFile";

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(() => Promise.resolve()),
  convertFileSrc: (path: string) => path,
}));

const invoked = vi.mocked(invoke);

/** An answer of `local_file_part`: the size in 8 bytes, then `bytes`. */
function answer(total: number, bytes: number[]): ArrayBuffer {
  const out = new Uint8Array(8 + bytes.length);
  new DataView(out.buffer).setBigUint64(0, BigInt(total));
  out.set(bytes, 8);
  return out.buffer;
}

beforeEach(() => {
  invoked.mockReset();
});

describe("partOfAnswer", () => {
  it("reads the size first, then the part's bytes", () => {
    const part = partOfAnswer(answer(0x0102_0304_0506, [9, 8, 7]));
    expect(part?.total).toBe(0x0102_0304_0506);
    expect(Array.from(part?.bytes ?? [])).toEqual([9, 8, 7]);
    const empty = partOfAnswer(answer(0, []));
    expect(empty?.total).toBe(0);
    expect(empty?.bytes.length).toBe(0);
  });

  it("takes the plain number array of the postMessage fallback", () => {
    const bytes = Array.from(new Uint8Array(answer(5, [1, 2])));
    const part = partOfAnswer(bytes);
    expect(part?.total).toBe(5);
    expect(Array.from(part?.bytes ?? [])).toEqual([1, 2]);
  });

  it("refuses an answer too short for its size, or not bytes", () => {
    expect(partOfAnswer(new Uint8Array(7).buffer)).toBeNull();
    expect(partOfAnswer({ total: 3, data: "AAAA" })).toBeNull();
    expect(partOfAnswer(null)).toBeNull();
  });
});

describe("rawBytes", () => {
  it("copies a view to its own bytes", () => {
    const backing = Uint8Array.from([0, 1, 2, 3]);
    const got = rawBytes(backing.subarray(1, 3));
    expect(Array.from(got ?? [])).toEqual([1, 2]);
    expect(got?.buffer).not.toBe(backing.buffer);
  });
});

describe("readLocalPart", () => {
  it("asks the backend for the part at an offset", async () => {
    invoked.mockResolvedValueOnce(answer(10, [4, 5]));
    const got = await localFileParts("C:\\a\\doc.PDF").read(8);
    expect(invoked).toHaveBeenCalledWith("local_file_part", {
      path: "C:\\a\\doc.PDF",
      offset: 8,
    });
    if ("refused" in got) throw new Error("refused");
    expect(got.total).toBe(10);
    expect(Array.from(got.bytes)).toEqual([4, 5]);
  });

  it("tells a folder and a too big file from the other refusals", async () => {
    invoked.mockRejectedValueOnce("folder");
    expect(await readLocalPart("/Users/a/Projets", 0)).toEqual({
      refused: "folder",
    });
    invoked.mockRejectedValueOnce("tooBig");
    expect(await readLocalPart("/Users/a/big.mov", 0)).toEqual({
      refused: "tooBig",
    });
    for (const code of ["notFound", "notLocal", "notAFile", "boom"]) {
      invoked.mockRejectedValueOnce(code);
      expect(await readLocalPart("/Users/a/x", 0)).toEqual({
        refused: "unreadable",
      });
    }
    invoked.mockResolvedValueOnce("not bytes");
    expect(await readLocalPart("/Users/a/x", 0)).toEqual({
      refused: "unreadable",
    });
  });
});
