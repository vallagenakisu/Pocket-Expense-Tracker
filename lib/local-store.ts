// On-device data for Pocket (IndexedDB), one database per signed-in account.
//
// Records are stored as the app shows them. Every local edit is also recorded
// in the outbox as a field-level patch with a clock reading per field; the
// sync engine sends those patches to sync_push() and merges what sync_pull()
// returns, keeping any local edit that is newer than the cloud copy.

import { SEED_CLOCK, type Hlc } from './hlc';
import type { EntryKind } from './ledger';

export type Kind = 'expense' | 'income';
/**
 * An entry. New entries move money from_account → to_account ('outside', 'unallocated',
 * 'savings' or a bucket id); entries from before buckets have neither (see lib/ledger.ts).
 */
export type Tx = {
  id: string; kind: EntryKind; title: string; category: string; amount: number; date: string;
  note?: string | null; merchant?: string | null; from_account?: string | null; to_account?: string | null; created_at?: string;
};
/** A category; the expense ones are the buckets. */
export type Category = {
  id: string; name: string; icon: string; color: string; kind: Kind | 'both';
  monthly_budget?: number | null; warning_threshold?: number | null; spend_category?: string | null; archived_at?: string | null; created_at?: string;
};
export type Goal = { id: string; name: string; target: number; saved: number; frequency: 'daily' | 'monthly' | 'yearly'; created_at: string };
export type Contribution = { id: string; goal_id: string; amount: number; date: string; note?: string | null; created_at?: string };
/** A bank SMS waiting for review, or already reviewed (added as transaction_id, or skipped). */
export type BankMessage = { id: string; body: string; received_at?: string | null; status: 'pending' | 'added' | 'skipped'; transaction_id?: string | null; created_at?: string };

export type Entity = 'transactions' | 'categories' | 'savings_goals' | 'goal_contributions' | 'bank_messages';
export type EntityRecord = { transactions: Tx; categories: Category; savings_goals: Goal; goal_contributions: Contribution; bank_messages: BankMessage };
export const ENTITIES: Entity[] = ['transactions', 'categories', 'savings_goals', 'goal_contributions', 'bank_messages'];

export const FIELDS: Record<Entity, string[]> = {
  transactions: ['kind', 'title', 'category', 'amount', 'date', 'note', 'merchant', 'from_account', 'to_account', 'created_at'],
  categories: ['name', 'icon', 'color', 'kind', 'monthly_budget', 'warning_threshold', 'spend_category', 'archived_at', 'created_at'],
  savings_goals: ['name', 'target', 'saved', 'frequency', 'created_at'],
  goal_contributions: ['goal_id', 'amount', 'date', 'note', 'created_at'],
  bank_messages: ['body', 'received_at', 'status', 'transaction_id', 'created_at'],
};
const NUMERIC = new Set(['amount', 'target', 'saved', 'monthly_budget', 'warning_threshold']);
const STORE: Record<Entity, string> = { transactions: 'transactions', categories: 'categories', savings_goals: 'goals', goal_contributions: 'contributions', bank_messages: 'bankMessages' };
const RECORD_STORES = ENTITIES.map((entity) => STORE[entity]);

export type Patch = Record<string, unknown>;
export type Clock = Record<string, string>;
/** A local change waiting to be sent. `created` means the cloud has not seen the record yet. */
export type OutboxEntry = { key: string; entity: Entity; id: string; patch: Patch; clock: Clock; created: boolean; changed_at: string };
export type FailedEntry = OutboxEntry & { error: string; failed_at: string; label: string };
export type PushResult = { entity: string; id: string; status: 'ok' | 'merged' | 'rejected'; into?: string; error?: string };
export type PulledChange = { entity: Entity; row: Record<string, unknown> & { id: string; field_clock?: Clock; deleted_at?: string | null } };

const VERSION = 8;
const keyOf = (entity: Entity, id: string) => `${entity}:${id}`;

function request<T>(req: IDBRequest<T>) {
  return new Promise<T>((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

/** Run `work` in one IndexedDB transaction. Only await IndexedDB requests inside it. */
async function inTransaction<T>(db: IDBDatabase, stores: string[], mode: IDBTransactionMode, work: (tx: IDBTransaction) => Promise<T>) {
  const tx = db.transaction(stores, mode);
  const done = new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error ?? new Error('Saving on this device was interrupted.'));
  });
  let result: T;
  try {
    result = await work(tx);
  } catch (error) {
    try { tx.abort(); } catch { /* already finished */ }
    await done.catch(() => undefined);
    throw error;
  }
  await done;
  return result;
}

