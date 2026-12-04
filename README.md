# Pocket — expense PWA

A Next.js app-router PWA designed for an iPhone home-screen shortcut. It keeps transactions and categories in IndexedDB so entries are available offline, and the service worker caches the app shell. Supabase SQL and environment setup are included for the remote account layer.

## Run locally

1. Install Node.js 20.9+.
2. `npm install`
3. `npm run dev`
4. Open the local URL in Safari or a desktop browser.

## Supabase

Create a Supabase project, run [`supabase/schema.sql`](supabase/schema.sql) in its SQL editor, and copy `.env.example` to `.env.local` with the project URL and publishable/anon key. The schema enables row-level security and limits rows to the authenticated user. Enable Supabase Auth email sign-in. In Supabase Auth → URL Configuration, allow your local URL (`http://localhost:3000/**`) and your Vercel production/preview URLs as redirect URLs. Set `NEXT_PUBLIC_SUPABASE_URL` and `NEXT_PUBLIC_SUPABASE_ANON_KEY` in Vercel Project Settings → Environment Variables, then redeploy. The app uses Supabase passwordless email links; Supabase manages JWT sessions and refresh. Row-level security policies in the schema scope each table to `auth.uid()`. Offline data is stored in a separate IndexedDB database for each signed-in user.

## iPhone install

Deploy over HTTPS, open the site in Safari on iPhone, tap Share → Add to Home Screen. The manifest and Apple web-app metadata enable standalone display. First visit needs a connection to cache the app shell. Entries created later are stored in IndexedDB.

## Notes

Pocket requires a signed-in Supabase account. The app uses passwordless email links, scopes local offline storage by account, and synchronizes entries, categories, and goals when online. Keep the publishable/anon key in client configuration and rely on row-level security; never put a service-role key in the client.
