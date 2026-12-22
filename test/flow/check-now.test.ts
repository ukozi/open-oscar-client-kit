import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { OscarClientOptions } from '../../src/client/oscar-client.js';
import type { DropEvidence, ReconnectDecision, ReconnectPolicy } from '../../src/client/reconnect.js';
import { adapterTicketSource, bucpTicketSource } from '../../src/client/tickets.js';
import type { IssuedTicket } from '../../src/client/tickets.js';
import { makeClient, stopAllClients, withTypingPref } from '../fake/harness.js';
import type { ClientHarness } from '../fake/harness.js';
import { ManualTimers, captureLog, settle, waitFor } from '../fake/oscar-client.js';
import { FakeOscarServer } from '../fake/oscar-server.js';

const WAIT_MS = 10_000;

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

async function signedOn(over: Omit<Partial<OscarClientOptions>, 'now' | 'timers'> = {}): Promise<void> {
  h = makeClient(fake, { timers, random: () => 0, ...over });
  await h.signOn();
}

async function drop(): Promise<void> {
  fake.dropSocket('alice');
  await reconnecting(1);
}

describe('checkNow online', () => {
  it('sends one liveness query, and the session stays online when the server answers', async () => {
    await signedOn();
    const before = queries();
    h.client.checkNow();
    h.client.checkNow();
    await waitFor(() => queries() > before, 'the query');
    await settle(fake.port);
    expect(queries()).toBe(before + 1);
    await timers.advance(8_000);
    expect(h.states.map((s) => s.state)).toEqual(['connecting', 'online']);

    h.client.checkNow();
    await waitFor(() => queries() === before + 2, 'the query of a later check');
  });

  it('with no answer in 8 s, the connection ends as after a failed probe', async () => {
    const seen: DropEvidence[] = [];
    const reconnect: ReconnectPolicy = {
      next: ({ evidence }) => {
        seen.push(evidence);
        return { retry: true, delayMs: WAIT_MS };
      },
    };
    await signedOn({ reconnect });
    const before = queries();
    const release = fake.withhold(0x01, 0x0f);
    h.client.checkNow();
    await timers.advance(5_000);
    // A second call does not start the time again.
    h.client.checkNow();
    await timers.advance(2_999);
    expect(h.client.state).toBe('online');
    await timers.advance(1);
    await reconnecting(1);
    expect(queries()).toBe(before + 1);
    expect(seen).toEqual([{ kind: 'closed', close: 'probe-timeout' }]);
    expect(last()?.reconnect).toEqual({ attempt: 1, nextRetryAt: timers.now() + WAIT_MS });
    release();
    await timers.advance(WAIT_MS);
    await online();
  });

  it('sends no query while the probe class is held and the host asked for no probe then', async () => {
    await signedOn({ limits: { skipProbeWhileRateHeld: true } });
    fake.spend('alice', 1, 80);
    await settle(fake.port);
    const before = queries();
    h.client.checkNow();
    await settle(fake.port);
    expect(queries()).toBe(before);
    await timers.advance(8_000);
    expect(h.client.state).toBe('online');
  });
});

describe('checkNow while the client waits to reconnect', () => {
  it('starts the next attempt now', async () => {
    await signedOn();
    const at = timers.now();
    await drop();
    const release = fake.withhold(0x01, 0x07);
    h.client.checkNow();
    await waitFor(() => count(0x01, 0x06) === 2, 'the rate query of the attempt');
    expect([timers.now(), logins()]).toEqual([at, 2]);
    // The attempt that was due in 2 s does not start beside it.
    await timers.advance(2_000);
    await settle(fake.port);
    expect(logins()).toBe(2);
    release();
    await online();
  });

  it('says when it starts the waiting attempt', async () => {
    await signedOn();
    await drop();
    await timers.advance(500);
    const before = h.states.length;
    h.client.checkNow();
    expect(h.states.slice(before)).toEqual([{ state: 'reconnecting', reconnect: { attempt: 1, nextRetryAt: timers.now() } }]);
    await online();
  });

  it('does not change the count of failures', async () => {
    await signedOn();
    const at = timers.now();
    await fake.shutdown();
    await reconnecting(1);
    await timers.advance(2_000);
    await reconnecting(2);
    h.client.checkNow();
    await reconnecting(3);
    expect(last()?.reconnect).toEqual({ attempt: 3, nextRetryAt: at + 2_000 + 60_000 });
  });

  it('takes from the sign-on budget', async () => {
    const grants: (() => void)[] = [];
    let open = true;
    await signedOn({ loginBudget: { take: () => (open ? Promise.resolve() : new Promise<void>((grant) => grants.push(grant))) } });
    open = false;
    await drop();
    h.client.checkNow();
    await settle(fake.port);
    expect([grants.length, logins()]).toEqual([1, 1]);
    grants[0]?.();
    await online();
    expect(logins()).toBe(2);
  });
});