/** Keep only the synced fields of a record, normalised the way the server stores them. */
export function pickFields(entity: Entity, source: Record<string, unknown>): Patch {
  const patch: Patch = {};
  for (const field of FIELDS[entity]) {
    if (!(field in source) || source[field] === undefined) continue;
    let value = source[field];
    if (NUMERIC.has(field) && value !== null) value = Number(value);
    if (field === 'date' && typeof value === 'string') value = value.slice(0, 10);
    if ((field === 'note' || field === 'merchant') && value === '') value = null;
    patch[field] = value;
  }
  return patch;
}

function recordFromRow(entity: Entity, row: Record<string, unknown>) {
  return { id: String(row.id), ...pickFields(entity, row) } as Record<string, unknown> & { id: string };
}

function labelOf(entity: Entity, values: Record<string, unknown> | undefined) {
  const name = values?.title ?? values?.name;
  if (typeof name === 'string' && name) return name;
  return entity === 'transactions' ? 'An entry' : entity === 'categories' ? 'A category' : entity === 'savings_goals' ? 'A savings goal' : entity === 'bank_messages' ? 'A bank message' : 'A savings contribution';
}

function sameValue(a: unknown, b: unknown) {
  return (a ?? null) === (b ?? null);
}

function openDatabase(name: string, idb: IDBFactory, hlc: Hlc) {
  return new Promise<IDBDatabase>((resolve, reject) => {
    const req = idb.open(name, VERSION);
    req.onupgradeneeded = (event) => {
      const db = req.result;
      const tx = req.transaction!;
      const oldVersion = event.oldVersion;
      for (const store of RECORD_STORES) if (!db.objectStoreNames.contains(store)) db.createObjectStore(store, { keyPath: 'id' });
      if (!db.objectStoreNames.contains('outbox')) db.createObjectStore('outbox', { keyPath: 'key' });
      if (!db.objectStoreNames.contains('failed')) db.createObjectStore('failed', { keyPath: 'key' });
      if (!db.objectStoreNames.contains('meta')) db.createObjectStore('meta', { keyPath: 'k' });
      if (oldVersion === 0) return;
      if (oldVersion < 5) {
        migrateLegacy(db, tx, oldVersion, hlc);
      } else if (oldVersion < 8) {
        // v6 added bank messages, v7 bucket fields and v8 spending categories. Older pulls skipped them, so download everything once.
        tx.objectStore('meta').put({ k: 'cursor', v: 0 });
        tx.objectStore('meta').put({ k: 'reconcile', v: true });
      }
    };
    req.onsuccess = () => {
      const db = req.result;
      db.onversionchange = () => db.close();
      resolve(db);
    };
    req.onerror = () => reject(req.error);
    req.onblocked = () => reject(new Error('Close Pocket in other tabs, then reopen it.'));
  });
}

/**
 * Convert data written by earlier versions (v3: upload-everything sync,
 * v4: revision-checked sync) into outbox patches. The next sync downloads
 * the whole account once and removes local records the cloud no longer has.
 */
