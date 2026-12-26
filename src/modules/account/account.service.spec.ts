import { AppException } from '../../common/errors/app.exception';
import { ActivityService } from '../../activity/activity.service';
import { CryptoService } from '../../crypto/crypto.service';
import { currentTotpStep, generateTotpCode, generateTotpSecret } from '../../crypto/totp';
import { PrismaService } from '../../prisma/prisma.service';
import { MailService } from '../../mail/mail.service';
import { GoogleIdentityService } from '../auth/google-identity';
import { PasswordPolicyService } from '../auth/password-policy';
import { AccountService } from './account.service';

describe('AccountService', () => {
  let service: AccountService;
  let prisma: any;
  let crypto: any;
  let activity: any;
  let google: { identityFromCode: jest.Mock };
  let apple: { identityFromToken: jest.Mock };
  let mail: { sendInBackground: jest.Mock; sendPasswordChanged: jest.Mock };
  let security: { record: jest.Mock };

  const me = { id: 'user-1', sessionId: 'sess-1', ninStatus: 'verified' as const };

  beforeEach(() => {
    prisma = {
      user: {
        findUnique: jest.fn(),
        update: jest.fn(),
        updateMany: jest.fn(async () => ({ count: 1 })),
      },
      session: {
        updateMany: jest.fn(),
      },
      healthRecord: {
        count: jest.fn(),
      },
      consentRequest: {
        count: jest.fn(),
      },
      dataExportJob: {
        findFirst: jest.fn(),
        create: jest.fn(),
      },
      $transaction: jest.fn(async (cb) => cb(prisma)),
    };
    crypto = {
      verifySecret: jest.fn(),
      hashSecret: jest.fn(async (s: string) => `hash:${s}`),
      encrypt: jest.fn((s: string) => `enc:${s}`),
      decrypt: jest.fn((s: string) => `dec:${s}`),
    };
    activity = {
      record: jest.fn(),
    };
    google = { identityFromCode: jest.fn() };
    apple = { identityFromToken: jest.fn() };
    mail = { sendInBackground: jest.fn(), sendPasswordChanged: jest.fn() };
    security = { record: jest.fn() };
    service = new AccountService(
      prisma as PrismaService,
      crypto as CryptoService,
      activity as ActivityService,
      { isBreached: jest.fn(async () => false) } as unknown as PasswordPolicyService,
      google as unknown as GoogleIdentityService,
      mail as unknown as MailService,
      security as never,
      apple as never,
      { notify: jest.fn() } as never,
    );
  });

  it('updates profile name and records activity', async () => {
    prisma.user.update.mockResolvedValue({
      id: 'user-1',
      karevoId: 'KV-1234-5678-9012',
      name: 'Ada Lovelace',
      email: 'ada@example.com',
      ninLast4: '1234',
      ninStatus: 'verified',
      twoFactorEnabled: false,
      createdAt: new Date(),
    });

    const res = await service.updateMe(me, { name: 'Ada Lovelace' });
    expect(res.name).toBe('Ada Lovelace');
    expect(activity.record).toHaveBeenCalledWith('user-1', 'auth', 'Profile updated');
  });

  it('sets only the avatar when only the avatar is sent, and can clear it', async () => {
    const row = {
      id: 'user-1',
      karevoId: 'KV-1234-5678-9012',
      name: 'Ada',
      email: 'ada@example.com',
      ninLast4: null,
      ninStatus: 'verified',
      twoFactorEnabled: false,
      createdAt: new Date(),
    };
    prisma.user.update.mockResolvedValueOnce({ ...row, avatar: 'av-07' });

    const res = await service.updateMe(me, { avatar: 'av-07' });
    expect(prisma.user.update).toHaveBeenLastCalledWith({ where: { id: 'user-1' }, data: { avatar: 'av-07' } });
    expect(res.avatar).toBe('av-07');
    expect(activity.record).toHaveBeenLastCalledWith('user-1', 'auth', 'Profile picture changed');

    prisma.user.update.mockResolvedValueOnce({ ...row, avatar: null });
    await service.updateMe(me, { avatar: null });
    expect(prisma.user.update).toHaveBeenLastCalledWith({ where: { id: 'user-1' }, data: { avatar: null } });
  });

  it('changes password, revokes other sessions, and hashes with argon2', async () => {
    prisma.user.findUnique.mockResolvedValue({
      id: 'user-1',
      email: 'ada@example.com',
      name: 'Ada',
      passwordHash: 'old-hash',
      hasPassword: true,
    });
    crypto.verifySecret.mockResolvedValue(true);

    await service.changePassword(me, {
      currentPassword: 'old-password',
      newPassword: 'brand-new-strong-password',
    });

    expect(prisma.session.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ userId: 'user-1', id: { not: 'sess-1' } }),
      }),
    );
    expect(activity.record).toHaveBeenCalledWith('user-1', 'auth', 'Password changed', {}, prisma);
    expect(prisma.user.update.mock.calls[0][0].data).toEqual({ passwordHash: 'hash:brand-new-strong-password', hasPassword: true });
    expect(mail.sendInBackground).toHaveBeenCalledTimes(1);
  });

  it('asks for the current password when a password account sends only a Google code', async () => {
    prisma.user.findUnique.mockResolvedValue({ id: 'user-1', passwordHash: 'old-hash', hasPassword: true, googleSub: 'g-1' });

    const err = await service
      .changePassword(me, { googleCode: 'google-one-time-code', newPassword: 'brand-new-strong-password' })
      .catch((e) => e);

    expect(err).toBeInstanceOf(AppException);
    expect(err.fields).toEqual({ currentPassword: 'Enter your current password' });
    expect(google.identityFromCode).not.toHaveBeenCalled();
    expect(prisma.user.update).not.toHaveBeenCalled();
  });

  describe('an account made with Google, without a password', () => {
    const googleUser = {
      id: 'user-1',
      email: 'ada@example.com',
      name: 'Ada',
      passwordHash: 'hash-of-a-random-secret',
      hasPassword: false,
      googleSub: 'google-sub-1',
      twoFactorEnabled: false,
    };
    const sameGoogleAccount = { sub: 'google-sub-1', email: 'ada@example.com', name: 'Ada' };

    beforeEach(() => {
      prisma.user.findUnique.mockResolvedValue(googleUser);
    });

    it('sets its first password after a fresh Google sign-in to the same account', async () => {
      google.identityFromCode.mockResolvedValue(sameGoogleAccount);

      await service.changePassword(me, { googleCode: 'google-one-time-code', newPassword: 'brand-new-strong-password' });

      expect(google.identityFromCode).toHaveBeenCalledWith('google-one-time-code');
      expect(crypto.verifySecret).not.toHaveBeenCalled();
      expect(prisma.user.update.mock.calls[0][0].data).toEqual({ passwordHash: 'hash:brand-new-strong-password', hasPassword: true });
      expect(activity.record).toHaveBeenCalledWith('user-1', 'auth', 'Password set', {}, prisma);
    });

    it('refuses a different Google account', async () => {
      google.identityFromCode.mockResolvedValue({ sub: 'someone-else', email: 'eve@example.com', name: 'Eve' });

      const err = await service
        .changePassword(me, { googleCode: 'google-one-time-code', newPassword: 'brand-new-strong-password' })
        .catch((e) => e);

      expect(err.fields).toEqual({ googleCode: "That isn't the Google account you use for Karevo." });
      expect(prisma.user.update).not.toHaveBeenCalled();
    });

    it('needs the Google code: a password does not do', async () => {
      const err = await service.deactivate(me, { password: 'anything' }).catch((e) => e);

      expect(err.fields).toEqual({ googleCode: 'Confirm with Google to continue.' });
      expect(crypto.verifySecret).not.toHaveBeenCalled();
      expect(prisma.user.update).not.toHaveBeenCalled();
    });

    it('turns a failed Google sign-in into a 400 the user can retry, not a 401', async () => {
      google.identityFromCode.mockRejectedValue(AppException.unauthenticated("Google sign-in didn't work. Please try again."));

      const err = await service.deactivate(me, { googleCode: 'reused-code' }).catch((e) => e);

      expect(err.getStatus()).toBe(400);
      expect(err.fields).toEqual({ googleCode: "Google couldn't confirm it's you. Please try again." });
    });

    it('deactivates after a fresh Google sign-in', async () => {
      google.identityFromCode.mockResolvedValue(sameGoogleAccount);

      await service.deactivate(me, { googleCode: 'google-one-time-code' });

      expect(prisma.user.update).toHaveBeenCalledWith(expect.objectContaining({ data: { deactivatedAt: expect.any(Date) } }));
      expect(activity.record).toHaveBeenCalledWith('user-1', 'auth', 'Account deactivated', {}, prisma);
    });

    it('sets a first PIN after a fresh Google sign-in', async () => {
      google.identityFromCode.mockResolvedValue(sameGoogleAccount);

      await service.setPin(me, { googleCode: 'google-one-time-code', newPin: '4821' });

      expect(activity.record).toHaveBeenCalledWith('user-1', 'auth', 'PIN changed', {}, prisma);
    });
  });

  it('aggregates summary counts correctly', async () => {
    prisma.healthRecord.count.mockResolvedValue(5);
    prisma.consentRequest.count
      .mockResolvedValueOnce(2) // pending
      .mockResolvedValueOnce(3) // active
      .mockResolvedValueOnce(1); // declined

    const res = await service.getSummary(me);
    expect(res).toEqual({
      totalRecords: 5,
      pendingRequests: 2,
      activeConsents: 3,
      declined: 1,
    });
  });

  it('returns unmasked NIN on id-card endpoint', async () => {
    prisma.user.findUnique.mockResolvedValue({
      id: 'user-1',
      karevoId: 'KV-1111-2222-3333',
      name: 'Ada',
      ninEnc: 'enc-nin',
      ninStatus: 'verified',
    });
    crypto.decrypt.mockReturnValue('12345678901');

    const res = await service.getIdCard(me);
    expect(res.nin).toBe('12345678901');
  });

  describe('two-factor', () => {
    const secret = generateTotpSecret();
    const enabledUser = {
      id: 'user-1',
      email: 'ada@example.com',
      passwordHash: 'hash',
      hasPassword: true,
      twoFactorEnabled: true,
      twoFactorSecretEnc: 'enc-secret',
      twoFactorLastStep: null,
    };

    beforeEach(() => {
      crypto.decrypt.mockReturnValue(secret);
    });

    it('refuses to start setup again while 2FA is on, keeping the secret', async () => {
      prisma.user.findUnique.mockResolvedValue(enabledUser);
      await expect(service.setTwoFactor(me, { enabled: true })).rejects.toThrow(AppException);
      expect(prisma.user.update).not.toHaveBeenCalled();
    });

    it('requires a password or code to turn 2FA off', async () => {
      prisma.user.findUnique.mockResolvedValue(enabledUser);
      await expect(service.setTwoFactor(me, { enabled: false })).rejects.toThrow(AppException);

      crypto.verifySecret.mockResolvedValue(false);
      await expect(service.setTwoFactor(me, { enabled: false, password: 'wrong' })).rejects.toThrow(AppException);
      expect(prisma.user.update).not.toHaveBeenCalled();
    });

    it('turns 2FA off with the correct password', async () => {
      prisma.user.findUnique.mockResolvedValue(enabledUser);
      crypto.verifySecret.mockResolvedValue(true);

      const res = await service.setTwoFactor(me, { enabled: false, password: 'right' });
      expect(res.enabled).toBe(false);
      expect(activity.record).toHaveBeenCalledWith('user-1', 'auth', '2FA disabled');
    });

    it('refuses a code that was already used', async () => {
      prisma.user.findUnique.mockResolvedValue({
        ...enabledUser,
        twoFactorEnabled: false,
        twoFactorLastStep: currentTotpStep() + 1,
      });

      await expect(service.confirmTwoFactor(me, { code: generateTotpCode(secret) })).rejects.toThrow(AppException);
    });
  });

  it('counts a wrong PIN with an atomic increment', async () => {
    prisma.user.findUnique.mockResolvedValue({ id: 'user-1', pinHash: 'pin-hash', pinFailedCount: 0 });
    prisma.user.update.mockResolvedValue({ pinFailedCount: 1 });
    crypto.verifySecret.mockResolvedValue(false);

    await expect(service.verifyPin(me, { pin: '4821' })).rejects.toThrow(AppException);
    expect(prisma.user.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: { pinFailedCount: { increment: 1 } } }),
    );
  });
});

