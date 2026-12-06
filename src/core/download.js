/**
 * Unduh media/berkas hasil scraping ke disk dengan batas ukuran,
 * penolakan halaman HTML (biasanya halaman error), dan pembersihan
 * file parsial bila gagal. Diadaptasi dari pola `saveMedia` youtube-toolkit.js.
 */
import { open, mkdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';

import { ScrapeError } from './errors.js';

export const DEFAULT_MAX_DOWNLOAD_BYTES = 1024 * 1024 * 1024;

/**
 * @param {string} downloadUrl
 * @param {string} outputPath
 * @param {object} [options]
 * @param {number} [options.maxBytes]
 * @param {number} [options.timeoutMs]
 * @param {Record<string,string>} [options.headers]
 * @param {AbortSignal} [options.signal]
 * @param {typeof fetch} [options.fetchImpl]
 */
export async function downloadToFile(downloadUrl, outputPath, options = {}) {
  const {
    maxBytes = DEFAULT_MAX_DOWNLOAD_BYTES,
    timeoutMs = 120_000,
    headers = {},
    signal,
    fetchImpl = globalThis.fetch,
  } = options;

  if (!Number.isFinite(maxBytes) || maxBytes <= 0) {
    throw new TypeError('maxBytes harus angka positif');
  }

  const response = await fetchImpl(downloadUrl, {
    headers: { accept: 'video/mp4,application/octet-stream;q=0.9,*/*;q=0.5', ...headers },
    signal: signal ?? AbortSignal.timeout(timeoutMs),
  });

  const contentType = (response.headers.get('content-type') || '').toLowerCase();
  if (!response.ok || !response.body || contentType.includes('text/html')) {
    await response.body?.cancel?.();
    throw new ScrapeError(`URL media mengembalikan HTTP ${response.status} (${contentType || 'tanpa content-type'})`, {
      code: 'SCRAPE_BAD_MEDIA',
      status: response.status,
    });
  }

  await mkdir(path.dirname(path.resolve(outputPath)), { recursive: true });

  const file = await open(outputPath, 'wx').catch((error) => {
    if (error.code === 'EEXIST') {
      throw new ScrapeError(`Berkas ${outputPath} sudah ada`, { code: 'SCRAPE_FILE_EXISTS', cause: error });
    }
    throw error;
  });

  let bytesWritten = 0;
  try {
    await pipeline(
      Readable.fromWeb(response.body),
      new Transform({
        transform(chunk, _encoding, callback) {
          bytesWritten += chunk.length;
          if (bytesWritten > maxBytes) {
            callback(new ScrapeError(`Unduhan melebihi batas ${maxBytes} byte`, { code: 'SCRAPE_TOO_LARGE' }));
            return;
          }
          callback(null, chunk);
        },
      }),
      file.createWriteStream(),
      { signal },
    );
  } catch (error) {
    await file.close().catch(() => {});
    await rm(outputPath, { force: true });
    throw error;
  }

  return { path: outputPath, bytes: bytesWritten, content_type: contentType };
}