function migrateLegacy(db: IDBDatabase, tx: IDBTransaction, oldVersion: number, hlc: Hlc) {
  const outbox = tx.objectStore('outbox');
  const meta = tx.objectStore('meta');
  meta.put({ k: 'cursor', v: 0 });
  meta.put({ k: 'reconcile', v: true });
  const now = new Date().toISOString();
  const queue = (entity: Entity, id: string, values: Patch | null, deleted: boolean) => {
    const clock = hlc.now();
    const patch: Patch = values ? pickFields(entity, values) : {};
    if (deleted) patch.deleted_at = now;
    const entry: OutboxEntry = { key: keyOf(entity, id), entity, id, patch, clock: Object.fromEntries(Object.keys(patch).map((field) => [field, clock])), created: false, changed_at: now };
    if (Object.keys(patch).length) outbox.put(entry);
  };
  const stripLegacyFlags = (store: IDBObjectStore) => {
    store.openCursor().onsuccess = (event) => {
      const cursor = (event.target as IDBRequest<IDBCursorWithValue | null>).result;
      if (!cursor) return;
      const { synced, syncRevision, ...rest } = cursor.value;
      if (synced !== undefined || syncRevision !== undefined) cursor.update(rest);
      cursor.continue();
    };
  };

  if (oldVersion < 4) {
    // v3 marked unsent entries with synced:false and re-uploaded every category and goal each sync.
    tx.objectStore('transactions').getAll().onsuccess = (event) => {
      for (const row of (event.target as IDBRequest<Record<string, unknown>[]>).result) if (row.synced === false) queue('transactions', String(row.id), row, false);
      stripLegacyFlags(tx.objectStore('transactions'));
    };
    tx.objectStore('categories').getAll().onsuccess = (event) => {
      for (const row of (event.target as IDBRequest<Record<string, unknown>[]>).result) queue('categories', String(row.id), row, false);
    };
    tx.objectStore('goals').getAll().onsuccess = (event) => {
      for (const row of (event.target as IDBRequest<Record<string, unknown>[]>).result) queue('savings_goals', String(row.id), row, false);
    };
  } else {
    for (const store of ['transactions', 'categories', 'goals']) stripLegacyFlags(tx.objectStore(store));
  }

  if (db.objectStoreNames.contains('deletedTransactions')) {
    const deleted = tx.objectStore('deletedTransactions');
    deleted.getAll().onsuccess = (event) => {
      for (const row of (event.target as IDBRequest<{ id: string }[]>).result) queue('transactions', row.id, null, true);
      deleted.clear();
    };
  }
  const legacyEntity = (entity: string): Entity => (entity === 'goals' ? 'savings_goals' : (entity as Entity));
  if (db.objectStoreNames.contains('syncOutbox')) {
    const legacyOutbox = tx.objectStore('syncOutbox');
    legacyOutbox.getAll().onsuccess = (event) => {
      for (const item of (event.target as IDBRequest<{ entity: string; entity_id: string; operation: string; payload: Patch | null }[]>).result) {
        queue(legacyEntity(item.entity), item.entity_id, item.payload, item.operation === 'delete');
      }
      legacyOutbox.clear();
    };
  }
  if (db.objectStoreNames.contains('syncConflicts')) {
    const conflicts = tx.objectStore('syncConflicts');
    conflicts.getAll().onsuccess = (event) => {
      for (const item of (event.target as IDBRequest<{ entity: string; entity_id: string; local: Patch | null; local_operation?: string; reason: string }[]>).result) {
        if (item.reason === 'deleted-remotely') continue; // the cloud copy was deleted; respect that
        const isDelete = item.local_operation === 'delete' || item.reason === 'legacy-delete';
        if (item.local || isDelete) queue(legacyEntity(item.entity), item.entity_id, item.local, isDelete);
      }
      conflicts.clear();
    };
  }
}

export class LocalStore {
  private dbPromise: Promise<IDBDatabase> | null = null;

  constructor(readonly userId: string, private readonly hlc: Hlc, private readonly idb: IDBFactory = indexedDB) {}

  private db() {
    this.dbPromise ??= openDatabase(`pocket-ledger-${this.userId}`, this.idb, this.hlc);
    return this.dbPromise;
  }

  close() {
    this.dbPromise?.then((db) => db.close()).catch(() => undefined);
    this.dbPromise = null;
  }

  async list<E extends Entity>(entity: E): Promise<EntityRecord[E][]> {
    const db = await this.db();
    return inTransaction(db, [STORE[entity]], 'readonly', (tx) => request(tx.objectStore(STORE[entity]).getAll()));
  }

  async getMeta<T>(key: string): Promise<T | undefined> {
    const db = await this.db();
    const row = await inTransaction(db, ['meta'], 'readonly', (tx) => request(tx.objectStore('meta').get(key)));
    return (row as { v: T } | undefined)?.v;
  }

  async setMeta(key: string, value: unknown) {
    const db = await this.db();
    await inTransaction(db, ['meta'], 'readwrite', (tx) => request(tx.objectStore('meta').put({ k: key, v: value })));
  }

  async counts() {
    const db = await this.db();
    return inTransaction(db, ['outbox', 'failed'], 'readonly', async (tx) => ({
      pending: await request(tx.objectStore('outbox').count()),
      failed: await request(tx.objectStore('failed').count()),
    }));
  }

  async failed(): Promise<FailedEntry[]> {
    const db = await this.db();
    return inTransaction(db, ['failed'], 'readonly', (tx) => request(tx.objectStore('failed').getAll()));
  }

