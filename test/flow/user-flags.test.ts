import { afterEach, describe, expect, it } from 'vitest';
import type { FeedbagItem } from '../../src/wire/feedbag.js';
import { makeClient, stopAllClients, withTypingPref } from '../fake/harness.js';
import type { ClientHarness } from '../fake/harness.js';
import { ManualTimers, waitFor } from '../fake/oscar-client.js';
import { FakeOscarServer } from '../fake/oscar-server.js';

const BUDDIES: FeedbagItem = { name: 'Buddies', groupId: 1, itemId: 0, classId: 1, attrs: [] };
const ALICE: FeedbagItem = { name: 'alice', groupId: 1, itemId: 1, classId: 0, attrs: [] };

let timers: ManualTimers;
let fake: FakeOscarServer;
let carol: ClientHarness;
let alice: ClientHarness;

// Carol has Alice on her list unless she is told not to. Alice signs on second.
async function start(flags: { bot?: boolean; admin?: boolean; aol?: boolean }, watching = true): Promise<void> {
  timers = new ManualTimers();
  fake = await FakeOscarServer.start({ now: timers.now });
  fake.addUser('Alice', 'alicepw1', flags);
  fake.addUser('Carol', 'carolpw1');
  fake.setFeedbag('alice', withTypingPref([]));
  fake.setFeedbag('carol', withTypingPref(watching ? [BUDDIES, ALICE] : []));
  carol = makeClient(fake, { timers });
  await carol.signOn('Carol', 'carolpw1');
  alice = makeClient(fake, { timers, oserviceVersion: 4 });
  await alice.signOn();
  if (watching) await waitFor(() => carol.client.presenceOf('Alice')?.online === true, 'Alice arrives');
}

afterEach(async () => {
  await stopAllClients();
  await fake.stop();
});

const seen = () => carol.client.presenceOf('Alice');

describe('the bot, administrator and AOL flags', () => {
  it('shows a bot buddy as bot in presence and Get info', async () => {
    await start({ bot: true });
    expect(seen()).toMatchObject({ online: true, bot: true });
    expect('admin' in (seen() ?? { admin: true })).toBe(false);
    const info = await carol.client.getInfo('Alice');
    expect(info).toMatchObject({ status: 'ok', bot: true });
    expect('admin' in info).toBe(false);
  });

  it('shows an administrator buddy as admin in presence and Get info', async () => {
    await start({ admin: true });
    expect(seen()).toMatchObject({ online: true, admin: true });
    expect('bot' in (seen() ?? { bot: true })).toBe(false);
    expect(await carol.client.getInfo('Alice')).toMatchObject({ status: 'ok', admin: true });
  });

  it('shows an AOL buddy as aol in presence and Get info', async () => {
    await start({ aol: true });
    expect(seen()).toMatchObject({ online: true, aol: true });
    expect(['bot' in (seen() ?? { bot: true }), 'admin' in (seen() ?? { admin: true })]).toEqual([false, false]);
    expect(await carol.client.getInfo('Alice')).toMatchObject({ status: 'ok', aol: true });
  });

  it('shows none for a buddy without the flags', async () => {
    await start({});
    const info = await carol.client.getInfo('Alice');
    expect([seen(), info].map((v) => ['bot' in (v ?? {}), 'admin' in (v ?? {}), 'aol' in (v ?? {})])).toEqual([[false, false, false], [false, false, false]]);
  });

  it('carries all three in Get info for a name that is not a buddy', async () => {
    await start({ bot: true, admin: true, aol: true }, false);
    expect(await carol.client.getInfo('Alice')).toMatchObject({ status: 'ok', bot: true, admin: true, aol: true });
  });

  it('holds none for a buddy who signed off', async () => {
    await start({ bot: true, admin: true, aol: true });
    await alice.client.signOff();
    await waitFor(() => seen()?.online === false, 'Alice leaves');
    expect(['bot' in (seen() ?? {}), 'admin' in (seen() ?? {}), 'aol' in (seen() ?? {})]).toEqual([false, false, false]);
  });
});
