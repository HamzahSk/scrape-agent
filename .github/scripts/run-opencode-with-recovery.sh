#!/usr/bin/env bash
# Menjalankan OpenCode (opencode-ai) dengan retry + resume sesi.
#
# Struktur mengikuti .github/scripts/run-codex-with-recovery.sh:
#   1. setiap attempt punya batas waktu
#   2. worktree di-checkpoint (patch + untracked) supaya progres tidak hilang
#   3. attempt berikutnya melanjutkan sesi OpenCode yang sama dengan prompt pemulihan
#   4. recap `ai-response-recap.txt` berisi hasil akhir + status pemulihan
#
# Pemakaian:
#   OPENCODE_MODEL=freellmapi/auto OPENCODE_RECOVERY_DIR=... \
#     bash .github/scripts/run-opencode-with-recovery.sh prompt.md

set -Eeuo pipefail

prompt_file="${1:-prompt.md}"
max_attempts="${OPENCODE_MAX_ATTEMPTS:-4}"
attempt_timeout_minutes="${OPENCODE_ATTEMPT_TIMEOUT_MINUTES:-45}"
retry_base_seconds="${OPENCODE_RETRY_BASE_SECONDS:-15}"
retry_max_seconds="${OPENCODE_RETRY_MAX_SECONDS:-120}"
recap_file="${OPENCODE_RECAP_FILE:-ai-response-recap.txt}"
state_dir="${OPENCODE_RECOVERY_DIR:-${RUNNER_TEMP:-/tmp}/opencode-recovery}"
run_label="${GITHUB_RUN_ATTEMPT:-local}"
execution_log="$state_dir/execution-$run_label.log"
model="${OPENCODE_MODEL:?OPENCODE_MODEL must be set (for example freellmapi/auto)}"
agent="${OPENCODE_AGENT:-build}"

for value_name in max_attempts attempt_timeout_minutes retry_base_seconds retry_max_seconds; do
  value="${!value_name}"
  if [[ ! "$value" =~ ^[0-9]+$ ]]; then
    echo "::error::$value_name must be a non-negative integer, got: $value"
    exit 2
  fi
done

if (( max_attempts < 1 || attempt_timeout_minutes < 1 )); then
  echo "::error::OPENCODE_MAX_ATTEMPTS and OPENCODE_ATTEMPT_TIMEOUT_MINUTES must be greater than zero"
  exit 2
fi

if [[ ! -f "$prompt_file" ]]; then
  echo "::error::Prompt file not found: $prompt_file"
  exit 2
fi

if ! command -v opencode >/dev/null 2>&1; then
  echo "::error::opencode CLI tidak ditemukan di PATH."
  exit 2
fi

if ! command -v jq >/dev/null 2>&1; then
  echo "::error::jq dibutuhkan untuk membaca event JSON OpenCode."
  exit 2
fi

mkdir -p "$state_dir" "$(dirname "$recap_file")"
: > "$execution_log"

checkpoint_dir="$state_dir/checkpoint"
mkdir -p "$checkpoint_dir"

base_sha="${OPENCODE_BASE_SHA:-}"
if [[ -z "$base_sha" && -s "$checkpoint_dir/base-sha.txt" ]]; then
  base_sha="$(<"$checkpoint_dir/base-sha.txt")"
fi
if [[ -z "$base_sha" ]]; then
  base_sha="$(git rev-parse HEAD)"
fi
if [[ -s "$checkpoint_dir/base-sha.txt" && "$(<"$checkpoint_dir/base-sha.txt")" != "$base_sha" ]]; then
  echo "::warning::Checkpoint milik commit lain; checkpoint lama dibuang."
  rm -rf "$checkpoint_dir"
  mkdir -p "$checkpoint_dir"
fi
printf '%s\n' "$base_sha" > "$checkpoint_dir/base-sha.txt"

session_id=""
if [[ -s "$checkpoint_dir/session-id.txt" ]]; then
  session_id="$(<"$checkpoint_dir/session-id.txt")"
fi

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

  if [[ -n "$session_id" ]]; then
    printf '%s\n' "$session_id" > "$checkpoint_dir/session-id.txt"
    command_status=$?
    if (( command_status != 0 && checkpoint_status == 0 )); then
      checkpoint_status="$command_status"
    fi
  fi

  return "$checkpoint_status"
}

extract_session_id() {
  jq -Rsr '
    [split("\n")[] | fromjson? | select(.sessionID != null) | .sessionID]
    | last // empty
  ' "$1"
}

