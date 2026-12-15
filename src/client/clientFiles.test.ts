import { describe, expect, it } from "vitest";
import {
  carriesFiles,
  charIndex,
  failuresNotice,
  filesOf,
  landsInField,
  MAX_UPLOAD,
  paneAt,
  uploadFile,
  uploadFiles,
  type Fetcher,
} from "@/client/clientFiles";

const PC1 = "C:\\Users\\TRINITX\\AppData\\Local\\Arkadia\\answer-images\\mac";

/** A pc1 that saves every file under its name, and the URLs it was sent. */
function pc1(status = 200, reply: unknown = null) {
  const urls: string[] = [];
  const fetcher: Fetcher = (url) => {
    urls.push(url);
    const name = decodeURIComponent(url.split("name=")[1] ?? "");
    const body = reply ?? { path: `${PC1}\\${name}` };
    return Promise.resolve(new Response(JSON.stringify(body), { status }));
  };
  return { urls, fetcher };
}

function file(name: string, type = ""): File {
  return new File(["x"], name, { type });
}

describe("uploadFile", () => {
  it("sends the file under its name and answers pc1's path", async () => {
    const { urls, fetcher } = pc1();
    const path = await uploadFile(file("Capture d'écran.png"), fetcher);
    expect(path).toBe(`${PC1}\\Capture d'écran.png`);
    expect(urls).toEqual([
      `/upload?name=${encodeURIComponent("Capture d'écran.png")}`,
    ]);
  });

  it("encodes a name that would read as another parameter", async () => {
    const { urls, fetcher } = pc1();
    await uploadFile(file("a&name=b.png"), fetcher);
    expect(urls[0]).toBe("/upload?name=a%26name%3Db.png");
  });

  it("says why pc1 did not take it", async () => {
    await expect(uploadFile(file("big.mp4"), pc1(413).fetcher)).rejects.toThrow(
      "big.mp4 est trop gros",
    );
    await expect(uploadFile(file("a.png"), pc1(403).fetcher)).rejects.toThrow(
      "refusé par pc1 (403)",
    );
    await expect(
      uploadFile(file("a.png"), pc1(200, { nope: 1 }).fetcher),
    ).rejects.toThrow("illisible");
    const { urls, fetcher } = pc1();
    const huge = file("long.mov");
    Object.defineProperty(huge, "size", { value: MAX_UPLOAD + 1 });
    await expect(uploadFile(huge, fetcher)).rejects.toThrow(
      "long.mov est trop gros",
    );
    expect(urls).toEqual([]);
    const down: Fetcher = () => Promise.reject(new TypeError("fetch"));
    await expect(uploadFile(file("a.png"), down)).rejects.toThrow(
      "pc1 ne répond pas",
    );
  });

  it("keeps the files' order", async () => {
    const { paths, failures } = await uploadFiles(
      [file("b.png"), file("a.pdf")],
      pc1().fetcher,
    );
    expect(paths).toEqual([`${PC1}\\b.png`, `${PC1}\\a.pdf`]);
    expect(failures).toEqual([]);
  });

  it("sends one file at a time and keeps the ones pc1 took", async () => {
    let inFlight = 0;
    let most = 0;
    const fetcher: Fetcher = async (url) => {
      inFlight++;
      most = Math.max(most, inFlight);
      await new Promise((r) => setTimeout(r, 1));
      inFlight--;
      const name = decodeURIComponent(url.split("name=")[1] ?? "");
      if (name === "big.mp4") return new Response("", { status: 413 });
      return new Response(JSON.stringify({ path: `${PC1}\\${name}` }));
    };
    const { paths, failures } = await uploadFiles(
      [file("a.png"), file("big.mp4"), file("b.pdf")],
      fetcher,
    );
    expect(most).toBe(1);
    expect(paths).toEqual([`${PC1}\\a.png`, `${PC1}\\b.pdf`]);
    expect(failures).toEqual(["big.mp4 est trop gros pour être envoyé à pc1"]);
    expect(failuresNotice([])).toBeNull();
    expect(failuresNotice(["a", "b"])).toBe("a ; b");
  });
});

describe("what a drop or a paste carries", () => {
  it("takes the files and leaves a folder out", () => {
    const png = file("a.png", "image/png");
    const item = (f: File | null, dir = false) => ({
      kind: "file",
      getAsFile: () => f,
      webkitGetAsEntry: () => ({ isDirectory: dir }),
    });
    const data = {
      items: [item(png), item(null, true), { kind: "string" }],
      files: [png],
      types: ["Files", "text/plain"],
    } as unknown as DataTransfer;
    expect(filesOf(data)).toEqual([png]);
    expect(carriesFiles(data)).toBe(true);
    expect(filesOf(null)).toEqual([]);
    expect(
      carriesFiles({ types: ["text/plain"] } as unknown as DataTransfer),
    ).toBe(false);
  });

  it("finds the pane under the point", () => {
    const el = (id: string, left: number) =>
      ({
        dataset: { paneId: id },
        getBoundingClientRect: () => ({
          left,
          right: left + 100,
          top: 0,
          bottom: 100,
        }),
      }) as unknown as HTMLElement;
    const a = el("a", 0);
    const b = el("b", 200);
    const root = {
      querySelectorAll: () => [a, b],
    } as unknown as ParentNode;
    expect(paneAt(250, 50, root)).toEqual({ paneId: "b", el: b });
    expect(paneAt(150, 50, root)).toBeNull();
  });
});

describe("landsInField", () => {
  /** A drop target whose nearest ancestor matching a selector is `match`. */
  const target = (match: unknown) =>
    ({ closest: () => match }) as unknown as EventTarget;

  it("lets a field take dropped text, refuses it anywhere else", () => {
    expect(landsInField(target({ tagName: "TEXTAREA" }))).toBe(true);
    expect(landsInField(target(null))).toBe(false);
    expect(landsInField(null)).toBe(false);
    // A text node or the window has no closest(): not a field.
    expect(landsInField({} as EventTarget)).toBe(false);
  });
});

describe("charIndex", () => {
  it("counts chars as Rust does, not UTF-16 units", () => {
    expect(charIndex("ab C:\\x.png", 3)).toBe(3);
    expect(charIndex("🙂 C:\\x.png", 3)).toBe(2);
  });
});
