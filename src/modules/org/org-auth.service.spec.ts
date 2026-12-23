import { ConfigService } from '@nestjs/config';
import { randomBytes } from 'crypto';
import { CryptoService } from '../../crypto/crypto.service';
import { OrgAuthService } from './org-auth.service';

const crypto = new CryptoService(
  new ConfigService({
    DATA_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
    BLIND_INDEX_KEY: randomBytes(32).toString('base64'),
  }) as never,
);

const newPassword = 'a-brand-new-strong-password';
const dto = { token: 'a-long-enough-reset-token', newPassword };

function setup({ status = 'active', orgStatus = 'verified', breached = false } = {}) {
  const member = { id: 'member-1', orgId: 'org-1', name: 'Ada', email: 'ada@clinic.test', status, org: { status: orgStatus } };
  const link = { id: 'reset-1', usedAt: null as Date | null, expiresAt: new Date(Date.now() + 60_000), member };
  const prisma: any = {
    $queryRaw: jest.fn(),
    orgMember: { findUnique: jest.fn(async (): Promise<unknown> => member), updateMany: jest.fn(async () => ({ count: 1 })) },
    orgPasswordResetToken: {
      findMany: jest.fn(async (): Promise<{ createdAt: Date }[]> => []),
      findUnique: jest.fn(async (): Promise<unknown> => link),
      updateMany: jest.fn(async () => ({ count: 1 })),
      create: jest.fn(),
    },
    orgSession: { updateMany: jest.fn(async () => ({ count: 2 })) },
  };
  prisma.$transaction = jest.fn(async (cb: (tx: unknown) => unknown) => cb(prisma));
  let background: Promise<unknown> = Promise.resolve();
  const mail = {
    sendInBackground: jest.fn((_what: string, send: () => Promise<unknown>) => void (background = send())),
    sendOrgPasswordReset: jest.fn(),
    sendOrgPasswordChanged: jest.fn(),
  };
  const activity = { recordOrg: jest.fn() };
  const policy = { isBreached: jest.fn(async () => breached) };
  const security = { record: jest.fn() };
  const service = new OrgAuthService(prisma, crypto, {} as never, activity as never, policy as never, {} as never, mail as never, security as never, {} as never, {} as never, { assertOn: jest.fn(async () => undefined) } as never);
  return { service, prisma, mail, activity, link, security, sent: () => background };
}

