import { SessionMarked } from "@/components/sessions/session-marked";
import type { SessionPassage } from "@/lib/sessionsIndex";

/**
 * A found message as the chat draws it: the user's in a bubble on the right,
 * Claude's after an orange ✳. Cut to two lines.
 */
export function SessionPassageView({
  passage,
  terms,
}: {
  passage: Pick<SessionPassage, "role" | "text">;
  terms: string[];
}) {
  return passage.role === "user" ? (
    <span className="bub user">
      <span className="tx">
        <SessionMarked text={passage.text} terms={terms} />
      </span>
    </span>
  ) : (
    <span className="bub claude">
      <span className="star">✳</span>
      <span className="tx">
        <SessionMarked text={passage.text} terms={terms} />
      </span>
    </span>
  );
}
