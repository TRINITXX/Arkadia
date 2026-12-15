import { useEffect, useRef, useState } from "react";
import {
  DndContext,
  PointerSensor,
  useSensor,
  useSensors,
  type DragEndEvent,
} from "@dnd-kit/core";
import {
  SortableContext,
  horizontalListSortingStrategy,
  useSortable,
} from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { Laptop, Minus, Square, X } from "lucide-react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import type { UnlistenFn } from "@tauri-apps/api/event";
import type { Tab } from "@/types";
import type { AccountMark } from "@/lib/accounts";
import { paneTabTitle } from "@/lib/paneTitle";
import { AccountDot } from "./AccountDot";
import { isMacOS } from "@/lib/platform";
import { hostOf, isHostUnreachable } from "@/lib/hostUi";
import { usePeerState } from "@/lib/paneTransport";
import { HostLogo } from "./HostLogo";

interface TabBarProps {
  tabs: Tab[];
  activeTabId: string | null;
  bellTabs: Record<string, true>;
  /** Claude account of each tab; empty while there is a single account. */
  accountMarks: Record<string, AccountMark>;
  /** Tabs whose shell runs on the Mac (the project's « Sur le Mac »). */
  macTabs?: Record<string, true>;
  onActivate: (id: string) => void;
  onClose: (id: string) => void;
  onContextMenu: (id: string, x: number, y: number) => void;
  onSpawn: () => void;
  onReorder: (oldIndex: number, newIndex: number) => void;
  disabled?: boolean;
  /** The window's minimize, maximize and close buttons (on by default); the
   *  client page has no window of its own to drive. */
  windowControls?: boolean;
  /** Room on the left for the macOS traffic lights. */
  leadingGap?: boolean;
}

export function TabBar({
  tabs,
  activeTabId,
  bellTabs,
  accountMarks,
  macTabs,
  onActivate,
  onClose,
  onContextMenu,
  onSpawn,
  onReorder,
  disabled = false,
  windowControls = true,
  leadingGap = false,
}: TabBarProps) {
  const { connected: peerConnected } = usePeerState();
  const sensors = useSensors(
    useSensor(PointerSensor, {
      activationConstraint: { distance: 5 },
    }),
  );
  // No scrollbar: the active tab is brought into view when it changes
  // (sidebar, Ctrl+Tab, a new tab), the wheel scrolls the rest.
  const stripRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    stripRef.current
      ?.querySelector('[data-active-tab="true"]')
      ?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [activeTabId, tabs.length]);

  const handleDragEnd = (event: DragEndEvent) => {
    const { active, over } = event;
    if (!over || active.id === over.id) return;
    const oldIndex = tabs.findIndex((t) => t.id === active.id);
    const newIndex = tabs.findIndex((t) => t.id === over.id);
    if (oldIndex < 0 || newIndex < 0) return;
    onReorder(oldIndex, newIndex);
  };

  return (
    <div
      className="chrome-surface flex h-9 items-stretch border-b border-zinc-800 bg-zinc-950 select-none"
      data-tauri-drag-region
    >
      {/* macOS, side panel closed: the native traffic lights float over the
          bar's left end. */}
      {leadingGap && (
        <div className="w-[76px] shrink-0" data-tauri-drag-region />
      )}
      <div
        ref={stripRef}
        className="flex min-w-0 flex-1 items-stretch overflow-x-auto overflow-y-hidden [scrollbar-width:none]"
        data-tauri-drag-region
        // No bar: the wheel scrolls the tabs that do not fit.
        onWheel={(e) => {
          e.currentTarget.scrollLeft += e.deltaY;
        }}
      >
        <DndContext sensors={sensors} onDragEnd={handleDragEnd}>
          <SortableContext
            items={tabs.map((t) => t.id)}
            strategy={horizontalListSortingStrategy}
          >
            {tabs.map((tab) => (
              <SortableTab
                key={tab.id}
                tab={tab}
                active={tab.id === activeTabId}
                hasBell={!!bellTabs[tab.id] && tab.id !== activeTabId}
                account={accountMarks[tab.id]}
                onMac={!!macTabs?.[tab.id]}
                away={isHostUnreachable(tab.host, peerConnected)}
                onActivate={onActivate}
                onClose={onClose}
                onContextMenu={onContextMenu}
              />
            ))}
          </SortableContext>
        </DndContext>
        {!disabled && (
          <button
            onClick={onSpawn}
            className="flex w-9 items-center justify-center text-zinc-500 hover:bg-zinc-900 hover:text-zinc-200"
            title="New tab (Ctrl+T)"
            aria-label="New tab"
          >
            +
          </button>
        )}
        <div className="flex-1" data-tauri-drag-region />
      </div>
      {windowControls && !isMacOS && <WindowControls />}
    </div>
  );
}

