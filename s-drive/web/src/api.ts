// Appels à l'API S-Drive (même origine : /api). Les erreurs sont normalisées
// en ApiError (message lisible + erreurs par champ de formulaire).

export type User = {
	id: string
	username: string
	email: string
	displayName: string
	role: 'user' | 'admin'
	createdAt: string
	lastLoginAt: string | null
}

export type AdminUser = User & {
	status: 'active' | 'disabled'
	online: boolean
	lastSeenAt?: string | null
	sessions?: number
	storageUsed?: number
	storageQuota?: number | null
}

export type RegistrationMode = 'open' | 'invite' | 'closed'

export type ServerConfig = {
	appName: string
	registrationMode: RegistrationMode
	registrationEnabled: boolean
	passwordMinLength: number
	maxUploadBytes: number | null
	maintenance: { enabled: boolean; message: string }
}

export class ApiError extends Error {
	constructor(
		public status: number,
		public code: string,
		message: string,
		public fields: Record<string, string> = {},
		public retryAfter = 0,
	) {
		super(message)
	}
}

async function request<T>(method: string, path: string, body?: unknown): Promise<T> {
	let res: Response
	try {
		res = await fetch(path, {
			method,
			credentials: 'same-origin',
			headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
			body: body !== undefined ? JSON.stringify(body) : undefined,
		})
	} catch {
		throw new ApiError(0, 'network',
			'Impossible de joindre S-Drive. Vérifiez votre connexion, et que le PC serveur et Docker Desktop sont allumés.')
	}
	const data = await res.json().catch(() => ({}))
	// Nginx répond mais le serveur Node.js est arrêté ou en cours de démarrage
	// Mode maintenance activé pendant la navigation : l'interface bascule sur l'écran de maintenance
	if (res.status === 503 && data.error === 'maintenance') {
		window.dispatchEvent(new CustomEvent('sdrive:maintenance', { detail: data.message }))
	}
	if (res.status >= 502 && res.status <= 504 && !data.message) {
		throw new ApiError(res.status, 'unavailable',
			'S-Drive ne répond pas pour le moment (serveur arrêté ou en cours de démarrage). Réessayez dans une minute.')
	}
	if (!res.ok) {
		throw new ApiError(
			res.status,
			data.error ?? 'error',
			data.message ?? 'Une erreur est survenue.',
			data.fields ?? {},
			data.retryAfter ?? 0,
		)
	}
	return data as T
}

