# Pocket — expense PWA

A Next.js app-router PWA designed for an iPhone home-screen shortcut. Everything you enter is saved on the device first (IndexedDB), so the app works fully offline, and a sync engine keeps every signed-in device in step with Supabase automatically.

## Run locally

1. Install Node.js 20.9+.
2. `npm install`
3. Copy `.env.example` to `.env.local` and fill in your **test** Supabase project's URL and publishable/anon key.
4. `npm run dev` for development. The service worker is turned off in development so you always see fresh code.
5. To try offline mode, run the production build: `npm run build && npm start`, open http://localhost:3000 once, then go offline (DevTools → Network → Offline) and reload.

### Local test mode (no sign-in)

To try the interface without an account, add `NEXT_PUBLIC_LOCAL_TEST=1` to `.env.local` and restart `npm run dev` (or rebuild for `npm start`). The app opens as a local test user with its own on-device data and never contacts Supabase. To start with sample data, put a `public/local-test-data.json` file on your computer; it is gitignored, so it is never committed or deployed. The first time local test mode opens, it adds the file's `transactions`, `goals` and `contributions` (format in [`lib/local-test-data.ts`](lib/local-test-data.ts); dates are given as `daysAgo`). To start again from the sample data, clear the site's data in the browser (DevTools → Application → Clear site data). Because it never contacts Supabase, sync, other devices and sign-out cannot be tested this way. It only switches on for pages opened from `localhost` or a private network address (192.168.x.x, 10.x.x.x, 172.16–31.x.x), and Vercel builds never read `.env.local`, so the deployed site always asks for sign-in. Remove the line and rebuild to sign in again.

## Supabase

- **New project:** run [`supabase/schema.sql`](supabase/schema.sql) in the SQL editor.
- **Existing project:** run [`supabase/migrations/20261213000000_seamless_sync.sql`](supabase/migrations/20261213000000_seamless_sync.sql), then [`supabase/migrations/20261213120000_bank_sms_import.sql`](supabase/migrations/20261213120000_bank_sms_import.sql), then [`supabase/migrations/20261221000000_buckets.sql`](supabase/migrations/20261221000000_buckets.sql) (buckets, unallocated money and the savings pool), then [`supabase/migrations/20261230000000_spend_categories.sql`](supabase/migrations/20261230000000_spend_categories.sql) (a spending category per bucket, for the charts). Run whichever it has not run yet, in that order; each is safe to run more than once. The first works whether or not the older `20261206180000_conflict_safe_sync.sql` was applied.
- Enable the Supabase Auth sign-in method you use, and allow your local, tunnel and production URLs in Auth → URL Configuration.
- Live updates use Supabase Realtime; the migration adds the tables to the `supabase_realtime` publication.

> **Production:** the version currently on Vercel writes to the tables directly, and the migration removes that permission. Run the migration on the production project at the same time as you deploy this version.

## Buckets and savings

Every taka has a job. Money you add goes into **Unallocated**; you then fill **buckets** (Food, Transport, …) from it, spend from a bucket, move money between buckets, and keep a separate **Savings** pool.

