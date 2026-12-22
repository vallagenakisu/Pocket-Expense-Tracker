"use client";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { FormEvent } from "react";
import type { Session } from "@supabase/supabase-js";
import { browserHlc } from "@/lib/hlc";
import { BankMessage, Category, FailedEntry, LocalStore, Tx } from "@/lib/local-store";
import { SyncEngine, type SyncClient, type SyncStatus } from "@/lib/sync-engine";
import { supabase } from "@/lib/supabase";
import {
  bankMessageId,
  findExistingEntry,
  parseBankSms,
  reviewQueue,
  type RawMessage,
} from "@/lib/bank-sms";
import {
  OUTSIDE,
  SAVINGS,
  UNALLOCATED,
  bucketUsage,
  bucketView,
  categoryLabel,
  fillPlan as makeFillPlan,
  localDate,
  monthBudget,
  monthOf,
  monthStats,
  position,
  sweepPlan as makeSweepPlan,
  taka,
  warnings as findWarnings,
  type EntryKind,
  type PlanLine,
} from "@/lib/ledger";
import { BankBanner, BankHub, BankReview, type AutomationApi, type ImportResult } from "./bank-sms";
import { BucketForm, DeleteEntry, FillForm, MoneyForm, SweepForm, type BucketValues, type EntryValues } from "./budget/forms";
import { PillTabs, Toggle } from "./budget/motion";
import { BucketDetail, BucketsScreen, Dashboard, SavingsScreen, TransactionsScreen } from "./budget/screens";

const newestFirst = (a: Tx, b: Tx) =>
  b.date.localeCompare(a.date) ||
  (b.created_at ?? "").localeCompare(a.created_at ?? "");

type Tab = "Dashboard" | "Buckets" | "Transactions" | "Savings" | "Settings";
type Modal =
  | { type: "entry"; kind: EntryKind; initial?: Tx; defaults?: { from?: string; to?: string } }
  | { type: "delete"; entry: Tx }
  | { type: "bucket"; id?: string }
  | { type: "bucket-detail"; id: string }
  | { type: "fill"; lines: PlanLine[] }
  | { type: "sweep"; lines: PlanLine[] }
  | { type: "bank" }
  | { type: "bank-review" };

/** Small per-device settings (theme, alerts, dismissed warnings) kept in localStorage. */
function readLocal<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(key);
    return raw === null ? fallback : (JSON.parse(raw) as T);
  } catch {
    return fallback;
  }
}
function writeLocal(key: string, value: unknown) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    /* private mode or full: the setting lasts until reload */
  }
}
const INITIAL_STATUS: SyncStatus = {
  state: "idle",
  pending: 0,
  failed: 0,
  lastSyncedAt: null,
  error: null,
  live: false,
};

/**
 * Local test mode: open the app without signing in, for trying the interface.
 * Needs NEXT_PUBLIC_LOCAL_TEST=1 at build time (only .env.local sets it; Vercel
 * builds never read that file) AND a page opened from this computer or the
 * local network, so it can never switch on for the deployed site.
 */
const LOCAL_TEST_USER = "local-test";
function isLocalTestMode() {
  if (process.env.NEXT_PUBLIC_LOCAL_TEST !== "1") return false;
  const host = location.hostname;
  return (
    host === "localhost" ||
    host === "127.0.0.1" ||
    host === "[::1]" ||
    /^(192\.168|10)\.\d+\.\d+(\.\d+)?$/.test(host) ||
    /^172\.(1[6-9]|2\d|3[01])\.\d+\.\d+$/.test(host)
  );
}
/** Never called: in local test mode the engine is always "offline". */
const LOCAL_TEST_CLIENT: SyncClient = {
  rpc: () => Promise.reject(new Error("Local test mode does not sync.")),
  auth: { getSession: async () => ({ data: { session: null } }) },
};