export const api = {
	config: () => request<ServerConfig>('GET', '/api/auth/config'),
	me: () => request<{ user: User }>('GET', '/api/auth/me'),
	login: (login: string, password: string, remember: boolean) =>
		request<{ user: User }>('POST', '/api/auth/login', { login, password, remember }),
	register: (data: { username: string; email: string; displayName: string; password: string; remember: boolean; invitation?: string }) =>
		request<{ user: User }>('POST', '/api/auth/register', data),
	logout: () => request<{ ok: true }>('POST', '/api/auth/logout'),
	adminUsers: (filters: Record<string, string> = {}) =>
		request<{ users: AdminUser[]; summary: { total: number; online: number; activeToday: number } }>(
			'GET', `/api/admin/users${qs(filters)}`),
	createUser: (data: { username: string; email: string; displayName: string; password: string; role: 'user' | 'admin' }) =>
		request<{ user: AdminUser }>('POST', '/api/admin/users', data),
	updateUser: (id: string, changes: { role?: 'user' | 'admin'; status?: 'active' | 'disabled'; displayName?: string; storageQuota?: number | null }) =>
		request<{ user: AdminUser }>('PATCH', `/api/admin/users/${encodeURIComponent(id)}`, changes),
	deleteUser: (id: string) => request<{ ok: true }>('DELETE', `/api/admin/users/${encodeURIComponent(id)}`),
	revokeUserSessions: (id: string) =>
		request<{ revoked: number }>('POST', `/api/admin/users/${encodeURIComponent(id)}/revoke-sessions`),
	sessions: () => request<{ sessions: AdminSession[] }>('GET', '/api/admin/sessions'),
	revokeSession: (id: string) => request<{ ok: true }>('DELETE', `/api/admin/sessions/${encodeURIComponent(id)}`),
	overview: (days: number) => request<Overview>('GET', `/api/admin/overview?days=${days}`),
	events: (filters: Record<string, string | number | undefined> = {}) =>
		request<{ events: SecurityEvent[]; nextBefore: number | null }>('GET', `/api/admin/events${qs(filters)}`),
	system: () => request<SystemInfo>('GET', '/api/admin/system'),
	resources: () => request<ServerResources>('GET', '/api/admin/resources'),
	storage: () => request<StorageInfo>('GET', '/api/admin/storage'),
	myStorage: () => request<{ used: number; quota: number | null }>('GET', '/api/me/storage'),
	shares: (filters: Record<string, string> = {}) => request<{ shares: Share[] }>('GET', `/api/admin/shares${qs(filters)}`),
	shareStats: () => request<ShareStats>('GET', '/api/admin/shares/stats'),
	revokeShare: (id: string) => request<{ ok: true }>('DELETE', `/api/admin/shares/${encodeURIComponent(id)}`),
	maintenance: () => request<MaintenanceInfo>('GET', '/api/admin/maintenance/storage'),
	purgeTrash: () => request<PurgeResult>('POST', '/api/admin/maintenance/trash/purge', { olderThanDays: 30 }),
	scanOrphans: () => request<ScanResult>('POST', '/api/admin/maintenance/orphans/scan', {}),
	cleanOrphans: (removeMissing: boolean) => request<CleanResult>('POST', '/api/admin/maintenance/orphans/clean', { removeMissing }),
	settings: () => request<SettingsPayload>('GET', '/api/admin/settings'),
	saveSettings: (s: Partial<PlatformSettings> & { expectedUpdatedAt?: string }) => request<SettingsPayload>('PUT', '/api/admin/settings', s),
	invitations: () => request<{ invitations: Invitation[] }>('GET', '/api/admin/invitations'),
	createInvitation: (d: { email?: string; note?: string; days: 1 | 7 | 30 }) =>
		request<{ id: string; token: string; expiresAt: string }>('POST', '/api/admin/invitations', d),
	revokeInvitation: (id: string) => request<{ ok: true }>('DELETE', `/api/admin/invitations/${encodeURIComponent(id)}`),
	invitationInfo: (token: string) =>
		request<{ valid: boolean; email?: string | null; expiresAt?: string; reason?: string }>('GET', `/api/auth/invitation${qs({ token })}`),
	preferences: () => request<{ preferences: Preferences }>('GET', '/api/me/preferences'),
	changePassword: (currentPassword: string, newPassword: string) =>
		request<{ ok: true; otherSessionsClosed: number }>('POST', '/api/me/password', { currentPassword, newPassword }),
	savePreferences: (p: Preferences) => request<{ preferences: Preferences }>('PUT', '/api/me/preferences', p),
	// --- Intégrations (API et webhooks) ---
	integrations: () => request<{ integrations: Integration[] }>('GET', '/api/admin/integrations'),
	createIntegration: (d: { name: string; ownerId: string; rootFolder: string; scopes: IntegrationScope[] }) =>
		request<IntegrationSecrets>('POST', '/api/admin/integrations', d),
	updateIntegration: (id: string, d: { name?: string; status?: 'active' | 'paused'; scopes?: IntegrationScope[] }) =>
		request<{ ok: true }>('PATCH', `/api/admin/integrations/${id}`, d),
	rotateIntegration: (id: string) => request<IntegrationSecrets>('POST', `/api/admin/integrations/${id}/rotate`),
	deleteIntegration: (id: string) => request<{ ok: true }>('DELETE', `/api/admin/integrations/${id}`),
	pingIntegration: (id: string) => request<{ deliveryId: string }>('POST', `/api/admin/integrations/${id}/ping`),
	retryIntegration: (id: string) => request<{ retried: number }>('POST', `/api/admin/integrations/${id}/retry`),
	integrationActivity: (id: string) => request<IntegrationActivity>('GET', `/api/admin/integrations/${id}/activity`),
	// --- Mots de passe d'application ---
	appPasswords: () => request<{ appPasswords: AppPassword[] }>('GET', '/api/me/app-passwords'),
	createAppPassword: (name: string) =>
		request<AppPassword & { password: string; username: string }>('POST', '/api/me/app-passwords', { name }),
	revokeAppPassword: (id: string) => request<{ ok: true }>('DELETE', `/api/me/app-passwords/${encodeURIComponent(id)}`),
	// --- Barre du haut ---
	contacts: (q = '') => request<{ contacts: Contact[] }>('GET', `/api/contacts${qs({ q })}`),
	notifications: () => request<{ items: AppNotification[]; unread: number }>('GET', '/api/me/notifications'),
	markNotificationsRead: () => request<{ ok: true }>('POST', '/api/me/notifications/read', {}),
	// --- Médiathèque et activité ---
	media: (kind: MediaKind, before: string | null, limit = 200) =>
		request<{ items: MediaItem[]; next: string | null; total?: number; bytes?: number }>('GET', `/api/media${qs({ kind, before: before ?? undefined, limit })}`),
	activity: (filter: ActivityFilter, q: string, before: string | null) =>
		request<{ items: ActivityEntry[]; next: string | null }>('GET', `/api/activity${qs({ filter, q, before: before ?? undefined })}`),
	// --- Fichiers ---
	listFolder: (folder: string | null) => request<FolderListing>('GET', `/api/files${qs({ folder: folder ?? 'root' })}`),
	recentFiles: () => request<{ items: FileItem[] }>('GET', '/api/files/recent'),
	searchFiles: (q: string) => request<{ items: FileItem[] }>('GET', `/api/files/search${qs({ q })}`),
	trash: () => request<{ items: FileItem[] }>('GET', '/api/files/trash'),
	createFolder: (parentId: string | null, name: string) => request<FileItem>('POST', '/api/files/folder', { parentId, name }),
	updateFile: (id: string, change: { name?: string; parentId?: string | null }) =>
		request<FileItem>('PATCH', `/api/files/${encodeURIComponent(id)}`, change),
	trashFile: (id: string) => request<{ ok: true }>('DELETE', `/api/files/${encodeURIComponent(id)}`),
	restoreFile: (id: string) => request<FileItem>('POST', `/api/files/${encodeURIComponent(id)}/restore`),
	deleteForever: (id: string) => request<{ items: number; bytes: number }>('DELETE', `/api/files/${encodeURIComponent(id)}/forever`),
	emptyTrash: () => request<{ items: number; bytes: number }>('DELETE', '/api/files/trash'),
	requestPasswordReset: (login: string) => request<{ request: string }>('POST', '/api/auth/password-reset', { login }),
	passwordResetStatus: (token: string) => request<{ status: ResetStatus; displayName?: string; username?: string; via?: 'request' | 'link' }>('POST', '/api/auth/password-reset/status', { token }),
	completePasswordReset: (token: string, password: string) => request<{ ok: true; username: string }>('POST', '/api/auth/password-reset/complete', { token, password }),
	passwordResets: (status: 'pending' | 'all') => request<{ requests: PasswordResetRequest[] }>('GET', `/api/admin/password-resets${qs({ status })}`),
	approvePasswordReset: (id: string) => request<{ token: string }>('POST', `/api/admin/password-resets/${encodeURIComponent(id)}/approve`),
	rejectPasswordReset: (id: string) => request<{ ok: true }>('POST', `/api/admin/password-resets/${encodeURIComponent(id)}/reject`),
	favorites: () => request<{ items: FileItem[] }>('GET', '/api/files/favorites'),
	setFavorite: (id: string, favorite: boolean) => request<{ ok: true }>('PUT', `/api/files/${encodeURIComponent(id)}/favorite`, { favorite }),
	folderTree: (parent: string | null) => request<{ items: TreeFolder[] }>('GET', `/api/files/folders${qs({ parent: parent ?? 'root' })}`),
	tags: () => request<{ tags: (Tag & { count: number })[] }>('GET', '/api/tags'),
	createTag: (name: string, color: string) => request<Tag>('POST', '/api/tags', { name, color }),
	updateTag: (id: string, name: string, color: string) => request<Tag>('PATCH', `/api/tags/${encodeURIComponent(id)}`, { name, color }),
	deleteTag: (id: string) => request<{ ok: true }>('DELETE', `/api/tags/${encodeURIComponent(id)}`),
	tagFiles: (id: string) => request<{ tag: Tag; items: FileItem[] }>('GET', `/api/tags/${encodeURIComponent(id)}/files`),
	setFileTags: (id: string, tagIds: string[]) => request<{ tags: Tag[] }>('PUT', `/api/files/${encodeURIComponent(id)}/tags`, { tagIds }),
	myShares: (item?: string) => request<{ shares: MyShare[] }>('GET', `/api/shares${item ? qs({ item }) : ''}`),
	createShare: (itemId: string, opts: { password?: string | null; expiresAt?: string | null }) => request<MyShare>('POST', '/api/shares', { itemId, ...opts }),
	updateShare: (id: string, change: { password?: string | null; expiresAt?: string | null }) => request<MyShare>('PATCH', `/api/shares/${encodeURIComponent(id)}`, change),
	deleteShare: (id: string) => request<{ ok: true }>('DELETE', `/api/shares/${encodeURIComponent(id)}`),
	publicShare: (token: string, opts: { dir?: string; k?: string }) => request<PublicShare>('GET', `/api/public/shares/${encodeURIComponent(token)}${qs(opts)}`),
	unlockShare: (token: string, password: string) => request<{ access: string }>('POST', `/api/public/shares/${encodeURIComponent(token)}/unlock`, { password }),

}