- **Balances are never stored.** Each entry moves money from one place to another (`from_account` → `to_account`: `outside`, `unallocated`, `savings` or a bucket id), and a balance is what came in minus what went out ([`lib/ledger.ts`](lib/ledger.ts)). So *Total = Unallocated + buckets + Savings* always holds, editing or deleting an entry corrects every balance it touched, and entries added on two devices add up. Sums use whole poisha.
- **Entries from before buckets** have no from/to. They stay in the history, marked "before buckets", but count toward no balance (a fresh start).
- **Months:** spending counters and warnings restart each calendar month; balances carry over. At the start of a month, **Fill your buckets** moves each bucket's monthly budget from Unallocated (less what it already received that month); nothing moves until you confirm. At the end, **Move leftovers to savings** lets you choose what to save. The month summary shows income, spending by bucket, money left and savings.
- **Warnings** at 70%, 85% (or the bucket's own threshold) and 100% of a bucket's or the month's budget, plus running low and below zero. Each shows once per month and level until dismissed. **Spending alerts** in Settings also sends a notification, which on iPhone needs Pocket on the Home Screen; there is no push server, so notifications appear when Pocket is opened.
- **Safety:** spending more than a bucket holds needs a second tap; deleting an entry or bucket and taking money out of savings need press-and-hold. A bucket with history is archived instead of deleted, and only once it is empty.

## How sync works

- **Saved here first.** Every add, edit and delete is written to IndexedDB and queued as a field-level change, with a hybrid-logical-clock reading for each field.
- **Syncs by itself.** At start-up, about a second after each change, when the app returns to the foreground, when the network comes back, when another device changes something (Realtime), and every minute while open. Failed attempts retry after 2 s, 5 s, 15 s, 30 s, then every 60 s. One browser tab syncs at a time.
- **Merges without asking.** `sync_push()` applies a field only if its clock is newer than the cloud's, so edits to different fields on different devices both survive and the latest edit wins per field. Deletes always win.
- **Downloads only what changed.** `sync_pull()` returns rows changed after the device's cursor, in pages of 500, so there is no 1,000-row limit.
- **Never blocked by one bad change.** The cloud refuses an invalid change on its own (for example an amount over 12 digits). That change is shown in the Sync tab with **Try again** or **Discard**, and everything else keeps syncing.
- **Default categories** use the same ids on every device, so they never duplicate; categories created with the same name on two devices are merged.
- **Upgrading devices.** Data saved by earlier versions (both the original and the conflict-safe format) is converted automatically. Unsent entries are uploaded, and nothing is lost.

iPhone does not let web apps sync in the background while closed, so changes go out the moment the app is opened again.

### Tests

`npm run test:sync` runs the real migration in an in-memory Postgres (PGlite) and simulates several devices with separate offline databases: offline edits, concurrent edits, deletes, savings contributions, duplicate categories, refused changes, network failures, 1,200+ entries, and upgrades from older versions. It also checks the bank SMS reader, the import key and inbox functions, and bank messages syncing between devices. `tests/ledger` checks the accounting rules, including the seven acceptance scenarios of the product spec, and `tests/sync/buckets.test.mts` checks the buckets migration (allowed money moves, new fields, two devices, upgrading).

## Bank SMS import

Pocket can turn City Bank SMS (`CITYTOUCH TXN` transfers and `E-COMM/POS TXN` card purchases) into entries. Nothing is added until you answer **"What was this for?"** for each one. Open it from **Home → Bank SMS**; a banner on Home shows how many are waiting.

- **Old messages (Mac):** if your SMS also appear in Messages on your Mac, run `node scripts/export-bank-sms.mjs` (Node 23.6+) from this folder. It reads the Messages database read-only and saves only the transaction messages to `~/Downloads/pocket-bank-sms.txt`; one-time passwords and other texts are left out. Then in Pocket choose **Import old messages → Choose the export file**. macOS asks for **Full Disk Access** for the app you run the command in (System Settings → Privacy & Security). Options: `--sender "CITY BANK"`, `--out <file>`, `--show-other` (list messages it did not recognise).
- **Pasting:** you can also paste one or more messages into the same screen.
- **New messages (iPhone):** in **Bank SMS → New messages automatically**, create an import key and follow the steps to add a Shortcuts automation (Sender left empty, since City Bank texts from a name with no number; *Message contains `A/C`* → *Get Contents of URL*). Each new SMS is sent to `sms_inbox_push()` in Supabase, which refuses one-time passwords and anything that is not a transaction. The key is stored only as a hash; **Make a new key** or **Turn off** stops the old one.
- **No duplicates:** the bank sometimes sends the same SMS twice, and a message can arrive both from the iPhone and from the Mac export. Copies of one transaction (same date, type, amount, balance and account) are reviewed once. If an entry you typed yourself matches (same day, amount with or without the fee), Pocket offers **"Yes, that's it"** instead of adding it twice.
- **Fees:** the NPSB fee is added to the amount by default; untick it to leave it out.
- Other banks' debit/credit messages are read as a best guess and marked so you can check the amount.

Bank messages sync like everything else (`bank_messages` table), so a message imported on the Mac can be reviewed on the phone.

## Offline app and updates

The service worker (`app/sw.js/route.ts`) is regenerated for every build. On first visit it saves the whole app (page, scripts, styles, fonts, icon), so the app opens instantly and works offline. When a new version is deployed, the phone downloads it in the background and shows **"A new version of Pocket is ready · Reload"**.

## Testing on a phone without deploying

Service workers need HTTPS, so a plain `http://<laptop-ip>:3000` will not work offline on a phone. Run `npm run build && npm start`, then expose it with an HTTPS tunnel (for example `npx cloudflared tunnel --url http://localhost:3000`), and add the tunnel URL to Supabase Auth → URL Configuration.

## iPhone install

Deploy over HTTPS, open the site in Safari on iPhone, tap Share → Add to Home Screen. The first visit needs a connection.

## Notes

Keep only the publishable/anon key in client configuration and rely on row-level security; never put a service-role key in the client. Clients can only read their own rows; all writes go through the `sync_push()` database function.
