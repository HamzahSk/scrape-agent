#!/usr/bin/env node
/**
 * Lint ringan tanpa dependency: cek sintaks semua file JS + larangan umum
 * (trailing whitespace, karakter tab, CRLF, statement debug).
 */
import { readdir, readFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import path from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);
const ROOT = process.cwd();
const SKIP_DIRS = new Set(['node_modules', '.git', 'out', 'output', 'coverage', 'dist', 'build', 'dump', 'screens']);
const EXT = /\.(m?js|cjs)$/;

async function walk(dir, files = []) {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (entry.name.startsWith('.') && entry.name !== '.github') continue;
    if (SKIP_DIRS.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) await walk(full, files);
    else if (EXT.test(entry.name)) files.push(full);
  }
  return files;
}

const problems = [];
const files = await walk(ROOT);

for (const file of files) {
  const rel = path.relative(ROOT, file);
  try {
    await run(process.execPath, ['--check', file]);
  } catch (error) {
    problems.push(`${rel}: sintaks error\n${(error.stderr || error.message).trim()}`);
  }

  const content = await readFile(file, 'utf8');
  content.split('\n').forEach((line, index) => {
    const lineNo = index + 1;
    if (/[ \t]+$/.test(line)) problems.push(`${rel}:${lineNo}: trailing whitespace`);
    if (line.includes('\t')) problems.push(`${rel}:${lineNo}: karakter tab`);
    if (line.includes('\r')) problems.push(`${rel}:${lineNo}: CRLF`);
    if (/\bdebugger\s*;/.test(line)) problems.push(`${rel}:${lineNo}: statement debug`);
  });
}

if (problems.length > 0) {
  process.stderr.write(`Lint gagal (${problems.length} masalah):\n${problems.join('\n')}\n`);
  process.exit(1);
}

process.stdout.write(`Lint OK: ${files.length} file JS bersih.\n`);
