#!/usr/bin/env node
// Ambil token free-pi dari kredensial CLI di terminal, lalu simpan sebagai
// GitHub Actions secret (default: FREEPI_TOKEN).
//
// Token tidak pernah dicetak dan tidak pernah masuk ke argv proses: nilainya
// dikirim ke `gh secret set` lewat stdin.
//
// Pemakaian:
//   node .github/free-pi/upload-token.mjs
//   node .github/free-pi/upload-token.mjs --repo owner/name
//   node .github/free-pi/upload-token.mjs --config-dir ~/.free-pi/agent
//   node .github/free-pi/upload-token.mjs --token-file /tmp/freepi-token
//   node .github/free-pi/upload-token.mjs --dry-run
//
// Urutan sumber token:
//   1. --token-file <path>
//   2. env FREEPI_TOKEN
//   3. <config-dir>/credentials.json (default ~/.free-pi/agent)
//
// Struktur credentials.json free-pi bisa berbeda antar versi CLI, jadi script
// mencari nilai mirip token (JWT 3 bagian) di seluruh dokumen JSON dan memilih
// yang paling relevan: lebih dulu yang berada di cabang "free-pi".

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

const DEFAULT_SECRET = "FREEPI_TOKEN";
const DEFAULT_CONFIG_DIR = path.join(os.homedir(), ".free-pi", "agent");

function fail(message) {
  console.error(`error: ${message}`);
  process.exit(1);
}

function parseArgs(argv) {
  const args = {
    repo: process.env.GITHUB_REPOSITORY || "",
    secret: DEFAULT_SECRET,
    configDir: process.env.FREEPI_CONFIG_DIR || DEFAULT_CONFIG_DIR,
    tokenFile: "",
    dryRun: false,
    verify: true,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = () => {
      const value = argv[++i];
      if (!value) fail(`${arg} membutuhkan nilai`);
      return value;
    };

    switch (arg) {
      case "--repo":
        args.repo = next();
        break;
      case "--secret":
        args.secret = next();
        break;
      case "--config-dir":
        args.configDir = next();
        break;
      case "--token-file":
        args.tokenFile = next();
        break;
      case "--dry-run":
        args.dryRun = true;
        break;
      case "--no-verify":
        args.verify = false;
        break;
      case "-h":
      case "--help":
        console.log(
          [
            "Pemakaian: node .github/free-pi/upload-token.mjs [opsi]",
            "",
            "  --repo <owner/name>   Repo tujuan (default: GITHUB_REPOSITORY / gh repo view)",
            "  --secret <name>       Nama secret (default: FREEPI_TOKEN)",
            "  --config-dir <path>   Folder kredensial free-pi (default: ~/.free-pi/agent)",
            "  --token-file <path>   Baca token dari file (hindari argumen/argv)",
            "  --dry-run             Cek token & repo tanpa mengunggah",
            "  --no-verify           Lewati pengecekan daftar secret setelah upload",
            "  -h, --help            Tampilkan bantuan",
          ].join("\n"),
        );
        process.exit(0);
        break;
      default:
        fail(`opsi tidak dikenal: ${arg} (pakai --help)`);
    }
  }

  if (!args.secret.trim()) fail("--secret tidak boleh kosong");
  return args;
}

function readJson(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch (err) {
    return { __error: err instanceof Error ? err.message : String(err) };
  }
}

const TOKEN_KEY = /(auth.?token|access.?token|api.?key|jwt|token|key|secret)$/i;

function looksLikeToken(value) {
  if (typeof value !== "string") return false;
  const trimmed = value.trim();
  if (trimmed.length < 20) return false;
  if (/\s/.test(trimmed)) return false;
  return trimmed.split(".").length === 3 || /^[A-Za-z0-9_\-+/=.]{20,}$/.test(trimmed);
}

// Kumpulkan semua kandidat token beserta "jejak"-nya, lalu urutkan: cabang
// free-pi dulu, kunci yang mirip token dulu, JWT (punya exp) dulu.
function collectTokens(node, trail = [], out = []) {
  if (node === null || typeof node !== "object") return out;
  for (const [key, value] of Object.entries(node)) {
    const nextTrail = [...trail, key];
    if (looksLikeToken(value) && TOKEN_KEY.test(key)) {
      out.push({ token: value.trim(), trail: nextTrail.join(".") });
    } else if (typeof value === "object") {
      collectTokens(value, nextTrail, out);
    }
  }
  return out;
}

function score(candidate) {
  let value = 0;
  if (/free-?pi/i.test(candidate.trail)) value += 4;
  if (/auth.?token|access.?token|jwt/i.test(candidate.trail)) value += 2;
  if (/token/i.test(candidate.trail)) value += 1;
  if (jwtExpiry(candidate.token) !== undefined) value += 3;
  return value;
}

