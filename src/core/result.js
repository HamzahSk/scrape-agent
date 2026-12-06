/**
 * Envelope hasil scraper, seragam untuk semua target:
 *
 *   { status, success, message, source, result }
 *
 * Bentuk ini mengikuti pola youtube-toolkit.js supaya output CLI/CI bisa
 * dikonsumsi langsung tanpa normalisasi.
 */

/**
 * @param {object} input
 * @param {string} input.source
 * @param {unknown} input.result
 * @param {string} [input.message]
 * @param {number} [input.status]
 */
export function scrapeResult({ source, result, message = 'OK', status = 200 }) {
  return { status, success: true, message, source, result };
}

/**
 * Ubah error apa pun jadi envelope gagal (dipakai CLI saat mode --all).
 *
 * @param {unknown} error
 * @param {string} source
 */
export function scrapeFailure(error, source) {
  const payload = /** @type {{ code?: string, status?: number|null, message?: string }} */ (error ?? {});
  return {
    status: payload.status ?? 500,
    success: false,
    message: payload.message ?? String(error),
    source,
    code: payload.code ?? 'SCRAPE_FAILED',
    result: null,
  };
}

/** @param {unknown} value */
export function isScrapeResult(value) {
  return Boolean(value) && typeof value === 'object' && 'success' in value && 'source' in value && 'result' in value;
}
