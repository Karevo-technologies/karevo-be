import { CryptoService } from '../../crypto/crypto.service';
import { MailService } from '../../mail/mail.service';
import { PrismaService } from '../../prisma/prisma.service';
import { FeatureFlagsService } from '../support/feature-flags.service';
import { RequestAdmin } from './admin-context';
import { AdminAuditService } from './admin-audit.service';
import { AdminSupportService } from './admin-support.service';

const crypto = { encrypt: (s: string) => `enc(${s})`, decrypt: (s: string) => s.slice(4, -1) } as unknown as CryptoService;
const me = { id: 'admin-1' } as RequestAdmin;
const at = new Date('2026-12-20T10:00:00Z');

function ticket(over: Record<string, unknown> = {}) {
  return {
    id: 'ticket-1', ref: 1001, userId: 'user-1', memberId: null, subjectEnc: 'enc(Missing record)', status: 'open', noteEnc: null,
    lastMessageAt: at, createdAt: at, updatedAt: at,
    user: { name: 'Ada Obi', email: 'ada@example.com', karevoId: 'KV-1234-5678-9012' }, member: null,
    messages: [{ id: 'm1', adminId: null, admin: null, bodyEnc: 'enc(My blood test result is missing)', createdAt: at }],
    ...over,
  };
}

describe('AdminSupportService', () => {
  let db: Record<string, Record<string, jest.Mock>> & { $transaction: jest.Mock };
  let audit: { log: jest.Mock };
  let mail: { sendInBackground: jest.Mock; sendSupportReply: jest.Mock };
  let flags: { set: jest.Mock; list: jest.Mock };
  let service: AdminSupportService;

  beforeEach(() => {
    db = {
      supportTicket: { findUnique: jest.fn().mockResolvedValue(ticket()), update: jest.fn(), findMany: jest.fn().mockResolvedValue([]) },
      legalVersion: { findUnique: jest.fn().mockResolvedValue(null), create: jest.fn(async () => ({ id: 'v-1' })), findMany: jest.fn().mockResolvedValue([]) },
      user: { count: jest.fn().mockResolvedValue(0) },
      orgMember: { count: jest.fn().mockResolvedValue(0) },
      $transaction: jest.fn(),
    } as never;
    db.$transaction.mockImplementation((fn: (tx: unknown) => unknown) => fn(db));
    audit = { log: jest.fn() };
    mail = { sendInBackground: jest.fn((_w: string, send: () => unknown) => void send()), sendSupportReply: jest.fn() };
    flags = { set: jest.fn(), list: jest.fn().mockResolvedValue([]) };
    service = new AdminSupportService(
      db as unknown as PrismaService,
      crypto,
      audit as unknown as AdminAuditService,
      mail as unknown as MailService,
      flags as unknown as FeatureFlagsService,
    );
  });

  it('shows the requester and the decrypted thread', async () => {
    const view = await service.getTicket('ticket-1');
    expect(view.subject).toBe('Missing record');
    expect(view.requester).toMatchObject({ kind: 'patient', name: 'Ada Obi', email: 'ad*@example.com', karevoId: 'KV-1234-5678-9012' });
    expect(view.messages[0]).toMatchObject({ from: 'requester', body: 'My blood test result is missing' });
  });

  it('a reply is encrypted, logged, and emailed as a notice without its text', async () => {
    await service.reply(me, 'ticket-1', { message: 'We found it, please check again.' });
    expect(db.supportTicket.update.mock.calls[0][0].data).toMatchObject({
      status: 'waiting',
      messages: { create: { adminId: 'admin-1', bodyEnc: 'enc(We found it, please check again.)' } },
    });
    expect(audit.log).toHaveBeenCalledWith('admin-1', expect.objectContaining({ action: 'support.reply', targetId: 'ticket-1' }), db);
    expect(mail.sendSupportReply).toHaveBeenCalledWith('ada@example.com', 'Ada Obi', 1001, 'patient');
    expect(JSON.stringify(mail.sendSupportReply.mock.calls)).not.toContain('We found it');
  });

  it('keeps the internal note out of the audit log', async () => {
    await service.updateTicket(me, 'ticket-1', { status: 'resolved', note: 'Called the clinic' });
    expect(db.supportTicket.update.mock.calls[0][0].data).toEqual({ status: 'resolved', noteEnc: 'enc(Called the clinic)' });
    expect(JSON.stringify(audit.log.mock.calls)).not.toContain('Called the clinic');
    expect(audit.log.mock.calls[0][1].metadata).toEqual({ changed: ['status', 'note'], from: 'open', to: 'resolved' });
  });

  it('refuses to publish a version number twice', async () => {
    db.legalVersion.findUnique.mockResolvedValue({ id: 'v-0' });
    const dto = { document: 'terms', audience: 'patients', version: '1.0', summary: 'First', body: 'x'.repeat(60) } as const;
    await expect(service.publishLegal(me, dto)).rejects.toThrow('Version 1.0 was already published');
    expect(db.legalVersion.create).not.toHaveBeenCalled();
  });

  it('flips only known switches, and logs each change', async () => {
    await expect(service.setFlag(me, 'made_up', false)).rejects.toThrow('Feature switch not found.');
    await service.setFlag(me, 'patient_signup', false);
    expect(flags.set).toHaveBeenCalledWith('patient_signup', false, 'admin-1', db);
    expect(audit.log).toHaveBeenCalledWith('admin-1', expect.objectContaining({ action: 'flag.off', targetId: 'patient_signup' }), db);
  });
});
