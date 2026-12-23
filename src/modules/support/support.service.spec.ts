import { AppException } from '../../common/errors/app.exception';
import { ErrorCode } from '../../common/errors/error-codes';
import { CryptoService } from '../../crypto/crypto.service';
import { PrismaService } from '../../prisma/prisma.service';
import { FeatureFlagsService } from './feature-flags.service';
import { LegalService } from './legal.service';
import { MAX_OPEN_TICKETS, SupportTicketsService } from './support-tickets.service';

const crypto = { encrypt: (s: string) => `enc(${s})`, decrypt: (s: string) => s.slice(4, -1) } as unknown as CryptoService;
const patient = { kind: 'patient' as const, userId: 'user-1' };
const staff = { kind: 'org' as const, memberId: 'member-1' };

function ticket(over: Record<string, unknown> = {}) {
  const at = new Date('2026-12-20T10:00:00Z');
  return {
    id: 'ticket-1', ref: 1001, userId: 'user-1', memberId: null, subjectEnc: 'enc(Cannot see my record)', status: 'open',
    noteEnc: 'enc(internal only)', lastMessageAt: at, createdAt: at, updatedAt: at,
    messages: [
      { id: 'm2', ticketId: 'ticket-1', adminId: 'admin-1', bodyEnc: 'enc(We are looking)', createdAt: new Date('2026-12-20T11:00:00Z') },
      { id: 'm1', ticketId: 'ticket-1', adminId: null, bodyEnc: 'enc(My blood test is missing)', createdAt: at },
    ],
    ...over,
  };
}

describe('SupportTicketsService', () => {
  let db: { supportTicket: Record<string, jest.Mock> };
  let flags: { assertOn: jest.Mock };
  let service: SupportTicketsService;

  beforeEach(() => {
    db = {
      supportTicket: {
        count: jest.fn().mockResolvedValue(0),
        create: jest.fn(async ({ data }) => ticket({ messages: [{ id: 'm1', adminId: null, bodyEnc: data.messages.create.bodyEnc, createdAt: new Date() }] })),
        findFirst: jest.fn().mockResolvedValue(ticket()),
        findMany: jest.fn().mockResolvedValue([ticket()]),
        update: jest.fn(async () => ticket()),
      },
    };
    flags = { assertOn: jest.fn().mockResolvedValue(undefined) };
    service = new SupportTicketsService(db as unknown as PrismaService, crypto, flags as unknown as FeatureFlagsService);
  });

  it('encrypts the subject and message of a new request', async () => {
    await service.create(patient, { subject: 'Cannot see my record', message: 'My blood test is missing' });
    const data = db.supportTicket.create.mock.calls[0][0].data;
    expect(data).toMatchObject({ userId: 'user-1', subjectEnc: 'enc(Cannot see my record)', messages: { create: { bodyEnc: 'enc(My blood test is missing)' } } });
    expect(JSON.stringify(data)).not.toMatch(/"Cannot see my record"|"My blood test is missing"/);
  });

  it('refuses new requests while the switch is off', async () => {
    flags.assertOn.mockRejectedValueOnce(new Error('paused'));
    await expect(service.create(staff, { subject: 'Help', message: 'Something is wrong here' })).rejects.toThrow('paused');
    expect(flags.assertOn).toHaveBeenCalledWith('support_requests');
    expect(db.supportTicket.create).not.toHaveBeenCalled();
  });

  it(`allows at most ${MAX_OPEN_TICKETS} unresolved requests per person`, async () => {
    db.supportTicket.count.mockResolvedValue(MAX_OPEN_TICKETS);
    await expect(service.create(staff, { subject: 'Again', message: 'Another request here' })).rejects.toThrow(AppException);
    expect(db.supportTicket.count.mock.calls[0][0].where).toEqual({ memberId: 'member-1', status: { in: ['open', 'waiting'] } });
  });

  it("only finds the requester's own requests", async () => {
    db.supportTicket.findFirst.mockResolvedValue(null);
    await expect(service.get(staff, 'ticket-1')).rejects.toThrow('Support request not found.');
    expect(db.supportTicket.findFirst.mock.calls[0][0].where).toEqual({ id: 'ticket-1', memberId: 'member-1' });
  });

  it('shows staff replies as Karevo support, in order, and never the internal note', async () => {
    const view = await service.get(patient, 'ticket-1');
    expect(view.messages.map((m) => [m.from, m.body])).toEqual([
      ['you', 'My blood test is missing'],
      ['karevo', 'We are looking'],
    ]);
    expect(JSON.stringify(view)).not.toMatch(/internal only|admin-1/);
  });

  it('a reply sends the request back to Karevo; a closed request takes no replies', async () => {
    db.supportTicket.findFirst.mockResolvedValue(ticket({ status: 'waiting' }));
    await service.reply(patient, 'ticket-1', { message: 'Still missing' });
    expect(db.supportTicket.update.mock.calls[0][0].data).toMatchObject({ status: 'open', messages: { create: { bodyEnc: 'enc(Still missing)' } } });

    db.supportTicket.findFirst.mockResolvedValue(ticket({ status: 'closed' }));
    await expect(service.reply(patient, 'ticket-1', { message: 'Hello?' })).rejects.toThrow('This request is closed');
  });
});

