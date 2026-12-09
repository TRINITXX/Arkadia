import antigravityLogo from "@/components/antigravity-logo.svg";

/**
 * A chat on Google Antigravity has no Claude subscription quotas: this
 * badge with the official Antigravity logo replaces the 5-hour and weekly
 * rings in the status bar.
 */
export function ChatAntigravityBadge() {
  return (
    <span
      className="chat-antigravity-badge"
      title="Ce chat tourne via le serveur officiel Antigravity ACP (agy)"
    >
      <img
        src={antigravityLogo}
        alt=""
        width={13}
        height={13}
        draggable={false}
      />
      <span>Antigravity</span>
    </span>
  );
}
