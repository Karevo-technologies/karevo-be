import { HttpStatus } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { randomBytes } from 'crypto';
import { CryptoService } from '../../crypto/crypto.service';
import { SessionService } from '../../modules/auth/session.service';
import { AppException } from '../errors/app.exception';
import { endsSession, REFRESH_GRACE_MS } from './refresh-rotation';
import { RefreshSessionStore, StoredSession } from './refresh-session-store';

const crypto = new CryptoService(
  new ConfigService({
    DATA_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
    BLIND_INDEX_KEY: randomBytes(32).toString('base64'),
  }) as never,
);

/** One session row, with updates that respect their `where` like the database. */
function table() {
  const row: any = {
    id: '11111111-1111-4111-8111-111111111111',
    previousTokenHash: null,
    rotatedAt: null,
    lastActiveAt: new Date(),
    revokedAt: null,
    user: { deactivatedAt: null, preferences: null },
  };
  return {
    row,
    create: jest.fn(async ({ data }: any) => ({ ...Object.assign(row, data) })),
    findUnique: jest.fn(async () => ({ ...row })),
    update: jest.fn(async ({ data }: any) => ({ ...Object.assign(row, data) })),
    updateMany: jest.fn(async ({ where, data }: any) => {
      if (Object.entries(where).some(([k, v]) => row[k] !== v)) return { count: 0 };
      Object.assign(row, data);
      return { count: 1 };
    }),
  };
}

const client = { ip: null, userAgent: null, deviceName: 'Chrome' };

// Both implementations must follow the same rules: patients, then staff and admins.
describe.each([
  [
    'SessionService',
    (t: ReturnType<typeof table>) => {
      const config = { get: (k: string) => (k === 'REFRESH_TTL_DAYS' ? 30 : 900) };
      return new SessionService({ session: t } as never, {} as JwtService, crypto, { record: jest.fn() } as never, config as never);
    },
  ],
  [
    'RefreshSessionStore',
    (t: ReturnType<typeof table>) => new RefreshSessionStore<StoredSession>(crypto, () => t as never, 'memberId', 1e9, 1e9),
  ],
] as const)('refresh token rotation: %s', (_name, build) => {
  let t: ReturnType<typeof table>;
  let sessions: { rotate(token: string): Promise<{ refreshToken: string }>; revokeByToken(token: string): Promise<unknown> };
  let first: string;

  beforeEach(async () => {
    jest.useFakeTimers({ now: new Date('2026-12-20T12:00:00Z') });
    t = table();
    const s = build(t);
    sessions = s;
    first = (await s.create('owner-1', client)).refreshToken;
  });
  afterEach(() => jest.useRealTimers());

  const rotate = async (token: string) => (await sessions.rotate(token)).refreshToken;
  const wait = (ms: number) => jest.setSystemTime(Date.now() + ms);

  it('replaces the token and stores only hashes', async () => {
    const second = await rotate(first);
    expect(second).not.toBe(first);
    const stored = JSON.stringify(t.row);
    for (const token of [first, second]) expect(stored).not.toContain(token.split('.')[1]);
  });

  it('gives the same new token again when a reload lost the answer', async () => {
    const second = await rotate(first);
    wait(REFRESH_GRACE_MS - 1);
    await expect(rotate(first)).resolves.toBe(second);
    expect(t.row.revokedAt).toBeNull();
  });

  it('answers simultaneous refreshes with the same token', async () => {
    const answers = await Promise.all([rotate(first), rotate(first), rotate(first)]);
    expect(new Set(answers).size).toBe(1);
    expect(t.row.revokedAt).toBeNull();
  });

  it('survives many quick reloads, with late requests arriving out of order', async () => {
    const second = await rotate(first);
    wait(20_000);
    await expect(rotate(second)).resolves.toBe(second);
    wait(20_000);
    await expect(rotate(first)).resolves.toBe(second);
    expect(t.row.revokedAt).toBeNull();
  });

  it('ends the session when an old token is replayed after the grace period', async () => {
    const second = await rotate(first);
    wait(REFRESH_GRACE_MS);
    await expect(rotate(first)).rejects.toMatchObject({ status: HttpStatus.UNAUTHORIZED });
    expect(t.row.revokedAt).not.toBeNull();
    await expect(rotate(second)).rejects.toThrow();
  });

  it('does not accept a token two steps old, even within a minute of the last refresh', async () => {
    const second = await rotate(first);
    wait(REFRESH_GRACE_MS);
    await rotate(second);
    await expect(rotate(first)).rejects.toThrow();
    expect(t.row.revokedAt).not.toBeNull();
  });

  it('ends the session for a made-up secret', async () => {
    await rotate(first);
    await expect(rotate(`${t.row.id}.${crypto.randomToken()}`)).rejects.toThrow();
    expect(t.row.revokedAt).not.toBeNull();
  });

  it('cannot bring back a session that was signed out', async () => {
    await rotate(first);
    // Signing out right after a reload sends the old token: it must still work.
    await sessions.revokeByToken(first);
    expect(t.row.revokedAt).not.toBeNull();
    await expect(rotate(first)).rejects.toThrow();
  });

  it('loses to a sign-out that lands mid-refresh', async () => {
    t.findUnique.mockImplementationOnce(async () => {
      const before = { ...t.row };
      t.row.revokedAt = new Date();
      return before;
    });
    await expect(rotate(first)).rejects.toThrow();
  });
});

describe('endsSession', () => {
  it('keeps the cookie unless the session is over', () => {
    expect(endsSession(AppException.unauthenticated())).toBe(true);
    expect(endsSession(AppException.conflict('x'))).toBe(false);
    expect(endsSession(new Error('Timed out fetching a new connection'))).toBe(false);
  });
});
