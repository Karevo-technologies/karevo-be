import { CryptoService } from '../../crypto/crypto.service';
import { parseStoredFields, RecordFieldValue } from './record-templates';

/** Everything about an attached file except its bytes, so lists never load files. */
export const ATTACHMENT_META = { fileName: true, mimeType: true, size: true } as const;

export interface RecordAttachmentView {
  name: string;
  mimeType: string;
  size: number;
}

/** The parts of a record shown as a formatted document (D-40). */
export interface RecordContentView {
  /** The template it was filled from, or null for a free-text or file-only record */
  template: { key: string; name: string } | null;
  /** Filled fields in template order, grouped by `section`; null without a template */
  fields: RecordFieldValue[] | null;
  attachment: RecordAttachmentView | null;
}

interface StoredContent {
  templateKey: string | null;
  templateName: string | null;
  fieldsEnc: string | null;
  attachment?: { fileName: string; mimeType: string; size: number } | null;
}

export function toRecordContent(r: StoredContent, crypto: CryptoService): RecordContentView {
  return {
    template: r.templateKey ? { key: r.templateKey, name: r.templateName ?? r.templateKey } : null,
    fields: r.fieldsEnc ? parseStoredFields(crypto.decrypt(r.fieldsEnc)) : null,
    attachment: r.attachment ? { name: r.attachment.fileName, mimeType: r.attachment.mimeType, size: r.attachment.size } : null,
  };
}
