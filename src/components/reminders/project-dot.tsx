/** A project without a colour of its own (an unknown conversation). */
const NO_COLOR = "#71717a";

/** The project's colour, as Arkadia gives it in its sidebar. */
export function ProjectDot({ color }: { color?: string | null }) {
  return (
    <span
      className="size-2 shrink-0 rounded-full"
      style={{ background: color ?? NO_COLOR }}
    />
  );
}