  /** Create or edit a record. Only the fields that changed are queued for sync. */
  async save<E extends Entity>(entity: E, record: EntityRecord[E]) {
    const db = await this.db();
    const store = STORE[entity];
    const key = keyOf(entity, record.id);
    const values = pickFields(entity, record as unknown as Record<string, unknown>);
    await inTransaction(db, [store, 'outbox'], 'readwrite', async (tx) => {
      const existing = (await request(tx.objectStore(store).get(record.id))) as Record<string, unknown> | undefined;
      const changed: Patch = {};
      for (const [field, value] of Object.entries(values)) if (!existing || !sameValue(existing[field], value)) changed[field] = value;
      if (existing && !Object.keys(changed).length) return;
      const clockReading = this.hlc.now();
      const outbox = tx.objectStore('outbox');
      const entry = ((await request(outbox.get(key))) as OutboxEntry | undefined) ?? { key, entity, id: record.id, patch: {}, clock: {}, created: !existing, changed_at: '' };
      for (const [field, value] of Object.entries(changed)) {
        entry.patch[field] = value;
        entry.clock[field] = clockReading;
      }
      entry.changed_at = new Date().toISOString();
      tx.objectStore(store).put({ ...(existing ?? {}), id: record.id, ...values });
      outbox.put(entry);
    });
  }

  /** Delete a record here and, once synced, on every device. */
  async remove(entity: Entity, id: string) {
    const db = await this.db();
    const store = STORE[entity];
    const key = keyOf(entity, id);
    await inTransaction(db, [store, 'outbox', 'failed'], 'readwrite', async (tx) => {
      const outbox = tx.objectStore('outbox');
      const entry = (await request(outbox.get(key))) as OutboxEntry | undefined;
      tx.objectStore(store).delete(id);
      tx.objectStore('failed').delete(key);
      // Never sent and nobody else can know this id: just forget it.
      // Categories may use shared default ids, so their deletion is always sent.
      if (entry?.created && entity !== 'categories') {
        outbox.delete(key);
        return;
      }
      const next = entry ?? { key, entity, id, patch: {}, clock: {}, created: false, changed_at: '' };
      next.patch.deleted_at = new Date().toISOString();
      next.clock.deleted_at = this.hlc.now();
      next.changed_at = next.patch.deleted_at as string;
      outbox.put(next);
    });
  }

  /** Add a record that every device creates identically (default categories). It never overrides real edits. */
  async seed<E extends Entity>(entity: E, record: EntityRecord[E]) {
    const db = await this.db();
    const store = STORE[entity];
    const key = keyOf(entity, record.id);
    await inTransaction(db, [store, 'outbox'], 'readwrite', async (tx) => {
      if (await request(tx.objectStore(store).get(record.id))) return;
      const patch = pickFields(entity, record as unknown as Record<string, unknown>);
      tx.objectStore(store).put({ id: record.id, ...patch });
      tx.objectStore('outbox').put({ key, entity, id: record.id, patch, clock: Object.fromEntries(Object.keys(patch).map((field) => [field, SEED_CLOCK])), created: true, changed_at: new Date().toISOString() } satisfies OutboxEntry);
    });
  }

  async takeBatch(limit: number): Promise<OutboxEntry[]> {
    const db = await this.db();
    return inTransaction(db, ['outbox'], 'readonly', (tx) => request(tx.objectStore('outbox').getAll(null, limit)));
  }

  /** Record the server's answer for a batch. Edits made while the batch was in flight stay queued. */
  async acknowledge(sent: OutboxEntry[], results: PushResult[]) {
    const db = await this.db();
    const byKey = new Map(results.map((result) => [keyOf(result.entity as Entity, result.id), result]));
    await inTransaction(db, [...RECORD_STORES, 'outbox', 'failed'], 'readwrite', async (tx) => {
      const outbox = tx.objectStore('outbox');
      for (const item of sent) {
        const result = byKey.get(item.key);
        if (!result) continue;
        const current = (await request(outbox.get(item.key))) as OutboxEntry | undefined;
        if (result.status === 'merged') {
          // Same-name category already in the cloud; the pull brings that one.
          tx.objectStore(STORE[item.entity]).delete(item.id);
          outbox.delete(item.key);
          continue;
        }
        if (result.status === 'rejected') {
          const local = (await request(tx.objectStore(STORE[item.entity]).get(item.id))) as Record<string, unknown> | undefined;
          const failed: FailedEntry = { ...(current ?? item), error: result.error || 'The cloud refused this change.', failed_at: new Date().toISOString(), label: labelOf(item.entity, local ?? item.patch) };
          tx.objectStore('failed').put(failed);
          outbox.delete(item.key);
          continue;
        }
        if (!current) continue;
        for (const field of Object.keys(item.clock)) {
          if (current.clock[field] === item.clock[field]) {
            delete current.patch[field];
            delete current.clock[field];
          }
        }
        current.created = false;
        if (Object.keys(current.patch).length) outbox.put(current);
        else outbox.delete(item.key);
      }
    });
  }