describe('OrgAuthService password reset', () => {
  it('emails a link and stores only its hash', async () => {
    const { service, prisma, mail, sent } = setup();
    await service.forgotPassword({ email: 'ada@clinic.test' });
    await sent();
    const [to, , token, minutes] = mail.sendOrgPasswordReset.mock.calls[0];
    expect([to, minutes]).toEqual(['ada@clinic.test', 30]);
    expect(prisma.orgPasswordResetToken.create.mock.calls[0][0].data.tokenHash).toBe(crypto.sha256(token));
    // Earlier links stop working.
    expect(prisma.orgPasswordResetToken.updateMany).toHaveBeenCalledWith(expect.objectContaining({ where: { memberId: 'member-1', usedAt: null } }));
  });

  it.each([
    ['an invited member', { status: 'invited' }],
    ['a removed member', { status: 'removed' }],
    ['a suspended organisation', { orgStatus: 'suspended' }],
    ['a rejected organisation', { orgStatus: 'rejected' }],
  ])('sends nothing to %s, and refuses their link', async (_who, state) => {
    const { service, prisma, mail } = setup(state);
    await expect(service.forgotPassword({ email: 'ada@clinic.test' })).resolves.toBeUndefined();
    expect(mail.sendInBackground).not.toHaveBeenCalled();
    await expect(service.resetPassword(dto)).rejects.toMatchObject({ status: 400 });
    expect(prisma.orgMember.updateMany).not.toHaveBeenCalled();
  });

  it('answers the same for an unknown address, and logs the attempt', async () => {
    const { service, prisma, mail, security } = setup();
    prisma.orgMember.findUnique.mockResolvedValue(null);
    await expect(service.forgotPassword({ email: 'nobody@clinic.test' })).resolves.toBeUndefined();
    expect(mail.sendInBackground).not.toHaveBeenCalled();
    expect(security.record).toHaveBeenCalledWith(
      expect.objectContaining({ realm: 'org', event: 'password_reset_requested', email: 'nobody@clinic.test', reason: 'unknown_account' }),
    );
  });

  it('logs a link that does not work', async () => {
    const { service, prisma, security } = setup();
    prisma.orgPasswordResetToken.findUnique.mockResolvedValue(null);
    await expect(service.resetPassword(dto)).rejects.toMatchObject({ status: 400 });
    expect(security.record).toHaveBeenCalledWith(expect.objectContaining({ event: 'password_reset_failed', outcome: 'failure', reason: 'unknown_link' }));
  });

  it('lets an organisation still under review reset too', async () => {
    const { service, mail, sent } = setup({ orgStatus: 'pending' });
    await service.forgotPassword({ email: 'ada@clinic.test' });
    await sent();
    expect(mail.sendOrgPasswordReset).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['twice in a minute', [20_000]],
    ['more than five times an hour', [2, 10, 20, 30, 40].map((m) => m * 60_000)],
  ])('does not email %s', async (_what, ages) => {
    const { service, prisma, mail, sent } = setup();
    prisma.orgPasswordResetToken.findMany.mockResolvedValue(ages.map((ms) => ({ createdAt: new Date(Date.now() - ms) })));
    await service.forgotPassword({ email: 'ada@clinic.test' });
    await sent();
    expect(mail.sendOrgPasswordReset).not.toHaveBeenCalled();
  });

  it('sets the password, ends every session, logs it and tells the owner', async () => {
    const { service, prisma, mail, activity } = setup();
    await service.resetPassword(dto);
    const { passwordHash } = prisma.orgMember.updateMany.mock.calls[0][0].data;
    await expect(crypto.verifySecret(passwordHash, newPassword)).resolves.toBe(true);
    expect(prisma.orgSession.updateMany).toHaveBeenCalledWith({
      where: { memberId: 'member-1', revokedAt: null },
      data: { revokedAt: expect.any(Date) },
    });
    expect(activity.recordOrg).toHaveBeenCalledWith('org-1', 'member-1', 'Password Reset', expect.any(String), 'info', prisma);
    expect(mail.sendOrgPasswordChanged).toHaveBeenCalledWith('ada@clinic.test', 'Ada');
  });

  it('refuses a used, expired or unknown link', async () => {
    const { service, prisma, link } = setup();
    for (const bad of [{ ...link, usedAt: new Date() }, { ...link, expiresAt: new Date(Date.now() - 1) }, null]) {
      prisma.orgPasswordResetToken.findUnique.mockResolvedValue(bad);
      await expect(service.resetPassword(dto)).rejects.toMatchObject({ status: 400 });
    }
    expect(prisma.orgMember.updateMany).not.toHaveBeenCalled();
  });

  it('lets only one of two simultaneous resets through, and nobody removed meanwhile', async () => {
    const raced = setup();
    raced.prisma.orgPasswordResetToken.updateMany.mockResolvedValue({ count: 0 });
    await expect(raced.service.resetPassword(dto)).rejects.toMatchObject({ status: 400 });
    expect(raced.prisma.orgMember.updateMany).not.toHaveBeenCalled();

    const removed = setup();
    removed.prisma.orgMember.updateMany.mockResolvedValue({ count: 0 });
    await expect(removed.service.resetPassword(dto)).rejects.toMatchObject({ status: 400 });
    expect(removed.mail.sendOrgPasswordChanged).not.toHaveBeenCalled();
  });

  it('keeps the link usable after a password that is too common', async () => {
    const { service, prisma } = setup({ breached: true });
    await expect(service.resetPassword(dto)).rejects.toMatchObject({ status: 400 });
    expect(prisma.orgPasswordResetToken.updateMany).not.toHaveBeenCalled();
  });
});
