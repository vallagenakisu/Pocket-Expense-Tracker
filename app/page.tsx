"use client";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { FormEvent, KeyboardEvent } from "react";
import type { Session } from "@supabase/supabase-js";
import { browserHlc } from "@/lib/hlc";
import {
  BankMessage,
  Category,
  Contribution,
  FailedEntry,
  Goal,
  Kind,
  LocalStore,
  Tx,
} from "@/lib/local-store";
import { SyncEngine, type SyncClient, type SyncStatus } from "@/lib/sync-engine";
import { supabase } from "@/lib/supabase";
import {
  bankMessageId,
  findExistingEntry,
  parseBankSms,
  reviewQueue,
  type RawMessage,
} from "@/lib/bank-sms";
import { BankBanner, BankHub, BankReview, type AutomationApi, type ImportResult } from "./bank-sms";

const money = (v: number) =>
  new Intl.NumberFormat("en-BD", {
    style: "currency",
    currency: "BDT",
    minimumFractionDigits: 0,
    maximumFractionDigits: 2,
  }).format(v);

const todayISO = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};

const newestFirst = (a: Tx, b: Tx) =>
  b.date.localeCompare(a.date) ||
  (b.created_at ?? "").localeCompare(a.created_at ?? "");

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
    [tab, setTab] = useState("Home"),
    [shown, setShown] = useState(10),
    [tx, setTx] = useState<Tx[]>([]),
    [cats, setCats] = useState<Category[]>([]),
    [goals, setGoals] = useState<Goal[]>([]),
    [contributions, setContributions] = useState<Contribution[]>([]),
    [bankMessages, setBankMessages] = useState<BankMessage[]>([]),
    [failedItems, setFailedItems] = useState<FailedEntry[]>([]),
    [modal, setModal] = useState<
      | "expense"
      | "income"
      | "category"
      | "goal"
      | "contribution"
      | "edit"
      | "delete"
      | "bank"
      | "bank-review"
      | null
    >(null),
    [activeExpense, setActiveExpense] = useState<Tx | null>(null),
    [openExpenseId, setOpenExpenseId] = useState<string | null>(null),
    [online, setOnline] = useState(true),
    [syncStatus, setSyncStatus] = useState<SyncStatus>(INITIAL_STATUS),
    [clock, setClock] = useState(() => Date.now()),
    [appUpdating, setAppUpdating] = useState(false),
    [appUpdateMessage, setAppUpdateMessage] = useState(""),
    [updateReady, setUpdateReady] = useState(false),
    [notice, setNotice] = useState(""),
    [signedIn, setSignedIn] = useState(false),
    [activeGoal, setActiveGoal] = useState<Goal | null>(null),
    [booting, setBooting] = useState(true),
    [authLoading, setAuthLoading] = useState(true),
    [localTest, setLocalTest] = useState(false);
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
      const [savedTx, savedCats, savedGoals, savedContributions, savedBank, failed] =
        await Promise.all([
          store.list("transactions"),
          store.list("categories"),
          store.list("savings_goals"),
          store.list("goal_contributions"),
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
      setGoals(savedGoals.sort((a, b) => a.created_at.localeCompare(b.created_at)));
      setContributions(savedContributions);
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
        setGoals([]);
        setCats([]);
        setContributions([]);
        setBankMessages([]);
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

  const savedByGoal = useMemo(() => {
    const totals = new Map<string, number>();
    for (const item of contributions)
      totals.set(item.goal_id, (totals.get(item.goal_id) ?? 0) + item.amount);
    return totals;
  }, [contributions]);
  const spent = useMemo(
    () => tx.filter((t) => t.kind === "expense").reduce((a, t) => a + t.amount, 0),
    [tx],
  );
  const income = useMemo(
    () => tx.filter((t) => t.kind === "income").reduce((a, t) => a + t.amount, 0),
    [tx],
  );
  const maxCat = Math.max(
    ...cats.map((c) =>
      tx
        .filter((t) => t.category === c.name && t.kind === "expense")
        .reduce((s, t) => s + t.amount, 0),
    ),
    1,
  );
  const bankReview = useMemo(() => reviewQueue(bankMessages, todayISO()), [bankMessages]);
  const linkedEntries = useMemo(
    () => new Set(bankMessages.map((m) => m.transaction_id).filter((id): id is string => !!id)),
    [bankMessages],
  );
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

  async function addTx(title: string, amount: number, category: string, kind: Kind, note: string) {
    const item: Tx = {
      id: crypto.randomUUID(),
      title,
      amount,
      category,
      kind,
      note: note || null,
      date: todayISO(),
      created_at: new Date().toISOString(),
    };
    if (await persist((store) => store.save("transactions", item))) {
      setModal(null);
      showNotice(navigator.onLine ? "Saved" : "Saved on this device · will sync when online");
    }
  }
  async function updateExpense(expense: Tx, title: string, amount: number, category: string, note: string) {
    const updated: Tx = { ...expense, title, amount, category, note: note || null };
    if (await persist((store) => store.save("transactions", updated))) {
      setModal(null);
      setActiveExpense(null);
      setOpenExpenseId(null);
      showNotice("Expense updated");
    }
  }
  async function deleteExpense(expense: Tx) {
    if (await persist((store) => store.remove("transactions", expense.id))) {
      setModal(null);
      setActiveExpense(null);
      setOpenExpenseId(null);
      showNotice(navigator.onLine ? "Expense deleted" : "Expense deleted · will sync when online", 3000);
    }
  }
  async function addGoal(name: string, target: number, frequency: Goal["frequency"]) {
    const item: Goal = {
      id: crypto.randomUUID(),
      name,
      target,
      saved: 0,
      frequency,
      created_at: new Date().toISOString(),
    };
    if (await persist((store) => store.save("savings_goals", item))) setModal(null);
  }
  async function addSaving(goal: Goal, amount: number) {
    // Each contribution is its own record, so savings added on two devices add up.
    const item: Contribution = {
      id: crypto.randomUUID(),
      goal_id: goal.id,
      amount,
      date: todayISO(),
      created_at: new Date().toISOString(),
    };
    if (await persist((store) => store.save("goal_contributions", item))) setModal(null);
  }
  async function addCategory(name: string, iconName: string) {
    if (cats.some((c) => c.name.toLowerCase() === name.toLowerCase())) {
      showNotice(`“${name}” already exists`);
      return;
    }
    const item: Category = {
      id: crypto.randomUUID(),
      name,
      icon: iconName || "✦",
      color: "#9a9a8e",
      kind: "expense",
      created_at: new Date().toISOString(),
    };
    if (await persist((store) => store.save("categories", item))) setModal(null);
  }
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
    setModal("bank-review");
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

  if (authLoading || booting)
    return (
      <div className="boot-screen auth-loading" aria-label="Loading Pocket">
        <span className="boot-mark">p</span>
        <span className="boot-spinner" />
      </div>
    );
  if (passwordRecovery)
    return <PasswordRecoveryGate onDone={() => setPasswordRecovery(false)} />;
  if (!signedIn || (!supabase && !localTest)) return <AuthGate configured={!!supabase} />;
  return (
    <main className="app-shell minimal">
      <section className="main">
        <header className="topbar">
          <div className="mobile-brand">
            <span className="brand-mark">p</span> Pocket
          </div>
          <div className="top-right">
            <button
              type="button"
              className={"sync-status " + status.tone}
              onClick={() => setTab("Sync")}
              aria-live="polite"
            >
              <i aria-hidden="true" />
              {status.text}
            </button>
            {!localTest && (
              <button className="signout" onClick={() => void supabase?.auth.signOut()}>
                Sign out
              </button>
            )}
          </div>
        </header>
        {updateReady && (
          <button type="button" className="update-banner" onClick={() => void updateApp()}>
            A new version of Pocket is ready · <b>Reload</b>
          </button>
        )}
        <div className="content simple-content" key={tab}>
          {tab === "Sync" && (
            <section className="sync-screen">
              <h1 className="simple-title">Cloud sync</h1>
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
          )}
          {tab === "Home" && (
            <BankBanner count={bankReview.queue.length} onOpen={() => void openBankReview()} />
          )}
          {tab === "Home" && (
            <div className="simple-actions">
              <button className="button ghost" onClick={() => setModal("income")}>
                ＋ Add money
              </button>
              <button className="button dark" onClick={() => setModal("expense")}>
                ＋ Add expense
              </button>
            </div>
          )}
          {tab === "Goals" && (
            <>
              <div className="goals-heading">
                <h1 className="simple-title">Savings goals</h1>
                <button className="button dark" onClick={() => setModal("goal")}>
                  ＋ New goal
                </button>
              </div>
              {goals.length === 0 ? (
                <div className="panel empty-goals">
                  No goals yet. Create one to start tracking your savings.
                </div>
              ) : (
                <div className="goals-list">
                  {goals.map((g) => {
                    const saved = g.saved + (savedByGoal.get(g.id) ?? 0);
                    return (
                      <article className="panel goal-card" key={g.id}>
                        <div className="goal-title">
                          <div>
                            <h2>{g.name}</h2>
                            <p>
                              {money(g.target)} /{" "}
                              {{ daily: "day", monthly: "month", yearly: "year" }[g.frequency]}
                            </p>
                          </div>
                          <span>{Math.min(100, Math.floor((saved / g.target) * 100))}%</span>
                        </div>
                        <div className="goal-progress">
                          <i style={{ width: `${Math.min(100, (saved / g.target) * 100)}%` }} />
                        </div>
                        <div className="goal-foot">
                          <span>{money(saved)} saved</span>
                          <span>{money(Math.max(0, g.target - saved))} to go</span>
                        </div>
                        <button
                          className="load-more"
                          onClick={() => {
                            setActiveGoal(g);
                            setModal("contribution");
                          }}
                        >
                          ＋ Add savings
                        </button>
                      </article>
                    );
                  })}
                </div>
              )}
            </>
          )}
          {tab === "Reports" && (
            <>
              <h1 className="simple-title">Reports</h1>
              <div className="panel report-card">
                <h2>Spending by category</h2>
                {cats.map((c) => {
                  const value = tx
                    .filter((t) => t.kind === "expense" && t.category === c.name)
                    .reduce((a, t) => a + t.amount, 0);
                  return (
                    <div className="bar-row" key={c.id}>
                      <div className="bar-label">
                        {c.name}
                        <b>{money(value)}</b>
                      </div>
                      <div className="bar-track">
                        <i
                          style={{
                            width: `${Math.max(2, (value / maxCat) * 100)}%`,
                            background: c.color,
                          }}
                        />
                      </div>
                    </div>
                  );
                })}
                <h2 className="report-week">Spending trend</h2>
                <div className="chart-bars report-chart">
                  {["M", "T", "W", "T", "F", "S", "S"].map((d, i) => (
                    <div className="chart-col" key={i}>
                      <div
                        className="chart-bar"
                        style={{ height: [35, 58, 42, 79, 50, 24, 16][i] + "%" }}
                      />
                      <small>{d}</small>
                    </div>
                  ))}
                </div>
              </div>
            </>
          )}
          {tab === "Home" && (
            <>
              <article className="balance-card simple-balance">
                <div className="card-top">
                  <span>BALANCE</span>
                  <span>BDT</span>
                </div>
                <div className="balance-amount">{money(income - spent)}</div>
              </article>
              <section className="simple-history">
                <div className="history-heading">
                  <h2>Recent expenses</h2>
                  <div className="history-tools">
                    <span className="swipe-hint">Swipe left for actions</span>
                    <button className="more" onClick={() => setModal("bank")}>
                      Bank SMS
                    </button>
                    <button className="more" onClick={() => setModal("category")}>
                      Categories
                    </button>
                  </div>
                </div>
                <div className="transactions">
                  {tx
                    .filter((t) => t.kind === "expense")
                    .slice(0, shown)
                    .map((t) => (
                      <SwipeExpenseRow
                        key={t.id}
                        tx={t}
                        cats={cats}
                        open={openExpenseId === t.id}
                        onSwipe={(open) => setOpenExpenseId(open ? t.id : null)}
                        onEdit={() => {
                          setActiveExpense(t);
                          setOpenExpenseId(null);
                          setModal("edit");
                        }}
                        onDelete={() => {
                          setActiveExpense(t);
                          setOpenExpenseId(null);
                          setModal("delete");
                        }}
                      />
                    ))}
                </div>
                {tx.filter((t) => t.kind === "expense").length > shown && (
                  <button className="load-more" onClick={() => setShown(shown + 10)}>
                    Load more
                  </button>
                )}
              </section>
            </>
          )}
        </div>
        <nav className="mobile-nav">
          {["Home", "Goals", "Reports", "Sync"].map((x, i) => (
            <button key={x} onClick={() => setTab(x)} className={tab === x ? "selected" : ""}>
              <span>{["⌂", "◎", "▥", "↻"][i]}</span>
              {x}
              {x === "Sync" && syncStatus.failed > 0 && (
                <em className="nav-badge" aria-label={`${syncStatus.failed} need attention`}>
                  {syncStatus.failed}
                </em>
              )}
            </button>
          ))}
        </nav>
        {modal && (
          <div className="modal-backdrop" onClick={() => setModal(null)}>
            <div className="modal" onClick={(e) => e.stopPropagation()}>
              <button className="modal-close" onClick={() => setModal(null)}>
                ×
              </button>
              {modal === "bank" ? (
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
              ) : modal === "bank-review" ? (
                bankReview.queue[0] ? (
                  <BankReview
                    key={bankReview.queue[0].key}
                    item={bankReview.queue[0]}
                    remaining={bankReview.queue.length}
                    cats={cats}
                    existing={findExistingEntry(tx, bankReview.queue[0], linkedEntries)}
                    onAdd={(values) => {
                      const entry: Tx = {
                        id: crypto.randomUUID(),
                        kind: values.kind,
                        title: values.title,
                        category: values.category,
                        amount: values.amount,
                        date: values.date,
                        note: values.note || null,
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
                    <button className="button dark submit" onClick={() => setModal(null)}>
                      Done <span>↗</span>
                    </button>
                  </div>
                )
              ) : modal === "edit" ? (
                activeExpense ? (
                  <TransactionForm
                    kind="expense"
                    cats={cats}
                    initial={activeExpense}
                    onSave={(title, amount, category, _kind, note) =>
                      void updateExpense(activeExpense, title, amount, category, note)
                    }
                  />
                ) : null
              ) : modal === "delete" ? (
                activeExpense ? (
                  <DeleteExpenseForm
                    expense={activeExpense}
                    onCancel={() => setModal(null)}
                    onConfirm={() => void deleteExpense(activeExpense)}
                  />
                ) : null
              ) : modal === "goal" ? (
                <GoalForm onSave={addGoal} />
              ) : modal === "contribution" ? (
                activeGoal ? <ContributionForm goal={activeGoal} onSave={addSaving} /> : null
              ) : modal === "category" ? (
                <CategoryForm onSave={addCategory} />
              ) : (
                <TransactionForm kind={modal} cats={cats} onSave={addTx} />
              )}
            </div>
          </div>
        )}
        {notice && <div className="toast">✓ &nbsp; {notice}</div>}
      </section>
    </main>
  );
}

function SwipeExpenseRow({
  tx,
  cats,
  open,
  onSwipe,
  onEdit,
  onDelete,
}: {
  tx: Tx;
  cats: Category[];
  open: boolean;
  onSwipe: (open: boolean) => void;
  onEdit: () => void;
  onDelete: () => void;
}) {
  const pointerStart = useRef<{
    x: number;
    y: number;
    offset: number;
    horizontal: boolean;
  } | null>(null);
  const touchStart = useRef<{ x: number; y: number } | null>(null);
  const [dragOffset, setDragOffset] = useState<number | null>(null),
    [dragging, setDragging] = useState(false);
  const category = cats.find((item) => item.name === tx.category);
  function finishSwipe(
    start: { x: number; y: number } | null,
    x: number,
    y: number,
  ) {
    if (!start) return;
    const deltaX = x - start.x,
      deltaY = y - start.y;
    if (Math.abs(deltaX) < 36 || Math.abs(deltaX) < Math.abs(deltaY) * 1.2)
      return;
    onSwipe(deltaX < 0);
  }
  function onKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (event.key === "ArrowLeft") {
      event.preventDefault();
      onSwipe(true);
    }
    if (event.key === "ArrowRight" || event.key === "Escape") {
      event.preventDefault();
      onSwipe(false);
    }
  }
  return (
    <div className="expense-swipe-row">
      <div className="expense-actions" aria-hidden={!open}>
        <button
          type="button"
          className="expense-action edit"
          disabled={!open}
          tabIndex={open ? 0 : -1}
          onClick={onEdit}
        >
          Edit
        </button>
        <button
          type="button"
          className="expense-action delete"
          disabled={!open}
          tabIndex={open ? 0 : -1}
          onClick={onDelete}
        >
          Delete
        </button>
      </div>
      <div
        className={
          "transaction expense-swipe-surface" +
          (open ? " is-open" : "") +
          (dragging ? " is-dragging" : "")
        }
        style={
          dragOffset === null
            ? undefined
            : { transform: `translate3d(${dragOffset}px,0,0)` }
        }
        role="group"
        tabIndex={0}
        aria-label={
          tx.title +
          ", " +
          money(tx.amount) +
          ", expense. Swipe left or press the left arrow for actions."
        }
        onPointerDown={(event) => {
          if (event.isPrimary && event.button === 0) {
            pointerStart.current = {
              x: event.clientX,
              y: event.clientY,
              offset: open ? -144 : 0,
              horizontal: false,
            };
            event.currentTarget.setPointerCapture(event.pointerId);
          }
        }}
        onPointerMove={(event) => {
          const start = pointerStart.current;
          if (!start) return;
          const deltaX = event.clientX - start.x,
            deltaY = event.clientY - start.y;
          if (!start.horizontal) {
            if (Math.abs(deltaX) < 6 || Math.abs(deltaX) < Math.abs(deltaY))
              return;
            start.horizontal = true;
            setDragging(true);
          }
          setDragOffset(Math.max(-144, Math.min(0, start.offset + deltaX)));
        }}
        onPointerUp={(event) => {
          const start = pointerStart.current;
          pointerStart.current = null;
          if (!start) return;
          if (start.horizontal) {
            setDragging(false);
            setDragOffset(null);
            onSwipe(start.offset + event.clientX - start.x < -72);
          } else finishSwipe(start, event.clientX, event.clientY);
        }}
        onPointerCancel={() => {
          pointerStart.current = null;
          setDragging(false);
          setDragOffset(null);
        }}
        onTouchStart={(event) => {
          if ("PointerEvent" in window) return;
          const touch = event.touches[0];
          touchStart.current = touch
            ? { x: touch.clientX, y: touch.clientY }
            : null;
        }}
        onTouchEnd={(event) => {
          const start = touchStart.current,
            touch = event.changedTouches[0];
          touchStart.current = null;
          if (touch) finishSwipe(start, touch.clientX, touch.clientY);
        }}
        onTouchCancel={() => {
          touchStart.current = null;
        }}
        onKeyDown={onKeyDown}
      >
        <span
          className="tx-icon"
          style={{
            background: (category?.color || "#aaa") + "22",
            color: category?.color || "#aaa",
          }}
        >
          {category?.icon || "•"}
        </span>
        <span className="tx-main">
          <b>{tx.title}</b>
          <small>
            {tx.category} · {tx.date}
          </small>
        </span>
        <span className="tx-amount">−{money(tx.amount)}</span>
      </div>
    </div>
  );
}

function TransactionForm({
  kind,
  cats,
  onSave,
  initial,
}: {
  kind: Kind;
  cats: Category[];
  onSave: (t: string, a: number, c: string, k: Kind, n: string) => void;
  initial?: Tx;
}) {
  const [title, setTitle] = useState(initial?.title ?? "");
  const [amount, setAmount] = useState(initial ? String(initial.amount) : "");
  const [category, setCategory] = useState(
    initial?.category ??
      (kind === "income" ? "Income" : cats[0]?.name || "Other"),
  );
  const [note, setNote] = useState(initial?.note ?? "");
  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        if (title.trim() && Number(amount) > 0)
          onSave(title.trim(), Number(amount), category, kind, note.trim());
      }}
    >
      <h2>
        {initial
          ? "Edit expense"
          : kind === "expense"
            ? "Add an expense"
            : "Add money"}
      </h2>
      <label>
        What was it for?
        <input
          required
          autoFocus
          placeholder={
            kind === "expense"
              ? "e.g. Lunch at the market"
              : "e.g. Monthly salary"
          }
          value={title}
          onChange={(event) => setTitle(event.target.value)}
        />
      </label>
      <label>
        Amount <span className="currency-hint">BDT ৳</span>
        <input
          required
          type="number"
          inputMode="decimal"
          step="0.01"
          min="0.01"
          placeholder="0"
          value={amount}
          onChange={(event) => setAmount(event.target.value)}
        />
      </label>
      <label>
        Category
        <select
          value={category}
          onChange={(event) => setCategory(event.target.value)}
        >
          {kind === "income" ? (
            <option>Income</option>
          ) : (
            cats.map((item) => <option key={item.id}>{item.name}</option>)
          )}
        </select>
      </label>
      <label>
        Note <span className="optional">Optional</span>
        <input
          placeholder="Anything you’d like to remember"
          value={note}
          onChange={(event) => setNote(event.target.value)}
        />
      </label>
      <button className="button dark submit">
        {initial
          ? "Save changes"
          : kind === "expense"
            ? "Save expense"
            : "Save money"}{" "}
        <span>↗</span>
      </button>
      <div className="local-note">
        ⌁ &nbsp; Saved on this device, even offline
      </div>
    </form>
  );
}

