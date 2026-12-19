# Arkadia sur Mac

Chantier lancé le 13/12/2026 au soir, sans attendre le MacBook (acheté le 14/12). Départ en Thaïlande le 4 février 2027 (reporté le 14/12, prévu d'abord début janvier), pour quelques semaines. Mac reçu et joignable par `ssh mac` le 14/12. Le Bureau à distance vers pc1 est écarté (environ 200 ms depuis la Thaïlande).

## Une seule appli Windows et Mac (choix d'Alexis du 15/12/2026, fin d'après-midi)

Remplace le mode client (sections suivantes, gardées pour l'historique) et le chantier « sessions locales du Mac » (arrêté après son lot 1). Arkadia devient une appli multi-plateforme : la même sur pc1 et sur le Mac, avec les mêmes fonctions, chaque nouvelle fonction rendue compatible Mac au fil de l'eau. Le Mac peut faire appel à pc1 (ouvrir ses sessions, comme l'iPhone). Raison d'Alexis : arrêter les rustines du mode client.

Essai du 15/12 (copie `~/builds/arkadia-port-check` sur le Mac, build debug) : le moteur de pc1 compile sur macOS sans erreur, l'appli s'ouvre, la vue chat marche (après `npm ci` dans `chat-server`), Réglages, Comptes et Sessions récentes s'ouvrent. Ce qui casse, par fonction (inventaire du code, tailles S < 1 h, M une demi-journée, L 1 à 2 jours) :

- Terminaux : `pwsh.exe` codé en dur (`terminal.rs:934`, `lib.rs:617`), commandes pwsh tapées par la page (`ccd --resume`, `; if ($?)`), cwd OSC 7 converti en `\` (`terminal.rs:640,763`), Cmd+C / Cmd+V non gérés (`keymap.ts`). M.
- Chemins : `media.rs:117` exige une lettre de lecteur (images, vidéos, aperçus de sessions refusés), regex TS `[A-Za-z]:` (`imagePaths.ts`, `chatImages.ts`, `chatAttachments.ts`, `visualHtml.ts`, `taskOutput.ts`), affichage en `\`. M, un module de chemins commun.
- Serveur du chat : cherche `claude.exe` (`server.ts:893`), donc le SDK lance son propre `claude`, qui réécrit l'hôte Chrome du Mac (`~/.claude/chrome/chrome-native-host`, remis à la main le 15/12). `!` exige Git Bash, nettoyage par `taskkill`, `explorer.exe`, `LOCALAPPDATA` absent. M.
- CSP : schémas `arkmedia://localhost` et `arkvisual://localhost` sur macOS (à vérifier). S.
- Comptes : `curl.exe` (quota, crédits, push iPhone), identifiants lus dans `.credentials.json` alors que le Mac les range dans le trousseau : comptes affichés « Non connecté ». M à L (nom du trousseau d'un compte secondaire inconnu).
- Notifications : le crochet `arkadia-notify.ps1` (signaux des popups, badges, lien volet vers session) n'existe pas sur le Mac. À porter en node, plus son, badge du Dock et notifications natives (déjà dans `mac/src-tauri`). M.
- Allure Mac : pas de feux tricolores (`decorations:false`, boutons Windows dessinés par `TabBar.tsx`), menus en anglais, polices Segoe et Cascadia. S à M.
- Lancement : la surveillance des gels recharge la page quand l'écran est verrouillé (WKWebView ralentit une fenêtre cachée), PATH du Finder sans Homebrew, serveur téléphone et `gate` à couper sur Mac. S.
- Perdus sur Mac sauf portage lourd : capture d'une zone d'artefact, coupure du son de Chrome pendant la dictée, `mic_wake` (inutile, micro du Mac mesuré rapide), suivi de l'image Twitch. Le volet Chrome se reprend de `mac/src-tauri` (lot 9).

Estimation : 8 à 12 lots d'une demi-journée à une journée pour un Arkadia du Mac utilisable au quotidien.

Choix d'Alexis (15/12, après l'essai) :
- Ordre des lots libre : Alexis n'utilise l'appli qu'une fois tout fini. Ordre retenu : 1 terminaux, 2 vue chat complète (chemins, serveur du chat), 3 comptes (trousseau), 4 notifications, 5 allure Mac, 6 reprise de l'appli actuelle (Touch ID, dictée, volet Chrome, onglet iPhone) et installation, 7 ouvrir les sessions de pc1 depuis le Mac.
- L'appli actuelle du Mac reste installée jusqu'au lot 6, puis la nouvelle la remplace sous le même nom.
- Projets : au premier lancement, le Mac copie la liste de pc1 avec les dossiers du Mac (`~/Projets/…`). Ensuite chaque machine garde sa liste.
- Rappels : une seule liste, commune et visible sur les deux machines. Le Mac en crée et en gère aussi (lancer, demain, supprimer).
- Hellos de quota et bascule automatique des comptes : pc1 seul.
- Synchro (15/12 au soir) : 8 projets restent sur pc1 seul, non synchronisés (Achat revente, KalorApp, VL-Driver-Dispatch, Hacking, Revenus passifs, IA Locale, Remotion, Diablo-like-Brotolo).
- Lot 7, les deux machines dans une seule barre (15/12 au soir) :
  - Les onglets de pc1 et du Mac se mêlent dans la barre latérale, ceux du Mac avec le logo Apple, ceux de pc1 sans logo (choix du 16/12 : plus de logo Windows sur les onglets).
  - En bas de la barre du Mac, l'interrupteur de la maquette A (`.screenshots/interrupteur-pc1-mac-a-bas-de-barre_v1.png`) sans le texte « Nouvelles sessions sur », ses deux boutons réduits aux logos Windows et Apple : il choisit où s'ouvrent les nouveaux onglets.
  - Projets absents du Mac : sans logo, toujours ouverts sur pc1.
  - Le Mac affiche en direct tous les onglets ouverts sur pc1. En fermer un depuis le Mac le ferme sur pc1. Un onglet de pc1 caché sur le Mac ne reçoit que son état (badge, titre) : presque rien à calculer pour le Mac.
  - Devant le Mac, la popup d'une session de pc1 s'affiche sur le Mac (sans logo) et pc1 se tait.
  - Sens inverse dans le même chantier : pc1 et l'iPhone voient les onglets du Mac (l'iPhone par pc1, donc pas quand pc1 est éteint). pc1 éteint : ses onglets restent en gris sur le Mac.
- Chaque lot garde pc1 identique : le code propre au Mac passe par `cfg(target_os = "macos")` ou un test de plateforme côté page.

Outil : `scripts/mac-check.sh` (copie l'arbre sur le Mac, `check`, `test`, `build`, `run`, `log`, `eval`, `shot`). `eval` passe par un pont de test des seules versions debug (`debug_bridge.rs`, 127.0.0.1:47690 sur le Mac) : il pilote la page Mac verrouillé, `shot` capture la fenêtre seule.

Avancement (15/12 au soir) : faits et vérifiés sur le Mac : lot 1 (terminal zsh, `ccd` lance Claude Code ; clavier Cmd et Option), lot 2 (chemins du Mac dans la page, serveur du chat, images, vidéos et visuels du chat, CSP, PATH du shell de connexion, surveillance des gels muette fenêtre cachée), lot 3 (comptes lus dans le trousseau par `/usr/bin/security`, sans fenêtre ; pas de hello ni de bascule automatique sur le Mac). Reste, dans l'ordre :
- 4a crochet de signaux en node pour le Mac (popups, badges, lien volet-session) ; 4b popup, son, pastille du Dock (repris de `mac/src-tauri`).
- 5 allure : feux tricolores, menus en français, polices du Mac, Cmd+clic sur un chemin, case « bascule automatique » cachée sur le Mac, fenêtre à la taille de l'écran.
- Premier lancement : projets (et registre des comptes) copiés de pc1 avec les dossiers du Mac.
- Rappels communs : fait le 15/12. Dossier synchronisé par Syncthing (dossier `a-arkadia-reminders`, envoi et réception des deux côtés, scan toutes les 10 s, `*.tmp` et `*.sync-conflict-*` ignorés), veilleur actif dans la version publiée du Mac (comme sur pc1, jamais en debug), `rappel.mjs` qui écrit dans le dossier du Mac. Un passage de série prend le nom `<id>_<heure due>` dans `done\` : la machine qui arrive après l'autre est refusée (« rappel déjà pris »). Reste ouvert : deux prises à moins de la latence de Syncthing (1 à 2 s, 10 s au pire) passent toutes les deux.
- 6 reprise : Touch ID, dictée, volet Chrome, onglet iPhone, présence du Mac pour les notifications ; installation à la place de l'appli actuelle (permissions micro et notifications à redonner par Alexis).
- 7 ouvrir les sessions de pc1 depuis le Mac.
- Suivis : (fait le 15/12 : le cadre des visuels n'atteint pas l'IPC sur le Mac, `frame_ipc_probe.mac.js`) ; touches mortes du clavier français à essayer ; `shot` échoue parfois juste après un lancement.

## Le principe

Arkadia sur le Mac sert d'écran. Les sessions Claude, node, les boutons, les commandes, les automatismes de `~/.claude` et Playwright tournent sur pc1, comme aujourd'hui. Le Mac parle au serveur distant d'Arkadia (`src-tauri/src/remote/`, WebSocket par Tailscale), celui de l'appli iPhone. Le protocole sait déjà lancer un bouton de la barre (`runButton`, `src/lib/remoteActions.ts`), servir conversations, images et vidéos.

## Décisions d'Alexis (grilling du 13/12/2026)

- Appli Mac tirée du code d'Arkadia (notifications, Dock, raccourcis Cmd), pas une page web. Touch ID à l'ouverture. Le Mac doit pouvoir être coupé de Tailscale à distance en cas de vol.
- Contenu : conversations, sessions, notifications, panneau des artefacts, rappels, boutons de la barre exécutés sur pc1 (EAS Update All compris), comptes et quota, terminaux où l'on peut taper (environ 0,4 s par touche, accepté).
- Un fichier glissé dans une conversation sur le Mac part vers pc1.
- Notifications sur le Mac quand le client est ouvert. L'iPhone ne sonne que si le Mac est fermé ou en veille.
- Chrome tourne sur le Mac, dans sa propre fenêtre (pas de collage à côté d'Arkadia au départ). Claude sur pc1 le pilote par le relais d'Anthropic (`bridge.claudeusercontent.com`, doc officielle de Claude in Chrome). Même table compte vers profil qu'à la maison, chaque profil créé la première fois qu'une session du compte demande Chrome. Choix d'Alexis du 15/12 : automatique, sans bouton ni interrupteur (`chromeExtension.pairedDeviceId`). Changé le 16/12 : une session de pc1 prend toujours le Chrome de pc1, une session du Mac celui du Mac (voir « Lot 9 »).
- Atelier iPhone : Claude sur pc1 pilote Xcode sur le Mac par SSH (Tailscale), y compris en voyage. Le Mac compile les versions iOS sur place, EAS en ligne reste en secours.
- Secours si pc1 tombe : Claude Code sur le Mac avec instructions, skills et mémoires (dépôt privé de sauvegarde de `~/.claude`), sans les automatismes Windows, plus les projets actifs clonés.
- Je compile le client Mac à distance après chaque changement qui le touche, comme pour le Lab.
- Pendant le voyage : pas de mise à jour d'Arkadia sur pc1 sauf correction urgente.

## Décisions du 14/12/2026 (Mac reçu)

- Rôle du Mac : écran de pc1, et aussi serveur. Claude sur pc1 s'en sert (compilations iPhone, essais de l'appli Mac) et des sessions Claude Code tournent sur le Mac lui-même.
- Capot fermé : le Mac reste actif, écran éteint, même sur batterie. Sous 10 % de batterie, il se met en veille.
- `sudo` sans mot de passe pour `trinitx`, comme sur pc3. Mises à jour de macOS sans installation automatique : je les lance quand Alexis est devant le Mac (un redémarrage bloque le Mac sur l'écran FileVault, hors de portée de pc1).
- Notifications : capot ouvert, l'iPhone se tait (le Mac notifie). Capot fermé, règle d'aujourd'hui : l'iPhone sonne si Alexis n'est pas chez lui (Livebox), sinon pc1. Le Mac doit donc dire à pc1 si son capot est ouvert. Précisé le 15/12 : capot ouvert mais écran verrouillé compte comme fermé (pas de délai d'inactivité). Les notifications du Mac et le silence de l'iPhone arrivent ensemble avec l'appli Mac, pas par Safari avant.
- Projets « sur le Mac » : un réglage par projet dans Arkadia ouvre ses onglets sur le Mac, affichés comme les autres (terminal au début). Environ 1 lot.
  - Fait (15/12) : clic droit sur le projet, « Sur le Mac… » (case et dossier du Mac, proposé d'après le chemin de pc1). Un onglet ou un volet ouvert sans commande passe par `ssh mac` (zsh dans ce dossier) et porte une icône portable ; ce qui part d'une commande pwsh (`ccd`, boutons) reste sur pc1. Les conversations restent sur pc1.
- Synchro par Syncthing, en continu et dans les deux sens, pc1 et Mac : les projets actifs, plus `VTC-Planner`, `Websites` et `Micro entreprise` entiers (hors `Motion`, `Remotion`, `demos-artisans`, trop lourds), sans les dossiers qui se refont (node_modules, compilations), et instructions, règles, skills et mémoires de `~/.claude`, avec historique des versions sur le Mac. Pas de dépôt GitHub pour `~/.claude`. Les autres projets se copient depuis GitHub à la première session qui en a besoin.
- Un même projet sur les deux machines : pas de blocage dans Arkadia. Une règle commune dit à Claude de vérifier, avant de modifier un fichier, si une session de l'autre machine travaille sur le même projet, de prévenir Alexis et d'éviter les fichiers qu'elle touche.
- Dictée (choix d'Alexis du 14/12) : sur le Mac, la même dictée que sur Windows, celle de Claude Code (maintenir Espace). En mode client, Claude Code tourne sur pc1 et n'entend que le micro de pc1 : un Claude Code caché sur le Mac, comme la dictée du chat sur pc1 (`voice.rs`, `useHiddenVoice.ts`), écoute le micro du Mac, et le texte s'écrit dans l'invite du terminal ou du chat de pc1. La page garde pour elle Espace maintenu (pc1 n'écoute plus une pièce vide). Fait (15/12) : l'appli unifiée garde `voice.rs` et `useHiddenVoice.ts` ; sur le Mac, un onglet de pc1 (Espace maintenu sur l'invite de Claude Code, ou bouton micro du rail) passe par `useRemoteDictation.ts` : le texte part en `send_input` par le lien, aucune commande nouvelle. Écartés : le son du Mac envoyé à pc1 (faux micro sur pc1, fragile), la dictée d'Apple (pas le moteur de Claude Code). Vérifié le 15/12 : la dictée de Claude Code marche sous macOS (Terminal, micro autorisé, phrase écrite dans l'invite).
- Simulateur iPhone dans Arkadia (idée d'Alexis du 14/12) : serve-sim (Evan Bacon, licence Apache 2.0) diffuse le simulateur du Mac dans une page web où on le touche à la souris. Arkadia l'affiche dans un volet, sur pc1 comme sur le Mac. Choix du 15/12 sur maquettes : un onglet du panneau de droite, à côté de Chrome, qui s'ouvre tout seul dès que Claude se sert de l'iPhone virtuel (écartés : iPhone flottant, panneau large avec les outils ouverts).
- Outil SMS retiré le 15/12 : Claude ne tape jamais lui-même un code de vérification (règle de sécurité), le code reste à Alexis.

## Sessions locales du Mac (grilling du 15/12/2026)

But d'Alexis : travailler en local depuis le Mac grâce à Arkadia, vite même en voyage. Une session « Mac » d'aujourd'hui (réglage par projet, `ssh mac` lancé par pc1) ferait deux allers-retours par touche depuis la Thaïlande.

- Un interrupteur pc1 / Mac, dans l'appli du Mac seulement, en bas de la barre latérale au-dessus de « + Project » (« Nouvelles sessions sur », pc1 | Mac ; maquette A choisie le 15/12 : `.screenshots/interrupteur-pc1-mac-a-bas-de-barre_v1.png`). Sur « Mac », les nouvelles sessions qu'Alexis ouvre depuis le Mac tournent sur le Mac : terminaux et conversations de la vue chat (serveur des conversations sur le Mac). Celles ouvertes depuis l'écran de pc1 ou l'iPhone restent sur pc1.
- Les sessions déjà ouvertes restent où elles tournent : seules les nouvelles suivent l'interrupteur.
- pc1 garde la liste unique des onglets quand il est allumé. Les onglets du Mac y figurent, mais leur calcul et le clavier restent sur le Mac : l'appli du Mac les joint en direct. Le Mac tient lui-même la liste de ses sessions, dès le premier lot.
- Les sessions du Mac se voient partout (écran de pc1, appli iPhone), relayées par pc1, avec un logo Apple à droite.
- Projet absent du Mac : copié depuis GitHub sur le Mac, puis la session s'y ouvre.
- Le réglage « Sur le Mac… » par projet disparaît : l'interrupteur suffit.
- Boutons de la barre et d'invite : toujours sur pc1 (scripts Windows).
- Compte Claude d'une session du Mac : celui que choisit la rotation de pc1. pc1 éteint, le dernier choisi. Le bouton des comptes reste sur le Mac, avec chaque compte.
- Sessions du Mac dans « Sessions récentes » : plus tard, chantier à part.
- Le Mac ne se met jamais en veille (`SleepDisabled`), écran fermé compris : ses sessions tournent.

### pc1 éteint (choix d'Alexis du 15/12/2026 après-midi, remplace « pas de secours »)

- L'appli du Mac s'ouvre quand même : elle garde une copie de la page de pc1, mise à jour à chaque connexion, et ne montre que ses propres sessions (terminaux et chats), sur les projets présents sur le Mac.
- Les onglets de pc1 restent affichés en gris, impossibles à ouvrir. Les projets sont ceux de pc1 (copie gardée sur le Mac), en gris s'ils manquent sur le Mac.
- Au retour de pc1, Arkadia le rejoint tout seul, sans fermer les sessions du Mac, qui entrent dans la liste de pc1 (logo Apple, visibles sur pc1 et l'iPhone).
- L'iPhone ne voit pas les sessions du Mac tant que pc1 est éteint.

## Bouton « Mettre à jour » (choix d'Alexis du 15/12/2026 au soir)

- Sur les deux machines. Une modif enregistrée sur pc1 lance la compilation des deux versions en arrière-plan (pc1 par « Rebuild Arkadia.bat », le Mac sur lui-même, à partir du dernier commit, jamais du travail en cours). Le bouton apparaît quand la version est prête : il ferme et rouvre Arkadia, après confirmation.
- Écartés : compilation par GitHub (plus lente, clés de signature confiées à GitHub), serveur de mise à jour sur le VPS (utile seulement pour plusieurs Mac), compilation au clic (attente).
- Le Mac n'a aucun certificat de signature (vérifié le 15/12) : créer un certificat auto-signé stable, sinon chaque version fait perdre les permissions (micro, Accessibilité, Enregistrement d'écran).
- Place du bouton (choix du 16/12) : bouton orange pleine largeur en bas de la barre, juste au-dessus de « Sessions récentes ». Si des sessions travaillent au clic, une bulle les liste et propose « À la prochaine ouverture » (bouton principal) ou « Redémarrer maintenant ». Écartés : icône dans la barre des onglets, bandeau en haut de la barre, redémarrage sans prévenir.
- Prochaine ouverture (choix du 17/12) : rien ne redémarre plus tout seul, « Redémarrer quand elles auront fini » est retiré. « À la prochaine ouverture » laisse Arkadia ouvert et cache le bouton jusqu'à la version suivante. Sur pc1 la nouvelle version est déjà en place, toute réouverture la prend ; sur le Mac elle s'installe quand Arkadia quitte, sans se rouvrir. Le bouton apparaît quelques secondes après la fin du build (`arkadia.built` écrit par le .bat, vérification toutes les 3 s).
- Confirmation (choix du 16/12, après un clic fait sans le vouloir) : chaque clic ouvre une bulle, jamais de redémarrage direct. Sans session au travail : « Redémarrer maintenant », « À la prochaine ouverture » ou « Annuler ». Avec des sessions au travail : la bulle ci-dessus, plus « Annuler ». La bulle garde le cas où elle s'est ouverte : si la dernière session finit pendant qu'elle est ouverte, elle se ferme plutôt que de changer de boutons sous le curseur.

## Installation finale sur le Mac (à faire avec Alexis, une seule fois)

- Prévenir Alexis : l'installation quitte l'appli Mac actuelle (`com.trinitx.arkadia.mac`). La nouvelle (`com.trinitx.arkadia`) prend `/Applications/Arkadia.app`, compilée et signée par `scripts/mac-release.sh` (identité stable « Arkadia Local Signing »).
- Permissions à redonner une fois (nouvel identifiant) : micro, notifications, Accessibilité, Enregistrement d'écran. Puis essayer : Touch ID au lancement, dictée réelle (onglet du Mac, onglet de pc1, chat de pc1 : le micro ne s'essaie qu'avec l'appli installée), popups de pc1 sur le Mac. Essayer une vraie mise à jour par le bouton : si macOS refuse de remplacer `/Applications/Arkadia.app` (« Gestion des apps », Ventura et plus), l'ancienne appli se rouvre et la même version revient à chaque clic : donner alors à Arkadia « Gestion des apps » dans Réglages, Confidentialité et sécurité.
- Copier `chime.wav`. Mettre sur le Mac la nouvelle version du crochet `~/.claude/hooks/simulator-panel.mjs` (mode macOS, testé le 15/12) et son entrée `PreToolUse` Bash dans `~/.claude/settings.json` du Mac : sans elle, l'onglet iPhone ne s'ouvre pas tout seul. Idem pour `~/.claude/hooks/chrome-panel-mac.mjs` (PreToolUse `mcp__claude-in-chrome__.*`, délai 50 s) : sans lui, l'onglet Chrome d'un terminal du Mac ne s'ouvre pas.
- Créer `~/Library/Application Support/Arkadia/peer-link.json` (nom ts.net de pc1) une fois pc1 redémarré sur une version avec la liaison.
- Suivi : `chat-server/visualHtml.ts` utilise les types Node, absents des dépendances de la page (`@types/node` à ajouter à la racine ; la compilation du Mac passe par un lien symbolique en attendant).

## pc1 avant le départ

- Alexis : régler le BIOS pour redémarrer après une coupure de courant (carte Gigabyte Z790 D AX, réglage de retour du courant à passer sur « toujours allumé »), taper son mot de passe pour l'ouverture de session automatique.
- Moi : activer l'ouverture de session automatique, suspendre les mises à jour de Windows pendant le voyage, mettre le Mac dans `clientDevices` (`%LOCALAPPDATA%\Arkadia\remote.json`) et en retirer `pc1`, inscrit seulement pour les essais depuis le navigateur de pc1 (tout compte local de pc1 aurait sinon le rôle client).

## Architecture (choisie le 13/12/2026)

- Un seul cerveau : la fenêtre principale de pc1 garde onglets, projets, `store.json` et automatismes, comme pour le téléphone. Le Mac ferme ou en veille ne change rien sur pc1. Le Mac montre les mêmes onglets que pc1.
- La page du client (`client.html`, nouvelle entrée Vite comme `mobile.html`) est servie par le serveur distant de pc1 : même origine, donc les contrôles d'Origin et `Sec-Fetch-Site` passent, et la page a toujours la version du moteur de pc1. Une retouche de l'interface du client ne demande pas de recompiler l'appli Mac.
- Les composants du bureau (vue chat, terminal, sessions, rappels) gardent leurs appels `invoke`/`listen`. La page installe une cale de `window.__TAURI_INTERNALS__` qui les envoie par le WebSocket.
- Côté pc1, le serveur exécute ces appels comme de vraies commandes Tauri (`Webview::on_message` sur une webview cachée d'étiquette propre, `AppHandle::invoke_key`), avec une liste blanche de commandes et d'événements, réservée aux appareils de `clientDevices` (le téléphone n'y a pas accès). Les événements passent par `listen_any`. Les trames de terminal ne partent que pour les volets affichés sur le Mac, fusionnées à 30 par seconde au plus.
- Les actions du cerveau (ouvrir, fermer un onglet, lancer un bouton, changer de compte, ouvrir un chat, reprendre une session) passent par le chemin `action` existant.
- L'appli Mac est une coquille Tauri qui ouvre la page de pc1 et apporte le natif : Touch ID, notifications, pastille du Dock, raccourcis Cmd, fichiers glissés.
- Modèle repéré sur GitHub : `DraviaVemal/tauri-remote-ui` (AGPL, non utilisé).

## Ordre des lots (environ 12 lots, estimation)

1. Relais sur pc1 : commandes et événements pour `clientDevices`.
2. Page du client : cale `__TAURI_INTERNALS__`, barre latérale tirée de pc1, vue chat.
3. Terminaux, boutons de la barre, ouvrir et fermer un onglet.
4. Notifications et bascule avec l'iPhone (déplacé le 15/12 avec la coquille macOS, étape 8). À trier : une action du Mac qui porte un volet (`runButton`, `promptButton`) le marque piloté par le téléphone (`FOLLOW.phone_action`, `server.rs`).
5. Sessions récentes, rappels, comptes et quota. Fait (15/12).
6. Fichiers envoyés à pc1, images et vidéos. Fait (15/12).
7. Artefacts ouverts sur le Mac. Fait (15/12), avec l’onglet iPhone.
8. Coquille macOS (Touch ID, notifications, Dock, Cmd), compilée sur le Mac par SSH. Fait en partie (15/12) : coquille, Touch ID, notifications, badge du Dock (droit `Badge` demandé), présence, onglet « iPhone » par un relais https du Mac (`mac/sim-https/`). Dictée faite (15/12) : voir « Dictée » plus haut, `useRemoteDictation.ts` pour un onglet de pc1 montré sur le Mac, `voice.rs` tel quel pour les onglets et chats du Mac (dossier `voice-dev` pour une version de débogage). Reste à essayer avec le micro d'Alexis. Pas encore : Chrome.
9. Chrome du Mac : voir « Lot 9 » plus bas (décisions et sous-lots du 15/12).
10. Atelier iPhone : SSH, Xcode, compilations locales.
11. Secours : Claude Code et projets sur le Mac. Choix d'Alexis du 15/12 : leurs sessions se pilotent aussi depuis l'appli Arkadia de l'iPhone, comme celles de pc1. L'écran du Mac se pilote déjà depuis l'iPhone par RustDesk, par Tailscale (fiche des machines, essayé le 15/12).

Les lots 1 à 7 se construisent et se testent sur pc1 (page ouverte dans un navigateur), avant l'arrivée du Mac.

Départ le 4 février 2027 : les 11 lots tiennent avant le départ.

Mac envisagé le 13/12/2026 : MacBook Air 13″ M5 en 24 Go, le calcul restant sur pc1. Vérifier le modèle reçu.

## Lot 9 : Chrome du Mac (grilling du 15/12/2026)

Mesuré le 15/12 (Claude Code 2.1.347, extension 1.0.112, compte Minifashion, sessions SDK lancées de pc1) :
- `set_chrome_browser_hints` (consigne de navigateur par session) : refusé hors d'une session hébergée chez Anthropic.
- `CLAUDE_CHROME_PAIRED_DEVICE_ID` : perd face à `chromeExtension.pairedDeviceId` du `.claude.json` du compte.
- `pairedDeviceId` : lu au premier appel Chrome de la session, pas au lancement. Changé ensuite, la session garde son navigateur. Apparié absent et deux navigateurs connectés : Claude doit demander (AskUserQuestion), aucun repli.
- `selectChromeBrowser` (SDK, chats seulement) et l'outil `select_browser` : basculent la session en cours aussitôt, et réécrivent `pairedDeviceId` du compte au prochain appel.
- Claude Code écrit `.claude.json` sous un verrou, le dossier `.claude.json.lock`, puis fichier temporaire et renommage. Un changement fait dehors n'a pas été écrasé par une session en cours.
- Identifiant d'un navigateur : `bridgeDeviceId` dans `chrome.storage.local` de l'extension (`Local Extension Settings/fcoeoabgfenejglbffodgkkbkcdhcgfn` du profil). `getChromeBrowsers()` du SDK donne `device_id`, `os_platform`, `current`.
- Mac : intégrer la fenêtre d'un autre processus est impossible. Un Chrome à part (son `--user-data-dir`, débogage à distance permis hors du dossier par défaut) lancé avec `--disable-backgrounding-occluded-windows --disable-renderer-backgrounding --disable-background-timer-throttling` dessine écran verrouillé (60 images/s, `captureScreenshot` et screencast OK). Sans ces options : page « hidden », plus d'images. Réduit : plus d'images, même avec. Hors écran : macOS laisse un coin d'environ 40 points visible. Une appli en arrière-plan ne reprend pas le premier plan de façon sûre (activation coopérative, macOS 14+).
- L'extension ne met Chrome devant que lorsqu'elle crée une fenêtre ; le groupe d'une session va dans `getLastFocused` (fenêtre normale existante) sans la mettre devant.

16/12/2026 : décision changée par Alexis : une session de pc1 prend toujours le Chrome de pc1, une session du Mac celui du Mac ; le Chrome de pc1 s'affichera dans l'Arkadia du Mac (lot à venir).

Décisions d'Alexis :
1. Arkadia tient l'appariement de chaque compte, sur chaque machine (changé le 16/12) : sur pc1, le profil Chrome de pc1 du compte, Alexis devant le Mac ou non ; sur le Mac, le profil du compte dans le Chrome de Claude du Mac, écrit par le Mac lui-même. Toutes les sessions qui n'ont pas encore touché Chrome suivent, tâches hors d'Arkadia comprises. Écrit sous le verrou de Claude Code, jamais par le Lab.
2. Chat déjà engagé : il bascule (`selectChromeBrowser`) à son prochain appel Chrome s'il n'a pas touché Chrome depuis 2 min. Depuis le 16/12, un chat de pc1 resté sur le Chrome du Mac devrait revenir ainsi sur celui de pc1 (pas encore essayé).
3. Terminal déjà engagé : il garde son Chrome jusqu'à la fin de la session.
4. Compte principal : profil dédié « rotoloalexis@ (claude) » sur le Mac aussi. Alexis déconnecte l'extension de ses profils perso du Mac (« Alexis », « Profile 1 »), sinon deux Chrome du Mac sur un compte.
5. Premier besoin d'un compte sans profil sur le Mac, pour une session du Mac seulement (16/12) : l'Arkadia du Mac crée le profil, l'ouvre sur la page de l'extension et notifie Alexis sur le Mac (`mac_chrome/session.rs`). Une session de pc1 ne demande plus rien au Mac. Tant que le profil n'a pas d'identifiant de navigateur (extension pas encore connectée), aucun appariement n'est écrit : la première session du Mac prend ce que `pairedDeviceId` contient déjà, ou Claude demande lequel prendre si deux navigateurs du compte sont connectés ; la requête suivante apparie.
6. Profil du Mac arrêté : démarré en arrière-plan à la demande, la session attend l'extension, puis il reste ouvert.
7. Chrome du Mac montré dans Arkadia : un Chrome réservé à Claude, caché, jamais devant ; l'onglet « Chrome » du panneau du Mac montre sa page en direct (screencast), barre d'onglets et d'adresse dessinée par Arkadia, clics, molette et clavier transmis. Bouton « Voir la vraie fenêtre » pour ce que l'image ne montre pas (bulles, choix de fichier, installation et connexion de l'extension).
8. La pilule « Chrome » sous la saisie du chat devient « Chrome du Mac ».

Essai devant le Mac (15/12, 12 h 15-12 h 30, Alexis présent, Chrome 159, macOS 27.2) : le Chrome de Claude vit dans `~/Library/Application Support/Arkadia/Chrome` (profil « Profile 1 » nommé « Minifashion », extension installée et connectée par Alexis, `bridgeDeviceId` f583e94f lu par CDP dans le service worker de l'extension).
- Lancé avec une fenêtre (`open -g` compris) : il passe devant au démarrage. Lancé avec `--no-startup-window` : il reste derrière, l'extension se connecte sans fenêtre, et reste connectée quand sa dernière fenêtre se ferme.
- Claude crée son premier onglet dans ce Chrome sans fenêtre : la fenêtre naît sans passer devant. Onglet, navigation, capture, fermeture dans une fenêtre existante : Arkadia reste devant (premier plan relevé toutes les 100 ms par `lsappinfo`).
- `--headless=new` : l'extension se charge, garde sa connexion à claude.ai, mais ne rejoint jamais le relais (plus de 2 min). Écarté.
- Frappe par CDP (`Input.insertText`, `dispatchKeyEvent`) : accents, guillemets français, émoji, Entrée arrivent justes.
- Un Chrome perso sans fenêtre décharge ses profils : son extension se déconnecte.

Mesuré ensuite par ssh (15/12, 13 h) :
- Relancer le binaire de Chrome avec le même `--user-data-dir`, un autre `--profile-directory` et `--no-startup-window` charge ce profil dans le Chrome en cours, sans fenêtre (« Ouverture dans une session de navigateur existante »). Relancer un profil déjà chargé ne fait rien.
- Un dossier de profil neuf dont le fichier `Preferences` porte `{"profile":{"name": …}}` avant son premier chargement prend ce nom.
- `chrome.storage.local` de l'extension connectée porte `accountUuid`, égal au `oauthAccount.accountUuid` du `.claude.json` du compte, à côté de `bridgeDeviceId` : le Mac dit quel compte est connecté dans quel profil sans connaître les emails. Profil sans `accountUuid` : extension absente ou pas connectée.
- Dans le service worker de l'extension (CDP `Runtime.evaluate`) : `chrome.debugger.getTargets()` donne pour chaque onglet son `tabId` et l'identifiant de sa cible CDP ; `chrome.tabs.update(id, {active:true})` et `chrome.windows.update(id, {width, height})` agissent sans donner le focus à la fenêtre (`focused` reste faux). `chrome.windows.create({focused:false})` aussi.
- Screencast (`Page.startScreencast`, jpeg 70) : un onglet caché n'envoie aucune image, l'onglet actif d'une fenêtre sans focus en envoie (une image par changement, environ 110 à 135 Ko à 700 px de large). Le rendre actif suffit.

Lot 9d-9e (choix d'Alexis du 15/12 : maquette A, « comme Chrome ») : dans l'onglet « Chrome » du panneau du Mac, rangée d'onglets façon Chrome (icône, titre, croix), barre avec Précédent, Suivant, Recharger, adresse et bouton « Voir la vraie fenêtre », puis l'image en direct. Maquette : `.screenshots/onglet-chrome-du-mac-a_v1.png`.
- Le Mac pilote son Chrome de Claude par CDP sur 127.0.0.1:9333 : profil retrouvé par le `bridgeDeviceId` de son service worker, onglets et fenêtres par les API `chrome.*` évaluées dans ce service worker (jamais `Target.activateTarget` ni `Page.bringToFront`, qui donnent le focus), image et saisie par la cible CDP de l'onglet. La fenêtre de l'onglet montré prend la taille du panneau.
- Seul « Voir la vraie fenêtre » met Chrome devant.
- Changé le 16/12 : pc1 n'ouvre plus d'onglet « Chrome » du Mac pour une session de pc1, qui navigue dans le Chrome de pc1. L'onglet « Chrome » du Mac est celui des sessions du Mac, sur le Mac (et leur relais sur pc1). Montrer le Chrome de pc1 dans l'Arkadia du Mac est un lot à venir.

Sous-lots : 9a appariement et routage sur pc1 ; 9b chats (bascule) et pilule ; essai avec Alexis devant le Mac (Chrome sans fenêtre ou caché derrière, frappe, moments où l'extension le mettrait devant) ; 9c Chrome de Claude sur le Mac (lancement, profils, notification ; identifiants remontés à pc1 supprimés le 16/12) ; 9d-9e image en direct et saisie ; essai final avec Alexis.

Appli unifiée (15/12, soir) : moteur dans `src-tauri/src/mac_chrome/`, onglet « Chrome » du panneau du Mac fait pour les sessions du Mac (`mac-chrome-view.tsx`, partagé avec le client léger), marqué par le `chrome_browser` du chat ; `chrome_view_prepare` y répond « mac » sans fenêtre. Sessions du Mac (15/12, nuit) : avant un appel Chrome d'un chat ou d'un terminal du Mac, `chrome_view_prepare` (`mac_chrome/session.rs`) démarre en arrière-plan le profil du compte (`--no-startup-window`, attente du service worker de l'extension, 15 s au plus), ou crée le profil absent avec sa fenêtre de connexion (jamais si un profil n'a pu être lu), et répond avec son navigateur : l'onglet « Chrome » du terminal s'ouvre dessus. Hook des terminaux du Mac : `~/.claude/hooks/chrome-panel-mac.mjs` (node, à copier sur le Mac et à déclarer dans son `settings.json`, PreToolUse `mcp__claude-in-chrome__.*`, délai 50 s). Cmd+F dans l'onglet ouvre une recherche de la vue (`window.find` dans la page), plus celle du chat. Constat : aucun compte du Mac n'a de `pairedDeviceId` ; un terminal du Mac qui voit aussi le Chrome de pc1 du même compte demande lequel prendre. Réglé le 16/12 : le Mac apparie lui-même ses comptes (voir plus bas).
Appariement du Mac (16/12, pas encore essayé en vrai) : le lien pair n'envoie plus rien pour Chrome (supprimés le 16/12 : rapport des profils `chrome_mac_report`, demande de profil `chrome-mac-setup-link`, appariement `chrome-pairing-link`, présence du Mac pour Chrome). Le Mac apparie ses comptes lui-même : au démarrage (`chrome_pairing::pair_own_accounts`) et avant de répondre à une session du Mac (`pair_own_account`, appelé par `mac_chrome::session::prepare`), seulement quand l'identifiant du navigateur du profil est connu. Sur pc1, quand le navigateur de pc1 d'un compte est inconnu, rien n'est écrit : la passe suivante l'apparie dès qu'il est connu.
- À essayer à l'installation (revu le 16/12) : `pairedDeviceId` de chaque compte égal au `bridgeDeviceId` de son profil du Mac dans le `.claude.json` du Mac, à celui de son profil de pc1 dans le `.claude.json` de pc1, Alexis devant le Mac ou non ; un terminal du Mac ne demande plus quel navigateur prendre.

Reste : sessions du Mac hors d'Arkadia (le hook ne demande que pour un volet).

## Lot 10 : Chrome de pc1 filmé dans l'Arkadia du Mac (choix d'Alexis du 17/12/2026)

Choix sur visuel : « Filmer l'écran de pc1 » (écarté : une extension Arkadia dans les profils, sans la liste des mots de passe ni les menus, avec le bandeau de débogage) ; l'onglet s'ouvre tout seul dès qu'une session de pc1 se sert de Chrome. Raison d'Alexis : le Chrome de pc1 porte ses mots de passe et ses sessions ouvertes.

Faits mesurés le 16/12 : `PrintWindow` rend une fenêtre Chrome garée hors écran (barre d'onglets comprise). pc1 ne se verrouille jamais seul (ni écran de veille sécurisé, ni veille, ni délai d'inactivité). Chrome 136+ refuse le débogage à distance sur le dossier de données par défaut ; le réglage de chrome://inspect redemande l'accord sur pc1. Une capture de fenêtre ne contient pas les menus, listes déroulantes ni la liste des mots de passe (fenêtres à part) : on filme donc la zone de l'écran.

Mesuré le 17/12 : un `SendInput` d'un déplacement nul remet `GetLastInputInfo` à jour : la pause se détecte par crochets bas niveau avec les drapeaux « injecté », pas par l'horodatage (`win::user_caused` de `chrome_view.rs` s'y fie, il ne décide jamais pour la fenêtre réservée).

Fonctionnement :
- Le Mac ouvre un onglet « Chrome de pc1 » dans son panneau quand pc1 annonce la fenêtre Chrome d'une session de pc1 (`chrome-mirror-ready`, `chrome-mirror-gone` : copies pour le lien de `chrome-ready` et `chrome-closed`).
- Vue affichée sur le Mac, et seulement alors : le Mac demande `chrome_mirror_open {paneId, width, height}` (taille CSS de la vue), redemandé toutes les 10 s tant qu'elle reste affichée. Sans nouvelle demande pendant 30 s, pc1 arrête. Vue cachée : `chrome_mirror_close`.
- pc1 refuse si Alexis n'est pas devant le Mac (présence de `remote/mac.rs`), si sa session Windows est verrouillée, ou si le volet n'a pas de fenêtre Chrome. Un seul miroir à la fois : en filmer un ferme l'autre ; un `open` qui répond d'emblée `paused-local` (volet déjà en pause, ou saisie physique sur pc1 il y a moins de 30 s) ne le ferme pas : l'autre continue jusqu'à son `chrome_mirror_close`. Exception : une saisie physique vue pendant que l'autre filmait le ferme, et le nouveau répond `paused-local`.
- pc1 pose la fenêtre au premier plan de son écran principal (coin bas droit de la zone de travail, toujours devant, sans propriétaire), à la taille demandée × son échelle d'affichage. Chrome garde ses menus, listes et liste des mots de passe dans la zone de travail : ils s'ouvrent vers le haut ou la gauche, dans le rectangle filmé. `chrome_view` la réserve : ni rangement, ni garage, ni premier plan rendu, ni remise en place tant qu'elle est filmée. À la fin, elle retourne au volet ou au garage.
- pc1 filme le rectangle de la fenêtre à l'écran (GDI, comme `artifact_snip.rs`), au plus 15 images/s, seulement quand l'image change, en JPEG base64 : événement `chrome-mirror-frame {paneId, data, width, height}`. Le relais ne garde que la dernière image par volet, comme `terminal-render`.
- Saisie : `chrome_mirror_input {paneId, input}` ; coordonnées en fractions (0 à 1) de l'image. pc1 rejoue par `SendInput` (souris absolue, molette, touches, texte en Unicode). Cmd du Mac devient Ctrl. Coller (Cmd+V) tape le texte du presse-papiers du Mac. Les clics sur les boutons réduire, agrandir, fermer de la fenêtre sont ignorés, et la vue les masque.
- Un clic ou un tour de molette n'est rejoué que sur la fenêtre filmée, une fenêtre qu'elle possède (menu, liste, liste des mots de passe) ou une fenêtre surgissante de Chrome sans propriétaire ni barre de titre (`belongs_to_filmed`) : tous les profils de Chrome tournent dans un seul processus, et le clic tombait dans le Chrome personnel d'Alexis (mesuré le 17/12). Un clic refusé n'est pas envoyé, noté une fois par salve dans le journal.
- Le 17/12, le Mac a vu le Chrome personnel d'Alexis devant la fenêtre filmée (cause non trouvée). Toutes les 500 ms, pc1 regarde la fenêtre au centre du rectangle filmé : couverte, elle repasse devant tout, sans activation ; le journal note une fois par épisode le programme et la classe qui la couvraient (jamais le titre), si elle était encore « toujours devant », puis son retour.
- Quelqu'un touche pc1 (saisie physique, pas la nôtre) : pause, la fenêtre rend sa place, état `chrome-mirror-state {paneId, state: "paused-local"}`. Le Mac affiche la pause avec « Reprendre la main » (`chrome_mirror_resume`). La pause tient par volet malgré un `chrome_mirror_close` : `resume` la lève, et elle s'oublie si la fenêtre du volet s'est fermée ou a changé depuis (le prochain `open` suit alors son cours normal, garde des 30 s comprise). Quelqu'un vu sur pc1 juste avant que le miroir d'un autre volet ait pu se mettre en pause met aussi en pause le volet qu'on ouvre. Un premier `open` moins de 30 s après une saisie physique sur pc1 (`GetLastInputInfo`, hors écho de nos injections) démarre aussi en pause.
- États envoyés au Mac par `chrome-mirror-state` : `live`, `paused-local`, `closed`, et les refus (`no-window`, `mac-absent`, `locked`, `hooks` : crochets de pc1 non posés, rien n'est filmé).

Réserve (`chrome_view.rs`, lot A1) : `pane_window(app, paneId)` donne la fenêtre vivante du volet, `reserve(app, paneId)` la réserve (une à la fois, sans propriétaire, toujours devant, sans cache des boutons, retirée du volet, pas posée), `unreserve(app)` la rend au volet ou au garage, `reserved_window()` la lit ; une fenêtre réservée fermée libère la réserve.
Événements pour tous (`app.emit`) : `chrome-mirror-ready {paneId}` avec `chrome-ready`, `chrome-mirror-gone {paneId}` avec `chrome-closed` et à la fermeture du volet ; présence lue par `remote::mac::present_now()`.

Moteur de pc1 (`chrome_mirror.rs`, lot A2) : fait, testé sur ses seules fonctions pures (coordonnées, touches, zone des boutons, taille, garde de la saisie). Verrouillage lu par le bureau d'entrée (`OpenInputDesktop`, nom autre que « Default » ou refus d'ouverture : verrouillé). Un `open` d'un volet en pause ne reprend pas : seul `resume` le fait. Un saut de ligne collé est tapé Maj+Entrée ; une lettre vient de `key` (raccourcis justes sur un clavier AZERTY), le reste de `code`.
À essayer devant le Mac : pose et taille à l'échelle de pc1 (Chrome se redimensionne-t-il en changeant d'écran ?), débit et netteté des images, clic, double clic, molette d'un trapèze, raccourcis Cmd, texte accentué et emoji, listes déroulantes et liste des mots de passe, pause dès qu'on touche pc1, puis « Reprendre la main ».

Lots : A moteur de pc1 (`chrome_mirror.rs`, réserve dans `chrome_view.rs`, présence lisible) ; B lien (commandes et événements dans les listes blanches, voie des images) ; C vue du Mac (onglet, image, saisie, pause) ; puis essai avec Alexis devant le Mac.

Lot C fait le 17/12 : onglet « Chrome de pc1 » du panneau du Mac (`usePc1ChromeTabs.ts`, `pc1-chrome-view.tsx`, `pc1-chrome-screen.tsx`, `usePc1ChromeView.ts`, `pc1ChromeView.ts`), ajouté sans venir devant pour les fenêtres déjà ouvertes au branchement du lien (instantané de pc1). Aperçu sans l'appli : `npx vite`, puis http://localhost:1420/pc1-chrome-preview.html (grille, ou `?v=live|connecting|paused|locked|no-window|unreachable`).
Copier dans la vue (Cmd+C, Cmd+X, « Copier » du clic droit de Chrome) remplit le presse-papiers du Mac (fait le 17/12, pas encore essayé devant le Mac) : pc1 envoie `chrome-mirror-clipboard {paneId, text}` quand son presse-papiers change moins de 1 s après un Cmd+C, un Cmd+X ou un clic gauche relâché du Mac, la fenêtre filmée (ou un de ses menus) au premier plan, personne sur pc1, la copie venant du processus de Chrome, du texte de 1 Mo au plus. Rien d'autre ne quitte le presse-papiers de pc1, ni à l'ouverture ni à la reprise ; le journal note un refus et sa raison (une fois de suite par raison), jamais le texte, ni la taille de la copie d'un autre programme, dont les données ne sont pas lues. Limite : tous les profils de Chrome partagent un processus, donc une écriture d'une autre fenêtre de Chrome dans cette seconde (page pilotée par CDP, extension) partirait aussi. Décision pure : `copy_for_mac` (`chrome_mirror.rs`).
Globe sur un volet de pc1 (fait le 17/12, pas encore essayé devant le Mac), et la pastille « Chrome » d'un chat avec lui : l'onglet « Chrome de pc1 » à l'écran s'en va ; fenêtre déjà annoncée par pc1, l'onglet vient devant ; sinon il vient devant tout de suite (« Pas encore de fenêtre Chrome pour cette session ») et le Mac demande `chrome_mirror_window {paneId}`. pc1 ouvre une fenêtre vide du compte du volet, garée, sans prendre son panneau ni son premier plan, et l'annonce (`chrome-mirror-ready`) : l'onglet la filme aussitôt. Refus (pc1 absent, volet inconnu) : un message, et l'onglet repart. Décision pure : `pc1GlobeAction` (`artifactTabs.ts`). Une fenêtre que pc1 n'arrive pas à ouvrir (aucun profil Chrome pour le compte) n'est dite que dans le journal de pc1 : l'onglet garde son message.

## Égalité pc1 / Mac (demande d'Alexis du 17/12/2026, au soir)

Alexis a vu un drapeau 🏁 sur pc1 et un badge vert sur le Mac pour la même session : « il faut vraiment que ce soit tout pareil, et chaque ajout fait sur PC doit arriver sur le Mac ». Règle durable : `CLAUDE.md` du dépôt, puce « pc1 et le Mac à égalité » de `REVIEW.md`, test `src/lib/macParity.test.ts` avec `docs/mac-parity.json`.

Inventaire du 17/12 (3 audits en lecture seule) rangé en lots :
- Fait le 17/12 : badge entier dans l'instantané (🏁, anneau rouge, infobulle) ; lot 1, onglets de l'autre machine (pastille du compte, cloche, chemin du projet, ordre « Actifs », réapparition d'un onglet masqué, barre de boutons d'un terminal Claude, boutons du rail).
- Fait le 18/12 : lot 6 (le Mac lui-même), lot 4a (boutons de la barre et veille des chats communs), lot 4b (projets et espaces communs), lot 5 (notifications et dictée), lot 7 (onglet X / Reddit du Mac), lot 2 sauf deux points, lot 3a (images et vidéos d'un chat de l'autre machine, chemins de l'autre machine).
- Fait le 18/12 aussi : copier et chercher dans un terminal de l'autre machine (lot 2, dernier point), lots 3b-1, 3b-2 et 3b-3 (fichiers de cette machine envoyés à l'autre, tout fichier ordinaire).
- Essayés le 18/12 (Cua Driver sur les deux Arkadia installés), du Mac vers pc1 : image d'un chat (vignette, agrandissement), Option+V d'une capture, bouton de la barre et « + », scinder et fermer un volet, frappe et Ctrl+C. De pc1 vers le Mac : frappe, Ctrl+F (recherche du terminal), Alt+V d'une capture, « + » et « ccd » (chat démarré seul), scinder et fermer un volet.
- Défauts trouvés et corrigés le 18/12 : un chat demandé par l'autre machine restait sur « Conversation arrêtée » ; un onglet de simples shells rouvert seul au lancement (`paneReattach.ts`, pc1 et Mac) ; le shell d'un volet ou onglet fermé continuait de tourner sur le Mac (`end_child`, `terminal.rs`) ; un fichier glissé sur un terminal du Mac tombait à côté (`dropPoint`, `platform.ts` : wry donne déjà des points sur le Mac) ; Cmd+F muet sur le Mac, qui avait l'ancien rendu HTML (« Renderer GPU » coché).
- Essayés par Alexis le 18/12, tout marche : Cmd+F dans un terminal du Mac, PDF glissé sur un terminal du Mac, « Insérer des fichiers » › « Photos » sur la photothèque iCloud du Mac.
- Corrigé le 18/12 au soir, terminal de l'autre machine : le chemin sous la souris est cherché sur la machine qui tient le volet (`resolve_path_in_pane`, `pasted_image_path` sur le lien pair), un clic ouvre une image ou une vidéo dans la lightbox, un autre fichier dit où il est ; Ctrl+V (Cmd+V sur le Mac) sans texte et Ctrl+V seul sur le Mac envoient l'image du presse-papiers comme Alt+V. Le survol d'un chemin ne touche plus jamais un partage réseau (`media::local_file`, `\\wsl$` compris). Essayé par Alexis le 19/12 dans les deux sens, tout marche.
- Essayés le 19/12 du Mac vers pc1 (Cua Driver, Mac déverrouillé ; pc1 caché par un jeu, donc sans essai dans ce sens-là) : « ccd » vers pc1, image et vidéo d'un chat de pc1 (vignette, lightbox), `/rewind` et `/resume`, chat passé en terminal, photo de la photothèque insérée dans un chat et dans un terminal de pc1 (chemin numéroté sur pc1). Corrigés le même jour : vidéo de plus de 100 Mo dite « illisible » au lieu de « trop lourde », aperçus vidéo noirs sous WKWebView (`requestVideoFrameCallback`), « Suivante » muet devant une vidéo illisible, `/rewind` au premier message bloqué sur « Reprise de la conversation… » et rouvert par « Terminal ». Un `/rewind` plus loin grise « Terminal » jusqu'au message suivant (la CLI ne sait pas reprendre à un point ; choix d'Alexis du 19/12), pas encore essayé sur les machines. Un clic droit dans un terminal colle le presse-papiers de la machine où l'on clique.
- Reste à essayer : Cmd+C dans un terminal du Mac, copie d'une sélection (glisser) dans un terminal de l'autre machine, séparation glissée, rappels lancés sur l'autre machine, dossier et fichier de plus de 200 Mo envoyés, lien coupé pendant un envoi.

Choix d'Alexis (17/12) :
- Gros morceaux : seul l'onglet X / Reddit est porté. Restent sur pc1 seul : son de Chrome coupé pendant la dictée, image Twitch qui suit Arkadia, Chrome du Mac filmé sur pc1.
- Capture d'une zone d'artefact abandonnée sur le Mac (bouton caché). Photos récentes : remplacé le 18/12, le Mac montre sa photothèque iCloud dans le même sélecteur que pc1 (PhotoKit, `mac_photos.rs` ; accès demandé une fois, une photo restée sur iCloud se télécharge quand on la choisit). Popup du Mac laissée telle quelle.
- Projets et espaces : une liste commune, chaque machine avec ses dossiers (remplace « chaque machine garde sa liste » du 15/12).
- Boutons de la barre et de la barre de prompt : communs aux deux machines.

Lot 5, notifications et dictée dans les deux sens (17/12) : fait, pas encore essayé sur les machines. pc1 dit au Mac si Alexis est à pc1 (`pc1Presence`, `remote/pc1_presence.rs` : session ouverte, clavier ou souris depuis moins de 10 min, rejeux du Chrome filmé exclus). Mac absent et Alexis à pc1, une fin ou question d'un volet du Mac part à pc1 (`peerNotify`, `remote/pc1.rs`), montrée comme une locale avec le logo du Mac (son, toast, pastille de la barre des tâches, un clic ouvre l'onglet du Mac) ; le Mac ne se tait que sur la réponse `notified` de pc1, attendue 3 s, et garde son badge du Dock. Dictée : sur pc1, Espace maintenu ou le micro du rail sur un onglet du Mac fait écouter le Claude Code caché de pc1, et le texte s'écrit dans l'invite du Mac par le lien (`dictatesHere`, badge « Micro de pc1 »). Reste à essayer : une fin d'un onglet du Mac, Mac verrouillé et Alexis à pc1 (toast sur pc1, Mac muet), puis Alexis absent de pc1 depuis 10 min (le Mac sonne) ; une dictée sur pc1 dans un onglet du Mac.

Lot 5 bis, Alexis aux deux machines (17/12) : une machine compte s'il l'a touchée (clavier, souris, trackpad) depuis moins de 10 min, session ouverte ; les deux comptent, la dernière touchée sonne ; aucune, chacune sonne les siennes (`remote/touch.rs`, `idle` ajouté à `presence` et `pc1Presence`, mesuré sur le Mac par `CGEventSourceSecondsSinceLastEventType`). Reste à essayer : Alexis tape sur pc1, Mac ouvert à côté, une fin d'un onglet de pc1 sonne sur pc1 et pas sur le Mac ; puis il touche le Mac, la suivante sonne sur le Mac.

Lot 7, onglet X / Reddit (17/12) : fait côté Arkadia. OpenCLI 2.0.3 est installé sur le Mac (`/opt/homebrew/bin/opencli`, ses scripts d'installation, complétion du shell et tri des adaptateurs, ne servent pas). Son profil est `OpenCLI` dans le Chrome de Claude du Mac (`mac_chrome/opencli.rs`), filmé dans l'onglet comme le Chrome de Claude. Le hook `opencli-panel.mjs` vise la boîte du Mac, `opencli-ready.sh` démarre ce profil quand aucune Arkadia ne répond. Reste à Alexis : `opencli-ready.sh --setup` sur le Mac, installer l'extension OpenCLI dans la fenêtre ouverte, se connecter à X et Reddit.

Lot 2, agir sur un onglet de l'autre machine (18/12) : fait, pas encore essayé sur les machines. Chaque action passe par le lien pair (`peer_link::ACTIONS`, reconstruites champ par champ des deux côtés) et la machine qui tient l'onglet l'exécute avec ses propres fonctions (`handleRemoteAction`) : chat ↔ terminal, verrou du compte, compte de l'onglet (menu de l'onglet, refusé sans conversation Claude), scinder et fermer un volet (menu du volet), glisser une séparation (ratio envoyé au relâché), `/resume` (« en entier » d'une passation compris), `/rewind`, `/mcp`. « Ouvrir dans le navigateur » d'un visuel s'ouvre sur la machine où Alexis a cliqué. Reste à essayer, depuis pc1 sur un onglet du Mac puis l'inverse : chacune de ces actions, et une séparation glissée qui garde sa place jusqu'à l'instantané suivant. Ouvreurs d'onglet et interrupteur (18/12, pas encore essayé sur les machines) : un bouton de la barre et « Lancer » ou « Tout lancer » d'un rappel suivent l'interrupteur comme « + » (`newTabPlace`) ; vers l'autre machine, la demande ne porte que l'id du bouton (`runButton`) ou des rappels (`reminderLaunch`), et l'autre machine lance son propre bouton ou rappel. Restent sur la machine où l'on clique : « Reprendre » des sessions récentes (transcription locale), connexion d'un compte, `--tab-add`, `--chat-add` et `/w` (chemins de cette machine), et le téléphone (ses onglets s'ouvrent sur pc1). Un bouton dont l'outil manque sur la machine choisie (`agy`, `qwen`, `eas` sur le Mac) ouvre encore un onglet qui échoue.

Lot 3a, images et vidéos d'un chat de l'autre machine (18/12) : fait, pas encore essayé sur les machines. Dans un volet de l'autre machine, les chemins sont reconnus selon sa plateforme (`C:\…` pour pc1, `/Users/…` pour le Mac) et les octets sont lus là-bas par la commande pair `peer_media_read` (`media.rs`, `remote/peer_link.rs`), un morceau à la fois, puis gardés en blob dans la page (`src/lib/peerMedia.ts`) : vignettes, lightbox et aperçu au survol. Plafonds : image 25 Mio, vidéo 100 Mio lue en entier, morceaux de 1 Mio, vignette d'une vidéo distante jusqu'à 16 Mio (au-delà, une vignette vide, la vidéo se lit quand même). Refus côté propriétaire : appelant autre que le pair, chemin non local ou lien qui sort du dossier, extension hors image ou vidéo, SVG compris (un document). Un autre fichier ne s'ouvre que sur sa machine : le clic dit « Ce fichier est sur pc1. » ou « Ce fichier est sur le Mac. » (chemin en code, pastille de fichier sans `path_exists`, carte de pièce jointe, carte de modification). Le lot 3b (plus bas) a repris le fichier glissé, le Finder ou le sélecteur et Alt+V. Reste à essayer, depuis pc1 sur un chat du Mac puis l'inverse : une image, une vidéo courte et une longue, un fichier trop gros, un clic sur un fichier non média.

Lot 3b-1, transport d'un fichier vers l'autre machine (18/12) : fait, pas encore branché dans les écrans ni essayé sur les machines. La commande pair `peer_upload` (`remote/upload.rs`, contrôlée par `peer_link::check_upload` dans les deux sens) écrit le fichier par morceaux de 1 Mio dans le dossier d'envoi de la machine qui tient le volet (`answer-images/mac` sur pc1, `answer-images/pc1` sur le Mac, lus par les chats sans demande) et rend son chemin là-bas ; côté page, `sendFileToPeer` (`src/lib/peerUpload.ts`) envoie un fichier à la fois. Branché par le lot 3b-2, ci-dessous.

Lot 3b-2, fichiers de cette machine mis dans un volet de l'autre (18/12) : fait, pas encore essayé sur les machines. Le refus « Ce fichier est sur le Mac, et cet onglet tourne sur pc1 » (`PaneInputRail.tsx`) est parti : le fichier est envoyé à la machine qui tient le volet (`sendToPaneOwner.ts`, qui prend `sendFileToPeer`) et c'est son chemin là-bas qui est inséré. Endroits : fichier glissé sur un terminal ou un chat (`App.tsx`), bouton « insérer des fichiers » et fichiers récents d'un terminal (`PaneInputRail.tsx`, Finder compris), fichiers récents d'un chat (`useDraftFilePicker`, `chat-rail-actions.tsx`), chemins collés en texte dans un chat (`usePastedPaths`), Alt+V sur un terminal (`useRemoteImagePaste`, dans `terminal-leaf.tsx`) et la capture d'un artefact collée par Alt+V (`pasteSnipInClaude`) : l'image du presse-papiers de cette machine part, lue par le natif en PNG (`clipboard_image_png`, `media.rs`, fenêtre principale seule : la page ne lit pas une image du presse-papiers sous WKWebView sans clic), son chemin là-bas est tapé au lieu de `ESC v`, et sans image sur le presse-papiers la touche repart par le chemin normal du terminal. Alt+V et l'espace maintenu tapés dans la boîte de recherche d'un terminal restent à la boîte. Le chemin est tapé dans le volet visé même si Alexis est passé ailleurs pendant l'envoi ; le clavier ne revient au volet que s'il est encore le volet actif et que le focus n'est pas ailleurs (`refocusPaneElement`, `paneFocus.ts`). Un nom que le shell du volet ne peut pas prendre (caractère de contrôle) est signalé « Chemin non saisi dans le terminal (caractère spécial) : … ». Le chemin suit la plateforme du volet (`paneShell`, `peerFiles.ts` : `pwsh` pour un volet de pc1, `posix` pour un volet du Mac ; un nom avec `!` reste entre apostrophes, que zsh n'expanse pas). Dans un chat de l'autre machine, la carte de la pièce jointe porte le chemin là-bas et se lit par le lien pair, dans le champ comme une fois envoyée. Pendant l'envoi : « Envoi vers le Mac… » ou « Envoi vers pc1… », puis rien ; refus : « Fichier trop lourd pour passer d'une machine à l'autre (plus de 200 Mo). », « Le Mac n'est pas joignable. » / « pc1 n'est pas joignable. », « Envoi refusé par le Mac. » / « par pc1. ». Plusieurs fichiers partent l'un après l'autre, leurs chemins sont insérés ensemble à la fin dans l'ordre, ceux qui échouent sont nommés (un toast par sorte de refus) ; le lien tombé, le reste n'est pas tenté. Un volet fermé pendant l'envoi ne reçoit rien (`isRemote` revérifié). Lecture (lot 3b-3) : tout fichier ordinaire part (PDF, archive, HEIC compris), lu par la commande locale `local_file_part` (`media.rs`, fenêtre principale seule, dans aucune liste du lien pair, du client léger ni du téléphone ; chemin local résolu comme `peer_file`, plafond de 200 Mio revérifié à chaque morceau de 1 Mio) en octets bruts (la taille du fichier sur 8 octets en tête, puis le morceau), chaque morceau envoyé aussitôt par `peer_upload` avant de lire le suivant (`localFileParts`, `src/lib/localFile.ts` ; `sendFileToPeer` prend un `Blob` ou cette source de morceaux) : jamais le fichier entier en mémoire ; un dossier répond « Un dossier ne passe pas d'une machine à l'autre. ». Ctrl+V ou Cmd+V d'une image dans un chat de l'autre machine n'est pas changé : l'image part déjà dans le message (base64), sans fichier. Ctrl+V d'une image dans un terminal de l'autre machine ne fait toujours rien (le presse-papiers est lu en texte). Reste à essayer, depuis pc1 sur un volet du Mac puis l'inverse : une capture glissée, un fichier choisi, une vidéo, un PDF, un dossier, Alt+V avec une capture copiée par l'outil de capture du système, un fichier de plus de 200 Mo, le lien coupé en route.

Lot 4b, liste de projets et espaces commune (18/12) : `src/lib/sharedProjects.ts`, `useSharedProjects.ts`. Chaque machine met dans son instantané (`sharedProjects`) toute sa liste, la date du dernier changement de chaque projet et de chaque espace, et les pierres tombales des supprimés ; par projet et par espace, le plus récent gagne. Communs : existence, nom, couleur, ordre, espace, place parmi les espaces ; nom, icône et ordre d'un espace. Par machine : le dossier (vide : le projet vit sur l'autre machine, ses onglets s'y ouvrent, logo de l'autre machine comme avant), l'ordre « Actifs », le repli d'un espace. Un projet reçu prend le dossier de la règle de l'import (`Desktop\X` = `~/Projets/X`, et retour) s'il existe, cherché une fois par session. Une suppression reçue ne ferme rien : un projet qui a encore des onglets ici (ouverts, en cours d'ouverture ou dans la session à restaurer) reste à sa place jusqu'à ce que plus rien ne le tienne, puis part. Une entrée illisible (couleur tapée à la main) est laissée seule de côté, jamais toute la liste. Une version de débogage (`scripts/mac-check.sh run`, liée au vrai pc1 par `peer-link.dev.json`) et une version installée n'échangent jamais leurs listes (`fromSameBuild`, commande `debug_build`). Premier échange : les identifiants des deux listes sont déjà les mêmes (import du 15/12) ; union, pc1 gagne sur ce qui n'est pas daté (date 1 posée sur pc1). Le Mac reçoit les 9 projets de pc1 sans dossier sur le Mac (KalorApp, Remotion, VL-Driver-Dispatch, IA Locale, Hacking, Revenus passifs, Motion v2, Diablo-like-Brotolo, Achat revente), à leur place de pc1 ; pc1 reçoit `arkadia-port-check`, sans dossier sur pc1.

---

# Annexe : inventaire du portage complet (écarté le 13/12/2026)

Inventaire fait en lecture seule, sans compilation macOS, au commit `1d3a162`. Page montrée à Alexis : https://claude.ai/artifact/VVR9G3UhnQ1WHi4ZtoG6BY. Utile si le mode client doit un jour laisser place à un vrai portage, et pour les pièges macOS communs (chemins, raccourcis, barre de titre, CSP, signature).

## Chiffres

- Total estimé : 30 à 45 lots (un lot = une séance de constructeur avec relecture). Environ 20 pour un Arkadia utilisable au quotidien (étapes 1 et 2).
- Code Rust : 21 fichiers sur 56 appellent Win32 (environ 18 700 lignes dans ces fichiers). Seule dépendance propre à Windows : `windows` 0.61, déjà sous `[target.'cfg(windows)']`.
- Maintenance ensuite : 70 commits sur 303 en 90 jours touchent un module Win32 (hors `lib.rs`), soit 1 sur 4 à faire deux fois.
- Claude Code tourne nativement sur macOS dès le premier jour : le portage peut se faire depuis le Mac lui-même.

## Moteur Rust (`src-tauri/`)

Beaucoup de modules ont déjà des branches `cfg(not(windows))` vides : le travail consiste surtout à les remplir.

| Fichier | Fonction | Chemin macOS | Verdict, effort |
|---|---|---|---|
| `chrome_view.rs` | Fenêtre Chrome réelle posée sur le volet artefact (fenêtre possédée par main via `GWLP_HWNDPARENT`, hooks WinEvent, parking hors écran) | Impossible tel quel : macOS interdit d'intégrer la fenêtre d'un autre processus. Version minimale : Chrome dans sa fenêtre, lancé avec `--profile-directory`. Version côte à côte : Arkadia et Chrome redimensionnés par l'API Accessibilité (permission requise) | Perte, S-M (minimale), L (côte à côte) |
| `chrome_profile.rs` | Ouvrir le profil lié au compte | Binaire dans `/Applications/Google Chrome.app/Contents/MacOS/`, `Local State` sous `~/Library/Application Support/Google/Chrome` | Réécriture, S |
| `chrome_tab_groups.rs` | Vider les groupes d'onglets | Mêmes formats, chemins à changer. Vérifier le verrou `flock` de `rusty-leveldb` face à Chrome | S, à vérifier |
| `popup.rs` | Notifications qui ne prennent pas la main (`WS_EX_NOACTIVATE`, topmost, `PlaySoundW`) | NSPanel non activant (crate `tauri-nspanel`), son par NSSound ou `afplay`, badge du Dock par `set_badge_label` | Réécriture, M |
| `pip_follow.rs` | L'image Twitch de Chrome suit Arkadia | `NSWorkspaceDidActivateApplication` puis Accessibilité. Pas sûr que la fenêtre PiP soit exposée en Accessibilité | Réécriture ou abandon, M |
| `mic_wake.rs` | Garder le micro ouvert pour la dictée | cpal ou AVAudioEngine, `CGEventSourceSecondsSinceLastEventType`, clé `NSMicrophoneUsageDescription` | Réécriture, M |
| `dictation_mute.rs` | Couper le son de Chrome pendant la dictée | Pas de mixeur par appli public. Option : process tap Core Audio (macOS 14.2+), sinon le volume système | Perte, M |
| `artifact_snip.rs` | Capture d'une zone de l'artefact (GDI `BitBlt`) | ScreenCaptureKit (permission Enregistrement d'écran), ou capture du WKWebView sans permission (non vérifié) | Réécriture, M |
| `artifact_view.rs` | Fenêtre artefact par compte (`data_directory` WebView2) | `data_store_identifier` sur WKWebView | Réécriture, S-M |
| `accounts.rs` | Multi-comptes, usage (`curl.exe`, lecture de `.credentials.json`) | Claude Code range ses identifiants dans le trousseau macOS (service « Claude Code-credentials »). Inconnu : le nom du service pour un `CLAUDE_CONFIG_DIR` secondaire | Réécriture, M, risque |
| `credits.rs` | Crédits API (`curl.exe`, profil WebView2, UA Windows) | `curl`, `data_store_identifier`, UA macOS | S |
| `gate.rs` | Compagnon toujours actif (clé Run, `taskkill`) | LaunchAgent et `launchctl`. Copier un binaire hors du `.app` peut casser sa signature | Réécriture, M |
| `remote/peer.rs` | Vérifie que la connexion vient de tailscaled. Renvoie `false` hors Windows : le téléphone est refusé | libproc ou `lsof`. Nom du processus Tailscale macOS à vérifier | S-M, bloquant pour le téléphone |
| `remote/access.rs`, `mod.rs`, `phone.rs`, `presence.rs` | Chemin de `tailscale.exe`, `LOCALAPPDATA`, `curl.exe` | `/Applications/Tailscale.app/Contents/MacOS/Tailscale`, `dirs::data_local_dir`, `curl` | S |
| `local_model.rs` | Serveur de modèle local (`taskkill /T`, Job Object) | Groupe de processus et `killpg`. Pas d'équivalent Job Object | S |
| `terminal.rs` | Shell par défaut `pwsh.exe` en dur, script OSC 7, `parse_osc7` convertit `/` en `\` | `$SHELL` (zsh) avec hook precmd OSC 7, retirer la conversion | S-M |
| `lib.rs` | `run_detached` via `pwsh.exe` | `sh -c` et nouveau groupe de processus | S |
| `media.rs` | `is_on_local_disk` exige une lettre de lecteur : toutes les vidéos refusées sur Mac | Tester un chemin absolu | S |
| `photos.rs` | `D:\Downloads`, iCloud Windows, `magick` | Chemins macOS, ImageMagick par brew | S |
| `chat.rs`, `claude_cli.rs`, `antigravity.rs`, `artifact_inbox.rs`, `exe_link.rs`, `lab.rs` | `.exe`, `AppData\Roaming\npm` | Presque bon. Une appli lancée depuis le Finder n'a pas Homebrew dans son PATH (`node`, `claude`, `git`, `magick`) | S |

Transversal :
- `src-tauri/examples/fg_trace.rs`, `frame_ipc_probe.rs`, `popup_probe.rs` utilisent `windows::` sans garde : ils casseraient `cargo test` sur Mac.
- `tauri.conf.json` : `decorations:false` retire les boutons macOS, passer à `titleBarStyle: Overlay`. `targets: "all"` vers `["app"]`. `icon.icns` existe.
- CSP : les formes `http://ipc.localhost`, `http://arkmedia.localhost`, `http://arkvisual.localhost` sont propres à Windows. Sur macOS : `ipc:` et `arkmedia://localhost`. À corriger aussi dans les URL construites côté `src/`.
- Ajouter un `src-tauri/Info.plist` (micro, et capture audio si process tap).
- Signature : build local sans notarisation. Une signature ad hoc change à chaque build et fait perdre les permissions Accessibilité et Enregistrement d'écran : prendre un certificat auto-signé stable.
- Terminal : `portable-pty` est multiplateforme. Le rendu WebGPU (`crates/terminal-renderer`) est un réglage, coupé par défaut (`useWebGPU: false`, `src/store.ts`). Le rendu normal (`Terminal`) n'en dépend pas. Vérifié le 18/12/2026 sur le Mac (macOS 27.2) : WKWebView donne un adaptateur et un device WebGPU. Le rendu HTML n'a ni recherche (Cmd+F), ni images, ni chemins cliquables : le Mac doit avoir « Renderer GPU » coché comme pc1.

## Interface (`src/`, `chat-server/`)

- Raccourcis : 44 `ctrlKey` dans 19 fichiers, aucune table commune, aucun `isMac`. Créer un module de plateforme (`isMac`, touche principale, libellés). Ctrl+C reste l'interruption, Cmd+C copie. Alt+V (collage d'image, `keymap.ts`) doit lire `e.code` : Option+V donne « √ ». Libellés « Ctrl+T » (`TabBar.tsx`) et « Ctrl+Entrée » (`chat-slash-menu.tsx`). Effort 1-2 lots.
- Barre de titre : `TabBar.tsx` dessine les boutons Win11 à droite. Passer les contrôles à gauche avec la barre en superposition. Effort 1 lot.
- Chemins : les regex n'acceptent que `[A-Za-z]:[\\/]` (`imagePaths.ts`, `chatAttachments.ts`, `chatImages.ts`, `chatSteps.ts`, côté serveur `visualHtml.ts`, `taskOutput.ts`, `antigravityMap.ts`). Jointures en `\` (`imagePaths.ts`, `store.ts`, `AddProjectDialog.tsx`), repli `"C:\\"` dans `App.tsx`. 51 fichiers de test contiennent des chemins Windows. Créer un module de chemins à deux syntaxes. Effort 2-3 lots.
- Shell : `ccd` est un alias PowerShell à recréer dans `~/.zshrc`. `claude auth login; if ($?) { ccd }` (`App.tsx`) casse sous zsh : écrire `claude auth login && ccd`. Textes « Git Bash » à reformuler.
- Fonctions non portées : chaque `invoke` Windows doit se masquer proprement (seul `dictation_mute_set` avale déjà l'erreur). Familles : `chrome_view_*`, `opencli_view_*`, `artifact_view_*`, `artifact_snip_*`, `popup_*`, `pip_follow_*`, `dictation_mute_set`, `voice_*`, `account_*`, `credits_*`.
- Build : `vite.config.ts` cible `safari13` hors Windows, alors que le code utilise des lookbehind (Safari 16.4+). Polices par défaut Windows (Cascadia, Consolas, Segoe UI) : ajouter Menlo, SF Mono.
- `chat-server/` : `claudeExecutable()` cherche `claude.exe` et coupe le PATH sur `;`. `bash.ts` cherche Git Bash. `BANG_SCRIPT` lit `/proc/$$/pgid` (absent sur macOS), `killBang` et `reap.ts` utilisent PowerShell, CIM et `taskkill` (passer à `ps -axo` et `kill(-pgid)`). `explorer.exe` devient `open`. `taskOutput.ts` lit le registre (retourner null). Les dossiers `LOCALAPPDATA` doivent rester alignés sur ceux du Rust. Effort 1-2 lots.
- `iphone/` : rien de Windows. Le réveil du PC depuis le téléphone ne réveillera pas un Mac sans travail.

## Environnement Claude (hors dépôt)

- 11 entrées de hooks sur 22 dans `~/.claude/settings.json` sont en PowerShell 5.1, plus la barre de statut. À réécrire en node : `notify-done.ps1` et `lib/subagent-gate.ps1` (son de fin, porte des sous-agents), `arkadia-notify.ps1`, `artifact-refresh.ps1`, `statusline-reset.ps1`, `chrome-profile-open.ps1` (détection de fenêtre par AppUserModelID, sans équivalent), `post-edit-format.ps1`, `screenshot-no-overwrite.ps1`.
- Portables tels quels : `exa-quota-guard.mjs`, `clipboard-port-guard.mjs`, `read-by-extract.mjs`, `agent-length-warning.mjs`, `serve.mjs`. `commit-proof.mjs` : adapter les motifs de chemin.
- À adapter : `open-in-notepad.sh` (`open -t`), `opencli-ready.sh`, skills `w`, `m`, `s` (jonctions en liens symboliques, plus de `cygpath`), `rappel.mjs`, `record-web.mjs` et `video-proof.mjs` (navigateur Playwright et polices macOS), chemins `C:/Users/...` dans les réglages et les règles.
- `iPhone-Control/` : pymobiledevice3 marche mieux sur Mac. Refaire le venv, retirer les drapeaux Windows, ranger le code de l'iPhone dans le trousseau (aujourd'hui DPAPI).
- MCP lancés par node depuis `%LOCALAPPDATA%\mcp-servers` : réinstaller sous `~/Library/Application Support/mcp-servers`, corriger le profil Playwright. Les MCP http ne changent pas.
- `~/.claude-accounts/` : recréer les liens symboliques, identifiants dans le trousseau.
- Restent sur pc1 : `clipboard-sync` (le Mac l'appelle par Tailscale), Wake-on-LAN.
- Effort : 9 à 12 lots avec Arkadia porté, 6 à 8 sans.

## Plan

1. Socle, 9 à 13 lots : compilation macOS, terminaux, conversations, chemins, raccourcis, barre de titre, `chat-server`.
2. Environnement Claude, 8 à 12 lots : hooks en node, barre de statut, sons, MCP, pilotage de l'iPhone.
3. Fonctions d'Arkadia, 6 à 9 lots : notifications flottantes, multi-comptes, téléphone (`remote/peer.rs` d'abord), Chrome dans sa fenêtre, capture d'artefact.
4. Extras facultatifs, 6 à 10 lots : Chrome côte à côte, micro toujours prêt, image Twitch.

## Inconnues à lever en premier sur le Mac

- Le stockage des identifiants d'un 2e compte Claude dans le trousseau.
- Le placement de Chrome par l'API Accessibilité, et son rendu quand il est masqué.
- Le comportement du rendu normal du terminal et des iframes de visuels dans WKWebView.