export type AppPassword = { id: string; name: string; createdAt: string; lastUsedAt: string | null; lastIp: string | null }

export type Contact = {
	id: string
	username: string
	displayName: string
	role: 'user' | 'admin'
	online: boolean
	lastSeenAt: string | null
	email?: string
}

export type AppNotification = {
	id: string
	kind: 'new_device' | 'login_failures' | 'password_changed' | 'sessions_revoked' | 'account_changed' | 'storage' | 'password_reset' | 'reset_request'
	tone: 'info' | 'warning' | 'critical'
	title: string
	text: string
	at: string
	link?: string
	unread: boolean
}

// --- Fichiers ------------------------------------------------------------------

export type FileItem = {
	id: string
	parentId: string | null
	kind: 'file' | 'folder'
	name: string
	size: number
	mime: string | null
	createdAt: string
	updatedAt: string
	trashedAt: string | null
	/** Renseignés par les listes de Fichiers (dossier, récents, recherche, favoris, étiquettes). */
	favorite?: boolean
	tags?: Tag[]
	shared?: boolean
}

export type Tag = { id: string; name: string; color: string }
export const TAG_COLORS = ['#0b5563', '#2563eb', '#7c3aed', '#db2777', '#dc2626', '#ea580c', '#ca8a04', '#16a34a', '#64748b']
export type TreeFolder = FileItem & { folders: number; files: number }

