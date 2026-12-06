#!/usr/bin/env node
// Reads a pi JSONL event log (pi --mode json) and either prints the last
// assistant message or a shell-evalable status summary.
//
//   node .github/free-pi/events.mjs last-message <log.jsonl> > last.txt
//   eval "$(node .github/free-pi/events.mjs status <log.jsonl>)"
//
// Non-JSON lines (stderr mixed in by `2>&1 | tee`) are skipped on purpose.

import { readFileSync } from "node:fs";

const [, , command, logPath] = process.argv;

if (!command || !logPath) {
  console.error("usage: events.mjs <last-message|status> <log.jsonl>");
  process.exit(2);
}

const BLOCKED_PATTERNS =
  /(content|request|response) (was|has been) (blocked|filtered)|blocked by (the )?(content|safety) filter|i (cannot|can't) (help|assist|comply) with/i;

function textOf(message) {
  const content = message?.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((part) => part?.type === "text" && typeof part.text === "string")
    .map((part) => part.text)
    .join("");
}

let raw = "";
try {
  raw = readFileSync(logPath, "utf8");
} catch {
  raw = "";
}

let lastAssistant = "";
let settled = false;
let aborted = false;
let errored = false;
let turns = 0;

for (const line of raw.split("\n")) {
  const trimmed = line.trim();
  if (!trimmed.startsWith("{")) continue;

  let event;
  try {
    event = JSON.parse(trimmed);
  } catch {
    continue;
  }

  switch (event.type) {
    case "message_end":
      if (event.message?.role === "assistant") {
        const text = textOf(event.message);
        if (text) lastAssistant = text;
      }
      break;
    case "turn_end":
      turns += 1;
      if (event.message?.role === "assistant") {
        const text = textOf(event.message);
        if (text) lastAssistant = text;
      }
      break;
    case "agent_end":
      if (Array.isArray(event.messages)) {
        for (const message of event.messages) {
          if (message?.role !== "assistant") continue;
          const text = textOf(message);
          if (text) lastAssistant = text;
        }
      }
      break;
    case "agent_settled":
      settled = true;
      aborted = event.aborted === true;
      break;
    case "message_update":
      if (event.assistantMessageEvent?.type === "error") errored = true;
      break;
    case "auto_retry_end":
      if (event.success === false) errored = true;
      break;
    case "error":
      errored = true;
      break;
    default:
      break;
  }
}

if (command === "last-message") {
  process.stdout.write(lastAssistant ? `${lastAssistant.replace(/\n*$/, "")}\n` : "");
  process.exit(0);
}

if (command === "status") {
  const blocked = BLOCKED_PATTERNS.test(lastAssistant);
  const lines = [
    `settled=${settled}`,
    `aborted=${aborted}`,
    `errored=${errored}`,
    `blocked=${blocked}`,
    `turns=${turns}`,
    `has_message=${lastAssistant.length > 0}`,
  ];
  process.stdout.write(`${lines.join("\n")}\n`);
  process.exit(0);
}

console.error(`unknown command: ${command}`);
process.exit(2);
