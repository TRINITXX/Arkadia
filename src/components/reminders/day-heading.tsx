/** A day's heading in « À venir » and « Faits », its count at the right. */
export function DayHeading({ label, count }: { label: string; count: number }) {
  return (
    <div className="flex items-baseline gap-2 px-1 pt-1">
      <span className="text-[12px] font-semibold text-zinc-300">{label}</span>
      <span className="text-[11px] text-zinc-500">{count}</span>
    </div>
  );
}
