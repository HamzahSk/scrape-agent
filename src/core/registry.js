/**
 * Registry scraper: setiap file di src/sites/ mengekspor default object:
 *
 *   export default {
 *     name: 'example-com',
 *     kind: 'web' | 'android',
 *     target: 'https://example.com',      // URL atau package id
 *     run: async (ctx) => ({ ...data }),  // ctx: { fetchTarget, withBrowser, adb helpers }
 *   }
 */
import { readdir } from 'node:fs/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';

const SITES_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'sites');

/**
 * @param {object} [options]
 * @param {string} [options.dir]
 */
export async function loadScrapers(options = {}) {
  const dir = options.dir ?? SITES_DIR;
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }

  const files = entries
    .filter((entry) => entry.isFile() && /\.(m?js)$/.test(entry.name) && !entry.name.startsWith('_'))
    .map((entry) => entry.name)
    .sort();

  const scrapers = [];
  for (const file of files) {
    const mod = await import(pathToFileURL(path.join(dir, file)).href);
    const scraper = mod.default ?? mod.scraper;
    if (!scraper || typeof scraper !== 'object' || !scraper.name) {
      throw new Error(`Scraper ${file} harus mengekspor default { name, kind, target, run }`);
    }
    validateScraper(scraper, file);
    scrapers.push({ ...scraper, file });
  }
  return scrapers;
}

/**
 * @param {object} scraper
 * @param {string} [source]
 */
export function validateScraper(scraper, source = 'scraper') {
  if (typeof scraper.name !== 'string' || !scraper.name.trim()) {
    throw new Error(`${source}: properti "name" wajib berupa string`);
  }
  if (!['web', 'android'].includes(scraper.kind)) {
    throw new Error(`${source}: "kind" harus "web" atau "android"`);
  }
  if (typeof scraper.target !== 'string' || !scraper.target.trim()) {
    throw new Error(`${source}: properti "target" wajib berupa string`);
  }
  if (typeof scraper.run !== 'function') {
    throw new Error(`${source}: properti "run" wajib berupa function`);
  }
  return scraper;
}

/**
 * @param {Array<{name: string}>} scrapers
 * @param {string} name
 */
export function findScraper(scrapers, name) {
  const wanted = String(name ?? '').trim().toLowerCase();
  return (
    scrapers.find((scraper) => scraper.name.toLowerCase() === wanted) ??
    scrapers.find((scraper) => scraper.name.toLowerCase().includes(wanted))
  );
}

export { SITES_DIR };
