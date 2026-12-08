#!/usr/bin/env bash
# Menjalankan agent freebuff dengan retry + resume sesi.
#
# Struktur mengikuti .github/scripts/run-codex-with-recovery.sh:
#   1. setiap attempt punya batas waktu
#   2. worktree di-checkpoint (patch + untracked) supaya progres tidak hilang
#   3. attempt berikutnya melanjutkan sesi TUI yang sama dengan prompt pemulihan
#   4. recap `ai-response-recap.txt` berisi hasil akhir + status pemulihan
#
# Catatan penting: CLI freebuff belum punya mode headless (`--print` / `--json`).
# Karena itu TUI-nya dijalankan di dalam tmux (pseudo-terminal) dan prompt
# dikirim lewat paste-buffer. Agent diminta menulis penanda `.freebuff-ci-done`
# setelah pekerjaan selesai; penanda itulah yang dipakai sebagai sinyal selesai.
#
# Pemakaian:
#   FREEBUFF_HOME=... FREEBUFF_TOKEN=... bash .github/scripts/run-freebuff-with-recovery.sh prompt.md

set -Eeuo pipefail

prompt_file="${1:-prompt.md}"
max_attempts="${FREEBUFF_MAX_ATTEMPTS:-4}"
attempt_timeout_minutes="${FREEBUFF_ATTEMPT_TIMEOUT_MINUTES:-45}"
retry_base_seconds="${FREEBUFF_RETRY_BASE_SECONDS:-15}"
retry_max_seconds="${FREEBUFF_RETRY_MAX_SECONDS:-120}"
recap_file="${FREEBUFF_RECAP_FILE:-ai-response-recap.txt}"
config_dir="${FREEBUFF_HOME:?FREEBUFF_HOME must point to a persistent directory for session recovery}"
state_dir="${FREEBUFF_RECOVERY_DIR:-${RUNNER_TEMP:-/tmp}/freebuff-recovery}"
run_label="${GITHUB_RUN_ATTEMPT:-local}"
execution_log="$state_dir/execution-$run_label.log"
live_log="$state_dir/live-pane.log"
done_marker=".freebuff-ci-done"
session_name="freebuff-ci"

: "${FREEBUFF_TOKEN:?FREEBUFF_TOKEN secret is required}"

for value_name in max_attempts attempt_timeout_minutes retry_base_seconds retry_max_seconds; do
  value="${!value_name}"
  if [[ ! "$value" =~ ^[0-9]+$ ]]; then
    echo "::error::$value_name must be a non-negative integer, got: $value"
    exit 2
  fi
done

if (( max_attempts < 1 || attempt_timeout_minutes < 1 )); then
  echo "::error::FREEBUFF_MAX_ATTEMPTS and FREEBUFF_ATTEMPT_TIMEOUT_MINUTES must be greater than zero"
  exit 2
fi

if [[ ! -f "$prompt_file" ]]; then
  echo "::error::Prompt file not found: $prompt_file"
  exit 2
fi

# Tangkap id sesi yang diminta dari marker <freebuff: id> (jika ada) dan
# bersihkan marker dari prompt yang dikirim ke agent.
requested_session_id="$(grep -oE '<freebuff:[[:space:]]*[^>]+>' "$prompt_file" 2>/dev/null | head -n 1 | sed -E 's/<freebuff:[[:space:]]*//;s/>$//' | tr -d '[:space:]' || true)"
cleaned_prompt="$state_dir/prompt-cleaned-${run_label:-local}.md"
mkdir -p "$state_dir"
sed -E 's/<freebuff:[^>]*>//g; s/<freebuff>//g' "$prompt_file" > "$cleaned_prompt"
prompt_file="$cleaned_prompt"

echo "::add-mask::${FREEBUFF_TOKEN}"

mkdir -p "$config_dir" "$state_dir" "$(dirname "$recap_file")"
chmod 700 "$config_dir"
: > "$execution_log"

# --- Autentikasi -----------------------------------------------------------
# Seed credentials.json dari secret supaya TUI tidak berhenti di layar login.
# Skema yang dibutuhkan CLI: default.{email, authToken}; id/name opsional.
node - "$config_dir/credentials.json" <<'NODE'
const fs = require('fs')
const path = require('path')

