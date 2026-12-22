import { LOGIN_BUDGET_PER_MINUTE, LOGIN_STAGGER_MS } from '../wire/constants.js';
import type { TimerApi } from '../wire/types.js';

export type LoginBudget = {
  take(): Promise<void>;
  /** Frees one place of the minute. The client calls it when a connection did not open, because the server did not count it. */
  giveBack?(): void;
  /** The time in milliseconds until the minute has this many free places. The wait between two connections is not in it. */
  fullFor?(places: number): number;
};

type Timer = ReturnType<typeof setTimeout>;

// The server allows 10 auth connections per minute per source address, shared by every account behind it.
export function createLoginBudget(
  opts: { perMinute?: number; staggerMs?: number; now?: () => number; timers?: TimerApi } = {},
): LoginBudget {
  const perMinute = opts.perMinute ?? LOGIN_BUDGET_PER_MINUTE;
  const staggerMs = opts.staggerMs ?? LOGIN_STAGGER_MS;
  const now = opts.now ?? Date.now;
  const timers = opts.timers ?? { setTimeout, clearTimeout };
  const grants: number[] = [];
  const waiting: (() => void)[] = [];
  let last = -Infinity;
  let timer: Timer | null = null;

  const fullFor = (places: number): number => {
    const t = now();
    while (grants.length > 0 && (grants[0] ?? 0) <= t - 60_000) grants.shift();
    const leaves = grants[grants.length + Math.min(places, perMinute) - perMinute - 1];
    return leaves === undefined ? 0 : leaves + 60_000 - t;
  };

  const pump = (): void => {
    timer = null;
    while (waiting.length > 0) {
      const t = now();
      const wait = Math.max(last + staggerMs - t, fullFor(1));
      if (wait > 0) {
        timer = timers.setTimeout(pump, wait);
        return;
      }
      grants.push(t);
      last = t;
      waiting.shift()?.();
    }
  };

  return {
    take() {
      return new Promise<void>((resolve) => {
        waiting.push(resolve);
        if (timer === null) pump();
      });
    },
    // The oldest place goes. Then the places that stay are not older than the connections that the server counted.
    giveBack() {
      grants.shift();
      if (timer === null) return;
      timers.clearTimeout(timer);
      pump();
    },
    fullFor,
  };
}

export const defaultLoginBudget: LoginBudget = createLoginBudget();
