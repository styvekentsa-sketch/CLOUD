import { pool } from '../db.js'
import { addChangeListener, type FileChange } from '../storage/changes.js'

// Historique personnel : chaque changement de fichier, d'où qu'il vienne (navigateur, WebDAV,
// application Windows, application reliée). Visible seulement par le propriétaire du compte.

export const ACTIVITY_DAYS = 180

/** Fichiers de service créés par les systèmes : pas des actions de la personne. */
const NOISE = /^(\.DS_Store|\._.*|Thumbs\.db|desktop\.ini|~\$.*|\.~lock\..*|.*\.(tmp|part|crdownload))$/i

async function record(c: FileChange): Promise<void> {
	if (NOISE.test(c.item.name)) return
	const path = c.path.slice(0, -1).map((p) => p.name).join('/')
	const previous = c.previousPath ? c.previousPath.map((p) => p.name).join('/') : null
	// Enregistrements répétés d'un même document (Word, synchronisation…) : une seule ligne
	if (c.type === 'file.updated') {
		const { rowCount } = await pool.query(
			`UPDATE file_activity SET created_at = now(), size = $4, count = count + 1
			  WHERE id = (SELECT id FROM file_activity WHERE owner_id = $1 AND item_id = $2 AND created_at > now() - interval '15 minutes'
			               ORDER BY id DESC LIMIT 1)
			    AND type IN ('file.updated', 'file.created') AND source = $3`,
			[c.ownerId, c.item.id, c.source, c.item.size],
		)
		if (rowCount) return
	}
	await pool.query(
		`INSERT INTO file_activity (owner_id, type, item_id, item_kind, item_name, path, previous_path, size, source, source_id)
		 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
		[c.ownerId, c.type, c.item.id, c.item.kind, c.item.name, path, previous, c.item.size, c.source, c.origin],
	)
}

export function startActivity(): void {
	addChangeListener({ wants: async () => true, handle: record })
}

export async function purgeActivity(): Promise<void> {
	await pool.query('DELETE FROM file_activity WHERE created_at < now() - make_interval(days => $1)', [ACTIVITY_DAYS])
}
