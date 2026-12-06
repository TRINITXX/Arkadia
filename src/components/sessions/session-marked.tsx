import { segmentByTerms } from "@/lib/searchTerms";

/** A text with the searched words in `<mark>`. */
export function SessionMarked({
  text,
  terms,
}: {
  text: string;
  terms: string[];
}) {
  return (
    <>
      {segmentByTerms(text, terms).map((s, i) =>
        s.term ? <mark key={i}>{s.text}</mark> : <span key={i}>{s.text}</span>,
      )}
    </>
  );
}
