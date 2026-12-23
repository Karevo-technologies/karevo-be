import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { randomBytes } from 'crypto';
import { ActivityService } from '../../activity/activity.service';
import { AppException } from '../../common/errors/app.exception';
import { ErrorCode } from '../../common/errors/error-codes';
import { CryptoService } from '../../crypto/crypto.service';
import { MailService } from '../../mail/mail.service';
import { PrismaService } from '../../prisma/prisma.service';
import { AuthService } from './auth.service';
import { EmailCodeService } from './email-codes';
import { displayName, GoogleIdentityService } from './google-identity';
import { PasswordPolicyService } from './password-policy';
import { SessionService } from './session.service';

const client = { ip: '127.0.0.1', userAgent: 'Mozilla/5.0 (Windows NT 10.0) Chrome/130.0' };
const valid = { email: 'ada@example.com', password: 'correct-horse' };
const NIN = '12345678901';

jest.setTimeout(30000);

async function setup(userOverrides: Record<string, unknown> = {}) {
  const crypto = new CryptoService(
    new ConfigService({
      DATA_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
      BLIND_INDEX_KEY: randomBytes(32).toString('base64'),
    }) as never,
  );
  const user = {
    id: '6f7c1d1e-0000-4000-8000-000000000001',
    karevoId: 'KV-0000-0000-0001',
    name: 'Ada',
    email: valid.email,
    passwordHash: await crypto.hashSecret(valid.password),
    ninHash: crypto.blindIndex(NIN),
    ninLast4: '8901',
    ninStatus: 'verified',
    twoFactorEnabled: false,
    googleSub: null as string | null,
    appleSub: null as string | null,
    emailVerifiedAt: new Date('2026-01-01T00:00:00Z') as Date | null,
    hasPassword: true,
    deactivatedAt: null,
    createdAt: new Date('2026-01-01T00:00:00Z'),
    ...userOverrides,
  };
  const prisma: any = {
    user: {
      findUnique: jest.fn(async ({ where }) =>
        where.email === user.email ||
        (where.googleSub && where.googleSub === user.googleSub) ||
        (where.appleSub && where.appleSub === user.appleSub) ||
        (where.id && where.id === user.id)
          ? user
          : null,
      ),
      findFirst: jest.fn(async () => null),
      create: jest.fn(async ({ data }) => ({ ...user, ...data, id: user.id, createdAt: user.createdAt })),
      update: jest.fn(async ({ data }) => ({ ...user, ...data })),
    },
    passwordResetToken: {
      create: jest.fn(),
      findUnique: jest.fn(),
      findMany: jest.fn(async () => []),
      updateMany: jest.fn(async () => ({ count: 1 })),
    },
    session: { updateMany: jest.fn() },
    $queryRaw: jest.fn(async () => []),
    $transaction: jest.fn(async (arg) => (Array.isArray(arg) ? Promise.all(arg) : arg(prisma))),
  };
  const session = { id: '6f7c1d1e-0000-4000-8000-0000000000aa', deviceName: 'Chrome on Windows', location: null };
  const sessions = {
    create: jest.fn(async () => ({ session, refreshToken: `${session.id}.secret` })),
    issueAccessToken: jest.fn(async () => ({ accessToken: 'access', expiresIn: 900 })),
  } as unknown as SessionService;
  const activity = { record: jest.fn() } as unknown as ActivityService;
  const jwt = new JwtService({ secret: 'test-secret-that-is-at-least-32-characters-long' });
  // Background sends are collected so a test can wait for them with flush().
  const background: Promise<unknown>[] = [];
  const mail = {
    sendSignupCode: jest.fn(async () => undefined),
    sendSigninCode: jest.fn(async () => undefined),
    sendAccountExists: jest.fn(async () => undefined),
    sendPasswordReset: jest.fn(async () => undefined),
    sendPasswordChanged: jest.fn(async () => undefined),
    sendInBackground: jest.fn((_what: string, send: () => Promise<unknown>) => {
      background.push(Promise.resolve().then(send));
    }),
  };
  const passwordPolicy = { isBreached: jest.fn(async () => false) } as unknown as PasswordPolicyService;
  const google = { identityFromCode: jest.fn() };
  const emailCodes = {
    issue: jest.fn(async (): Promise<string | null> => '123456'),
    confirmSignup: jest.fn(async () => 'signup-token-from-the-right-code'),
    confirmSignin: jest.fn(async () => undefined),
    assertSignupToken: jest.fn(async () => undefined),
    spendSignupToken: jest.fn(async () => undefined),
  };
  const security = { record: jest.fn() };
  const flags = { assertOn: jest.fn(async () => undefined) };
  const legal = { acceptCurrent: jest.fn(async () => undefined) };
  const apple = { identityFromToken: jest.fn() };
  const alerts = { newSignIn: jest.fn(), recordRequest: jest.fn() };
  return {
    service: new AuthService(
      prisma as PrismaService,
      crypto,
      sessions,
      activity,
      jwt,
      mail as unknown as MailService,
      passwordPolicy,
      google as unknown as GoogleIdentityService,
      emailCodes as unknown as EmailCodeService,
      security as never,
      flags as never,
      legal as never,
      apple as never,
      alerts as never,
    ),
    flags,
    legal,
    apple,
    alerts,
    security,
    prisma,
    sessions,
    activity,
    mail,
    google,
    emailCodes,
    jwt,
    user,
    flush: () => Promise.all(background),
  };
}

