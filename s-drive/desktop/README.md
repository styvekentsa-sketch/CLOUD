# S-Drive pour Windows

Application de bureau (Electron) qui synchronise un dossier du PC (`C:\Users\<nom>\S-Drive` par défaut)
avec le cloud S-Drive, dans les deux sens.

- `src/remote.js` — client du serveur : `/api/sync/*` (compte, arborescence, enregistrement de l'appareil) et WebDAV `/dav` (contenus).
- `src/sync.js` — moteur de synchronisation (comparaison PC / cloud / dernier état connu, conflits, corbeilles, garde-fous).
- `src/main.js` — processus principal : icône de notification, fenêtre, surveillance du dossier, vérification du cloud chaque minute.
- `renderer/` — fenêtre (connexion, état, activité, réglages).

## Sécurité
- Le mot de passe du compte sert une seule fois (`POST /api/sync/register`) à créer un **mot de passe d'application** propre au PC ;
  celui-ci est chiffré par Windows (DPAPI, `safeStorage`). Révocable dans S-Drive → Clients & appareils.
- Fenêtre isolée (`contextIsolation`, `sandbox`, aucune intégration Node), liens externes ouverts dans le navigateur.

## Développer
```
npm install
npm start                      # lance l'application
SDRIVE_PROFILE=C:\tmp\profil npm start   # mode test isolé : profil séparé, pas de démarrage automatique
```

## Publier une version
1. Incrémenter `version` dans `package.json`.
2. `npm run dist` → `dist/S-Drive-Setup-<version>.exe`.
3. Copier l'installateur dans `/srv/sdrive/downloads/` sur le serveur et mettre à jour `latest.json`
   (version, nom du fichier, taille, SHA-256, date) : la page « Application » de S-Drive le propose aussitôt.

L'installateur n'est pas signé (certificat de signature de code payant) : Windows SmartScreen affiche un avertissement
au premier lancement (« Informations complémentaires » → « Exécuter quand même »).
