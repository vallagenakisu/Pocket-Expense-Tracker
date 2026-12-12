# Pocket — expense PWA

A Next.js app-router PWA designed for an iPhone home-screen shortcut. It keeps transactions and categories in IndexedDB so entries are available offline, and the service worker caches the app shell. Supabase SQL and environment setup are included for the remote account layer.

## Run locally

1. Install Node.js 20.9+.
2. `npm install`
3. `npm run dev`
4. Open the local URL in Safari or a desktop browser.

## Supabase

Create a Supabase project and run [`supabase/schema.sql`](supabase/schema.sql) in its SQL editor. For an existing project, run the additive sync migration [`supabase/migrations/20261206180000_conflict_safe_sync.sql`](supabase/migrations/20261206180000_conflict_safe_sync.sql) before using this version. Copy `.env.example` to `.env.local` with the project URL and publishable/anon key. Row-level security scopes data to the signed-in user. Enable the configured Supabase Auth sign-in method and allow your local and production URLs in Auth → URL Configuration. Offline data is stored in a separate IndexedDB database for each signed-in user.

## iPhone install

Deploy over HTTPS, open the site in Safari on iPhone, tap Share → Add to Home Screen. The manifest and Apple web-app metadata enable standalone display. First visit needs a connection to cache the app shell. Entries created later are stored in IndexedDB.

## Notes

Pocket requires a signed-in Supabase account and scopes local offline storage by account. Local writes enter an IndexedDB outbox; synchronization is serialized per account and applies each mutation through a Postgres RPC with a per-row revision check and idempotency key. Deletes leave server tombstones so another device cannot restore an old copy. Concurrent edits are kept as conflicts for the user to resolve in the Sync view. Keep the publishable/anon key in client configuration and rely on row-level security; never put a service-role key in the client.