const credentialsPath = process.argv[2]
const token = process.env.FREEBUFF_TOKEN
if (!token) {
  console.error('FREEBUFF_TOKEN is empty')
  process.exit(1)
}

let data = {}
try {
  data = JSON.parse(fs.readFileSync(credentialsPath, 'utf8'))
} catch {
  data = {}
}

const existing = data.default && typeof data.default === 'object' ? data.default : {}
data.default = {
  ...existing,
  id: existing.id || 'freebuff-ci',
  name: existing.name || 'Freebuff CI',
  email: existing.email || process.env.FREEBUFF_EMAIL || 'ci@freebuff.local',
  authToken: token,
}

fs.mkdirSync(path.dirname(credentialsPath), { recursive: true, mode: 0o700 })
fs.writeFileSync(credentialsPath, JSON.stringify(data, null, 2), { mode: 0o600 })
try {
  fs.chmodSync(credentialsPath, 0o600)
} catch {}
NODE

# --- Konfigurasi model -----------------------------------------------------
# settings.json opsional: model default, reasoning effort, mode, dan ads.
# Salin ke config dir supaya TUI memakai pilihan repo ini, bukan default CLI.
settings_source="${FREEBUFF_SETTINGS_FILE:-.github/freebuff/settings.json}"
if [[ -f "$settings_source" ]]; then
  cp "$settings_source" "$config_dir/settings.json"
  echo "Memakai konfigurasi freebuff dari $settings_source"
else
  echo "::warning::Config freebuff tidak ditemukan di $settings_source; memakai default CLI."
fi

export FREEBUFF_CONFIG_DIR="$config_dir"
# Fallback: CLI juga menerima token lewat env CODEBUFF_API_KEY di lingkungan CI.
export CODEBUFF_API_KEY="$FREEBUFF_TOKEN"
export TERM="${TERM:-xterm-256color}"

# --- Worktree checkpoint ---------------------------------------------------
checkpoint_dir="$config_dir/recovery-checkpoint"
mkdir -p "$checkpoint_dir"

# Aturan sesi (sama dengan free-pi):
#   - Ada marker <freebuff: ID> di prompt -> resume sesi itu (satu-satunya cara).
#   - Marker <freebuff> atau tanpa marker   -> sesi BARU, dan riwayat sesi lama
#     dibersihkan supaya tidak ikut terpakai.
# Fallback ke checkpoint session-id.txt DIHAPUS: itu yang membuat run tanpa
# session id masih melanjutkan sesi run sebelumnya.
session_id="$requested_session_id"
if [[ -z "$session_id" ]]; then
  # Sesi baru: buang riwayat chat lama + checkpoint lama dari cache.
  if [[ -d "$config_dir/projects" ]]; then
    rm -rf "$config_dir/projects"
    echo "Riwayat sesi lama dibersihkan: $config_dir/projects"
  fi
  rm -f "$checkpoint_dir/session-id.txt" \
        "$checkpoint_dir/worktree.patch" \
        "$checkpoint_dir/untracked-files.tar.gz" \
        "$checkpoint_dir/untracked-files.list" 2>/dev/null || true
  echo "Memulai sesi freebuff baru (tanpa resume)."
else
  echo "Melanjutkan sesi freebuff: $session_id"
fi

base_sha="${FREEBUFF_BASE_SHA:-}"
if [[ -z "$base_sha" && -s "$checkpoint_dir/base-sha.txt" ]]; then
  base_sha="$(<"$checkpoint_dir/base-sha.txt")"
fi
if [[ -z "$base_sha" ]]; then
  base_sha="$(git rev-parse HEAD)"
fi
printf '%s\n' "$base_sha" > "$checkpoint_dir/base-sha.txt"

