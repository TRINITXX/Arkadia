import { describe, expect, it } from "vitest";
import {
  clickablePath,
  filePathAlone,
  findImagePaths,
  isImagePath,
  isVideoPath,
  splitFilePaths,
  splitImagePaths,
} from "./imagePaths";

describe("splitImagePaths", () => {
  it("cuts the prose around each mention, resolving relative ones", () => {
    expect(
      splitImagePaths("voir C:\\a\\x.png et .shots/y.png ok", "C:\\p"),
    ).toEqual([
      { text: "voir " },
      { text: "C:\\a\\x.png", path: "C:\\a\\x.png" },
      { text: " et " },
      { text: ".shots/y.png", path: "C:\\p\\.shots\\y.png" },
      { text: " ok" },
    ]);
  });

  it("returns the text untouched when nothing matches", () => {
    expect(splitImagePaths("rien ici")).toEqual([{ text: "rien ici" }]);
  });

  it("covers the whole input, mention first or last", () => {
    const text = "C:\\a\\x.png suivi";
    const segments = splitImagePaths(text);
    expect(segments.map((s) => s.text).join("")).toBe(text);
    expect(segments[0].path).toBe("C:\\a\\x.png");
  });
});

describe("splitFilePaths", () => {
  it("finds each file's path, spaces in its folders, two on a line", () => {
    const a = "C:\\Users\\me\\Claude Desktop\\aeo\\CHANGELOG.md";
    const b = "C:\\x\\v1.2\\notes.tar.gz";
    const text = `Journal : ${a}, archive ${b}.`;
    expect(
      splitFilePaths(text)
        .filter((s) => s.path)
        .map((s) => s.path),
    ).toEqual([a, b]);
    expect(
      splitFilePaths(text)
        .map((s) => s.text)
        .join(""),
    ).toBe(text);
  });

  it("leaves images, videos and folders to others", () => {
    expect(splitFilePaths("C:\\a\\x.png puis C:\\a\\y.mp4")).toEqual([
      { text: "C:\\a\\x.png puis C:\\a\\y.mp4" },
    ]);
    expect(splitFilePaths("dans C:\\proj\\src ici")).toEqual([
      { text: "dans C:\\proj\\src ici" },
    ]);
    // A dot folder is no file: its tag would open the Explorer.
    expect(splitFilePaths("voir C:\\Users\\me\\.claude ici")).toEqual([
      { text: "voir C:\\Users\\me\\.claude ici" },
    ]);
  });

  it("says when a code is one file's path alone", () => {
    expect(filePathAlone("C:\\a\\b.ts")).toBe("C:\\a\\b.ts");
    expect(filePathAlone("cp C:\\a\\b.ts x")).toBeNull();
    expect(filePathAlone("C:\\a\\x.png")).toBeNull();
  });
});

describe("isImagePath", () => {
  it("accepts absolute Windows image paths", () => {
    expect(isImagePath("C:\\shots\\screen.png")).toBe(true);
    expect(isImagePath("D:/img/photo.JPEG")).toBe(true);
  });

  it("rejects relative paths and non-images", () => {
    expect(isImagePath("shots/screen.png")).toBe(false);
    expect(isImagePath("C:\\code\\main.rs")).toBe(false);
    expect(isImagePath("C:\\x\\tool.exe")).toBe(false);
  });
});

describe("video paths", () => {
  it("are found in prose like images, and told apart from them", () => {
    const text =
      "Preuve : C:\\Desktop\\.screenshots\\essai_v1.mp4 et C:\\a\\x.png";
    expect(findImagePaths(text)).toEqual([
      "C:\\Desktop\\.screenshots\\essai_v1.mp4",
      "C:\\a\\x.png",
    ]);
    expect(isVideoPath("C:\\Desktop\\.screenshots\\essai_v1.mp4")).toBe(true);
    expect(isVideoPath("D:/clips/demo.WEBM")).toBe(true);
    expect(isVideoPath("C:\\a\\x.png")).toBe(false);
    expect(isImagePath("C:\\a\\demo.mp4")).toBe(false);
  });

  it("never cut an image path short at a video extension inside it", () => {
    expect(
      findImagePaths(
        "C:\\clips\\demo.mp4.png et C:\\x\\clip.mov-frames\\1.png",
      ),
    ).toEqual(["C:\\clips\\demo.mp4.png", "C:\\x\\clip.mov-frames\\1.png"]);
  });

  it("never take a TypeScript file for a video", () => {
    expect(
      findImagePaths("voir C:\\src\\main.ts et src\\lib\\x.ts", 12, "C:\\p"),
    ).toEqual([]);
    expect(isVideoPath("C:\\src\\main.ts")).toBe(false);
  });
});

