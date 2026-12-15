import { useState } from "react";
import {
  AppWindow,
  ArrowLeft,
  ArrowRight,
  Globe,
  Lock,
  RotateCw,
} from "lucide-react";
import {
  addressText,
  isCompositionKey,
  isSecureUrl,
} from "@/client/macChromeView";

const barButton =
  "flex size-7 shrink-0 items-center justify-center rounded-full text-zinc-300 hover:bg-zinc-700 hover:text-zinc-50 disabled:pointer-events-none disabled:text-zinc-600";

/**
 * The toolbar of the Mac's Chrome, as Chrome's: Back, Forward, Reload, the
 * address of the tab shown (a click edits it: Enter opens it, Escape gives
 * the address back) and « Voir la vraie fenêtre ».
 */
export function ClientMacChromeBar({
  url,
  disabled,
  onHistory,
  onNavigate,
  onShowWindow,
}: {
  /** The shown tab's address. */
  url: string;
  disabled: boolean;
  onHistory: (action: "back" | "forward" | "reload") => void;
  onNavigate: (text: string) => void;
  onShowWindow: () => void;
}) {
  // The text being typed; null while the address is only shown.
  const [draft, setDraft] = useState<string | null>(null);
  const SchemeIcon = isSecureUrl(url) ? Lock : Globe;

  return (
    <div className="flex h-10 shrink-0 items-center gap-1 bg-zinc-800 px-2">
      <button
        type="button"
        onClick={() => onHistory("back")}
        disabled={disabled}
        className={barButton}
        title="Précédent"
        aria-label="Page précédente"
      >
        <ArrowLeft size={16} />
      </button>
      <button
        type="button"
        onClick={() => onHistory("forward")}
        disabled={disabled}
        className={barButton}
        title="Suivant"
        aria-label="Page suivante"
      >
        <ArrowRight size={16} />
      </button>
      <button
        type="button"
        onClick={() => onHistory("reload")}
        disabled={disabled}
        className={barButton}
        title="Recharger"
        aria-label="Recharger la page"
      >
        <RotateCw size={15} />
      </button>
      <label className="flex h-7 min-w-0 flex-1 items-center gap-1.5 rounded-full bg-zinc-900 px-2.5 text-xs text-zinc-200 focus-within:ring-1 focus-within:ring-zinc-500">
        <SchemeIcon size={12} className="shrink-0 text-zinc-400" />
        <input
          type="text"
          value={draft ?? addressText(url)}
          disabled={disabled}
          spellCheck={false}
          autoCapitalize="off"
          autoCorrect="off"
          aria-label="Adresse"
          onFocus={(e) => {
            const field = e.currentTarget;
            setDraft(url);
            // Selected once the full address is in the field.
            setTimeout(() => field.select(), 0);
          }}
          onChange={(e) => setDraft(e.target.value)}
          onBlur={() => setDraft(null)}
          onKeyDown={(e) => {
            // The Enter that settles an IME composition is not « go ».
            if (
              isCompositionKey({
                isComposing: e.nativeEvent.isComposing,
                keyCode: e.keyCode,
              })
            )
              return;
            if (e.key === "Enter" && draft !== null) {
              onNavigate(draft);
              e.currentTarget.blur();
            } else if (e.key === "Escape") {
              e.currentTarget.blur();
            }
          }}
          className="min-w-0 flex-1 truncate bg-transparent outline-none"
        />
      </label>
      <button
        type="button"
        onClick={onShowWindow}
        disabled={disabled}
        className="flex h-7 shrink-0 items-center gap-1.5 rounded-md border border-zinc-700 px-2 text-xs text-zinc-200 hover:bg-zinc-700 disabled:pointer-events-none disabled:text-zinc-600"
        title="Mettre la fenêtre du Chrome de Claude devant, sur le Mac"
      >
        <AppWindow size={13} className="shrink-0" />
        Voir la vraie fenêtre
      </button>
    </div>
  );
}