export type MyShare = {
	id: string
	itemId: string | null
	parentId: string | null
	itemType: 'file' | 'folder'
	itemName: string
	itemPath: string
	size: number | null
	mime: string | null
	/** null pour un lien créé avant cette version (non recopiable). */
	token: string | null
	protected: boolean
	expiresAt: string | null
	createdAt: string
	views: number
	downloads: number
	lastAccessAt: string | null
	status: 'active' | 'expired' | 'revoked'
	available: boolean
}
export const shareUrl = (token: string) => `${location.origin}/s/${token}`

export type PublicItem = { id: string; kind: 'file' | 'folder'; name: string; size: number; mime: string | null; updatedAt: string }
export type PublicShare = {
	share: { name: string; type: 'file' | 'folder'; owner: string; expiresAt: string | null; protected: boolean }
	item: PublicItem
	path?: { id: string; name: string }[]
	items?: PublicItem[]
}
export const publicFileUrl = (token: string, opts: { item?: string; k?: string; inline?: boolean }) =>
	`/api/public/shares/${encodeURIComponent(token)}/content${qs({ item: opts.item, k: opts.k || undefined, inline: opts.inline ? '1' : undefined })}`

export type ResetStatus = 'pending' | 'approved' | 'rejected' | 'used' | 'cancelled' | 'expired'
export type PasswordResetRequest = {
	id: string
	status: ResetStatus
	ip: string | null
	userAgent: string | null
	createdAt: string
	decidedAt: string | null
	decidedBy: string | null
	expiresAt: string
	usedAt: string | null
	/** Lien à usage unique (demande validée, encore utilisable). */
	token: string | null
	user: { id: string; username: string; displayName: string; email: string; status: 'active' | 'disabled' }
}
export const resetUrl = (token: string) => `${location.origin}/mot-de-passe/${token}`

