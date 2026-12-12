// Reading bank SMS (City Bank "CITYTOUCH TXN" transfers and "E-COMM/POS TXN"
// card purchases) into transactions.
//
// Used by the app, by the Mac export script (scripts/export-bank-sms.mjs, run
// with Node's built-in TypeScript support, so keep this file free of imports,
// enums and other syntax Node cannot strip) and by the tests.

export type BankDirection = 'withdrawal' | 'deposit';
export type BankTransaction = {
  type: 'transaction';
  direction: BankDirection;
  amount: number;
  /** Bank charge mentioned in the message (e.g. "NPSB Fee: Tk 10"), else 0. */
  fee: number;
  feeLabel: string | null;
  balance: number | null;
  account: string | null;
  /** The date printed in the message (YYYY-MM-DD), if any. */
  date: string | null;
  /** false when the message is not a known format and the values are a best guess. */
  exact: boolean;
  /** Same value for every copy of the same bank transaction (the bank sometimes sends one twice). */
  key: string;
};
export type ParsedBankSms = BankTransaction | { type: 'otp' } | { type: 'other' };
export type RawMessage = { body: string; receivedAt: string | null };

const MONTHS: Record<string, string> = { jan: '01', feb: '02', mar: '03', apr: '04', may: '05', jun: '06', jul: '07', aug: '08', sep: '09', oct: '10', nov: '11', dec: '12' };
const NUMBER = '([0-9][0-9,]*(?:\\.[0-9]+)?)';
const DATE_LINE = /^\s*\d{1,2}-[A-Za-z]{3}-\d{4}\s*$/;
const EXPORT_SEPARATOR = /^---(?:\s+(\S+))?\s*$/;

const toNumber = (text: string) => Number(text.replace(/,/g, ''));

/** One-time passwords and other security codes: never imported. */
export function isOneTimeCode(body: string) {
  return /\bOTP\b|one[\s-]?time\s+pass|verification\s+code|security\s+code|\bPIN\b/i.test(body);
}

function messageDate(body: string) {
  const match = body.match(/\b(\d{1,2})-([A-Za-z]{3})-(\d{4})\b/);
  const month = match && MONTHS[match[2].toLowerCase()];
  if (!match || !month) return null;
  const day = Number(match[1]);
  if (day < 1 || day > 31) return null;
  return `${match[3]}-${month}-${String(day).padStart(2, '0')}`;
}

