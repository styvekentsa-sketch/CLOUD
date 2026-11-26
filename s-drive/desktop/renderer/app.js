'use strict'
// Fenêtre de S-Drive pour Windows : connexion et état de la synchronisation.
const $ = (id) => document.getElementById(id)
const api = window.sdrive

const fmtBytes = (n) => {
	const u = ['o', 'Ko', 'Mo', 'Go', 'To']
	let i = 0
	while (n >= 1024 && i < u.length - 1) { n /= 1024; i++ }
	return `${i ? n.toLocaleString('fr-FR', { maximumFractionDigits: n < 10 ? 1 : 0 }) : n} ${u[i]}`
}
const ago = (iso) => {
	const s = Math.round((Date.now() - Date.parse(iso)) / 1000)
	if (s < 45) return 'à l’instant'
	if (s < 3600) return `il y a ${Math.round(s / 60)} min`
	if (s < 86400) return `il y a ${Math.round(s / 3600)} h`
	return new Date(iso).toLocaleDateString('fr-FR', { day: 'numeric', month: 'short' })
}
const ACT = {
	upload: ['↑', 'Envoyé'], download: ['↓', 'Reçu'], conflict: ['!', 'Conflit — copie gardée'],
	'delete-remote': ['✕', 'Supprimé du cloud (corbeille S-Drive)'], 'delete-local': ['✕', 'Supprimé du PC (corbeille Windows)'],
}

let last = null
function render(s) {
	last = s
	$('login').hidden = s.connected
	$('home').hidden = !s.connected
	$('top-status').textContent = s.connected ? (s.displayName || s.username) : ''
	if (!s.connected) return

	const syncing = s.phase !== 'idle'
	const kind = s.paused ? 'paused' : s.error ? 'error' : syncing ? 'sync' : 'ok'
	$('state-icon').className = `state-icon state-${kind}`
	$('state-title').textContent = { ok: 'À jour', sync: 'Synchronisation…', paused: 'En pause', error: 'Attention' }[kind]
	$('state-sub').textContent = s.paused ? 'La synchronisation est suspendue.'
		: syncing ? (s.total ? `${s.done} sur ${s.total} élément(s)` : 'Comparaison avec le cloud…')
			: s.lastSync ? `Dernière vérification ${ago(s.lastSync)}` : 'Première synchronisation en préparation…'
	$('progress').hidden = !(syncing && s.total)
	$('progress').firstElementChild.style.width = s.total ? `${Math.round((s.done / s.total) * 100)}%` : '0'

	$('error').hidden = !s.error || !!s.confirm
	$('error').textContent = s.error || ''
	$('confirm').hidden = !s.confirm
	if (s.confirm) {
		const c = s.confirm
		$('confirm-text').textContent = `${c.deleteRemote + c.deleteLocal} élément(s) sur ${c.total} vont être supprimés`
			+ (c.deleteRemote ? ` du cloud (${c.deleteRemote})` : '') + (c.deleteLocal ? ` de ce PC (${c.deleteLocal})` : '')
			+ '. Si ce n’est pas voulu (dossier vidé par erreur, disque débranché), restaurez les fichiers.'
	}

	$('account').textContent = `${s.displayName || s.username} · ${new URL(s.server).host}`
	const u = s.usage
	$('usage').textContent = u ? (u.quota === null ? `${fmtBytes(u.used)} utilisés · illimité` : `${fmtBytes(u.used)} sur ${fmtBytes(u.quota)}`) : '…'
	$('usage-bar').hidden = !u || u.quota === null
	if (u && u.quota) $('usage-bar').firstElementChild.style.width = `${Math.min(100, (u.used / u.quota) * 100)}%`
	$('folder').textContent = s.root

	const list = $('activity')
	list.replaceChildren(...s.activity.slice(0, 30).map((a) => {
		const li = document.createElement('li')
		const [sym, label] = ACT[a.type] || ['•', a.type]
		const i = document.createElement('span'); i.className = `act-icon act-${a.type}`; i.textContent = sym
		const t = document.createElement('div')
		const n = document.createElement('strong'); n.textContent = a.path.split('/').pop(); n.title = a.path
		const m = document.createElement('span'); m.textContent = `${label} · ${ago(a.at)}`
		t.append(n, m)
		li.append(i, t)
		return li
	}))
	$('activity-empty').hidden = s.activity.length > 0
	$('autostart').checked = !!s.autostart
	$('pause').textContent = s.paused ? 'Reprendre' : 'Mettre en pause'
	$('version').textContent = `S-Drive pour Windows ${s.version}`
}

api.onState(render)
api.refresh()
setInterval(() => last && render(last), 30_000) // « il y a … » à jour

$('login-form').addEventListener('submit', async (e) => {
	e.preventDefault()
	const btn = $('login-btn')
	$('login-error').hidden = true
	btn.disabled = true
	btn.textContent = 'Connexion…'
	const r = await api.login($('server').value, $('username').value.trim(), $('password').value)
	btn.disabled = false
	btn.textContent = 'Se connecter'
	$('password').value = ''
	if (!r.ok) { $('login-error').textContent = r.message; $('login-error').hidden = false }
})
document.querySelectorAll('[data-action]').forEach((b) => b.addEventListener('click', () => api.action(b.dataset.action)))
$('pause').addEventListener('click', () => api.action('pause'))
$('folder').addEventListener('click', async () => {
	const r = await api.chooseFolder()
	if (r && r.message) alert(r.message)
})
$('autostart').addEventListener('change', (e) => api.action(e.target.checked ? 'autostart-on' : 'autostart-off'))
$('confirm-yes').addEventListener('click', () => api.confirmDeletes(true))
$('confirm-no').addEventListener('click', () => api.confirmDeletes(false))
$('logout').addEventListener('click', async () => {
	if (confirm('Déconnecter ce PC de S-Drive ? Le dossier local et ses fichiers restent sur le PC, mais ne sont plus synchronisés.')) await api.logout()
})
