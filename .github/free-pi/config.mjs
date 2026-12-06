#!/usr/bin/env node
// Memuat .github/free-pi/config.json dan mengekspornya sebagai env FREEPI_*,
// sehingga workflow tidak perlu menuliskan model/timeout di YAML.
//
// Urutan prioritas:
//   1. input workflow_dispatch / workflow_call (INPUT_MODEL, INPUT_THINKING, INPUT_TOOLS)
//   2. env FREEPI_MODEL / FREEPI_THINKING / FREEPI_TOOLS yang sudah ter-set
//   3. .github/free-pi/config.json
//   4. default di script ini
//
// Pemakaian:
//   node .github/free-pi/config.mjs                 # tulis ke $GITHUB_ENV (CI)
//   node .github/free-pi/config.mjs --print         # cetak export, tidak menulis file
//   node .github/free-pi/config.mjs --config <path> # pakai file config lain
//
// Model yang tidak ada di models.json langsung ditolak dengan pesan jelas,
// supaya typo tidak berakhir sebagai run yang gagal di tengah jalan.

import fs from "node:fs";
import path from "node:path";

const DEFAULT_CONFIG_PATH = ".github/free-pi/config.json";
const DEFAULT_MODELS_PATH = ".github/free-pi/models.json";
const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "max"];

const DEFAULTS = {
  agent: { model: "particle", thinking: "medium", tools: "", approveProject: false },
  recovery: {
    maxAttempts: 4,
    attemptTimeoutMinutes: 45,
    retryBaseSeconds: 15,
    retryMaxSeconds: 120,
  },
};

const argv = process.argv.slice(2);
const printOnly = argv.includes("--print");
const configIndex = argv.indexOf("--config");
const configPath = configIndex >= 0 ? argv[configIndex + 1] : (process.env.FREEPI_CONFIG_FILE || DEFAULT_CONFIG_PATH);

function fail(message) {
  console.error(`::error::${message}`);
  process.exit(1);
}

function pickString(value) {
  return typeof value === "string" ? value.trim() : "";
}

function readJson(filePath, label) {
  if (!fs.existsSync(filePath)) fail(`${label} tidak ditemukan: ${filePath}`);
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch (err) {
    fail(`${label} bukan JSON valid (${filePath}): ${err instanceof Error ? err.message : String(err)}`);
  }
}

function positiveInt(primary, fallback, name) {
  const raw = primary === undefined || primary === null || primary === "" ? fallback : primary;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 0) {
    fail(`${name} harus bilangan bulat >= 0, dapat: ${raw}`);
  }
  return value;
}

const config = readJson(configPath, "Config free-pi");
const models = readJson(DEFAULT_MODELS_PATH, "models.json");

const provider = models.providers?.["free-pi"];
if (!provider) fail("models.json tidak punya provider \"free-pi\".");
const knownModels = new Set((provider.models ?? []).map((model) => model.id));

const agentConfig = { ...DEFAULTS.agent, ...(config.agent ?? {}) };
const recoveryConfig = { ...DEFAULTS.recovery, ...(config.recovery ?? {}) };

// 1 & 2: input workflow, lalu env yang sudah ada. Hanya nilai non-kosong menang.
function resolve(name, inputValue, envValue, configValue) {
  const fromInput = pickString(inputValue);
  if (fromInput) return { value: fromInput, source: "workflow input" };
  const fromEnv = pickString(envValue);
  if (fromEnv) return { value: fromEnv, source: "env" };
  const fromConfig = pickString(configValue);
  if (fromConfig) return { value: fromConfig, source: configPath };
  return { value: "", source: "" };
}

const model = resolve(
  "model",
  process.env.INPUT_MODEL,
  process.env.FREEPI_MODEL,
  agentConfig.model,
);
if (!model.value) fail("Model free-pi kosong: isi agent.model di config.json atau input model.");
if (!knownModels.has(model.value)) {
  fail(
    `Model "${model.value}" tidak ada di ${DEFAULT_MODELS_PATH}. ` +
      `Pilihan: ${[...knownModels].join(", ")}. Segarkan daftar dengan \`node .github/free-pi/sync-models.mjs\`.`,
  );
}

const thinking = resolve(
  "thinking",
  process.env.INPUT_THINKING,
  process.env.FREEPI_THINKING,
  agentConfig.thinking,
);
const thinkingValue = thinking.value || "medium";
if (!THINKING_LEVELS.includes(thinkingValue)) {
  fail(`Thinking level "${thinkingValue}" tidak dikenal. Pilihan: ${THINKING_LEVELS.join(", ")}.`);
}

const tools = resolve("tools", process.env.INPUT_TOOLS, process.env.FREEPI_TOOLS, agentConfig.tools);
const approveProject = agentConfig.approveProject === true;

const exported = {
  FREEPI_MODEL: model.value,
  FREEPI_THINKING: thinkingValue,
  FREEPI_TOOLS: tools.value,
  FREEPI_APPROVE: approveProject ? "1" : "0",
  FREEPI_MAX_ATTEMPTS: String(positiveInt(recoveryConfig.maxAttempts, DEFAULTS.recovery.maxAttempts, "recovery.maxAttempts")),
  FREEPI_ATTEMPT_TIMEOUT_MINUTES: String(
    positiveInt(recoveryConfig.attemptTimeoutMinutes, DEFAULTS.recovery.attemptTimeoutMinutes, "recovery.attemptTimeoutMinutes"),
  ),
  FREEPI_RETRY_BASE_SECONDS: String(
    positiveInt(recoveryConfig.retryBaseSeconds, DEFAULTS.recovery.retryBaseSeconds, "recovery.retryBaseSeconds"),
  ),
  FREEPI_RETRY_MAX_SECONDS: String(
    positiveInt(recoveryConfig.retryMaxSeconds, DEFAULTS.recovery.retryMaxSeconds, "recovery.retryMaxSeconds"),
  ),
};

if (printOnly) {
  for (const [name, value] of Object.entries(exported)) {
    console.log(`export ${name}=${JSON.stringify(value)}`);
  }
} else if (process.env.GITHUB_ENV) {
  const lines = Object.entries(exported)
    .map(([name, value]) => `${name}=${value}`)
    .join("\n");
  fs.appendFileSync(process.env.GITHUB_ENV, `${lines}\n`);
}

console.log(
  `free-pi config: model=${exported.FREEPI_MODEL} (${model.source}), ` +
    `thinking=${exported.FREEPI_THINKING} (${thinking.source || "default"}), ` +
    `tools=${exported.FREEPI_TOOLS || "default pi"}, ` +
    `approve=${approveProject ? "yes" : "no"}, ` +
    `attempts=${exported.FREEPI_MAX_ATTEMPTS}x${exported.FREEPI_ATTEMPT_TIMEOUT_MINUTES}m`,
);
