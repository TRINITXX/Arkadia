import { useState } from "react";
import { Globe } from "lucide-react";

/**
 * A Chrome tab's icon: its site's when it is a web address and loads, else
 * a globe.
 */
export function ClientMacChromeTabIcon({ src }: { src: string | null }) {
  const [failed, setFailed] = useState<string | null>(null);
  if (!src || failed === src)
    return <Globe size={14} className="shrink-0 text-zinc-400" />;
  return (
    <img
      src={src}
      alt=""
      draggable={false}
      onError={() => setFailed(src)}
      className="size-3.5 shrink-0 rounded-sm"
    />
  );
}