export type MediaKind = 'photo' | 'video' | 'audio'
export type MediaItem = FileItem & {
	/** Date de prise de vue, sinon d'ajout. */
	at: string
	v: string
	ready: boolean
	thumb: boolean
	width: number | null
	height: number | null
	duration: number | null
	title: string | null
	artist: string | null
	album: string | null
}
export const thumbUrl = (i: Pick<MediaItem, 'id' | 'v'>, size: 'grid' | 'large') => `/api/media/${i.id}/thumb?size=${size}&v=${i.v}`

export type ActivityFilter = 'all' | 'added' | 'changed' | 'removed' | 'security'
export type ActivityEntry = {
	id: string
	at: string
	type: string
	count: number
	item?: { id: string; kind: 'file' | 'folder'; name: string; path: string | null; previousPath: string | null; size: number | null; state: 'live' | 'trashed' | 'gone'; parentId: string | null }
	source?: 'web' | 'desktop' | 'webdav' | 'api'
	sourceName?: string | null
	ip?: string | null
	userAgent?: string | null
	meta?: Record<string, unknown>
	actor?: string | null
}

export type FolderListing = { folder: FileItem | null; path: { id: string; name: string }[]; items: FileItem[] }

export const fileUrl = (id: string, inline = false) => `/api/files/${encodeURIComponent(id)}/content${inline ? '?inline=1' : ''}`

/**
 * Envoi d'un fichier en flux brut, avec progression (XMLHttpRequest : fetch ne donne
 * pas la progression d'un envoi). Renvoie une promesse et une fonction d'annulation.
 */
export function uploadFile(folder: string | null, file: File, onProgress: (sent: number) => void) {
	const xhr = new XMLHttpRequest()
	const done = new Promise<FileItem & { usage: { used: number; quota: number | null } }>((resolve, reject) => {
		xhr.open('PUT', `/api/files/upload${qs({ folder: folder ?? 'root', name: file.name })}`)
		xhr.setRequestHeader('Content-Type', 'application/octet-stream')
		xhr.setRequestHeader('X-SDrive-Upload', '1')
		xhr.upload.onprogress = (e) => onProgress(e.loaded)
		xhr.onload = () => {
			let data: { message?: string; error?: string } = {}
			try { data = JSON.parse(xhr.responseText) } catch { /* réponse vide */ }
			if (xhr.status >= 200 && xhr.status < 300) resolve(data as FileItem & { usage: { used: number; quota: number | null } })
			else reject(new ApiError(xhr.status, data.error ?? 'error', data.message ?? (xhr.status === 413
				? 'Fichier trop volumineux ou espace insuffisant.' : 'L’envoi a échoué.')))
		}
		xhr.onerror = () => reject(new ApiError(0, 'network', 'Connexion perdue pendant l’envoi.'))
		xhr.onabort = () => reject(new ApiError(0, 'aborted', 'Envoi annulé.'))
		xhr.send(file)
	})
	return { done, cancel: () => xhr.abort() }
}

