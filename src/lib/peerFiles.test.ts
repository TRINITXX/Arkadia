import { describe, expect, it, vi } from "vitest";
import {
  failureNotices,
  nameOfPath,
  paneShell,
  pathsPrompt,
  refusalNotice,
  sendInOrder,
  sendingNotice,
  type UploadSource,
} from "@/lib/peerFiles";

/** A file that reads as itself. */
const file = (name: string): UploadSource => ({
  name,
  file: new Blob([name]),
});

describe("which shell a pane types into", () => {
  it("follows the machine that holds the pane", () => {
    // pc1: its own panes run pwsh, the Mac's run zsh.
    expect(paneShell(false, false)).toBe("pwsh");
    expect(paneShell(true, false)).toBe("posix");
    // The Mac: its own panes run zsh, pc1's run pwsh.
    expect(paneShell(false, true)).toBe("posix");
    expect(paneShell(true, true)).toBe("pwsh");
  });

  it("quotes the paths there for that shell, a space left to type after", () => {
    const path = "C:\\Users\\a\\answer-images\\mac\\image.png";
    expect(pathsPrompt([path], true, true).text).toBe(`"${path}" `);
    const mac = "/Users/a/Library/Application Support/Arkadia/image.png";
    expect(pathsPrompt([mac, mac], true, false).text).toBe(
      `'${mac}' '${mac}' `,
    );
  });

  it("keeps a `!` in a zsh pane's name from expanding the history", () => {
    // Single quotes: zsh expands `!` in none of them.
    expect(pathsPrompt(["/Users/a/Wow! shot.png"], true, false).text).toBe(
      "'/Users/a/Wow! shot.png' ",
    );
    // pwsh takes it in single quotes too, as it does for `$`.
    expect(pathsPrompt(["C:\\a\\Wow! shot.png"], true, true).text).toBe(
      "'C:\\a\\Wow! shot.png' ",
    );
  });

  it("types nothing for a name it refuses, and says which it was", () => {
    expect(pathsPrompt(["/Users/a/x\ny.png"], true, false)).toEqual({
      text: "",
      refused: ["/Users/a/x\ny.png"],
    });
    // The others still go in.
    expect(
      pathsPrompt(["/Users/a/ok.png", "/Users/a/x\ny.png"], true, false),
    ).toEqual({ text: "'/Users/a/ok.png' ", refused: ["/Users/a/x\ny.png"] });
  });
});

describe("what is told while files go", () => {
  it("names the machine they go to", () => {
    expect(sendingNotice("mac")).toBe("Envoi vers le Mac…");
    expect(sendingNotice("pc1")).toBe("Envoi vers pc1…");
  });

  it("says what each refusal means, for either machine", () => {
    expect(refusalNotice("tooBig", "mac")).toBe(
      "Fichier trop lourd pour passer d'une machine à l'autre (plus de 200 Mo).",
    );
    expect(refusalNotice("unreachable", "mac")).toBe(
      "Le Mac n'est pas joignable.",
    );
    expect(refusalNotice("unreachable", "pc1")).toBe(
      "pc1 n'est pas joignable.",
    );
    expect(refusalNotice("refused", "mac")).toBe("Envoi refusé par le Mac.");
    expect(refusalNotice("refused", "pc1")).toBe("Envoi refusé par pc1.");
    expect(refusalNotice("folder", "pc1")).toBe(
      "Un dossier ne passe pas d'une machine à l'autre.",
    );
    expect(refusalNotice("unreadable", "pc1")).toMatch(/illisible/);
  });

  it("names the files only when the batch held several", () => {
    const failed = [{ name: "a.mov", refusal: "tooBig" as const }];
    expect(failureNotices(failed, "mac", 1)).toEqual([
      "Fichier trop lourd pour passer d'une machine à l'autre (plus de 200 Mo).",
    ]);
    expect(failureNotices(failed, "mac", 3)).toEqual([
      "Fichier trop lourd pour passer d'une machine à l'autre (plus de 200 Mo). Fichiers concernés : a.mov.",
    ]);
  });

  it("makes one toast per kind of refusal", () => {
    const notices = failureNotices(
      [
        { name: "a.mov", refusal: "tooBig" },
        { name: "b.png", refusal: "refused" },
        { name: "c.mov", refusal: "tooBig" },
      ],
      "pc1",
      4,
    );
    expect(notices).toHaveLength(2);
    expect(notices[0]).toMatch(/Fichiers concernés : a\.mov, c\.mov\.$/);
    expect(notices[1]).toBe(
      "Envoi refusé par pc1. Fichiers concernés : b.png.",
    );
    expect(failureNotices([], "pc1", 2)).toEqual([]);
  });
});

describe("sendInOrder", () => {
  it("sends one file after the other and answers their paths in order", async () => {
    const order: string[] = [];
    const send = vi.fn(async (_blob: Blob, name: string) => {
      order.push(`start ${name}`);
      // The first one is the slowest: the next must still wait for it.
      await new Promise((r) => globalThis.setTimeout(r, name === "a" ? 10 : 0));
      order.push(`end ${name}`);
      return { path: `/there/${name}` };
    });
    const out = await sendInOrder([file("a"), file("b"), file("c")], { send });
    expect(out).toEqual({
      paths: ["/there/a", "/there/b", "/there/c"],
      failures: [],
    });
    expect(order).toEqual([
      "start a",
      "end a",
      "start b",
      "end b",
      "start c",
      "end c",
    ]);
  });

  it("lists the files that fail and goes on with the rest", async () => {
    const send = vi.fn(async (_blob: Blob, name: string) =>
      name === "b"
        ? { refused: "refused" as const }
        : { path: `/there/${name}` },
    );
    const out = await sendInOrder([file("a"), file("b"), file("c")], { send });
    expect(out.paths).toEqual(["/there/a", "/there/c"]);
    expect(out.failures).toEqual([{ name: "b", refusal: "refused" }]);
  });

  it("does not try the rest once the other machine is unreachable", async () => {
    const send = vi.fn(async (_blob: Blob, name: string) =>
      name === "a" ? { path: "/there/a" } : { refused: "unreachable" as const },
    );
    const out = await sendInOrder([file("a"), file("b"), file("c")], { send });
    expect(send).toHaveBeenCalledTimes(2);
    expect(out.paths).toEqual(["/there/a"]);
    expect(out.failures).toEqual([
      { name: "b", refusal: "unreachable" },
      { name: "c", refusal: "unreachable" },
    ]);
  });

  it("lists a file that could not be read and goes on", async () => {
    const send = vi.fn(async (_file: unknown, name: string) =>
      name === "Projets"
        ? { refused: "folder" as const }
        : { path: `/there/${name}` },
    );
    const out = await sendInOrder([file("Projets"), file("x")], { send });
    expect(send).toHaveBeenCalledTimes(2);
    expect(out.paths).toEqual(["/there/x"]);
    expect(out.failures).toEqual([{ name: "Projets", refusal: "folder" }]);
  });
});

describe("names", () => {
  it("takes a file's last part, whichever slash", () => {
    expect(nameOfPath("C:\\Users\\a\\Capture d'écran.png")).toBe(
      "Capture d'écran.png",
    );
    expect(nameOfPath("/Users/a/x.mov")).toBe("x.mov");
  });
});
