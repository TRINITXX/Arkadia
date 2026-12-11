/**
 * The « Cartes » look of the « Rappels » menu: one rounded card per project,
 * pill buttons, rows that unfold. Class strings only, shared by its parts.
 */
export const KIT = {
  /** « Lancer », « Ouvrir »: the row's main button. */
  launch:
    "shrink-0 rounded-full bg-white/[0.08] px-3 py-1 text-[12px] font-medium text-zinc-100 ring-1 ring-inset ring-white/10 hover:bg-white/[0.14] disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:bg-white/[0.08]",
  /** « Demain ». */
  later:
    "shrink-0 rounded-full px-2 py-1 text-[12px] text-zinc-400 hover:bg-white/[0.06] hover:text-zinc-100 disabled:cursor-not-allowed disabled:opacity-40",
  chip: "rounded-full px-2.5 py-0.5 text-[11px] text-zinc-300 ring-1 ring-inset ring-white/10 hover:bg-white/[0.06] disabled:cursor-not-allowed disabled:opacity-40",
  chipOn:
    "rounded-full bg-amber-400/15 px-2.5 py-0.5 text-[11px] text-amber-200 ring-1 ring-inset ring-amber-400/40",
  excerpt:
    "rounded-lg bg-zinc-900 px-2.5 py-2 text-[12px] leading-[1.45] text-zinc-400 ring-1 ring-inset ring-white/[0.06]",
  wrap: "mx-1 rounded-lg",
  wrapOpen: "mx-1 rounded-lg bg-white/[0.04]",
  fold: "pb-2.5 pl-[29px] pr-2",
};

export const TITLE = "truncate text-[13px] text-zinc-100";
/** « Supprimer », « Arrêter »: the quiet button at the end of a row. */
export const QUIET =
  "rounded-full px-1 text-[11px] text-zinc-500 hover:text-zinc-200 disabled:cursor-not-allowed disabled:opacity-40";
export const META = "shrink-0 text-[11px] text-zinc-500";
/** The buttons of an unfolded row. */
export const ACTIONS = "mt-2 flex flex-wrap items-center gap-1.5";
