// Keeps this device and the cloud in step without the user thinking about it.
//
// When it syncs: on start, shortly after every local change, when the app
// comes back to the foreground, when the network returns, when another device
// changes something (Supabase Realtime), and every minute while visible.
// Failed attempts are retried with growing delays. Only one tab syncs at a time.

import type { LocalStore, OutboxEntry, PulledChange, PushResult, Category } from './local-store';

export type SyncState = 'idle' | 'syncing' | 'offline' | 'error';
export type SyncStatus = {
  state: SyncState;
  pending: number;
  failed: number;
  lastSyncedAt: string | null;
  error: string | null;
  live: boolean;
};

type RpcResult = { data: unknown; error: { message?: string; code?: string; status?: number } | null };
type ChannelLike = { on(...args: unknown[]): ChannelLike; subscribe(callback?: (status: string) => void): unknown };
export type SyncClient = {
  rpc(fn: string, args: Record<string, unknown>): PromiseLike<RpcResult>;
  auth: { getSession(): Promise<{ data: { session: unknown | null } }>; refreshSession?(): Promise<unknown> };
  channel?(name: string): ChannelLike;
  removeChannel?(channel: ChannelLike): unknown;
};

const PUSH_BATCH = 50;
const PULL_PAGE = 500;
const RETRY_DELAYS = [2_000, 5_000, 15_000, 30_000, 60_000];
const PERIODIC_MS = 60_000;
const TABLES = ['transactions', 'categories', 'savings_goals', 'goal_contributions', 'bank_messages'];

export const DEFAULT_CATEGORIES: Omit<Category, 'id'>[] = [
  { name: 'Food & dining', icon: 'food', color: '#d47452', kind: 'expense' },
  { name: 'Transport', icon: 'transport', color: '#37a69a', kind: 'expense' },
  { name: 'Utilities', icon: 'bills', color: '#8b85de', kind: 'expense' },
  { name: 'Shopping', icon: 'shopping', color: '#c673a3', kind: 'expense' },
  { name: 'Health', icon: 'health', color: '#bd8630', kind: 'expense' },
  { name: 'Other', icon: 'other', color: '#8794a1', kind: 'expense' },
];