function DeleteExpenseForm({
  expense,
  onCancel,
  onConfirm,
}: {
  expense: Tx;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  return (
    <div
      role="alertdialog"
      aria-modal="true"
      aria-labelledby="delete-expense-title"
      aria-describedby="delete-expense-copy"
    >
      <h2 id="delete-expense-title">Delete this expense?</h2>
      <p className="form-sub" id="delete-expense-copy">
        “{expense.title}” · {money(expense.amount)}
      </p>
      <div className="delete-expense-actions">
        <button type="button" className="button ghost" onClick={onCancel}>
          Cancel
        </button>
        <button type="button" className="button danger" onClick={onConfirm}>
          Delete expense
        </button>
      </div>
    </div>
  );
}

function CategoryForm({ onSave }: { onSave: (n: string, i: string) => void }) {
  const [name, setName] = useState(""),
    [icon, setIcon] = useState("✦");
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        if (name.trim()) onSave(name.trim(), icon);
      }}
    >
      <div className="eyebrow">MAKE IT YOURS</div>
      <h2>New category</h2>
      <p className="form-sub">Give a part of your life a little space.</p>
      <label>
        Category name
        <input
          autoFocus
          required
          placeholder="e.g. Weekend trips"
          value={name}
          onChange={(e) => setName(e.target.value)}
        />
      </label>
      <label>
        Choose a symbol
        <select value={icon} onChange={(e) => setIcon(e.target.value)}>
          {["✦", "◒", "↗", "⌁", "◇", "✳", "♡", "☕", "⌂"].map((x) => (
            <option key={x}>{x}</option>
          ))}
        </select>
      </label>
      <button className="button dark submit">
        Create category <span>↗</span>
      </button>
    </form>
  );
}

