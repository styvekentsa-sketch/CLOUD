'use strict'
// =============================================================================
//  S-Drive pour Windows — processus principal (Electron).
//  Icône dans la zone de notification, fenêtre d'état, synchronisation du dossier
//  « S-Drive » (surveillance en temps réel + vérification du cloud chaque minute).
// =============================================================================

const { app, BrowserWindow, Tray, Menu, ipcMain, shell, dialog, safeStorage, nativeImage, Notification, powerMonitor } = require('electron')
const path = require('node:path')
const fs = require('node:fs')
const fsp = require('node:fs/promises')
const os = require('node:os')
const { Remote } = require('./remote')
const { SyncEngine } = require('./sync')

const APP_ID = 'net.sdrive.desktop'
const REMOTE_POLL_MS = 60_000
const WATCH_DEBOUNCE_MS = 3_000
const ACTIVITY_MAX = 60

// Mode test isolé (développement) : profil séparé, dossier synchronisé dans ce profil,
// aucune inscription au démarrage de Windows. Jamais actif dans l'application installée.
const TEST_PROFILE = !app.isPackaged ? process.env.SDRIVE_PROFILE : undefined
if (TEST_PROFILE) app.setPath('userData', TEST_PROFILE)
const setAutostart = (on) => { if (!TEST_PROFILE) app.setLoginItemSettings(on ? { openAtLogin: true, args: ['--hidden'] } : { openAtLogin: false }) }
const defaultRoot = () => (TEST_PROFILE ? path.join(TEST_PROFILE, 'S-Drive') : path.join(os.homedir(), 'S-Drive'))

app.setAppUserModelId(APP_ID)
if (!app.requestSingleInstanceLock()) app.quit()

const userData = () => app.getPath('userData')
const configPath = () => path.join(userData(), 'config.json')
const statePath = () => path.join(userData(), 'state.json')
const assets = (f) => path.join(__dirname, '..', 'assets', f)

let win = null
let tray = null
let engine = null
let watcher = null
let pollTimer = null
let debounce = null
let quitting = false
let config = null           // { server, username, secret (chiffré), root, paused, displayName }
const status = { phase: 'idle', label: 'Non connecté', done: 0, total: 0, lastSync: null, error: null, usage: null, activity: [], confirm: null, invalid: [] }

// --- Configuration (mot de passe d'application chiffré par Windows : DPAPI via safeStorage) ---
function loadConfig() {
	try { config = JSON.parse(fs.readFileSync(configPath(), 'utf8')) } catch { config = null }
}
function saveConfig() {
	fs.mkdirSync(userData(), { recursive: true })
	fs.writeFileSync(configPath(), JSON.stringify(config, null, 2))
}
const encrypt = (s) => (safeStorage.isEncryptionAvailable() ? 'enc:' + safeStorage.encryptString(s).toString('base64') : 'raw:' + Buffer.from(s).toString('base64'))
const decrypt = (s) => (s.startsWith('enc:') ? safeStorage.decryptString(Buffer.from(s.slice(4), 'base64')) : Buffer.from(s.slice(4), 'base64').toString())

// --- État affiché (fenêtre + icône) ---
function push() {
	const view = { ...status, connected: !!config, server: config?.server, username: config?.username, displayName: config?.displayName, root: config?.root, paused: !!config?.paused, autostart: app.getLoginItemSettings().openAtLogin, version: app.getVersion() }
	win?.webContents.send('state', view)
	updateTray()
}
function setStatus(patch) { Object.assign(status, patch); push() }

function updateTray() {
	if (!tray) return
	const label = !config ? 'Non connecté' : config.paused ? 'En pause' : status.error ? 'Erreur de synchronisation' : status.phase !== 'idle' ? (status.total ? `Synchronisation… ${status.done}/${status.total}` : 'Synchronisation…') : 'À jour'
	tray.setToolTip(`S-Drive — ${label}`)
	tray.setImage(trayIcon(!config || status.error ? 'error' : config.paused ? 'paused' : status.phase !== 'idle' ? 'sync' : 'ok'))
	tray.setContextMenu(Menu.buildFromTemplate([
		{ label: `S-Drive — ${label}`, enabled: false },
		{ type: 'separator' },
		{ label: 'Ouvrir le dossier S-Drive', enabled: !!config, click: () => shell.openPath(config.root) },
		{ label: 'Ouvrir S-Drive dans le navigateur', enabled: !!config, click: () => shell.openExternal(config.server + '/fichiers') },
		{ label: 'Afficher la fenêtre', click: showWindow },
		{ type: 'separator' },
		{ label: 'Synchroniser maintenant', enabled: !!config && !config.paused, click: () => schedule(0) },
		{ label: config?.paused ? 'Reprendre la synchronisation' : 'Mettre en pause', enabled: !!config, click: togglePause },
		{ type: 'separator' },
		{ label: 'Quitter S-Drive', click: () => { quitting = true; app.quit() } },
	]))
}

