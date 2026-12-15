import {
  useEffect,
  useRef,
  type ComponentRef,
  type KeyboardEvent,
} from "react";
import { ChevronDown, ChevronUp, X } from "lucide-react";
import { FIND_MAX, isFindChord } from "@/lib/macChromeView";

/**
 * The Chrome view's find box (Cmd+F): Enter goes to the next match,
 * Shift+Enter to the previous one, Escape closes it. Chrome's own find bar
 * is not in the page's image, so the page itself is searched.
 */
export function MacChromeFind({
  focusKey,
  onFind,
  onClose,
}: {
  /** Bumped by each Cmd+F: the field takes the focus, its text selected. */
  focusKey: number;
  onFind: (text: string, backwards: boolean) => void;
  onClose: () => void;
}) {
  const fieldRef = useRef<ComponentRef<"input">>(null);
  useEffect(() => {
    fieldRef.current?.focus({ preventScroll: true });
    fieldRef.current?.select();
  }, [focusKey]);
  const find = (backwards: boolean) =>
    onFind(fieldRef.current?.value ?? "", backwards);

  function onKeyDown(e: KeyboardEvent) {
    e.stopPropagation();
    if (isFindChord(e)) {
      e.preventDefault();
      fieldRef.current?.select();
    } else if (e.key === "Enter" && !e.nativeEvent.isComposing) {
      e.preventDefault();
      find(e.shiftKey);
    } else if (e.key === "Escape") {
      e.preventDefault();
      onClose();
    }
  }

  const button =
    "flex size-6 items-center justify-center rounded text-zinc-400 hover:bg-zinc-800 hover:text-zinc-200";
  return (
    <div className="absolute right-2 top-2 z-10 flex items-center gap-1 rounded-md border border-zinc-800 bg-zinc-900 p-1 shadow-lg">
      <input
        ref={fieldRef}
        aria-label="Rechercher dans la page"
        placeholder="Rechercher dans la page"
        maxLength={FIND_MAX}
        spellCheck={false}
        onKeyDown={onKeyDown}
        className="w-48 bg-transparent px-1.5 text-xs text-zinc-200 outline-none placeholder:text-zinc-600"
      />
      <button
        type="button"
        aria-label="Résultat précédent"
        onClick={() => find(true)}
        className={button}
      >
        <ChevronUp size={14} />
      </button>
      <button
        type="button"
        aria-label="Résultat suivant"
        onClick={() => find(false)}
        className={button}
      >
        <ChevronDown size={14} />
      </button>
      <button
        type="button"
        aria-label="Fermer la recherche"
        onClick={onClose}
        className={button}
      >
        <X size={14} />
      </button>
    </div>
  );
}
