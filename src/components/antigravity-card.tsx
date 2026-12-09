import { AccountDot } from "./AccountDot";
import type { AntigravityAccount } from "@/lib/accounts";
import { ANTIGRAVITY_INK } from "@/lib/pseudoAccounts";

/**
 * Antigravity in the « Comptes » menu, below the local model card.
 * Clicking selects Antigravity as the account for new chat tabs.
 */
export function AntigravityCard({
  antigravity,
  current,
  onSelect,
}: {
  antigravity: AntigravityAccount;
  /** New tabs open on it: framed in its colour. */
  current: boolean;
  onSelect: () => void;
}) {
  return (
    <div
      role="button"
      tabIndex={0}
      onClick={onSelect}
      onKeyDown={(e) => {
        if (e.key === "Enter" || e.key === " ") onSelect();
      }}
      title={`Google Antigravity via le protocole officiel ACP (compte Google du PC)${
        current ? "\n\nLes nouveaux onglets s'ouvrent sur ce compte" : ""
      }`}
      style={current ? { borderColor: antigravity.color } : undefined}
      className={`cursor-pointer rounded border px-2 py-1.5 text-xs ${
        current
          ? "bg-zinc-900 text-zinc-100"
          : "border-zinc-800/70 text-zinc-400 hover:bg-zinc-900/60 hover:text-zinc-200"
      }`}
    >
      <div className="flex items-center gap-1.5">
        <AccountDot color={antigravity.color} label={antigravity.label} />
        <span className="min-w-0 flex-1 truncate">{antigravity.label}</span>
        <span
          className="shrink-0 rounded-[3px] px-1.5 text-[9.5px] font-bold leading-[14px]"
          style={{ backgroundColor: antigravity.color, color: ANTIGRAVITY_INK }}
        >
          ACP
        </span>
      </div>
      <div className="mt-1 grid grid-cols-[52px_minmax(0,1fr)] items-center gap-1.5 text-[10.5px]">
        <span className="truncate text-zinc-500">Moteur</span>
        <span className="truncate text-zinc-300">
          agy acp · Gemini 4 &amp; Claude
        </span>
      </div>
    </div>
  );
}
