import type { ReactNode } from "react";
import { ProjectDot } from "@/components/reminders/project-dot";

/** One project's card: its dot, name and count, an action at the right. */
export function ProjectCard({
  name,
  color,
  count,
  action,
  children,
}: {
  name: string;
  color?: string | null;
  /** « À lancer » only: how many reminders the card holds. */
  count?: number;
  action?: ReactNode;
  children: ReactNode;
}) {
  return (
    <div className="rounded-xl bg-zinc-950/60 pb-1 ring-1 ring-inset ring-white/[0.06]">
      <div className="flex items-center gap-2 px-3 pb-1 pt-2.5">
        <ProjectDot color={color} />
        <span className="min-w-0 truncate text-[12px] font-medium text-zinc-200">
          {name}
        </span>
        {count !== undefined && (
          <span className="text-[11px] text-zinc-500">{count}</span>
        )}
        <span className="flex-1" />
        {action}
      </div>
      {children}
    </div>
  );
}
