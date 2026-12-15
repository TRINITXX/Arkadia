import { describe, expect, it } from "vitest";
import {
  quotePathForShell,
  quotePathsForShell,
  refusedPathsNotice,
} from "@/lib/shellQuote";

const DIR = "C:\\Users\\me\\Downloads\\";

/** Names that would run `calc` if typed in plain double quotes. */
const MALICIOUS = [
  "a\u201c;calc;\u201c.png", // “ closes a pwsh double-quoted string
  "a\u201d;calc;\u201e.png", // ” and „ too
  "$(calc).png",
  "a`$(calc).png",
  "it's $(calc).png",
  "a\u2018;calc;\u2018$x.png", // ‘ closes a pwsh single-quoted string
  "a\u2019\u201a\u201b'$x.png",
  "%PATH%.png",
  "!x.png",
];

const SINGLE = "'\u2018\u2019\u201a\u201b";
const DOUBLE = '"\u201c\u201d\u201e';

/**
 * What pwsh reads from one quoted token, as its tokenizer does: in single
 * quotes, any two single-quote characters are the second one; in double
 * quotes, `$` or the backtick would be expanded (null). Null as well when the
 * token ends before the text does.
 */
function pwshRead(token: string): string | null {
  const open = token[0];
  if (SINGLE.includes(open)) {
    let out = "";
    for (let i = 1; i < token.length; i++) {
      const c = token[i];
      if (!SINGLE.includes(c)) out += c;
      else if (i + 1 < token.length && SINGLE.includes(token[i + 1]))
        out += token[++i];
      else return i === token.length - 1 ? out : null;
    }
    return null;
  }
  if (DOUBLE.includes(open)) {
    const inner = token.slice(1, -1);
    if (!DOUBLE.includes(token[token.length - 1])) return null;
    return /[$`"\u201c\u201d\u201e]/.test(inner) ? null : inner;
  }
  return null;
}

/** What a POSIX shell reads from single-quoted pieces glued by `\'`. */
function posixRead(token: string): string | null {
  const m = /^(?:'[^']*'|\\')+$/.exec(token);
  if (!m) return null;
  return token.replace(/'([^']*)'|\\'/g, (_, inner: string | undefined) =>
    inner === undefined ? "'" : inner,
  );
}

describe("quotePathForShell, pwsh", () => {
  it("keeps a plain path in double quotes, as before", () => {
    expect(quotePathForShell("C:\\path with space\\a.png", "pwsh")).toBe(
      '"C:\\path with space\\a.png"',
    );
    // Windows' screenshots: Claude Code in the pane reads the name unchanged.
    expect(quotePathForShell(`${DIR}Capture d'écran 1.png`, "pwsh")).toBe(
      `"${DIR}Capture d'écran 1.png"`,
    );
  });

  it("single-quotes a name pwsh would read, doubling every single quote", () => {
    expect(quotePathForShell(`${DIR}a\u201c;calc;\u201c.png`, "pwsh")).toBe(
      `'${DIR}a\u201c;calc;\u201c.png'`,
    );
    expect(quotePathForShell(`${DIR}it's $(calc).png`, "pwsh")).toBe(
      `'${DIR}it''s $(calc).png'`,
    );
    expect(quotePathForShell(`${DIR}a\u2018;calc;\u2018$.png`, "pwsh")).toBe(
      `'${DIR}a\u2018\u2018;calc;\u2018\u2018$.png'`,
    );
    expect(quotePathForShell("C:\\", "pwsh")).toBe("'C:\\'");
  });

  it("types every malicious name as one argument", () => {
    for (const name of MALICIOUS) {
      const token = quotePathForShell(DIR + name, "pwsh");
      expect(token && pwshRead(token), name).toBe(DIR + name);
    }
  });

  it("stays one argument in zsh too, for a shell taken for pwsh", () => {
    for (const name of ["!x.png", "$(calc).png", "a`id`.png"]) {
      expect(quotePathForShell(`/tmp/${name}`, "pwsh")).toBe(`'/tmp/${name}'`);
    }
    // A trailing backslash would escape the closing " in zsh.
    expect(quotePathForShell("C:\\dir\\", "pwsh")).toBe("'C:\\dir\\'");
  });
});

describe("quotePathForShell, posix", () => {
  it("single-quotes, an apostrophe as '\\''", () => {
    expect(quotePathForShell("/Users/me/a b.png", "posix")).toBe(
      "'/Users/me/a b.png'",
    );
    expect(quotePathForShell("/Users/me/it's.png", "posix")).toBe(
      "'/Users/me/it'\\''s.png'",
    );
  });

  it("types every malicious name as one argument", () => {
    for (const name of MALICIOUS) {
      const token = quotePathForShell(`/tmp/${name}`, "posix");
      expect(token && posixRead(token), name).toBe(`/tmp/${name}`);
    }
  });
});

describe("quotePathForShell, cmd", () => {
  it("double-quotes what cmd leaves alone in quotes", () => {
    expect(quotePathForShell("C:\\a b&calc.png", "cmd")).toBe(
      '"C:\\a b&calc.png"',
    );
    expect(quotePathForShell(`${DIR}a\u201c;calc;\u201c.png`, "cmd")).toBe(
      `"${DIR}a\u201c;calc;\u201c.png"`,
    );
  });

  it("refuses what cmd expands or closes even in quotes", () => {
    for (const name of ["%PATH%.png", "!x!.png", 'a"&calc&".png'])
      expect(quotePathForShell(DIR + name, "cmd"), name).toBeNull();
  });
});

describe("refused paths", () => {
  it("never types a control character, in any shell", () => {
    for (const shell of ["pwsh", "posix", "cmd"] as const) {
      expect(quotePathForShell("/tmp/a\nrm -rf x.png", shell)).toBeNull();
      expect(quotePathForShell("/tmp/a\u001b[201~.png", shell)).toBeNull();
      expect(quotePathForShell("", shell)).toBeNull();
    }
  });

  it("types the others and names the refused in the notice", () => {
    const { text, refused } = quotePathsForShell(
      ["C:\\a.png", `${DIR}%PATH%.png`, "C:\\b c.pdf"],
      "cmd",
    );
    expect(text).toBe('"C:\\a.png" "C:\\b c.pdf"');
    expect(refused).toEqual([`${DIR}%PATH%.png`]);
    expect(refusedPathsNotice(refused)).toBe(
      "Chemin non saisi dans le terminal (caractère spécial) : %PATH%.png",
    );
    expect(refusedPathsNotice([])).toBeNull();
  });
});