checkpoint_worktree() {
  local patch_tmp="$checkpoint_dir/worktree.patch.tmp"
  local untracked_list="$checkpoint_dir/untracked-files.list"
  local checkpoint_status=0
  local command_status

  git diff --binary --full-index "$base_sha" -- . > "$patch_tmp"
  command_status=$?
  if (( command_status == 0 )); then
    mv "$patch_tmp" "$checkpoint_dir/worktree.patch"
    command_status=$?
  fi
  if (( command_status != 0 )); then
    checkpoint_status="$command_status"
    rm -f "$patch_tmp"
  fi

  git ls-files --others --exclude-standard -z > "$untracked_list"
  command_status=$?
  if (( command_status == 0 )); then
    if [[ -s "$untracked_list" ]]; then
      tar --null --files-from="$untracked_list" -czf "$checkpoint_dir/untracked-files.tar.gz"
      command_status=$?
    else
      rm -f "$checkpoint_dir/untracked-files.tar.gz"
      command_status=$?
    fi
  fi
  if (( command_status != 0 && checkpoint_status == 0 )); then
    checkpoint_status="$command_status"
  fi

  if [[ -n "${session_id:-}" ]]; then
    printf '%s\n' "$session_id" > "$checkpoint_dir/session-id.txt"
    command_status=$?
    if (( command_status != 0 && checkpoint_status == 0 )); then
      checkpoint_status="$command_status"
    fi
  fi

  return "$checkpoint_status"
}

# --- tmux helpers ----------------------------------------------------------
ensure_tmux() {
  if command -v tmux >/dev/null 2>&1; then
    return 0
  fi
  echo "tmux tidak ditemukan, mencoba install..."
  if command -v sudo >/dev/null 2>&1; then
    sudo apt-get update -qq
    sudo apt-get install -y -qq tmux
  fi
  command -v tmux >/dev/null 2>&1
}

session_alive() {
  tmux has-session -t "$session_name" 2>/dev/null
}

capture_pane() {
  local out_file="$1"
  tmux capture-pane -p -t "$session_name" -S -3000 > "$out_file" 2>/dev/null || true
}

start_session() {
  tmux kill-session -t "$session_name" 2>/dev/null || true

  local launch
  if [[ -n "${session_id:-}" ]]; then
    launch="cd $(printf '%q' "$PWD") && \
    FREEBUFF_CONFIG_DIR=$(printf '%q' "$config_dir") \
    CODEBUFF_API_KEY=$(printf '%q' "$FREEBUFF_TOKEN") \
    TERM=$(printf '%q' "$TERM") \
    exec freebuff --cwd $(printf '%q' "$PWD") --trust-agents --continue $(printf '%q' "$session_id")"
  else
    launch="cd $(printf '%q' "$PWD") && \
    FREEBUFF_CONFIG_DIR=$(printf '%q' "$config_dir") \
    CODEBUFF_API_KEY=$(printf '%q' "$FREEBUFF_TOKEN") \
    TERM=$(printf '%q' "$TERM") \
    exec freebuff --cwd $(printf '%q' "$PWD") --trust-agents"
  fi

  tmux new-session -d -s "$session_name" -x 220 -y 60 "$launch"

  # Pipe output pane ke file supaya bisa di-tail realtime ke log GitHub Actions.
  : > "$live_log"
  tmux pipe-pane -t "$session_name" -o "cat >> $(printf '%q' "$live_log")"
}

wait_for_ui() {
  local deadline=$(( SECONDS + 180 ))
  local pane

  while (( SECONDS < deadline )); do
    if ! session_alive; then
      return 1
    fi
    pane="$(tmux capture-pane -p -t "$session_name" 2>/dev/null || true)"
    if [[ -n "${pane//[[:space:]]/}" ]]; then
      return 0
    fi
    sleep 2
  done
  return 1
}

build_prompt() {
  local source_file="$1"
  local output_file="$2"
  local extra="$3"

  {
    cat "$source_file"
    printf '\n\n---\n\n%s\n' "$extra"
  } > "$output_file"
}

send_prompt() {
  local file="$1"

  tmux load-buffer -b freebuff-ci-prompt "$file"
  tmux paste-buffer -b freebuff-ci-prompt -t "$session_name"
  sleep 1
  tmux send-keys -t "$session_name" Enter
}

