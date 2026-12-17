# Arkadia

Appli Tauri 2 (Rust + React) d'Alexis, la même sur pc1 (Windows) et sur le Mac. Un lien pair les relie : chaque machine montre aussi les onglets de l'autre. Relecture : `REVIEW.md`. Portage Mac : `docs/portage-mac.md`.

## pc1 et le Mac à égalité (Alexis, 17/12/2026)

Alexis ajoute presque tout depuis pc1 : chaque ajout doit marcher aussi sur le Mac, sans qu'il le redemande.

- Une fonction ajoutée ou changée marche, dans le même lot, sur pc1, sur le Mac, et sur les onglets de l'autre machine vus depuis chacune.
- Code réservé à Windows : son pendant macOS dans le même changement, ou la raison écrite dans `docs/mac-parity.json`. Le test `src/lib/macParity.test.ts` le vérifie. Rafraîchir après coup : `UPDATE_MAC_PARITY=1 npx vitest run src/lib/macParity.test.ts`.
- Ce qu'un onglet montre (badge, anneau, marque, compte) passe à l'autre machine par l'instantané (`src/lib/remoteSnapshot.ts`). Un état tiré des seuls onglets locaux (`tabs`) manque sur l'autre machine.
- Une action sur un onglet de l'autre machine passe par le lien pair (`paneInvoke`, `src/lib/paneTransport.ts`), jamais par un `invoke` direct.
- Un réglage de goût va dans `SHARED_SETTINGS` (`src/lib/sharedSettings.ts`), avec son validateur (`validateSharedSetting`, `src/store.ts`) et une ligne `{ value, set }` dans `useSharedSettings` d'`App.tsx` : le reste (date, instantané, réception) est commun. Les boutons de la barre et du prompt et le délai de veille des chats en font partie.
- Projets et espaces : une liste commune, chaque machine avec ses dossiers (`src/lib/sharedProjects.ts`). Un champ ajouté à `Project` ou `Workspace` est soit commun (`projectKey` ou `workspaceKey`, le paquet, la fusion), soit propre à la machine. Une suppression passe par `remove` de `useSharedProjects`, sinon l'autre machine rend le projet.
- Crochet ajouté au `settings.json` de Claude sur pc1 : le poser aussi sur le Mac (ce fichier ne se synchronise pas), avec l'accord d'Alexis.
- Voulus pc1 seul : hellos de quota, rotation automatique des comptes, serveur du téléphone, « Chrome de pc1 » filmé pour le Mac.
- Vérifier sur le Mac : `scripts/mac-check.sh` (`check`, `test`, `build`, `run`, `eval`, `shot` ; mode d'emploi en tête du script).

## Compiler

`Rebuild Arkadia.bat` (Bureau) compile pc1 puis lance la compilation du Mac. Alexis clique « Mettre à jour » dans chaque Arkadia. Ne jamais fermer ni redémarrer Arkadia soi-même.
