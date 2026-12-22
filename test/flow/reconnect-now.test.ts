import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createLoginBudget } from '../../src/client/login-budget.js';
import type { OscarClientOptions } from '../../src/client/oscar-client.js';
import { makeClient, stopAllClients, withTypingPref } from '../fake/harness.js';
import type { ClientHarness } from '../fake/harness.js';
import { ManualTimers, settle, waitFor } from '../fake/oscar-client.js';
import { FakeOscarServer } from '../fake/oscar-server.js';

let timers: ManualTimers;
let fake: FakeOscarServer;
let h: ClientHarness;

beforeEach(async () => {
  timers = new ManualTimers();
  fake = await FakeOscarServer.start({ now: timers.now });
  fake.addUser('Alice', 'alicepw1');
  fake.setFeedbag('alice', withTypingPref([]));
});

afterEach(async () => {
  await stopAllClients();
  await fake.stop();
});

const count = (family: number, subtype: number): number =>
  fake.snacsFrom('alice').filter((snac) => snac.conn === 'bos' && snac.family === family && snac.subtype === subtype).length;
const queries = (): number => count(0x01, 0x0e);
const logins = (): number => fake.authSignons.length;
const last = (): ClientHarness['states'][number] | undefined => h.states.at(-1);
const reconnecting = (attempt: number): Promise<void> =>
  waitFor(() => last()?.reconnect?.attempt === attempt, `reconnecting, attempt ${attempt}`);
const online = (): Promise<void> => waitFor(() => h.client.state === 'online', 'the client to be online');
const announced = (attempt: number): object => ({ state: 'reconnecting', reconnect: { attempt, nextRetryAt: timers.now() } });

async function signedOn(over: Omit<Partial<OscarClientOptions>, 'now' | 'timers'> = {}): Promise<void> {
  h = makeClient(fake, { timers, random: () => 0, ...over });
  await h.signOn();
}

async function drop(): Promise<void> {
  fake.dropSocket('alice');
  await reconnecting(1);
}

describe('reconnectNow while the client waits to reconnect', () => {
  it('starts the waiting attempt now, and says so', async () => {
    await signedOn();
    await drop();
    await timers.advance(500);
    const release = fake.withhold(0x01, 0x07);
    const before = h.states.length;
    h.client.reconnectNow();
    expect(h.states.slice(before)).toEqual([announced(1)]);
    await waitFor(() => count(0x01, 0x06) === 2, 'the rate query of the attempt');
    expect(logins()).toBe(2);
    // The attempt that was due does not start beside it.
    await timers.advance(1_500);
    await settle(fake.port);
    expect([logins(), h.states.length]).toEqual([2, before + 1]);
    release();
    await online();
  });

  it('also after the server ended the session', async () => {
    await signedOn({ reconnect: { next: () => ({ retry: true, delayMs: 10_000 }) } });
    fake.emptySignoff('alice');
    await reconnecting(1);
    const before = h.states.length;
    h.client.checkNow();
    await settle(fake.port);
    expect([h.states.length, logins()]).toEqual([before, 1]);
    h.client.reconnectNow();
    expect(h.states.slice(before)).toEqual([announced(1)]);
    await online();
    expect(logins()).toBe(2);
  });

  it('counts the failure, and does not make the next waits longer for it', async () => {
    await signedOn();
    await fake.shutdown();
    await reconnecting(1);
    await timers.advance(2_000);
    await reconnecting(2);
    await timers.advance(4_000);
    await reconnecting(3);
    for (const failures of [4, 5, 6, 7]) {
      h.client.reconnectNow();
      await reconnecting(failures);
      expect(last()?.reconnect).toEqual({ attempt: failures, nextRetryAt: timers.now() + 60_000 });
    }
    // The schedule goes on from there.
    await timers.advance(60_000);
    await reconnecting(8);
    expect(last()?.reconnect).toEqual({ attempt: 8, nextRetryAt: timers.now() + 60_000 });
  });

  it('takes from the sign-on budget', async () => {
    const grants: (() => void)[] = [];
    let open = true;
    await signedOn({ loginBudget: { take: () => (open ? Promise.resolve() : new Promise<void>((grant) => grants.push(grant))) } });
    open = false;
    await drop();
    h.client.reconnectNow();
    await settle(fake.port);
    expect([grants.length, logins()]).toEqual([1, 1]);
    grants[0]?.();
    await online();
    expect(logins()).toBe(2);
  });

  it('starts no attempt when a listener signs off in the announcement', async () => {
    await signedOn();
    await drop();
    let signedOff = false;
    h.client.on('state', ({ state, reconnect }) => {
      if (state !== 'reconnecting' || reconnect?.nextRetryAt !== timers.now()) return;
      signedOff = true;
      void h.client.signOff();
    });
    h.client.reconnectNow();
    expect(signedOff).toBe(true);
    await timers.advance(300_000);
    await settle(fake.port);
    expect([logins(), last()]).toEqual([1, { state: 'offline' }]);
  });
});

