# Arkadia sur le Mac (coquille)

Petite appli Tauri 2 pour macOS, à part de l'appli Windows (`src-tauri/`, `src/`). Plan : `docs/portage-mac.md`, lot 8.

- Au lancement, Touch ID (LocalAuthentication, politique `DeviceOwnerAuthentication` : le mot de passe du Mac en secours, dans la même fenêtre du système). Annuler quitte. Rien ne s'affiche avant.
- Puis une fenêtre ouvre `ui/index.html`, qui vérifie que pc1 répond et charge `https://pc1.tailc880c9.ts.net/client.html`. Sinon : « pc1 ne répond pas », bouton « Réessayer », nouvel essai toutes les 10 s.
- Menus en français : Cmd+Q, Cmd+W (fermer la fenêtre quitte l'appli), Édition (Cmd+C, V, X, A, Z), Cmd+R (recharge en repassant par la vérification), Cmd+= / Cmd+- / Cmd+0 (zoom).
- Taille et place de la fenêtre gardées (`tauri-plugin-window-state`). Un lien ouvert dans une nouvelle fenêtre part dans le navigateur par défaut.
- Glisser-déposer HTML5 laissé à la page (`disable_drag_drop_handler`) : les fichiers déposés sur un volet arrivent à la page de pc1. Un fichier que la page ne prend pas n'est pas ouvert à sa place (`file:` refusé). Limite : un lien déposé hors d'un champ que la page ne prend pas remplace la page de pc1 (Cmd+R pour revenir).

## Notifications, pastille du Dock et présence

- Avant ses scripts, la page de pc1 (et elle seule) reçoit `window.__ARKADIA_MAC_SHELL__ = { version: 1 }`.
- `mac_notify { title, body, paneId }` : notification macOS, son par défaut, affichée aussi quand l'appli est au premier plan. Titre coupé à 120 caractères, texte à 500, `paneId` de 1 à 200 caractères sans caractère de contrôle. macOS demande l'autorisation (alerte, son, pastille) à l'ouverture de la fenêtre, après Touch ID (Réglages Système > Notifications > Arkadia ensuite).
- `mac_set_badge { count }` : pastille du Dock, entier de 0 (effacée) à 9999. macOS ne la montre que si l'appli a aussi demandé les pastilles dans sa demande d'autorisation (`Badge`). Sinon, elle est posée mais invisible, et Réglages Système n'offre pas l'interrupteur « Pastille sur icône d'application ». Demandé après une première autorisation, cet interrupteur arrive coupé : l'activer à la main.
- Hors d'un paquet `.app` (`cargo run`), pas de notification : UserNotifications y ferait planter l'appli.
- Clic sur une notification : la fenêtre passe devant, la page reçoit `arkadia-mac-notification-click` (`detail.paneId`). Si l'appli était fermée, le clic l'ouvre (Touch ID) mais le volet n'est pas transmis.
- Présence (`presence.rs`) : `arkadia-mac-state` (`detail.present`) à chaque changement, toutes les 60 s, à la fin de chaque chargement de la page de pc1 et 2 s après. Présent = fenêtre ouverte, capot ouvert (`AppleClamshellState`, lu toutes les 2 s), écran déverrouillé (`CGSSessionScreenIsLocked`, relu toutes les 2 s, et aussitôt sur `com.apple.screenIsLocked` / `screenIsUnlocked` quand Arkadia est au premier plan), Mac éveillé (NSWorkspace, mise en veille et réveil). Une session illisible compte comme verrouillée : l'iPhone continue de sonner. Appli quittée = absent (pc1 voit le lien se fermer).

## Dictée avec le micro du Mac (`voice.rs`)

Claude Code de pc1 n'entend que le micro de pc1. Dans l'appli, Espace maintenu sur l'invite de Claude Code d'un terminal, ou dans la saisie d'un chat, fait écouter un Claude Code caché du Mac, et le texte s'écrit dans l'invite du terminal (au curseur) ou dans le brouillon du chat de pc1. Dans Safari, rien ne change : c'est pc1 qui écoute.

- Le Claude Code caché (`claude` de Homebrew ou de `~/.local/bin`) démarre à la première dictée ou à l'ouverture d'un chat, dans un PTY, dans `~/Library/Application Support/Arkadia/voice` (ses conversations restent hors des projets). Ses réglages : dictée maintenue sans envoi, et un hook `UserPromptSubmit` (l'appli elle-même, lancée avec `--voice-capture`) qui garde le texte dans un fichier et bloque l'invite : rien n'atteint le modèle.
- La page le pilote comme pc1 pilote le sien (`useHiddenVoice`, transport `src/client/macVoice.ts`) : `mac_voice_pane`, `mac_voice_keys` (touches nommées seulement, 16 au plus par appel : espace, Entrée, flèche bas, Échap, Ctrl+E, K, U), `mac_voice_screen` (son écran, lu toutes les 50 ms tant que la dictée le regarde), `mac_voice_take`, `mac_voice_close`. Jamais d'octets, de chemin ni de commande venus de la page.
- Micro : macOS le demande au nom d'Arkadia (`NSMicrophoneUsageDescription`, `src-tauri/Info.plist`), à la première dictée. Refusé : Réglages Système > Confidentialité et sécurité > Micro > Arkadia.
- Dans un terminal, le premier appui sur Espace tape son espace sur pc1 ; dès la répétition de la touche, c'est une dictée : cet espace est effacé, et les répétitions ne partent jamais vers pc1.

## Chrome de Claude (`claude_chrome.rs`)

pc1 décide, pour chaque compte Claude, si Claude in Chrome pilote le Chrome de pc1 ou celui du Mac (`docs/portage-mac.md`, lot 9). Celui du Mac est un Chrome réservé à Claude, à part du Chrome d'Alexis : `~/Library/Application Support/Arkadia/Chrome` (`--user-data-dir`), un profil par compte, port de débogage 9333, jamais de fenêtre devant sauf pour la première connexion d'un profil.

- `mac_chrome_profiles` : `{ running, profiles: [{ dir, accountUuid, deviceId, unread }] }`, chaque dossier `Default` ou `Profile <n>` qui a le magasin de l'extension. `running` : le pid de `SingletonLock` est un Chrome vivant. Le magasin (LevelDB que Chrome tient ouvert) est lu sur une copie, dans un processus enfant de l'appli (`--read-chrome-store`, 5 s au plus), comme pc1 le fait (`src-tauri/src/chrome_pairing.rs`). Seul un UUID en minuscules compte. `accountUuid` présent = extension connectée à un compte.
- Lecture ratée (copie prise pendant un compactage, enfant trop lent) : les derniers identifiants lus pour ce profil restent valables (mémoire de l'appli). Sans lecture réussie avant, le profil vient avec `unread: true` : ni chargé, ni ouvert sur la page de l'extension, et la page de pc1 écarte ce relevé.
- `mac_chrome_start` : charge sans fenêtre (`--no-startup-window`) chaque profil connecté, en relançant le binaire de Chrome (jamais `open`, qui le mettrait devant). Le premier démarre Chrome s'il ne tourne pas, et les suivants attendent qu'il tienne son verrou. Chrome survit à l'appli (son propre groupe de processus, aucun tube hérité). Rappeler la commande ne change rien.
- `mac_chrome_setup { email, name }` : le profil du compte, d'après `~/Library/Application Support/Arkadia/chrome-profiles.json` (`{ email: dossier }`, écrit par fichier temporaire et renommage). Email inconnu : nouveau `Profile <n>` (après le plus grand numéro du dossier et de la table, 2 au moins), nommé `name` dans `Preferences` avant tout lancement. Profil connecté : chargé sans fenêtre. Sinon : ouvert dans une fenêtre sur la page de l'extension dans le Chrome Web Store, avec la notification « Connecter Claude dans Chrome », une fois par email toutes les 30 min au plus (mémoire de l'appli). Email (3 à 254 caractères, un seul `@`, ni espace, ni contrôle, ni `/` ni `\`) et nom (1 à 80 caractères, sans contrôle) vérifiés avant toute écriture.
- La page n'envoie ni chemin, ni argument, ni commande : l'appli choisit le dossier, et les options de Chrome sont fixes.
- Lecture réelle, sans lancer Chrome : `cargo test real_mac_profile_ids -- --ignored --nocapture`.

## Chrome de Claude en direct (`chrome_view.rs`, `cdp.rs`)

L'onglet « Chrome » du panneau de la page montre un onglet du Chrome de Claude : image en direct, onglets et adresse dessinés par la page, clics, molette et clavier renvoyés. L'appli le pilote par CDP sur `127.0.0.1:9333` seulement (adresse d'une cible refusée si elle nomme un autre hôte ou port).

- `mac_chrome_view_open { viewId, deviceId, width, height, onEvent }` : le profil est retrouvé par le `bridgeDeviceId` du service worker de l'extension, puis l'onglet actif de sa dernière fenêtre normale (dernière à avoir eu le focus, sinon la plus récente). Sa fenêtre prend `width` × (`height` + les barres de Chrome), sans focus. 4 vues au plus, ouvertures en cours comprises ; un même `viewId` remplace la vue précédente, même en cours d'ouverture.
- `onEvent` est un `Channel` de Tauri : `frame` (JPEG en base64, taille CSS de la page), `tabs` (onglets de la fenêtre, à l'ouverture puis relus chaque seconde, envoyés s'ils changent), `gone` (raison en français : Chrome arrêté, profil absent, aucune fenêtre, fenêtre fermée). L'onglet montré suit l'onglet actif de sa fenêtre : un onglet fermé laisse place au suivant.
- `mac_chrome_view_resize`, `_select`, `_close_tab` (onglet de la dernière liste envoyée), `_navigate` (http(s) seulement ; un domaine reçoit `https://`, tout autre texte devient une recherche Google), `_history` (`back`, `forward`, `reload`), `_input` (souris, molette, touche, texte, bornes vérifiées), `_close`.
- Rien ne met Chrome devant (onglets et fenêtres par les API `chrome.*` du service worker, la page se croit au premier plan par `Emulation.setFocusEmulationEnabled`), sauf `mac_chrome_view_show_window` : la fenêtre prend le focus et Arkadia cède le premier plan au Chrome de Claude.
- Un rechargement de la page de pc1 ou la fermeture de l'appli arrête toutes les vues. `_close`, un rechargement ou la fermeture arrêtent aussi une vue en cours d'ouverture, qui ne prend jamais sa place (image arrêtée, connexions fermées).
- Essai réel, dans une fenêtre créée sans focus puis fermée (Chrome de Claude lancé sans fenêtre s'il ne tourne pas) : `cargo test real_chrome_view -- --ignored --nocapture`.

## Terminaux du Mac (`sessions.rs`)

Sessions locales du Mac (`docs/portage-mac.md`, lot 1 : moteur seul, sans interface). Claude Code ou un shell tournent sur le Mac, sans aller-retour par pc1.

- `mac_term_spawn { dir, program, account, cols, rows }` : `program` vaut `claude` ou `shell`, toujours par un shell de connexion (`/bin/zsh -l`, puis `exec` du `claude` de Homebrew ou de `~/.local/bin`, passé en `$0`, jamais lu comme du code). `dir` : chemin absolu d'un dossier dans `~/Projets`, vérifié une fois résolu (liens suivis, `..` compris), jamais `~/Projets` lui-même. `account` : `main` (ou absent), lancé sans `CLAUDE_CONFIG_DIR` comme sur pc1, ou 8 chiffres hexadécimaux en minuscules d'un dossier existant de `~/.claude-accounts`. Toute variable héritée `CLAUDE*`, `ANTHROPIC_API_KEY` et `ANTHROPIC_AUTH_TOKEN` est retirée. Renvoie l'id `mac-<hex>`. 24 volets au plus.
- `mac_term_input { paneId, bytes }` (64 Kio au plus par appel), `mac_term_resize`, `mac_term_scroll { paneId, delta }` (comme `scroll_terminal` de pc1 : historique, ou Page préc./suiv. sur l'écran alternatif), `mac_term_close` (SIGHUP si le programme tourne encore, jamais après sa fin, puis SIGKILL s'il tourne encore 2 s plus tard ; session retirée de la liste), `mac_term_set_shown { paneIds }` (les volets que la page affiche, 64 ids au plus, inconnus ignorés : 30 trames/s pour eux, 2 pour les autres, comme sur pc1), `mac_term_list` (`id`, `dir`, `program`, `account`, `title`, `alive`, `created`, `ended` ; `alive` faux dès l'envoi de `arkadia-mac-term-closed`), `mac_term_frame { paneId }` (trame du moment, pour une page qui se recharge).
- L'émulateur et les trames sont ceux de pc1 (`src-tauri/src/terminal_state.rs`, `render_payload.rs`, inclus par `#[path]`) : même JSON que `terminal-render`. Les trames vont à la seule page de pc1 dans la fenêtre principale, en événement DOM `arkadia-mac-term-render` (`detail` : la trame, `session_id` = id du volet), 30 par seconde au plus par volet affiché (`mac_term_set_shown`), 2 pour les autres, plus `arkadia-mac-term-closed` (`detail.paneId`) une fois à la fin du programme, même si un processus qu'il a laissé garde le terminal ouvert. Rien n'est calculé pendant qu'une page se charge.
- Liste gardée dans `~/Library/Application Support/Arkadia/mac-sessions.json` (fichier temporaire puis renommage), à chaque ouverture, fin et fermeture ; 50 sessions finies au plus. Au lancement de l'appli, les sessions d'avant sont finies (leur PTY s'est fermé avec l'appli), sans relance.

## Ce que les pages peuvent atteindre

- Les commandes `mac_notify`, `mac_set_badge`, `mac_voice_*` (dictée), `mac_chrome_*` et `mac_chrome_view_*` (Chrome de Claude), `mac_term_*` (terminaux du Mac), ouvertes par une seule capacité (`src-tauri/capabilities/pc1.json`) : fenêtre `main`, origine `https://pc1.tailc880c9.ts.net` (`remote.urls`), `local: false`. Aucune permission de plugin, `core:` compris.
- `build.rs` déclare un manifeste applicatif : sans lui, Tauri laisserait toute page appeler les commandes de l'appli, quelle que soit son origine. Chaque commande revérifie la fenêtre et l'origine (`notify::guard`).
- La page de départ (`ui/`, `tauri://localhost`) et toute autre page n'atteignent rien. Vérifié le 15/12/2026 avec une compilation de débogage : l'appel depuis `ui/` est refusé, celui de la page de pc1 passe.
- La cale de `src/client/tauriShim.ts` envoie tout le reste à pc1.

## Compiler et installer (sur le Mac)

```sh
ssh mac ~/builds/bin/arkadia-mac-build.sh          # copie mac/ (synchronisé par Syncthing) puis compile, signe, installe
ssh mac '~/builds/bin/arkadia-mac-build.sh --open' # et ouvre l'appli
```

Le script vit ici (`build-install.sh`). Il copie `~/Projets/Claude Desktop/Arkadia/mac` vers `~/builds/arkadia-mac/src` et compile là (`target` dans `~/builds/arkadia-mac/target`) : rien ne se compile dans `~/Projets`, synchronisé avec pc1. Si Syncthing n'a pas encore apporté une retouche (jusqu'à 60 s), la pousser depuis pc1 puis compiler sans copie :

```sh
tar -C mac -cf - --exclude=target --exclude=gen . | ssh mac 'tar -C ~/builds/arkadia-mac/src -xf -'
tar -C src-tauri/src -cf - render_payload.rs terminal_state.rs | ssh mac 'mkdir -p ~/builds/arkadia-mac/src-tauri/src && tar -C ~/builds/arkadia-mac/src-tauri/src -xf -'
ssh mac '~/builds/bin/arkadia-mac-build.sh --no-sync'
```

L'appli inclut deux fichiers de pc1 par `#[path]` (l'émulateur de terminal, `src-tauri/src/terminal_state.rs` et `render_payload.rs`) : le script les copie dans `~/builds/arkadia-mac/src-tauri/src`, où le même chemin relatif les trouve.

Signature : identité auto-signée « Arkadia Local Signing », dans un trousseau à elle (`~/builds/arkadia-mac/signing`, mot de passe généré, sans rapport avec celui d'Alexis). Elle ne change pas d'une compilation à l'autre : macOS garde les autorisations de l'appli. Sans ce trousseau, le script signe ad hoc.

Le script quitte l'appli ouverte avant d'installer. S'il la quitte pendant que macOS affiche sa demande d'autorisation des notifications, la demande disparaît et macOS refuse ensuite sans redemander (erreur `UNErrorDomain` 1 dans le journal, mesuré le 15/12/2026) : les activer dans Réglages Système > Notifications > Arkadia (`open "x-apple.systempreferences:com.apple.Notifications-Settings.extension?id=com.trinitx.arkadia.mac"`).

Essai sans Touch ID (écran verrouillé, par SSH) : seule une compilation de débogage l'accepte, avec `ARKADIA_MAC_SKIP_TOUCH_ID=1`.

## iPhone virtuel en https (`sim-https/`)

La page de pc1 est en https : WebKit refuse d'y montrer serve-sim en http (`http://localhost:3200`), `localhost` compris (mesuré dans Safari le 15/12/2026). Un relais du Mac, `sim-https/proxy.mjs`, le sert sur `https://localhost:3201` (`CLIENT_SIMULATOR_URL`), et l'onglet « iPhone » de la page du Mac l'affiche de là.

- Il n'écoute que le Mac lui-même (127.0.0.1 et ::1). serve-sim recalcule ses adresses d'après celle de la page.
- Certificat approuvé oblige, toute page https ouverte dans Safari pourrait le joindre : le relais lit chaque requête (`policy.mjs`, tests `node --test mac/sim-https/policy.test.mjs`). Un autre site ne peut que charger la page nue de serve-sim, jamais son flux, ses touchers ni son API, et seule la page du Mac peut l'encadrer (`frame-ancestors`, contre les clics détournés). Mesuré le 15/12/2026 : 403 pour un autre site, page « live » par le relais.
- Son certificat ne nomme que `localhost` (825 jours, le plus long que macOS accepte), approuvé pour SSL dans le trousseau de session. Volé, il ne permettrait de se faire passer que pour le Mac auprès de lui-même.
- Installation : `ssh mac 'zsh "<dossier mac/sim-https>/setup.sh"'` (copie dans `~/builds/sim-https`, certificat gardé s'il existe, agent launchd `fr.ariasolutions.sim-https` lancé à l'ouverture de session). Puis, une fois par certificat, l'approuver : la commande en tête de `setup.sh` ouvre une fenêtre de macOS où Alexis valide avec Touch ID.
- Certificat expiré (19/03/2029) : supprimer `cert.pem` et `key.pem` de `~/builds/sim-https`, relancer `setup.sh`, approuver le nouveau.
