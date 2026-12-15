# Arkadia sur le Mac (coquille)

Petite appli Tauri 2 pour macOS, à part de l'appli Windows (`src-tauri/`, `src/`). Plan : `docs/portage-mac.md`, lot 8.

- Au lancement, Touch ID (LocalAuthentication, politique `DeviceOwnerAuthentication` : le mot de passe du Mac en secours, dans la même fenêtre du système). Annuler quitte. Rien ne s'affiche avant.
- Puis une fenêtre ouvre `ui/index.html`, qui vérifie que pc1 répond et charge `https://pc1.tailc880c9.ts.net/client.html`. Sinon : « pc1 ne répond pas », bouton « Réessayer », nouvel essai toutes les 10 s.
- Menus en français : Cmd+Q, Cmd+W (fermer la fenêtre quitte l'appli), Édition (Cmd+C, V, X, A, Z), Cmd+R (recharge en repassant par la vérification), Cmd+= / Cmd+- / Cmd+0 (zoom).
- Taille et place de la fenêtre gardées (`tauri-plugin-window-state`). Un lien ouvert dans une nouvelle fenêtre part dans le navigateur par défaut.
- Aucune commande ni capacité : aucune page (celle de pc1 comprise) n'atteint quoi que ce soit dans l'appli. La cale de `src/client/tauriShim.ts` envoie tout à pc1 (`NATIVE_PREFIXES` vide).

## Compiler et installer (sur le Mac)

```sh
ssh mac ~/builds/bin/arkadia-mac-build.sh          # copie mac/ (synchronisé par Syncthing) puis compile, signe, installe
ssh mac '~/builds/bin/arkadia-mac-build.sh --open' # et ouvre l'appli
```

Le script vit ici (`build-install.sh`). Il copie `~/Projets/Claude Desktop/Arkadia/mac` vers `~/builds/arkadia-mac/src` et compile là (`target` dans `~/builds/arkadia-mac/target`) : rien ne se compile dans `~/Projets`, synchronisé avec pc1. Si Syncthing n'a pas encore apporté une retouche (jusqu'à 60 s), la pousser depuis pc1 puis compiler sans copie :

```sh
tar -C mac -cf - --exclude=target --exclude=gen . | ssh mac 'tar -C ~/builds/arkadia-mac/src -xf -'
ssh mac '~/builds/bin/arkadia-mac-build.sh --no-sync'
```

Signature : identité auto-signée « Arkadia Local Signing », dans un trousseau à elle (`~/builds/arkadia-mac/signing`, mot de passe généré, sans rapport avec celui d'Alexis). Elle ne change pas d'une compilation à l'autre : macOS garde les autorisations de l'appli. Sans ce trousseau, le script signe ad hoc.

Essai sans Touch ID (écran verrouillé, par SSH) : seule une compilation de débogage l'accepte, avec `ARKADIA_MAC_SKIP_TOUCH_ID=1`.
