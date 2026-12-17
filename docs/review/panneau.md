# Relecture : panneau latéral (artefacts et onglet iPhone)

Annexe de `REVIEW.md` (à lire avec lui), pour un diff qui touche : `src-tauri/src/artifact_view.rs`, `artifact_inbox.rs`, `artifact_snip.rs`, `simulator.rs` · `src/components/ArtifactPanel.tsx` · `src/lib/artifactTabs.ts`, `useSimulatorPanel.ts`, `src/lib/chat/chatArtifactOpen.ts`. Volet Chrome : `volet-chrome.md` (pc1) et `volet-chrome-mac.md` (Mac) ; onglet « X / Reddit » : `volet-chrome-opencli.md`.

## Ce qu'est un bug ici

- **Panneau d'artefacts** : tout chemin qui retire un onglet (`closeTab`, `closeProjectTabs`, `onDeleteProject`, et tout futur) appelle `dropTab`, sinon ses fenêtres d'artefacts restent cachées et vivantes. Une commande qui attend le thread principal (placer, construire) revérifie l'état (`active`, `hidden`) avant d'afficher une fenêtre.
- **Artefact gardé chargé** : un onglet Arkadia garde au plus une page cachée (artefact « parqué »), libérée quand un autre artefact prend sa place ou quand l'onglet Arkadia se ferme (`dropTab`). Une mise à jour relayée par le hook `artifact-refresh` (`?arkadia=refresh`) recharge ce que l'onglet contient et ne rouvre jamais un artefact fermé (relecture du 21/10/2026).
- **Artefact publié par un chat** (`publishedArtifact`) : sa première publication s'ouvre dans le panneau de l'onglet, comme Claude Code le fait au terminal, jamais celle d'un sous-agent ni un événement rejoué (`isLiveEvent`). Une republication reste au hook `artifact-refresh` (02/11/2026).
- **Onglet « iPhone »** (simulateur du Mac, `useSimulatorPanel.ts`, `is_simulator_url`) : Bug = une iframe d'origine http (serve-sim, tout localhost) dans `main` : `invoke` y passe sous le label `main`, sandbox `allow-same-origin` compris (sonde `examples/frame_ipc_probe.rs`, `PROBE_FRAME_URL`, 15/12/2026). Modèle : fenêtre d'artefact native, refusée par `artifact_view::guard`.

## Décisions à ne pas signaler

- Fermer un artefact (son onglet, le X du panneau, « ouvrir dans le navigateur ») le garde chargé et caché, son de la page compris : choix d'Alexis du 21/10/2026, pour un retour instantané.
- Le panneau d'artefacts est une fenêtre séparée posée sur le panneau React, et non une vue enfant : voulu, voir « Fonctions `unstable` ».
- Le dernier onglet « iPhone » fermé éteint chaque simulateur que serve-sim liste allumé, tous à la fois (`simulator.rs`), même si un `tauri dev` le montre encore. serve-sim quitte quelques secondes après : une commande lancée entre-temps ne le relance pas, la suivante (20 s plus tard) oui. Choix d'Alexis du 15/12/2026.
- L'onglet « iPhone » a sa propre largeur par type d'appareil (iPhone, iPad, Duo), glissée et gardée à part de celle des autres onglets, jusqu'à 280 px même si la pastille du nom chevauche alors les boutons. Le mot « serve-sim » est caché par un style injecté (fenêtre de pc1, relais du Mac). Demande d'Alexis du 15/12/2026.