describe("findImagePaths", () => {
  it("finds paths with both slash styles", () => {
    const text = "saved to C:\\a\\b\\shot.png and also D:/x/y.webp done";
    expect(findImagePaths(text)).toEqual(["C:\\a\\b\\shot.png", "D:/x/y.webp"]);
  });

  it("does not swallow a :line suffix", () => {
    // ':' is excluded from path segments, so the match stops at the extension.
    expect(findImagePaths("see C:\\a\\shot.png:12:3 here")).toEqual([
      "C:\\a\\shot.png",
    ]);
  });

  it("ignores relative mentions and non-image files", () => {
    expect(findImagePaths("look at shot.png or C:\\a\\code.ts")).toEqual([]);
  });

  it("keeps paths with spaces, stopping at the extension", () => {
    expect(
      findImagePaths(
        "capture : C:\\Users\\me\\Claude Desktop\\.screenshots\\vue 1.png puis la suite",
      ),
    ).toEqual(["C:\\Users\\me\\Claude Desktop\\.screenshots\\vue 1.png"]);
  });

  it("keeps an apostrophe, accents and spaces inside the name", () => {
    const shot =
      "C:\\Users\\TRINITX\\Pictures\\Screenshots\\Capture d'écran 2026-10-31 130956.png";
    expect(findImagePaths(`"${shot}"`)).toEqual([shot]);
    expect(findImagePaths(`regarde ${shot} stp`)).toEqual([shot]);
    expect(findImagePaths("C:\\Été\\l’œil d'or.jpg")).toEqual([
      "C:\\Été\\l’œil d'or.jpg",
    ]);
  });

  it("ends a path at a closing quote, never inside it", () => {
    expect(findImagePaths("'C:\\a b\\x.png' et 'D:\\y.png'")).toEqual([
      "C:\\a b\\x.png",
      "D:\\y.png",
    ]);
    expect(findImagePaths('"C:\\a\\x.png" puis "C:\\b\\y.png"')).toEqual([
      "C:\\a\\x.png",
      "C:\\b\\y.png",
    ]);
    // A quote opened after a folder is no part of the name.
    expect(findImagePaths("C:\\dir 'shot.png'")).toEqual([]);
  });

  it("never merges two paths on one line", () => {
    expect(findImagePaths("C:\\a\\notes.md et D:\\b c\\shot.jpg")).toEqual([
      "D:\\b c\\shot.jpg",
    ]);
  });

  it("stops at markdown backticks", () => {
    expect(findImagePaths("`C:\\a b\\x.png` et `C:\\c\\y.gif`")).toEqual([
      "C:\\a b\\x.png",
      "C:\\c\\y.gif",
    ]);
  });

  it("resolves relative paths against the base dir, in text order", () => {
    const base = "C:\\Users\\me\\VTC-Planner-Mobile";
    expect(
      findImagePaths(
        "voir `.screenshots/a.png`, C:\\x\\b.png et docs\\img\\c.jpg",
        12,
        base,
      ),
    ).toEqual([
      `${base}\\.screenshots\\a.png`,
      "C:\\x\\b.png",
      `${base}\\docs\\img\\c.jpg`,
    ]);
  });

  it("counts a relative path and its absolute spelling once", () => {
    const base = "C:\\p";
    expect(
      findImagePaths(
        ".screenshots/a.png — C:\\p\\.screenshots\\a.png",
        12,
        base,
      ),
    ).toEqual(["C:\\p\\.screenshots\\a.png"]);
  });

  it("ignores relative paths without a base dir, bare names and URLs", () => {
    expect(findImagePaths(".screenshots/a.png")).toEqual([]);
    expect(
      findImagePaths("shot.png, https://x.io/y/z.png, lot4-*.png", 12, "C:\\p"),
    ).toEqual([]);
  });

  it("dedupes case-insensitively and caps results", () => {
    const p = "C:\\a\\s.png";
    const many = Array.from({ length: 20 }, (_, i) => `C:\\a\\s${i}.png`).join(
      " ",
    );
    expect(findImagePaths(`${p} ${p.toUpperCase()}`)).toEqual([p]);
    expect(findImagePaths(many)).toHaveLength(12);
  });
});