async function expectInvalidCredentials(p: Promise<unknown>) {
  const err = await p.catch((e) => e);
  expect(err).toBeInstanceOf(AppException);
  expect((err as AppException).code).toBe(ErrorCode.INVALID_CREDENTIALS);
  expect((err as AppException).getStatus()).toBe(401);
  return err as AppException;
}

describe('AuthService.login', () => {
  it('creates a session and returns tokens plus the masked user', async () => {
    const { service, sessions } = await setup();
    const result = await service.login(valid, client);
    expect(result.kind).toBe('session');
    if (result.kind !== 'session') return;
    expect(result.body.accessToken).toBe('access');
    expect(result.body.user.nin).toBe('*******8901');
    expect(result.refreshToken).toContain('.');
    expect(sessions.create).toHaveBeenCalledTimes(1);
  });

  it('signs in with email and password alone, including accounts without a NIN', async () => {
    const { service } = await setup({ ninHash: null, ninLast4: null, ninStatus: 'not_provided' });
    const result = await service.login(valid, client);
    expect(result.kind).toBe('session');
    if (result.kind !== 'session') return;
    expect(result.body.user.nin).toBeNull();
    expect(result.body.user.ninStatus).toBe('not_provided');
  });

  it('ignores a NIN sent by older app versions', async () => {
    const { service } = await setup();
    const result = await service.login({ ...valid, nin: '10987654321' }, client);
    expect(result.kind).toBe('session');
  });

  it('returns the same error for a wrong email or password', async () => {
    const { service, sessions } = await setup();
    const messages = await Promise.all([
      expectInvalidCredentials(service.login({ ...valid, email: 'nobody@example.com' }, client)),
      expectInvalidCredentials(service.login({ ...valid, password: 'wrong-password' }, client)),
    ]);
    expect(new Set(messages.map((m) => m.message)).size).toBe(1);
    expect(sessions.create).not.toHaveBeenCalled();
  }, 15000);

  it('logs failed attempts on a known account', async () => {
    const { service, activity } = await setup();
    await expectInvalidCredentials(service.login({ ...valid, password: 'wrong-password' }, client));
    expect(activity.record).toHaveBeenCalledWith(expect.any(String), 'auth', 'Failed sign-in attempt', expect.anything());
  });

  it('refuses deactivated accounts with the generic error', async () => {
    const { service } = await setup({ deactivatedAt: new Date() });
    await expectInvalidCredentials(service.login(valid, client));
  });

  it('returns a 2FA challenge instead of a session when 2FA is on', async () => {
    const { service, sessions } = await setup({ twoFactorEnabled: true });
    const result = await service.login(valid, client);
    expect(result.kind).toBe('challenge');
    expect(sessions.create).not.toHaveBeenCalled();
  });

  it('emails a code instead of signing in an account that never confirmed its email', async () => {
    const { service, sessions, emailCodes, mail, user } = await setup({ emailVerifiedAt: null });

    const result = await service.login(valid, client);

    expect(result.kind).toBe('challenge');
    expect(result.body).toMatchObject({ emailVerificationRequired: true, challengeToken: expect.any(String) });
    expect(emailCodes.issue).toHaveBeenCalledWith('signin', valid.email, { userId: user.id, keepRecent: true });
    expect(mail.sendSigninCode).toHaveBeenCalledWith(valid.email, 'Ada', '123456', 10);
    expect(sessions.create).not.toHaveBeenCalled();
  });

  it('keeps the code already sent when signing in again within a minute', async () => {
    const { service, emailCodes, mail } = await setup({ emailVerifiedAt: null });
    emailCodes.issue.mockResolvedValueOnce(null);

    const result = await service.login(valid, client);

    expect(result.body).toMatchObject({ emailVerificationRequired: true });
    expect(mail.sendSigninCode).not.toHaveBeenCalled();
  });

  it('asks for no code with a wrong password, and records the failed attempt', async () => {
    const { service, emailCodes } = await setup({ emailVerifiedAt: null });
    await expectInvalidCredentials(service.login({ ...valid, password: 'wrong-password' }, client));
    expect(emailCodes.issue).not.toHaveBeenCalled();
  });
});

