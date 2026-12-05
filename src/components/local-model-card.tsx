import { AccountDot } from "./AccountDot";
import type { LocalAccount } from "@/lib/accounts";
import {
  localModelRuns,
  localModelStateLabel,
  localModelTooltip,
  useLocalModel,
  useLocalModelStop,
} from "@/lib/localModel";
import { LOCAL_INK, LOCAL_MODEL } from "@/lib/pseudoAccounts";

/**
 * The local model in the « Comptes » menu, under the API credits (the user's
 * pick C « citron étiquette » of 05/12/2026): free, the model, its state.
 * A click makes it the account new tabs open on, as an account's card;
 * « Arrêter » stops the server while it runs (the next message starts it).
 */
export function LocalModelCard({
  local,
  current,
  onSelect,
}: {
  local: LocalAccount;
  /** New tabs open on it: framed in its colour. */
  current: boolean;
  onSelect: () => void;
}) {
  const model = useLocalModel();
  const { stop, stopping, failed } = useLocalModelStop();
  const error = !!failed || model?.state === "error";
  return (
    <div
      role="button"
      tabIndex={0}
      onClick={onSelect}
      onKeyDown={(e) => {
        if (e.key === "Enter" || e.key === " ") onSelect();
      }}
      title={`${localModelTooltip(local.label, model)}${
        current ? "\n\nLes nouveaux onglets s'ouvrent sur ce compte" : ""
      }`}
      style={current ? { borderColor: local.color } : undefined}
      className={`cursor-pointer rounded border px-2 py-1.5 text-xs ${
        current
          ? "bg-zinc-900 text-zinc-100"
          : "border-zinc-800/70 text-zinc-400 hover:bg-zinc-900/60 hover:text-zinc-200"
      }`}
    >
      <div className="flex items-center gap-1.5">
        <AccountDot color={local.color} label={local.label} />
        <span className="min-w-0 flex-1 truncate">{local.label}</span>
        <span
          className="shrink-0 rounded-[3px] px-1.5 text-[9.5px] font-bold leading-[14px]"
          style={{ backgroundColor: local.color, color: LOCAL_INK }}
        >
          gratuit
        </span>
      </div>
      <div className="mt-1 grid grid-cols-[52px_minmax(0,1fr)] items-center gap-1.5 text-[10.5px]">
        <span className="truncate text-zinc-500">Modèle</span>
        <span className="truncate text-zinc-300">
          {LOCAL_MODEL.fullName} · sur ce PC
        </span>
      </div>
      <div className="mt-1 flex items-center gap-1.5 text-[10.5px]">
        <span className="w-[52px] shrink-0 truncate text-zinc-500">État</span>
        <span
          className={`min-w-0 flex-1 truncate ${error ? "text-red-400" : "text-zinc-300"}`}
        >
          {failed ?? localModelStateLabel(model)}
        </span>
        {localModelRuns(model) && (
          <button
            type="button"
            disabled={stopping}
            title="Arrêter le modèle local : le prochain message le relance"
            // Its own click: never the card's choice of account.
            onClick={(e) => {
              e.stopPropagation();
              stop();
            }}
            onKeyDown={(e) => e.stopPropagation()}
            className="shrink-0 rounded border border-zinc-700 px-1.5 leading-[16px] text-zinc-200 hover:bg-zinc-800 disabled:opacity-50"
          >
            {stopping ? "Arrêt…" : "Arrêter"}
          </button>
        )}
      </div>
    </div>
  );
}
