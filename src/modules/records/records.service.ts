import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { RequestUser } from '../../common/auth/request-user';
import { AppException } from '../../common/errors/app.exception';
import { Page, pageArgs, toPage } from '../../common/pagination/pagination';
import { CryptoService } from '../../crypto/crypto.service';
import { PrismaService } from '../../prisma/prisma.service';
import { DownloadFile } from '../../common/http/send-file';
import { ListRecordsQueryDto, RecordDetailView, RecordView } from './dto/records.dto';
import { ATTACHMENT_META, toRecordContent } from './record-content';

@Injectable()
export class RecordsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly crypto: CryptoService,
  ) {}

  async list(me: RequestUser, query: ListRecordsQueryDto): Promise<Page<RecordView>> {
    const where: Prisma.HealthRecordWhereInput = {
      userId: me.id,
      ...(query.type ? { type: query.type } : {}),
      ...(query.q
        ? {
            OR: [
              { type: { contains: query.q, mode: 'insensitive' } },
              { summary: { contains: query.q, mode: 'insensitive' } },
              { issuedBy: { name: { contains: query.q, mode: 'insensitive' } } },
            ],
          }
        : {}),
    };

    const rows = await this.prisma.healthRecord.findMany({
      where,
      orderBy: [{ receivedAt: 'desc' }, { id: 'desc' }],
      include: { issuedBy: { select: { id: true, name: true } } },
      ...pageArgs(query),
    });

    return toPage(rows, query.limit, (r) => ({
      id: r.id,
      type: r.type,
      category: r.category,
      issuedBy: r.issuedBy,
      issuedDate: r.issuedDate.toISOString().slice(0, 10),
      summary: r.summary,
      receivedAt: r.receivedAt.toISOString(),
    }));
  }

  async get(me: RequestUser, id: string): Promise<RecordDetailView> {
    const record = await this.prisma.healthRecord.findFirst({
      where: { id, userId: me.id },
      include: {
        issuedBy: { select: { id: true, name: true, kind: true } },
        uploadedBy: { select: { name: true } },
        attachment: { select: ATTACHMENT_META },
      },
    });
    if (!record) throw AppException.notFound('Record');

    return {
      id: record.id,
      type: record.type,
      category: record.category,
      issuedBy: record.issuedBy,
      issuedDate: record.issuedDate.toISOString().slice(0, 10),
      summary: record.summary,
      details: this.crypto.decrypt(record.detailsEnc),
      title: record.title,
      recordedBy: record.uploadedBy?.name ?? null,
      receivedAt: record.receivedAt.toISOString(),
      ...toRecordContent(record, this.crypto),
    };
  }

  /** The file an organisation attached to one of your records. */
  async attachment(me: RequestUser, id: string): Promise<DownloadFile> {
    const file = await this.prisma.recordAttachment.findFirst({ where: { recordId: id, record: { userId: me.id } } });
    if (!file) throw AppException.notFound('File');
    return { fileName: file.fileName, mimeType: file.mimeType, data: this.crypto.decryptBytes(file.dataEnc) };
  }
}
