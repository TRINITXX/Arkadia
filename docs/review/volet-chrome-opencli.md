# Relecture : onglet « X / Reddit » (OpenCLI)

Annexe de `REVIEW.md` (à lire avec lui), pour un diff qui touche : `OpenCli` de `src-tauri/src/chrome_view.rs`, `src-tauri/src/mac_chrome/opencli.rs` · `src/lib/useOpenCliPanel.ts` · le hook `~/.claude/hooks/opencli-panel.mjs`, `opencli-ready.sh`. Règles de fenêtre communes : `volet-chrome.md` ; Chrome du Mac : `volet-chrome-mac.md`.

## Ce qu'est un bug ici

### Sur pc1 (`OpenCli` de `chrome_view.rs`, onglet `kind: "opencli"`)

- **Fenêtres d'OpenCLI** : l'extension ouvre et réutilise ses propres fenêtres (une par rôle : commandes de site, `opencli browser`) dans son profil à lui (celui où elle est installée, `opencli_profile_dir`). Arkadia les adopte, jamais une fenêtre qu'il lance.
- **Une fenêtre pour toutes les sessions** : elle s'affiche dans l'onglet de la dernière session qui a lancé une commande opencli (`claim`). Tout autre onglet « X / Reddit » dit « Fenêtre utilisée par une autre session » ; une session hors d'Arkadia la laisse garée.
- **Fermer une fenêtre d'OpenCLI** (fin de session, sortie d'Arkadia, Lab compris) : Bug = la fermer : elle se gare, OpenCLI la réutilise et en rouvrirait une sur le bureau.
- **Fenêtre du profil prise pour OpenCLI** : seulement si elle naît pendant une commande, ou si une commande la fait quitter sa page d'attente (about:blank, « OpenCLI Browser ») (`sighting`). La page du Web Store qu'Alexis a laissée ouverte reste à lui. Limite acceptée : une fenêtre qu'il ouvre dans ce profil dans la minute qui suit une commande est prise.
- **Pendant un lancement** (de cette Arkadia ou de l'autre, fenêtre rattrapée en retard comprise) : rien n'est pris (`other_launching`, `other_late`, `late_pending`), et la minute de guet s'allonge d'autant.
- **Fenêtre marquée par une autre Arkadia vivante** : jamais prise. La prise se décide sous un verrou nommé commun au quotidien et au Lab (`adopt_opencli`), sinon l'une poserait la fenêtre et l'autre la garerait sans fin.
- **`Local State` illisible au démarrage** : une fenêtre qui peut être d'OpenCLI reste telle quelle, ni gardée ni fermée (`split_opencli`).
- **Onglet devant** : une fois, quand OpenCLI mène une de ses fenêtres à une page (`opencli-ready`), pas sur une commande qui n'en ouvre aucune.
- **Demande du hook** : il ne demande qu'à une Arkadia qui écrit le marqueur `opencli` de sa boîte : un quotidien plus ancien prendrait la demande pour celle de Claude in Chrome.
- **Règles du volet Chrome** : mêmes règles de premier plan, de garage et de retour. L'ancre du profil le garde démarré (`prestart`, `keep_left_behind`), et son zoom de 50 % se pose au démarrage à froid.

### Sur le Mac (`mac_chrome/opencli.rs`)

- **Aucune fenêtre de `chrome_view`** : OpenCLI a son profil `OpenCLI` (« X / Reddit ») dans le Chrome de Claude du Mac (port 9333, démarré sans fenêtre par `mac_chrome::opencli::prepare` quand son extension ne tourne pas).
- **Onglet du propriétaire** : il filme la fenêtre qu'OpenCLI a menée à une page en dernier (`opencli::follow`, `mac_chrome_view_open_opencli`), sans jamais la fermer ni la mettre devant sauf « Voir la vraie fenêtre ».
- **Profil d'OpenCLI** : Bug = le nommer `Profile <n>` (pris pour celui d'un compte) ou le ranger dans le Chrome d'Alexis (Chrome 136 et suivants refusent le débogage à distance sur le dossier par défaut).
