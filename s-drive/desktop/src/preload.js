'use strict'
// Pont minimal et sûr entre la fenêtre (sans accès à Node) et le processus principal.
const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('sdrive', {
	onState: (fn) => ipcRenderer.on('state', (_e, s) => fn(s)),
	refresh: () => ipcRenderer.invoke('state'),
	login: (server, username, password) => ipcRenderer.invoke('login', { server, username, password }),
	chooseFolder: () => ipcRenderer.invoke('choose-folder'),
	confirmDeletes: (accept) => ipcRenderer.invoke('confirm-deletes', accept),
	logout: () => ipcRenderer.invoke('logout'),
	action: (what) => ipcRenderer.invoke('action', what),
})