describe('AuthService.confirmEmail', () => {
  async function challenge() {
    const ctx = await setup({ emailVerifiedAt: null });
    const result = await ctx.service.login(valid, client);
    return { ...ctx, challengeToken: (result.body as { challengeToken: string }).challengeToken };
  }

  it('confirms the address with the right code, then signs in', async () => {
    const { service, challengeToken, emailCodes, prisma, sessions } = await challenge();

    const result = await service.confirmEmail({ challengeToken, code: '123456' }, client);

    expect(emailCodes.confirmSignin).toHaveBeenCalledWith(valid.email, '123456');
    expect(prisma.user.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: { emailVerifiedAt: expect.any(Date) } }),
    );
    expect(result.kind).toBe('session');
    expect(sessions.create).toHaveBeenCalledTimes(1);
  });

  it('stops at a wrong code, without confirming or signing in', async () => {
    const { service, challengeToken, emailCodes, prisma, sessions } = await challenge();
    emailCodes.confirmSignin.mockRejectedValueOnce(AppException.validation({ code: "That code isn't right." }));

    await expect(service.confirmEmail({ challengeToken, code: '000000' }, client)).rejects.toThrow(AppException);
    expect(prisma.user.update).not.toHaveBeenCalled();
    expect(sessions.create).not.toHaveBeenCalled();
  });

  it('refuses other kinds of token, such as a 2FA challenge', async () => {
    const { service, jwt, user } = await setup({ emailVerifiedAt: null });
    const twoFactorToken = await jwt.signAsync({ sub: user.id, typ: '2fa' });

    const err = await service.confirmEmail({ challengeToken: twoFactorToken, code: '123456' }, client).catch((e) => e);

    expect((err as AppException).getStatus()).toBe(401);
  });

  it('still asks for 2FA afterwards when it is on', async () => {
    const ctx = await setup({ emailVerifiedAt: null, twoFactorEnabled: true });
    const login = await ctx.service.login(valid, client);
    const challengeToken = (login.body as { challengeToken: string }).challengeToken;

    const result = await ctx.service.confirmEmail({ challengeToken, code: '123456' }, client);

    expect(result.body).toMatchObject({ twoFactorRequired: true });
    expect(ctx.sessions.create).not.toHaveBeenCalled();
  });
});

