import { Search, X } from "lucide-react";

/** « Chercher un rappel »: the search field of « À venir » and « Faits ». */
export function PillSearch({
  value,
  onChange,
}: {
  value: string;
  onChange: (value: string) => void;
}) {
  return (
    <label className="mt-2 flex shrink-0 items-center gap-2 rounded-full bg-zinc-950/70 px-3 py-1.5 text-[12px] text-zinc-500 ring-1 ring-inset ring-white/[0.06]">
      <Search size={12} className="shrink-0" />
      <input
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder="Chercher un rappel"
        spellCheck={false}
        className="min-w-0 flex-1 bg-transparent text-zinc-200 outline-none placeholder:text-zinc-500"
      />
      {value && (
        <button
          type="button"
          aria-label="Effacer la recherche"
          onClick={() => onChange("")}
          className="shrink-0 text-zinc-500 hover:text-zinc-200"
        >
          <X size={12} />
        </button>
      )}
    </label>
  );
}