function GoalForm({
  onSave,
}: {
  onSave: (name: string, target: number, frequency: Goal["frequency"]) => void;
}) {
  const [name, setName] = useState(""),
    [target, setTarget] = useState(""),
    [frequency, setFrequency] = useState<Goal["frequency"]>("monthly");
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        if (name.trim() && +target > 0) onSave(name.trim(), +target, frequency);
      }}
    >
      <h2>New savings goal</h2>
      <label>
        What are you saving for?
        <input
          autoFocus
          required
          placeholder="e.g. A new bike"
          value={name}
          onChange={(e) => setName(e.target.value)}
        />
      </label>
      <label>
        Saving target
        <input
          type="number"
          inputMode="decimal"
          step="0.01"
          min="0.01"
          required
          placeholder="5000"
          value={target}
          onChange={(e) => setTarget(e.target.value)}
        />
      </label>
      <label>
        How often?
        <select
          value={frequency}
          onChange={(e) => setFrequency(e.target.value as Goal["frequency"])}
        >
          <option value="daily">Daily</option>
          <option value="monthly">Monthly</option>
          <option value="yearly">Yearly</option>
        </select>
      </label>
      <button className="button dark submit">Create goal</button>
    </form>
  );
}
function ContributionForm({
  goal,
  onSave,
}: {
  goal: Goal;
  onSave: (goal: Goal, amount: number) => void;
}) {
  const [amount, setAmount] = useState("");
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        if (+amount > 0) onSave(goal, +amount);
      }}
    >
      <h2>Add to {goal.name}</h2>
      <label>
        Amount saved
        <input
          autoFocus
          required
          type="number"
          inputMode="decimal"
          step="0.01"
          min="0.01"
          placeholder="0"
          value={amount}
          onChange={(e) => setAmount(e.target.value)}
        />
      </label>
      <button className="button dark submit">Add savings</button>
    </form>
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
