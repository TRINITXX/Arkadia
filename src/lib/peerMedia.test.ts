import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { peerInvoke } from "@/lib/paneTransport";
import {
  LOCAL_MEDIA,
  _resetPeerMediaForTests,
  elsewhereMessage,
  fetchPeerFile,
  otherPlatform,
  paneMediaOf,
  peerPathExists,
  readPeerFile,
  unreadableMessage,
  wasPeerUrlRevoked,
} from "@/lib/peerMedia";

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(() => Promise.resolve()),
}));
vi.mock("@/lib/paneTransport", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/paneTransport")>()),
  peerInvoke: vi.fn(() => Promise.reject(new Error("no link"))),
}));

const peer = vi.mocked(peerInvoke);

/** Lets the promises that are ready run. */
const flush = () => new Promise<void>((r) => globalThis.setTimeout(r, 0));

/** The base64 of `text`, as `peer_media_read` sends a part. */
const b64 = (text: string) => Buffer.from(text, "latin1").toString("base64");

/** Answers each read of a file of `text` with parts of `part` bytes. */
function serve(text: string, part: number, mime = "image/png") {
  peer.mockImplementation((_cmd, args) => {
    const offset = Number(args.offset);
    return Promise.resolve({
      total: text.length,
      offset,
      mime,
      data: b64(text.slice(offset, offset + part)),
    });
  });
}