describe('AuthService sign-up codes', () => {
  it('emails a code to an address without an account', async () => {
    const { service, emailCodes, mail } = await setup();

    await expect(service.startSignup({ email: 'new@example.com' })).resolves.toBeUndefined();

    expect(emailCodes.issue).toHaveBeenCalledWith('signup', 'new@example.com', { decoy: false });
    expect(mail.sendSignupCode).toHaveBeenCalledWith('new@example.com', '123456', 10);
    expect(mail.sendAccountExists).not.toHaveBeenCalled();
  });

  it('tells the owner instead when the address has an account, with the same response', async () => {
    const { service, emailCodes, mail } = await setup();
    emailCodes.issue.mockResolvedValueOnce(null);

    await expect(service.startSignup({ email: valid.email })).resolves.toBeUndefined();

    expect(emailCodes.issue).toHaveBeenCalledWith('signup', valid.email, { decoy: true });
    expect(mail.sendAccountExists).toHaveBeenCalledWith(valid.email, 'Ada');
    expect(mail.sendSignupCode).not.toHaveBeenCalled();
  });

  it('returns the sign-up token for the right code', async () => {
    const { service, emailCodes } = await setup();
    await expect(service.confirmSignup({ email: 'new@example.com', code: '123456' })).resolves.toEqual({
      signupToken: 'signup-token-from-the-right-code',
    });
    expect(emailCodes.confirmSignup).toHaveBeenCalledWith('new@example.com', '123456');
  });
});

describe('AuthService.register', () => {
  const form = { name: 'Bola', email: 'bola@example.com', password: 'a-long-password', signupToken: 'signup-token-1234567890' };

  it('creates an account without a NIN', async () => {
    const { service, prisma } = await setup();
    const { body } = await service.register(form, client);
    const data = prisma.user.create.mock.calls[0][0].data;
    expect(data.ninStatus).toBe('not_provided');
    expect(data.ninEnc).toBeNull();
    expect(data.ninHash).toBeNull();
    expect(data.linkedIds).toBeUndefined();
    expect(body.user.nin).toBeNull();
    expect(prisma.user.findFirst.mock.calls[0][0].where).toEqual({ OR: [{ email: form.email }] });
  });

  it('spends the sign-up token with the account, whose email is then verified', async () => {
    const { service, prisma, emailCodes } = await setup();
    await service.register(form, client);
    expect(emailCodes.assertSignupToken).toHaveBeenCalledWith(form.email, form.signupToken);
    expect(emailCodes.spendSignupToken).toHaveBeenCalledWith(prisma, form.email, form.signupToken);
    expect(prisma.user.create.mock.calls[0][0].data.emailVerifiedAt).toBeInstanceOf(Date);
  });

  it('creates nothing without a valid sign-up token', async () => {
    const { service, prisma, emailCodes } = await setup();
    emailCodes.assertSignupToken.mockRejectedValueOnce(AppException.validation({ signupToken: 'expired' }));

    await expect(service.register(form, client)).rejects.toThrow(AppException);
    expect(prisma.user.create).not.toHaveBeenCalled();
  });

  it('records the terms they agreed to on the last sign-up step', async () => {
    const { service, prisma, legal } = await setup();
    await service.register(form, client);
    const userId = (await prisma.user.create.mock.results[0].value).id;
    expect(legal.acceptCurrent).toHaveBeenCalledWith({ kind: 'patient', userId }, prisma);
  });

  it('refuses while patient sign-ups are paused', async () => {
    const { service, prisma, flags } = await setup();
    flags.assertOn.mockRejectedValueOnce(new Error('paused'));
    await expect(service.register(form, client)).rejects.toThrow('paused');
    expect(flags.assertOn).toHaveBeenCalledWith('patient_signup');
    expect(prisma.user.create).not.toHaveBeenCalled();
  });

  it('still stores a NIN when one is given', async () => {
    const { service, prisma } = await setup();
    const { body } = await service.register({ ...form, nin: NIN }, client);
    const data = prisma.user.create.mock.calls[0][0].data;
    expect(data.ninStatus).toBe('pending');
    expect(data.ninLast4).toBe('8901');
    expect(data.linkedIds.create.type).toBe('nin');
    expect(body.user.nin).toBe('*******8901');
  });
});

