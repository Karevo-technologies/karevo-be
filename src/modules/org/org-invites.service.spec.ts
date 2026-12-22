import { ConfigService } from '@nestjs/config';
import { CryptoService } from '../../crypto/crypto.service';
import { MailService } from '../../mail/mail.service';
import { PrismaService } from '../../prisma/prisma.service';
import { OrgInvitesService } from './org-invites.service';

describe('OrgInvitesService (D-26)', () => {
  const member = { id: 'member-1', name: 'Sade Staff', email: 'sade@example.com' };
  let db: { orgInvite: { updateMany: jest.Mock; create: jest.Mock } };
  let mail: { sendOrgInvite: jest.Mock };
  let service: OrgInvitesService;

  beforeEach(() => {
    db = { orgInvite: { updateMany: jest.fn().mockResolvedValue({ count: 0 }), create: jest.fn().mockResolvedValue({}) } };
    mail = { sendOrgInvite: jest.fn().mockResolvedValue(undefined) };
    const crypto = { randomToken: () => 'secret-token-123', sha256: (v: string) => `sha256(${v})` };
    const config = { get: () => 'https://org.example.com/' };
    service = new OrgInvitesService(db as unknown as PrismaService, crypto as unknown as CryptoService, mail as unknown as MailService, config as unknown as ConfigService<never, true>);
  });

  it('emails the link to the invitee and returns only when it expires', async () => {
    const before = Date.now();
    const result = await service.issue(member, 'Cedar Clinic');

    expect(Object.keys(result)).toEqual(['expiresAt']);
    expect(JSON.stringify(result)).not.toContain('secret-token-123');
    expect(result.expiresAt.getTime() - before).toBeGreaterThanOrEqual(7 * 24 * 3600_000 - 1000);
    expect(mail.sendOrgInvite).toHaveBeenCalledWith({
      to: 'sade@example.com',
      name: 'Sade Staff',
      orgName: 'Cedar Clinic',
      inviteUrl: 'https://org.example.com/auth/accept-invite?token=secret-token-123',
    });
  });

  it('stores only the hash, and cancels earlier unused links', async () => {
    await service.issue(member, 'Cedar Clinic');
    expect(db.orgInvite.updateMany).toHaveBeenCalledWith({ where: { memberId: 'member-1', usedAt: null }, data: { usedAt: expect.any(Date) } });
    const stored = db.orgInvite.create.mock.calls[0][0].data;
    expect(stored.tokenHash).toBe('sha256(secret-token-123)');
    expect(JSON.stringify(stored)).not.toContain('"secret-token-123"');
  });

  it('fails when the email fails, so the caller undoes the invite', async () => {
    mail.sendOrgInvite.mockRejectedValueOnce(new Error('Resend is down'));
    await expect(service.issue(member, 'Cedar Clinic')).rejects.toThrow('Resend is down');
  });
});