function WindowControls() {
  const winRef = useRef(getCurrentWindow());
  const [maximized, setMaximized] = useState(false);

  useEffect(() => {
    const win = winRef.current;
    let cancelled = false;
    let unlisten: UnlistenFn | undefined;

    const refresh = async () => {
      const m = await win.isMaximized();
      if (!cancelled) setMaximized(m);
    };

    void refresh();
    void win
      .onResized(() => {
        void refresh();
      })
      .then((u) => {
        if (cancelled) u();
        else unlisten = u;
      });

    return () => {
      cancelled = true;
      unlisten?.();
    };
  }, []);

  const win = winRef.current;
  return (
    <div className="flex items-stretch">
      <button
        type="button"
        onClick={() => void win.minimize()}
        className="flex w-11 items-center justify-center text-zinc-400 hover:bg-zinc-800 hover:text-zinc-100"
        aria-label="Minimize"
        title="Minimize"
      >
        <Minus size={14} strokeWidth={1.5} />
      </button>
      <button
        type="button"
        onClick={() => void win.toggleMaximize()}
        className="flex w-11 items-center justify-center text-zinc-400 hover:bg-zinc-800 hover:text-zinc-100"
        aria-label={maximized ? "Restore" : "Maximize"}
        title={maximized ? "Restore" : "Maximize"}
      >
        {maximized ? <RestoreIcon /> : <Square size={12} strokeWidth={1.5} />}
      </button>
      <button
        type="button"
        onClick={() => void win.close()}
        className="flex w-11 items-center justify-center text-zinc-400 hover:bg-red-600 hover:text-white"
        aria-label="Close"
        title="Close"
      >
        <X size={14} strokeWidth={1.5} />
      </button>
    </div>
  );
}

/** Win11-style "restore" icon: two overlapping squares. */
function RestoreIcon() {
  return (
    <svg
      width="12"
      height="12"
      viewBox="0 0 12 12"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.2"
      strokeLinejoin="round"
    >
      {/* Back square (top-right L-shape, partially hidden by the front one) */}
      <path d="M3 3 V1 H11 V9 H9" />
      {/* Front square (bottom-left) */}
      <rect x="1" y="3" width="8" height="8" />
    </svg>
  );
}

interface SortableTabProps {
  tab: Tab;
  active: boolean;
  hasBell: boolean;
  account: AccountMark | undefined;
  onMac: boolean;
  /** A tab of the other machine whose link is down: greyed, opens nothing. */
  away: boolean;
  onActivate: (id: string) => void;
  onClose: (id: string) => void;
  onContextMenu: (id: string, x: number, y: number) => void;
}

function SortableTab({
  tab,
  active,
  hasBell,
  account,
  onMac,
  away,
  onActivate,
  onClose,
  onContextMenu,
}: SortableTabProps) {
  const {
    attributes,
    listeners,
    setNodeRef,
    transform,
    transition,
    isDragging,
  } = useSortable({ id: tab.id });

  const style: React.CSSProperties = {
    transform: CSS.Transform.toString(transform),
    transition,
    opacity: isDragging ? 0.5 : away ? 0.5 : 1,
  };

  const title = paneTabTitle(tab.panes[tab.activePaneId]) || "pwsh";

  return (
    <div
      ref={setNodeRef}
      style={style}
      {...attributes}
      {...listeners}
      data-active-tab={active}
      onClick={() => {
        if (!away) onActivate(tab.id);
      }}
      aria-disabled={away || undefined}
      onAuxClick={(e) => {
        if (e.button === 1) {
          e.preventDefault();
          onClose(tab.id);
        }
      }}
      onContextMenu={(e) => {
        e.preventDefault();
        onContextMenu(tab.id, e.clientX, e.clientY);
      }}
      className={`group flex min-w-[120px] max-w-[220px] items-center gap-2 border-r border-zinc-800 px-3 text-xs ${
        away ? "cursor-default" : "cursor-pointer"
      } ${
        active
          ? "bg-zinc-900 text-zinc-100"
          : away
            ? "bg-zinc-950 text-zinc-400"
            : "bg-zinc-950 text-zinc-400 hover:bg-zinc-900/60 hover:text-zinc-200"
      }`}
      title={`${title}${hasBell ? " · 🔔" : ""}${onMac ? " · Mac" : ""}${away ? " · hors ligne" : ""}${
        account
          ? `
Compte : ${account.label}`
          : ""
      }`}
    >
      {hasBell && (
        <span
          aria-label="bell"
          className="size-1.5 shrink-0 rounded-full bg-amber-400"
        />
      )}
      {onMac && (
        <Laptop
          size={12}
          strokeWidth={2}
          aria-label="Sur le Mac"
          className="shrink-0 text-zinc-400"
        />
      )}
      <span className="relative inline-block truncate font-medium">
        {title}
      </span>
      <HostLogo host={hostOf(tab.host)} className="shrink-0 text-zinc-500" />
      {account && <AccountDot color={account.color} label={account.label} />}
      <button
        type="button"
        onPointerDown={(e) => e.stopPropagation()}
        onMouseDown={(e) => e.stopPropagation()}
        onClick={(e) => {
          e.stopPropagation();
          onClose(tab.id);
        }}
        aria-label="Close tab"
        title="Close tab"
        className={`ml-auto flex size-4 shrink-0 items-center justify-center rounded text-zinc-500 hover:bg-zinc-700 hover:text-zinc-100 ${
          active ? "opacity-100" : "opacity-0 group-hover:opacity-100"
        }`}
      >
        <X size={12} strokeWidth={2} />
      </button>
    </div>
  );
}
