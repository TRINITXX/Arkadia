import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { peerInvoke } from "@/lib/paneTransport";
import {
  PEER_UPLOAD_MAX,
  PEER_UPLOAD_PART,
  sendFileToPeer,
  type FilePart,
  type FileParts,
  type PartRefusal,
} from "@/lib/peerUpload";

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

/** The args of every call made, in order. */
const calls = () => peer.mock.calls.map(([, args]) => args);

/** Answers each part as the other machine does: an id, then the path. */
function receive(path = "C:\\Users\\a\\answer-images\\mac\\x.png") {
  const got: string[] = [];
  peer.mockImplementation((_cmd, args) => {
    got.push(Buffer.from(String(args.data), "base64").toString("latin1"));
    return Promise.resolve(args.last ? { path } : { uploadId: "u-1" });
  });
  return got;
}

/** A blob that says its size is `size`, without holding it. */
function sized(size: number): Blob {
  const blob = new Blob(["x"]);
  Object.defineProperty(blob, "size", { value: size });
  return blob;
}

/** A file read part after part, `parts` answering each read in turn; the
 *  reads are logged in `log` next to the sends. */
function partsOf(
  parts: (FilePart | { refused: PartRefusal })[],
  log: string[] = [],
): FileParts {
  let n = 0;
  return {
    read: (offset) => {
      log.push(`read ${offset}`);
      return Promise.resolve(parts[n++] ?? { refused: "unreadable" });
    },
  };
}

const part = (total: number, text: string): FilePart => ({
  total,
  bytes: new TextEncoder().encode(text),
});

