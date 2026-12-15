# Protocole pc1 ↔ Mac (lot 7)

Les deux Arkadia se joignent par un seul WebSocket, ouvert par le Mac vers pc1. Plan du chantier : `docs/portage-mac.md`, « Lot 7 ». Code de pc1 : `src-tauri/src/remote/peer_link.rs`, `server.rs`, `client.rs`. Types : `src/lib/remoteProtocol.ts`.

## Le lien

- Le Rust de l'appli du Mac ouvre `wss://<nom de pc1>/ws?peer=1&page=<id>` par `tailscale serve`, avec `Origin: https://<nom de pc1>`. Contrôles inchangés (`access::decide`) : connexion du démon Tailscale, appareil de `clientDevices`, Host et Origin de pc1. `peer=1` venu d'un appareil qui n'est pas client (le téléphone, le serveur de dev) : 403 (`may_link`).
- `page` : un id tiré à chaque lancement de l'appli du Mac (lettres, chiffres, tirets, 64 au plus). Sa propre socket abandonnée est coupée sans bruit ; une socket d'un autre lancement reçoit `{"t":"replaced"}` puis la fermeture 4001, et le Mac ne se reconnecte qu'après une attente (sinon deux appli se couperaient sans fin).
- Une session pair à la fois, sur son propre siège (`client::Seat::Peer`, vue cachée `peer`) : elle remplace la session pair précédente, jamais celle du client léger (`client.html`, siège `client`). Les deux vivent ensemble jusqu'à la fin du chantier.
- Vie de la socket : ping de pc1 toutes les 25 s, coupure après deux périodes sans message ni écriture prise (`watch_pongs`), rôle revérifié à chaque ping.

## Mac vers pc1

Tout ce que fait le client léger, avec les mêmes règles (`client::COMMANDS`, `EVENTS`, `chat_command`, `may_act`) : `state` (cliché de pc1), `invoke` / `reply`, `listen` / `unlisten` / `event`, `action` (`newTab`, `closeTab`…). Ses `set_shown_panes` portent sur la vue `peer`, à part de la vue `client`. La présence aussi : `presence` (à chaque changement, toutes les 60 s et à chaque ouverture, `mac_presence.rs`) et l'écoute de `mac-notification` du lien comptent à côté de celles du client léger, `mac.rs` gardant un état par socket. Elle pilote aussi l'appairage de Claude in Chrome (lot 9, `chrome_pairing`), mais seulement une fois que le lien écoute `chrome-mac-setup-link` : un Mac unifié plus ancien n'y compte pas (`mac::chrome_present`, `ForChrome`).

Chrome de Claude du Mac (lot 9), à côté du client léger qui garde ses messages :
- À l'ouverture, après `mac-notification`, le lien écoute `chrome-mac-setup-link` et `chrome-pairing-link`. Ces deux événements ne sont ouverts qu'au siège `peer` (`client::PEER_EVENTS`), jamais au client léger ni au téléphone.
- Rapport : tant qu'Alexis est devant le Mac, une veille par socket (`peer_chrome.rs`) démarre les profils connectés sans fenêtre, les relit toutes les 60 s et envoie la liste quand elle change, par le même `invoke` que le client léger : `chrome_mac_report` `{profiles:[{accountUuid, deviceId}]}`, que pc1 accepte de la vue `peer` comme de la vue `client`. Ses ids partent de 2^48 (`peer_chrome::owns`) : la réponse de pc1 va à la veille, jamais à la page.
- `chrome-mac-setup-link` `{email, name}` : pc1 demande le profil d'un compte, au lien seulement quand le client léger n'est pas là (un seul des deux crée un profil). Le Mac le crée ou l'ouvre (`profiles::setup`), le relit toutes les 10 s pendant 10 min et le signale dès qu'il est connecté.
- `chrome-pairing-link` `[{accountUuid, deviceId}]` : après chaque passe sur tous les comptes, le navigateur que pc1 veut pour chacun (16 au plus). Le Mac l'écrit dans le `pairedDeviceId` de ses propres comptes de même `accountUuid`, sous le verrou de Claude Code, par un seul travailleur pour toute la vie du lien : dans l'ordre, le dernier reçu remplaçant ceux qui attendent. Le lien qui écoute cet événement déclenche une passe.
- Rien de tout cela avant Touch ID.

Messages propres au lien, refusés à toute autre socket (`may_send`) :

