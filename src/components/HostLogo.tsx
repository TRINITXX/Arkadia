import { hostName } from "@/lib/hostUi";
import type { Host } from "@/types";

// Simple Icons (CC0). Drawn rather than typed as « Apple »: that glyph only
// exists in Apple's fonts.
const APPLE_PATH =
  "M12.152 6.896c-.948 0-2.415-1.078-3.96-1.04-2.04.027-3.91 1.183-4.961 3.014-2.117 3.675-.546 9.103 1.519 12.09 1.013 1.454 2.208 3.09 3.792 3.039 1.52-.065 2.09-.987 3.935-.987 1.831 0 2.35.987 3.96.948 1.637-.026 2.676-1.48 3.676-2.948 1.156-1.688 1.636-3.325 1.662-3.415-.039-.013-3.182-1.221-3.22-4.857-.026-3.04 2.48-4.494 2.597-4.559-1.429-2.09-3.623-2.324-4.39-2.376-2-.156-3.675 1.09-4.61 1.09zM15.53 3.83c.843-1.012 1.4-2.427 1.245-3.83-1.207.052-2.662.805-3.532 1.818-.78.896-1.454 2.338-1.273 3.714 1.338.104 2.715-.688 3.559-1.701";
const WINDOWS_PATH =
  "M0,0H11.377V11.372H0ZM12.623,0H24V11.372H12.623ZM0,12.623H11.377V24H0Zm12.623,0H24V24H12.623";

/**
 * The mark of a tab, project or popup: the Apple logo for the Mac, nothing
 * for pc1 (Alexis, 16/12/2026: only the Mac's things are marked). The
 * two-logo switch alone shows the Windows logo, through `HostLogo`.
 */
export function MacMark(props: Parameters<typeof HostLogo>[0]) {
  return props.host === "mac" ? <HostLogo {...props} /> : null;
}

/**
 * The logo of the machine something lives on: Windows for pc1, Apple for the
 * Mac. `currentColor`, so the parent's text colour paints it. Named for a
 * screen reader unless `decorative` (a switch button that already has its
 * own name).
 */
export function HostLogo({
  host,
  size = 12,
  decorative = false,
  className = "shrink-0",
}: {
  host: Host;
  size?: number;
  decorative?: boolean;
  className?: string;
}) {
  const label = `Sur ${hostName(host)}`;
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="currentColor"
      className={className}
      data-host={host}
      {...(decorative
        ? { "aria-hidden": true }
        : { role: "img", "aria-label": label })}
    >
      {!decorative && <title>{label}</title>}
      <path d={host === "mac" ? APPLE_PATH : WINDOWS_PATH} />
    </svg>
  );
}
