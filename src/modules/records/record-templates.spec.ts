import { ConfigService } from '@nestjs/config';
import { randomBytes } from 'crypto';
import { ActivityService } from '../../activity/activity.service';
import { CryptoService } from '../../crypto/crypto.service';
import { PrismaService } from '../../prisma/prisma.service';
import { RequestOrgMember } from '../org/org-context';
import { OrgPatientsService } from '../org/org-patients.service';
import { checkTemplateFields, findTemplate, parseStoredFields, RECORD_TEMPLATES, renderFields, summariseFields } from './record-templates';

const crypto = new CryptoService(
  new ConfigService({
    DATA_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
    BLIND_INDEX_KEY: randomBytes(32).toString('base64'),
  }) as never,
);

describe('record templates', () => {
  it('every template has unique keys, a required field, and options for choices', () => {
    expect(new Set(RECORD_TEMPLATES.map((t) => t.key)).size).toBe(RECORD_TEMPLATES.length);
    for (const t of RECORD_TEMPLATES) {
      expect(new Set(t.fields.map((x) => x.key)).size).toBe(t.fields.length);
      expect(t.fields.some((x) => x.required)).toBe(t.key !== 'patient_information');
      for (const x of t.fields.filter((x) => x.kind === 'choice')) expect(x.options?.length).toBeGreaterThan(1);
      expect(t.category).not.toBe('full');
    }
  });

  it('keeps filled fields in template order with labels, and drops empty ones', () => {
    const t = findTemplate('vaccination');
    const out = checkTemplateFields(t, { given_by: 'Nurse Bello', vaccine: ' Hepatitis B ', dose: 'Dose 2', batch: '  ' });
    expect(out.map((x) => x.key)).toEqual(['vaccine', 'dose', 'given_by']);
    expect(out[0]).toEqual({ key: 'vaccine', label: 'Vaccine', section: 'Vaccine', value: 'Hepatitis B' });
    expect(summariseFields(t, out)).toBe('Hepatitis B · Dose 2');
    expect(renderFields(out)).toBe('VACCINE\nVaccine: Hepatitis B\nDose: Dose 2\n\nSIGNED BY\nGiven by: Nurse Bello');
  });

  it.each([
    ['a missing required field', { vaccine: 'Hep B', given_by: 'X' }, 'fields.dose'],
    ['a choice not offered', { vaccine: 'Hep B', dose: 'Dose 9', given_by: 'X' }, 'fields.dose'],
    ['a field the template lacks', { vaccine: 'Hep B', dose: 'Dose 1', given_by: 'X', ssn: '1' }, 'fields.ssn'],
    ['a bad date', { vaccine: 'Hep B', dose: 'Dose 1', given_by: 'X', next_due: '31/12/2026' }, 'fields.next_due'],
    ['a value that is not text', { vaccine: { $ne: 1 }, dose: 'Dose 1', given_by: 'X' }, 'fields.vaccine'],
    ['an over-long answer', { vaccine: 'x'.repeat(201), dose: 'Dose 1', given_by: 'X' }, 'fields.vaccine'],
  ])('refuses %s', (_name, fields, key) => {
    try {
      checkTemplateFields(findTemplate('vaccination'), fields);
      throw new Error('accepted');
    } catch (e: any) {
      expect(Object.keys(e.fields)).toContain(key);
    }
  });

  it('refuses an unknown template and an empty form', () => {
    expect(() => findTemplate('nope')).toThrow();
    expect(() => checkTemplateFields(findTemplate('patient_information'), {})).toThrow();
  });

  it('reads stored fields defensively', () => {
    expect(parseStoredFields('not json')).toEqual([]);
    expect(parseStoredFields('[{"key":"a","label":"A","section":"S","value":"v"},{"key":1}]')).toEqual([{ key: 'a', label: 'A', section: 'S', value: 'v' }]);
  });
});

describe('OrgPatientsService.uploadRecord', () => {
  const me: RequestOrgMember = { id: 'member-1', sessionId: 's-1', orgId: 'org-1', role: 'member', orgStatus: 'verified', twoFactorEnabled: true };
  const patient = { id: 'user-1', karevoId: 'KV-1111-2222-3333', name: 'Ada Obi', deactivatedAt: null };
  const pdf = Buffer.from('%PDF-1.4 test');

  function setup() {
    const prisma: any = {
      user: { findUnique: jest.fn(async () => patient) },
      healthRecord: {
        create: jest.fn(async ({ data }: any) => ({ ...data, id: 'r-1', issuedBy: { name: 'LUTH' }, uploadedBy: null, receivedAt: new Date() })),
      },
    };
    prisma.$transaction = jest.fn(async (cb: (tx: unknown) => unknown) => cb(prisma));
    const activity = { record: jest.fn(), recordOrg: jest.fn() };
    const service = new OrgPatientsService(prisma as PrismaService, crypto, activity as unknown as ActivityService, { recordRequest: jest.fn() } as never);
    return { service, prisma };
  }

  it('stores a template record with encrypted fields, a text copy and a written summary', async () => {
    const { service, prisma } = setup();
    await service.uploadRecord(me, patient.karevoId, {
      issuedDate: '2026-12-01',
      templateKey: 'allergy',
      fields: { allergen: 'Penicillin', reaction: 'Rash', severity: 'Severe', recorded_by: 'Dr Ade' },
    });
    const data = prisma.healthRecord.create.mock.calls[0][0].data;
    expect(data).toMatchObject({ title: 'Allergy record', type: 'Allergy Record', category: 'allergies', summary: 'Penicillin · Severe', templateKey: 'allergy' });
    expect(data.fieldsEnc).not.toContain('Penicillin');
    expect(parseStoredFields(crypto.decrypt(data.fieldsEnc))[0]).toMatchObject({ label: 'Allergic to', value: 'Penicillin' });
    expect(crypto.decrypt(data.detailsEnc)).toContain('Allergic to: Penicillin');
  });

  it('stores an own-format file encrypted, with its type read from its bytes', async () => {
    const { service, prisma } = setup();
    await service.uploadRecord(
      me,
      patient.karevoId,
      { issuedDate: '2026-12-01', title: 'Discharge summary', type: 'Medical Record', category: 'clinical', summary: 'Discharged well' },
      { originalname: '../../discharge<script>.pdf', buffer: pdf },
    );
    const { attachment } = prisma.healthRecord.create.mock.calls[0][0].data;
    expect(attachment.create).toMatchObject({ fileName: 'dischargescript.pdf', mimeType: 'application/pdf', size: pdf.length });
    expect(crypto.decryptBytes(attachment.create.dataEnc)).toEqual(pdf);
  });

  it('refuses a file that is not a PDF or image, before writing anything', async () => {
    const { service, prisma } = setup();
    await expect(
      service.uploadRecord(me, patient.karevoId, { issuedDate: '2026-12-01', title: 'x1', type: 'Medical Record', category: 'clinical', summary: 'x1' }, { originalname: 'a.pdf', buffer: Buffer.from('<html>') }),
    ).rejects.toMatchObject({ status: 400 });
    expect(prisma.healthRecord.create).not.toHaveBeenCalled();
  });

  it('needs details without a template or a file, and a template for fields', async () => {
    const { service } = setup();
    await expect(service.uploadRecord(me, patient.karevoId, { issuedDate: '2026-12-01', title: 'x1', type: 'X', category: 'blood', summary: 'x1' })).rejects.toMatchObject({ status: 400 });
    await expect(service.uploadRecord(me, patient.karevoId, { issuedDate: '2026-12-01', fields: { a: 'b' } })).rejects.toMatchObject({ status: 400 });
  });
});
