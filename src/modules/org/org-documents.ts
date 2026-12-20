import { OrgDocumentType, OrgKind } from '@prisma/client';
import { OrgDocumentView } from './dto/org.dto';

/** Largest document accepted, in bytes. The dashboard shrinks big photos before sending them. */
export const MAX_DOCUMENT_BYTES = 4 * 1024 * 1024;

/** Kinds of organisation that need a licence from a health or insurance regulator to operate. */
const LICENSED_KINDS: OrgKind[] = ['hospital', 'clinic', 'lab', 'pharmacy', 'insurer'];

const ALL_TYPES = Object.values(OrgDocumentType);

/** Documents an organisation must upload before Karevo can check it (D-36). */
export function requiredDocuments(kind: OrgKind): OrgDocumentType[] {
  return ALL_TYPES.filter((t) => t !== 'licence' || LICENSED_KINDS.includes(kind));
}

export function missingDocuments(kind: OrgKind, uploaded: { type: OrgDocumentType }[]): OrgDocumentType[] {
  const have = new Set(uploaded.map((d) => d.type));
  return requiredDocuments(kind).filter((t) => !have.has(t));
}

/** Everything about a document except its contents, so lists never load the files. */
export const DOCUMENT_META = { id: true, type: true, fileName: true, mimeType: true, size: true, uploadedAt: true } as const;

type DocumentMeta = { type: OrgDocumentType; fileName: string; mimeType: string; size: number; uploadedAt: Date };

/** One entry per document type, uploaded or not. */
export function toDocumentViews(kind: OrgKind, uploaded: DocumentMeta[]): OrgDocumentView[] {
  const required = requiredDocuments(kind);
  return ALL_TYPES.map((type) => {
    const doc = uploaded.find((d) => d.type === type);
    return {
      type,
      required: required.includes(type),
      file: doc
        ? { name: doc.fileName, mimeType: doc.mimeType, size: doc.size, uploadedAt: doc.uploadedAt.toISOString() }
        : null,
    };
  });
}

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/**
 * The file's real type, read from its first bytes. The name and Content-Type
 * come from the uploader, so neither is trusted. Null when it isn't allowed.
 */
export function detectDocumentType(data: Buffer): string | null {
  if (data.subarray(0, 5).toString('latin1') === '%PDF-') return 'application/pdf';
  if (data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return 'image/jpeg';
  if (data.subarray(0, 8).equals(PNG)) return 'image/png';
  return null;
}

/** A display name with no path, control characters or markup. */
export function cleanFileName(name: string): string {
  // Browsers send UTF-8 names, which the multipart parser reads as latin1.
  const decoded = Buffer.from(name, 'latin1').toString('utf8');
  const base = (decoded.includes('\uFFFD') ? name : decoded).split(/[\\/]/).pop() ?? '';
  return base.replace(/[\p{Cc}\p{Cf}<>"]/gu, '').trim().slice(-120) || 'document';
}
