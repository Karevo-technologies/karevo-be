import { CryptoService } from '../../crypto/crypto.service';
import { MailService } from '../../mail/mail.service';
import { PrismaService } from '../../prisma/prisma.service';
import { SecurityLogService } from '../../security/security-log.service';
import { PasswordPolicyService } from '../auth/password-policy';
import { RequestAdmin } from './admin-context';
import { AdminAuditService } from './admin-audit.service';
import { AdminTeamService } from './admin-team.service';

describe('AdminTeamService invites (D-26)', () => {
  const me = { id: 'super-1' } as RequestAdmin;
  const created = {
    id: 'admin-2', email: 'tunde@example.com', name: 'Tunde Ops', role: 'ops_support', status: 'invited',
    passwordHash: '', totpConfirmedAt: null, lastLoginAt: null, createdAt: new Date('2026-12-01T00:00:00Z'),
  };
  let db: {
    adminUser: { findUnique: jest.Mock; create: jest.Mock };
    adminInvite: { updateMany: jest.Mock; create: jest.Mock };
    $transaction: jest.Mock;
  };
  let mail: { sendAdminInvite: jest.Mock };
  let service: AdminTeamService;

  beforeEach(() => {
    db = {
      adminUser: { findUnique: jest.fn().mockResolvedValue(null), create: jest.fn().mockResolvedValue(created) },
      adminInvite: { updateMany: jest.fn().mockResolvedValue({ count: 0 }), create: jest.fn().mockResolvedValue({}) },
      $transaction: jest.fn(),
    };
    db.$transaction.mockImplementation((fn: (tx: unknown) => unknown) => fn(db));
    mail = { sendAdminInvite: jest.fn().mockResolvedValue(undefined) };
    const crypto = { randomToken: () => 'secret-token-456', sha256: (v: string) => `sha256(${v})` };
    const audit = { log: jest.fn().mockResolvedValue(undefined) };
    service = new AdminTeamService(
      db as unknown as PrismaService,
      crypto as unknown as CryptoService,
      audit as unknown as AdminAuditService,
      {} as PasswordPolicyService,
      {} as SecurityLogService,
      mail as unknown as MailService,
    );
  });

  it('emails the invite and returns only when the link expires', async () => {
    const before = Date.now();
    const result = await service.invite(me, { email: created.email, name: created.name, role: 'ops_support' });

    expect(Object.keys(result).sort()).toEqual(['admin', 'inviteExpiresAt']);
    expect(JSON.stringify(result)).not.toContain('secret-token-456');
    expect(new Date(result.inviteExpiresAt).getTime() - before).toBeGreaterThanOrEqual(7 * 24 * 3600_000 - 1000);
    expect(mail.sendAdminInvite).toHaveBeenCalledWith('tunde@example.com', 'Tunde Ops', 'secret-token-456');
    expect(db.adminInvite.create.mock.calls[0][0].data.tokenHash).toBe('sha256(secret-token-456)');
  });

  it('resending emails a new link, cancels the old one and returns no link', async () => {
    db.adminUser.findUnique.mockResolvedValue(created);
    const result = await service.resendInvite(me, created.id);

    expect(Object.keys(result)).toEqual(['inviteExpiresAt']);
    expect(db.adminInvite.updateMany).toHaveBeenCalledWith({ where: { adminId: 'admin-2', usedAt: null }, data: { usedAt: expect.any(Date) } });
    expect(mail.sendAdminInvite).toHaveBeenCalledWith('tunde@example.com', 'Tunde Ops', 'secret-token-456');
  });

  it('fails when the email fails, so the transaction undoes the invite', async () => {
    mail.sendAdminInvite.mockRejectedValueOnce(new Error('Resend is down'));
    await expect(service.invite(me, { email: created.email, name: created.name, role: 'ops_support' })).rejects.toThrow('Resend is down');
  });
});
