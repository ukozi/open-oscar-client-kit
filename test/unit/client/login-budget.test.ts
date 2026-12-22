import { describe, expect, it } from 'vitest';
import { createLoginBudget, defaultLoginBudget } from '../../../src/client/login-budget.js';
import type { LoginBudget } from '../../../src/client/login-budget.js';
import { ManualTimers } from '../../fake/oscar-client.js';

describe('createLoginBudget', () => {
  it('staggers logins 2 s apart and allows 8 per minute', async () => {
    const timers = new ManualTimers();
    const budget = createLoginBudget({ now: timers.now, timers: timers.api });
    const start = timers.now();
    const granted: number[] = [];
    for (let i = 0; i < 10; i++) void budget.take().then(() => granted.push(timers.now() - start));
    await timers.advance(0);
    expect(granted).toEqual([0]);
    await timers.advance(59_999);
    expect(granted).toEqual([0, 2000, 4000, 6000, 8000, 10_000, 12_000, 14_000]);
    await timers.advance(2001);
    expect(granted).toEqual([0, 2000, 4000, 6000, 8000, 10_000, 12_000, 14_000, 60_000, 62_000]);
  });

  it('grants at once after a quiet spell', async () => {
    const timers = new ManualTimers();
    const budget = createLoginBudget({ now: timers.now, timers: timers.api });
    await budget.take();
    await timers.advance(5000);
    let granted = false;
    void budget.take().then(() => (granted = true));
    await timers.advance(0);
    expect(granted).toBe(true);
  });

  /** A budget with `taken` places taken, 2 s apart from the start. */
  async function used(taken: number, opts: { perMinute?: number } = {}) {
    const timers = new ManualTimers();
    const budget = createLoginBudget({ now: timers.now, timers: timers.api, ...opts });
    const start = timers.now();
    for (let i = 0; i < taken; i++) {
      if (i > 0) await timers.advance(2_000);
      await budget.take();
    }
    return { timers, start, budget: budget as Required<LoginBudget> };
  }

  it('tells how long the minute has too few free places, and does not count the 2 s between two', async () => {
    const { budget, timers } = await used(7);
    expect([budget.fullFor(1), budget.fullFor(2), budget.fullFor(3)]).toEqual([0, 48_000, 50_000]);
    await timers.advance(48_000);
    expect([budget.fullFor(2), budget.fullFor(3)]).toEqual([0, 2_000]);
    // More places than a minute has: all of them.
    expect((await used(1, { perMinute: 1 })).budget.fullFor(2)).toBe(60_000);
  });

  it('a place given back is free at once, and the next login still comes 2 s after the last', async () => {
    const { budget, timers, start } = await used(8);
    expect(budget.fullFor(1)).toBe(46_000);
    budget.giveBack();
    expect(budget.fullFor(1)).toBe(0);
    let granted = 0;
    void budget.take().then(() => (granted = timers.now() - start));
    await timers.advance(1_999);
    expect(granted).toBe(0);
    await timers.advance(1);
    expect(granted).toBe(16_000);
    // The place that went was the oldest: the minute is full until the second login is a minute old.
    expect(budget.fullFor(1)).toBe(46_000);
  });

  it('a place given back goes to a login that waits for one', async () => {
    const { budget, timers } = await used(8);
    let granted = false;
    void budget.take().then(() => (granted = true));
    await timers.advance(10_000);
    expect(granted).toBe(false);
    budget.giveBack();
    await timers.advance(0);
    expect(granted).toBe(true);
  });

  it('shares one default budget across the process', async () => {
    const again = await import('../../../src/client/login-budget.js');
    expect(again.defaultLoginBudget).toBe(defaultLoginBudget);
  });
});
