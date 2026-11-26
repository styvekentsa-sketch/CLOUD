// Photos de profil : liste { identifiant -> version } chargée une fois, partagée par tous les avatars.
// L'adresse de l'image contient la version : une nouvelle photo s'affiche aussitôt partout.
import { useEffect, useState } from 'react'

let versions: Record<string, number> = {}
let loaded: Promise<void> | null = null
const listeners = new Set<() => void>()
const notify = () => listeners.forEach((l) => l())

export function loadAvatars(force = false): Promise<void> {
	if (loaded && !force) return loaded
	loaded = fetch('/api/avatars', { credentials: 'same-origin' })
		// Pas encore connecté (page de connexion) : on réessaiera au prochain affichage
		.then((r) => { if (!r.ok) { loaded = null; return { avatars: {} } } return r.json() })
		.then((d: { avatars?: Record<string, number> }) => { versions = Object.fromEntries(Object.entries(d.avatars ?? {}).map(([k, v]) => [k.toLowerCase(), v])); notify() })
		.catch(() => { loaded = null })
	return loaded
}

export function setAvatarVersion(username: string, version: number | null) {
	const k = username.toLowerCase()
	if (version === null) delete versions[k]
	else versions[k] = version
	versions = { ...versions }
	notify()
}

export const avatarUrl = (username: string, version: number) => `/api/avatars/u/${encodeURIComponent(username)}?v=${version}`

/** Version de la photo d'un membre (undefined : pas de photo). */
export function useAvatarVersion(username: string | undefined): number | undefined {
	const [, bump] = useState(0)
	useEffect(() => {
		const on = () => bump((n) => n + 1)
		listeners.add(on)
		void loadAvatars()
		return () => { listeners.delete(on) }
	}, [])
	return username ? versions[username.toLowerCase()] : undefined
}

/** Envoi d'une photo déjà recadrée (Blob JPEG). */
export async function uploadAvatar(blob: Blob): Promise<number> {
	const r = await fetch('/api/me/avatar', {
		method: 'PUT',
		credentials: 'same-origin',
		headers: { 'Content-Type': blob.type || 'image/jpeg', 'X-SDrive-Upload': '1' },
		body: blob,
	})
	const d = await r.json().catch(() => ({}))
	if (!r.ok) throw new Error(d.message || 'Envoi de la photo impossible.')
	return d.version as number
}

export async function deleteAvatar(): Promise<void> {
	const r = await fetch('/api/me/avatar', { method: 'DELETE', credentials: 'same-origin' })
	if (!r.ok) throw new Error('Suppression impossible.')
}
