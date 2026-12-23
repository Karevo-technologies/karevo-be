import { HttpStatus, Injectable } from '@nestjs/common';
import { ConsentRequest, HealthRecord, Organisation, Prisma, ShareCategory } from '@prisma/client';
import { ActivityService } from '../../activity/activity.service';
import { AppException } from '../../common/errors/app.exception';
import { ErrorCode } from '../../common/errors/error-codes';
import { CursorQueryDto, Page, pageArgs, toPage } from '../../common/pagination/pagination';
import { CryptoService } from '../../crypto/crypto.service';
import { PrismaService } from '../../prisma/prisma.service';
import { DownloadFile } from '../../common/http/send-file';
import { ATTACHMENT_META, toRecordContent } from '../records/record-content';
import { checkTemplateFields, RecordTemplate, renderFields, summariseFields } from '../records/record-templates';
import {
  CreateConsentRequestDto,
  KAREVO_ID_MESSAGE,
  KAREVO_ID_REGEX,
  ListOrgConsentsQueryDto,
  OrgConsentView,
  OrgRecordView,
  PatientLookupView,
  PatientRecordsView,
  PatientRef,
  RedeemVisitDto,
  UploadedRecordView,
  UploadRecordDto,
  VisitView,
} from './dto/org.dto';
import { ORG_SESSION, RequestOrgMember } from './org-context';
import { cleanFileName, detectDocumentType, MAX_DOCUMENT_BYTES } from './org-documents';
import { AlertsService } from '../alerts/alerts.service';
import { resolveTemplate } from './org-templates.service';
import type { DocumentFile } from './org-verification.service';

type Tx = Prisma.TransactionClient;
type RecordWithIssuer = HealthRecord & {
  issuedBy: Pick<Organisation, 'id' | 'name' | 'kind'>;
  uploadedBy: { name: string } | null;
  attachment: { fileName: string; mimeType: string; size: number } | null;
};
/** Uploading a file and encrypting it can outlast the default transaction time on a slow link. */
const FILE_TX = { timeout: 60_000 };
type ConsentWithRefs = ConsentRequest & {
  user: PatientRef;
  requestedBy: { id: string; name: string } | null;
};

const PATIENT_SELECT = { id: true, karevoId: true, name: true } as const;

/** Record categories a set of consent scopes covers; `null` means every record (`full`). */
export function coveredCategories(scopes: ShareCategory[]): ShareCategory[] | null {
  if (scopes.includes('full')) return null;
  return scopes.filter((s) => s !== 'id');
}

function noAccess(message: string) {
  return new AppException(HttpStatus.FORBIDDEN, ErrorCode.FORBIDDEN, message);
}

/**
 * The organisation's view of patients. The rule everything here enforces:
 * an organisation reads a patient's records only through an active,
 * unexpired consent whose scope covers them, or a live visit grant, and every
 * read writes a RecordAccessEvent in the same transaction (plan §3).
 */
