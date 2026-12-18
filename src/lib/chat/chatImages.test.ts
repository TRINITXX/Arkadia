import { describe, expect, it } from "vitest";
import {
  chatGallery,
  drawnImageKeys,
  lineImagePaths,
  stripRefs,
  toolImagePath,
  userMessageView,
  withToolImages,
} from "@/lib/chat/chatImages";
import type { ChatItem } from "@/lib/chat/chatState";

const CWD = "C:\\proj";

describe("chatGallery", () => {
  const items: ChatItem[] = [
    {
      kind: "user",
      id: "u1",
      text: "Regarde .screenshots/avant.png",
      images: 2,
      // The first image of the two went out of memory.
      pasted: ["data:image/png;base64,BBB"],
    },
    {
      kind: "text",
      id: "t1",
      text: "Voici `C:\\proj\\.screenshots\\apres.png` et C:\\proj\\.screenshots\\avant.png",
      streaming: false,
    },
    { kind: "thinking", id: "th", text: "C:\\proj\\x.png", streaming: false },
    {
      kind: "user",
      id: "u2",
      text: "",
      images: 1,
      pasted: ["data:image/png;base64,CCC"],
    },
  ];
  const gallery = chatGallery(items, CWD);

  it("gives each message its pasted images, then the files its text names", () => {
    expect(gallery.byItem.get("u1")).toEqual([
      { path: "Image collée 2", url: "data:image/png;base64,BBB" },
      { path: "C:\\proj\\.screenshots\\avant.png" },
    ]);
    expect(gallery.byItem.get("t1")?.map((r) => r.path)).toEqual([
      "C:\\proj\\.screenshots\\apres.png",
      "C:\\proj\\.screenshots\\avant.png",
    ]);
    expect(gallery.byItem.has("th")).toBe(false);
  });

  it("reads a path under a folder with a space as one file", () => {
    const root = "C:\\Users\\me\\Claude Desktop\\proj";
    const { byItem } = chatGallery(
      [
        {
          kind: "text",
          id: "t",
          text: `Capture : ${root}\\.screenshots\\vue.png`,
          streaming: false,
        },
      ],
      root,
    );
    expect(byItem.get("t")).toEqual([
      { path: `${root}\\.screenshots\\vue.png` },
    ]);
  });

  it("leaves the strip the images its prose doesn't draw, and the videos", () => {
    const text = [
      "Captures : C:\\proj\\a.png et `C:\\proj\\b.png`",
      "`cp C:\\proj\\c.png x` puis [lien](C:\\proj\\d.png)",
      "```",
      "C:\\proj\\e.png",
      "```",
      "Vidéo : C:\\proj\\demo.mp4",
    ].join("\n");
    const paths = ["a.png", "b.png", "c.png", "d.png", "e.png", "demo.mp4"];
    expect(
      stripRefs(
        paths.map((p) => ({ path: `C:\\proj\\${p}` })),
        drawnImageKeys(text, CWD),
      ).map((r) => r.path),
    ).toEqual([
      "C:\\proj\\c.png",
      "C:\\proj\\d.png",
      "C:\\proj\\e.png",
      "C:\\proj\\demo.mp4",
    ]);
  });

  it("walks every image once, in reading order, for the lightbox", () => {
    expect(gallery.all.map((r) => r.path)).toEqual([
      "Image collée 2",
      "C:\\proj\\.screenshots\\avant.png",
      "C:\\proj\\.screenshots\\apres.png",
      "Image collée 3",
    ]);
  });
});

describe("the user's attached files", () => {
  const SHOT =
    "C:\\Users\\TRINITX\\Pictures\\Screenshots\\Capture d'écran 2026-10-31 130956.png";
  const PDF = "C:\\proj\\devis.pdf";
  const sent: ChatItem = {
    kind: "user",
    id: "u",
    text: `"${SHOT}" le menu déborde\n\n"${PDF}"`,
    images: 0,
  };

  it("leave the text for cards, the image ones in the lightbox's walk", () => {
    expect(userMessageView(sent, CWD)).toEqual({
      text: "`Capture d'écran 2026-10-31 130956.png` le menu déborde",
      paths: [SHOT, PDF],
      named: [],
    });
    expect(chatGallery([sent], CWD).all).toEqual([{ path: SHOT }]);
  });

  it("put an image Claude reads in the walk, never another file", () => {
    const read = (id: string, file_path: string): ChatItem => ({
      kind: "tool",
      id,
      name: "Read",
      input: { file_path },
    });
    const { all, byItem } = chatGallery(
      [read("r1", SHOT), read("r2", PDF)],
      CWD,
    );
    expect(all).toEqual([{ path: SHOT }]);
    expect(byItem.has("r2")).toBe(false);
  });
});

