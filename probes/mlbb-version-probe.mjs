// Probe versi klien MLBB: apakah zone Moonton menerima guest login
// untuk GAME_VERSION kandidat, atau tetap menolak (kode 3600)?
// Target contoh dari user: roleId 8961254, zoneId 2201.
// Exit 0 selalu; hasil dibaca dari log.
import { readFile, writeFile, mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const VERSIONS = ['2.2.38.1258.3', '2.2.38.1258.4', '2.2.38.1258.1', '2.2.23.1235.1'];
const TARGET = '8961254 (2201)';
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const here = dirname(fileURLToPath(import.meta.url));
const source = await readFile(join(here, 'mlbb.mjs'), 'utf8');
if (!source.includes("const GAME_VERSION = '2.2.23.1235.1';")) {
  console.log('PROBE_RUSAK: string GAME_VERSION asli tidak ditemukan di probes/mlbb.mjs');
  process.exit(1);
}
const dir = await mkdtemp(join(tmpdir(), 'mlbb-probe-'));

for (const [index, version] of VERSIONS.entries()) {
  if (index > 0) await sleep(3000);
  const started = Date.now();
  try {
    const file = join(dir, `mlbb-${version.replaceAll('.', '-')}.mjs`);
    await writeFile(file, source.replace(
      "const GAME_VERSION = '2.2.23.1235.1';",
      `const GAME_VERSION = '${version}';`,
    ));
    const mod = await import(pathToFileURL(file).href);
    const result = await Promise.race([
      mod.stalk(TARGET, { timeout: 15000 }),
      sleep(60000).then(() => { throw new Error('probe timeout 60s'); }),
    ]);
    const elapsed = Date.now() - started;
    if (result.profile || result.stats) {
      const name = result.profile?.name ?? result.stats?.name ?? '(tanpa nama)';
      const rank = result.profile?.rank?.fullName ?? result.profile?.rankName
        ?? result.stats?.profile?.rank?.fullName ?? '(rank tidak terbaca)';
      console.log(`VERSI ${version}: OK (${elapsed}ms) nama=${JSON.stringify(name)} rank=${JSON.stringify(rank)} errors=${JSON.stringify(result.errors)}`);
    } else {
      console.log(`VERSI ${version}: GAGAL (${elapsed}ms) errors=${JSON.stringify(result.errors)}`);
    }
  } catch (error) {
    console.log(`VERSI ${version}: ERROR (${Date.now() - started}ms) code=${error.code ?? '-'} message=${JSON.stringify(error.message)}`);
  }
}
console.log('PROBE_SELESAI');