/** The same id on every device, so default categories created offline on two phones are one record. */
export async function defaultCategoryId(userId: string, name: string) {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`pocket-default-category:${userId}:${name}`)));
  digest[6] = (digest[6] & 0x0f) | 0x40;
  digest[8] = (digest[8] & 0x3f) | 0x80;
  const hex = Array.from(digest.slice(0, 16), (b) => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

class SyncError extends Error {
  constructor(message: string, readonly retryable = true) {
    super(message);
  }
}

function describe(action: string, error: { message?: string; code?: string; status?: number }) {
  const message = error.message || 'the cloud did not answer';
  if (/sync_push|sync_pull|function .* does not exist|schema cache/i.test(message)) {
    return new SyncError('The cloud database needs the latest Pocket update (run the sync migration).', false);
  }
  if (/fetch|network|Failed to fetch|Load failed/i.test(message)) return new SyncError('Could not reach the cloud.');
  return new SyncError(`${action}: ${message}`);
}

export class SyncEngine {
  private status: SyncStatus = { state: 'idle', pending: 0, failed: 0, lastSyncedAt: null, error: null, live: false };
  private timer: ReturnType<typeof setTimeout> | null = null;
  private timerDue = 0;
  private interval: ReturnType<typeof setInterval> | null = null;
  private running: Promise<void> | null = null;
  private dirty = false;
  private attempt = 0;
  private stopped = true;
  private channel: ChannelLike | null = null;
  private broadcast: BroadcastChannel | null = null;
  private cleanups: (() => void)[] = [];

  constructor(
    private readonly options: {
      client: SyncClient;
      store: LocalStore;
      userId: string;
      /** Local data changed (pulled from the cloud, or by another tab). */
      onDataChanged: () => void;
      onStatus: (status: SyncStatus) => void;
      isOnline?: () => boolean;
      /** Attach window, document and Realtime listeners (off in tests). */
      attachListeners?: boolean;
    },
  ) {}

  private get online() {
    return this.options.isOnline ? this.options.isOnline() : typeof navigator === 'undefined' || navigator.onLine;
  }

  private emit(patch: Partial<SyncStatus>) {
    this.status = { ...this.status, ...patch };
    this.options.onStatus(this.status);
  }

  async start() {
    this.stopped = false;
    const lastSyncedAt = (await this.options.store.getMeta<string>('lastSyncedAt')) ?? null;
    this.emit({ lastSyncedAt, state: this.online ? 'idle' : 'offline' });
    // Seed before the first sync so a new device works offline straight away.
    await this.seedDefaults();
    await this.refreshCounts();
    if (this.options.attachListeners !== false && typeof window !== 'undefined') this.attach();
    this.requestSync(0);
  }

  stop() {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    if (this.interval) clearInterval(this.interval);
    this.timer = null;
    this.interval = null;
    for (const cleanup of this.cleanups.splice(0)) cleanup();
    if (this.channel) this.options.client.removeChannel?.(this.channel);
    this.channel = null;
    this.broadcast?.close();
    this.broadcast = null;
  }

  /** Call after saving something locally. */
  async localChange() {
    await this.refreshCounts();
    this.broadcast?.postMessage('changed');
    this.requestSync(800);
  }

  /** Sync as soon as possible and wait for it. */
  async syncNow() {
    this.attempt = 0;
    this.requestSync(0);
    while (this.timer && !this.stopped) await new Promise((resolve) => setTimeout(resolve, 10));
    await this.running;
  }

  requestSync(delayMs = 0) {
    if (this.stopped) return;
    if (this.running) {
      this.dirty = true;
      return;
    }
    const due = Date.now() + delayMs;
    if (this.timer && this.timerDue <= due) return;
    if (this.timer) clearTimeout(this.timer);
    this.timerDue = due;
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.run();
    }, delayMs);
  }

  private async refreshCounts() {
    try {
      this.emit(await this.options.store.counts());
    } catch {
      /* the database may be closing during sign-out */
    }
  }

  private attach() {
    const listen = (target: EventTarget, type: string, handler: () => void) => {
      target.addEventListener(type, handler);
      this.cleanups.push(() => target.removeEventListener(type, handler));
    };
    listen(window, 'online', () => {
      this.attempt = 0;
      this.requestSync(0);
    });
    listen(window, 'offline', () => this.emit({ state: 'offline' }));
    listen(window, 'focus', () => this.requestSync(0));
    listen(window, 'pageshow', () => this.requestSync(0));
    listen(document, 'visibilitychange', () => {
      if (document.visibilityState === 'visible') {
        this.attempt = 0;
        this.requestSync(0);
      }
    });
    this.interval = setInterval(() => {
      if (document.visibilityState === 'visible') this.requestSync(0);
    }, PERIODIC_MS);

    if (typeof BroadcastChannel !== 'undefined') {
      this.broadcast = new BroadcastChannel(`pocket-data-${this.options.userId}`);
      this.broadcast.onmessage = () => {
        this.options.onDataChanged();
        void this.refreshCounts();
      };
    }

    const { client, userId } = this.options;
    if (client.channel) {
      let channel = client.channel(`pocket-sync-${userId}`);
      for (const table of TABLES) {
        channel = channel.on('postgres_changes', { event: '*', schema: 'public', table, filter: `user_id=eq.${userId}` }, () => this.requestSync(300));
      }
      channel.subscribe((state: string) => {
        const live = state === 'SUBSCRIBED';
        this.emit({ live });
        // Catch up on anything missed while the live connection was down.
        if (live) this.requestSync(0);
      });
      this.channel = channel;
    }
  }

  private async run() {
    if (this.stopped || this.running) return;
    if (!this.online) {
      this.emit({ state: 'offline' });
      return;
    }
    const work = async () => {
      this.emit({ state: 'syncing', error: null });
      let rounds = 0;
      do {
        this.dirty = false;
        await this.ensureSession();
        await this.pushAll();
        await this.pullAll();
      } while (this.dirty && ++rounds < 3 && !this.stopped);
    };
    this.running = (async () => {
      try {
        const locks = typeof navigator !== 'undefined' ? navigator.locks : undefined;
        if (locks) await locks.request(`pocket-sync-${this.options.userId}`, { mode: 'exclusive' }, work);
        else await work();
        this.attempt = 0;
        const lastSyncedAt = new Date().toISOString();
        await this.options.store.setMeta('lastSyncedAt', lastSyncedAt);
        this.emit({ state: 'idle', lastSyncedAt, error: null });
      } catch (error) {
        const failure = error instanceof SyncError ? error : new SyncError(error instanceof Error ? error.message : String(error));
        if (!this.online) {
          this.emit({ state: 'offline', error: null });
        } else {
          this.emit({ state: 'error', error: failure.message });
          if (failure.retryable && !this.stopped) {
            const delay = RETRY_DELAYS[Math.min(this.attempt, RETRY_DELAYS.length - 1)];
            this.attempt++;
            setTimeout(() => this.requestSync(0), delay);
          }
        }
      } finally {
        this.running = null;
        await this.refreshCounts();
        if (this.dirty && !this.stopped) {
          this.dirty = false;
          this.requestSync(0);
        }
      }
    })();
    await this.running;
  }

  private async ensureSession() {
    const { data } = await this.options.client.auth.getSession();
    if (!data.session) throw new SyncError('Signed out. Sign in again to sync.', false);
  }

  private async rpc<T>(fn: string, args: Record<string, unknown>, action: string): Promise<T> {
    let result = await this.options.client.rpc(fn, args);
    if (result.error && (result.error.status === 401 || /JWT/i.test(result.error.message ?? '')) && this.options.client.auth.refreshSession) {
      await this.options.client.auth.refreshSession();
      result = await this.options.client.rpc(fn, args);
    }
    if (result.error) throw describe(action, result.error);
    return result.data as T;
  }

  private async pushAll() {
    const { store } = this.options;
    let changed = false;
    for (let round = 0; round < 200 && !this.stopped; round++) {
      const batch: OutboxEntry[] = await store.takeBatch(PUSH_BATCH);
      if (!batch.length) break;
      const results = await this.rpc<PushResult[]>(
        'sync_push',
        { p_changes: batch.map(({ entity, id, patch, clock }) => ({ entity, id, patch, clock })) },
        'Sending changes',
      );
      if (!Array.isArray(results)) throw new SyncError('The cloud sent an unexpected answer.');
      await store.acknowledge(batch, results);
      if (results.some((result) => result.status !== 'ok')) changed = true;
      await this.refreshCounts();
    }
    if (changed) this.notifyChanged();
  }

  private async pullAll() {
    const { store } = this.options;
    const reconcile = (await store.getMeta<boolean>('reconcile')) ?? false;
    let cursor = reconcile ? 0 : ((await store.getMeta<number>('cursor')) ?? 0);
    const seen = new Set<string>();
    let changed = false;
    for (let page = 0; page < 10_000 && !this.stopped; page++) {
      const result = await this.rpc<{ changes: PulledChange[]; cursor: number; has_more: boolean }>(
        'sync_pull',
        { p_since: cursor, p_limit: PULL_PAGE },
        'Downloading changes',
      );
      if (!result || !Array.isArray(result.changes)) throw new SyncError('The cloud sent an unexpected answer.');
      if (result.changes.length) {
        const applied = await store.applyPull(result.changes, Number(result.cursor), !reconcile);
        applied.forEach((key) => seen.add(key));
        changed = true;
      }
      cursor = Number(result.cursor);
      if (!result.has_more) break;
    }
    if (reconcile && !this.stopped) {
      await store.finishReconcile(seen, cursor);
      changed = true;
    }
    if (changed) this.notifyChanged();
  }

  /** Every account starts with the default categories; deleting one deletes it everywhere. */
  private async seedDefaults() {
    const { store, userId } = this.options;
    if (await store.getMeta<boolean>('defaultsSeeded')) return;
    const existing = new Set((await store.list('categories')).map((category) => category.name.toLowerCase()));
    for (const category of DEFAULT_CATEGORIES) {
      if (existing.has(category.name.toLowerCase())) continue;
      await store.seed('categories', { ...category, id: await defaultCategoryId(userId, category.name), created_at: '2026-01-01T00:00:00.000Z' });
    }
    await store.setMeta('defaultsSeeded', true);
    this.options.onDataChanged();
  }

  private notifyChanged() {
    this.options.onDataChanged();
    this.broadcast?.postMessage('changed');
  }
}
