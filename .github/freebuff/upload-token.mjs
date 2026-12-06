#!/usr/bin/env node
// Ambil token freebuff dari kredensial CLI di terminal, lalu simpan sebagai
// GitHub Actions secret (default: FREEBUFF_TOKEN).
//
// Token tidak pernah dicetak dan tidak pernah masuk ke argv proses: nilainya
// dikirim ke `gh secret set` lewat stdin.
//
// Pemakaian:
//   node .github/freebuff/upload-token.mjs
//   node .github/freebuff/upload-token.mjs --repo owner/name
//   node .github/freebuff/upload-token.mjs --config-dir ~/.config/manicode
//   node .github/freebuff/upload-token.mjs --token-file /tmp/freebuff-token
//   node .github/freebuff/upload-token.mjs --dry-run
//
// Urutan sumber token:
//   1. --token-file <path>
//   2. env FREEBUFF_TOKEN
//   3. <config-dir>/credentials.json -> default.authToken

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

const DEFAULT_SECRET = "FREEBUFF_TOKEN";
const DEFAULT_CONFIG_DIR = path.join(os.homedir(), ".config", "manicode");

function fail(message) {
  console.error(`error: ${message}`);
  process.exit(1);
}

function parseArgs(argv) {
  const args = {
    repo: process.env.GITHUB_REPOSITORY || "",
    secret: DEFAULT_SECRET,
    configDir: process.env.FREEBUFF_CONFIG_DIR || DEFAULT_CONFIG_DIR,
    profile: "default",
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
      case "--profile":
        args.profile = next();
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
            "Pemakaian: node .github/freebuff/upload-token.mjs [opsi]",
            "",
            "  --repo <owner/name>   Repo tujuan (default: GITHUB_REPOSITORY / gh repo view)",
            "  --secret <name>       Nama secret (default: FREEBUFF_TOKEN)",
            "  --config-dir <path>   Folder config freebuff (default: ~/.config/manicode)",
            "  --profile <name>      Profil di credentials.json (default: default)",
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

function tokenFromCredentials(configDir, profile) {
  if (!path.isAbsolute(configDir)) {
    fail(`config dir harus path absolut, dapat: ${configDir}`);
  }

  const credentialsPath = path.join(configDir, "credentials.json");
  if (!fs.existsSync(credentialsPath)) {
    fail(
      `credentials.json tidak ditemukan di ${credentialsPath}. ` +
        "Jalankan `freebuff login` dulu, atau set FREEBUFF_CONFIG_DIR ke folder config yang benar.",
    );
  }

  const data = readJson(credentialsPath);
  if (data.__error) fail(`tidak bisa membaca ${credentialsPath}: ${data.__error}`);

  const entry = data[profile];
  if (!entry || typeof entry !== "object") {
    fail(`profil "${profile}" tidak ada di ${credentialsPath}.`);
  }
  if (typeof entry.authToken === "string" && entry.authToken.trim()) {
    return {
      token: entry.authToken.trim(),
      source: `${credentialsPath} (profil ${profile})`,
      email: entry.email,
    };
  }

  const hint =
    entry.tokenStore === "keychain"
      ? "Token disimpan di keychain OS, bukan di file. Salin token dari keychain lalu berikan lewat --token-file, atau login ulang di mesin tanpa keychain."
      : "File tidak memuat authToken.";

  fail(
    `${hint} Jalankan \`freebuff login\` di terminal, lalu ulangi perintah ini.`,
  );
}

function resolveToken(args) {
  if (args.tokenFile) {
    if (!fs.existsSync(args.tokenFile)) fail(`token file tidak ditemukan: ${args.tokenFile}`);
    const token = fs.readFileSync(args.tokenFile, "utf8").trim();
    if (!token) fail(`token file kosong: ${args.tokenFile}`);
    return { token, source: args.tokenFile };
  }

  const envToken = (process.env.FREEBUFF_TOKEN || "").trim();
  if (envToken) {
    return { token: envToken, source: "env FREEBUFF_TOKEN" };
  }

  return tokenFromCredentials(args.configDir, args.profile);
}

// Token freebuff bukan selalu JWT; kalau bisa dibaca, tampilkan masa berlaku.
function describeExpiry(token) {
  const parts = token.split(".");
  if (parts.length !== 3) return "masa berlaku: tidak diketahui (bukan JWT)";

  try {
    const payload = JSON.parse(
      Buffer.from(parts[1], "base64url").toString("utf8"),
    );
    if (typeof payload.exp !== "number") {
      return "masa berlaku: tidak diketahui (tanpa klaim exp)";
    }
    const daysLeft = (payload.exp * 1000 - Date.now()) / 86400000;
    if (daysLeft <= 0) {
      return `masa berlaku: SUDAH KEDALUWARSA ${Math.abs(daysLeft).toFixed(1)} hari lalu`;
    }
    return `masa berlaku: ${daysLeft.toFixed(1)} hari lagi`;
  } catch {
    return "masa berlaku: tidak diketahui";
  }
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
  const { token, source, email } = resolveToken(args);
  const repo = resolveRepo(args.repo);
  const expiry = describeExpiry(token);

  console.log(`Sumber token : ${source}`);
  if (email) console.log(`Akun         : ${email}`);
  console.log(`Repo         : ${repo}`);
  console.log(`Secret       : ${args.secret}`);
  console.log(`Panjang token: ${token.length} karakter`);
  console.log(`Token        : ${expiry}`);

  if (expiry.includes("SUDAH KEDALUWARSA")) {
    fail("token sudah kedaluwarsa; login ulang dengan `freebuff login` lalu ulangi.");
  }

  if (args.dryRun) {
    console.log("\n--dry-run: token tidak diunggah.");
    return;
  }

  const setResult = gh(
    ["secret", "set", args.secret, "--repo", repo],
    `${token}\n`,
  );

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