wait_for_completion() {
  local timeout_seconds="$1"
  local deadline=$(( SECONDS + timeout_seconds ))
  local tail_pid=""

  # Stream pane output realtime ke stdout (log GitHub Actions).
  if [[ -f "$live_log" ]]; then
    stdbuf -oL tail -n +1 -F "$live_log" 2>/dev/null &
    tail_pid=$!
  fi

  while (( SECONDS < deadline )); do
    if [[ -f "$done_marker" ]]; then
      if [[ -n "$tail_pid" ]]; then kill "$tail_pid" 2>/dev/null || true; wait "$tail_pid" 2>/dev/null || true; fi
      return 0
    fi
    if ! session_alive; then
      if [[ -n "$tail_pid" ]]; then kill "$tail_pid" 2>/dev/null || true; wait "$tail_pid" 2>/dev/null || true; fi
      return 2
    fi
    sleep 5
  done

  if [[ -n "$tail_pid" ]]; then kill "$tail_pid" 2>/dev/null || true; wait "$tail_pid" 2>/dev/null || true; fi
  return 1
}

stop_session() {
  tmux send-keys -t "$session_name" Escape >/dev/null 2>&1 || true
  sleep 1
  tmux kill-session -t "$session_name" >/dev/null 2>&1 || true
}

retry_delay() {
  local attempt_number="$1"
  local delay="$retry_base_seconds"
  local step

  for (( step = 1; step < attempt_number; step++ )); do
    delay=$((delay * 2))
    if (( delay >= retry_max_seconds )); then
      delay="$retry_max_seconds"
      break
    fi
  done

  if (( delay > retry_max_seconds )); then
    delay="$retry_max_seconds"
  fi
  if (( delay > 0 && delay < retry_max_seconds )); then
    delay=$((delay + RANDOM % 6))
    if (( delay > retry_max_seconds )); then
      delay="$retry_max_seconds"
    fi
  fi
  echo "$delay"
}

write_summary() {
  local result="$1"
  local attempts_used="$2"
  local reason="$3"
  local last_message_file="$4"
  local final_content=""

  # Baca dulu sebelum file yang sama ditulis ulang (redirection > akan
  # men-truncate recap_file sebelum isinya sempat dibaca).
  if [[ -s "$recap_file" && "$result" == "success" ]]; then
    final_content="$(cat "$recap_file")"
  elif [[ -s "$last_message_file" ]]; then
    final_content="$(tail -n 200 "$last_message_file")"
  else
    final_content="No final response was produced. See the freebuff-recovery diagnostic artifact."
  fi

  {
    echo "Freebuff recovery result: $result"
    echo "Attempts used: $attempts_used/$max_attempts"
    echo "Session: tmux/$session_name"
    if [[ -n "${session_id:-}" ]]; then
      echo "Session ID: $session_id"
    else
      echo "Session ID: unavailable"
    fi
    if [[ -n "$reason" ]]; then
      echo "Last status: $reason"
    fi
    echo
    echo "Final response:"
    printf '%s\n' "$final_content"
  } > "$recap_file"

  cp "$recap_file" "$state_dir/summary-$run_label.txt"
}

discover_session_id() {
  if [[ -d "$config_dir/projects" ]]; then
    find "$config_dir/projects" -type d -path '*/chats/*' -printf '%T@ %f\n' 2>/dev/null | sort -nr | head -n 1 | cut -d' ' -f2-
  fi
}

ci_contract="CI completion contract: when (and only when) the task is complete and verified, write your final summary to \`$recap_file\` and then create an empty file named \`$done_marker\` in the repository root. Do not create \`$done_marker\` before all work and verification are finished. If the task cannot be completed, do not create it."

recovery_prompt="The previous freebuff execution did not finish successfully. Continue the original task in this same session from the current workspace state. Inspect the transcript and existing edits first. Do not restart completed work, duplicate changes, or revert correct progress. Finish only the remaining work and run appropriate verification. If some content or operation was blocked by a safety/content policy, do not bypass the policy; continue the allowed parts and use a safe, compliant alternative. If the task is already complete, verify it and return the final summary. $ci_contract"

