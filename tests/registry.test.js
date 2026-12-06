import assert from 'node:assert/strict';
import { mkdtemp, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { loadScrapers, findScraper, validateScraper } from '../src/core/registry.js';

test('loadScrapers memuat scraper bawaan', async () => {
  const scrapers = await loadScrapers();
  assert.ok(scrapers.length >= 1, 'minimal satu scraper harus ada');

  for (const scraper of scrapers) {
    assert.equal(typeof scraper.name, 'string');
    assert.ok(['web', 'android'].includes(scraper.kind), `kind tidak valid: ${scraper.kind}`);
    assert.equal(typeof scraper.run, 'function');
  }

  const web = scrapers.filter((scraper) => scraper.kind === 'web');
  const android = scrapers.filter((scraper) => scraper.kind === 'android');
  assert.ok(web.length >= 1, 'butuh contoh scraper web');
  assert.ok(android.length >= 1, 'butuh contoh scraper android');
});

test('loadScrapers mengembalikan array kosong untuk folder tidak ada', async () => {
  const scrapers = await loadScrapers({ dir: path.join(os.tmpdir(), 'scrape-agent-tidak-ada') });
  assert.deepEqual(scrapers, []);
});

test('validateScraper menolak definisi tidak lengkap', () => {
  assert.throws(() => validateScraper({ kind: 'web', target: 'x', run: () => {} }), /name/);
  assert.throws(() => validateScraper({ name: 'a', kind: 'ftp', target: 'x', run: () => {} }), /kind/);
  assert.throws(() => validateScraper({ name: 'a', kind: 'web', run: () => {} }), /target/);
  assert.throws(() => validateScraper({ name: 'a', kind: 'web', target: 'x' }), /run/);
});

test('findScraper mencocokkan nama persis lalu sebagian', () => {
  const scrapers = [{ name: 'example-com' }, { name: 'android-settings' }];
  assert.equal(findScraper(scrapers, 'example-com').name, 'example-com');
  assert.equal(findScraper(scrapers, 'ANDROID').name, 'android-settings');
  assert.equal(findScraper(scrapers, 'tidak-ada'), undefined);
});

test('loadScrapers melempar error untuk file scraper rusak', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'scrape-agent-'));
  await writeFile(path.join(dir, 'rusak.js'), 'export default { name: "x" };\n', 'utf8');
  await assert.rejects(() => loadScrapers({ dir }), /kind/);
});
