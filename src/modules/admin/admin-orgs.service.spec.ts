import { ActivityService } from '../../activity/activity.service';
import { AppException } from '../../common/errors/app.exception';
import { CryptoService } from '../../crypto/crypto.service';
import { MailService } from '../../mail/mail.service';
import { PrismaService } from '../../prisma/prisma.service';
import { SecurityLogService } from '../../security/security-log.service';
import { OrgInvitesService } from '../org/org-invites.service';
import { RequestAdmin } from './admin-context';
import { AdminAuditService } from './admin-audit.service';
import { AdminOrgsService } from './admin-orgs.service';

const admin: RequestAdmin = { id: 'admin-1', sessionId: 's-1', role: 'ops_support' };

const SUBMITTED = new Date('2026-12-20T09:00:00Z');
const DOCUMENTS = [{ type: 'registration' }, { type: 'licence' }, { type: 'representative_id' }];

function setup(status: string, over: Record<string, unknown> = {}) {
  const org = {
    id: 'org-1',
    name: 'LUTH',
    kind: 'hospital',
    status,
    createdAt: new Date(),
    submittedAt: SUBMITTED,
    documents: DOCUMENTS,
    _count: { members: 2 },
    ...over,
  };
  const prisma: any = {
    organisation: {
      findUnique: jest.fn(async () => org),
      updateMany: jest.fn(async () => ({ count: 1 })),
      findUniqueOrThrow: jest.fn(async () => org),
    },
    orgSession: { updateMany: jest.fn() },
    orgBackupCode: { deleteMany: jest.fn() },
    orgMember: {
      findMany: jest.fn(async () => [{ email: 'ada@luth.ng', name: 'Ada' }]),
      findFirst: jest.fn(async ({ where }: any) => (where.orgId === 'org-1' && where.id === 'm-1' ? { id: 'm-1', name: 'Ada', totpConfirmedAt: over.twoFactor === false ? null : new Date(), totpSecretEnc: over.twoFactor === false ? null : 'enc' } : null)),
      update: jest.fn(),
    },
    orgDocument: { findUnique: jest.fn() },
  };
  prisma.$transaction = jest.fn(async (cb: (tx: unknown) => unknown) => cb(prisma));
  const audit = { log: jest.fn() };
  const activity = { recordOrg: jest.fn() };
  const crypto = { decryptBytes: jest.fn((b: Buffer) => b) };
  const security = { record: jest.fn() };
  const mail = { sendOrgReview: jest.fn(), sendInBackground: jest.fn((_: string, send: () => Promise<unknown>) => void send()) };
  const service = new AdminOrgsService(
    prisma as PrismaService,
    audit as unknown as AdminAuditService,
    {} as OrgInvitesService,
    activity as unknown as ActivityService,
    crypto as unknown as CryptoService,
    mail as unknown as MailService,
    security as unknown as SecurityLogService,
  );
  return { service, prisma, audit, mail, activity, security };
}

describe('AdminOrgsService.transition', () => {
  it('approves a pending organisation, sets verified, and logs the reason', async () => {
    const { service, prisma, audit, mail } = setup('pending');
    await service.transition(admin, 'org-1', 'approve', { reasonCode: 'documents_verified' });

    expect(prisma.organisation.updateMany).toHaveBeenCalledWith({
      where: { id: 'org-1', status: 'pending', submittedAt: SUBMITTED },
      data: { status: 'verified', verified: true, statusReason: 'documents_verified' },
    });
    expect(audit.log).toHaveBeenCalledWith(
      'admin-1',
      expect.objectContaining({ action: 'org.approve', reasonCode: 'documents_verified', metadata: { from: 'pending', to: 'verified' } }),
      prisma,
    );
    expect(prisma.orgSession.updateMany).not.toHaveBeenCalled();
    await Promise.resolve();
    expect(mail.sendOrgReview).toHaveBeenCalledWith('ada@luth.ng', 'Ada', 'LUTH', 'approved', undefined);
  });

  it.each([
    ['nothing was submitted', { submittedAt: null }],
    ['a required document is missing', { documents: DOCUMENTS.slice(0, 2) }],
  ])('refuses to approve when %s', async (_, over) => {
    const { service, prisma, audit } = setup('pending', over);
    const err = await service.transition(admin, 'org-1', 'approve', { reasonCode: 'documents_verified' }).catch((e) => e);
    expect((err as AppException).getStatus()).toBe(409);
    expect(prisma.organisation.updateMany).not.toHaveBeenCalled();
    expect(audit.log).not.toHaveBeenCalled();
  });

  it('ends every staff session when suspending', async () => {
    const { service, prisma } = setup('verified');
    await service.transition(admin, 'org-1', 'suspend', { reasonCode: 'fraud_suspected', note: 'Under investigation' });

    expect(prisma.organisation.updateMany.mock.calls[0][0].data).toEqual({
      status: 'suspended',
      verified: false,
      statusReason: 'Under investigation',
    });
    expect(prisma.orgSession.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { member: { orgId: 'org-1' }, revokedAt: null } }),
    );
  });

  it.each([
    ['reject', 'verified'],
    ['suspend', 'pending'],
    ['reinstate', 'verified'],
  ] as const)('refuses to %s an organisation that is %s', async (action, status) => {
    const { service, prisma, audit } = setup(status);
    const err = await service.transition(admin, 'org-1', action, { reasonCode: 'other', note: 'test' }).catch((e) => e);
    expect((err as AppException).getStatus()).toBe(409);
    expect(prisma.organisation.updateMany).not.toHaveBeenCalled();
    expect(audit.log).not.toHaveBeenCalled();
  });

  it('refuses when another admin changed the status first', async () => {
    const { service, prisma } = setup('pending');
    prisma.organisation.updateMany.mockResolvedValue({ count: 0 });
    const err = await service.transition(admin, 'org-1', 'approve', { reasonCode: 'documents_verified' }).catch((e) => e);
    expect((err as AppException).getStatus()).toBe(409);
  });
});

