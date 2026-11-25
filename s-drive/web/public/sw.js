// S-Drive — service worker minimal : rend l'application installable.
// Aucune mise en cache : les données restent toujours à jour et rien n'est gardé après déconnexion.
self.addEventListener('install', () => self.skipWaiting())
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()))
self.addEventListener('fetch', () => { /* réseau direct */ })
