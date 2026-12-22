"use client";
// Bank SMS import screens: the hub (import + iPhone automation), and the
// one-at-a-time review that asks "what was this for?".
import { useEffect, useState } from "react";
import { splitMessages, type RawMessage, type ReviewItem } from "@/lib/bank-sms";
import type { BankMessage, Category, Tx } from "@/lib/local-store";
import { balanceOf, formatPoisha, formatTaka as money, type Position } from "@/lib/ledger";
import { Icon } from "./budget/icons";
const prettyDate = (iso: string) =>
  new Date(iso + "T00:00:00").toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" });

export type ImportResult = { added: number; duplicates: number; codes: number; other: number };
export type KeyInfo = { created_at: string; last_used_at: string | null } | null;
export type AutomationApi = {
  url: string;
  apiKey: string;
  info(): Promise<KeyInfo>;
  create(): Promise<string>;
  revoke(): Promise<void>;
};

export function BankBanner({ count, onOpen }: { count: number; onOpen: () => void }) {
  if (!count) return null;
  return (
    <button type="button" className="bank-banner" onClick={onOpen}>
      <span aria-hidden="true"><Icon name="sms" weight="duotone" /></span>
      <span>
        <b>
          {count} bank transaction{count === 1 ? "" : "s"} to review
        </b>
        <small>From your City Bank SMS · tell Pocket what each was for</small>
      </span>
      <em>Review <Icon name="next" /></em>
    </button>
  );
}

export function BankHub({
  pending,
  onReview,
  onSkipAll,
  onImport,
  automation,
}: {
  pending: number;
  onReview: () => void;
  onSkipAll: () => void;
  onImport: (messages: RawMessage[]) => Promise<ImportResult | null>;
  /** null in local test mode, where nothing reaches the cloud. */
  automation: AutomationApi | null;
}) {
  const [section, setSection] = useState<"import" | "phone">("import");
  return (
    <div className="bank-hub">
      <h2>Bank SMS</h2>
      <p className="form-sub">
        Bring City Bank transactions into Pocket. One-time passwords and other messages are
        ignored. You choose what each transaction was for before it is added.
      </p>
      {pending > 0 && (
        <div className="bank-pending">
          <span>
            <b>{pending}</b> waiting for review
          </span>
          <button type="button" className="button dark" onClick={onReview}>
            Review now
          </button>
          {pending > 3 && (
            <button
              type="button"
              className="bank-link"
              onClick={() => {
                if (window.confirm(`Skip all ${pending} waiting transactions? They will not be added to Pocket.`)) onSkipAll();
              }}
            >
              Skip all
            </button>
          )}
        </div>
      )}
      <div className="bank-tabs" role="tablist">
        <button type="button" role="tab" aria-selected={section === "import"} onClick={() => setSection("import")}>
          Import old messages
        </button>
        <button type="button" role="tab" aria-selected={section === "phone"} onClick={() => setSection("phone")}>
          New messages automatically
        </button>
      </div>
      {section === "import" ? <ImportPanel onImport={onImport} /> : <AutomationPanel api={automation} />}
    </div>
  );
}

function ImportPanel({ onImport }: { onImport: (messages: RawMessage[]) => Promise<ImportResult | null> }) {
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<string>("");
  async function run(messages: RawMessage[]) {
    if (!messages.length) {
      setResult("No messages found. Paste the SMS text, or choose the file made on your Mac.");
      return;
    }
    setBusy(true);
    try {
      const r = await onImport(messages);
      if (!r) return;
      const parts = [
        r.added ? `${r.added} new transaction${r.added === 1 ? "" : "s"} to review` : "No new transactions",
        r.duplicates ? `${r.duplicates} already imported` : "",
        r.codes ? `${r.codes} one-time password${r.codes === 1 ? "" : "s"} ignored` : "",
        r.other ? `${r.other} other message${r.other === 1 ? "" : "s"} ignored` : "",
      ].filter(Boolean);
      setResult(parts.join(" · "));
      if (r.added) setText("");
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="bank-panel">
      <label>
        Choose the export file
        <input
          type="file"
          accept=".txt,text/plain"
          disabled={busy}
          onChange={async (event) => {
            const file = event.target.files?.[0];
            event.target.value = "";
            if (file) await run(splitMessages(await file.text()));
          }}
        />
      </label>
      <p className="bank-help">
        On your Mac, in the Pocket folder, run <code>node scripts/export-bank-sms.mjs</code>. It
        saves your City Bank messages from the Messages app to <code>Downloads/pocket-bank-sms.txt</code>.
      </p>
      <label>
        Or paste messages
        <textarea
          rows={5}
          value={text}
          placeholder={"12-Dec-2026\nCITYTOUCH TXN\nTk. 2,730 Withdrawal\n…"}
          onChange={(event) => setText(event.target.value)}
        />
      </label>
      <button
        type="button"
        className="button dark submit"
        disabled={busy || !text.trim()}
        onClick={() => void run(splitMessages(text))}
      >
        {busy ? "Reading…" : "Read messages"} <Icon name="open" />
      </button>
      {result && (
        <p className="bank-result" role="status">
          {result}
        </p>
      )}
    </div>
  );
}

function CopyRow({ label, value, secret }: { label: string; value: string; secret?: boolean }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="bank-copy">
      <span>{label}</span>
      <code>{secret ? value.slice(0, 12) + "…" : value}</code>
      <button
        type="button"
        onClick={async () => {
          try {
            await navigator.clipboard.writeText(value);
            setCopied(true);
            setTimeout(() => setCopied(false), 1500);
          } catch {
            window.prompt("Copy this:", value);
          }
        }}
      >
        {copied ? "Copied" : "Copy"}
      </button>
    </div>
  );
}

