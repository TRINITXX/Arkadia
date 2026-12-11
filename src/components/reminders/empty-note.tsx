import type { ReactNode } from "react";

export function EmptyNote({ children }: { children: ReactNode }) {
  return (
    <div className="px-2 py-10 text-center text-[12px] text-zinc-500">
      {children}
    </div>
  );
}