beforeEach(() => {
  peer.mockReset();
  _resetPeerMediaForTests();
  // The tests run in node: the page's `window` is what the module reads.
  vi.stubGlobal("window", {
    atob: globalThis.atob,
    setTimeout: (...args: Parameters<typeof setTimeout>) =>
      globalThis.setTimeout(...args),
  });
  let n = 0;
  vi.spyOn(URL, "createObjectURL").mockImplementation(() => `blob:${++n}`);
  vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("paneMediaOf", () => {
  it("reads a pane of this machine with this machine's platform", () => {
    expect(paneMediaOf("p1", false)).toBe(LOCAL_MEDIA);
    expect(paneMediaOf("p1", false, "mac")).toEqual({
      platform: "mac",
      remoteId: null,
    });
  });

  it("reads a pane of the other machine with its platform and its id", () => {
    expect(paneMediaOf("p1", true, "mac")).toEqual({
      platform: "windows",
      remoteId: "p1",
    });
    expect(paneMediaOf("p1", true, "windows")).toEqual({
      platform: "mac",
      remoteId: "p1",
    });
  });
});

describe("otherPlatform", () => {
  it("is pc1 for the Mac and the Mac for pc1", () => {
    expect(otherPlatform("mac")).toBe("windows");
    expect(otherPlatform("windows")).toBe("mac");
  });
});

describe("elsewhereMessage", () => {
  it("names the machine the file is on", () => {
    expect(elsewhereMessage("mac")).toBe("Ce fichier est sur pc1.");
    expect(elsewhereMessage("windows")).toBe("Ce fichier est sur le Mac.");
  });
});

describe("unreadableMessage", () => {
  it("names the machine the image could not be read from", () => {
    expect(unreadableMessage("mac")).toBe("Image illisible depuis pc1.");
    expect(unreadableMessage("windows")).toBe("Image illisible depuis le Mac.");
  });
});

describe("readPeerFile", () => {
  it("puts the parts back together, one call at a time", async () => {
    serve("abcdefghij", 4);
    const read = await readPeerFile("p1", "/Users/a/x.png", 100);
    expect(read).toEqual({ url: "blob:1", size: 10, mime: "image/png" });
    expect(peer.mock.calls.map(([, args]) => args.offset)).toEqual([0, 4, 8]);
    const blob = vi.mocked(URL.createObjectURL).mock.calls[0][0] as Blob;
    expect(await blob.text()).toBe("abcdefghij");
  });

  it("stops after the first part when the file is past the limit", async () => {
    serve("abcdefghij", 4);
    expect(await readPeerFile("p1", "/Users/a/x.png", 5)).toEqual({
      tooBig: 10,
    });
    expect(peer).toHaveBeenCalledTimes(1);
    expect(URL.createObjectURL).not.toHaveBeenCalled();
  });

  it("is null when the call fails", async () => {
    peer.mockRejectedValue(new Error("the Mac did not answer in time"));
    expect(await readPeerFile("p1", "/Users/a/x.png", 100)).toBeNull();
  });

  it("is too big when the other machine refuses past its own cap", async () => {
    // The link rejects with the holder's bare text, as `invoke` does.
    peer.mockRejectedValue("file too large");
    expect(await readPeerFile("p1", "/Users/a/x.mp4", 100)).toEqual({
      tooBig: Infinity,
    });
    peer.mockRejectedValue("no such file");
    expect(await readPeerFile("p1", "/Users/a/x.mp4", 100)).toBeNull();
  });

  it("reads two files at a time, the others wait their turn", async () => {
    const answers: (() => void)[] = [];
    peer.mockImplementation(
      () =>
        new Promise((resolve) =>
          answers.push(() =>
            resolve({ total: 1, offset: 0, mime: "image/png", data: b64("a") }),
          ),
        ),
    );
    const reads = ["a", "b", "c"].map((n) =>
      readPeerFile("p1", `/Users/a/${n}.png`, 100),
    );
    await flush();
    expect(peer).toHaveBeenCalledTimes(2);

    answers[0]();
    await reads[0];
    await flush();
    expect(peer).toHaveBeenCalledTimes(3);

    answers[1]();
    answers[2]();
    expect(await Promise.all(reads)).toHaveLength(3);
  });

  it("frees its place when a read fails", async () => {
    peer.mockRejectedValue(new Error("no link"));
    for (let i = 0; i < 4; i++) {
      expect(await readPeerFile("p1", `/Users/a/${i}.png`, 100)).toBeNull();
    }
    expect(peer).toHaveBeenCalledTimes(4);
  });
});

describe("fetchPeerFile", () => {
  it("reads a path once for every caller, then from its cache", async () => {
    serve("abcdefghij", 10);
    const [a, b] = await Promise.all([
      fetchPeerFile("p1", "/Users/a/x.png"),
      fetchPeerFile("p1", "/Users/a/x.png"),
    ]);
    expect(a).toBe(b);
    await fetchPeerFile("p1", "/Users/a/x.png");
    expect(peer).toHaveBeenCalledTimes(1);
  });

  it("keeps a failure, then reads again after the delay", async () => {
    vi.useFakeTimers();
    peer.mockRejectedValue(new Error("no link"));
    expect(await fetchPeerFile("p1", "/Users/a/x.png")).toBeNull();
    expect(await fetchPeerFile("p1", "/Users/a/x.png")).toBeNull();
    expect(peer).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(10_000);
    serve("abc", 10);
    expect(await fetchPeerFile("p1", "/Users/a/x.png")).toMatchObject({
      size: 3,
    });
    expect(peer).toHaveBeenCalledTimes(2);
  });
});

describe("fetchPeerFile eviction", () => {
  it("revokes the oldest file past the cap, then reads it again", async () => {
    serve("abc", 10);
    for (let i = 0; i < 81; i++) await fetchPeerFile("p1", `/Users/a/${i}.png`);
    await flush();
    expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:1");
    expect(wasPeerUrlRevoked("blob:1")).toBe(true);
    expect(wasPeerUrlRevoked("blob:2")).toBe(false);

    const again = await fetchPeerFile("p1", "/Users/a/0.png");
    expect(again).toMatchObject({ url: "blob:82" });
    expect(peer).toHaveBeenCalledTimes(82);
  });
});

describe("peerPathExists", () => {
  it("asks the pane's machine and answers its boolean", async () => {
    peer.mockResolvedValue(true);
    expect(await peerPathExists("p1", "C:\\Users\\a\\x.ts")).toBe(true);
    expect(peer).toHaveBeenCalledWith("peer_path_exists", {
      paneId: "p1",
      path: "C:\\Users\\a\\x.ts",
    });
    peer.mockResolvedValue(false);
    expect(await peerPathExists("p1", "/Users/a/missing.ts")).toBe(false);
  });

  it("is false when the call fails", async () => {
    peer.mockRejectedValue(new Error("the Mac did not answer in time"));
    expect(await peerPathExists("p1", "/Users/a/x.ts")).toBe(false);
  });

  it("keeps an answer for every caller, a found path for minutes", async () => {
    vi.useFakeTimers();
    peer.mockResolvedValue(true);
    await Promise.all([
      peerPathExists("p1", "/Users/a/x.ts"),
      peerPathExists("p1", "/Users/a/x.ts"),
    ]);
    await peerPathExists("p1", "/Users/a/x.ts");
    expect(peer).toHaveBeenCalledTimes(1);

    // Another pane is another question.
    await peerPathExists("p2", "/Users/a/x.ts");
    expect(peer).toHaveBeenCalledTimes(2);

    vi.advanceTimersByTime(60_000);
    await peerPathExists("p1", "/Users/a/x.ts");
    expect(peer).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(3 * 60_000);
    await peerPathExists("p1", "/Users/a/x.ts");
    expect(peer).toHaveBeenCalledTimes(3);
  });

  it("asks again soon after a failure or a miss", async () => {
    vi.useFakeTimers();
    peer.mockRejectedValue(new Error("no link"));
    expect(await peerPathExists("p1", "/Users/a/x.ts")).toBe(false);
    expect(await peerPathExists("p1", "/Users/a/x.ts")).toBe(false);
    expect(peer).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(10_000);
    peer.mockResolvedValue(true);
    expect(await peerPathExists("p1", "/Users/a/x.ts")).toBe(true);
    expect(peer).toHaveBeenCalledTimes(2);
  });
});
