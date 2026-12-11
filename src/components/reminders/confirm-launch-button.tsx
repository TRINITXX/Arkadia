import { confirmLabel } from "@/lib/reminderMenu";
import { useConfirmClick } from "@/lib/useConfirmClick";

/**
 * « Tout lancer » and « Lancer les N »: a first click turns the label into
 * « Confirmer : N rappels » for a few seconds, a second one launches.
 */
export function ConfirmLaunchButton({
  label,
  count,
  disabled,
  title,
  className,
  armedClassName,
  onConfirm,
}: {
  /** What it says until the first click. */
  label: string;
  count: number;
  disabled: boolean;
  title: string;
  className: string;
  armedClassName: string;
  onConfirm: () => void;
}) {
  const { armed, click } = useConfirmClick(onConfirm);
  return (
    <button
      type="button"
      disabled={disabled}
      onClick={click}
      title={title}
      className={`${className} ${armed ? armedClassName : ""} disabled:cursor-not-allowed disabled:opacity-40`}
    >
      {armed ? confirmLabel(count) : label}
    </button>
  );
}