| Message | Sens |
|---|---|
| `{"t":"peerState","state":<RemoteSnapshot>}` | Cliché du Mac, même forme que celui de pc1. Envoyé à chaque changement et à chaque ouverture du lien. 4 Mo au plus. |
| `{"t":"peerReply","id":N,"result":…}` ou `{"t":"peerReply","id":N,"error":"…"}` | Réponse à un appel de pc1. |
| `{"t":"peerEvent","name":"…","payload":<json>}` | Événement du Mac que pc1 écoute. Écrit exactement dans cet ordre de clés : pc1 lit une trame sans l'analyser (`split_event`). |
| `{"t":"peerNotified","id":N}` | La popup du Mac a pris la notification `mac-notification` d'`id` N. pc1 ne se tait que sur ce mot (`mac::tell`). |

## pc1 vers Mac

| Message | Sens |
|---|---|
| `{"t":"peerListen","event":"…"}` / `peerUnlisten` | Événements que pc1 écoute (`peer_link::EVENTS`). Envoyés par pc1 à chaque ouverture du lien. |
| `{"t":"peerInvoke","id":N,"cmd":"…","args":{…}}` | Commande sur un volet du Mac, liste `peer_link::COMMANDS`. |
| `{"t":"peerAction","id":N,"action":{"kind":"closeTab","tabId":"…"}}` | Action de la fenêtre du Mac (`closeTab` d'un onglet du Mac, `newTab` dans un projet du Mac), liste `peer_link::ACTIONS`. |

Listes blanches, vérifiées par pc1 avant l'envoi et par le Mac à la réception (même code) :
- Commandes : `send_input`, `resize_terminal`, `scroll_terminal`, `send_mouse_event`, `request_render`, `set_shown_panes`, `chat_command`. Toutes sur un volet du registre (ci-dessous). `set_shown_panes` ne garde que des volets du Mac (64 au plus). `chat_command` : types de `client::chat_kind_allowed`, jamais de `to`, sans `accountId` (le Mac prend le compte de son propre cliché).
- Actions : `closeTab` (onglet du registre) et `newTab` (`projectId`, `chat` booléen facultatif, forme de `src/lib/remoteActions.ts`), dans un projet du dernier cliché de l'autre machine (ids de projet partagés : un projet présent sur les deux passe). L'action part reconstruite de ces seuls champs, jamais telle que la page l'a écrite.
- Événements : `terminal-render`, `terminal-closed`, `terminal-cwd`, `terminal-bell`, `chat-event`.

## Côté Mac (`remote/peer_client.rs`)

- Configuration : `~/Library/Application Support/Arkadia/peer-link.json`, `{"pc1": "pc1.tailc880c9.ts.net"}` (nom DNS seul : ni schéma, ni port, ni chemin). Une version de débogage lit `peer-link.dev.json` à la place (jamais le lien de l'appli installée par accident). Pas de fichier, pas de lien : rien ne le crée, il se pose à la main. Lu une fois au lancement (`remote::spawn`, jamais dans Arkadia Lab).
- Démarrage : le lien attend le déverrouillage par Touch ID (`mac_auth::is_unlocked`, relu toutes les 500 ms) avant d'ouvrir la socket. Chaque `peerInvoke`, `peerAction` et `peerListen` revérifie le verrou. Un id de page (UUID v4) tiré à chaque lancement.
- Socket : `wss://<pc1>/ws?peer=1&page=<id>`, `Origin: https://<pc1>`, TLS vérifié par le trousseau du système (`native-tls`, certificat public de Tailscale serve). Poignée de main : 15 s au plus. pc1 muet 60 s (deux pings manqués) : socket coupée par une tâche à part (`watch_silence`, comme `watch_pongs` de pc1).
- Reconnexion : 1 s puis le double, 30 s au plus, remise à 1 s après une session de plus d'une minute. Après `{"t":"replaced"}` ou la fermeture 4001 : 5 min d'attente.
- Mac vers pc1 : la même `PeerLink` que pc1 (`Side::Mac`), qui parle le protocole d'un client (`listen` des `EVENTS` à l'ouverture, `invoke`, `action`, `set_shown_panes` et `request_render` des volets de pc1 montrés, renvoyés au retour de pc1). `state` de pc1 devient `peer-state`, `event` devient `peer-event`, `reply` répond à `peer_result`. Registre : les volets et onglets du cliché de pc1, moins ceux que le cliché du Mac porte aussi. Mêmes commandes, mêmes événements, mêmes formes pour la page ; seuls les textes d'erreur nomment pc1 (« pc1 is not connected », « pc1 left », « pc1 did not answer in time »).
- pc1 vers Mac : le Mac vérifie lui-même, avec les listes de pc1 (`peer_link::check_invoke`, `check_action`, `EVENTS`), sur ses volets et onglets (son propre cliché moins les ids que pc1 porte aussi). Une commande tourne par le relais client sur la vue cachée `peer` du Mac (`client::run_as`, réponse en `peerReply`), une à la fois dans l'ordre de la socket. `chat_command` est réécrit comme celui d'un client, sur le compte du cliché du Mac, `start` en rejeu et les lectures adressés au lien (`to: "peer"`, routés par `RemoteHub::chat_line` vers le lien seul, jamais la page du Mac). `closeTab` et `newTab` (projet du cliché du Mac) passent par `remote-action` comme une action du téléphone, et la réponse de la page (`remote_reply`) repart en `peerReply`. Les événements du relais partent en `peerEvent` (trames des seuls volets du dernier `set_shown_panes` de pc1).
- `peerState` : le cliché du Mac (`remote_publish_state`), à l'ouverture et à chaque changement ; plus de 4 Mo, il n'est pas envoyé.

## Ids

- Volets : UUID v4 sur les deux machines (`terminal.rs`), jamais réécrits. Onglets : `tab-<n>-<6 caractères>`, collision possible : le Mac devrait préfixer les siens (`mac-`) dans la future page.
- Projets : ids partagés (l'import du Mac garde ceux de pc1) ; la barre fusionne par id de projet.
- Registre (`PeerLink::owns`) : les volets et onglets du dernier cliché du Mac, moins tout id que le cliché de pc1 porte aussi (il reste à pc1, journalisé). Gardé quand le Mac s'en va : un volet du Mac n'est jamais routé vers pc1.

## Appels, délais, erreurs

- Page de pc1 : `peer_invoke(cmd, args)` et `peer_act(action)` sont synchrones (l'ordre des touches tient) et rendent un `id` ; `peer_result(id)` attend la réponse. `peer_state()` rend `{connected, state}`. Fenêtre `main` seule.
- Délai : 10 s par appel (`CALL_TIMEOUT`), compté depuis l'envoi. Au-delà : « the Mac did not answer in time », la réponse tardive est jetée. 256 appels en attente au plus. La page appelle `peer_result` pour chaque appel, touches comprises : une réponse jamais prise reste gardée jusqu'à son délai (1 024 au plus).
- Erreurs immédiates : commande ou action hors liste, volet ou onglet hors registre, Mac absent (« the Mac is not connected »), file pleine (« the link to the Mac is busy », jamais d'attente sur le thread principal). Lien fermé ou remplacé : les appels en cours échouent (« the Mac left »).

## Reconnexion et resynchronisation

- Le Mac se reconnecte seul (attente croissante, 30 s au plus), et renvoie aussitôt son `peerState`.
- pc1, à chaque ouverture : `peerListen` des événements, puis, si sa page montre des volets du Mac, `set_shown_panes` et un `request_render` par volet. La page reçoit `peer-state` (`connected: true`).
- Fermeture : `peer-state` avec `connected: false` et le dernier cliché (onglets du Mac en gris sur pc1).

## « Caché ne coûte rien »

- Un volet du Mac que pc1 ne montre pas ne fait passer que le cliché (titre, badge), envoyé seulement s'il change.
- `terminal-render` ne passe que pour les volets du dernier `set_shown_panes` de pc1 : filtré par le Mac (vue `peer`, `PaneViewers`) et de nouveau par pc1.
- `chat-event` : le Mac envoie les lignes de tous ses chats (non adressées, ou adressées au lien) : filtrer sur les chats que pc1 montre demanderait que la page de pc1 dise lesquels, sans perdre une ligne d'un chat montré ensuite (à trancher avec le sous-lot de la page) ; pc1 ne jette pas un événement de chat d'un volet du Mac (un chat se construit de tous ses événements), ni le `server_exit` d'un serveur de chat du Mac (sans `chatId` : la page devra le rapporter aux seuls chats du Mac). Une ligne adressée à un autre que pc1 ou ses téléphones (`to` autre que `peer` et `peer:phone:<n>`) ne passe jamais.
- Risque : une trame est le `RenderPayload` complet en JSON (~116 Ko), jusqu'à 30 par seconde par volet montré, soit ~3,5 Mo/s par volet. Acceptable à la maison, lourd sur un lien lointain. À mesurer avant de changer (trames différentielles, compression).

## Sous-lots suivants

1. Fait (15/12) : lien Rust du Mac, « Côté Mac » ci-dessus : socket sortante, reconnexion, `peerState` depuis son `remote_publish_state`, service des appels de pc1 par le relais existant (`client::Relay`, siège `peer`, `PaneViewers`), réponse en `peerReply`. `chat_command` de pc1 réécrit comme pour un client (`start` devient un rejeu adressé au lien, `to: "peer"`).
2. Page : transport par volet (un volet de pc1 par `invoke`, un volet du Mac par `peer_invoke`), écoute de `peer-event`.
3. Barre latérale : onglets mêlés, logo Apple sur ceux du Mac seulement, gris quand l'autre machine est absente.
4. Fait (15/12) : notifications. Mac présent, pc1 émet `mac-notification` avec un `id` ; la popup du Mac la montre comme celle d'une session locale (sans logo, un clic ouvre l'onglet de pc1) et répond `peerNotified`. pc1 se tait, et l'iPhone avec lui, seulement sur ce mot reçu dans les 3 s (`mac::ACK_WAIT`) ; sans lui (lien à moitié mort, compté présent jusqu'à 150 s), pc1 sonne et la règle de l'iPhone s'applique comme Mac absent. Le client léger ne répond jamais : avec lui, pc1 sonne comme avant et seul l'iPhone se tait.
5. Fait (15/12) : relais iPhone. pc1 relaie au téléphone les volets du Mac (routage par `PeerLink::owns`), rien quand le Mac est absent. Les droits du téléphone ne changent pas : `may_send` et `may_act` passent d'abord, et rien de ce qu'il ne peut faire sur pc1 ne s'ouvre sur le Mac.
   - Fait (15/12, première partie, pc1 seul) :
     - Cliché du téléphone : `RemoteHub::phone_state`, que suit toute session de rôle téléphone (un client garde `state`). Sans lien ouvert, c'est la même valeur que `state` (pc1 inchangé). Lien ouvert et cliché du Mac reçu par cette session (`PeerLink::phone_projects`), les onglets du registre s'y ajoutent, reconstruits par liste blanche (onglet : `id`, `title`, `badge`, `question`, `activePaneId`, `account` réduit à `color` et `label` ; volet : `id`, `title`, `badge`, `question`, `claude`, `chat`, `cwd`, `keep`, `pseudo` ; jamais `chatPane`, `chatAccount`, `shellCwd`, `tree`, `artifacts`), avec `host: "mac"` (champ additif). Un onglet du Mac suit ceux du projet de même id de pc1 (passé dans `active` s'il y est groupé) ; un projet du Mac seul rejoint `active` s'il a de tels onglets. Recalculé à chaque cliché de pc1, à chaque `peerState` et à l'ouverture et la fermeture du lien.
     - Terminaux : `input`, `inputs`, `resize`, `scroll`, `wheel`, `click` sur un volet du Mac partent en `peerInvoke` (`PeerLink::send_for_phone`, réservé à pc1, commandes `send_input`, `resize_terminal`, `scroll_terminal`, `send_mouse_event` et action `closeTab` seulement). La boucle de la session n'attend jamais le Mac (un lien à moitié mort la gèlerait jusqu'à 10 s par touche) : elle confie ces messages, dans l'ordre, à une tâche par session (`mac_sender`, 64 en attente au plus, au-delà une erreur en français). Le lien et le Mac gardent l'ordre : un appel part sans attendre la réponse du précédent, son erreur revient au téléphone à part. Seules les parties d'un `inputs` avec un écart attendent la réponse du Mac à la précédente (l'écart compté de là, pour que le réseau ne les regroupe pas), la première erreur arrête. `bottom`, `conv` et `code` sur un volet du Mac : refusés en français. Le suivi des notifications (`FOLLOW`) reste aux volets de pc1.
     - Images du terminal (deuxième partie) : un `watch` du téléphone sur un volet du Mac s'abonne au canal d'images du hub, puis `PeerLink::show_to_phone` retient le volet de ce téléphone (`phones`, par socket) et dit au Mac, quand l'ensemble change, `set_shown_panes` de la page puis des téléphones (au plus 64, la page d'abord), suivi d'un `request_render` du volet ; jamais `wake` sur pc1. Le volet est retenu même inconnu du registre : un `watch` d'un volet du Mac avant son cliché (pc1 relancé, lien pas encore revenu) prend la voie de pc1, puis `receive_state` dit le volet au Mac et demande son image dès que le cliché le nomme, et cesse de le demander quand il en sort. Un volet du Mac au-delà des 64 reçoit une erreur en français. L'ensemble repart à chaque `open` du lien. `relay_event` partage une image du Mac : à la page seulement si elle montre le volet, aux téléphones seulement s'ils le montrent (`RemoteHub::relay_peer_event`, `send_replace` si un récepteur écoute). Un volet du Mac que personne ne montre n'est jamais demandé au Mac. Le téléphone est retiré à `watch null`, au `watch` d'un autre volet et à la fin de sa session.
     - Actions : `closeTab` d'un onglet du Mac part en `peerAction`, la réponse du Mac revient au téléphone ; `runButton`, `promptButton`, `chatToggle`, `chatKeepAccount`, `chatSessions`, `chatResume`, `chatRewindPoints`, `chatRewind`, `chatMcp` sur un volet du Mac (`paneId` ou `chatId`) : refusés en français, jamais envoyés à la page de pc1.
     - Chats (troisième partie) : le téléphone montre un chat du Mac comme un chat de pc1. Son message `chat` retient le chat qu'il montre (`PeerLink::show_chat_to_phone`, par socket, même inconnu du registre). Une ligne non adressée d'un chat du Mac va à la page de pc1 et aux téléphones qui montrent ce chat ; le `server_exit` d'un serveur du Mac, aux téléphones sur un chat du Mac, et celui d'un serveur de pc1 ne va plus à ceux-là. `chatOpen` (rejeu seul, `restart` ne relance rien) et `chatCommand` partent par le lien avec le numéro du téléphone (`phone` de `chat_command`), filtrés comme `phoneChatCommand` (`client::CHAT_DOING`, `CHAT_READS`, `mcp_status`), sans `to` du téléphone ; le reste est refusé en français. Le Mac adresse le rejeu et les lectures à `peer:phone:<n>` ; pc1 les donne à ce seul téléphone, réadressés `phone:<n>`, tant qu'il montre le chat, jamais à la page. La page de pc1 ne peut pas adresser un téléphone (`phone` retiré de ses appels). Le chat de chaque téléphone est rejoué quand le cliché du Mac le nomme pour la première fois et au retour du lien. Un Mac ancien (sans `"phoneChats": true` dans son `peerState`) renverrait ce rejeu à la page de pc1 : pc1 refuse alors les commandes de chat du téléphone (« Mettez à jour Arkadia sur le Mac »), ne demande aucun rejeu, et aucune ligne de ses chats (ni son `server_exit`) n'atteint un téléphone. Entre l'ouverture du lien et le premier `peerState` de cette session (la page du Mac l'envoie après son premier cliché, des secondes parfois), pc1 ne sait pas encore : il retient les commandes de chat du téléphone (`PeerLink::send_for_phone`, `HeldCall`, 8 par téléphone au plus) sans bloquer la boucle de la session, puis les envoie dans l'ordre si ce `peerState` porte `phoneChats` (sans redemander le rejeu d'un chat dont la commande retenue était le `chatOpen`), ou répond « Mettez à jour » sinon. Sans `peerState` en 8 s (`HOLD_WAIT` : avec les 10 s d'un appel, sous les 20 s où l'app iPhone abandonne une réponse, qu'elle ignore ensuite), ou si le lien tombe avant, chacune reçoit « Le Mac ne répond pas : ce message n'est pas parti, réessayez. ». « Mettez à jour » n'est dit qu'après un `peerState` sans `phoneChats`. Une coupure du lien n'est dite qu'une fois, en français (`MacErrors`, par `PeerLink::epoch`), quel que soit le nombre d'appels qu'elle fait échouer, pour les appels de terminal seulement (`input`, `resize`…, file `mac_sender`) ; chaque action du téléphone sur le Mac (`chatOpen`, `chatCommand`, `closeTab`) reçoit sa propre réponse, erreur comprise.
   - Reste :
     - App iPhone : logo Apple d'un onglet du Mac (`RemoteTab.host`) et notifications des sessions du Mac.
     - `cancel_queued` relayé remet le texte dans la saisie du Mac : `markPhoneWithdrawal` ne vit que sur la page qui reçoit la commande.
     - Les images d'un chat du Mac ne s'affichent pas sur l'iPhone.
     - « Reprendre » (`chatOpen` avec `restart`) ne relance pas un chat du Mac terminé : il n'est que rejoué.

`artifact_view::ipc_allowed` et `chrome_pairing::chrome_mac_report` acceptent la vue `peer` comme la vue `client` : les commandes relayées du siège `peer` passent.