describe('AuthService password reset', () => {
  const resetDto = { token: 'reset-token', newPassword: 'a-brand-new-strong-password' };
  const liveToken = (overrides: Record<string, unknown> = {}) => ({
    id: 'reset-1',
    userId: '6f7c1d1e-0000-4000-8000-000000000001',
    usedAt: null,
    expiresAt: new Date(Date.now() + 60_000),
    user: { email: valid.email, name: 'Ada', deactivatedAt: null, emailVerifiedAt: new Date(), hasPassword: true },
    ...overrides,
  });

  it('cancels earlier links when a new one is requested', async () => {
    const { service, prisma, mail, flush } = await setup();
    await service.forgotPassword({ email: valid.email });
    await flush();
    expect(prisma.passwordResetToken.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ usedAt: null }) }),
    );
    expect(mail.sendPasswordReset).toHaveBeenCalledTimes(1);
    expect(mail.sendPasswordReset).toHaveBeenCalledWith(valid.email, 'Ada', expect.any(String), 30, false);
    // Only the hash of the emailed token is stored.
    const token = (mail.sendPasswordReset.mock.calls[0] as unknown[])[2] as string;
    expect(prisma.passwordResetToken.create.mock.calls[0][0].data.tokenHash).not.toContain(token);
  });

  it('answers before any email work, and does nothing for an unknown address', async () => {
    const { service, mail } = await setup();
    await expect(service.forgotPassword({ email: 'nobody@example.com' })).resolves.toBeUndefined();
    expect(mail.sendInBackground).not.toHaveBeenCalled();
  });

  it('sends at most one link a minute per account', async () => {
    const { service, prisma, mail, flush } = await setup();
    prisma.passwordResetToken.findMany.mockResolvedValue([{ createdAt: new Date(Date.now() - 20_000) }]);
    await service.forgotPassword({ email: valid.email });
    await flush();
    expect(prisma.passwordResetToken.create).not.toHaveBeenCalled();
    expect(mail.sendPasswordReset).not.toHaveBeenCalled();
  });

  it('offers an account made with Google a link to set its first password', async () => {
    const { service, mail, flush } = await setup({ hasPassword: false, googleSub: 'google-sub-1' });
    await service.forgotPassword({ email: valid.email });
    await flush();
    expect(mail.sendPasswordReset).toHaveBeenCalledWith(valid.email, 'Ada', expect.any(String), 30, true);
  });

  it('resets the password, revokes every session, and emails a notice', async () => {
    const { service, prisma, mail, flush } = await setup();
    prisma.passwordResetToken.findUnique.mockResolvedValue(liveToken());
    await service.resetPassword(resetDto);
    await flush();
    expect(prisma.user.update.mock.calls[0][0].data).toEqual({ passwordHash: expect.stringMatching(/^\$argon2/), hasPassword: true });
    expect(prisma.session.updateMany).toHaveBeenCalled();
    expect(mail.sendPasswordChanged).toHaveBeenCalledWith(valid.email, 'Ada', 'reset');
  });

  it('counts the email as confirmed after a reset, since the link reached the inbox', async () => {
    const { service, prisma } = await setup();
    prisma.passwordResetToken.findUnique.mockResolvedValue(
      liveToken({ user: { email: valid.email, name: 'Ada', deactivatedAt: null, emailVerifiedAt: null, hasPassword: true } }),
    );
    await service.resetPassword(resetDto);
    expect(prisma.user.update.mock.calls[0][0].data.emailVerifiedAt).toBeInstanceOf(Date);
  });

  it('lets a token be used only once, even concurrently', async () => {
    const { service, prisma } = await setup();
    prisma.passwordResetToken.findUnique.mockResolvedValue(liveToken());
    prisma.passwordResetToken.updateMany.mockResolvedValue({ count: 0 });
    await expect(service.resetPassword(resetDto)).rejects.toThrow(AppException);
    expect(prisma.user.update).not.toHaveBeenCalled();
  });

  it('refuses a reset for a deactivated account', async () => {
    const { service, prisma } = await setup();
    prisma.passwordResetToken.findUnique.mockResolvedValue(liveToken({ user: { deactivatedAt: new Date() } }));
    await expect(service.resetPassword(resetDto)).rejects.toThrow(AppException);
  });
});

