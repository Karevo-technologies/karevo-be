import { ConfigService } from '@nestjs/config';
import { randomBytes } from 'crypto';
import { AppException } from '../../common/errors/app.exception';
import { CryptoService } from '../../crypto/crypto.service';
import { PrismaService } from '../../prisma/prisma.service';
import { EMAIL_CODE_GUESSES, EmailCodeService, SIGNUP_CODES_PER_HOUR } from './email-codes';

const EMAIL = 'ada@example.com';
const MINUTE = 60_000;

type Row = Record<string, any>;

/** Just enough of Prisma's emailCode table, in memory, to run the service for real. */
function fakeDb() {
  const rows: Row[] = [];
  const holds = (value: any, cond: any): boolean => {
    if (cond === null) return value === null;
    if (cond instanceof Date || typeof cond !== 'object') return value === cond;
    if ('not' in cond) return cond.not === null ? value !== null : value !== cond.not;
    if ('gt' in cond) return value > cond.gt;
    if ('lt' in cond) return value < cond.lt;
    throw new Error(`unsupported condition ${JSON.stringify(cond)}`);
  };
  const matching = (where: Row) =>
    rows
      .filter((r) => Object.entries(where).every(([k, cond]) => holds(r[k], cond)))
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
  const write = (row: Row, data: Row) => {
    for (const [k, v] of Object.entries(data)) row[k] = v && typeof v === 'object' && 'increment' in v ? row[k] + v.increment : v;
  };

  // Reads return copies, as Prisma does: a row read earlier doesn't change when the table does.
  const prisma: any = {
    emailCode: {
      findMany: jest.fn(async ({ where }) => matching(where).map((r) => ({ ...r }))),
      findFirst: jest.fn(async ({ where }) => {
        const [first] = matching(where);
        return first ? { ...first } : null;
      }),
      create: jest.fn(async ({ data }) => {
        const row = { id: `code-${rows.length + 1}`, attempts: 0, verifiedAt: null, tokenHash: null, usedAt: null, createdAt: new Date(), ...data };
        rows.push(row);
        return row;
      }),
      updateMany: jest.fn(async ({ where, data }) => {
        const hit = matching(where);
        hit.forEach((r) => write(r, data));
        return { count: hit.length };
      }),
      count: jest.fn(async ({ where }) => matching(where).length),
    },
    $executeRaw: jest.fn(async () => 1),
    $transaction: jest.fn(async (fn) => fn(prisma)),
  };
  return { prisma, rows };
}

function setup() {
  const crypto = new CryptoService(
    new ConfigService({
      DATA_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
      BLIND_INDEX_KEY: randomBytes(32).toString('base64'),
    }) as never,
  );
  const { prisma, rows } = fakeDb();
  const security = { record: jest.fn() };
  return { codes: new EmailCodeService(prisma as PrismaService, crypto, security as never), prisma, rows, security };
}

async function failure(p: Promise<unknown>) {
  const err = await p.then(
    () => {
      throw new Error('expected a failure');
    },
    (e) => e,
  );
  expect(err).toBeInstanceOf(AppException);
  return err as AppException;
}

const later = (ms: number) => jest.setSystemTime(Date.now() + ms);