describe('AdminOrgsService.requestChanges', () => {
  const dto = { reasonCode: 'documents_invalid' as never, message: 'The licence is out of date.' };

  it('unlocks the documents and tells the organisation what to fix', async () => {
    const { service, prisma, audit, mail } = setup('pending');
    await service.requestChanges(admin, 'org-1', dto);
    expect(prisma.organisation.updateMany).toHaveBeenCalledWith({
      where: { id: 'org-1', status: 'pending', submittedAt: SUBMITTED },
      data: { status: 'pending', submittedAt: null, reviewMessage: dto.message, statusReason: dto.reasonCode },
    });
    expect(audit.log).toHaveBeenCalledWith('admin-1', expect.objectContaining({ action: 'org.request_changes' }), prisma);
    await Promise.resolve();
    expect(mail.sendOrgReview).toHaveBeenCalledWith('ada@luth.ng', 'Ada', 'LUTH', 'changes', dto.message);
  });

  it.each([
    ['verified', {}],
    ['suspended', {}],
    ['pending', { submittedAt: null }],
  ])('refuses for an organisation that is %s with nothing to review', async (status, over) => {
    const { service, prisma } = setup(status, over);
    const err = await service.requestChanges(admin, 'org-1', dto).catch((e) => e);
    expect((err as AppException).getStatus()).toBe(409);
    expect(prisma.organisation.updateMany).not.toHaveBeenCalled();
  });
});

describe('AdminOrgsService.document', () => {
  it('logs the view before returning the file', async () => {
    const { service, prisma, audit } = setup('pending');
    prisma.orgDocument.findUnique.mockResolvedValue({ mimeType: 'application/pdf', dataEnc: Buffer.from('x'), uploadedAt: SUBMITTED });
    await expect(service.document(admin, 'org-1', 'licence')).resolves.toMatchObject({ mimeType: 'application/pdf' });
    expect(audit.log).toHaveBeenCalledWith('admin-1', expect.objectContaining({ action: 'org.document_view', targetId: 'org-1' }));

    audit.log.mockRejectedValue(new Error('log is down'));
    await expect(service.document(admin, 'org-1', 'licence')).rejects.toThrow('log is down');
  });
});

describe('AdminOrgsService.resetMemberTwoFactor', () => {
  const super_ = { ...admin, role: 'super_admin' } as RequestAdmin;

  it('clears it, signs them out everywhere, and records why in every log', async () => {
    const { service, prisma, audit, activity, security } = setup('verified');
    await service.resetMemberTwoFactor(super_, 'org-1', 'm-1', { reasonCode: 'identity_confirmed', note: 'Called back on the number we hold' });
    expect(prisma.orgMember.update).toHaveBeenCalledWith({ where: { id: 'm-1' }, data: { totpSecretEnc: null, totpConfirmedAt: null, twoFactorLastStep: null } });
    expect(prisma.orgSession.updateMany).toHaveBeenCalledWith({ where: { memberId: 'm-1', revokedAt: null }, data: { revokedAt: expect.any(Date) } });
    expect(audit.log).toHaveBeenCalledWith('admin-1', expect.objectContaining({ action: 'org.member_mfa_reset', targetId: 'm-1', reasonCode: 'identity_confirmed' }), prisma);
    expect(activity.recordOrg).toHaveBeenCalledWith('org-1', null, 'Two-Factor Reset', 'Karevo reset two-factor sign-in for Ada', 'info', prisma);
    expect(security.record).toHaveBeenCalledWith(expect.objectContaining({ event: 'mfa_disabled', actorId: 'm-1', reason: 'reset_by_karevo' }), prisma);
  });

  it("refuses a member of another organisation, and someone without it on", async () => {
    await expect(setup('verified').service.resetMemberTwoFactor(super_, 'org-2', 'm-1', { reasonCode: 'identity_confirmed' })).rejects.toMatchObject({ status: 404 });
    const off = setup('verified', { twoFactor: false });
    await expect(off.service.resetMemberTwoFactor(super_, 'org-1', 'm-1', { reasonCode: 'identity_confirmed' })).rejects.toMatchObject({ status: 409 });
    expect(off.prisma.orgMember.update).not.toHaveBeenCalled();
  });
});
