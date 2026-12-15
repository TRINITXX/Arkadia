import { useEffect, useRef } from "react";
import { Globe, Smartphone, X } from "lucide-react";
import { SIMULATOR_LABEL } from "@/lib/artifactTabs";

/** What a tab of the artifact panel shows: the desktop's `ArtifactItem`, or
 *  the Mac page's `RemoteArtifact` (`kind` absent or `page`: a claude.ai
 *  page). */
export interface ArtifactTab {
  key: string;
  title: string | null;
  kind?: "page" | "chrome" | "opencli" | "simulator";
}

/** The tab's label: its title once known, else what it is. */
function artifactTabLabel(item: ArtifactTab): string {
  return (
    item.title?.trim() ||
    (item.kind === "simulator"
      ? SIMULATOR_LABEL
      : item.kind === "chrome" || item.kind === "opencli"
        ? "Chrome"
        : "Artefact")
  );
}

function closeTitle(item: ArtifactTab): string {
  switch (item.kind) {
    case "simulator":
      return "Retirer du panneau (le simulateur reste allumé sur le Mac)";
    case "opencli":
      return "Retirer du panneau (la fenêtre reste ouverte pour OpenCLI)";
    case "chrome":
      return "Retirer du panneau (la fenêtre reste ouverte pour Claude)";
    default:
      return "Fermer cet artefact";
  }
}

/**
 * The tabs of the artifact panel, one per item, in the panel's top row: the
 * desktop's (`ArtifactPanel`) and the Mac page's. Beyond the row they scroll
 * (wheel, no bar), and the one on screen is brought into view, a new
 * artifact being the last one.
 */
export function ArtifactTabRow({
  items,
  activeKey,
  onSelect,
  onClose,
}: {
  items: ArtifactTab[];
  /** The item on screen. */
  activeKey: string | undefined;
  onSelect: (key: string) => void;
  onClose: (key: string) => void;
}) {
  const tablistRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    tablistRef.current
      ?.querySelector('[aria-selected="true"]')
      // The whole tab, its close button included, not only its title.
      ?.parentElement?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [activeKey, items.length]);

  return (
    <div
      ref={tablistRef}
      role="tablist"
      aria-label="Artefacts de cet onglet"
      onWheel={(e) => {
        e.currentTarget.scrollLeft += e.deltaY;
      }}
      className="flex min-w-0 flex-1 gap-0.5 self-end overflow-x-auto [scrollbar-width:none]"
    >
      {items.map((item) => {
        const isActive = item.key === activeKey;
        const label = artifactTabLabel(item);
        return (
          <div
            key={item.key}
            className={`group flex min-w-24 max-w-44 items-center gap-1.5 rounded-t-md pl-2.5 pr-1 text-xs ${
              isActive
                ? "bg-[#f3f0e8] font-semibold text-zinc-900"
                : "text-zinc-400 hover:bg-zinc-900 hover:text-zinc-200"
            }`}
          >
            <button
              type="button"
              role="tab"
              aria-selected={isActive}
              onClick={() => onSelect(item.key)}
              className="flex min-w-0 flex-1 items-center gap-1.5 truncate py-1.5 text-left"
              title={label}
            >
              {item.kind === "simulator" ? (
                <Smartphone size={12} className="shrink-0" />
              ) : (
                (item.kind === "chrome" || item.kind === "opencli") && (
                  <Globe size={12} className="shrink-0" />
                )
              )}
              <span className="truncate">{label}</span>
            </button>
            <button
              type="button"
              onClick={() => onClose(item.key)}
              className={`flex size-5 shrink-0 items-center justify-center rounded ${
                isActive
                  ? "text-zinc-500 hover:bg-zinc-300 hover:text-zinc-900"
                  : "text-zinc-500 hover:bg-zinc-800 hover:text-zinc-100"
              }`}
              title={closeTitle(item)}
              aria-label={`Fermer ${label}`}
            >
              <X size={12} />
            </button>
          </div>
        );
      })}
    </div>
  );
}
