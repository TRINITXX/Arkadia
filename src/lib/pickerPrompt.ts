import { quotePathsForShell, type PaneShell } from "@/lib/shellQuote";

/**
 * Renders picked photo paths as the text typed into Claude Code's prompt.
 *
 * Every path is quoted: the camera roll lives under `iCloud Photos`, so an
 * unquoted path would read as two arguments and the model would go looking
 * for a file that doesn't exist. The prompt may be a shell's (the rail shows
 * on any `❯` row), and Downloads holds names a website chose: quoted by pwsh's
 * rule (`quotePathsForShell`), a plain name in double quotes as before, and a
 * name with a control character (none on Windows) left out; a pane on the
 * Mac takes zsh's rule (`posix`). A trailing space
 * lets the user keep typing their request straight after, and nothing is
 * submitted — the caller sends no `\r`.
 */
export function quotePathsForPrompt(
  paths: string[],
  shell: PaneShell = "pwsh",
): string {
  const { text } = quotePathsForShell(paths, shell);
  return text ? `${text} ` : "";
}