  /**
   * Merge rows from the cloud. A queued local edit is kept for each field
   * where it is newer than the cloud's copy; otherwise the cloud value wins.
   * Returns the keys of the rows that were applied.
   */
  async applyPull(changes: PulledChange[], cursor: number, persistCursor: boolean) {
    const db = await this.db();
    const applied: string[] = [];
    for (const change of changes) for (const clockReading of Object.values(change.row.field_clock ?? {})) this.hlc.observe(clockReading);
    await inTransaction(db, [...RECORD_STORES, 'outbox', 'failed', 'meta'], 'readwrite', async (tx) => {
      const outbox = tx.objectStore('outbox');
      for (const { entity, row } of changes) {
        if (!STORE[entity]) continue;
        const key = keyOf(entity, row.id);
        const records = tx.objectStore(STORE[entity]);
        applied.push(key);
        if (row.deleted_at) {
          records.delete(row.id);
          outbox.delete(key);
          tx.objectStore('failed').delete(key);
          continue;
        }
        const record = recordFromRow(entity, row);
        const entry = (await request(outbox.get(key))) as OutboxEntry | undefined;
        if (entry) {
          const remoteClock = row.field_clock ?? {};
          for (const field of Object.keys(entry.patch)) {
            const remote = remoteClock[field];
            if (!remote || entry.clock[field] > remote) {
              record[field] = entry.patch[field];
            } else {
              delete entry.patch[field];
              delete entry.clock[field];
            }
          }
          entry.created = false;
          if (Object.keys(entry.patch).length) outbox.put(entry);
          else outbox.delete(key);
          if (entry.patch.deleted_at) {
            records.delete(row.id);
            continue;
          }
        }
        records.put(record);
      }
      if (persistCursor) tx.objectStore('meta').put({ k: 'cursor', v: cursor });
    });
    return applied;
  }

  /** After downloading the whole account, drop local records the cloud no longer has (unless they have unsent edits). */
  async finishReconcile(seen: Set<string>, cursor: number) {
    const db = await this.db();
    await inTransaction(db, [...RECORD_STORES, 'outbox', 'failed', 'meta'], 'readwrite', async (tx) => {
      const pending = new Set((await request(tx.objectStore('outbox').getAllKeys())) as string[]);
      const failed = new Set((await request(tx.objectStore('failed').getAllKeys())) as string[]);
      for (const entity of ENTITIES) {
        const store = tx.objectStore(STORE[entity]);
        for (const id of (await request(store.getAllKeys())) as string[]) {
          const key = keyOf(entity, id);
          if (!seen.has(key) && !pending.has(key) && !failed.has(key)) store.delete(id);
        }
      }
      tx.objectStore('meta').put({ k: 'cursor', v: cursor });
      tx.objectStore('meta').put({ k: 'reconcile', v: false });
    });
  }

  /** Send a refused change again (for example after fixing a database problem). */
  async retryFailed(key: string) {
    const db = await this.db();
    await inTransaction(db, ['outbox', 'failed'], 'readwrite', async (tx) => {
      const item = (await request(tx.objectStore('failed').get(key))) as FailedEntry | undefined;
      if (!item) return;
      const { error, failed_at, label, ...entry } = item;
      tx.objectStore('outbox').put(entry satisfies OutboxEntry);
      tx.objectStore('failed').delete(key);
    });
  }

  /** Throw away a refused change and restore the cloud's version with a full re-download. */
  async discardFailed(key: string) {
    const db = await this.db();
    await inTransaction(db, [...RECORD_STORES, 'failed', 'meta'], 'readwrite', async (tx) => {
      const item = (await request(tx.objectStore('failed').get(key))) as FailedEntry | undefined;
      if (!item) return;
      tx.objectStore(STORE[item.entity]).delete(item.id);
      tx.objectStore('failed').delete(key);
      tx.objectStore('meta').put({ k: 'cursor', v: 0 });
      tx.objectStore('meta').put({ k: 'reconcile', v: true });
    });
  }
}
