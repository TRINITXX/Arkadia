import qwenLogo from "@/components/qwen-logo.svg";
import { LOCAL_MODEL } from "@/lib/pseudoAccounts";

/**
 * A chat on the local model has no subscription quotas: this badge with the
 * Qwen logo takes the place of its 5-hour and weekly rings.
 */
export function ChatLocalBadge() {
  return (
    <span
      className="chat-local-badge"
      title={`Ce chat tourne sur ${LOCAL_MODEL.fullName}, sur ce PC, sans quota`}
    >
      <img src={qwenLogo} alt="" width={13} height={13} draggable={false} />
      <span>{LOCAL_MODEL.name}</span>
    </span>
  );
}
