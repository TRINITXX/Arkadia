import { HostLogo } from "@/components/HostLogo";
import { newSessionsLabel } from "@/lib/hostUi";
import type { Host } from "@/types";

const HOSTS: readonly Host[] = ["pc1", "mac"];

/**
 * The two-button switch at the bottom of the sidebar: on which machine new
 * tabs open. Logos only (Windows, Apple), pc1 on the left on both machines;
 * the names are the buttons' accessible names. `disabledHost`: a machine that
 * cannot be chosen (unreachable).
 */
export function HostSwitch({
  value,
  onChange,
  disabledHost,
}: {
  value: Host;
  onChange: (host: Host) => void;
  disabledHost?: Host;
}) {
  return (
    <div
      role="radiogroup"
      aria-label="Nouvelles sessions sur"
      className="flex overflow-hidden rounded border border-zinc-800"
    >
      {HOSTS.map((host, i) => {
        const selected = host === value;
        const disabled = host === disabledHost;
        const label = newSessionsLabel(host);
        return (
          <button
            key={host}
            type="button"
            role="radio"
            aria-checked={selected}
            aria-label={label}
            title={label}
            disabled={disabled}
            onClick={() => {
              if (!selected) onChange(host);
            }}
            className={`flex flex-1 items-center justify-center py-1.5 ${
              i > 0 ? "border-l border-zinc-800" : ""
            } ${
              selected
                ? "bg-zinc-800 text-zinc-100"
                : "text-zinc-500 hover:bg-zinc-900 hover:text-zinc-300"
            } ${disabled ? "cursor-default opacity-40 hover:bg-transparent hover:text-zinc-500" : ""}`}
          >
            <HostLogo host={host} size={13} decorative />
          </button>
        );
      })}
    </div>
  );
}
