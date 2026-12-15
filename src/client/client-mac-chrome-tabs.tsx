import { useEffect, useRef } from "react";
import { X } from "lucide-react";
import { ClientMacChromeTabIcon } from "@/client/client-mac-chrome-tab-icon";
import { tabIconSrc, tabLabel, type ChromeTab } from "@/client/macChromeView";

/**
 * The tabs of the Mac's Chrome window, drawn as Chrome draws them: icon,
 * truncated title, cross; the tab shown is the lighter one. A click shows a
 * tab, the cross closes it (the Chrome of Claude's own tab).
 */
export function ClientMacChromeTabs({
  tabs,
  shownTabId,
  onSelect,
  onClose,
}: {
  tabs: ChromeTab[];
  shownTabId: number | null;
  onSelect: (tabId: number) => void;
  onClose: (tabId: number) => void;
}) {
  const tablistRef = useRef<HTMLDivElement>(null);

  // Beyond the row the tabs scroll: the one shown is brought into view.
  useEffect(() => {
    tablistRef.current
      ?.querySelector('[aria-selected="true"]')
      // The whole tab, its cross included, not only its title.
      ?.parentElement?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [shownTabId, tabs.length]);

  return (
    <div
      ref={tablistRef}
      role="tablist"
      aria-label="Onglets du Chrome du Mac"
      onWheel={(e) => {
        e.currentTarget.scrollLeft += e.deltaY;
      }}
      className="flex h-8 shrink-0 items-end gap-0.5 overflow-x-auto bg-zinc-900 px-1.5 pt-1 [scrollbar-width:none]"
    >
      {tabs.map((tab) => {
        const shown = tab.tabId === shownTabId;
        const label = tabLabel(tab);
        return (
          <div
            key={tab.tabId}
            className={`group flex h-full min-w-16 max-w-48 flex-1 basis-0 items-center gap-1.5 rounded-t-lg pl-2.5 pr-1 text-xs ${
              shown
                ? "bg-zinc-800 text-zinc-100"
                : "text-zinc-400 hover:bg-zinc-800/60 hover:text-zinc-200"
            }`}
          >
            <button
              type="button"
              role="tab"
              aria-selected={shown}
              onClick={() => {
                if (!shown) onSelect(tab.tabId);
              }}
              className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
              title={label}
            >
              <ClientMacChromeTabIcon src={tabIconSrc(tab)} />
              <span className="truncate">{label}</span>
            </button>
            <button
              type="button"
              onClick={() => onClose(tab.tabId)}
              className="flex size-5 shrink-0 items-center justify-center rounded-full text-zinc-500 hover:bg-zinc-700 hover:text-zinc-100"
              title="Fermer l'onglet"
              aria-label={`Fermer l'onglet ${label}`}
            >
              <X size={12} />
            </button>
          </div>
        );
      })}
    </div>
  );
}