/** The message without the survey link, with spacing and case evened out. */
export function normalizeBody(body: string) {
  return body
    .replace(/please rate us[\s\S]*$/i, '')
    .replace(/https?:\/\/\S+/gi, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

export function parseBankSms(body: string): ParsedBankSms {
  const text = body.trim();
  if (!text) return { type: 'other' };
  if (isOneTimeCode(text)) return { type: 'otp' };

  const date = messageDate(text);
  const account = text.match(/A\/C(?:\s*(?:No\.?|number))?\s*[:#]?\s*([0-9Xx*]{4,})/i)?.[1] ?? null;
  const balanceMatch = text.match(new RegExp(`(?:Tk|BDT)\\.?\\s*${NUMBER}\\s+Balance`, 'i')) ?? text.match(new RegExp(`Balance(?:\\s+is)?\\s*:?\\s*(?:Tk|BDT)\\.?\\s*${NUMBER}`, 'i'));
  const balance = balanceMatch ? toNumber(balanceMatch[1]) : null;
  const feeMatch = text.match(new RegExp(`(?:([A-Za-z]+)\\s+)?(?:Fee|Charge)s?\\s*:?\\s*(?:Tk|BDT)\\.?\\s*${NUMBER}`, 'i'));
  const fee = feeMatch ? toNumber(feeMatch[2]) : 0;
  const feeLabel = feeMatch ? `${feeMatch[1] ? feeMatch[1].toUpperCase() + ' f' : 'F'}ee` : null;

  // City Bank: "Tk. 2,730 Withdrawal" / "Tk. 2,730 Deposit" / "Tk. 450 Purchased" (card)
  // The amount is on a line of its own, which ads and notices never have.
  const known = text.match(new RegExp(`^\\s*(?:Tk|BDT)\\.?\\s*${NUMBER}\\s+(Withdrawal|Deposit|Purchased)\\s*$`, 'im'));
  if (known) {
    const direction: BankDirection = known[2].toLowerCase() === 'deposit' ? 'deposit' : 'withdrawal';
    const amount = toNumber(known[1]);
    if (!(amount > 0)) return { type: 'other' };
    return { type: 'transaction', direction, amount, fee, feeLabel, balance, account, date, exact: true, key: ['citybank', date, direction, amount, balance, account].join('|') };
  }

  // Other formats: a best guess, shown to the user as such. Needs an amount, a
  // debit or credit word, and an account or card so offers and ads are ignored.
  const amountMatch = text.match(new RegExp(`(?:Tk|BDT|৳)\\.?\\s*${NUMBER}`, 'i'));
  const debit = /\b(debited|withdrawn|withdrawal|purchase[ds]?|spent|paid|payment|transferred)\b/i.test(text);
  const credit = /\b(credited|deposit(?:ed)?|received)\b/i.test(text);
  const owned = /A\/C|account|\bcard\b|\*{2,}|X{3,}/i.test(text);
  if (!amountMatch || debit === credit || !owned) return { type: 'other' };
  const amount = toNumber(amountMatch[1]);
  if (!(amount > 0)) return { type: 'other' };
  return { type: 'transaction', direction: debit ? 'withdrawal' : 'deposit', amount, fee: 0, feeLabel: null, balance, account, date, exact: false, key: 'text|' + normalizeBody(text) };
}

/**
 * Split pasted text or an export file into separate messages.
 * Export files mark each message with a line "--- <received time>".
 * Pasted text is split at blank lines, before every "12-Dec-2026" date line
 * and "OTP" line, and after City Bank's closing "Please rate us" line.
 */
export function splitMessages(text: string): RawMessage[] {
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  const messages: RawMessage[] = [];
  if (lines.some((line) => EXPORT_SEPARATOR.test(line))) {
    let current: RawMessage | null = null;
    for (const line of lines) {
      const separator = line.match(EXPORT_SEPARATOR);
      if (separator) {
        if (current) messages.push(current);
        const time = separator[1] && !Number.isNaN(Date.parse(separator[1])) ? new Date(separator[1]).toISOString() : null;
        current = { body: '', receivedAt: time };
      } else if (current) {
        current.body += (current.body ? '\n' : '') + line;
      }
    }
    if (current) messages.push(current);
  } else {
    let body: string[] = [];
    const flush = () => {
      if (body.length) messages.push({ body: body.join('\n'), receivedAt: null });
      body = [];
    };
    for (const line of lines) {
      if (!line.trim() || DATE_LINE.test(line) || /^\s*OTP\b/i.test(line)) flush();
      if (line.trim()) body.push(line.trimEnd());
      // City Bank messages end with the survey link.
      if (/^\s*please rate us\b/i.test(line)) flush();
    }
    flush();
  }
  return messages.map((m) => ({ ...m, body: m.body.trim() })).filter((m) => m.body);
}

/** A record id that is the same on every device and on the server for the same message text. */
export async function bankMessageId(userId: string, body: string) {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`pocket-bank-sms:${userId}:${body}`)));
  digest[6] = (digest[6] & 0x0f) | 0x40;
  digest[8] = (digest[8] & 0x3f) | 0x80;
  const hex = Array.from(digest.slice(0, 16), (b) => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

/** Local calendar date (YYYY-MM-DD) of an ISO time. */
export function localDate(iso: string) {
  const d = new Date(iso);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

type StoredMessage = { id: string; body: string; status: 'pending' | 'added' | 'skipped'; received_at?: string | null; transaction_id?: string | null };
export type ReviewItem<M extends StoredMessage> = {
  key: string;
  /** Every copy of this transaction that is still pending (usually one). */
  messages: M[];
  parsed: BankTransaction | null;
  /** The date to give the transaction (YYYY-MM-DD). */
  date: string;
};

/**
 * What still needs a "what was this for?" answer, newest first. Copies of a
 * transaction that was already added or skipped are returned as `settled`
 * with the decision to copy onto them.
 */
export function reviewQueue<M extends StoredMessage>(messages: M[], today: string) {
  const groups = new Map<string, { messages: M[]; parsed: BankTransaction | null; decided: M | null }>();
  for (const message of messages) {
    const parsed = parseBankSms(message.body);
    const transaction = parsed.type === 'transaction' ? parsed : null;
    const key = transaction?.key ?? 'id|' + message.id;
    const group = groups.get(key) ?? { messages: [], parsed: transaction, decided: null };
    if (message.status === 'pending') group.messages.push(message);
    else group.decided ??= message;
    groups.set(key, group);
  }
  const queue: ReviewItem<M>[] = [];
  const settled: { message: M; status: 'added' | 'skipped'; transaction_id: string | null }[] = [];
  for (const [key, group] of groups) {
    if (!group.messages.length) continue;
    if (group.decided) {
      for (const message of group.messages) settled.push({ message, status: group.decided.status as 'added' | 'skipped', transaction_id: group.decided.transaction_id ?? null });
      continue;
    }
    const received = group.messages.map((m) => m.received_at).filter((t): t is string => !!t).sort()[0];
    queue.push({ key, messages: group.messages, parsed: group.parsed, date: group.parsed?.date ?? (received ? localDate(received) : today) });
  }
  const receivedOf = (item: ReviewItem<M>) => item.messages[0].received_at ?? '';
  queue.sort((a, b) => b.date.localeCompare(a.date) || receivedOf(b).localeCompare(receivedOf(a)));
  return { queue, settled };
}

/** An entry already in Pocket that is probably this bank transaction (same day, kind and amount, with or without the fee). */
export function findExistingEntry<T extends { id: string; kind: string; amount: number; date: string }>(entries: T[], item: { date: string; parsed: BankTransaction | null }, taken: Set<string>) {
  const parsed = item.parsed;
  if (!parsed) return null;
  const kind = parsed.direction === 'deposit' ? 'income' : 'expense';
  const amounts = [parsed.amount, parsed.amount + parsed.fee];
  return entries.find((t) => !taken.has(t.id) && t.kind === kind && t.date === item.date && amounts.some((a) => Math.abs(a - t.amount) < 0.005)) ?? null;
}