function timeAgo(iso: string | null, now: number) {
  if (!iso) return "not yet";
  const seconds = Math.max(0, Math.round((now - Date.parse(iso)) / 1000));
  if (seconds < 45) return "just now";
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours} h ago`;
  return new Date(iso).toLocaleDateString();
}

/** One short line that tells the user whether their data is safe and sent. */
function statusLine(status: SyncStatus, online: boolean) {
  const n = status.pending;
  if (!online || status.state === "offline")
    return { tone: "offline", text: n ? `Offline · ${n} waiting` : "Offline · saved here" };
  if (status.state === "syncing") return { tone: "syncing", text: "Syncing…" };
  if (status.state === "error") return { tone: "error", text: "Sync paused" };
  if (status.failed) return { tone: "error", text: "Needs attention" };
  if (n) return { tone: "syncing", text: `${n} waiting` };
  if (!status.lastSyncedAt) return { tone: "syncing", text: "Connecting…" };
  return { tone: "ok", text: "Synced" };
}

export default function Home() {
  const [passwordRecovery, setPasswordRecovery] = useState(false),
    [tab, setTab] = useState<Tab>("Dashboard"),
    [tx, setTx] = useState<Tx[]>([]),
    [cats, setCats] = useState<Category[]>([]),
    [bankMessages, setBankMessages] = useState<BankMessage[]>([]),
    [failedItems, setFailedItems] = useState<FailedEntry[]>([]),
    [modal, setModal] = useState<Modal | null>(null),
    [openEntryId, setOpenEntryId] = useState<string | null>(null),
    [online, setOnline] = useState(true),
    [syncStatus, setSyncStatus] = useState<SyncStatus>(INITIAL_STATUS),
    [clock, setClock] = useState(() => Date.now()),
    [appUpdating, setAppUpdating] = useState(false),
    [appUpdateMessage, setAppUpdateMessage] = useState(""),
    [updateReady, setUpdateReady] = useState(false),
    [notice, setNotice] = useState(""),
    [signedIn, setSignedIn] = useState(false),
    [booting, setBooting] = useState(true),
    [authLoading, setAuthLoading] = useState(true),
    [localTest, setLocalTest] = useState(false),
    [theme, setTheme] = useState<"dark" | "light">("light"),
    [alerts, setAlerts] = useState(false),
    [alertHint, setAlertHint] = useState(""),
    [dismissed, setDismissed] = useState<string[]>([]);
  const storeRef = useRef<LocalStore | null>(null),
    engineRef = useRef<SyncEngine | null>(null),
    activeUser = useRef<string | null>(null),
    noticeTimer = useRef<ReturnType<typeof setTimeout> | null>(null),
    swRegistration = useRef<ServiceWorkerRegistration | null>(null),
    reloadAfterUpdate = useRef(false);

  const showNotice = useCallback((message: string, ms = 2600) => {
    setNotice(message);
    if (noticeTimer.current) clearTimeout(noticeTimer.current);
    noticeTimer.current = setTimeout(() => setNotice(""), ms);
  }, []);

  /** Read everything from this device's database into the screen. */
  const reload = useCallback(async () => {
    const store = storeRef.current;
    if (!store) return;
    try {
      const [savedTx, savedCats, savedBank, failed] = await Promise.all([
        store.list("transactions"),
        store.list("categories"),
        store.list("bank_messages"),
        store.failed(),
      ]);
      if (storeRef.current !== store) return;
      setTx(savedTx.sort(newestFirst));
      setCats(
        savedCats.sort((a, b) =>
          (a.created_at ?? "").localeCompare(b.created_at ?? "") ||
          a.name.localeCompare(b.name),
        ),
      );
      setBankMessages(savedBank);
      setFailedItems(failed);
    } catch {
      /* the database closes during sign-out */
    }
  }, []);
  const stopAccount = useCallback(() => {
    engineRef.current?.stop();
    storeRef.current?.close();
    engineRef.current = null;
    storeRef.current = null;
    activeUser.current = null;
  }, []);

  const startAccount = useCallback(
    async (userId: string, localOnly: boolean) => {
      // Token refreshes and repeated sign-in events for the same account change nothing.
      if (activeUser.current === userId) return;
      stopAccount();
      activeUser.current = userId;
      setSignedIn(true);
      setAuthLoading(false);
      setBooting(true);
      const store = new LocalStore(userId, browserHlc());
      storeRef.current = store;
      try {
        await reload();
      } finally {
        setBooting(false);
      }
      const client = localOnly ? LOCAL_TEST_CLIENT : (supabase as unknown as SyncClient | null);
      if (!client || storeRef.current !== store) return;
      const engine = new SyncEngine({
        client,
        store,
        userId,
        onDataChanged: () => void reload(),
        onStatus: setSyncStatus,
        // Local test mode never contacts Supabase: the engine only seeds the
        // default categories and counts changes; it never tries to sync.
        ...(localOnly ? { isOnline: () => false, attachListeners: false } : {}),
      });
      engineRef.current = engine;
      await engine.start();
      if (localOnly) {
        // Sample data from a gitignored file on this computer, if there is one.
        const { seedLocalTestData } = await import("@/lib/local-test-data");
        await seedLocalTestData(store).catch(() => undefined);
      }
      await reload();
    },
    [reload, stopAccount],
  );

  const activateSession = useCallback(
    async (session: Session | null) => {
      if (!session) {
        stopAccount();
        setSignedIn(false);
        setTx([]);
        setCats([]);
        setBankMessages([]);
        setModal(null);
        setFailedItems([]);
        setSyncStatus(INITIAL_STATUS);
        setAuthLoading(false);
        setBooting(false);
        return;
      }
      await startAccount(session.user.id, false);
    },
    [startAccount, stopAccount],
  );

  useEffect(() => {
    let live = true;
    setOnline(navigator.onLine);
    const connectivity = () => setOnline(navigator.onLine);
    const controllerChanged = () => {
      if (reloadAfterUpdate.current) {
        reloadAfterUpdate.current = false;
        window.location.reload();
      }
    };
    const ticker = setInterval(() => setClock(Date.now()), 30_000);
    window.addEventListener("online", connectivity);
    window.addEventListener("offline", connectivity);
    // Ask the browser not to evict offline data when space runs low.
    void navigator.storage?.persist?.().catch(() => false);

    if ("serviceWorker" in navigator) {
      if (process.env.NODE_ENV !== "production") {
        // A cached app shell makes development confusing; offline mode is tested with `npm run build && npm start`.
        void navigator.serviceWorker
          .getRegistrations()
          .then((registrations) => registrations.forEach((r) => void r.unregister()));
      } else {
        navigator.serviceWorker.addEventListener("controllerchange", controllerChanged);
        navigator.serviceWorker
          .register("/sw.js")
          .then((registration) => {
            if (!live) return;
            swRegistration.current = registration;
            const watch = (worker: ServiceWorker | null) => {
              if (!worker) return;
              const check = () => {
                if (worker.state === "installed" && navigator.serviceWorker.controller) setUpdateReady(true);
              };
              worker.addEventListener("statechange", check);
              check();
            };
            if (registration.waiting && navigator.serviceWorker.controller) setUpdateReady(true);
            registration.addEventListener("updatefound", () => watch(registration.installing));
            // Make sure everything this page loaded is available offline.
            const urls = performance
              .getEntriesByType("resource")
              .map((entry) => entry.name)
              .filter((url) => url.startsWith(location.origin + "/_next/static/"));
            void navigator.serviceWorker.ready.then((ready) =>
              ready.active?.postMessage({ type: "CACHE_URLS", urls }),
            );
          })
          .catch(() => {});
      }
    }

    let unsubscribe = () => {};
    const testMode = isLocalTestMode();
    setLocalTest(testMode);
    if (testMode) {
      void startAccount(LOCAL_TEST_USER, true);
    } else if (!supabase) {
      setAuthLoading(false);
      setBooting(false);
    } else {
      const {
        data: { subscription },
      } = supabase.auth.onAuthStateChange((event, session) => {
        if (!live) return;
        if (event === "PASSWORD_RECOVERY") setPasswordRecovery(true);
        if (
          event === "INITIAL_SESSION" ||
          event === "SIGNED_IN" ||
          event === "SIGNED_OUT" ||
          event === "PASSWORD_RECOVERY"
        )
          setTimeout(() => void activateSession(session), 0);
      });
      unsubscribe = () => subscription.unsubscribe();
    }
    return () => {
      live = false;
      unsubscribe();
      clearInterval(ticker);
      stopAccount();
      window.removeEventListener("online", connectivity);
      window.removeEventListener("offline", connectivity);
      if ("serviceWorker" in navigator)
        navigator.serviceWorker.removeEventListener("controllerchange", controllerChanged);
    };
  }, [activateSession, startAccount, stopAccount]);

  /** Save locally first (works offline), then let the engine send it. */
  async function persist(work: (store: LocalStore) => Promise<void>) {
    const store = storeRef.current;
    if (!store) return false;
    try {
      await work(store);
    } catch (error) {
      showNotice(
        error instanceof Error ? `Could not save · ${error.message}` : "Could not save on this device",
        4000,
      );
      return false;
    }
    await reload();
    void engineRef.current?.localChange();
    return true;
  }

  async function syncNow() {
    const engine = engineRef.current;
    if (!engine || syncStatus.state === "syncing") return;
    if (localTest) {
      showNotice("Local test mode · nothing is sent to the cloud", 3200);
      return;
    }
    if (!navigator.onLine) {
      showNotice("Offline · your changes are safe on this device", 3200);
      return;
    }
    await engine.syncNow();
  }

  async function updateApp() {
    if (appUpdating) return;
    if (!("serviceWorker" in navigator)) {
      setAppUpdateMessage("App updates are not available in this browser.");
      return;
    }
    if (!navigator.onLine && !updateReady) {
      setAppUpdateMessage("Connect to the internet to check for an app update.");
      return;
    }
    setAppUpdating(true);
    setAppUpdateMessage("Checking for an update…");
    try {
      const registration =
        swRegistration.current ?? (await navigator.serviceWorker.ready);
      swRegistration.current = registration;
      if (!registration.waiting) await registration.update();
      let waitingWorker = registration.waiting;
      const installingWorker = registration.installing;
      if (!waitingWorker && installingWorker) {
        waitingWorker = await new Promise<ServiceWorker | null>((resolve) => {
          let settled = false;
          const finish = (worker: ServiceWorker | null) => {
            if (settled) return;
            settled = true;
            installingWorker.removeEventListener("statechange", onStateChange);
            clearTimeout(timeout);
            resolve(worker);
          };
          const onStateChange = () => {
            if (installingWorker.state === "installed")
              finish(registration.waiting ?? installingWorker);
            else if (installingWorker.state === "redundant")
              finish(registration.waiting);
          };
          const timeout = setTimeout(() => finish(registration.waiting), 20000);
          installingWorker.addEventListener("statechange", onStateChange);
          onStateChange();
        });
      }
      if (waitingWorker && navigator.serviceWorker.controller) {
        reloadAfterUpdate.current = true;
        setAppUpdateMessage("Installing the update…");
        waitingWorker.postMessage({ type: "SKIP_WAITING" });
      } else {
        setAppUpdateMessage("Pocket is already up to date.");
      }
    } catch {
      setAppUpdateMessage("Could not check for updates. Try again when you are online.");
    } finally {
      setAppUpdating(false);
    }
  }

  // Per-device preferences.
  useEffect(() => {
    setTheme(readLocal<"dark" | "light">("pocket-theme", "light"));
    setAlerts(readLocal("pocket-alerts", false));
  }, []);
  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    document.querySelector('meta[name="theme-color"]')?.setAttribute("content", theme === "light" ? "#dcefdc" : "#0b1018");
  }, [theme]);
  useEffect(() => {
    if (signedIn && activeUser.current) setDismissed(readLocal(`pocket-dismissed:${activeUser.current}`, []));
  }, [signedIn]);

  // ---------------------------------------------------------------------------
  // Money
  const today = localDate(new Date(clock));
  const month = monthOf(today);
  const allBuckets = useMemo(() => cats.filter((c) => c.kind !== "income"), [cats]);
  const activeBuckets = useMemo(() => allBuckets.filter((b) => !b.archived_at), [allBuckets]);
  const archivedBuckets = useMemo(() => allBuckets.filter((b) => b.archived_at), [allBuckets]);
  const pos = useMemo(() => position(tx, allBuckets), [tx, allBuckets]);
  const stats = useMemo(() => monthStats(tx, month), [tx, month]);
  const budget = useMemo(() => monthBudget(allBuckets), [allBuckets]);
  const views = useMemo(() => activeBuckets.map((b) => bucketView(b, pos, stats)), [activeBuckets, pos, stats]);
  const allWarnings = useMemo(() => findWarnings(tx, allBuckets, month), [tx, allBuckets, month]);
  const shownWarnings = useMemo(() => allWarnings.filter((w) => !dismissed.includes(w.key)), [allWarnings, dismissed]);
  const fill = useMemo(() => makeFillPlan(tx, allBuckets, month), [tx, allBuckets, month]);
  const bankReview = useMemo(() => reviewQueue(bankMessages, today), [bankMessages, today]);
  const linkedEntries = useMemo(
    () => new Set(bankMessages.map((m) => m.transaction_id).filter((id): id is string => !!id)),
    [bankMessages],
  );

  // A notification for each new warning, once per warning (month, bucket and level).
  useEffect(() => {
    const user = activeUser.current;
    if (!alerts || !user || !shownWarnings.length || typeof Notification === "undefined" || Notification.permission !== "granted") return;
    const key = `pocket-notified:${user}`;
    const sent = readLocal<string[]>(key, []);
    const fresh = shownWarnings.filter((w) => !sent.includes(w.key)).slice(0, 2);
    if (!fresh.length) return;
    for (const w of fresh) {
      const options = { body: w.message, tag: w.key, icon: "/icon.svg" };
      if (swRegistration.current) void swRegistration.current.showNotification(w.title, options).catch(() => undefined);
      else {
        try { new Notification(w.title, options); } catch { /* not allowed here */ }
      }
    }
    writeLocal(key, [...sent.filter((k) => k.startsWith(month)), ...fresh.map((w) => w.key)]);
  }, [alerts, shownWarnings, month]);

  function dismissWarning(key: string) {
    const next = [...dismissed.filter((k) => k.startsWith(month)), key];
    setDismissed(next);
    if (activeUser.current) writeLocal(`pocket-dismissed:${activeUser.current}`, next);
  }

  async function toggleAlerts(on: boolean) {
    setAlertHint("");
    if (on) {
      if (typeof Notification === "undefined") {
        setAlertHint("This browser can’t show notifications. On iPhone, add Pocket to the Home Screen first. Warnings still appear on the Dashboard.");
        return;
      }
      const permission = Notification.permission === "default" ? await Notification.requestPermission() : Notification.permission;
      if (permission !== "granted") {
        setAlertHint("Notifications are turned off for Pocket in your settings. Warnings still appear on the Dashboard.");
        return;
      }
    }
    setAlerts(on);
    writeLocal("pocket-alerts", on);
  }

  /** Build and save one entry (new or edited). */
  async function saveEntry(values: EntryValues, initial?: Tx) {
    const entry: Tx = {
      id: initial?.id ?? crypto.randomUUID(),
      kind: values.kind,
      title: values.title.slice(0, 200),
      category: values.from || values.to ? categoryLabel(values.kind, values.from, values.to, allBuckets) : initial?.category ?? "Other",
      amount: values.amount,
      date: values.date,
      note: values.note || null,
      merchant: values.merchant || null,
      from_account: values.from,
      to_account: values.to,
      created_at: initial?.created_at ?? new Date().toISOString(),
    };
    const saved = await persist((store) => store.save("transactions", entry));
    if (saved) {
      setModal(null);
      showNotice(initial ? "Saved" : navigator.onLine ? "Saved" : "Saved on this device · will sync when online");
    }
    return saved;
  }

  /** Save several moves (filling buckets, or the month-end sweep) with progress. */
  async function runPlan(lines: PlanLine[], kind: "allocation" | "savings_deposit", report: (f: number) => void) {
    const date = today;
    const now = new Date().toISOString();
    const saved = await persist(async (store) => {
      let i = 0;
      for (const line of lines) {
        const from = kind === "allocation" ? UNALLOCATED : line.bucket.id;
        const to = kind === "allocation" ? line.bucket.id : SAVINGS;
        await store.save("transactions", {
          id: crypto.randomUUID(),
          kind,
          title: kind === "allocation" ? `Filled ${line.bucket.name}` : `${line.bucket.name} → Savings`,
          category: categoryLabel(kind, from, to, allBuckets),
          amount: taka(line.amount),
          date,
          note: null,
          merchant: null,
          from_account: from,
          to_account: to,
          created_at: now,
        });
        report(++i / lines.length);
      }
    });
    if (saved) setTimeout(() => setModal(null), 1500);
    return saved;
  }

  async function deleteEntry(entry: Tx) {
    if (await persist((store) => store.remove("transactions", entry.id))) {
      setModal(null);
      showNotice(navigator.onLine ? "Deleted" : "Deleted · will sync when online", 3000);
    }
  }

  async function saveBucket(values: BucketValues, id?: string) {
    const existing = id ? cats.find((c) => c.id === id) : undefined;
    const bucket: Category = existing
      ? { ...existing, ...values }
      : { id: crypto.randomUUID(), kind: "expense", archived_at: null, created_at: new Date().toISOString(), ...values };
    const saved = await persist((store) => store.save("categories", bucket));
    if (saved) {
      setModal(id ? { type: "bucket-detail", id } : null);
      showNotice(existing ? "Bucket saved" : `Created “${values.name}”`);
    }
    return saved;
  }
  async function setArchived(id: string, archived: boolean) {
    const bucket = cats.find((c) => c.id === id);
    if (!bucket) return;
    if (await persist((store) => store.save("categories", { ...bucket, archived_at: archived ? new Date().toISOString() : null }))) {
      setModal(null);
      showNotice(archived ? `Archived “${bucket.name}”` : `Restored “${bucket.name}”`);
    }
  }
  async function deleteBucket(id: string) {
    const bucket = cats.find((c) => c.id === id);
    if (await persist((store) => store.remove("categories", id))) {
      setModal(null);
      showNotice(`Deleted “${bucket?.name ?? "bucket"}”`);
    }
  }

  const entryActions = {
    openId: openEntryId,
    setOpenId: setOpenEntryId,
    onEdit: (entry: Tx) => setModal({ type: "entry", kind: entry.kind, initial: entry }),
    onDelete: (entry: Tx) => setModal({ type: "delete", entry }),
  };
  const openEntry = (kind: EntryKind, defaults?: { from?: string; to?: string }) => setModal({ type: "entry", kind, defaults });
  const openFill = () => setModal({ type: "fill", lines: fill });
  const openSweep = () => setModal({ type: "sweep", lines: makeSweepPlan(tx, allBuckets) });
  const automation = useMemo<AutomationApi | null>(() => {
    const client = supabase;
    if (!client || localTest) return null;
    const call = async <T,>(fn: string) => {
      const { data, error } = await client.rpc(fn);
      if (error)
        throw new Error(
          /function .* does not exist|schema cache/i.test(error.message)
            ? "The cloud database needs the bank SMS update (run the bank_sms_import migration)."
            : error.message,
        );
      return data as T;
    };
    return {
      url: `${process.env.NEXT_PUBLIC_SUPABASE_URL}/rest/v1/rpc/sms_inbox_push`,
      apiKey: process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ?? "",
      info: () => call("sms_import_key_info"),
      create: () => call("sms_import_key_create"),
      revoke: () => call("sms_import_key_revoke"),
    };
  }, [localTest]);
  const status = localTest
    ? { tone: "offline", text: "Local test mode · not syncing" }
    : statusLine(syncStatus, online);
  /** Keep new bank transactions for review. Messages already seen, codes and other texts are left out. */
  async function importBankMessages(raw: RawMessage[]): Promise<ImportResult | null> {
    const userId = activeUser.current;
    // Learn about messages reviewed on other devices first.
    if (!localTest && navigator.onLine) await engineRef.current?.syncNow().catch(() => undefined);
    const store = storeRef.current;
    if (!store || !userId) return null;
    const result: ImportResult = { added: 0, duplicates: 0, codes: 0, other: 0 };
    const known = await store.list("bank_messages");
    const ids = new Set(known.map((m) => m.id));
    const keys = new Set(known.map((m) => parseBankSms(m.body)).flatMap((p) => (p.type === "transaction" ? [p.key] : [])));
    const fresh: BankMessage[] = [];
    for (const message of raw) {
      const parsed = parseBankSms(message.body);
      if (parsed.type === "otp") result.codes++;
      else if (parsed.type === "other" || message.body.length > 2000) result.other++;
      else {
        const id = await bankMessageId(userId, message.body);
        if (ids.has(id) || keys.has(parsed.key)) result.duplicates++;
        else {
          ids.add(id);
          keys.add(parsed.key);
          fresh.push({ id, body: message.body, received_at: message.receivedAt, status: "pending", created_at: message.receivedAt ?? new Date().toISOString() });
        }
      }
    }
    // Seeded: a decision made on another device always wins over this import.
    if (fresh.length && !(await persist(async (s) => { for (const m of fresh) await s.seed("bank_messages", m); }))) return null;
    result.added = fresh.length;
    return result;
  }
  async function decideBank(messages: BankMessage[], status: "added" | "skipped", transactionId: string | null, entry?: Tx) {
    return persist(async (store) => {
      if (entry) await store.save("transactions", entry);
      for (const m of messages) await store.save("bank_messages", { ...m, status, transaction_id: transactionId });
    });
  }
  async function openBankReview() {
    // Copies of transactions already decided take the same decision.
    for (const item of bankReview.settled)
      await decideBank([item.message], item.status, item.transaction_id);
    setModal({ type: "bank-review" });
  }
  async function retryFailed(item: FailedEntry) {
    await storeRef.current?.retryFailed(item.key);
    await reload();
    void engineRef.current?.localChange();
  }
  async function discardFailed(item: FailedEntry) {
    await storeRef.current?.discardFailed(item.key);
    await reload();
    void engineRef.current?.syncNow();
  }

  if (authLoading)
    return (
      <div className="boot-screen auth-loading" aria-label="Loading Pocket">
        <span className="boot-mark">p</span>
        <span className="boot-spinner" />
      </div>
    );
  if (passwordRecovery)
    return <PasswordRecoveryGate onDone={() => setPasswordRecovery(false)} />;
  if (!signedIn || (!supabase && !localTest)) return <AuthGate configured={!!supabase} />;

  const editing = modal?.type === "entry" ? modal.initial : undefined;
  return (
    <main className="app-shell minimal pk-app">
      <section className="main">
        <header className="topbar">
          <div className="mobile-brand">
            <span className="brand-mark">p</span> Pocket
          </div>
          <div className="top-right">
            <button
              type="button"
              className={"sync-status " + status.tone}
              onClick={() => setTab("Settings")}
              aria-live="polite"
            >
              <i aria-hidden="true" />
              {status.text}
            </button>
          </div>
        </header>
        {updateReady && (
          <button type="button" className="update-banner" onClick={() => void updateApp()}>
            A new version of Pocket is ready · <b>Reload</b>
          </button>
        )}
        <div className="content simple-content pk-content" key={tab}>
          {tab === "Dashboard" && (
            <Dashboard
              ready={!booting}
              pos={pos}
              stats={stats}
              budget={budget}
              views={views}
              buckets={allBuckets}
              recent={tx.slice(0, 6)}
              warnings={shownWarnings}
              fillPlan={fill}
              banner={<BankBanner count={bankReview.queue.length} onOpen={() => void openBankReview()} />}
              actions={entryActions}
              onAction={(kind) => openEntry(kind)}
              onOpenBucket={(id) => setModal({ type: "bucket-detail", id })}
              onDismiss={dismissWarning}
              onFill={openFill}
              onSeeAll={() => setTab("Transactions")}
            />
          )}
          {tab === "Buckets" && (
            <BucketsScreen
              pos={pos}
              views={views}
              archived={archivedBuckets}
              buckets={allBuckets}
              onNew={() => setModal({ type: "bucket" })}
              onOpen={(id) => setModal({ type: "bucket-detail", id })}
              onEdit={(id) => setModal({ type: "bucket", id })}
              onAllocate={(id) => openEntry("allocation", id ? { to: id } : undefined)}
              onTransferOut={(id) => openEntry("transfer", { from: id })}
              onFill={openFill}
              onRestore={(id) => void setArchived(id, false)}
            />
          )}
          {tab === "Transactions" && (
            <TransactionsScreen entries={tx} buckets={allBuckets} actions={entryActions} onAdd={() => openEntry("expense")} />
          )}
          {tab === "Savings" && (
            <SavingsScreen
              entries={tx}
              pos={pos}
              buckets={allBuckets}
              month={month}
              actions={entryActions}
              onDeposit={() => openEntry("savings_deposit")}
              onWithdraw={() => openEntry("savings_withdrawal")}
              onSweep={openSweep}
            />
          )}
          {tab === "Settings" && (
            <div className="pk-screen pk-settings">
              <h1>Settings</h1>
              <section className="pk-card">
                <h2>This device</h2>
                <Toggle
                  label="Dark theme"
                  hint="Use the dark look instead of mint glass."
                  checked={theme === "dark"}
                  onChange={(on) => {
                    const next = on ? "dark" : "light";
                    setTheme(next);
                    writeLocal("pocket-theme", next);
                  }}
                />
                <Toggle
                  label="Spending alerts"
                  hint="A notification when a bucket or your month passes 70%, 85% or 100% of its budget, once each a month. Warnings always show on Home."
                  checked={alerts}
                  onChange={(on) => void toggleAlerts(on)}
                />
                {alertHint && <p className="pk-hint" role="status">{alertHint}</p>}
              </section>
              <section className="pk-card">
                <h2>Bank SMS</h2>
                <p className="pk-hint">Bring City Bank transactions into Pocket and say what each was for.</p>
                <button type="button" className="pk-button" onClick={() => setModal({ type: "bank" })}>
                  {bankReview.queue.length ? `Open · ${bankReview.queue.length} to review` : "Open Bank SMS"}
                </button>
              </section>
            <section className="sync-screen">
              <h2 className="simple-title">Cloud sync</h2>
              <div
                className={
                  "sync-orbit " +
                  (syncStatus.state === "syncing"
                    ? "is-syncing"
                    : online
                      ? "is-online"
                      : "is-offline")
                }
              >
                <span className="sync-orbit-ring" aria-hidden="true" />
                <button
                  type="button"
                  className="sync-orbit-button"
                  onClick={() => void syncNow()}
                  disabled={syncStatus.state === "syncing"}
                  aria-label={syncStatus.state === "syncing" ? "Syncing" : "Sync now"}
                >
                  <span className="sync-glyph" aria-hidden="true">
                    ↻
                  </span>
                  <b>{syncStatus.state === "syncing" ? "Syncing" : "Sync"}</b>
                </button>
              </div>
              <p className="sync-state" aria-live="polite">
                {localTest
                  ? "Local test mode: everything stays on this device and nothing is sent to the cloud. Remove NEXT_PUBLIC_LOCAL_TEST from .env.local and rebuild to sign in again."
                  : syncStatus.state === "error" && syncStatus.error
                  ? syncStatus.error
                  : !online
                    ? "You are offline. Everything you add is saved on this device and syncs by itself when you reconnect."
                    : syncStatus.state === "syncing"
                      ? "Syncing your data…"
                      : syncStatus.pending
                        ? `${syncStatus.pending} change${syncStatus.pending === 1 ? "" : "s"} waiting to sync.`
                        : "Everything is up to date. Pocket syncs automatically."}
              </p>
              <span className={"sync-connection " + (online ? "connected" : "disconnected")}>
                Last synced {timeAgo(syncStatus.lastSyncedAt, clock)}
                {online && syncStatus.live ? " · live updates on" : ""}
              </span>
              <section className="sync-conflicts" aria-live="polite">
                {failedItems.length > 0 && (
                  <>
                    <h2>Changes that couldn’t sync</h2>
                    <p>
                      The cloud refused these changes. They are still on this
                      device. Discard one to restore the cloud version.
                    </p>
                    {failedItems.map((item) => (
                      <article className="sync-conflict" key={item.key}>
                        <div>
                          <b>{item.label}</b>
                          <small>{item.error}</small>
                        </div>
                        <div className="sync-conflict-actions">
                          <button type="button" onClick={() => void discardFailed(item)}>
                            Discard
                          </button>
                          <button type="button" onClick={() => void retryFailed(item)}>
                            Try again
                          </button>
                        </div>
                      </article>
                    ))}
                  </>
                )}
              </section>
              <div className="app-update">
                <button
                  type="button"
                  className="app-update-button"
                  onClick={() => void updateApp()}
                  disabled={appUpdating}
                >
                  {appUpdating ? "Updating…" : updateReady ? "Install update" : "Update app"}
                </button>
                <p className="app-update-message" aria-live="polite">
                  {appUpdateMessage || "Check for and install the latest Pocket version."}
                </p>
              </div>
            </section>
              {!localTest && (
                <button type="button" className="pk-button ghost pk-signout" onClick={() => void supabase?.auth.signOut()}>
                  Sign out
                </button>
              )}
            </div>
          )}
        </div>
        <PillTabs<Tab>
          label="Sections"
          render="nav"
          className="pk-nav"
          value={tab}
          onChange={(t) => { setTab(t); setOpenEntryId(null); }}
          items={[
            { value: "Dashboard", label: "Home", icon: "⌂" },
            { value: "Buckets", label: "Buckets", icon: "◫" },
            { value: "Transactions", label: "History", icon: "≡" },
            { value: "Savings", label: "Savings", icon: "♡" },
            { value: "Settings", label: "Settings", icon: "⚙", badge: syncStatus.failed },
          ]}
        />
        {modal && (
          <div className="modal-backdrop" onClick={() => setModal(null)}>
            <div className="modal pk-modal" onClick={(e) => e.stopPropagation()}>
              <button className="modal-close" aria-label="Close" onClick={() => setModal(null)}>
                ×
              </button>
              {modal.type === "entry" ? (
                <MoneyForm
                  key={(editing?.id ?? "new") + modal.kind}
                  kind={modal.kind}
                  initial={editing}
                  defaults={modal.defaults}
                  buckets={allBuckets.filter((b) => !b.archived_at || b.id === editing?.from_account || b.id === editing?.to_account)}
                  pos={editing ? position(tx.filter((t) => t.id !== editing.id), allBuckets) : pos}
                  onSave={(values) => saveEntry(values, editing)}
                />
              ) : modal.type === "delete" ? (
                <DeleteEntry entry={modal.entry} onConfirm={() => void deleteEntry(modal.entry)} onCancel={() => setModal(null)} />
              ) : modal.type === "bucket" ? (
                <BucketForm
                  initial={modal.id ? cats.find((c) => c.id === modal.id) : undefined}
                  usage={modal.id ? bucketUsage(modal.id, tx, pos) : undefined}
                  existingNames={allBuckets.map((b) => b.name)}
                  onSave={(values) => saveBucket(values, modal.id)}
                  onArchive={() => modal.id && void setArchived(modal.id, true)}
                  onRestore={() => modal.id && void setArchived(modal.id, false)}
                  onDelete={() => modal.id && void deleteBucket(modal.id)}
                />
              ) : modal.type === "bucket-detail" ? (
                (() => {
                  const bucket = allBuckets.find((b) => b.id === modal.id);
                  if (!bucket) return <p className="pk-empty">This bucket no longer exists.</p>;
                  return (
                    <BucketDetail
                      view={bucketView(bucket, pos, stats)}
                      bucket={bucket}
                      entries={tx.filter((t) => t.from_account === bucket.id || t.to_account === bucket.id)}
                      buckets={allBuckets}
                      actions={entryActions}
                      onExpense={() => openEntry("expense", { from: bucket.id })}
                      onAllocate={() => openEntry("allocation", { to: bucket.id })}
                      onTransferOut={() => openEntry("transfer", { from: bucket.id })}
                      onEdit={() => setModal({ type: "bucket", id: bucket.id })}
                    />
                  );
                })()
              ) : modal.type === "fill" ? (
                <FillForm lines={modal.lines} unallocated={pos.unallocated} onRun={(lines, report) => runPlan(lines, "allocation", report)} />
              ) : modal.type === "sweep" ? (
                <SweepForm lines={modal.lines} onRun={(lines, report) => runPlan(lines, "savings_deposit", report)} />
              ) : modal.type === "bank" ? (
                <BankHub
                  pending={bankReview.queue.length}
                  onReview={() => void openBankReview()}
                  onSkipAll={() =>
                    void decideBank(bankReview.queue.flatMap((item) => item.messages), "skipped", null).then(
                      (saved) => saved && showNotice("Skipped"),
                    )
                  }
                  onImport={importBankMessages}
                  automation={automation}
                />
              ) : (
                bankReview.queue[0] ? (
                  <BankReview
                    key={bankReview.queue[0].key}
                    item={bankReview.queue[0]}
                    remaining={bankReview.queue.length}
                    buckets={activeBuckets}
                    pos={pos}
                    existing={findExistingEntry(tx, bankReview.queue[0], linkedEntries)}
                    onAdd={(values) => {
                      const from = values.kind === "expense" ? values.bucket : OUTSIDE;
                      const to = values.kind === "expense" ? OUTSIDE : UNALLOCATED;
                      const entry: Tx = {
                        id: crypto.randomUUID(),
                        kind: values.kind,
                        title: values.title,
                        category: categoryLabel(values.kind, from, to, allBuckets),
                        amount: values.amount,
                        date: values.date,
                        note: values.note || null,
                        merchant: null,
                        from_account: from,
                        to_account: to,
                        created_at: new Date().toISOString(),
                      };
                      void decideBank(bankReview.queue[0].messages, "added", entry.id, entry).then(
                        (saved) => saved && showNotice(`Added “${values.title}”`),
                      );
                    }}
                    onSkip={() => void decideBank(bankReview.queue[0].messages, "skipped", null)}
                    onLink={(entry) =>
                      void decideBank(bankReview.queue[0].messages, "added", entry.id).then(
                        (saved) => saved && showNotice(`Matched with “${entry.title}”`),
                      )
                    }
                  />
                ) : (
                  <div className="bank-done">
                    <h2>All caught up</h2>
                    <p className="form-sub">Every bank transaction has been reviewed.</p>
                    <button className="pk-submit" onClick={() => setModal(null)}>
                      Done
                    </button>
                  </div>
                )
              )}
            </div>
          </div>
        )}
        {notice && <div className="toast">✓ &nbsp; {notice}</div>}
      </section>
    </main>
  );
}

function AuthGate({ configured }: { configured: boolean }) {
  const [mode, setMode] = useState<"signin" | "signup" | "reset">("signin");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const [sending, setSending] = useState(false);

  function switchMode(next: "signin" | "signup" | "reset") {
    setMode(next);
    setMessage("");
    setError("");
  }

  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (!supabase) return;
    setSending(true);
    setMessage("");
    setError("");
    const normalizedEmail = email.trim();
    try {
      let authError: Error | null = null;
      if (mode === "signin") {
        const { error } = await supabase.auth.signInWithPassword({
          email: normalizedEmail,
          password,
        });
        authError = error;
      } else if (mode === "signup") {
        const { error } = await supabase.auth.signUp({
          email: normalizedEmail,
          password,
        });
        authError = error;
      } else {
        const { error } = await supabase.auth.resetPasswordForEmail(
          normalizedEmail,
          { redirectTo: location.origin },
        );
        authError = error;
      }
      if (authError) {
        setError(authError.message);
        return;
      }
      if (mode === "signup") {
        setMessage("Check your email to confirm your account, then sign in.");
      } else if (mode === "reset") {
        setMessage(
          "If an account exists for this email, a password reset link is on its way.",
        );
      }
    } catch {
      setError(
        "Could not reach Supabase. Check your connection and try again.",
      );
    } finally {
      setSending(false);
    }
  }

  return (
    <main className="auth-screen">
      <div className="auth-card">
        <div className="auth-brand">
          <span className="brand-mark">p</span>
          <span>Pocket</span>
        </div>
        {!configured ? (
          <>
            <h1>Connect Supabase</h1>
            <p>
              Add the Supabase URL and publishable key to your environment to
              enable secure sign-in.
            </p>
            <code>
              NEXT_PUBLIC_SUPABASE_URL
              <br />
              NEXT_PUBLIC_SUPABASE_ANON_KEY
            </code>
          </>
        ) : (
          <>
            <h1>
              {mode === "signin"
                ? "Welcome back"
                : mode === "signup"
                  ? "Create your account"
                  : "Reset password"}
            </h1>
            <p>
              {mode === "signin"
                ? "Sign in to see your Pocket account."
                : mode === "signup"
                  ? "Create an account to sync your money across devices."
                  : "Enter your email and we’ll send a password reset link."}
            </p>
            {mode !== "reset" && (
              <div
                className="auth-mode-switch"
                role="group"
                aria-label="Account action"
              >
                <button
                  type="button"
                  className="auth-mode-button"
                  aria-pressed={mode === "signin"}
                  onClick={() => switchMode("signin")}
                >
                  Sign in
                </button>
                <button
                  type="button"
                  className="auth-mode-button"
                  aria-pressed={mode === "signup"}
                  onClick={() => switchMode("signup")}
                >
                  Create account
                </button>
              </div>
            )}
            <form onSubmit={submit}>
              <label>
                Email address
                <input
                  type="email"
                  required
                  autoComplete="email"
                  placeholder="you@example.com"
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                />
              </label>
              {mode !== "reset" && (
                <label>
                  Password
                  <input
                    type="password"
                    required
                    minLength={mode === "signup" ? 8 : undefined}
                    autoComplete={
                      mode === "signup" ? "new-password" : "current-password"
                    }
                    placeholder={
                      mode === "signup"
                        ? "At least 8 characters"
                        : "Your password"
                    }
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                  />
                </label>
              )}
              {mode === "signin" && (
                <button
                  type="button"
                  className="auth-text-button"
                  onClick={() => switchMode("reset")}
                >
                  Forgot password?
                </button>
              )}
              <button className="button dark submit" disabled={sending}>
                {sending
                  ? "Please wait…"
                  : mode === "signin"
                    ? "Sign in"
                    : mode === "signup"
                      ? "Create account"
                      : "Send reset link"}
              </button>
            </form>
            {mode === "reset" && (
              <button
                type="button"
                className="auth-text-button auth-back"
                onClick={() => switchMode("signin")}
              >
                Back to sign in
              </button>
            )}
            {message && (
              <p className="auth-message" role="status">
                {message}
              </p>
            )}
            {error && (
              <p className="auth-error" role="alert">
                {error}
              </p>
            )}
          </>
        )}
      </div>
    </main>
  );
}

function PasswordRecoveryGate({ onDone }: { onDone: () => void }) {
  const [password, setPassword] = useState("");
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);

  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (!supabase) return;
    setSaving(true);
    setError("");
    try {
      const { error } = await supabase.auth.updateUser({ password });
      if (error) {
        setError(error.message);
        return;
      }
      onDone();
    } catch {
      setError(
        "Could not reach Supabase. Check your connection and try again.",
      );
    } finally {
      setSaving(false);
    }
  }

  return (
    <main className="auth-screen">
      <div className="auth-card">
        <div className="auth-brand">
          <span className="brand-mark">p</span>
          <span>Pocket</span>
        </div>
        <h1>Choose a new password</h1>
        <p>Use at least 8 characters for your Pocket account.</p>
        <form onSubmit={submit}>
          <label>
            New password
            <input
              type="password"
              required
              minLength={8}
              autoComplete="new-password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
            />
          </label>
          <button className="button dark submit" disabled={saving}>
            {saving ? "Saving…" : "Update password"}
          </button>
        </form>
        {error && (
          <p className="auth-error" role="alert">
            {error}
          </p>
        )}
      </div>
    </main>
  );
}
