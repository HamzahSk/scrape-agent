/**
 * Contoh scraper web paling sederhana (HTML statis, tanpa browser).
 * Referensi pola lengkap ada di src/sites/youtube-toolkit.js.
 */
import * as cheerio from 'cheerio';

import { scrapeResult } from '../core/result.js';
import { ScrapeError } from '../core/errors.js';

export default {
  name: 'example-com',
  kind: 'web',
  target: 'https://example.com',
  /**
   * @param {{ fetchTarget: Function }} ctx
   */
  async run({ fetchTarget }) {
    const { status, body } = await fetchTarget(this.target, { as: 'text' });
    const $ = cheerio.load(body);
    const title = $('h1').first().text().trim() || $('title').first().text().trim();

    if (!title) {
      throw new ScrapeError('Halaman tidak punya <h1>/<title>, struktur mungkin berubah', { code: 'SCRAPE_EMPTY_RESULT' });
    }

    return scrapeResult({
      source: 'example-com',
      message: 'Metadata halaman berhasil diambil',
      status,
      result: {
        url: this.target,
        title,
        heading: $('h1').first().text().trim() || null,
        paragraphs: $('p')
          .map((_, el) => $(el).text().trim())
          .get()
          .filter(Boolean),
      },
    });
  },
};