beforeEach(() => {
  peer.mockReset();
  // The tests run in node: the page's `window` is what the module reads.
  vi.stubGlobal("window", { btoa: globalThis.btoa });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("sendFileToPeer", () => {
  it("sends a small file in one part and answers its path there", async () => {
    const got = receive();
    expect(await sendFileToPeer("p1", new Blob(["abc"]), "x.png")).toEqual({
      path: "C:\\Users\\a\\answer-images\\mac\\x.png",
    });
    expect(peer).toHaveBeenCalledWith("peer_upload", {
      paneId: "p1",
      name: "x.png",
      offset: 0,
      data: Buffer.from("abc").toString("base64"),
      last: true,
    });
    expect(got).toEqual(["abc"]);
  });

  it("cuts a file into parts of 1 MiB, the next ones naming the id", async () => {
    const text =
      "a".repeat(PEER_UPLOAD_PART) + "b".repeat(PEER_UPLOAD_PART) + "cd";
    const got = receive();
    const sent = await sendFileToPeer("p1", new Blob([text]), "big.mp4");
    expect(sent).toMatchObject({ path: expect.any(String) });
    expect(
      calls().map(({ offset, last, name, uploadId }) => ({
        offset,
        last,
        name,
        uploadId,
      })),
    ).toEqual([
      { offset: 0, last: false, name: "big.mp4", uploadId: undefined },
      {
        offset: PEER_UPLOAD_PART,
        last: false,
        name: undefined,
        uploadId: "u-1",
      },
      {
        offset: 2 * PEER_UPLOAD_PART,
        last: true,
        name: undefined,
        uploadId: "u-1",
      },
    ]);
    expect(got.join("")).toBe(text);
  });

  it("sends an empty file as one last part", async () => {
    receive();
    expect(await sendFileToPeer("p1", new Blob([]), "e.txt")).toMatchObject({
      path: expect.any(String),
    });
    expect(calls()).toEqual([
      { paneId: "p1", name: "e.txt", offset: 0, data: "", last: true },
    ]);
  });

  it("gives the other machine a name, never a folder", async () => {
    receive();
    await sendFileToPeer(
      "p1",
      new Blob(["a"]),
      "C:\\Users\\a\\Desktop\\shot.png",
    );
    await sendFileToPeer("p1", new Blob(["a"]), "/Users/a/Desktop/clip.mov");
    expect(calls().map((args) => args.name)).toEqual(["shot.png", "clip.mov"]);
    expect(await sendFileToPeer("p1", new Blob(["a"]), "/Users/a/")).toEqual({
      refused: "refused",
    });
    expect(peer).toHaveBeenCalledTimes(2);
  });

  it("refuses a file past the cap without sending a byte", async () => {
    expect(
      await sendFileToPeer("p1", sized(PEER_UPLOAD_MAX + 1), "huge.mp4"),
    ).toEqual({ refused: "tooBig" });
    expect(peer).not.toHaveBeenCalled();
  });

  it("tells a link that failed from a machine that said no", async () => {
    const cases: [string, string][] = [
      ["the Mac is not connected", "unreachable"],
      ["pc1 is not connected", "unreachable"],
      ["the Mac left", "unreachable"],
      ["pc1 did not answer in time", "unreachable"],
      ["the link to the Mac is busy", "unreachable"],
      ["too many calls waiting on the peer link", "unreachable"],
      ["the Mac is locked", "unreachable"],
      ["too many files at once", "unreachable"],
      ["no such upload", "unreachable"],
      ["file too large", "tooBig"],
      ["peer_upload: not a pane of the Mac", "refused"],
      ["not a file name", "refused"],
      ["offset not where the file ends", "refused"],
      ["file not written", "refused"],
    ];
    for (const [error, refused] of cases) {
      peer.mockRejectedValueOnce(error);
      expect(
        await sendFileToPeer("p1", new Blob(["a"]), "a.png"),
        error,
      ).toEqual({
        refused,
      });
    }
  });

  it("stops at the first refused part", async () => {
    peer
      .mockResolvedValueOnce({ uploadId: "u-1" })
      .mockRejectedValueOnce("pc1 left");
    const text = "a".repeat(PEER_UPLOAD_PART * 3);
    expect(await sendFileToPeer("p1", new Blob([text]), "a.mp4")).toEqual({
      refused: "unreachable",
    });
    expect(peer).toHaveBeenCalledTimes(2);
  });

  it("refuses an answer without its id or path", async () => {
    peer.mockResolvedValueOnce(null);
    expect(await sendFileToPeer("p1", new Blob(["a"]), "a.png")).toEqual({
      refused: "refused",
    });
    peer.mockResolvedValueOnce({ path: 3 });
    const two = "a".repeat(PEER_UPLOAD_PART + 1);
    expect(await sendFileToPeer("p1", new Blob([two]), "a.png")).toEqual({
      refused: "refused",
    });
    expect(peer).toHaveBeenCalledTimes(2);
  });

  it("sends one file at a time, the others wait their turn", async () => {
    const answers: (() => void)[] = [];
    peer.mockImplementation(
      (_cmd, args) =>
        new Promise((resolve) =>
          answers.push(() => resolve({ path: `/x/${String(args.name)}` })),
        ),
    );
    const sends = ["a", "b", "c"].map((n) =>
      sendFileToPeer("p1", new Blob([n]), `${n}.png`),
    );
    await flush();
    expect(peer).toHaveBeenCalledTimes(1);

    answers[0]();
    expect(await sends[0]).toEqual({ path: "/x/a.png" });
    await flush();
    expect(peer).toHaveBeenCalledTimes(2);

    answers[1]();
    await sends[1];
    await flush();
    answers[2]();
    expect(await Promise.all(sends)).toEqual([
      { path: "/x/a.png" },
      { path: "/x/b.png" },
      { path: "/x/c.png" },
    ]);
  });

  it("frees its place when a send fails", async () => {
    peer.mockRejectedValue("the Mac is not connected");
    for (let i = 0; i < 3; i++) {
      expect(await sendFileToPeer("p1", new Blob(["a"]), "a.png")).toEqual({
        refused: "unreachable",
      });
    }
    expect(peer).toHaveBeenCalledTimes(3);
  });
});

describe("sendFileToPeer, a file read part after part", () => {
  it("reads one part, sends it, then reads the next", async () => {
    const log: string[] = [];
    const got: string[] = [];
    peer.mockImplementation((_cmd, args) => {
      log.push(`send ${String(args.offset)}`);
      got.push(Buffer.from(String(args.data), "base64").toString("latin1"));
      return Promise.resolve(
        args.last ? { path: "/x/a.mov" } : { uploadId: "u-1" },
      );
    });
    const file = partsOf([part(5, "abc"), part(5, "de")], log);
    expect(await sendFileToPeer("p1", file, "a.mov")).toEqual({
      path: "/x/a.mov",
    });
    expect(log).toEqual(["read 0", "send 0", "read 3", "send 3"]);
    expect(got.join("")).toBe("abcde");
    expect(calls().map(({ last }) => last)).toEqual([false, true]);
  });

  it("sends an empty file as one last part", async () => {
    receive();
    expect(await sendFileToPeer("p1", partsOf([part(0, "")]), "e")).toEqual({
      path: expect.any(String),
    });
    expect(calls()).toEqual([
      { paneId: "p1", name: "e", offset: 0, data: "", last: true },
    ]);
  });

  it("answers why the file could not be read, sending nothing more", async () => {
    receive();
    for (const refused of ["folder", "tooBig", "unreadable"] as const) {
      expect(
        await sendFileToPeer("p1", partsOf([{ refused }]), "a.mov"),
      ).toEqual({ refused });
    }
    const throws: FileParts = { read: () => Promise.reject(new Error("x")) };
    expect(await sendFileToPeer("p1", throws, "a.mov")).toEqual({
      refused: "unreadable",
    });
    expect(peer).not.toHaveBeenCalled();
  });

  it("refuses a file past the cap on its first part, on a later one too", async () => {
    receive();
    const huge = partsOf([part(PEER_UPLOAD_MAX + 1, "a")]);
    expect(await sendFileToPeer("p1", huge, "a.mov")).toEqual({
      refused: "tooBig",
    });
    expect(peer).not.toHaveBeenCalled();
    const grown = partsOf([part(4, "ab"), part(PEER_UPLOAD_MAX + 1, "cd")]);
    expect(await sendFileToPeer("p1", grown, "a.mov")).toEqual({
      refused: "tooBig",
    });
    expect(peer).toHaveBeenCalledTimes(1);
  });

  it("refuses a file that changed size or came short while read", async () => {
    receive();
    const changed = partsOf([part(6, "abc"), part(9, "def")]);
    expect(await sendFileToPeer("p1", changed, "a.mov")).toEqual({
      refused: "unreadable",
    });
    const short = partsOf([part(6, "abc"), part(6, "")]);
    expect(await sendFileToPeer("p1", short, "a.mov")).toEqual({
      refused: "unreadable",
    });
    const past = partsOf([part(2, "abc")]);
    expect(await sendFileToPeer("p1", past, "a.mov")).toEqual({
      refused: "unreadable",
    });
    // Only the first part of each of the first two went.
    expect(peer).toHaveBeenCalledTimes(2);
  });

  it("frees its place when the read fails", async () => {
    receive();
    await sendFileToPeer("p1", partsOf([{ refused: "folder" }]), "a");
    expect(await sendFileToPeer("p1", new Blob(["a"]), "b.png")).toEqual({
      path: expect.any(String),
    });
  });
});