describe("clickablePath", () => {
  it("opens a capture whose name holds an apostrophe, never a quoted one", () => {
    const shot = String.raw`C:\Users\TRINITX\Pictures\Screenshots\Capture d'écran 2026-10-31 130956.png`;
    expect(clickablePath(shot)).toBe(shot);
    expect(clickablePath(`${shot}:12:3`)).toBe(shot);
    expect(clickablePath(`'${shot}'`)).toBeNull();
    expect(clickablePath("https://example.com/a.png")).toBeNull();
  });
});

describe("on macOS", () => {
  const MAC = "mac";

  it("finds images and videos under a known root or ~/, spaces allowed", () => {
    expect(
      findImagePaths(
        'voir /Users/me/Claude Desktop/a.png, "~/Projets/b.mov" et /tmp/c.jpg.',
        12,
        null,
        MAC,
      ),
    ).toEqual([
      "/Users/me/Claude Desktop/a.png",
      "~/Projets/b.mov",
      "/tmp/c.jpg",
    ]);
  });

  it("ignores a bare /word, a URL path, a fraction and a Windows path", () => {
    const prose =
      "GET /api/img/logo.png, https://x.io/Users/a/b.png, and/or /tmp then c.png, C:\\a\\d.png";
    expect(findImagePaths(prose, 12, null, MAC)).toEqual([]);
    expect(splitFilePaths("fetch /api/users/list.json now", MAC)).toEqual([
      { text: "fetch /api/users/list.json now" },
    ]);
  });

  it("does not read a POSIX path on Windows", () => {
    expect(findImagePaths("voir /Users/me/a.png", 12, null, "windows")).toEqual(
      [],
    );
  });

  it("resolves a relative image onto the working folder with /", () => {
    expect(
      splitImagePaths("voir ./.shots/y.png ok", "/Users/me/p/", MAC),
    ).toEqual([
      { text: "voir " },
      { text: "./.shots/y.png", path: "/Users/me/p/.shots/y.png" },
      { text: " ok" },
    ]);
  });

  it("cuts the file paths of the prose, a dotfile or a folder is none", () => {
    const text = "edit /Users/me/app/notes.md and ~/.zshrc or /Users/me/v1.2/";
    expect(splitFilePaths(text, MAC)).toEqual([
      { text: "edit " },
      { text: "/Users/me/app/notes.md", path: "/Users/me/app/notes.md" },
      { text: " and ~/.zshrc or /Users/me/v1.2/" },
    ]);
    expect(filePathAlone("/Users/me/a.txt", MAC)).toBe("/Users/me/a.txt");
  });

  it("opens a whole path in inline code, a :line suffix aside, never a URL", () => {
    expect(clickablePath("/Users/me/src/a.ts:12:3", MAC)).toBe(
      "/Users/me/src/a.ts",
    );
    expect(clickablePath("~/Projets/app", MAC)).toBe("~/Projets/app");
    expect(clickablePath("/api/users", MAC)).toBeNull();
    expect(clickablePath("https://example.com/a.png", MAC)).toBeNull();
  });

  it("tells images and videos by extension from a rooted path", () => {
    expect(isImagePath("/Users/me/a.PNG", "mac")).toBe(true);
    expect(isVideoPath("~/Movies/a.mov", "mac")).toBe(true);
    expect(isImagePath("C:\\a\\b.png", "mac")).toBe(false);
  });
});
