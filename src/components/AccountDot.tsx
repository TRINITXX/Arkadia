import antigravityLogo from "@/components/antigravity-logo.svg";
import qwenLogo from "@/components/qwen-logo.svg";
import {
  ANTIGRAVITY_COLOR,
  ANTIGRAVITY_LABEL,
  LOCAL_COLOR,
} from "@/lib/pseudoAccounts";

/**
 * Account mark: the first letter of the account's name in a square of its
 * colour — unlike the round agent badges, so the two never read alike.
 * Antigravity and the local Qwen account use their official logos instead.
 */
export function AccountDot({
  color,
  label,
  size = 13,
  title,
}: {
  color: string;
  label: string;
  size?: number;
  title?: string;
}) {
  const logo =
    label === ANTIGRAVITY_LABEL && color === ANTIGRAVITY_COLOR
      ? antigravityLogo
      : color === LOCAL_COLOR
        ? qwenLogo
        : null;
  if (logo) {
    const px = size + 2;
    return (
      <img
        src={logo}
        alt={title ?? label}
        title={title}
        width={px}
        height={px}
        draggable={false}
        className="inline-block shrink-0 select-none object-contain"
        style={{ width: px, height: px }}
      />
    );
  }
  const letter = (Array.from(label.trim())[0] ?? "?").toUpperCase();
  return (
    <span
      title={title}
      aria-label={title ?? label}
      className="inline-flex shrink-0 items-center justify-center rounded-[3px] font-semibold leading-none text-zinc-950"
      style={{
        width: size,
        height: size,
        fontSize: Math.round(size * 0.7),
        backgroundColor: color,
      }}
    >
      {letter}
    </span>
  );
}