function AutomationPanel({ api }: { api: AutomationApi | null }) {
  const [info, setInfo] = useState<KeyInfo | undefined>(undefined);
  const [key, setKey] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (!api) return;
    let live = true;
    api
      .info()
      .then((value) => live && setInfo(value))
      .catch((e: unknown) => live && setError(e instanceof Error ? e.message : "Could not reach the cloud."));
    return () => {
      live = false;
    };
  }, [api]);
  if (!api)
    return (
      <div className="bank-panel">
        <p className="bank-help">
          The iPhone automation sends messages through the cloud, so it needs you to be signed
          in. It is not available in local test mode.
        </p>
      </div>
    );
  async function act(work: () => Promise<void>) {
    setBusy(true);
    setError("");
    try {
      await work();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not reach the cloud.");
    } finally {
      setBusy(false);
    }
  }
  const createKey = () =>
    act(async () => {
      setKey(await api.create());
      setInfo(await api.info());
    });
  return (
    <div className="bank-panel">
      <p className="bank-help">
        An iPhone Shortcuts automation sends each new City Bank SMS to Pocket. You review it here
        the next time you open the app.
      </p>
      {error && <p className="bank-error">{error}</p>}
      {info === undefined && !error ? (
        <p className="bank-help">Checking…</p>
      ) : key ? (
        <div className="bank-key-new">
          <b>Your import key</b>
          <p className="bank-help">Copy it now. Pocket will not show it again. If you lose it, make a new one.</p>
          <CopyRow label="Key" value={key} secret />
        </div>
      ) : info ? (
        <div className="bank-key-status">
          <span>
            Import key made {new Date(info.created_at).toLocaleDateString()} ·{" "}
            {info.last_used_at ? `last message ${new Date(info.last_used_at).toLocaleString()}` : "no messages yet"}
          </span>
          <div>
            <button type="button" disabled={busy} onClick={() => void createKey()}>
              Make a new key
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={() =>
                void act(async () => {
                  if (!window.confirm("Turn off the import key? The iPhone automation will stop working.")) return;
                  await api.revoke();
                  setInfo(null);
                })
              }
            >
              Turn off
            </button>
          </div>
        </div>
      ) : (
        <button type="button" className="button dark submit" disabled={busy} onClick={() => void createKey()}>
          Create my import key <Icon name="open" />
        </button>
      )}
      <ol className="bank-steps">
        <li>
          On your iPhone, open <b>Shortcuts</b> → <b>Automation</b> → <b>＋</b> → <b>Message</b>.
        </li>
        <li>
          Leave <b>Sender</b> empty. City Bank texts from a name, not a number, so there is no contact to pick.
          Set only <b>Message Contains</b> to <code>A/C</code>, which every City Bank transaction SMS has. Pocket
          refuses one-time passwords and other texts and never saves them. Choose <b>Run Immediately</b>, then{" "}
          <b>Next</b> → <b>New Blank Automation</b>.
        </li>
        <li>
          Add the action <b>Get Contents of URL</b> and paste this URL:
          <CopyRow label="URL" value={api.url} />
        </li>
        <li>
          Tap <b>Show More</b>. Set <b>Method</b> to <b>POST</b>. Add a <b>Header</b> named <code>apikey</code> with
          this value:
          <CopyRow label="apikey" value={api.apiKey} secret />
        </li>
        <li>
          Set <b>Request Body</b> to <b>JSON</b> and add two <b>Text</b> fields:
          <br />
          <code>p_key</code> = your import key
          <br />
          <code>p_body</code> = <b>Shortcut Input</b> (tap it and choose <b>Content</b>)
        </li>
        <li>Tap <b>Done</b>. The next City Bank transaction appears in Pocket for review.</li>
      </ol>
    </div>
  );
}

