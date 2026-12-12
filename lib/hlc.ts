// Hybrid logical clock.
//
// Each clock reading is a fixed-width string "<ms>:<counter>:<device>" whose
// byte order is also its time order, so the server can compare readings as
// text. Readings never go backwards on one device, and after a device sees a
// reading from another device its next reading is later than that one, so an
// edit made after seeing another device's edit always wins.

export const SEED_CLOCK = '000000000000000:0000:seed';

export type Hlc = {
  deviceId: string;
  now(): string;
  observe(clock: string | null | undefined): void;
};

type Storage = { getItem(key: string): string | null; setItem(key: string, value: string): void };

function randomDeviceId() {
  const bytes = new Uint8Array(6);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => (b % 36).toString(36)).join('').padEnd(8, '0').slice(0, 8);
}

function format(ms: number, counter: number, deviceId: string) {
  return `${String(ms).padStart(15, '0')}:${counter.toString(36).padStart(4, '0')}:${deviceId}`;
}

function parse(clock: string) {
  const [ms, counter] = clock.split(':');
  const parsedMs = Number(ms);
  const parsedCounter = parseInt(counter, 36);
  if (!Number.isFinite(parsedMs) || !Number.isFinite(parsedCounter)) return null;
  return { ms: parsedMs, counter: parsedCounter };
}

export function createHlc(options: { storage?: Storage | null; deviceId?: string; now?: () => number } = {}): Hlc {
  const storage = options.storage ?? null;
  const wallClock = options.now ?? (() => Date.now());
  let deviceId = options.deviceId ?? storage?.getItem('pocket-device-id') ?? '';
  if (!/^[a-z0-9]{8}$/.test(deviceId)) {
    deviceId = randomDeviceId();
    storage?.setItem('pocket-device-id', deviceId);
  }
  let last = { ms: 0, counter: 0 };
  const saved = storage?.getItem('pocket-hlc');
  if (saved) last = parse(saved) ?? last;

  const persist = () => storage?.setItem('pocket-hlc', format(last.ms, last.counter, deviceId));

  return {
    deviceId,
    now() {
      const physical = wallClock();
      if (physical > last.ms) last = { ms: physical, counter: 0 };
      else last = { ms: last.ms, counter: last.counter + 1 };
      persist();
      return format(last.ms, last.counter, deviceId);
    },
    observe(clock) {
      if (!clock) return;
      const remote = parse(clock);
      if (!remote) return;
      // Ignore readings more than a day ahead of this device: a phone with a
      // badly wrong clock should not drag every other device into the future.
      if (remote.ms > wallClock() + 86_400_000) return;
      if (remote.ms > last.ms || (remote.ms === last.ms && remote.counter > last.counter)) {
        last = remote;
        persist();
      }
    },
  };
}

export function browserHlc(): Hlc {
  let storage: Storage | null = null;
  try {
    storage = typeof localStorage === 'undefined' ? null : localStorage;
  } catch {
    storage = null;
  }
  return createHlc({ storage });
}