describe('LegalService', () => {
  const v = (id: string, document: string) => ({ id, document, audience: 'patients', version: '2.0', summary: 's', body: 'b', publishedAt: new Date(), publishedById: 'a' });
  let db: { legalVersion: { findMany: jest.Mock }; legalAcceptance: { findMany: jest.Mock; createMany: jest.Mock } };
  let service: LegalService;

  beforeEach(() => {
    db = {
      legalVersion: { findMany: jest.fn().mockResolvedValue([v('terms-2', 'terms'), v('privacy-2', 'privacy')]) },
      legalAcceptance: { findMany: jest.fn().mockResolvedValue([{ versionId: 'terms-2', acceptedAt: new Date('2026-12-21T00:00:00Z') }]), createMany: jest.fn() },
    };
    service = new LegalService(db as unknown as PrismaService);
  });

  it('lists the current versions with when this account accepted each', async () => {
    const status = await service.status(patient);
    expect(db.legalVersion.findMany.mock.calls[0][0]).toMatchObject({ where: { audience: 'patients' }, distinct: ['document'] });
    expect(status.map((s) => [s.document, s.acceptedAt])).toEqual([
      ['privacy', null],
      ['terms', '2026-12-21T00:00:00.000Z'],
    ]);
  });

  it('accepts current versions only', async () => {
    await expect(service.accept(patient, ['old-terms-1'])).rejects.toThrow('These terms have changed');
    expect(db.legalAcceptance.createMany).not.toHaveBeenCalled();

    await service.accept(patient, ['privacy-2']);
    expect(db.legalAcceptance.createMany).toHaveBeenCalledWith({ data: [{ versionId: 'privacy-2', userId: 'user-1' }], skipDuplicates: true });
  });

  it('organisation staff accept the organisation versions', async () => {
    await service.accept(staff, ['terms-2']);
    expect(db.legalVersion.findMany.mock.calls[0][0].where).toEqual({ audience: 'orgs' });
    expect(db.legalAcceptance.createMany.mock.calls[0][0].data).toEqual([{ versionId: 'terms-2', memberId: 'member-1' }]);
  });
});

describe('FeatureFlagsService', () => {
  it('uses the default without a row, and refuses with FEATURE_PAUSED when off', async () => {
    const findUnique = jest.fn().mockResolvedValueOnce(null).mockResolvedValueOnce({ enabled: false });
    const service = new FeatureFlagsService({ featureFlag: { findUnique } } as unknown as PrismaService);
    await expect(service.isOn('patient_signup')).resolves.toBe(true);
    const err = await service.assertOn('patient_signup').catch((e: AppException) => e);
    expect(err).toBeInstanceOf(AppException);
    expect((err as AppException).code).toBe(ErrorCode.FEATURE_PAUSED);
    expect((err as AppException).getStatus()).toBe(503);
  });
});
