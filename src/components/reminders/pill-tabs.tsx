import type { ReactNode } from "react";
import type { ReminderTab } from "@/lib/reminderMenu";

/** « À lancer », « À venir », « Faits »: the tabs of the menu, as pills. */
export function PillTabs({
  tab,
  onTab,
  dueCount,
  nextCount,
  right,
}: {
  tab: ReminderTab;
  onTab: (tab: ReminderTab) => void;
  dueCount: number;
  nextCount: number;
  /** At the end of the row (« Tout lancer »). */
  right?: ReactNode;
}) {
  const item = (key: ReminderTab) =>
    `flex items-center gap-1.5 rounded-full px-3 py-1 text-[12px] ${
      key === tab
        ? "bg-zinc-700/80 text-zinc-50 shadow-sm"
        : "text-zinc-400 hover:text-zinc-200"
    }`;
  return (
    <div className="flex shrink-0 items-center gap-2">
      <div
        role="tablist"
        className="flex rounded-full bg-zinc-950/70 p-0.5 ring-1 ring-inset ring-white/[0.06]"
      >
        <button
          type="button"
          role="tab"
          aria-selected={tab === "due"}
          onClick={() => onTab("due")}
          className={item("due")}
        >
          À lancer
          {dueCount > 0 && (
            <span className="rounded-full bg-amber-400 px-1.5 text-[10px] font-semibold leading-4 text-zinc-950">
              {dueCount}
            </span>
          )}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === "next"}
          onClick={() => onTab("next")}
          className={item("next")}
        >
          À venir
          {nextCount > 0 && (
            <span className="text-[10px] text-zinc-500">{nextCount}</span>
          )}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === "done"}
          onClick={() => onTab("done")}
          className={item("done")}
        >
          Faits
        </button>
      </div>
      <span className="flex-1" />
      {right}
    </div>
  );
}
