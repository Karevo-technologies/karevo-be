import type { Response } from 'express';

export interface DownloadFile {
  fileName: string;
  /** Read from the file's own bytes when it was uploaded, never from the uploader */
  mimeType: string;
  data: Buffer;
}

/**
 * Sends a decrypted file. It is always a download, never rendered as a page
 * from our origin, never sniffed as another type, and never cached.
 */
export function sendFile(res: Response, file: DownloadFile) {
  const ascii = file.fileName.replace(/[^\x20-\x7E]/g, '_').replace(/["\\]/g, '');
  res.set({
    'Content-Type': file.mimeType,
    'Content-Length': String(file.data.length),
    'Content-Disposition': `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(file.fileName)}`,
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "default-src 'none'; sandbox",
    'Cache-Control': 'no-store',
  });
  res.end(file.data);
}
