# Relecture : Chrome de Claude sur le Mac

Annexe de `REVIEW.md` (à lire avec lui), pour un diff qui touche : `src-tauri/src/mac_chrome/` (sauf `opencli.rs` : `volet-chrome-opencli.md`), `chrome_pairing.rs`, `chrome_mirror.rs` · `reserve`, `unreserve`, `RESERVED` de `chrome_view.rs` · `src/components/mac-chrome-*.tsx` · `src/lib/macChromeView.ts`, `useMacChromeView.ts`. Fenêtres Chrome de pc1 : `volet-chrome.md`. Portage : `docs/portage-mac.md`.

## Ce qu'est un bug ici

### Onglet « Chrome » sur macOS (`mac_chrome/`, `mac-chrome-view.tsx`, `useMacChromeView.ts`, lot 9 de `docs/portage-mac.md`)

- **Aucune fenêtre de `chrome_view`** sur le Mac. Un onglet marqué d'un navigateur du Mac (`macDevice`) montre le Chrome de Claude en direct par les commandes `mac_chrome_view_*` (fenêtre `main` seule), sans jamais le mettre devant sauf « Voir la vraie fenêtre ». Sur Windows, un tel onglet ne fait que le dire.
- **`chrome_view_prepare`** démarre en arrière-plan le profil du compte, ou crée le profil absent (jamais si un profil n'a pu être lu), et répond « mac » avec son navigateur (`mac_chrome/session.rs`).
- **Appariement avant la réponse** : `prepare` apparie le compte à ce navigateur (`chrome_pairing::pair_own_account`), seulement quand l'identifiant du navigateur du profil est connu : profil sans identifiant (extension pas connectée), rien n'est écrit et la requête suivante apparie. Bug = un appariement écrit sans identifiant.
- **Session de pc1** : Bug = qu'elle prenne le Chrome du Mac, sauf une session encore engagée dessus (`runs_pc1_window`).
- **Cmd+F dans la vue** : il ouvre sa recherche (`window.find` dans la page, entrée `find`), jamais celle du chat. Les écouteurs Ctrl/Cmd+F du chat ignorent ce qui vient de `[data-mac-chrome-view]`, posé seulement dans l'appli unifiée (`canFind`, le shell du client léger ne connaît pas `find`).
- **Client léger** : les composants sont partagés avec sa page (`src/client/client-artifact-panel.tsx`) : un changement doit garder les deux.

### Appariement d'un compte (`chrome_pairing.rs`, lot 9)

- **Règle** : une session de pc1 prend toujours le Chrome de pc1, une session du Mac celui du Mac (sauf une session de pc1 engagée sur le Mac, `runs_pc1_window`). Sur pc1, navigateur de pc1 du compte inconnu : rien n'est écrit, la passe suivante l'apparie dès qu'il est connu.
- **Le Mac apparie ses comptes lui-même** (`pair_own_accounts` au démarrage, `pair_own_account` dans `session::prepare`), sous le verrou de Claude Code, jamais dans le Lab. pc1 n'envoie plus d'appariement par le lien, ne demande plus de profil au Mac et ne garde plus de registre de ses navigateurs.
- **Bug** = un appariement sans le verrou, un retrait de `pairedDeviceId` sur pc1, ou un test qui écrit dans un vrai `.claude.json`.

### Chrome de Claude du Mac bloqué en plein redémarrage (`mac_chrome/stuck.rs`)

- **Le cas** : après une mise à jour de fond, Chrome a commencé un redémarrage sans le finir ; il accusait réception de chaque profil relayé sans en charger aucun, sans erreur nulle part.
- **Déclaration du blocage** : liée au pid du Chrome en marche, quand un profil relayé (absent d'après `lsof`) n'est pas ouvert en 6 s. Bug = le déclarer sur le seul drapeau `restart.last_session_on_shutdown` de `Local State` : un indice journalisé, un Chrome tué en plein arrêt le laisse au suivant, sain.
- **Profil que Chrome tient déjà** : jamais refusé.
- **Redémarrage** : aussitôt si aucune session du Mac ne s'en sert, sinon la vue du panneau le dit (`stuck::BLOCKED`, le navigateur du compte est quand même nommé pour que l'onglet l'affiche) et il redémarre dès que c'est libre.
- **« S'en sert »** : une vue du panneau qui montre une page (`view::running_views`), ou une demande servie depuis moins de 5 min (`note_use` : appel Claude in Chrome d'un volet, commande OpenCLI), celles des sessions qui attendent ce Chrome bloqué exceptées.
- **Bug** = arrêter un processus dont la ligne de commande n'est pas le binaire de Chrome avec exactement ce `--user-data-dir` (le Chrome d'Alexis n'en a pas), redémarrer depuis le Lab ou une compilation de debug, ou plus d'un redémarrage en 10 min.
- **`opencli-ready.sh`** (branche Darwin) : mêmes contrôles, et lance Chrome par `open`.

### Fenêtre filmée pour le Mac (`reserve`, `unreserve`, `RESERVED` de `chrome_view.rs`, lot 10 de `docs/portage-mac.md`)

- **Réserve** : une seule fenêtre de volet réservée à la fois, sans propriétaire, toujours devant, posée par `chrome_mirror`.
- **Bug** = un chemin qui la range, la gare, la remet en place (`arrange`, `launch`, `on_moved`), lui reprend le premier plan (crochet, `hand_back`) ou la donne à `user_caused` ; une réserve qui survit à la fermeture de sa fenêtre ; le crochet qui lit autre chose que l'atomique pour la reconnaître.
