# S-Drive — API et webhooks des intégrations

Relie une application extérieure (ex. le Dashboard GTC) à S-Drive, dans les deux sens et en temps réel.

```
 Application (GTC)                                         S-Drive
 ─────────────────                                         ───────
 opération enregistrée ─► file sdrive_outbox ── API REST ─► /api/v1/events, /api/v1/files
                                                            (clé « Bearer », dossier réservé)
 api-sdrive.php ◄── webhook signé HMAC ── file webhook_deliveries ◄─ fichier ajouté, déplacé, jeté…
```

Chaque sens a sa **file persistante** : une panne d'un côté ne perd rien, l'envoi reprend seul.

## Mise en service

1. **S-Drive** : Console → Intégrations → *Connecter une application*. Choisir le compte (de préférence un compte dédié), le dossier et les permissions. Copier le **code de connexion**, affiché une seule fois.
2. **Dashboard GTC** : menu *S-Drive* → coller le code → *Connecter*.
3. **hPanel** → Tâches cron, chaque minute : `* * * * * php …/tools/sdrive-sync.php` (reprise automatique après une coupure).

Le code contient l'adresse, la clé d'API et le secret des webhooks : le traiter comme un mot de passe. *Nouveau code de connexion* remplace les deux secrets immédiatement.

## API (application → S-Drive)

`Authorization: Bearer sdk_…` à chaque appel. 600 appels par minute. Les chemins sont relatifs au dossier de l'intégration : il est impossible d'en sortir.

| Appel | Permission | Rôle |
|---|---|---|
| `GET /api/v1/status` | aucune | état, permissions, espace utilisé |
| `POST /api/v1/connect` | aucune | `{ "webhookUrl": "https://…", "site": "…" }` ; envoie un `ping` |
| `DELETE /api/v1/connect` | aucune | retire le webhook |
| `POST /api/v1/events` | `events:write` | `{ "events": [{ "id", "type", "occurredAt", "data" }] }`, 1 à 100 ; un `id` déjà reçu est ignoré |
| `GET /api/v1/files?path=` | `files:read` | contenu d'un dossier |
| `GET /api/v1/files/content?path=` | `files:read` | télécharge un fichier |
| `PUT /api/v1/files?path=` | `files:write` | corps brut, `Content-Type: application/octet-stream`, `X-Content-SHA256` obligatoire ; remplace, crée les dossiers |
| `DELETE /api/v1/files?path=` | `files:delete` | corbeille (récupérable) |

Erreurs : `{ "error": "code", "message": "…" }`. 401 clé révoquée, 403 permission ou pause, 422 empreinte fausse, 429 trop d'appels, 503 maintenance, 507 quota atteint.

## Webhooks (S-Drive → application)

`POST` JSON `{ id, type, createdAt, integrationId, data }`, avec :

- `X-SDrive-Signature: t=<secondes>,v1=<HMAC-SHA256 de "t.corps", en hexadécimal>` ;
- `X-SDrive-Delivery` : identifiant unique, à mémoriser pour écarter les doublons ;
- `X-SDrive-Event` : le type.

Le destinataire vérifie la signature sur le **corps brut**, refuse un écart de plus de 300 s, et répond 2xx en moins de 10 s. Sinon : 11 nouveaux essais sur environ 3 jours, puis *Relancer les envois en échec* dans la console.

Types : `ping`, `file.created`, `file.updated`, `file.moved`, `file.trashed`, `file.restored`, `file.deleted`, `integration.paused`, `integration.resumed`. `data.item` = `{ id, kind, name, size, mime, path }` (`path` vaut `null` si l'élément a quitté le dossier ; `data.previousPath` pour un déplacement). L'application n'est pas prévenue de ses propres dépôts. L'ordre d'arrivée n'est pas garanti.

Limite connue : le vidage des corbeilles lancé depuis Console → Système n'émet pas `file.deleted` (`file.trashed` a déjà été envoyé).

## Sécurité

- Clé d'API : empreinte SHA-256 seulement. Secret des webhooks : AES-256-GCM, clé dans `STORAGE_PATH/.keys/integrations.key` (**à inclure dans les sauvegardes du stockage** ; perdue, il faut recréer un code).
- Webhooks en https uniquement ; adresses privées ou locales refusées à la connexion (anti-SSRF) ; redirections non suivies.
- Écriture d'un fichier : empreinte vérifiée avant tout remplacement, quota du compte appliqué.
- Création, connexion, rotation et suppression inscrites au journal de sécurité.
- GTC ne transmet jamais en événement : GTC-Vault (KYC), comptes, connexions, messages du site.

## Développement

`INTEGRATIONS_ALLOW_LOCAL=1` (S-Drive) autorise les webhooks vers `http://localhost`. Côté GTC, `define('GTC_SDRIVE_WEBHOOK_URL', 'http://localhost:8000/api-sdrive.php');` dans `includes/db.local.php`. **Ne jamais activer en production.**

## Fichiers

| S-Drive (`s-drive/`) | GTC |
|---|---|
| `server/src/routes/apiV1.ts` : API | `includes/sdrive.php` : moteur |
| `server/src/routes/integrations.ts` : console | `api-sdrive.php` : réception des webhooks |
| `server/src/integrations/` : secrets, files, envoi | `dashboard/sdrive.php`, `sdrive-api.php` : page et direct |
| `server/src/storage/changes.ts` : changements de fichiers | `tools/sdrive-sync.php` : tâche planifiée |
| `web/src/pages/admin/Integrations.tsx` : interface | tables `sdrive_outbox`, `sdrive_inbox`, `sdrive_documents` |
