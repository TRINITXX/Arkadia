/**
 * File paths typed into a terminal's prompt (a drop, a pasted file), quoted
 * for the shell of the pane so that no name can run a command: a file named
 * `a“;calc;“.png` must stay one argument, never close the quotes.
 *
 * - pwsh (pc1's panes, and the rule for a shell not known): double quotes as
 *   before for a plain name, so Claude Code in the pane reads it unchanged
 *   (`Capture d'écran ….png`, Windows' screenshots). A name with what pwsh
 *   reads in double quotes (`$`, the backtick, the double quotes `" “ ” „`)
 *   goes in single quotes instead, each single quote doubled, the curly
 *   `‘ ’ ‚ ‛` too: pwsh takes all of them as delimiters. Both forms also stay
 *   safe in a POSIX shell typed into by mistake (`!`, a trailing `\` take the
 *   single quotes).
 * - posix (the Mac's zsh panes, Git Bash): single quotes, `'` as `'\''`.
 * - cmd: double quotes, and a name with `%`, `!` or `"` (expanded or closing
 *   even inside them) is refused rather than typed.
 *
 * A control character (a newline would press Enter) is refused everywhere.
 */

/** The shell a pane types into. */
export type PaneShell = "pwsh" | "posix" | "cmd";

/** Whether `s` holds a C0, DEL or C1 control: never typed into a terminal. */
function hasControl(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 0x20 || (c >= 0x7f && c <= 0x9f)) return true;
  }
  return false;
}

/** What pwsh reads inside double quotes, plus what a POSIX shell would. */
const PWSH_DOUBLE_UNSAFE = /[$`"“”„!]|\\$/;

/** pwsh's single-quote delimiters: ' ‘ ’ ‚ ‛. */
const PWSH_SINGLE_QUOTES = /['‘’‚‛]/g;

/** What cmd reads inside double quotes. */
const CMD_UNSAFE = /[%!"]/;

/** `path` quoted for `shell`, or null when it cannot be typed safely. */
export function quotePathForShell(
  path: string,
  shell: PaneShell,
): string | null {
  if (!path || hasControl(path)) return null;
  switch (shell) {
    case "posix":
      return `'${path.replace(/'/g, "'\\''")}'`;
    case "cmd":
      return CMD_UNSAFE.test(path) ? null : `"${path}"`;
    case "pwsh":
      return PWSH_DOUBLE_UNSAFE.test(path)
        ? `'${path.replace(PWSH_SINGLE_QUOTES, (q) => q + q)}'`
        : `"${path}"`;
  }
}

/** What a drop of several paths types: the quoted ones, spaced, and the
 *  names of those refused, for the notice. */
export interface QuotedPaths {
  text: string;
  refused: string[];
}

/** `paths` quoted for `shell`, one space between them. */
export function quotePathsForShell(
  paths: readonly string[],
  shell: PaneShell,
): QuotedPaths {
  const quoted: string[] = [];
  const refused: string[] = [];
  for (const path of paths) {
    const q = quotePathForShell(path, shell);
    if (q === null) refused.push(path);
    else quoted.push(q);
  }
  return { text: quoted.join(" "), refused };
}

/** The notice for paths left out of a terminal, or null when none was. */
export function refusedPathsNotice(refused: readonly string[]): string | null {
  if (refused.length === 0) return null;
  const names = refused.map((p) => p.split(/[\\/]/).pop() || p).join(", ");
  return `Chemin non saisi dans le terminal (caractère spécial) : ${names}`;
}
