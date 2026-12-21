import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { randomBytes } from 'crypto';
import { CryptoService } from '../../crypto/crypto.service';
import { generateTotpCode, generateTotpSecret } from '../../crypto/totp';
import { OrgAuthService } from './org-auth.service';
import { OrgTwoFactorService } from './org-two-factor.service';

const crypto = new CryptoService(
  new ConfigService({
    DATA_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
    BLIND_INDEX_KEY: randomBytes(32).toString('base64'),
  }) as never,
);
const jwt = new JwtService({ secret: 'test-secret-that-is-long-enough' });
const me = { id: 'member-1', orgId: 'org-1', role: 'admin' } as never;

function setup(extra: Record<string, unknown> = {}) {
  const member: any = {
    id: 'member-1',
    orgId: 'org-1',
    name: 'Ada',
    email: 'ada@clinic.test',
    status: 'active',
    passwordHash: 'hash',
    totpSecretEnc: null,
    totpConfirmedAt: null,
    twoFactorLastStep: null,
    role: 'admin',
    createdAt: new Date(),
    activatedAt: new Date(),
    org: { id: 'org-1', status: 'verified', name: 'Clinic', createdAt: new Date() },
    ...extra,
  };
  const prisma: any = {
    orgMember: {
      findUnique: jest.fn(async () => member),
      findUniqueOrThrow: jest.fn(async () => member),
      findFirst: jest.fn(async () => member),
      update: jest.fn(async ({ data }: { data: Record<string, unknown> }) => Object.assign(member, data)),
      updateMany: jest.fn(async ({ where, data }: any) => {
        const ok = member.twoFactorLastStep === null || member.twoFactorLastStep < where.OR[1].twoFactorLastStep.lt;
        if (!ok) return { count: 0 };
        Object.assign(member, data);
        return { count: 1 };
      }),
    },
    orgSession: { updateMany: jest.fn(async () => ({ count: 1 })) },
  };
  prisma.$transaction = jest.fn(async (cb: (tx: unknown) => unknown) => cb(prisma));
  const activity = { recordOrg: jest.fn() };
  const security = { record: jest.fn() };
  const sessions = {
    create: jest.fn(async () => ({ session: { id: 'session-1' }, refreshToken: 'refresh' })),
    issueAccessToken: jest.fn(async () => ({ accessToken: 'access', expiresIn: 900 })),
  };
  const verify = jest.spyOn(crypto, 'verifySecret').mockImplementation(async (_h, p) => p === 'right-password');
  const twoFactor = new OrgTwoFactorService(prisma, crypto, activity as never, sessions as never, security as never);
  const auth = new OrgAuthService(
    prisma,
    crypto,
    sessions as never,
    activity as never,
    {} as never,
    {} as never,
    {} as never,
    security as never,
    jwt,
    twoFactor,
  );
  return { twoFactor, auth, member, prisma, security, sessions, verify };
}

const enabled = () => {
  const secret = generateTotpSecret();
  return { secret, extra: { totpSecretEnc: crypto.encrypt(secret), totpConfirmedAt: new Date() } };
};

describe('OrgTwoFactorService', () => {
  afterEach(() => jest.restoreAllMocks());

  it('needs the password before showing a secret', async () => {
    const { twoFactor, security } = setup();
    await expect(twoFactor.setup(me, { password: 'wrong' })).rejects.toMatchObject({ status: 400 });
    expect(security.record).toHaveBeenCalledWith(expect.objectContaining({ event: 'reauth_failed', reason: 'setup_2fa' }));
  });

  it('turns on only after a correct first code', async () => {
    const { twoFactor, member, security } = setup();
    const { setupUri, secret } = await twoFactor.setup(me, { password: 'right-password' });
    expect(setupUri).toContain(`secret=${secret}`);
    expect(member.totpConfirmedAt).toBeNull();

    await expect(twoFactor.confirm(me, '000000')).rejects.toMatchObject({ status: 400 });
    await twoFactor.confirm(me, generateTotpCode(secret));
    expect(member.totpConfirmedAt).toBeInstanceOf(Date);
    expect(security.record).toHaveBeenCalledWith(expect.objectContaining({ event: 'mfa_enabled' }), expect.anything());
  });

  it('refuses to set up again while on', async () => {
    const { twoFactor } = setup(enabled().extra);
    await expect(twoFactor.setup(me, { password: 'right-password' })).rejects.toMatchObject({ status: 409 });
  });

  it('turning off needs the password and a code', async () => {
    const { secret, extra } = enabled();
    const { twoFactor, member } = setup(extra);
    const code = generateTotpCode(secret);
    await expect(twoFactor.disable(me, { password: 'wrong', code })).rejects.toMatchObject({ status: 400 });
    await expect(twoFactor.disable(me, { password: 'right-password', code: '000000' })).rejects.toMatchObject({ status: 400 });
    expect(member.totpConfirmedAt).toBeInstanceOf(Date);
    await twoFactor.disable(me, { password: 'right-password', code });
    expect(member.totpConfirmedAt).toBeNull();
    expect(member.totpSecretEnc).toBeNull();
  });

  it('an admin reset clears it and signs the teammate out', async () => {
    const { twoFactor, member, prisma, security } = setup({ id: 'member-2', ...enabled().extra });
    await twoFactor.resetForMember(me, 'member-2');
    expect(member.totpConfirmedAt).toBeNull();
    expect(prisma.orgSession.updateMany).toHaveBeenCalledWith(expect.objectContaining({ where: { memberId: 'member-2', revokedAt: null } }));
    expect(security.record).toHaveBeenCalledWith(expect.objectContaining({ event: 'mfa_disabled', reason: 'reset_by_org_admin' }), expect.anything());
  });

  it('an admin cannot reset their own here', async () => {
    const { twoFactor } = setup(enabled().extra);
    await expect(twoFactor.resetForMember(me, 'member-1')).rejects.toMatchObject({ status: 403 });
  });
});

describe('Org sign-in with two-factor', () => {
  afterEach(() => jest.restoreAllMocks());

  it('a code finishes sign-in once, and the same code is refused after', async () => {
    const { secret, extra } = enabled();
    const { auth, sessions, security } = setup(extra);
    const challengeToken = await jwt.signAsync({ sub: 'member-1', typ: 'org_2fa' });
    const code = generateTotpCode(secret);

    const ok = await auth.verifyTwoFactor({ challengeToken, code }, {} as never);
    expect(ok.refreshToken).toBe('refresh');
    expect(security.record).toHaveBeenCalledWith(expect.objectContaining({ event: 'sign_in', reason: 'password_and_mfa' }));

    await expect(auth.verifyTwoFactor({ challengeToken, code }, {} as never)).rejects.toMatchObject({ status: 400 });
    expect(security.record).toHaveBeenCalledWith(expect.objectContaining({ event: 'mfa_failed' }));
    expect(sessions.create).toHaveBeenCalledTimes(1);
  });

  it('refuses tokens of another kind', async () => {
    const { secret, extra } = enabled();
    const { auth } = setup(extra);
    const challengeToken = await jwt.signAsync({ sub: 'member-1', typ: 'admin_2fa' });
    const code = generateTotpCode(secret);
    await expect(auth.verifyTwoFactor({ challengeToken, code }, {} as never)).rejects.toMatchObject({ status: 401 });
  });
});
