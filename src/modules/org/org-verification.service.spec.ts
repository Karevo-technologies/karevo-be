import { ConfigService } from '@nestjs/config';
import { randomBytes } from 'crypto';
import { ActivityService } from '../../activity/activity.service';
import { AppException } from '../../common/errors/app.exception';
import { CryptoService } from '../../crypto/crypto.service';
import { PrismaService } from '../../prisma/prisma.service';
import { RequestOrgMember } from './org-context';
import { cleanFileName, detectDocumentType, MAX_DOCUMENT_BYTES, requiredDocuments } from './org-documents';
import { OrgVerificationService } from './org-verification.service';

const me = { id: 'member-1', orgId: 'org-1', role: 'admin' } as RequestOrgMember;
const PDF = Buffer.from('%PDF-1.7 a scanned certificate');

function setup(org: Record<string, unknown> = {}) {
  const row = {
    id: 'org-1',
    kind: 'hospital',
    status: 'pending',
    submittedAt: null as Date | null,
    reviewMessage: 'Send a clearer licence',
    phone: '08012345678',
    authorisedPerson: 'Ada Obi',
    documents: [] as Record<string, any>[],
    ...org,
  };
  const prisma: any = {
    organisation: {
      findUnique: jest.fn(async () => row),
      findUniqueOrThrow: jest.fn(async () => row),
      updateMany: jest.fn(async () => ({ count: row.status === 'pending' && !row.submittedAt ? 1 : 0 })),
      update: jest.fn(async ({ data }) => Object.assign(row, data)),
    },
    orgDocument: {
      upsert: jest.fn(async ({ create }) => row.documents.push(create)),
      deleteMany: jest.fn(),
    },
  };
  prisma.$transaction = jest.fn(async (cb: (tx: unknown) => unknown) => cb(prisma));
  const crypto = new CryptoService(
    new ConfigService({
      DATA_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
      BLIND_INDEX_KEY: randomBytes(32).toString('base64'),
    }) as never,
  );
  const activity = { recordOrg: jest.fn() } as unknown as ActivityService;
  return { service: new OrgVerificationService(prisma as PrismaService, crypto, activity), prisma, crypto, row };
}

const doc = (type: string) => ({ type, fileName: 'a.pdf', mimeType: 'application/pdf', size: 9, uploadedAt: new Date() });
const ALL = [doc('registration'), doc('licence'), doc('representative_id')];
const status = (p: Promise<unknown>) => p.then(() => 200, (e) => (e as AppException).getStatus());

describe('OrgVerificationService', () => {
  it('stores an upload encrypted, with the type read from its contents', async () => {
    const { service, prisma, crypto } = setup();
    await service.upload(me, 'licence', { originalname: 'licence.png', buffer: PDF });

    const { create } = prisma.orgDocument.upsert.mock.calls[0][0];
    expect(create).toMatchObject({ orgId: 'org-1', type: 'licence', mimeType: 'application/pdf', uploadedById: 'member-1' });
    expect(create.dataEnc.includes(PDF)).toBe(false);
    expect(crypto.decryptBytes(create.dataEnc)).toEqual(PDF);
  });

  it.each([
    ['nothing', undefined, 400],
    ['an HTML page named .pdf', { originalname: 'a.pdf', buffer: Buffer.from('<html><script>') }, 400],
    ['a file over the limit', { originalname: 'a.pdf', buffer: Buffer.concat([PDF, Buffer.alloc(MAX_DOCUMENT_BYTES)]) }, 413],
  ])('refuses %s', async (_, file, expected) => {
    const { service, prisma } = setup();
    expect(await status(service.upload(me, 'licence', file))).toBe(expected);
    expect(prisma.orgDocument.upsert).not.toHaveBeenCalled();
  });

  it.each([
    ['submitted', { submittedAt: new Date() }],
    ['verified', { status: 'verified' }],
  ])('locks the documents once the organisation is %s', async (_, org) => {
    const { service, prisma } = setup({ ...org, documents: ALL });
    expect(await status(service.upload(me, 'licence', { originalname: 'a.pdf', buffer: PDF }))).toBe(409);
    expect(await status(service.remove(me, 'licence'))).toBe(409);
    expect(await status(service.submit(me))).toBe(409);
    expect(prisma.orgDocument.upsert).not.toHaveBeenCalled();
    expect(prisma.orgDocument.deleteMany).not.toHaveBeenCalled();
  });

  it('submits only with every required document', async () => {
    const incomplete = setup({ documents: ALL.slice(0, 2) });
    expect(await status(incomplete.service.submit(me))).toBe(400);
    expect(incomplete.prisma.organisation.update).not.toHaveBeenCalled();

    const complete = setup({ documents: ALL });
    const view = await complete.service.submit(me);
    expect(view.submittedAt).toEqual(expect.any(String));
    expect(view.reviewMessage).toBeNull();
  });

  it('needs a licence only from regulated kinds of organisation', () => {
    expect(requiredDocuments('clinic')).toContain('licence');
    expect(requiredDocuments('school')).toEqual(['registration', 'representative_id']);
  });
});

describe('document helpers', () => {
  it('recognises PDF, JPEG and PNG only', () => {
    expect(detectDocumentType(PDF)).toBe('application/pdf');
    expect(detectDocumentType(Buffer.from([0xff, 0xd8, 0xff, 0xe0]))).toBe('image/jpeg');
    expect(detectDocumentType(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0]))).toBe('image/png');
    expect(detectDocumentType(Buffer.from('<svg xmlns='))).toBeNull();
    expect(detectDocumentType(Buffer.alloc(0))).toBeNull();
  });

  it('cleans file names', () => {
    expect(cleanFileName('..\\..\\<b>cac".pdf')).toBe('bcac.pdf');
    expect(cleanFileName(Buffer.from('Ọládélé.pdf', 'utf8').toString('latin1'))).toBe('Ọládélé.pdf');
    expect(cleanFileName('///')).toBe('document');
  });
});