describe("the images on a tool's line", () => {
  const tool = (
    id: string,
    name: string,
    input: Record<string, string>,
    result?: { text: string; isError: boolean },
  ): ChatItem => ({ kind: "tool", id, name, input, result });
  const SHOT_TOOL = "mcp__playwright__browser_take_screenshot";

  it("finds the image a Read looks at and the file a screenshot saves", () => {
    expect(
      toolImagePath(tool("r", "Read", { file_path: "C:\\proj\\a.png" }), CWD),
    ).toBe("C:\\proj\\a.png");
    // Playwright: a name without a drive is the working folder's.
    expect(
      toolImagePath(
        tool("p", SHOT_TOOL, { filename: ".screenshots/vue_v1.png" }),
        CWD,
      ),
    ).toBe("C:\\proj\\.screenshots\\vue_v1.png");
    expect(
      toolImagePath(
        tool("d", "mcp__chrome-devtools__take_screenshot", {
          filePath: "C:\\tmp\\shot.png",
        }),
        CWD,
      ),
    ).toBe("C:\\tmp\\shot.png");
  });

  it("reads in its result a screenshot its input doesn't name, none when it failed", () => {
    const saved = {
      text: "### Result\n- [Screenshot of viewport](.playwright-mcp\\page-1.png)",
      isError: false,
    };
    expect(toolImagePath(tool("p", SHOT_TOOL, {}, saved), CWD)).toBe(
      "C:\\proj\\.playwright-mcp\\page-1.png",
    );
    const failed = { text: "Error", isError: true };
    expect(
      toolImagePath(tool("p", SHOT_TOOL, { filename: "a.png" }, failed), CWD),
    ).toBeNull();
    expect(
      toolImagePath(tool("b", "Bash", { command: "ls C:\\p\\a.png" }), CWD),
    ).toBeNull();
  });

  it("keeps the latest four, each once, in their order", () => {
    const reads = ["a", "b", "a", "c", "d", "e"].map((n, i) =>
      tool(`r${i}`, "Read", { file_path: `C:\\p\\${n}.png` }),
    );
    expect(lineImagePaths(reads, (t) => toolImagePath(t, CWD))).toEqual(
      ["a", "c", "d", "e"].map((n) => `C:\\p\\${n}.png`),
    );
  });

  it("puts a screenshot in the gallery the lightbox walks", () => {
    const { all } = chatGallery(
      [tool("p", SHOT_TOOL, { filename: "C:\\proj\\shot.png" })],
      CWD,
    );
    expect(all).toEqual([{ path: "C:\\proj\\shot.png" }]);
  });

  it("adds a reply's tool images to its strip once", () => {
    const refs = [{ path: "C:\\p\\a.png" }];
    expect(
      withToolImages(refs, ["c:/p/A.png", "C:\\p\\b.png"]).map((r) => r.path),
    ).toEqual(["C:\\p\\a.png", "C:\\p\\b.png"]);
    expect(withToolImages(refs, ["C:\\p\\a.png"])).toBe(refs);
  });
});

describe("the images on a tool's line, on macOS", () => {
  const tool = (name: string, input: Record<string, string>): ChatItem => ({
    kind: "tool",
    id: "t",
    name,
    input,
  });

  it("finds a Read's image and resolves a screenshot's relative name with /", () => {
    expect(
      toolImagePath(
        tool("Read", { file_path: "/Users/me/p/a.png" }),
        "/Users/me/p",
        "mac",
      ),
    ).toBe("/Users/me/p/a.png");
    expect(
      toolImagePath(
        tool("mcp__playwright__browser_take_screenshot", {
          filename: ".screenshots/v1.png",
        }),
        "/Users/me/p",
        "mac",
      ),
    ).toBe("/Users/me/p/.screenshots/v1.png");
  });

  it("keeps an absolute screenshot name as it is", () => {
    expect(
      toolImagePath(
        tool("mcp__chrome-devtools__take_screenshot", {
          filePath: "/tmp/shot.png",
        }),
        "/Users/me/p",
        "mac",
      ),
    ).toBe("/tmp/shot.png");
  });
});

describe("the images of a chat of the other machine", () => {
  // One list read twice: the cache keeps each platform's answer apart.
  const text = (id: string, body: string): ChatItem => ({
    kind: "text",
    id,
    text: body,
    streaming: false,
  });

  it("recognises a Windows path in a pane of pc1 seen from the Mac", () => {
    const item = text("t1", "Voir C:\\proj\\shots\\a.png et /Users/me/b.png");
    const gallery = chatGallery([item], "C:\\proj", "windows");
    expect(gallery.byItem.get("t1")?.map((r) => r.path)).toEqual([
      "C:\\proj\\shots\\a.png",
    ]);
  });

  it("recognises a Mac path in a pane of the Mac seen from pc1", () => {
    const item = text("t2", "Voir /Users/me/p/a.png et C:\\proj\\b.png");
    const gallery = chatGallery([item], "/Users/me/p", "mac");
    expect(gallery.byItem.get("t2")?.map((r) => r.path)).toEqual([
      "/Users/me/p/a.png",
    ]);
  });

  it("keeps the answer of each platform for the same message", () => {
    const item = text("t3", "C:\\p\\a.png and /Users/me/b.png");
    const win = chatGallery([item], null, "windows").all.map((r) => r.path);
    const mac = chatGallery([item], null, "mac").all.map((r) => r.path);
    expect(win).toEqual(["C:\\p\\a.png"]);
    expect(mac).toEqual(["/Users/me/b.png"]);
  });

  it("reads a user message's cards and named images with the pane's platform", () => {
    const item: ChatItem = {
      kind: "user",
      id: "u",
      text: "Look at /Users/me/p/a.png",
      images: 0,
    };
    expect(userMessageView(item, null, "mac").named).toEqual([
      "/Users/me/p/a.png",
    ]);
    expect(userMessageView(item, null, "windows").named).toEqual([]);
  });

  it("draws the images of the pane's platform as minis", () => {
    const win = drawnImageKeys("see C:\\p\\a.png", null, "windows");
    const mac = drawnImageKeys("see /Users/me/a.png", null, "mac");
    expect([...win]).toEqual(["c:\\p\\a.png"]);
    expect([...mac]).toEqual(["\\users\\me\\a.png"]);
    expect(drawnImageKeys("see /Users/me/a.png", null, "windows").size).toBe(0);
  });
});
