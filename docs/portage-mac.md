# Portage d'Arkadia sur macOS : inventaire du 13/12/2026

Chantier en attente : à lancer seulement si Alexis achète le Mac (MacBook Pro 14″ M5 Pro envisagé, 48 Go). Inventaire fait en lecture seule, sans compilation macOS. Page de décision pour Alexis : https://claude.ai/artifact/VVR9G3UhnQ1WHi4ZtoG6BY

Avant de commencer : revérifier chaque point contre le code du jour (l'inventaire date du commit `1d3a162`), puis découper en lots de constructeur selon le plan en bas.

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
- Terminal : `portable-pty` est multiplateforme. Le rendu WebGPU (`crates/terminal-renderer`) est un réglage, coupé par défaut (`useWebGPU: false`, `src/store.ts`). Le rendu normal (`Terminal`) n'en dépend pas. WebGPU dans WKWebView demanderait macOS 26, non vérifié.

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
