import { LOCAL_MODEL } from "@/lib/pseudoAccounts";

/**
 * A chat on the local model has no subscription quotas: this two-part tag
 * takes the place of its 5-hour and weekly rings, as the credits' pill does
 * (the user's pick C « citron étiquette » of 05/12/2026).
 */
export function ChatLocalBadge() {
  return (
    <span
      className="chat-local-badge"
      title={`Ce chat tourne sur ${LOCAL_MODEL.fullName}, sur ce PC, sans quota`}
    >
      <i className="tag">LOCAL</i>
      <span>{LOCAL_MODEL.name}</span>
    </span>
  );
}