function qs(params: Record<string, string | number | undefined>): string {
	const entries = Object.entries(params).filter(([, v]) => v !== undefined && v !== '')
	return entries.length ? '?' + new URLSearchParams(entries.map(([k, v]) => [k, String(v)])).toString() : ''
}

// --- Types de l'administration -------------------------------------------------

export type AdminUserFull = AdminUser & { lastSeenAt: string | null; sessions: number }

export type AdminSession = {
	id: string
	createdAt: string
	expiresAt: string
	lastSeenAt: string
	ip: string | null
	userAgent: string | null
	current: boolean
	online: boolean
	user: { id: string; username: string; displayName: string; role: 'user' | 'admin' }
}

export type Kpi = { value: number; previous?: number; delta?: number | null; added?: number }

export type DayPoint = { day: string; logins: number; failures: number; signups: number; active: number; total: number }

export type Overview = {
	days: number
	timezone: string
	generatedAt: string
	kpis: {
		totalUsers: Kpi
		online: Kpi
		sessions: Kpi
		activeUsers: Kpi
		signups: Kpi
		logins: Kpi
		failures: Kpi
	}
	series: DayPoint[]
	heatmap: { dow: number; hour: number; n: number }[]
	topFailures: { login: string | null; attempts: number; ips: number; lastAt: string; existing: boolean }[]
	blocks: { ip: string; login: string | null; seconds: number; failures: number }[]
	roles: { admins: number; users: number; disabled: number }
}

export type SecurityEvent = {
	id: number
	type: string
	createdAt: string
	ip: string | null
	userAgent: string | null
	meta: Record<string, unknown>
	user: { id: string; username: string | null; displayName: string | null } | null
	actor: { id: string; username: string; displayName: string } | null
}

export type IntegrationScope = 'events:write' | 'files:read' | 'files:write' | 'files:delete'
export type IntegrationSecrets = { id: string; key: string; webhookSecret: string }
export type Integration = {
	id: string
	name: string
	keyHint: string
	rootFolder: string
	scopes: IntegrationScope[]
	status: 'active' | 'paused'
	site: string | null
	webhookUrl: string | null
	webhookOkAt: string | null
	webhookError: string | null
	createdAt: string
	connectedAt: string | null
	lastSeenAt: string | null
	lastIp: string | null
	owner: { id: string; username: string; displayName: string; used: number; quota: number | null }
	events24h: number
	pending: number
	failed: number
}
export type IntegrationActivity = {
	events: { id: number; type: string; data: Record<string, unknown>; occurredAt: string; receivedAt: string }[]
	deliveries: {
		id: string; type: string; data: Record<string, unknown>; status: 'pending' | 'delivered' | 'failed'; attempts: number
		lastStatus: number | null; lastError: string | null; durationMs: number | null
		createdAt: string; deliveredAt: string | null; nextAttemptAt: string | null
	}[]
}

export type ServerResources = {
	disk: { total: number; free: number; used: number; path: string } | null
	sdrive: { files: number; database: number }
	memory: { total: number; available: number; used: number; swapTotal: number; swapFree: number }
	cpu: { cores: number; model: string; load: number[] }
	host: { platform: string; uptimeSeconds: number }
	measuredAt: string
}