// Icône de la zone de notification : logo + pastille d'état dessinée à la volée
function trayIcon(kind) {
	const img = nativeImage.createFromPath(assets('tray.png'))
	if (img.isEmpty()) return nativeImage.createEmpty()
	const dots = { ok: null, sync: [33, 150, 243], paused: [158, 158, 158], error: [229, 57, 53] }
	const c = dots[kind]
	if (!c) return img
	const size = img.getSize()
	const bmp = Buffer.from(img.toBitmap())
	const r = Math.round(size.width * 0.22), cx = size.width - r - 1, cy = size.height - r - 1
	for (let y = 0; y < size.height; y++) for (let x = 0; x < size.width; x++) {
		const d = Math.hypot(x - cx, y - cy)
		if (d <= r + 1) {
			const i = (y * size.width + x) * 4
			if (d <= r) { bmp[i] = c[2]; bmp[i + 1] = c[1]; bmp[i + 2] = c[0]; bmp[i + 3] = 255 } else { bmp[i] = 255; bmp[i + 1] = 255; bmp[i + 2] = 255; bmp[i + 3] = 255 }
		}
	}
	return nativeImage.createFromBitmap(bmp, size)
}

function showWindow() {
	if (!win) createWindow()
	win.show()
	win.focus()
}

function createWindow() {
	win = new BrowserWindow({
		width: 440,
		height: 660,
		minWidth: 380,
		minHeight: 520,
		title: 'S-Drive',
		icon: assets('icon.png'),
		backgroundColor: '#0A3F48',
		autoHideMenuBar: true,
		show: false,
		webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, sandbox: true, nodeIntegration: false },
	})
	win.removeMenu()
	win.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'))
	win.once('ready-to-show', () => { if (!process.argv.includes('--hidden')) win.show(); push() })
	// Fermer la fenêtre = rester dans la zone de notification (la synchronisation continue)
	win.on('close', (e) => {
		if (!quitting) {
			e.preventDefault()
			win.hide()
			if (!config?.closeHintShown && config) {
				config.closeHintShown = true
				saveConfig()
				notify('S-Drive continue en arrière-plan', 'La synchronisation reste active. Retrouvez S-Drive près de l’horloge.')
			}
		}
	})
	// Liens externes : navigateur par défaut, jamais dans la fenêtre
	win.webContents.setWindowOpenHandler(({ url }) => { if (/^https:\/\//.test(url)) shell.openExternal(url); return { action: 'deny' } })
	win.webContents.on('will-navigate', (e) => e.preventDefault())
}

function notify(title, body) {
	if (Notification.isSupported()) new Notification({ title, body, icon: assets('icon.png'), silent: true }).show()
}

// --- Synchronisation ---
function addActivity(a) {
	status.activity.unshift(a)
	status.activity.length = Math.min(status.activity.length, ACTIVITY_MAX)
}

function startEngine() {
	stopEngine()
	if (!config) return
	fs.mkdirSync(config.root, { recursive: true })
	const remote = new Remote({ server: config.server, username: config.username, password: decrypt(config.secret) })
	engine = new SyncEngine({ remote, root: config.root, statePath: statePath(), device: os.hostname(), trashLocal: (abs) => shell.trashItem(abs) })
	engine.on('phase', (p) => setStatus({ phase: p, ...(p === 'idle' ? { done: 0, total: 0 } : {}) }))
	engine.on('progress', (p) => setStatus({ done: p.done, total: p.total }))
	engine.on('activity', (a) => { addActivity(a); push() })
	engine.on('confirm', (c) => setStatus({ confirm: c }))
	// Surveillance du dossier en temps réel (Windows : récursif natif)
	try {
		watcher = fs.watch(config.root, { recursive: true }, (_e, file) => {
			if (file && /(^|[\\/])(\.~sdrive-|desktop\.ini$|~\$)/i.test(file)) return
			schedule(WATCH_DEBOUNCE_MS)
		})
	} catch { /* sans surveillance : la vérification périodique suffit */ }
	pollTimer = setInterval(() => schedule(0), REMOTE_POLL_MS)
	schedule(500)
}

function stopEngine() {
	watcher?.close()
	watcher = null
	clearInterval(pollTimer)
	clearTimeout(debounce)
	engine = null
}

function schedule(ms) {
	if (!engine || config?.paused) return
	clearTimeout(debounce)
	debounce = setTimeout(runSync, ms)
}

async function runSync() {
	if (!engine || config?.paused) return
	if (engine.running) return schedule(5000)
	const r = await engine.run()
	if (r.skipped) return
	if (r.ok) {
		setStatus({ error: null, lastSync: new Date().toISOString(), usage: r.usage ?? status.usage, invalid: r.invalid, confirm: null })
		if (r.conflicts) notify('Conflit de versions', `${r.conflicts} fichier(s) modifié(s) des deux côtés : une « copie en conflit » a été gardée.`)
		if (r.errors.length) setStatus({ error: `${r.errors.length} élément(s) non synchronisé(s) : ${r.errors[0].path} — ${r.errors[0].message}` })
		if (r.deferred) schedule(WATCH_DEBOUNCE_MS + 1000)
	} else {
		const wasError = status.error
		setStatus({ error: r.fatal })
		if (!wasError && r.code !== 'mass_delete') notify('S-Drive : synchronisation interrompue', r.fatal)
		if (r.code === 'mass_delete') { showWindow(); notify('Confirmation nécessaire', r.fatal) }
	}
}

function togglePause() {
	if (!config) return
	config.paused = !config.paused
	saveConfig()
	if (config.paused) clearTimeout(debounce); else schedule(0)
	push()
}

// --- Messages de la fenêtre ---
ipcMain.handle('login', async (_e, { server, username, password }) => {
	try {
		const reg = await Remote.register(server, username, password, os.hostname())
		const root = defaultRoot()
		config = { server: reg.server, username: reg.username, displayName: reg.displayName, secret: encrypt(reg.appPassword), root, paused: false }
		saveConfig()
		await fsp.rm(statePath(), { force: true })
		status.activity = []
		setAutostart(true)
		startEngine()
		push()
		return { ok: true }
	} catch (e) {
		return { ok: false, message: e.message }
	}
})

ipcMain.handle('choose-folder', async () => {
	if (!config) return { ok: false }
	const r = await dialog.showOpenDialog(win, { title: 'Dossier synchronisé avec S-Drive', defaultPath: config.root, properties: ['openDirectory', 'createDirectory'] })
	if (r.canceled || !r.filePaths[0]) return { ok: false }
	const chosen = r.filePaths[0]
	if (chosen === config.root) return { ok: true }
	const sys = [os.homedir(), path.parse(chosen).root, app.getPath('desktop'), app.getPath('documents')].map((p) => path.resolve(p).toLowerCase())
	if (sys.includes(path.resolve(chosen).toLowerCase())) {
		return { ok: false, message: 'Choisissez un dossier dédié (pas le dossier personnel, le Bureau, Documents ou la racine d’un disque).' }
	}
	config.root = chosen
	saveConfig()
	await fsp.rm(statePath(), { force: true }) // nouveau dossier : tout est comparé à nouveau (rien n'est supprimé)
	startEngine()
	push()
	return { ok: true }
})

ipcMain.handle('confirm-deletes', async (_e, accept) => {
	if (!engine) return
	setStatus({ confirm: null })
	if (accept) { engine.allowMassDelete = true; schedule(0) } else {
		// Refus : on oublie l'état -> la prochaine passe recopie au lieu de supprimer (aucune perte)
		await fsp.rm(statePath(), { force: true })
		schedule(0)
	}
})

ipcMain.handle('logout', async () => {
	stopEngine()
	config = null
	await fsp.rm(configPath(), { force: true })
	await fsp.rm(statePath(), { force: true })
	Object.assign(status, { phase: 'idle', error: null, lastSync: null, usage: null, activity: [], confirm: null })
	push()
	return { ok: true }
})

ipcMain.handle('action', async (_e, what) => {
	if (what === 'sync') schedule(0)
	else if (what === 'pause') togglePause()
	else if (what === 'open-folder' && config) shell.openPath(config.root)
	else if (what === 'open-web' && config) shell.openExternal(config.server + '/fichiers')
	else if (what === 'open-devices' && config) shell.openExternal(config.server + '/appareils')
	else if (what === 'autostart-on') setAutostart(true)
	else if (what === 'autostart-off') setAutostart(false)
	push()
})
ipcMain.handle('state', () => { push() })

// --- Cycle de vie ---
app.on('second-instance', showWindow)
app.on('window-all-closed', (e) => e.preventDefault())
app.on('before-quit', () => { quitting = true })

app.whenReady().then(() => {
	loadConfig()
	tray = new Tray(trayIcon('ok'))
	tray.on('click', showWindow)
	createWindow()
	updateTray()
	if (config) startEngine()
	else showWindow()
	// Retour de veille / reprise réseau : on vérifie tout de suite
	powerMonitor.on('resume', () => schedule(2000))
	powerMonitor.on('unlock-screen', () => schedule(2000))
})
