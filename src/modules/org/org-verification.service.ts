import { HttpStatus, Injectable } from '@nestjs/common';
import { OrgDocumentType, Prisma } from '@prisma/client';
import { ActivityService } from '../../activity/activity.service';
import { AppException } from '../../common/errors/app.exception';
import { ErrorCode } from '../../common/errors/error-codes';
import { CryptoService } from '../../crypto/crypto.service';
import { PrismaService } from '../../prisma/prisma.service';
import { OrgVerificationView } from './dto/org.dto';
import { RequestOrgMember } from './org-context';
import {
  cleanFileName,
  detectDocumentType,
  DOCUMENT_META,
  MAX_DOCUMENT_BYTES,
  missingDocuments,
  toDocumentViews,
} from './org-documents';

/** Sending a 4 MB file to the database can outlast the default 15 seconds on a slow link. Only this organisation's row is held. */
const UPLOAD_TIMEOUT_MS = 60_000;

/** The parts of multer's file this service reads. */
export interface DocumentFile {
  originalname: string;
  buffer: Buffer;
}

/**
 * Documents an organisation uploads so Karevo can check it is real (D-36).
 * They can change only while the organisation is pending and hasn't submitted
 * them, so what an admin reviews is what they approve.
 */
@Injectable()
export class OrgVerificationService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly crypto: CryptoService,
    private readonly activity: ActivityService,
  ) {}

  async get(me: RequestOrgMember): Promise<OrgVerificationView> {
    const org = await this.prisma.organisation.findUnique({
      where: { id: me.orgId },
      include: { documents: { select: DOCUMENT_META } },
    });
    if (!org) throw AppException.notFound('Organisation');
    return {
      status: org.status,
      submittedAt: org.submittedAt?.toISOString() ?? null,
      reviewMessage: org.reviewMessage,
      documents: toDocumentViews(org.kind, org.documents),
    };
  }

  async upload(me: RequestOrgMember, type: OrgDocumentType, file: DocumentFile | undefined): Promise<OrgVerificationView> {
    if (!file?.buffer.length) throw AppException.validation({ file: 'Choose a file to upload.' });
    if (file.buffer.length > MAX_DOCUMENT_BYTES) {
      const message = 'That file is too big. The limit is 4 MB.';
      throw new AppException(HttpStatus.PAYLOAD_TOO_LARGE, ErrorCode.VALIDATION_FAILED, message, { file: message });
    }
    const mimeType = detectDocumentType(file.buffer);
    if (!mimeType) throw AppException.validation({ file: 'Upload a PDF, JPG or PNG file.' });

    const data = {
      fileName: cleanFileName(file.originalname),
      mimeType,
      size: file.buffer.length,
      dataEnc: this.crypto.encryptBytes(file.buffer),
      uploadedById: me.id,
      uploadedAt: new Date(),
    };
    await this.prisma.$transaction(async (tx) => {
      await this.lockEditable(tx, me.orgId);
      await tx.orgDocument.upsert({
        where: { orgId_type: { orgId: me.orgId, type } },
        create: { orgId: me.orgId, type, ...data },
        update: data,
        select: { id: true },
      });
    }, { timeout: UPLOAD_TIMEOUT_MS });
    return this.get(me);
  }

  async remove(me: RequestOrgMember, type: OrgDocumentType): Promise<OrgVerificationView> {
    await this.prisma.$transaction(async (tx) => {
      await this.lockEditable(tx, me.orgId);
      await tx.orgDocument.deleteMany({ where: { orgId: me.orgId, type } });
    });
    return this.get(me);
  }

  /** Puts the organisation in Karevo's review queue and locks its documents and registered details. */
  async submit(me: RequestOrgMember): Promise<OrgVerificationView> {
    await this.prisma.$transaction(async (tx) => {
      await this.lockEditable(tx, me.orgId);
      const org = await tx.organisation.findUniqueOrThrow({
        where: { id: me.orgId },
        include: { documents: { select: { type: true } } },
      });
      if (missingDocuments(org.kind, org.documents).length) {
        throw AppException.validation({ documents: 'Upload every required document before you submit.' });
      }
      if (!org.phone || !org.authorisedPerson) {
        throw AppException.validation({
          profile: "Add your organisation's phone number and authorised person in Settings before you submit.",
        });
      }
      await tx.organisation.update({ where: { id: me.orgId }, data: { submittedAt: new Date(), reviewMessage: null } });
      await this.activity.recordOrg(me.orgId, me.id, 'Documents Submitted', 'Verification documents were sent to Karevo', 'pending', tx);
    });
    return this.get(me);
  }

  /** Refuses unless documents can still change, and holds the row so a submit and an upload can't overlap. */
  private async lockEditable(tx: Prisma.TransactionClient, orgId: string) {
    const { count } = await tx.organisation.updateMany({
      where: { id: orgId, status: 'pending', submittedAt: null },
      data: { updatedAt: new Date() },
    });
    if (count !== 1) throw AppException.conflict("Your documents are with Karevo, so they can't be changed now.");
  }
}