if ! ensure_tmux; then
  echo "::error::tmux is required to drive the freebuff TUI in CI."
  exit 2
fi

last_failure=""
last_attempt_log=""

for (( attempt = 1; attempt <= max_attempts; attempt++ )); do
  rm -f "$done_marker"
  attempt_log="$state_dir/attempt-${run_label}-${attempt}.log"

  {
    echo
    echo "===== Freebuff attempt $attempt/$max_attempts ====="
  } | tee -a "$execution_log"

  if ! session_alive; then
    echo "Starting freebuff TUI in tmux session $session_name."
    start_session

    if ! wait_for_ui; then
      capture_pane "$attempt_log"
      cat "$attempt_log" >> "$execution_log"
      last_failure="freebuff TUI did not start (check FREEBUFF_TOKEN and the CLI install)"
      echo "::warning::Freebuff attempt $attempt failed: $last_failure"
      last_attempt_log="$attempt_log"
      stop_session

      if (( attempt < max_attempts )); then
        delay="$(retry_delay "$attempt")"
        echo "Retrying after ${delay}s backoff."
        if (( delay > 0 )); then sleep "$delay"; fi
      fi
      continue
    fi

    prompt_to_send="$state_dir/prompt-${run_label}-${attempt}.md"
    build_prompt "$prompt_file" "$prompt_to_send" "$ci_contract"
    echo "Sending the initial prompt."
    send_prompt "$prompt_to_send" || true
  else
    prompt_to_send="$state_dir/recovery-${run_label}-${attempt}.md"
    printf '%s\n' "$recovery_prompt" > "$prompt_to_send"
    echo "Resuming the existing freebuff session with a recovery prompt."
    # Mulai ulang pipe output pane untuk streaming realtime.
    : > "$live_log"
    tmux pipe-pane -t "$session_name" -o "cat >> $(printf '%q' "$live_log")"
    tmux send-keys -t "$session_name" Escape >/dev/null 2>&1 || true
    sleep 2
    send_prompt "$prompt_to_send" || true
  fi

  set +e
  wait_for_completion $(( attempt_timeout_minutes * 60 ))
  wait_status=$?
  set -e

  capture_pane "$attempt_log"
  cat "$attempt_log" >> "$execution_log"
  last_attempt_log="$attempt_log"

  if [[ -z "${session_id:-}" ]]; then
    discovered_session_id="$(discover_session_id)"
    if [[ -n "$discovered_session_id" ]]; then
      session_id="$discovered_session_id"
    fi
  fi

  set +e
  checkpoint_worktree
  checkpoint_status=$?
  set -e
  if (( checkpoint_status != 0 )); then
    echo "::warning::Could not persist the worktree checkpoint (exit $checkpoint_status)"
  fi

  if [[ -f "$done_marker" ]]; then
    echo "Freebuff completed successfully on attempt $attempt."
    if [[ -z "${session_id:-}" ]]; then
      discovered_session_id="$(discover_session_id)"
      if [[ -n "$discovered_session_id" ]]; then
        session_id="$discovered_session_id"
      fi
    fi
    rm -f "$done_marker"
    write_summary "success" "$attempt" "completed" "$attempt_log"
    stop_session
    exit 0
  fi

  if (( wait_status == 2 )); then
    last_failure="freebuff TUI exited before completion"
  elif (( wait_status == 1 )); then
    last_failure="attempt timed out after ${attempt_timeout_minutes} minute(s) without $done_marker"
  else
    last_failure="unknown interruption"
  fi

  echo "::warning::Freebuff attempt $attempt failed: $last_failure"

  if (( attempt < max_attempts )); then
    delay="$(retry_delay "$attempt")"
    echo "Resuming the same freebuff session after ${delay}s backoff."
    if (( delay > 0 )); then
      sleep "$delay"
    fi
  fi
done

rm -f "$done_marker"
write_summary "failed" "$max_attempts" "$last_failure" "$last_attempt_log"
stop_session
echo "::error::Freebuff did not complete after $max_attempts attempts. The session and worktree checkpoint were preserved."
exit 1
