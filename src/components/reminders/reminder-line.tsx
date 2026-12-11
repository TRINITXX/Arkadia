import type { ReactNode } from "react";
import { ChevronDown, ChevronRight, Repeat } from "lucide-react";
import { KIT, META, TITLE } from "@/components/reminders/reminder-kit";

/**
 * A row of a card: a click anywhere on it but its buttons unfolds it. The
 * title, its series mark and what the row says at the right (`meta`) are the
 * unfolding button; `actions` sit beside it.
 */
export function ReminderLine({
  title,
  series = false,
  meta,
  actions,
  open,
  onToggle,
  children,
}: {
  title: string;
  /** Marks a series with the repeat icon. */
  series?: boolean;
  meta?: string;
  actions?: ReactNode;
  open: boolean;
  onToggle: () => void;
  children: ReactNode;
}) {
  const Chevron = open ? ChevronDown : ChevronRight;
  return (
    <div className={open ? KIT.wrapOpen : KIT.wrap}>
      <div className="flex items-center gap-2 pr-2">
        <button
          type="button"
          aria-expanded={open}
          onClick={onToggle}
          className="flex min-w-0 flex-1 items-center gap-2 rounded-lg py-[7px] pl-2 text-left outline-none focus-visible:ring-1 focus-visible:ring-white/20"
        >
          <Chevron size={13} className="shrink-0 text-zinc-600" />
          <span className="flex min-w-0 flex-1 items-center gap-1.5">
            <span className={TITLE} title={title}>
              {title}
            </span>
            {series && <Repeat size={11} className="shrink-0 text-zinc-500" />}
          </span>
          {meta && <span className={META}>{meta}</span>}
        </button>
        {actions}
      </div>
      {open && <div className={KIT.fold}>{children}</div>}
    </div>
  );
}
