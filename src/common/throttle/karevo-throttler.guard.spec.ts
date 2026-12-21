import { ConfigService } from '@nestjs/config';
import { Reflector } from '@nestjs/core';
import { JwtService } from '@nestjs/jwt';
import { ThrottlerStorage } from '@nestjs/throttler';
import { KarevoThrottlerGuard } from './karevo-throttler.guard';

const ACCESS_SECRET = 'a'.repeat(32);
const ADMIN_SECRET = 'b'.repeat(32);

/** The guard as the app builds it, with the JwtModule's settings from auth.module.ts. */
async function setup() {
  const jwt = new JwtService({
    secret: ACCESS_SECRET,
    signOptions: { algorithm: 'HS256' },
    verifyOptions: { algorithms: ['HS256'] },
  });
  const guard = new KarevoThrottlerGuard(
    [{ name: 'default', limit: 120, ttl: 60_000 }],
    {} as ThrottlerStorage,
    new Reflector(),
    jwt,
    new ConfigService({ JWT_ADMIN_SECRET: ADMIN_SECRET }) as never,
    { record: jest.fn() } as never,
  );
  await guard.onModuleInit();
  const tracker = (req: Record<string, unknown>) =>
    (guard as unknown as { getTracker(r: Record<string, unknown>): Promise<string> }).getTracker(req);
  const bearer = (token: string, ip = '10.0.0.1') => ({ ip, headers: { authorization: `Bearer ${token}` } });
  return { jwt, tracker, bearer };
}

describe('KarevoThrottlerGuard', () => {
  it('reads accounts from patient, organisation and admin tokens, each checked with its own secret', async () => {
    const { jwt, tracker, bearer } = await setup();
    const user = await jwt.signAsync({ sub: 'u1', sid: 's', typ: 'access' });
    const member = await jwt.signAsync({ sub: 'm1', sid: 's', typ: 'org_access' });
    const admin = await jwt.signAsync({ sub: 'a1', sid: 's', typ: 'admin_access' }, { secret: ADMIN_SECRET });

    await expect(tracker(bearer(user))).resolves.toBe('user:u1');
    await expect(tracker(bearer(member))).resolves.toBe('org:m1');
    await expect(tracker(bearer(admin))).resolves.toBe('admin:a1');
  });

  it('counts a token signed with any other secret, or expired, against the IP', async () => {
    const { jwt, tracker, bearer } = await setup();
    const forged = await jwt.signAsync({ sub: 'u1', sid: 's', typ: 'access' }, { secret: 'c'.repeat(32) });
    const expired = await jwt.signAsync({ sub: 'u1', sid: 's', typ: 'access', exp: Math.floor(Date.now() / 1000) - 60 });
    const unsigned = `${Buffer.from('{"alg":"none"}').toString('base64url')}.${Buffer.from('{"sub":"u1","typ":"access"}').toString('base64url')}.`;

    await expect(tracker(bearer(forged))).resolves.toBe('10.0.0.1');
    await expect(tracker(bearer(expired))).resolves.toBe('10.0.0.1');
    await expect(tracker(bearer(unsigned))).resolves.toBe('10.0.0.1');
  });

  it('keeps the library grouping IPv6 addresses by /64, so one network counts once', async () => {
    const { tracker } = await setup();
    const a = await tracker({ ip: '2001:db8:1:2::10' });
    const b = await tracker({ ip: '2001:db8:1:2:ffff::1' });
    const elsewhere = await tracker({ ip: '2001:db8:1:3::10' });

    expect(a).toBe(b);
    expect(elsewhere).not.toBe(a);
  });
});