@Injectable()
export class OrgPatientsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly crypto: CryptoService,
    private readonly activity: ActivityService,
    private readonly alerts: AlertsService,
  ) {}

  async lookup(me: RequestOrgMember, rawKarevoId: string): Promise<PatientLookupView> {
    const patient = await this.findPatient(rawKarevoId);
    const now = new Date();
    const [consents, visit] = await Promise.all([
      this.prisma.consentRequest.findMany({
        where: { orgId: me.orgId, userId: patient.id, status: 'active', expiresAt: { gt: now } },
        select: { scope: true },
      }),
      this.activeVisit(this.prisma, me.orgId, patient.id),
    ]);
    const activeScopes = [...new Set(consents.flatMap((c) => c.scope))];
    return {
      karevoId: patient.karevoId,
      name: patient.name,
      activeScopes,
      visitExpiresAt: visit ? visit.expiresAt.toISOString() : null,
    };
  }

  async createConsentRequest(me: RequestOrgMember, dto: CreateConsentRequestDto): Promise<OrgConsentView> {
    const patient = await this.findPatient(dto.karevoId);
    const scope = [...dto.scope].sort();

    const pending = await this.prisma.consentRequest.findMany({
      where: { orgId: me.orgId, userId: patient.id, status: 'pending' },
      select: { scope: true },
    });
    if (pending.some((p) => [...p.scope].sort().join() === scope.join())) {
      throw AppException.conflict('A request for the same records is already waiting for this patient.');
    }

    const consent = await this.prisma.$transaction(async (tx) => {
      const created = await tx.consentRequest.create({
        data: {
          userId: patient.id,
          orgId: me.orgId,
          scope,
          purpose: dto.purpose,
          requestedDays: dto.requestedDays,
          requestedByMemberId: me.id,
        },
        include: {
          user: { select: PATIENT_SELECT },
          requestedBy: { select: { id: true, name: true } },
          org: { select: { name: true } },
        },
      });
      await this.activity.recordOrg(
        me.orgId,
        me.id,
        'Request Sent',
        `Access request sent to ${patient.karevoId} for ${scope.join(', ')}`,
        'pending',
        tx,
      );
      return created;
    });
    // Email and push, in the background (D-45): the patient may be standing at the front desk.
    this.alerts.recordRequest(patient.id, consent.org.name, consent.id);
    return this.toConsentView(consent);
  }

  async listConsentRequests(me: RequestOrgMember, query: ListOrgConsentsQueryDto): Promise<Page<OrgConsentView>> {
    const now = new Date();
    const byTab: Record<typeof query.status, { where: Prisma.ConsentRequestWhereInput; orderBy: Prisma.ConsentRequestOrderByWithRelationInput[] }> = {
      pending: { where: { status: 'pending' }, orderBy: [{ requestedAt: 'desc' }, { id: 'desc' }] },
      active: { where: { status: 'active', expiresAt: { gt: now } }, orderBy: [{ expiresAt: 'asc' }, { id: 'desc' }] },
      history: {
        where: { OR: [{ status: { in: ['declined', 'revoked', 'expired'] } }, { status: 'active', expiresAt: { lte: now } }] },
        orderBy: [{ resolvedAt: 'desc' }, { id: 'desc' }],
      },
    };
    const { where, orderBy } = byTab[query.status];
    const rows = await this.prisma.consentRequest.findMany({
      where: { orgId: me.orgId, ...where },
      orderBy,
      include: { user: { select: PATIENT_SELECT }, requestedBy: { select: { id: true, name: true } } },
      ...pageArgs(query),
    });
    return toPage(rows, query.limit, (r) => this.toConsentView(r));
  }

  async getConsentRequest(me: RequestOrgMember, id: string): Promise<OrgConsentView> {
    const consent = await this.prisma.consentRequest.findFirst({
      where: { id, orgId: me.orgId },
      include: { user: { select: PATIENT_SELECT }, requestedBy: { select: { id: true, name: true } } },
    });
    if (!consent) throw AppException.notFound('Request');
    return this.toConsentView(consent);
  }

  /** Records covered by one active consent. Reading them is audited. */
  async consentRecords(me: RequestOrgMember, consentId: string): Promise<PatientRecordsView> {
    return this.prisma.$transaction(async (tx) => {
      const consent = await tx.consentRequest.findFirst({
        where: { id: consentId, orgId: me.orgId },
        include: { user: { select: PATIENT_SELECT }, org: { select: { name: true } } },
      });
      if (!consent) throw AppException.notFound('Request');
      if (consent.status !== 'active' || !consent.expiresAt || consent.expiresAt <= new Date()) {
        throw noAccess('This request is not active, so its records cannot be viewed.');
      }

      const categories = coveredCategories(consent.scope);
      const records = categories && categories.length === 0 ? [] : await this.readRecords(tx, consent.user.id, categories);
      await this.audit(tx, me, consent.org.name, consent.user, records, () => ({ via: 'consent', consentId: consent.id }));
      return { patient: { karevoId: consent.user.karevoId, name: consent.user.name }, via: 'consent', records: records.map((r) => this.toRecordView(r)) };
    });
  }

  /**
   * Everything the organisation may currently read for a patient: all
   * records during a live visit grant, otherwise the union of its active
   * consents' scopes. Reading them is audited.
   */
  async patientRecords(me: RequestOrgMember, rawKarevoId: string): Promise<PatientRecordsView> {
    const patient = await this.findPatient(rawKarevoId);
    return this.prisma.$transaction(async (tx) => {
      const { name: orgName } = await tx.organisation.findUniqueOrThrow({ where: { id: me.orgId }, select: { name: true } });
      const ref = { karevoId: patient.karevoId, name: patient.name };

      const visit = await this.activeVisit(tx, me.orgId, patient.id);
      if (visit) {
        const records = await this.readRecords(tx, patient.id, null);
        await this.audit(tx, me, orgName, patient, records, () => ({ via: 'visit', visitGrantId: visit.id }));
        return { patient: ref, via: 'visit', records: records.map((r) => this.toRecordView(r)) };
      }

      const consents = await tx.consentRequest.findMany({
        where: { orgId: me.orgId, userId: patient.id, status: 'active', expiresAt: { gt: new Date() } },
      });
      if (!consents.length) {
        throw noAccess("You need an active consent, or a scan of the patient's visit QR, to view their records.");
      }

      const all = consents.some((c) => coveredCategories(c.scope) === null);
      const categories = all ? null : [...new Set(consents.flatMap((c) => coveredCategories(c.scope) ?? []))];
      const records = categories && categories.length === 0 ? [] : await this.readRecords(tx, patient.id, categories);
      await this.audit(tx, me, orgName, patient, records, (r) => {
        const consent = consents.find((c) => {
          const covered = coveredCategories(c.scope);
          return covered === null || covered.includes(r.category);
        })!;
        return { via: 'consent', consentId: consent.id };
      });
      return { patient: ref, via: 'consent', records: records.map((r) => this.toRecordView(r)) };
    });
  }

  /** Redeems a patient's single-use visit QR for a time-limited visit grant. */
  async redeemVisit(me: RequestOrgMember, dto: RedeemVisitDto): Promise<VisitView> {
    const invalid = () => AppException.validation({ code: 'This QR code is invalid or has expired. Ask the patient to show a new one.' });
    const token = await this.prisma.visitQrToken.findUnique({
      where: { codeHash: this.crypto.sha256(dto.code) },
      include: { user: { select: { ...PATIENT_SELECT, deactivatedAt: true } } },
    });
    const now = new Date();
    if (!token || token.usedAt || token.expiresAt <= now || token.user.deactivatedAt) throw invalid();

    return this.prisma.$transaction(async (tx) => {
      // Conditional update: a code scanned twice at once is redeemed at most once.
      const used = await tx.visitQrToken.updateMany({ where: { id: token.id, usedAt: null }, data: { usedAt: now } });
      if (used.count !== 1) throw invalid();

      const { name: orgName } = await tx.organisation.findUniqueOrThrow({ where: { id: me.orgId }, select: { name: true } });
      const grant = await tx.visitGrant.create({
        data: {
          userId: token.user.id,
          orgId: me.orgId,
          memberId: me.id,
          expiresAt: new Date(now.getTime() + ORG_SESSION.visitGrantMs),
        },
      });
      await this.activity.record(token.user.id, 'consent', `${orgName} can view your records for 2 hours (visit QR)`, { metadata: { visitGrantId: grant.id } }, tx);
      await this.activity.recordOrg(
        me.orgId,
        me.id,
        'Record Access Granted',
        `${token.user.name} (${token.user.karevoId}) shared their visit QR`,
        'approved',
        tx,
      );
      return {
        visitId: grant.id,
        patient: { karevoId: token.user.karevoId, name: token.user.name },
        expiresAt: grant.expiresAt.toISOString(),
      };
    });
  }

  async uploadRecord(me: RequestOrgMember, rawKarevoId: string, dto: UploadRecordDto, file?: DocumentFile): Promise<UploadedRecordView> {
    // Check everything before touching the database.
    const attachment = file ? this.readAttachment(file) : null;
    const template = dto.templateKey ? await resolveTemplate(this.prisma, me.orgId, dto.templateKey) : null;
    const content = this.recordContent(dto, template, attachment?.fileName ?? null);
    const patient = await this.findPatient(rawKarevoId);
    const record = await this.prisma.$transaction(async (tx) => {
      const created = await tx.healthRecord.create({
        data: {
          userId: patient.id,
          issuedById: me.orgId,
          uploadedByMemberId: me.id,
          title: content.title,
          type: content.type,
          category: content.category,
          issuedDate: new Date(dto.issuedDate),
          summary: content.summary,
          detailsEnc: this.crypto.encrypt(content.details),
          notesEnc: dto.notes ? this.crypto.encrypt(dto.notes) : null,
          templateKey: content.templateKey,
          templateName: content.templateName,
          fieldsEnc: content.fieldsEnc,
          ...(attachment ? { attachment: { create: attachment } } : {}),
        },
        include: { issuedBy: { select: { name: true } }, uploadedBy: { select: { id: true, name: true } } },
      });
      await this.activity.record(patient.id, 'create', `New record from ${created.issuedBy.name}: ${content.title}`, { metadata: { recordId: created.id } }, tx);
      const how = attachment ? ' with a file' : '';
      await this.activity.recordOrg(me.orgId, me.id, 'Record Uploaded', `${content.title} (${content.type}) was uploaded${how} for ${patient.karevoId}`, 'info', tx);
      return created;
    }, attachment ? FILE_TX : undefined);
    return {
      id: record.id,
      title: record.title,
      type: record.type,
      category: record.category,
      patient: { karevoId: patient.karevoId, name: patient.name },
      uploadedBy: record.uploadedBy,
      issuedDate: record.issuedDate.toISOString().slice(0, 10),
      receivedAt: record.receivedAt.toISOString(),
    };
  }

  /** Records this organisation issued. Metadata only: contents need consent or a visit. */
  async listUploads(me: RequestOrgMember, query: CursorQueryDto): Promise<Page<UploadedRecordView>> {
    const rows = await this.prisma.healthRecord.findMany({
      where: { issuedById: me.orgId },
      orderBy: [{ receivedAt: 'desc' }, { id: 'desc' }],
      include: { user: { select: PATIENT_SELECT }, uploadedBy: { select: { id: true, name: true } } },
      ...pageArgs(query),
    });
    return toPage(rows, query.limit, (r) => ({
      id: r.id,
      title: r.title,
      type: r.type,
      category: r.category,
      patient: { karevoId: r.user.karevoId, name: r.user.name },
      uploadedBy: r.uploadedBy,
      issuedDate: r.issuedDate.toISOString().slice(0, 10),
      receivedAt: r.receivedAt.toISOString(),
    }));
  }

  /**
   * A record's attached file. Same rule as reading the record: a live visit,
   * or an active consent covering its category. The download is audited.
   */
  async recordAttachment(me: RequestOrgMember, recordId: string): Promise<DownloadFile> {
    return this.prisma.$transaction(async (tx) => {
      const record = await tx.healthRecord.findUnique({
        where: { id: recordId },
        include: { issuedBy: { select: { id: true, name: true, kind: true } }, uploadedBy: { select: { name: true } }, attachment: true, user: { select: { ...PATIENT_SELECT, deactivatedAt: true } } },
      });
      if (!record?.attachment || record.user.deactivatedAt) throw AppException.notFound('File');
      const { name: orgName } = await tx.organisation.findUniqueOrThrow({ where: { id: me.orgId }, select: { name: true } });

      let source: { via: 'consent' | 'visit'; consentId?: string; visitGrantId?: string } | null = null;
      const visit = await this.activeVisit(tx, me.orgId, record.userId);
      if (visit) source = { via: 'visit', visitGrantId: visit.id };
      else {
        const consents = await tx.consentRequest.findMany({
          where: { orgId: me.orgId, userId: record.userId, status: 'active', expiresAt: { gt: new Date() } },
        });
        const consent = consents.find((c) => {
          const covered = coveredCategories(c.scope);
          return covered === null || covered.includes(record.category);
        });
        if (consent) source = { via: 'consent', consentId: consent.id };
      }
      if (!source) throw noAccess("You need an active consent, or a scan of the patient's visit QR, to open this file.");

      const { attachment, user, ...rest } = record;
      await this.audit(tx, me, orgName, user, [{ ...rest, attachment }], () => source);
      return { fileName: attachment.fileName, mimeType: attachment.mimeType, data: this.crypto.decryptBytes(attachment.dataEnc) };
    });
  }

  // ---------- helpers ----------

  /** The file's real type and size are checked here; the name is cleaned for display. */
  private readAttachment(file: DocumentFile) {
    if (!file.buffer?.length) throw AppException.validation({ file: 'Choose a file to attach.' });
    if (file.buffer.length > MAX_DOCUMENT_BYTES) {
      const message = 'That file is too big. The limit is 4 MB.';
      throw new AppException(HttpStatus.PAYLOAD_TOO_LARGE, ErrorCode.VALIDATION_FAILED, message, { file: message });
    }
    const mimeType = detectDocumentType(file.buffer);
    if (!mimeType) throw AppException.validation({ file: 'Attach a PDF, JPG or PNG file.' });
    return { fileName: cleanFileName(file.originalname), mimeType, size: file.buffer.length, dataEnc: this.crypto.encryptBytes(file.buffer) };
  }

  /** What gets stored, from a template's fields or from free text (D-40). */
  private recordContent(dto: UploadRecordDto, template: RecordTemplate | null, fileName: string | null) {
    if (template) {
      const fields = checkTemplateFields(template, dto.fields);
      return {
        title: dto.title ?? template.name,
        type: template.type,
        category: dto.category ?? template.category,
        summary: dto.summary ?? summariseFields(template, fields),
        details: renderFields(fields),
        templateKey: template.key,
        templateName: template.name,
        fieldsEnc: this.crypto.encrypt(JSON.stringify(fields)),
      };
    }
    if (dto.fields !== undefined) throw AppException.validation({ templateKey: 'Choose the template these fields belong to.' });

    const errors: Record<string, string> = {};
    if (!dto.title) errors.title = 'Add a title.';
    if (!dto.type) errors.type = 'Choose a record type.';
    if (!dto.category) errors.category = 'Choose a category.';
    if (!dto.summary) errors.summary = 'Add a one-line summary.';
    if (!dto.details && !fileName) errors.details = 'Add the details, or attach a file.';
    if (Object.keys(errors).length) throw AppException.validation(errors);
    return {
      title: dto.title!,
      type: dto.type!,
      category: dto.category!,
      summary: dto.summary!,
      details: dto.details ?? `See the attached file: ${fileName}`,
      templateKey: null,
      templateName: null,
      fieldsEnc: null,
    };
  }

  private async findPatient(rawKarevoId: string) {
    const karevoId = rawKarevoId.trim().toUpperCase();
    if (!KAREVO_ID_REGEX.test(karevoId)) {
      throw AppException.validation({ karevoId: KAREVO_ID_MESSAGE });
    }
    const patient = await this.prisma.user.findUnique({ where: { karevoId }, select: { ...PATIENT_SELECT, deactivatedAt: true } });
    if (!patient || patient.deactivatedAt) throw AppException.notFound('Patient');
    return patient;
  }

  private activeVisit(db: PrismaService | Tx, orgId: string, userId: string) {
    return db.visitGrant.findFirst({
      where: { orgId, userId, revokedAt: null, expiresAt: { gt: new Date() } },
      orderBy: { expiresAt: 'desc' },
    });
  }

  private readRecords(tx: Tx, userId: string, categories: ShareCategory[] | null): Promise<RecordWithIssuer[]> {
    return tx.healthRecord.findMany({
      where: { userId, ...(categories ? { category: { in: categories } } : {}) },
      orderBy: [{ receivedAt: 'desc' }, { id: 'desc' }],
      include: {
        issuedBy: { select: { id: true, name: true, kind: true } },
        uploadedBy: { select: { name: true } },
        attachment: { select: ATTACHMENT_META },
      },
    });
  }

  /** One access event per record, plus one entry on each side's activity log. Same transaction as the read. */
  private async audit(
    tx: Tx,
    me: RequestOrgMember,
    orgName: string,
    patient: { id: string; karevoId: string },
    records: RecordWithIssuer[],
    source: (r: RecordWithIssuer) => { via: 'consent' | 'visit'; consentId?: string; visitGrantId?: string },
  ) {
    if (!records.length) return;
    await tx.recordAccessEvent.createMany({
      data: records.map((r) => ({ userId: patient.id, recordId: r.id, orgId: me.orgId, memberId: me.id, ...source(r) })),
    });
    const n = records.length;
    await this.activity.record(patient.id, 'consent', `${orgName} viewed ${n} of your records`, {}, tx);
    await this.activity.recordOrg(me.orgId, me.id, 'Record Viewed', `${n} record${n === 1 ? '' : 's'} for ${patient.karevoId} viewed`, 'viewed', tx);
  }

  private toRecordView(r: RecordWithIssuer): OrgRecordView {
    return {
      id: r.id,
      title: r.title,
      type: r.type,
      category: r.category,
      issuedBy: r.issuedBy,
      issuedDate: r.issuedDate.toISOString().slice(0, 10),
      summary: r.summary,
      details: this.crypto.decrypt(r.detailsEnc),
      notes: r.notesEnc ? this.crypto.decrypt(r.notesEnc) : null,
      recordedBy: r.uploadedBy?.name ?? null,
      receivedAt: r.receivedAt.toISOString(),
      ...toRecordContent(r, this.crypto),
    };
  }

  private toConsentView(c: ConsentWithRefs): OrgConsentView {
    return {
      id: c.id,
      patient: { karevoId: c.user.karevoId, name: c.user.name },
      scope: c.scope,
      purpose: c.purpose,
      // Past its expiry but not yet swept by ExpiryJob: show it as expired.
      status: c.status === 'active' && c.expiresAt && c.expiresAt <= new Date() ? 'expired' : c.status,
      requestedDays: c.requestedDays,
      requestedAt: c.requestedAt.toISOString(),
      requestedBy: c.requestedBy,
      grantedDays: c.grantedDays,
      expiresAt: c.expiresAt ? c.expiresAt.toISOString() : null,
      resolvedAt: c.resolvedAt ? c.resolvedAt.toISOString() : null,
      note: c.note,
    };
  }
}
