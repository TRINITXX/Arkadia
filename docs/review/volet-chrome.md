# Relecture : volet Chrome de pc1

Annexe de `REVIEW.md` (à lire avec lui), pour un diff qui touche : `src-tauri/src/chrome_view.rs`, `chrome_profile.rs` · `src/components/ChromeProfileSettings.tsx` · `src/lib/chromePanes.ts`, `useChromePairing.ts` · `chat-server/chromePanel.ts`. Onglet « X / Reddit » : `volet-chrome-opencli.md`. Chrome du Mac (`mac_chrome/`, appariement, fenêtre filmée) : `volet-chrome-mac.md`.

## Ce qu'est un bug ici

### Volet Chrome (`chrome_view.rs`, onglet `kind: "chrome"`, hook `chrome-profile-open.ps1`, `askChromePanel` du serveur de chat)

- **Fenêtre réduite ou cachée** : Bug = réduire ou cacher une fenêtre de Chrome : il ne la dessine plus et les captures de Claude échouent. Hors du panneau, elle est garée hors de l'écran, sans propriétaire.
- **Propriétaire** : seule la fenêtre affichée appartient à `main`, et seulement si elle répond : un lien entre processus attache les files d'entrée, un Chrome figé figerait Arkadia.
- **Fil principal** : Bug = toucher une fenêtre de Chrome sur le fil principal. Modèle : commandes `async`, déplacements `SWP_ASYNCWINDOWPOS`, aucun message envoyé depuis le crochet.
- **Premier plan** : il ne passe à Chrome qu'un instant, et seulement quand une fenêtre d'Arkadia l'a déjà (`activate_briefly`) : jamais par-dessus une autre appli.
- **Premier plan pris sans clic** : une fenêtre du panneau qui le prend sans clic d'Alexis dedans (l'extension la met devant, Chrome met devant une fenêtre lancée) le rend aussitôt à la fenêtre d'avant : rien ne doit ramener Arkadia devant une autre appli.
- **Vie de la fenêtre** : elle appartient au volet, pas au panneau : fermer son onglet ou le panneau la gare, seule la disparition du volet de `tabs` la ferme. Une fenêtre se gare avant de se fermer. Les fenêtres garées vont en bas à droite, hors de tout écran.
- **Fermée par Chrome** (`chrome-closed`, Claude a fermé son dernier onglet) : son onglet quitte le panneau, qui se ferme s'il ne tenait rien d'autre. La fenêtre suivante du volet revient d'elle-même si celle-ci était encore au panneau. Voulu : pas de page « fenêtre fermée ».
- **Demande `chrome-inbox`** : elle n'est prise que par l'instance qui connaît le volet.
- **Largeur** : la fenêtre fait exactement la largeur du volet : plus large, le bout droit de la barre d'outils (menu, extensions) sortait du volet.
- **Boutons réduire/agrandir/fermer** : sous un cache d'Arkadia (petite fenêtre possédée par celle de Chrome, de la couleur lue dans son rendu), jamais sous une région de fenêtre : avec une région, Chrome peint ce coin en blanc, et il dessine ces boutons quels que soient les styles de la fenêtre.
- **Autre appli devant Arkadia** : la fenêtre du volet part hors de l'écran, et revient avec Arkadia : Chrome remonte sa fenêtre tout seul (focus de l'extension, bulle de téléchargement), et une fenêtre possédée remonte Arkadia avec elle, sans passer par le premier plan.
- **Départ d'Arkadia** : il se décide sur la fenêtre vraiment devant 250 ms plus tard, jamais sur l'événement seul : une fenêtre qui prend la main un instant cachait le volet.
- **Place d'une fenêtre neuve** : Chrome l'ouvre comme la fenêtre Chrome normale activée en dernier, tous profils confondus (`WindowSizer::GetLastActiveWindowState`), sinon comme la dernière fermée du profil, en en gardant 30 px sur un écran.
- **Avant chaque lancement** : une fenêtre garée du volet est activée un instant (`make_most_recent`), sinon la fenêtre perso d'Alexis, agrandie, sert de modèle et la neuve s'ouvre en plein écran.
- **Ancre d'un profil** (`spares`) : sans aucune fenêtre ouverte, un profil rouvre sa fenêtre comme Chrome l'a enregistrée, souvent agrandie. Chaque profil utilisé garde donc une fenêtre garée sur sa page vide, ouverte avant celle de la session et jamais prise par une session : le profil n'est jamais sans fenêtre, même quand Chrome ferme celle de Claude.
- **Fenêtre d'une session** : elle s'ouvre toujours en dernier : c'est la dernière utilisée du profil, là où l'extension met les onglets de Claude.
- **Fenêtre agrandie** : elle se rétrécit par Chrome lui-même (`SC_RESTORE`), jamais par `SetWindowPlacement` depuis Arkadia : Chrome garderait le profil « agrandi » en mémoire.
- **Voile transparent** posé à la création : il arrive trop tard pour ce premier affichage (Chrome crée et montre la fenêtre d'un seul tenant), il n'est qu'un appoint.
- **Onglet de la page de lancement** : il se ferme par son propre bouton (UI Automation, `close_launch_tab`), devant ou non, seulement à côté d'un autre onglet et après un appel qui a réussi (PostToolUse du hook, et du serveur de chat). Jamais sur un délai : fermer l'onglet actif le laissait à côté de celui de Claude, puis seul.
- **Un seul fil à la fois** (`take_launch_tab`) : un 2e clic sur un onglet qui se ferme ferme le suivant, celui de Claude.
- **Onglet Chrome du panneau** : il ne vient devant qu'à `chrome-ready` (onglet de Claude vu, ou fenêtre aiguillée une fois la page remplacée, groupe jamais vu ailleurs ; fenêtre vivante), sauf aiguillage raté : il vient alors dès `prepare`, avec sa note.
- **Page de lancement affichée seule** : elle laisse place à un « Nouvel onglet » (`clear_launch_page`).
- **Demande de fenêtre** : un volet ne la redemande que toutes les 20 s (marqueur partagé par le hook et le serveur de chat). Bug = ne pas effacer ce marqueur à la fermeture de la fenêtre (`forget_asked`) : le groupe suivant de Claude naissait dans l'ancre garée.
- **Appel réussi** : il ne prouve l'onglet que si sa réponse en cite un (`callShowsTab`, même test dans le hook PowerShell). Bug = `list_connected_browsers` en premier appel pris pour une preuve : il n'ouvre rien, la fenêtre se fermait avec sa page de lancement et le groupe de Claude partait ailleurs.
- **Session chat** : elle charge les réglages d'Alexis, donc ses hooks : `chrome-profile-open.ps1` sort sur `ARKADIA_CHAT`, sinon chaque appel demande deux fois sa fenêtre.
- **Barre des tâches** : un style changé sur une fenêtre déjà visible ne retire pas son bouton. Modèle : `adopt` le retire (`DeleteTab`), sinon chaque fenêtre garée y laisse un Chrome du profil, pris pour une fenêtre ouverte hors d'Arkadia.
- **Session hors d'Arkadia** (tâche planifiée, autre terminal) : elle demande au quotidien, par son email, l'ancre garée de son profil (`prepare_outside`) : rien ne s'affiche, voulu.
- **Ancre = fenêtre du volet** pour le premier plan (rendu aussitôt) et les déplacements (regarée), sinon le focus de l'extension laissait le clavier dans une fenêtre hors de l'écran. Une fenêtre perso d'Alexis activée marque aussi « sali » un profil qui n'a que son ancre.
- **Fenêtre perso d'Alexis mal placée** : une fenêtre Chrome d'Alexis, jamais une du volet ni une née pendant un lancement, qui passe devant presque entièrement hors des écrans ou à la place du volet est agrandie sur l'écran de la souris (`rescue_soon`, `misplaced`). Chrome l'y a mise en copiant une fenêtre du volet activée en dernier : elle s'ouvrait en carré de 30 px dans le coin.
- **Lancement de l'autre Arkadia** (quotidien, Lab) : il se voit par un événement nommé (`set_launching`), sinon sa fenêtre neuve, pas encore marquée, était agrandie en plein écran. Rien pendant un clic maintenu (onglet détaché du volet) ; la décision est relue juste avant le déplacement.
- **Ancres du quotidien** : elles survivent à sa sortie et son run suivant les reprend (`keep_left_behind`), puis démarre les profils appairés sans ancre (`prestart`) : un profil démarré à froid gelait le Chrome d'Alexis. Le Lab ferme les siennes.
- **Limites acceptées** : quotidien arrêté, ses ancres ne sont suivies par personne ; un lancement emprunte le premier plan.
- **Verrou** : Bug = écrire dans `windows` ou `spares` hors du verrou `launching`, fenêtre rattrapée en retard comprise (`catch_late`). Les hooks n'attendent plus de 12 s que sur `<id>.wait`.

### Chrome ouvert par Arkadia (`chrome_profile.rs`)

- Tout lancement explicite de `chrome.exe` porte `--silent-debugger-extension-api` (le Chrome du Mac aussi : `mac_chrome/profiles.rs`). Bug = un Chrome fermé ouvert sans elle : Chrome ne lit ses options qu'au démarrage de son 1er processus, et affiche « Claude a démarré le débogage de ce navigateur » pour toute la session.
- Les ouvertures par le navigateur par défaut (`open::that_detached`) ne peuvent pas la porter : connu, non traité.

## Décisions à ne pas signaler

- Le profil Chrome d'un compte ne reste chargé que tant qu'un volet de ce compte est ouvert (`keep_needed`, chat endormi compris) : son ancre ferme 3 min après le dernier volet, jamais celle d'OpenCLI, ni celle qu'une session hors d'Arkadia a demandée, ni celle qui porte un onglet, ni la dernière. Choix d'Alexis, 300 Mo par profil.
- `prestart` ouvre quand même chaque profil une fois au lancement, pour payer là le gel du démarrage à froid, sauf celui d'un compte hors rotation ou à sec pour la semaine (`held_now`).