export type SystemInfo = {
	app: { name: string; version: string; node: string; startedAt: string; uptimeSeconds: number }
	process: { rss: number; heapUsed: number; heapTotal: number }
	host: { platform: string; cpus: number; load: number[]; totalMem: number; freeMem: number; uptimeSeconds: number }
	database: { version: string; sizeBytes: number; connections: number; latencyMs: number }
	counts: { users: number; sessions: number; events: number; firstEvent: string | null }
	settings: {
		registrationMode: RegistrationMode
		defaultQuotaBytes: number | null
		maxUploadBytes: number | null
		maintenance: { enabled: boolean; message: string }
		passwordMinLength: number
		sessionHours: number
		rememberDays: number
		timezone: string
		eventRetentionDays: number
	}
}

export type WidgetSize = 3 | 4 | 6 | 8 | 12
export type Preferences = {
	dashboard?: { widgets: { id: string; size: WidgetSize }[]; days: 7 | 30 | 90 }
	appearance?: import('./prefs').Appearance
	notifications?: import('./prefs').Notifications
	display?: import('./prefs').Display
}

export type StorageInfo = {
	used: number
	allocated: number
	unlimitedUsers: number
	fullUsers: number
	nearFullUsers: number
	users: number
	defaultQuota: number | null
	disk: { total: number; free: number; used: number; path: string } | null
	top: { id: string; username: string; displayName: string; role: string; status: string; used: number; quota: number | null }[]
}

export type Share = {
	id: string
	itemType: 'file' | 'folder'
	itemName: string
	itemPath: string
	createdAt: string
	expiresAt: string | null
	revokedAt: string | null
	revokedBy: { username: string; displayName: string } | null
	protected: boolean
	views: number
	downloads: number
	lastAccessAt: string | null
	status: 'active' | 'expired' | 'revoked'
	owner: { id: string; username: string; displayName: string }
}

export type ShareStats = {
	active: number
	unprotected: number
	noExpiry: number
	expiringSoon: number
	expired: number
	revoked: number
	createdLast7Days: number
	views: number
	downloads: number
	owners: number
}

export type PurgePreview = { olderThanDays: number; items: number; files: number; bytes: number; owners: number }
export type PurgeResult = PurgePreview & { unlinkFailed: number }
export type ScanSummary = {
	orphanFiles: number
	orphanBytes: number
	missingFiles: number
	missingBytes: number
	staleTempFiles: number
	staleTempBytes: number
	diskFiles: number
	dbFiles: number
	storageLooksMissing: boolean
}
export type ScanResult = ScanSummary & {
	orphans: { owner: string | null; key: string; size: number; modifiedAt: string }[]
	missing: { owner: string | null; key: string; size: number }[]
	staleTemp: { name: string; size: number; modifiedAt: string }[]
}
export type CleanResult = {
	orphanFiles: number
	orphanBytes: number
	tempFiles: number
	tempBytes: number
	missingRemoved: number
	missingBytes: number
	missingFound: number
	skippedMissing: boolean
}
type Stamp = { at: string; actor: string | null }
export type MaintenanceInfo = {
	active: { bytes: number; files: number; folders: number }
	trash: { bytes: number; files: number; owners: number }
	temp: { bytes: number; files: number; staleBytes: number; staleFiles: number }
	purge: PurgePreview
	disk: { total: number; free: number; used: number } | null
	running: string | null
	lastScan: (Stamp & ScanSummary) | null
	lastClean: (Stamp & CleanResult) | null
	lastPurge: (Stamp & PurgeResult) | null
}

export type PlatformSettings = {
	registrationMode: RegistrationMode
	defaultQuotaBytes: number | null
	maxUploadBytes: number | null
	maintenance: { enabled: boolean; message: string }
}
export type SettingsPayload = {
	settings: PlatformSettings
	updatedAt: string
	updatedBy: { username: string; displayName: string } | null
	onlineNonAdmins: number
}
export type Invitation = {
	id: string
	email: string | null
	note: string | null
	createdAt: string
	expiresAt: string
	usedAt: string | null
	revokedAt: string | null
	createdBy: string | null
	usedBy: { username: string; displayName: string } | null
	state: 'pending' | 'used' | 'revoked' | 'expired'
}