function tokenFromCredentials(configDir) {
  if (!path.isAbsolute(configDir)) {
    fail(`config dir harus path absolut, dapat: ${configDir}`);
  }

  const credentialsPath = path.join(configDir, "credentials.json");
  if (!fs.existsSync(credentialsPath)) {
    fail(
      `credentials.json tidak ditemukan di ${credentialsPath}. ` +
        "Jalankan `npx -y free-pi-cli@latest` lalu sign in dulu, atau set FREEPI_CONFIG_DIR ke folder yang benar.",
    );
  }

  const data = readJson(credentialsPath);
  if (data.__error) fail(`tidak bisa membaca ${credentialsPath}: ${data.__error}`);

  const candidates = collectTokens(data).sort((a, b) => score(b) - score(a));
  if (candidates.length === 0) {
    fail(
      `Tidak ada token yang bisa dibaca di ${credentialsPath}. ` +
        "Sign in ulang dengan `npx -y free-pi-cli@latest`, atau pakai --token-file.",
    );
  }

  const handle =
    data.handle ||
    data.user?.handle ||
    data.account?.handle ||
    data["free-pi"]?.handle ||
    data["free-pi"]?.user?.handle ||
    "";

  return { token: candidates[0].token, source: `${credentialsPath} (${candidates[0].trail})`, handle };
}

function resolveToken(args) {
  if (args.tokenFile) {
    if (!fs.existsSync(args.tokenFile)) fail(`token file tidak ditemukan: ${args.tokenFile}`);
    const token = fs.readFileSync(args.tokenFile, "utf8").trim();
    if (!token) fail(`token file kosong: ${args.tokenFile}`);
    return { token, source: args.tokenFile };
  }

  const envToken = (process.env.FREEPI_TOKEN || "").trim();
  if (envToken) {
    return { token: envToken, source: "env FREEPI_TOKEN" };
  }

  return tokenFromCredentials(args.configDir);
}

// Token free-pi adalah JWT; read "exp" tanpa verifikasi (API yang berwenang).
function jwtExpiry(token) {
  const parts = token.split(".");
  if (parts.length !== 3) return undefined;
  try {
    const payload = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
    return typeof payload.exp === "number" ? payload.exp : undefined;
  } catch {
    return undefined;
  }
}

function describeExpiry(token) {
  const exp = jwtExpiry(token);
  if (!exp) return "masa berlaku: tidak diketahui (tanpa klaim exp)";

  const daysLeft = (exp * 1000 - Date.now()) / 86400000;
  if (daysLeft <= 0) {
    return `masa berlaku: SUDAH KEDALUWARSA ${Math.abs(daysLeft).toFixed(1)} hari lalu`;
  }
  return `masa berlaku: ${daysLeft.toFixed(1)} hari lagi`;
}

function gh(args, input) {
  return spawnSync("gh", args, {
    input,
    encoding: "utf8",
    timeout: 60000,
    env: process.env,
  });
}

function resolveRepo(repoArg) {
  if (repoArg) return repoArg;

  const result = gh(["repo", "view", "--json", "nameWithOwner", "-q", ".nameWithOwner"]);
  if (result.error) fail(`gh tidak bisa dijalankan: ${result.error.message}`);
  if (result.status !== 0) {
    fail(
      "repo tidak diketahui. Jalankan dari folder repo, set GITHUB_REPOSITORY, " +
        "atau pakai --repo owner/name. Pastikan `gh auth login` sudah dilakukan.",
    );
  }
  return result.stdout.trim();
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const { token, source, handle } = resolveToken(args);
  const repo = resolveRepo(args.repo);
  const expiry = describeExpiry(token);

  console.log(`Sumber token : ${source}`);
  if (handle) console.log(`Akun         : @${handle}`);
  console.log(`Repo         : ${repo}`);
  console.log(`Secret       : ${args.secret}`);
  console.log(`Panjang token: ${token.length} karakter`);
  console.log(`Token        : ${expiry}`);

  if (expiry.includes("SUDAH KEDALUWARSA")) {
    fail(
      "token sudah kedaluwarsa; sign in ulang dengan `npx -y free-pi-cli@latest` lalu ulangi.",
    );
  }

  if (args.dryRun) {
    console.log("\n--dry-run: token tidak diunggah.");
    return;
  }

  const setResult = gh(["secret", "set", args.secret, "--repo", repo], `${token}\n`);

  if (setResult.error) fail(`gagal menjalankan gh: ${setResult.error.message}`);
  if (setResult.status !== 0) {
    const detail = (setResult.stderr || setResult.stdout || "").trim();
    fail(`gh secret set gagal${detail ? `: ${detail}` : ` (exit ${setResult.status})`}`);
  }

  console.log(`\nSecret ${args.secret} berhasil diunggah ke ${repo}.`);

  if (args.verify) {
    const listResult = gh(["secret", "list", "--repo", repo]);
    if (listResult.status === 0 && !listResult.stdout.includes(args.secret)) {
      console.warn(
        `warning: ${args.secret} tidak terlihat di \`gh secret list\` (mungkin butuh izin admin).`,
      );
    } else if (listResult.status === 0) {
      console.log(`Terverifikasi: ${args.secret} ada di daftar secret repo.`);
    }
  }
}

main();