describe('checkNow while a reconnect attempt runs', () => {
  it('makes the next attempt follow at once, one time, when the attempt fails for a network reason', async () => {
    await signedOn();
    await drop();
    const release = fake.withhold(0x01, 0x07);
    await timers.advance(2_000);
    await waitFor(() => count(0x01, 0x06) === 2, 'the rate query of the attempt');
    h.client.checkNow();
    h.client.checkNow();
    const at = timers.now();
    // The reply is due in 20 s. The next attempt starts in the same moment, and its reply does not come either.
    await timers.advance(20_000);
    await waitFor(() => count(0x01, 0x06) === 3, 'the rate query of the next attempt');
    expect(last()?.reconnect).toEqual({ attempt: 2, nextRetryAt: at + 20_000 });
    await timers.advance(20_000);
    await reconnecting(3);
    expect(last()?.reconnect).toEqual({ attempt: 3, nextRetryAt: at + 40_000 + 60_000 });
    release();
  });
});

describe('checkNow after the server ended or refused the session', () => {
  let issued: IssuedTicket;
  let inAttempt: () => void;

  /** A session on a stored ticket, whose policy tries again after each failure. `inAttempt` runs in each reconnect attempt. */
  async function storedSession(): Promise<PolicyInputs> {
    const server = { host: '127.0.0.1', port: fake.port };
    issued = await bucpTicketSource({
      log: captureLog().log, now: timers.now, timers: timers.api, budget: { take: async () => {} },
      credentials: { screenName: 'Alice', password: 'alicepw1' }, server,
    }).ticket({ reconnect: false, track: () => {} });
    inAttempt = () => {};
    const seen: PolicyInputs = [];
    const next = (input: PolicyInputs[number]): ReconnectDecision => {
      seen.push(input);
      return { retry: true, delayMs: WAIT_MS };
    };
    h = makeClient(fake, { timers, reconnect: { next } });
    const source = adapterTicketSource(async ({ reconnect }) => {
      if (reconnect) inAttempt();
      return issued;
    });
    await h.client.signOnWith(source, server);
    return seen;
  }
  type PolicyInputs = Parameters<ReconnectPolicy['next']>[0][];

  it.each<[string, () => void]>([
    ['an empty sign-off', () => fake.emptySignoff('alice')],
    ['a sign-off with a reason', () => fake.kick('alice')],
  ])('does not shorten the wait after %s', async (_name, end) => {
    const seen = await storedSession();
    end();
    await reconnecting(1);
    const bos = count(0x01, 0x17);
    const events = h.states.length;
    h.client.checkNow();
    expect(h.states.length).toBe(events);
    await timers.advance(WAIT_MS - 1);
    await settle(fake.port);
    expect([seen.length, count(0x01, 0x17), h.client.state]).toEqual([1, bos, 'reconnecting']);
    await timers.advance(1);
    await online();
  });

  it('does not shorten the wait after an attempt that the server refused, and that attempt gets no quick successor', async () => {
    const seen = await storedSession();
    fake.voidCookies();
    let attempts = 0;
    inAttempt = () => {
      attempts++;
      h.client.checkNow();
    };
    await drop();
    await timers.advance(WAIT_MS);
    await reconnecting(2);
    expect(seen.at(-1)?.evidence).toEqual({ kind: 'cookie-refused' });
    expect(last()?.reconnect?.nextRetryAt).toBe(timers.now() + WAIT_MS);
    inAttempt = () => attempts++;
    h.client.checkNow();
    await timers.advance(WAIT_MS - 1);
    await settle(fake.port);
    expect(attempts).toBe(1);
    await timers.advance(1);
    await reconnecting(3);
    expect(attempts).toBe(2);
  });
});

describe('checkNow in the other states', () => {
  it('does nothing before a sign-on, during it and after a sign-off', async () => {
    h = makeClient(fake, { timers });
    h.client.checkNow();
    expect([h.client.state, timers.pending()]).toEqual(['offline', []]);

    const release = fake.withhold(0x01, 0x07);
    const signingOn = h.signOn();
    await waitFor(() => count(0x01, 0x06) === 1, 'the rate query of the sign-on');
    h.client.checkNow();
    await settle(fake.port);
    expect([h.client.state, queries()]).toEqual(['connecting', 0]);
    release();
    await signingOn;

    await drop();
    await h.client.signOff();
    h.client.checkNow();
    await timers.advance(300_000);
    await settle(fake.port);
    expect([h.client.state, logins()]).toEqual(['offline', 1]);
  });

  it('a sign-off during a check ends the session with no reason', async () => {
    await signedOn();
    fake.withhold(0x01, 0x0f);
    h.client.checkNow();
    await h.client.signOff();
    await timers.advance(8_000);
    expect(last()).toStrictEqual({ state: 'offline' });
  });
});
