/**
 * Helper scraping aplikasi Android lewat adb (emulator / device fisik).
 * Semua fungsi memakai `adb` dari PATH; di CI emulator sudah boot sebelum agent jalan.
 */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const run = promisify(execFile);

const DEFAULT_TIMEOUT_MS = 30_000;

/** @param {object} [options] */
export async function adb(args = [], options = {}) {
  const { serial, timeoutMs = DEFAULT_TIMEOUT_MS, binary = 'adb' } = options;
  const fullArgs = serial ? ['-s', serial, ...args] : args;
  const { stdout, stderr } = await run(binary, fullArgs, {
    timeout: timeoutMs,
    maxBuffer: 32 * 1024 * 1024,
  });
  return { stdout, stderr };
}

/** @param {object} [options] */
export async function devices(options = {}) {
  const { stdout } = await adb(['devices', '-l'], options);
  return stdout
    .split('\n')
    .slice(1)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const [serial, state, ...rest] = line.split(/\s+/);
      const meta = {};
      for (const part of rest) {
        const idx = part.indexOf(':');
        if (idx > 0) meta[part.slice(0, idx)] = part.slice(idx + 1);
      }
      return { serial, state, model: meta.model ?? null, device: meta.device ?? null };
    });
}

/** @param {string} packageId */
export async function launchApp(packageId, options = {}) {
  const { stdout } = await adb(['shell', 'monkey', '-p', packageId, '-c', 'android.intent.category.LAUNCHER', '1'], options);
  if (/No activities found|monkey aborted/i.test(stdout)) {
    throw new Error(`Package ${packageId} tidak punya launcher activity`);
  }
  return stdout.trim();
}

/** Ambil hierarchy UI (XML) dari layar aktif. */
export async function uiDump(options = {}) {
  await adb(['shell', 'uiautomator', 'dump', '/sdcard/window_dump.xml'], options);
  const { stdout } = await adb(['shell', 'cat', '/sdcard/window_dump.xml'], options);
  return stdout;
}

/**
 * Ambil semua node teks dari dump XML tanpa parser XML berat.
 * @param {string} xml
 */
export function extractTexts(xml) {
  if (typeof xml !== 'string' || xml.length === 0) return [];
  const seen = new Set();
  const result = [];
  const attrPattern = /(?:text|content-desc|resource-id)="([^"]+)"/g;
  let match;
  while ((match = attrPattern.exec(xml)) !== null) {
    const value = match[1].trim();
    if (!value || seen.has(value)) continue;
    seen.add(value);
    result.push(value);
  }
  return result;
}

/** Screenshot PNG sebagai Buffer. */
export async function screenshot(options = {}) {
  const { serial, timeoutMs = DEFAULT_TIMEOUT_MS, binary = 'adb' } = options;
  const args = serial ? ['-s', serial, 'exec-out', 'screencap', '-p'] : ['exec-out', 'screencap', '-p'];
  return new Promise((resolve, reject) => {
    import('node:child_process').then(({ spawn }) => {
      const child = spawn(binary, args, { timeout: timeoutMs });
      const chunks = [];
      const errors = [];
      child.stdout.on('data', (chunk) => chunks.push(chunk));
      child.stderr.on('data', (chunk) => errors.push(chunk));
      child.on('error', reject);
      child.on('close', (code) => {
        if (code !== 0) {
          reject(new Error(`screencap gagal (${code}): ${Buffer.concat(errors).toString('utf8').trim()}`));
          return;
        }
        resolve(Buffer.concat(chunks));
      });
    }, reject);
  });
}

export async function tap(x, y, options = {}) {
  return adb(['shell', 'input', 'tap', String(x), String(y)], options);
}

export async function swipe(x1, y1, x2, y2, durationMs = 300, options = {}) {
  return adb(['shell', 'input', 'swipe', String(x1), String(y1), String(x2), String(y2), String(durationMs)], options);
}

export async function back(options = {}) {
  return adb(['shell', 'input', 'keyevent', '4'], options);
}