export function BankReview({
  item,
  remaining,
  buckets,
  pos,
  existing,
  onAdd,
  onSkip,
  onLink,
}: {
  item: ReviewItem<BankMessage>;
  remaining: number;
  /** Active buckets an expense can be paid from. */
  buckets: Category[];
  pos: Position;
  /** An entry already in Pocket that looks like this transaction. */
  existing: Tx | null;
  onAdd: (values: { title: string; amount: number; bucket: string | null; kind: "expense" | "income"; date: string; note: string }) => void;
  onSkip: () => void;
  onLink: (entry: Tx) => void;
}) {
  const parsed = item.parsed;
  const fee = parsed && parsed.direction === "withdrawal" ? parsed.fee : 0;
  const [kind, setKind] = useState<"expense" | "income">(parsed?.direction === "deposit" ? "income" : "expense");
  const [includeFee, setIncludeFee] = useState(fee > 0);
  const [amount, setAmount] = useState(parsed ? String(parsed.amount + fee) : "");
  const [title, setTitle] = useState("");
  const [date, setDate] = useState(item.date);
  const [note, setNote] = useState("");
  const [bucket, setBucket] = useState(buckets.find((b) => b.name === "Other")?.id ?? buckets[0]?.id ?? "");
  const body = item.messages[0].body;
  return (
    <form
      className="bank-review"
      onSubmit={(event) => {
        event.preventDefault();
        if (title.trim() && Number(amount) > 0 && (kind === "income" || bucket))
          onAdd({ title: title.trim(), amount: Number(amount), bucket: kind === "income" ? null : bucket, kind, date, note: note.trim() });
      }}
    >
      <span className="bank-count">
        {remaining} left to review{item.messages.length > 1 ? ` · the bank sent this one ${item.messages.length} times` : ""}
      </span>
      <div className={"bank-card " + (kind === "income" ? "in" : "out")}>
        <small>{parsed ? (parsed.direction === "deposit" ? "Money in" : "Money out") : "Message"}</small>
        <strong>{parsed ? (kind === "income" ? "+" : "−") + money(parsed.amount) : "Amount not found"}</strong>
        <span>
          {prettyDate(item.date)}
          {parsed?.account ? ` · A/C ${parsed.account}` : ""}
          {parsed?.balance != null ? ` · balance ${money(parsed.balance)}` : ""}
        </span>
        {parsed && !parsed.exact && <em>Best guess from an unfamiliar message. Check the amount.</em>}
      </div>
      {existing && (
        <div className="bank-match">
          <span>
            Already in Pocket? <b>{existing.title}</b> · {money(existing.amount)}
          </span>
          <button type="button" onClick={() => onLink(existing)}>
            Yes, that’s it
          </button>
        </div>
      )}
      <label>
        What was this for?
        <input
          autoFocus
          required
          maxLength={200}
          placeholder={kind === "income" ? "e.g. Salary, money from Rafi" : "e.g. Rent, sent to Mum"}
          value={title}
          onChange={(event) => setTitle(event.target.value)}
        />
      </label>
      <div className="bank-row">
        <label>
          Amount <span className="currency-hint">BDT ৳</span>
          <input
            required
            type="number"
            inputMode="decimal"
            step="0.01"
            min="0.01"
            value={amount}
            onChange={(event) => setAmount(event.target.value)}
          />
        </label>
        <label>
          Date
          <input required type="date" value={date} onChange={(event) => setDate(event.target.value)} />
        </label>
      </div>
      {fee > 0 && kind === "expense" && (
        <label className="bank-check">
          <input
            type="checkbox"
            checked={includeFee}
            onChange={(event) => {
              setIncludeFee(event.target.checked);
              setAmount((value) => String(Math.max(0, Number(value) + (event.target.checked ? fee : -fee))));
            }}
          />
          Include the {money(fee)} {parsed?.feeLabel ?? "fee"}
        </label>
      )}
      <div className="bank-row">
        <label>
          Type
          <select value={kind} onChange={(event) => setKind(event.target.value as "expense" | "income")}>
            <option value="expense">Expense</option>
            <option value="income">Money in</option>
          </select>
        </label>
        <label>
          {kind === "income" ? "Goes into" : "Paid from"}
          <select required value={kind === "income" ? "unallocated" : bucket} disabled={kind === "income"} onChange={(event) => setBucket(event.target.value)}>
            {kind === "income" ? (
              <option value="unallocated">Unallocated</option>
            ) : (
              buckets.map((b) => (
                <option key={b.id} value={b.id}>
                  {b.name} · {formatPoisha(balanceOf(pos, b.id))}
                </option>
              ))
            )}
          </select>
        </label>
      </div>
      <label>
        Note <span className="optional">Optional</span>
        <input maxLength={1000} placeholder="Anything you’d like to remember" value={note} onChange={(event) => setNote(event.target.value)} />
      </label>
      <details className="bank-original">
        <summary>Original message</summary>
        <pre>{body}</pre>
      </details>
      <div className="bank-actions">
        <button type="button" className="button ghost" onClick={onSkip}>
          Skip
        </button>
        <button type="submit" className="button dark">
          Add to Pocket
        </button>
      </div>
    </form>
  );
}
