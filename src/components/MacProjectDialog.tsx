import { useEffect, useRef, useState } from "react";
import { useOverlay } from "@/lib/overlays";
import { macFolderFor } from "@/lib/macProject";

interface MacProjectDialogProps {
  open: boolean;
  /** The project's pc1 path: the Mac folder is guessed from it. */
  projectPath: string;
  initialOnMac: boolean;
  /** Empty = the guess. */
  initialFolder: string;
  onCancel: () => void;
  /** `folder` is what the user typed or kept, never empty. */
  onSubmit: (onMac: boolean, folder: string) => void;
}

export function MacProjectDialog({
  open,
  projectPath,
  initialOnMac,
  initialFolder,
  onCancel,
  onSubmit,
}: MacProjectDialogProps) {
  // The artifact page steps aside while this layer is open.
  useOverlay(open);
  const [onMac, setOnMac] = useState(initialOnMac);
  const [folder, setFolder] = useState("");
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!open) return;
    setOnMac(initialOnMac);
    setFolder(initialFolder || macFolderFor(projectPath));
  }, [open, initialOnMac, initialFolder, projectPath]);

  if (!open) return null;

  const canSubmit = !onMac || folder.trim() !== "";
  const submit = () => {
    if (canSubmit) onSubmit(onMac, folder.trim() || macFolderFor(projectPath));
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-sm"
      onClick={onCancel}
    >
      <div
        className="chrome-surface w-[420px] rounded-lg border border-zinc-800 bg-zinc-950 p-5 shadow-xl"
        onClick={(e) => e.stopPropagation()}
      >
        <h2 className="mb-3 text-base font-semibold tracking-tight">
          Sur le Mac
        </h2>
        <label className="mb-3 flex cursor-pointer items-center gap-2 text-sm text-zinc-200">
          <input
            type="checkbox"
            checked={onMac}
            onChange={(e) => {
              setOnMac(e.target.checked);
              if (e.target.checked)
                setTimeout(() => inputRef.current?.focus(), 0);
            }}
          />
          Ouvrir les nouveaux terminaux de ce projet sur le Mac
        </label>
        <label className="mb-1 block text-xs text-zinc-500">
          Dossier sur le Mac
        </label>
        <input
          ref={inputRef}
          value={folder}
          disabled={!onMac}
          onChange={(e) => setFolder(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") submit();
            if (e.key === "Escape") onCancel();
          }}
          spellCheck={false}
          className="mb-4 w-full rounded border border-zinc-800 bg-zinc-900 px-2 py-1.5 font-mono text-sm outline-none focus:border-zinc-600 disabled:opacity-40"
        />
        <div className="flex justify-end gap-2">
          <button
            onClick={onCancel}
            className="rounded border border-zinc-800 px-3 py-1.5 text-sm text-zinc-300 hover:bg-zinc-900"
          >
            Cancel
          </button>
          <button
            onClick={submit}
            disabled={!canSubmit}
            className="rounded bg-zinc-100 px-3 py-1.5 text-sm font-medium text-zinc-950 disabled:opacity-40"
          >
            OK
          </button>
        </div>
      </div>
    </div>
  );
}
