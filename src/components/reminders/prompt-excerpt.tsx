import { useLayoutEffect, useRef, useState } from "react";
import { KIT } from "@/components/reminders/reminder-kit";

/**
 * The start of a prompt, three lines of it: the rest on hover (the tooltip)
 * or by « Voir tout ».
 */
export function PromptExcerpt({ prompt }: { prompt: string }) {
  const [expanded, setExpanded] = useState(false);
  const [clipped, setClipped] = useState(false);
  const textRef = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    const el = textRef.current;
    if (el && !expanded) setClipped(el.scrollHeight > el.clientHeight + 1);
  }, [prompt, expanded]);

  return (
    <div className={KIT.excerpt}>
      <div
        ref={textRef}
        title={expanded ? undefined : prompt}
        className={
          expanded
            ? "max-h-64 overflow-y-auto whitespace-pre-wrap break-words"
            : "line-clamp-3 break-words"
        }
      >
        {prompt}
      </div>
      {(clipped || expanded) && (
        <button
          type="button"
          onClick={() => setExpanded((v) => !v)}
          className="mt-1 text-[11px] text-zinc-500 hover:text-zinc-200"
        >
          {expanded ? "Réduire" : "Voir tout"}
        </button>
      )}
    </div>
  );
}