describe('AuthService.loginWithGoogle', () => {
  const GOOGLE_SUB = '109876543210987654321';
  const identity = (overrides: Record<string, unknown> = {}) => ({
    sub: GOOGLE_SUB,
    email: valid.email,
    name: 'Ada Lovelace',
    ...overrides,
  });

  it('signs in the account already linked to this Google id', async () => {
    const { service, google, sessions, activity } = await setup({ googleSub: GOOGLE_SUB });
    google.identityFromCode.mockResolvedValue(identity());

    const result = await service.loginWithGoogle({ code: 'one-time-code' }, client);

    expect(google.identityFromCode).toHaveBeenCalledWith('one-time-code');
    expect(result.kind).toBe('session');
    expect(sessions.create).toHaveBeenCalled();
    expect(activity.record).toHaveBeenCalledWith(
      expect.any(String),
      'auth',
      'Signed in with Google',
      expect.anything(),
    );
  });

  it('asks for the 2FA code when the linked account has 2FA on', async () => {
    const { service, google, sessions } = await setup({ googleSub: GOOGLE_SUB, twoFactorEnabled: true });
    google.identityFromCode.mockResolvedValue(identity());

    const result = await service.loginWithGoogle({ code: 'one-time-code' }, client);

    expect(result.kind).toBe('challenge');
    expect(sessions.create).not.toHaveBeenCalled();
  });

  it('refuses a deactivated account', async () => {
    const { service, google } = await setup({ googleSub: GOOGLE_SUB, deactivatedAt: new Date() });
    google.identityFromCode.mockResolvedValue(identity());
    await expectInvalidCredentials(service.loginWithGoogle({ code: 'one-time-code' }, client));
  });

  it('does not link a Google account to an existing password account with the same email', async () => {
    const { service, google, prisma, sessions } = await setup(); // password account, no googleSub
    google.identityFromCode.mockResolvedValue(identity());

    const err = await service.loginWithGoogle({ code: 'one-time-code' }, client).catch((e) => e);

    expect(err).toBeInstanceOf(AppException);
    expect((err as AppException).getStatus()).toBe(409);
    expect(prisma.user.create).not.toHaveBeenCalled();
    expect(prisma.user.update).not.toHaveBeenCalled();
    expect(sessions.create).not.toHaveBeenCalled();
  });

  it('while patient sign-ups are paused, refuses a new Google account but still signs in a linked one', async () => {
    const paused = await setup();
    paused.flags.assertOn.mockRejectedValue(new Error('paused'));
    paused.google.identityFromCode.mockResolvedValue(identity({ email: 'new@example.com' }));
    await expect(paused.service.loginWithGoogle({ code: 'one-time-code' }, client)).rejects.toThrow('paused');
    expect(paused.flags.assertOn).toHaveBeenCalledWith('patient_signup');
    expect(paused.prisma.user.create).not.toHaveBeenCalled();

    const linked = await setup({ googleSub: GOOGLE_SUB });
    linked.flags.assertOn.mockRejectedValue(new Error('paused'));
    linked.google.identityFromCode.mockResolvedValue(identity());
    await expect(linked.service.loginWithGoogle({ code: 'one-time-code' }, client)).resolves.toMatchObject({ kind: 'session' });
  });

  it('creates an account for a new Google user, without a usable password or NIN', async () => {
    const { service, google, prisma, activity } = await setup();
    google.identityFromCode.mockResolvedValue(identity({ email: 'new@example.com', name: 'Chidi Okeke' }));

    const result = await service.loginWithGoogle({ code: 'one-time-code' }, client);

    expect(result.kind).toBe('session');
    const data = prisma.user.create.mock.calls[0][0].data;
    expect(data).toMatchObject({
      email: 'new@example.com',
      name: 'Chidi Okeke',
      googleSub: GOOGLE_SUB,
      ninStatus: 'not_provided',
      preferences: { create: {} },
    });
    expect(data.passwordHash).toMatch(/^\$argon2/);
    // Google verified the address; the password is a random secret nobody knows.
    expect(data.emailVerifiedAt).toBeInstanceOf(Date);
    expect(data.hasPassword).toBe(false);
    expect(activity.record).toHaveBeenCalledWith(
      expect.any(String),
      'create',
      'Account created with Google',
      expect.anything(),
      expect.anything(),
    );
  });
});

