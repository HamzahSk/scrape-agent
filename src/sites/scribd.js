/**
 * Adapter registry untuk toolkit publik Scribd.
 *
 * Input URL dokumen  -> metadata + preview publik.
 * Input kata kunci   -> pencarian dokumen publik.
 * --download         -> unduh hanya jika halaman menyediakan URL berkas langsung
 *                       atau SCRIBD_DOWNLOAD_URL diberikan secara eksplisit.
 */
import {
  ScribdError,
  downloadScribdDocument,
  parseScribdDocumentUrl,
  readScribdDocument,
  searchScribd,
} from '../../scrapers/scribd-toolkit.js';

function isDocumentUrl(value) {
  try {
    parseScribdDocumentUrl(value);
    return true;
  } catch {
    return false;
  }
}

export default {
  name: 'scribd',
  kind: 'web',
  target: 'https://www.scribd.com/',
  /**
   * @param {{ input?: string, downloadPath?: string, fetchImpl?: typeof fetch, options?: Record<string, any> }} ctx
   */
  async run(ctx) {
    const input = ctx.input ?? ctx.options?.input ?? ctx.options?.query;
    if (!input) {
      throw new ScribdError(
        'Sertakan URL dokumen atau kata kunci: node src/index.js scribd --input <url|query>',
        { code: 'SCRIBD_BAD_INPUT', status: 400 },
      );
    }

    const action = ctx.options?.action;
    const common = {
      fetchImpl: ctx.fetchImpl,
      timeoutMs: ctx.options?.timeout ? Number(ctx.options.timeout) : undefined,
      maxPreviewChars: ctx.options?.previewChars ? Number(ctx.options.previewChars) : undefined,
      cookie: process.env.SCRIBD_COOKIE || undefined,
    };

    if (action === 'search' || (!action && !isDocumentUrl(input))) {
      return searchScribd(input, {
        ...common,
        limit: ctx.options?.limit,
        page: ctx.options?.page,
      });
    }

    if (action && !['read', 'metadata', 'download'].includes(action)) {
      throw new ScribdError('--action harus search, read, metadata, atau download', {
        code: 'SCRIBD_BAD_INPUT',
        status: 400,
      });
    }

    if (ctx.downloadPath || action === 'download') {
      if (!ctx.downloadPath) {
        throw new ScribdError('Mode download membutuhkan --download <file>', {
          code: 'SCRIBD_BAD_INPUT',
          status: 400,
        });
      }
      return downloadScribdDocument(input, ctx.downloadPath, {
        ...common,
        downloadUrl: process.env.SCRIBD_DOWNLOAD_URL || undefined,
      });
    }

    return readScribdDocument(input, common);
  },
};