describe('reconnectNow with a sign-on budget of 8 a minute', () => {
  const cutOff = (): void => fake.closeOn(0x17, 0x06, 'destroy');

  /** Signed on, then three failures in a row, so the next attempt is due in 60 s. `fail` makes the next attempt fail. */
  async function lost(fail: () => void): Promise<void> {
    await signedOn({ loginBudget: createLoginBudget({ now: timers.now, timers: timers.api }) });
    await drop();
    for (const [delayMs, failures] of [[2_000, 2], [4_000, 3]] as const) {
      fail();
      await timers.advance(delayMs);
      await reconnecting(failures);
    }
  }
  /** Asks for the attempt and waits until it failed. It can wait 2 s after the connection before it. */
  async function tries(failures: number, fail: () => void = () => {}): Promise<void> {
    fail();
    h.client.reconnectNow();
    expect(last()).toEqual(announced(failures - 1));
    await timers.advance(2_000);
    await reconnecting(failures);
  }

  it('with the server gone, each call starts an attempt, and a sign-on after them waits a few seconds at most', async () => {
    await lost(() => void fake.shutdown());
    for (let failures = 4; failures <= 15; failures++) await tries(failures);
    // The person signs off while one more attempt waits its 2 s. The sign-on comes 2 s after that attempt.
    h.client.reconnectNow();
    await h.client.signOff();
    await fake.resume();
    const signedOnAgain = h.signOn();
    await timers.advance(4_000);
    expect(await signedOnAgain).toBe('online');
  });

  it('when the server takes the connections, the attempt waits for the minute and says until when, and a sign-on has a place', async () => {
    const start = timers.now();
    await lost(cutOff);
    // With the sign-on, seven of eight places.
    for (let failures = 4; failures <= 7; failures++) await tries(failures, cutOff);
    const before = h.states.length;
    h.client.reconnectNow();
    expect(h.states.slice(before)).toEqual([{ state: 'reconnecting', reconnect: { attempt: 7, nextRetryAt: start + 60_000 } }]);
    // One more call changes nothing.
    h.client.reconnectNow();
    h.client.checkNow();
    await timers.advance(2_000);
    await settle(fake.port);
    expect([h.states.length, logins()]).toEqual([before + 1, 7]);

    await h.client.signOff();
    const at = timers.now();
    expect(await h.signOn()).toBe('online');
    expect(timers.now()).toBe(at);
  });

  it('the attempt that waited for the minute starts when it was said to', async () => {
    const start = timers.now();
    await lost(cutOff);
    for (let failures = 4; failures <= 7; failures++) await tries(failures, cutOff);
    h.client.reconnectNow();
    await timers.advance(start + 59_999 - timers.now());
    await settle(fake.port);
    expect([h.client.state, logins()]).toEqual(['reconnecting', 7]);
    await timers.advance(1);
    await online();
    expect(logins()).toBe(8);
  });

  it('does not put an attempt off that is due before the minute has a place', async () => {
    await signedOn({ loginBudget: { take: async () => {}, fullFor: () => 5_000 } });
    await drop();
    const [planned, before] = [last(), h.states.length];
    h.client.reconnectNow();
    h.client.checkNow();
    expect([last(), h.states.length]).toEqual([planned, before]);
    await timers.advance(2_000);
    await online();
  });
});

describe('reconnectNow in the other states', () => {
  it('does nothing while an attempt runs, and that attempt gets no quick successor', async () => {
    await signedOn();
    await drop();
    const release = fake.withhold(0x01, 0x07);
    await timers.advance(2_000);
    await waitFor(() => count(0x01, 0x06) === 2, 'the rate query of the attempt');
    const before = h.states.length;
    h.client.reconnectNow();
    h.client.reconnectNow();
    expect(h.states.length).toBe(before);
    const at = timers.now();
    // The reply is due in 20 s. Then the wait is that of the schedule.
    await timers.advance(20_000);
    await reconnecting(2);
    expect(last()?.reconnect).toEqual({ attempt: 2, nextRetryAt: at + 20_000 + 4_000 });
    release();
  });

  it('does nothing before a sign-on, during it, online and after a sign-off', async () => {
    h = makeClient(fake, { timers });
    h.client.reconnectNow();
    expect([h.client.state, timers.pending()]).toEqual(['offline', []]);

    const release = fake.withhold(0x01, 0x07);
    const signingOn = h.signOn();
    await waitFor(() => count(0x01, 0x06) === 1, 'the rate query of the sign-on');
    h.client.reconnectNow();
    await settle(fake.port);
    expect([h.client.state, logins()]).toEqual(['connecting', 1]);
    release();
    await signingOn;

    const before = queries();
    h.client.reconnectNow();
    await settle(fake.port);
    expect([h.client.state, queries()]).toEqual(['online', before]);
    expect(h.states.map((s) => s.state)).toEqual(['connecting', 'online']);

    await drop();
    await h.client.signOff();
    h.client.reconnectNow();
    await timers.advance(300_000);
    await settle(fake.port);
    expect([h.client.state, logins(), last()]).toEqual(['offline', 1, { state: 'offline' }]);
  });
});
