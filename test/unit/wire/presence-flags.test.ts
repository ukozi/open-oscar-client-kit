import { describe, expect, it } from 'vitest';
import { decodePresence } from '../../../src/wire/buddy.js';
import { USER_FLAG_ADMIN, USER_FLAG_AOL, USER_FLAG_BOT } from '../../../src/wire/constants.js';
import { decodeUserInfo } from '../../../src/wire/snac.js';
import { tlv } from '../../../src/wire/tlv.js';
import { bytesOf, loadVectors } from '../../support/vectors.js';

const locate = loadVectors('locate-buddy.json');
const withFlags = (flags: number) => decodePresence({ name: 'bob', warning: 0, tlvs: [tlv.u16(1, flags)] });

describe('decodePresence bot, admin and aol', () => {
  it('has the user flags of AIM', () => {
    expect([USER_FLAG_ADMIN, USER_FLAG_AOL, USER_FLAG_BOT]).toEqual([0x0002, 0x0004, 0x0400]);
  });

  it('reads the bot flag', () => {
    expect(withFlags(0x0410)).toEqual({ away: false, warnLevel: 0, bot: true });
  });

  it('reads the administrator flag', () => {
    expect(withFlags(0x0012)).toEqual({ away: false, warnLevel: 0, admin: true });
  });

  it('reads the AOL flag', () => {
    expect(withFlags(0x0014)).toEqual({ away: false, warnLevel: 0, aol: true });
  });

  it('reads all three beside away and wireless', () => {
    expect(withFlags(0x04b6)).toEqual({ away: true, warnLevel: 0, mobile: true, bot: true, admin: true, aol: true });
  });

  it('leaves the keys out without the flags', () => {
    const result = withFlags(0x0010 | 0x0008 | 0x0001);
    expect(['bot' in result, 'admin' in result, 'aol' in result]).toEqual([false, false, false]);
  });

  it('reads the bot flag of an arrival from the server', () => {
    const { info } = decodeUserInfo(bytesOf(locate, 'buddy arrived body, away bot'), 0);
    expect(decodePresence(info)).toEqual({ away: true, warnLevel: 0, bot: true, signedOnAt: 0x6ab13b80 });
  });
});