extract_last_text() {
  jq -Rsr '
    [split("\n")[] | fromjson? | select(.type == "text") | (.part.text // empty)]
    | last // empty
  ' "$1"
}

has_error_event() {
  jq -Rsr '
    [split("\n")[] | fromjson? | select(.type == "error")] | length > 0
  ' "$1"
}

classify_failure() {
  local command_status="$1"
  local tee_status="$2"
  local log_file="$3"

  if (( command_status == 124 )); then
    echo "attempt timed out after ${attempt_timeout_minutes} minute(s)"
  elif (( command_status == 137 || command_status == 143 )); then
    echo "attempt was terminated by a signal"
  elif (( tee_status != 0 )); then
    echo "failed to capture the OpenCode output stream"
  elif [[ "$(has_error_event "$log_file")" == "true" ]]; then
    echo "OpenCode reported an API or model error"
  elif grep -q "Session not found" "$log_file" 2>/dev/null; then
    echo "OpenCode could not find the saved session"
  elif (( command_status != 0 )); then
    echo "OpenCode exited with status $command_status"
  else
    echo "session ended without a successful completion signal"
  fi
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
  local resumed_count="$5"
  local final_content=""

  if [[ -s "$last_message_file" ]]; then
    final_content="$(tail -n 200 "$last_message_file")"
  elif [[ -s "$recap_file" ]]; then
    final_content="$(tail -n 200 "$recap_file")"
  else
    final_content="No final response was produced. See the opencode-recovery diagnostic artifact."
  fi

  {
    echo "OpenCode recovery result: $result"
    echo "Attempts used: $attempts_used/$max_attempts"
    echo "Resume turns: $resumed_count"
    echo "Model: $model"
    if [[ -n "$session_id" ]]; then
      echo "Session ID: $session_id"
    else
      echo "Session ID: unavailable"
    fi
    if [[ -n "$reason" ]]; then
      echo "Last status: $reason"
    fi
    echo
    echo "Final OpenCode response:"
    printf '%s\n' "$final_content"
  } > "$recap_file"

  cp "$recap_file" "$state_dir/summary-$run_label.txt"
}

last_message_file=""
last_failure=""
resume_count=0

for (( attempt = 1; attempt <= max_attempts; attempt++ )); do
  attempt_log="$state_dir/attempt-${run_label}-${attempt}.jsonl"
  last_message_file="$state_dir/last-message-${run_label}-${attempt}.txt"
  rm -f "$last_message_file"

  recovery_prompt="The previous OpenCode execution did not finish successfully. Continue the original task in this same session from the current workspace state. Inspect the transcript and existing edits first. Do not restart completed work, duplicate changes, or revert correct progress. Finish only the remaining work and run appropriate verification. If some content or operation was blocked by a safety/content policy, do not bypass the policy; continue the allowed parts and use a safe, compliant alternative. If the task is already complete, verify it and return the final summary. Previous failure: ${last_failure:-workflow interruption or restored session}."

  if [[ -n "$session_id" ]]; then
    mode="resume session $session_id"
    command=(opencode run --model "$model" --agent "$agent" --auto --session "$session_id" --format json)
    prompt_input="$state_dir/recovery-${run_label}-${attempt}.md"
    printf '%s\n' "$recovery_prompt" > "$prompt_input"
    resume_count=$((resume_count + 1))
  else
    mode="start initial session"
    command=(opencode run --model "$model" --agent "$agent" --auto --format json)
    prompt_input="$prompt_file"
  fi

  {
    echo
    echo "===== OpenCode attempt $attempt/$max_attempts: $mode ====="
  } | tee -a "$execution_log"

  set +e
  timeout --signal=TERM --kill-after=30s "${attempt_timeout_minutes}m" \
    "${command[@]}" < "$prompt_input" 2>&1 | tee "$attempt_log"
  pipeline_status=("${PIPESTATUS[@]}")
  set -e

  command_status="${pipeline_status[0]}"
  tee_status="${pipeline_status[1]}"
  cat "$attempt_log" >> "$execution_log"

  discovered_session_id="$(extract_session_id "$attempt_log")"
  if [[ -n "$discovered_session_id" ]]; then
    session_id="$discovered_session_id"
    printf '%s\n' "$session_id" > "$checkpoint_dir/session-id.txt"
  fi

  extract_last_text "$attempt_log" > "$last_message_file"

  if grep -q "Session not found" "$attempt_log" 2>/dev/null; then
    echo "::warning::Sesi OpenCode tersimpan tidak ditemukan; attempt berikutnya memulai sesi baru."
    session_id=""
    rm -f "$checkpoint_dir/session-id.txt"
  fi

  set +e
  checkpoint_worktree
  checkpoint_status=$?
  set -e
  if (( checkpoint_status != 0 )); then
    echo "::warning::Could not persist the worktree checkpoint (exit $checkpoint_status)"
  fi

  error_event="$(has_error_event "$attempt_log")"

  if (( command_status == 0 && tee_status == 0 )) && [[ "$error_event" != "true" ]]; then
    echo "OpenCode completed successfully on attempt $attempt."
    write_summary "success" "$attempt" "completed" "$last_message_file" "$resume_count"
    exit 0
  fi

  last_failure="$(classify_failure "$command_status" "$tee_status" "$attempt_log")"
  echo "::warning::OpenCode attempt $attempt failed: $last_failure"

  if (( attempt < max_attempts )); then
    delay="$(retry_delay "$attempt")"
    echo "Resuming the same OpenCode session after ${delay}s backoff."
    if (( delay > 0 )); then
      sleep "$delay"
    fi
  fi
done

write_summary "failed" "$max_attempts" "$last_failure" "$last_message_file" "$resume_count"
echo "::error::OpenCode did not complete after $max_attempts attempts. The session and worktree checkpoint were preserved."
exit 1
