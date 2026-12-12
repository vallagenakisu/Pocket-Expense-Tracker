#!/usr/bin/env node
// Export bank SMS from the Messages app on this Mac into a file Pocket can import.
//
//   node scripts/export-bank-sms.mjs [--sender "CITY BANK"] [--out ~/Downloads/pocket-bank-sms.txt]
//
// Needs Node 23.6 or newer. Reads ~/Library/Messages/chat.db read-only, keeps only
// transaction messages from the sender (one-time passwords and other texts
// are left out), and writes them to one text file. Nothing is uploaded: open
// Pocket → Bank SMS → Import old messages and choose the file.
//
// macOS protects the Messages database. If this says "authorization denied",
// open System Settings → Privacy & Security → Full Disk Access, turn on the app
// you run this in (Terminal, iTerm or Visual Studio Code), quit and reopen it.

import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Node warns that lib/bank-sms.ts has no package type; that is harmless here.
process.removeAllListeners('warning');
const { parseBankSms } = await import('../lib/bank-sms.ts');

function option(name, fallback) {
  const i = process.argv.indexOf(name);
  return i > 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}
const home = os.homedir();
const expand = (p) => (p.startsWith('~/') ? path.join(home, p.slice(2)) : p);
const sender = option('--sender', 'CITY BANK');
const out = expand(option('--out', '~/Downloads/pocket-bank-sms.txt'));
const dbPath = expand(option('--db', '~/Library/Messages/chat.db'));

/** Newer macOS keeps the text only in attributedBody (an NSAttributedString archive). */
function textFromAttributedBody(blob) {
  if (!blob) return null;
  const bytes = Buffer.from(blob);
  const marker = bytes.indexOf('NSString');
  if (marker < 0) return null;
  let i = marker + 'NSString'.length + 5; // skip the class header up to the "+" type tag
  let length = bytes[i];
  i += 1;
  if (length === 0x81) {
    length = bytes.readUInt16LE(i);
    i += 2;
  } else if (length === 0x82) {
    length = bytes.readUInt32LE(i);
    i += 4;
  }
  return bytes.subarray(i, i + length).toString('utf8');
}

/** Seconds since 2001-01-01 (Apple's epoch) as an ISO time. */
function toIso(appleSeconds) {
  const value = Number(appleSeconds);
  return value ? new Date((value + 978307200) * 1000).toISOString() : null;
}

let db;
try {
  db = new DatabaseSync(dbPath, { readOnly: true });
  db.prepare('select 1 from message limit 1').get();
} catch (error) {
  console.error(`Could not open ${dbPath}: ${error.message}`);
  if (/authori[sz]ation denied|not permitted|unable to open/i.test(error.message)) {
    console.error('\nGive Full Disk Access to the app you run this in:');
    console.error('System Settings → Privacy & Security → Full Disk Access → turn on Terminal (or iTerm / Visual Studio Code),');
    console.error('then quit and reopen that app and run this again.');
  }
  process.exit(1);
}

const wanted = sender.replace(/\s+/g, '').toUpperCase();
const handles = db.prepare('select ROWID as id, id as name from handle').all()
  .filter((h) => String(h.name).replace(/\s+/g, '').toUpperCase() === wanted);
if (!handles.length) {
  const similar = db.prepare('select distinct id as name from handle').all()
    .map((h) => String(h.name)).filter((name) => /[a-z]/i.test(name) && !name.includes('@')).slice(0, 30);
  console.error(`No conversation from "${sender}" in Messages.`);
  if (similar.length) console.error(`Named senders found: ${similar.join(', ')}\nRun again with --sender "<name>".`);
  process.exit(1);
}

const rows = db
  // Times are seconds (older macOS) or nanoseconds (newer) since 2001-01-01.
  .prepare(`select case when m.date > 100000000000 then m.date / 1000000000 else m.date end as date,
                   m.text, m.attributedBody as body from message m
            where m.is_from_me = 0 and m.handle_id in (${handles.map(() => '?').join(',')})
            order by m.date`)
  .all(...handles.map((h) => h.id));

const counts = { transaction: 0, otp: 0, other: 0 };
const unread = [];
let file = `# Pocket bank SMS export · ${new Date().toISOString()} · from "${sender}"\n# Import it in Pocket: Bank SMS → Import old messages → Choose the export file.\n`;
for (const row of rows) {
  const text = (row.text || textFromAttributedBody(row.body) || '').trim();
  if (!text) continue;
  const parsed = parseBankSms(text);
  counts[parsed.type]++;
  if (parsed.type === 'transaction') file += `--- ${toIso(row.date) ?? ''}\n${text}\n`;
  else if (parsed.type === 'other') unread.push(text);
}
fs.writeFileSync(out, file, { mode: 0o600 });

console.log(`${rows.length} messages from "${sender}"`);
console.log(`  ${counts.transaction} transactions saved to ${out}`);
console.log(`  ${counts.otp} one-time passwords left out`);
console.log(`  ${counts.other} other messages left out`);
if (unread.length && process.argv.includes('--show-other')) {
  console.log('\nOther messages (not transactions):');
  for (const text of unread) console.log('  · ' + text.replace(/\s+/g, ' ').slice(0, 140));
} else if (unread.length) {
  console.log('Add --show-other to list them, in case a transaction format was missed.');
}
