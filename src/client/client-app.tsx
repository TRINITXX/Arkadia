import { ClientDesktop } from "@/client/client-desktop";
import { useClientView, type ClientLink } from "@/client/clientLink";

function Notice({ children }: { children: string }) {
  return (
    <p className="mt-[45vh] text-center text-sm text-zinc-500">{children}</p>
  );
}

/**
 * The client page: pc1's desktop layout once its first snapshot is here,
 * the state of the connection until then (and « Ouvert ailleurs » at any time).
 */
export function ClientApp({ link }: { link: ClientLink }) {
  const { status, snapshot } = useClientView(link);

  if (status === "replaced")
    return (
      <Notice>
        Ouvert ailleurs. Cliquez ici pour reprendre Arkadia dans cette fenêtre.
      </Notice>
    );

  if (!snapshot)
    return (
      <Notice>
        {status === "open"
          ? "En attente de l’état d’Arkadia…"
          : status === "lost"
            ? "Connexion à Arkadia perdue, reprise…"
            : "Pas connecté à Arkadia."}
      </Notice>
    );

  return <ClientDesktop link={link} status={status} snapshot={snapshot} />;
}