describe('EmailCodeService', () => {
  beforeEach(() => jest.useFakeTimers({ now: new Date('2026-12-19T10:00:00Z'), doNotFake: ['nextTick', 'setImmediate'] }));
  afterEach(() => jest.useRealTimers());

  it('issues a 6-digit code and stores only a keyed hash of it', async () => {
    const { codes, rows, prisma } = setup();
    const code = await codes.issue('signup', EMAIL);

    expect(code).toMatch(/^\d{6}$/);
    expect(rows).toHaveLength(1);
    expect(rows[0].codeHash).toMatch(/^[0-9a-f]{64}$/);
    expect(rows[0].codeHash).not.toContain(code);
    expect(rows[0].expiresAt.getTime() - Date.now()).toBe(10 * MINUTE);
    // Requests for one address are serialised with a transaction-scoped lock.
    expect(prisma.$executeRaw).toHaveBeenCalled();
  });

  it('cancels the earlier code when a new one is sent', async () => {
    const { codes } = setup();
    const first = (await codes.issue('signup', EMAIL)) as string;
    later(MINUTE + 1);
    const second = (await codes.issue('signup', EMAIL)) as string;

    expect((await failure(codes.confirmSignup(EMAIL, first))).fields?.code).toBeDefined();
    await expect(codes.confirmSignup(EMAIL, second)).resolves.toEqual(expect.any(String));
  });

  it('refuses a new code within a minute, saying how long to wait', async () => {
    const { codes, rows } = setup();
    await codes.issue('signup', EMAIL);
    later(20_000);

    const err = await failure(codes.issue('signup', EMAIL));

    expect(err.getStatus()).toBe(429);
    expect(err.message).toBe('We just sent a code. You can ask for another in 40 seconds.');
    expect(rows).toHaveLength(1);
  });

  it('keeps the live code within that minute when asked to (signing in twice)', async () => {
    const { codes, rows } = setup();
    await codes.issue('signin', EMAIL, { userId: 'user-1' });
    later(10_000);

    await expect(codes.issue('signin', EMAIL, { userId: 'user-1', keepRecent: true })).resolves.toBeNull();
    expect(rows).toHaveLength(1);
  });

  it('allows 5 codes an hour per address', async () => {
    const { codes } = setup();
    for (let i = 0; i < 5; i++) {
      await codes.issue('signup', EMAIL);
      later(MINUTE + 1);
    }
    const err = await failure(codes.issue('signup', EMAIL));
    expect(err.getStatus()).toBe(429);
    expect(err.message).toContain('Try again in an hour');

    // Other addresses are not affected.
    await expect(codes.issue('signup', 'someone.else@example.com')).resolves.toMatch(/^\d{6}$/);
  });

  it('allows 10 codes a day per address', async () => {
    const { codes } = setup();
    for (let i = 0; i < 10; i++) {
      await codes.issue('signup', EMAIL);
      later(13 * MINUTE); // under 5 an hour
    }
    const err = await failure(codes.issue('signup', EMAIL));
    expect(err.message).toContain('Try again tomorrow');

    later(24 * 60 * MINUTE);
    await expect(codes.issue('signup', EMAIL)).resolves.toMatch(/^\d{6}$/);
  });

  describe(`with ${SIGNUP_CODES_PER_HOUR} sign-up codes sent to other addresses`, () => {
    /** Fills the last hour with sign-up codes to other addresses, decoys included. */
    function busyHour(rows: Row[], minutesAgo = 30) {
      for (let i = 0; i < SIGNUP_CODES_PER_HOUR; i++) {
        rows.push({ purpose: 'signup', email: `stranger-${i}@example.com`, usedAt: null, verifiedAt: null, createdAt: new Date(Date.now() - minutesAgo * MINUTE) });
      }
    }

    it('pauses sign-up codes for everyone, without saying whether the address has an account', async () => {
      const { codes, rows } = setup();
      busyHour(rows);

      const err = await failure(codes.issue('signup', EMAIL));
      expect(err.getStatus()).toBe(429);
      expect(err.message).toContain('a lot of sign-up codes');
      expect((await failure(codes.issue('signup', 'has-an-account@example.com', { decoy: true }))).message).toBe(err.message);
    });

    it('counts only the last hour', async () => {
      const { codes, rows } = setup();
      busyHour(rows, 61);
      await expect(codes.issue('signup', EMAIL)).resolves.toMatch(/^\d{6}$/);
    });

    it('leaves sign-in codes alone: those need the right password first', async () => {
      const { codes, rows } = setup();
      busyHour(rows);
      await expect(codes.issue('signin', EMAIL, { userId: 'u1' })).resolves.toMatch(/^\d{6}$/);
    });
  });

  it('stores a decoy no code can match when the address already has an account', async () => {
    const { codes, rows } = setup();
    await expect(codes.issue('signup', EMAIL, { decoy: true })).resolves.toBeNull();
    expect(rows).toHaveLength(1);

    // Every guess fails exactly as a wrong code does, until the guesses run out.
    for (let i = 1; i < EMAIL_CODE_GUESSES; i++) {
      expect((await failure(codes.confirmSignup(EMAIL, '123456'))).fields?.code).toMatch(/isn't right/);
    }
    expect((await failure(codes.confirmSignup(EMAIL, '123456'))).fields?.code).toMatch(/Too many wrong codes/);

    // The limits still apply, as for any address.
    expect((await failure(codes.issue('signup', EMAIL, { decoy: true }))).getStatus()).toBe(429);
  });

  it('turns the right sign-up code into a token that works once, for this address only', async () => {
    const { codes, prisma } = setup();
    const code = (await codes.issue('signup', EMAIL)) as string;
    const token = await codes.confirmSignup(EMAIL, code);

    await expect(codes.assertSignupToken(EMAIL, token)).resolves.toBeUndefined();
    await failure(codes.assertSignupToken('someone.else@example.com', token));

    await expect(codes.spendSignupToken(prisma, EMAIL, token)).resolves.toBeUndefined();
    expect((await failure(codes.spendSignupToken(prisma, EMAIL, token))).fields?.signupToken).toBeDefined();
  });

  it('lets the sign-up token expire after 30 minutes', async () => {
    const { codes } = setup();
    const token = await codes.confirmSignup(EMAIL, (await codes.issue('signup', EMAIL)) as string);
    later(31 * MINUTE);
    await failure(codes.assertSignupToken(EMAIL, token));
  });

  it('accepts the right code only once', async () => {
    const { codes } = setup();
    const code = (await codes.issue('signup', EMAIL)) as string;
    await codes.confirmSignup(EMAIL, code);
    await failure(codes.confirmSignup(EMAIL, code));
  });

  it('counts wrong guesses and kills the code after 5, even for the right code', async () => {
    const { codes } = setup();
    const code = (await codes.issue('signin', EMAIL)) as string;
    const wrong = code === '000000' ? '111111' : '000000';

    expect((await failure(codes.confirmSignin(EMAIL, wrong))).fields?.code).toBe("That code isn't right. 4 tries left.");
    for (let i = 0; i < 3; i++) await failure(codes.confirmSignin(EMAIL, wrong));
    expect((await failure(codes.confirmSignin(EMAIL, wrong))).fields?.code).toBe('Too many wrong codes. Ask for a new one.');

    expect((await failure(codes.confirmSignin(EMAIL, code))).fields?.code).toBe('This code has expired. Ask for a new one.');
  });

  it('lets a code expire after 10 minutes', async () => {
    const { codes } = setup();
    const code = (await codes.issue('signin', EMAIL)) as string;
    later(10 * MINUTE + 1);
    expect((await failure(codes.confirmSignin(EMAIL, code))).fields?.code).toBe('This code has expired. Ask for a new one.');
  });

  it('binds each code to its purpose and address', async () => {
    const { codes } = setup();
    const code = (await codes.issue('signup', EMAIL)) as string;

    await failure(codes.confirmSignin(EMAIL, code));
    await failure(codes.confirmSignup('someone.else@example.com', code));
    await expect(codes.confirmSignup(EMAIL, code)).resolves.toEqual(expect.any(String));
  });
});