describe('displayName', () => {
  it("uses Google's name, tidied", () => {
    expect(displayName('  Ada   Lovelace ', 'ada@example.com')).toBe('Ada Lovelace');
  });

  it('falls back to the email local part when the name is missing or too short', () => {
    expect(displayName(undefined, 'chidi.okeke@example.com')).toBe('chidi.okeke');
    expect(displayName('A', 'chidi@example.com')).toBe('chidi');
    expect(displayName('', 'x@example.com')).toBe('Karevo user');
  });

  it('caps the name at 100 characters', () => {
    expect(displayName('a'.repeat(150), 'ada@example.com')).toHaveLength(100);
  });
});

describe('AuthService.loginWithApple', () => {
  const APPLE_SUB = '001234.0a1b2c3d4e5f.1234';
  const TOKEN = 'apple-id-token-from-the-popup';
  const identity = (overrides: Record<string, unknown> = {}) => ({ sub: APPLE_SUB, email: valid.email, privateEmail: false, ...overrides });

  it('signs in the account already made with this Apple ID, checking the nonce', async () => {
    const { service, apple, sessions, activity } = await setup({ appleSub: APPLE_SUB, hasPassword: false });
    apple.identityFromToken.mockResolvedValue(identity());

    const result = await service.loginWithApple({ idToken: TOKEN }, client, 'nonce-1');

    expect(apple.identityFromToken).toHaveBeenCalledWith(TOKEN, 'nonce-1');
    expect(result.kind).toBe('session');
    expect(sessions.create).toHaveBeenCalled();
    expect(activity.record).toHaveBeenCalledWith(expect.any(String), 'auth', 'Signed in with Apple', expect.anything());
  });

  it('asks for the 2FA code when that account has 2FA on', async () => {
    const { service, apple, sessions } = await setup({ appleSub: APPLE_SUB, hasPassword: false, twoFactorEnabled: true });
    apple.identityFromToken.mockResolvedValue(identity());
    expect((await service.loginWithApple({ idToken: TOKEN }, client, 'n')).kind).toBe('challenge');
    expect(sessions.create).not.toHaveBeenCalled();
  });

  it('refuses a deactivated account', async () => {
    const { service, apple } = await setup({ appleSub: APPLE_SUB, deactivatedAt: new Date() });
    apple.identityFromToken.mockResolvedValue(identity());
    await expectInvalidCredentials(service.loginWithApple({ idToken: TOKEN }, client, 'n'));
  });

  it('does not link an Apple ID to an existing account with the same email (409)', async () => {
    const { service, apple, prisma, sessions } = await setup();
    apple.identityFromToken.mockResolvedValue(identity());

    const err = await service.loginWithApple({ idToken: TOKEN }, client, 'n').catch((e) => e);

    expect(err).toBeInstanceOf(AppException);
    expect((err as AppException).getStatus()).toBe(409);
    expect(prisma.user.create).not.toHaveBeenCalled();
    expect(prisma.user.update).not.toHaveBeenCalled();
    expect(sessions.create).not.toHaveBeenCalled();
  });

  it('creates an account with the name Apple gave, a verified email and no usable password or NIN', async () => {
    const { service, apple, prisma, activity } = await setup();
    apple.identityFromToken.mockResolvedValue(identity({ email: 'new@example.com' }));

    const result = await service.loginWithApple({ idToken: TOKEN, name: { firstName: 'Chidi', lastName: 'Okeke' } }, client, 'n');

    expect(result.kind).toBe('session');
    const data = prisma.user.create.mock.calls[0][0].data;
    expect(data).toMatchObject({
      email: 'new@example.com',
      name: 'Chidi Okeke',
      appleSub: APPLE_SUB,
      hasPassword: false,
      ninStatus: 'not_provided',
      preferences: { create: {} },
    });
    expect(data.emailVerifiedAt).toBeInstanceOf(Date);
    expect(data.googleSub).toBeUndefined();
    expect(activity.record).toHaveBeenCalledWith(expect.any(String), 'create', 'Account created with Apple', expect.anything(), expect.anything());
  });

  it('names a Hide My Email account "Karevo user" when Apple sent no name', async () => {
    const { service, apple, prisma } = await setup();
    apple.identityFromToken.mockResolvedValue(identity({ email: 'x7k2m9abcd@privaterelay.appleid.com', privateEmail: true }));
    await service.loginWithApple({ idToken: TOKEN }, client, 'n');
    expect(prisma.user.create.mock.calls[0][0].data.name).toBe('Karevo user');
  });

  it('while patient sign-ups are paused, refuses a new Apple account but still signs in an existing one', async () => {
    const paused = await setup();
    paused.flags.assertOn.mockRejectedValue(new Error('paused'));
    paused.apple.identityFromToken.mockResolvedValue(identity({ email: 'new@example.com' }));
    await expect(paused.service.loginWithApple({ idToken: TOKEN }, client, 'n')).rejects.toThrow('paused');
    expect(paused.prisma.user.create).not.toHaveBeenCalled();

    const existing = await setup({ appleSub: APPLE_SUB, hasPassword: false });
    existing.flags.assertOn.mockRejectedValue(new Error('paused'));
    existing.apple.identityFromToken.mockResolvedValue(identity());
    await expect(existing.service.loginWithApple({ idToken: TOKEN }, client, 'n')).resolves.toMatchObject({ kind: 'session' });
  });

  it('points a Google sign-in at Apple when the email belongs to an account made with Apple', async () => {
    const { service, google } = await setup({ appleSub: APPLE_SUB, hasPassword: false });
    google.identityFromCode.mockResolvedValue({ sub: 'google-sub', email: valid.email, name: 'Ada' });
    const err = await service.loginWithGoogle({ code: 'one-time-code' }, client).catch((e) => e);
    expect((err as AppException).getStatus()).toBe(409);
    expect((err as AppException).message).toMatch(/Continue with Apple/);
  });
});

describe('AuthService new sign-in alerts (D-45)', () => {
  it('alerts the account when a browser new to it signs in', async () => {
    const { service, sessions, alerts } = await setup();
    (sessions.create as jest.Mock).mockResolvedValueOnce({
      session: { id: 's-2', deviceName: 'Safari on iOS', location: null },
      refreshToken: 's-2.secret',
      newDevice: true,
    });
    await service.login(valid, client);
    expect(alerts.newSignIn).toHaveBeenCalledWith(expect.any(String), 'Safari on iOS');
  });

  it('stays quiet for a browser the account knows', async () => {
    const { service, alerts } = await setup();
    await service.login(valid, client);
    expect(alerts.newSignIn).not.toHaveBeenCalled();
  });
});
