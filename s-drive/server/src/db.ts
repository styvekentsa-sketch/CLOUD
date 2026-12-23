import pg from 'pg'
import { config } from './config.js'

export const pool = new pg.Pool({ connectionString: config.databaseUrl, max: 10 })

/**
 * Migrations SQL appliquées dans l'ordre, une seule fois chacune
 * (table schema_migrations). Ne jamais modifier une migration déjà livrée :
 * en ajouter une nouvelle à la fin.
 */
const migrations: string[] = [
	// 1 — comptes et sessions
	`
	CREATE TABLE users (
		id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
		username       text NOT NULL,
		email          text NOT NULL,
		display_name   text NOT NULL,
		password_hash  text NOT NULL,
		role           text NOT NULL DEFAULT 'user' CHECK (role IN ('user', 'admin')),
		status         text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'disabled')),
		created_at     timestamptz NOT NULL DEFAULT now(),
		last_login_at  timestamptz,
		last_seen_at   timestamptz
	);
	CREATE UNIQUE INDEX users_username_key ON users (lower(username));
	CREATE UNIQUE INDEX users_email_key ON users (lower(email));

	CREATE TABLE sessions (
		id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
		user_id       uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
		token_hash    text NOT NULL UNIQUE,
		created_at    timestamptz NOT NULL DEFAULT now(),
		expires_at    timestamptz NOT NULL,
		last_seen_at  timestamptz NOT NULL DEFAULT now(),
		ip            text,
		user_agent    text
	);
	CREATE INDEX sessions_user_idx ON sessions (user_id);
	CREATE INDEX sessions_expires_idx ON sessions (expires_at);
	`,

	// 2 — journal de sécurité, activité quotidienne, préférences (disposition du tableau de bord)
	`
	ALTER TABLE users ADD COLUMN preferences jsonb NOT NULL DEFAULT '{}'::jsonb;

	-- Pas de clé étrangère sur user_id : l'historique survit à la suppression d'un compte
	CREATE TABLE events (
		id          bigserial PRIMARY KEY,
		type        text NOT NULL,
		user_id     uuid,
		actor_id    uuid,
		ip          text,
		user_agent  text,
		meta        jsonb NOT NULL DEFAULT '{}'::jsonb,
		created_at  timestamptz NOT NULL DEFAULT now()
	);
	CREATE INDEX events_created_idx ON events (created_at DESC);
	CREATE INDEX events_type_created_idx ON events (type, created_at DESC);
	CREATE INDEX events_user_idx ON events (user_id, created_at DESC);

	CREATE TABLE user_daily_activity (
		user_id  uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
		day      date NOT NULL,
		PRIMARY KEY (user_id, day)
	);
	CREATE INDEX user_daily_activity_day_idx ON user_daily_activity (day);
	`,

	// 3 — stockage : quota par compte (NULL = illimité) et espace utilisé, en octets
	`
	ALTER TABLE users ADD COLUMN storage_quota bigint DEFAULT 5368709120
		CHECK (storage_quota IS NULL OR storage_quota >= 0);
	ALTER TABLE users ADD COLUMN storage_used bigint NOT NULL DEFAULT 0
		CHECK (storage_used >= 0);
	CREATE INDEX users_storage_used_idx ON users (storage_used DESC);
	`,

	// 4 — partages publics (liens). Le jeton du lien n'est jamais stocké en clair.
	`
	-- Un partage révoqué est conservé (traçabilité) avec la date et l'auteur de la révocation.
	CREATE TABLE shares (
		id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
		token_hash      text NOT NULL UNIQUE,
		owner_id        uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
		item_type       text NOT NULL CHECK (item_type IN ('file', 'folder')),
		item_name       text NOT NULL,
		item_path       text NOT NULL DEFAULT '',
		password_hash   text,
		expires_at      timestamptz,
		created_at      timestamptz NOT NULL DEFAULT now(),
		revoked_at      timestamptz,
		revoked_by      uuid REFERENCES users(id) ON DELETE SET NULL,
		views           integer NOT NULL DEFAULT 0 CHECK (views >= 0),
		downloads       integer NOT NULL DEFAULT 0 CHECK (downloads >= 0),
		last_access_at  timestamptz
	);
	CREATE INDEX shares_owner_idx ON shares (owner_id);
	CREATE INDEX shares_active_idx ON shares (revoked_at, expires_at);
	CREATE INDEX shares_created_idx ON shares (created_at DESC);
	`,

	// 5 — fichiers et dossiers (métadonnées). Le contenu d'un fichier est stocké sur le
	// disque dans <STORAGE_DIR>/blobs/<owner_id>/<storage_key>. Corbeille = trashed_at.
	// L'espace d'un fichier compte dans le quota tant qu'il n'est pas définitivement supprimé.
	`
	CREATE TABLE files (
		id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
		owner_id     uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
		parent_id    uuid REFERENCES files(id) ON DELETE CASCADE,
		kind         text NOT NULL CHECK (kind IN ('file', 'folder')),
		name         text NOT NULL,
		size         bigint NOT NULL DEFAULT 0 CHECK (size >= 0),
		mime         text,
		storage_key  text UNIQUE,
		created_at   timestamptz NOT NULL DEFAULT now(),
		updated_at   timestamptz NOT NULL DEFAULT now(),
		trashed_at   timestamptz,
		CHECK ((kind = 'file') = (storage_key IS NOT NULL))
	);
	CREATE INDEX files_owner_idx ON files (owner_id);
	CREATE INDEX files_parent_idx ON files (parent_id);
	CREATE INDEX files_trashed_idx ON files (trashed_at) WHERE trashed_at IS NOT NULL;
	`,

	// 6 — paramètres de la plateforme (une seule ligne) et invitations
	`
	CREATE TABLE settings (
		id          int PRIMARY KEY DEFAULT 1 CHECK (id = 1),
		data        jsonb NOT NULL,
		updated_at  timestamptz NOT NULL DEFAULT now(),
		updated_by  uuid REFERENCES users(id) ON DELETE SET NULL
	);

	-- Lien d'invitation à usage unique ; seul le hash du jeton est stocké
	CREATE TABLE invitations (
		id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
		token_hash  text NOT NULL UNIQUE,
		email       text,
		note        text,
		created_by  uuid REFERENCES users(id) ON DELETE SET NULL,
		created_at  timestamptz NOT NULL DEFAULT now(),
		expires_at  timestamptz NOT NULL,
		used_at     timestamptz,
		used_by     uuid REFERENCES users(id) ON DELETE SET NULL,
		revoked_at  timestamptz
	);
	CREATE INDEX invitations_created_idx ON invitations (created_at DESC);
	`,

	// 7 — deux éléments visibles d'un même dossier ne peuvent pas porter le même nom
	// (sans tenir compte des majuscules, comme Windows et macOS)
	`
	CREATE UNIQUE INDEX files_live_name_uidx ON files
		(owner_id, coalesce(parent_id, '00000000-0000-0000-0000-000000000000'::uuid), lower(name))
		WHERE trashed_at IS NULL;
	CREATE INDEX files_recent_idx ON files (owner_id, updated_at DESC) WHERE kind = 'file';
	`,

	// 8 — mots de passe d'application (WebDAV, applications, outils de sauvegarde).
	// Un par appareil ou logiciel, révocable seul. Seul le hash SHA-256 est stocké
	// (le mot de passe est aléatoire et long : un hash lent est inutile).
	`
	CREATE TABLE app_passwords (
		id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
		user_id       uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
		name          text NOT NULL,
		token_hash    text NOT NULL UNIQUE,
		created_at    timestamptz NOT NULL DEFAULT now(),
		last_used_at  timestamptz,
		last_ip       text,
		revoked_at    timestamptz
	);
	CREATE INDEX app_passwords_user_idx ON app_passwords (user_id);
	`,

	// 9 — photo de profil (fichier <STORAGE_DIR>/avatars/<id> ; version = horodatage, sert au cache)
	`
	ALTER TABLE users ADD COLUMN avatar_version bigint, ADD COLUMN avatar_mime text;
	`,

	// 10 — intégrations : applications reliées par API et webhooks (ex. Dashboard GTC).
	// Clé d'API : empreinte seulement. Secret des webhooks : chiffré (integrations/crypto.ts).
	`
	CREATE TABLE integrations (
		id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
		name            text NOT NULL,
		owner_id        uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
		root_folder     text NOT NULL,
		root_id         uuid REFERENCES files(id) ON DELETE SET NULL,
		scopes          text[] NOT NULL,
		status          text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'paused')),
		key_hash        text NOT NULL UNIQUE,
		key_hint        text NOT NULL,
		webhook_secret  text NOT NULL,
		webhook_url     text,
		webhook_ok_at   timestamptz,
		webhook_error   text,
		site            text,
		created_by      uuid REFERENCES users(id) ON DELETE SET NULL,
		created_at      timestamptz NOT NULL DEFAULT now(),
		connected_at    timestamptz,
		last_seen_at    timestamptz,
		last_ip         text
	);
	CREATE INDEX integrations_owner_idx ON integrations (owner_id);

	-- Événements reçus de l'application ; (integration_id, event_id) unique = pas de doublon
	CREATE TABLE integration_events (
		id              bigserial PRIMARY KEY,
		integration_id  uuid NOT NULL REFERENCES integrations(id) ON DELETE CASCADE,
		event_id        text NOT NULL,
		type            text NOT NULL,
		data            jsonb NOT NULL DEFAULT '{}'::jsonb,
		occurred_at     timestamptz NOT NULL,
		received_at     timestamptz NOT NULL DEFAULT now(),
		UNIQUE (integration_id, event_id)
	);
	CREATE INDEX integration_events_recent_idx ON integration_events (integration_id, id DESC);
	CREATE INDEX integration_events_received_idx ON integration_events (received_at);

	-- File d'attente et historique des webhooks envoyés à l'application
	CREATE TABLE webhook_deliveries (
		id               uuid PRIMARY KEY,
		integration_id   uuid NOT NULL REFERENCES integrations(id) ON DELETE CASCADE,
		type             text NOT NULL,
		payload          jsonb NOT NULL,
		status           text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'delivered', 'failed')),
		attempts         integer NOT NULL DEFAULT 0,
		next_attempt_at  timestamptz NOT NULL DEFAULT now(),
		last_status      integer,
		last_error       text,
		duration_ms      integer,
		created_at       timestamptz NOT NULL DEFAULT now(),
		delivered_at     timestamptz
	);
	CREATE INDEX webhook_deliveries_due_idx ON webhook_deliveries (next_attempt_at) WHERE status = 'pending';
	CREATE INDEX webhook_deliveries_recent_idx ON webhook_deliveries (integration_id, created_at DESC);
	`,

	// 11 — médiathèque (Photos, Vidéos, Audio) et historique personnel (Activité)
	`
	CREATE TABLE media (
		file_id      uuid PRIMARY KEY REFERENCES files(id) ON DELETE CASCADE,
		storage_key  text NOT NULL,
		mime         text NOT NULL,
		status       text NOT NULL CHECK (status IN ('working', 'ready', 'failed')),
		has_thumb    boolean NOT NULL DEFAULT false,
		taken_at     timestamptz,
		width        integer,
		height       integer,
		duration     real,
		title        text,
		artist       text,
		album        text,
		error        text,
		indexed_at   timestamptz
	);
	CREATE INDEX files_media_idx ON files (owner_id, created_at DESC)
		WHERE kind = 'file' AND (mime LIKE 'image/%' OR mime LIKE 'video/%' OR mime LIKE 'audio/%');

	-- Pas de clé étrangère sur item_id : l'historique garde le nom d'un fichier effacé
	CREATE TABLE file_activity (
		id             bigserial PRIMARY KEY,
		owner_id       uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
		type           text NOT NULL,
		item_id        uuid NOT NULL,
		item_kind      text NOT NULL,
		item_name      text NOT NULL,
		path           text,
		previous_path  text,
		size           bigint,
		source         text NOT NULL DEFAULT 'web',
		source_id      uuid,
		count          integer NOT NULL DEFAULT 1,
		created_at     timestamptz NOT NULL DEFAULT now()
	);
	CREATE INDEX file_activity_owner_idx ON file_activity (owner_id, created_at DESC, id DESC);
	CREATE INDEX file_activity_item_idx ON file_activity (item_id, id DESC);
	CREATE INDEX file_activity_created_idx ON file_activity (created_at);
	-- Fichiers déjà présents : leur ajout ouvre l'historique
	INSERT INTO file_activity (owner_id, type, item_id, item_kind, item_name, size, created_at)
		SELECT owner_id, 'file.created', id, kind, name, size, created_at FROM files
		 WHERE kind = 'file' AND created_at > now() - interval '180 days' ORDER BY created_at;
	`,

	// 12 — Fichiers : favoris, étiquettes, et liens de partage reliés à l'élément partagé.
	// Le jeton d'un lien reste vérifié par empreinte ; il est aussi gardé chiffré (AES-GCM,
	// clé hors base) pour que le propriétaire puisse recopier son lien.
	`
	CREATE TABLE file_favorites (
		owner_id    uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
		file_id     uuid NOT NULL REFERENCES files(id) ON DELETE CASCADE,
		created_at  timestamptz NOT NULL DEFAULT now(),
		PRIMARY KEY (owner_id, file_id)
	);
	CREATE INDEX file_favorites_file_idx ON file_favorites (file_id);

	CREATE TABLE tags (
		id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
		owner_id    uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
		name        text NOT NULL,
		color       text NOT NULL DEFAULT '#0b5563',
		created_at  timestamptz NOT NULL DEFAULT now()
	);
	CREATE UNIQUE INDEX tags_owner_name_idx ON tags (owner_id, lower(name));

	CREATE TABLE file_tags (
		tag_id      uuid NOT NULL REFERENCES tags(id) ON DELETE CASCADE,
		file_id     uuid NOT NULL REFERENCES files(id) ON DELETE CASCADE,
		created_at  timestamptz NOT NULL DEFAULT now(),
		PRIMARY KEY (tag_id, file_id)
	);
	CREATE INDEX file_tags_file_idx ON file_tags (file_id);

	ALTER TABLE shares ADD COLUMN item_id uuid REFERENCES files(id) ON DELETE SET NULL;
	ALTER TABLE shares ADD COLUMN token_sealed text;
	CREATE INDEX shares_item_idx ON shares (item_id);
	`,

	// 13 — mot de passe oublié : demande validée par un administrateur. Deux secrets, jamais
	// stockés en clair : celui gardé par le navigateur qui a fait la demande, et le lien à usage
	// unique remis par l'administrateur (aussi gardé chiffré pour qu'il puisse le recopier).
	`
	CREATE TABLE password_resets (
		id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
		user_id       uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
		request_hash  text NOT NULL UNIQUE,
		link_hash     text UNIQUE,
		link_sealed   text,
		status        text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected', 'used', 'cancelled')),
		ip            text,
		user_agent    text,
		created_at    timestamptz NOT NULL DEFAULT now(),
		decided_at    timestamptz,
		decided_by    uuid REFERENCES users(id) ON DELETE SET NULL,
		expires_at    timestamptz NOT NULL,
		used_at       timestamptz
	);
	CREATE INDEX password_resets_user_idx ON password_resets (user_id, created_at DESC);
	CREATE INDEX password_resets_status_idx ON password_resets (status, created_at DESC);
	`,
]

export async function migrate(): Promise<void> {
	const client = await pool.connect()
	try {
		await client.query('SELECT pg_advisory_lock(424242)')
		await client.query('CREATE TABLE IF NOT EXISTS schema_migrations (version int PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())')
		const { rows } = await client.query<{ version: number }>('SELECT version FROM schema_migrations')
		const done = new Set(rows.map((r) => r.version))
		for (let i = 0; i < migrations.length; i++) {
			const version = i + 1
			if (done.has(version)) continue
			await client.query('BEGIN')
			try {
				await client.query(migrations[i])
				await client.query('INSERT INTO schema_migrations (version) VALUES ($1)', [version])
				await client.query('COMMIT')
				console.log(`[db] migration ${version} appliquée`)
			} catch (e) {
				await client.query('ROLLBACK')
				throw e
			}
		}
	} finally {
		await client.query('SELECT pg_advisory_unlock(424242)').catch(() => {})
		client.release()
	}
}
