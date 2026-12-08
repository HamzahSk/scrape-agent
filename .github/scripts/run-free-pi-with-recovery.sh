#!/usr/bin/env bash
# Menjalankan pi (free-pi provider) dengan retry + resume sesi.
#
# Alurnya sama dengan .github/scripts/run-codex-with-recovery.sh:
#   1. setiap attempt dicatat sebagai JSONL (pi --mode json)
#   2. jika gagal (timeout / API error / output terpotong), attempt berikutnya
#      melanjutkan sesi yang sama (--session-id) dengan prompt pemulihan
#   3. worktree di-checkpoint (patch + untracked) setiap attempt supaya
#      progres tidak hilang kalau runner mati
#   4. recap `ai-response-recap.txt` berisi hasil akhir + status pemulihan
#
# Pemakaian:
#   FREEPI_HOME=... bash .github/scripts/run-free-pi-with-recovery.sh prompt.md

set -Eeuo pipefail

prompt_file="${1:-prompt.md}"
max_attempts="${FREEPI_MAX_ATTEMPTS:-4}"
attempt_timeout_minutes="${FREEPI_ATTEMPT_TIMEOUT_MINUTES:-45}"
retry_base_seconds="${FREEPI_RETRY_BASE_SECONDS:-15}"
retry_max_seconds="${FREEPI_RETRY_MAX_SECONDS:-120}"
model="${FREEPI_MODEL:-particle}"
thinking="${FREEPI_THINKING:-low}"
tools="${FREEPI_TOOLS:-}"
approve="${FREEPI_APPROVE:-0}"
recap_file="${FREEPI_RECAP_FILE:-ai-response-recap.txt}"
state_dir="${FREEPI_RECOVERY_DIR:-${RUNNER_TEMP:-/tmp}/freepi-recovery}"
run_label="${GITHUB_RUN_ATTEMPT:-local}"
execution_log="$state_dir/execution-$run_label.log"
events_tool=".github/free-pi/events.mjs"

: "${FREEPI_HOME:?FREEPI_HOME must point to a persistent directory for session recovery}"

for value_name in max_attempts attempt_timeout_minutes retry_base_seconds retry_max_seconds; do
  value="${!value_name}"
  if [[ ! "$value" =~ ^[0-9]+$ ]]; then
    echo "::error::$value_name must be a non-negative integer, got: $value"
    exit 2
  fi
done

if (( max_attempts < 1 || attempt_timeout_minutes < 1 )); then
  echo "::error::FREEPI_MAX_ATTEMPTS and FREEPI_ATTEMPT_TIMEOUT_MINUTES must be greater than zero"
  exit 2
fi

if [[ ! -f "$prompt_file" ]]; then
  echo "::error::Prompt file not found: $prompt_file"
  exit 2
fi

if [[ ! -f "$events_tool" ]]; then
  echo "::error::Missing $events_tool (run this script from the repository root)"
  exit 2
fi

mkdir -p "$FREEPI_HOME" "$FREEPI_HOME/sessions" "$state_dir" "$(dirname "$recap_file")"
: > "$execution_log"

checkpoint_dir="$FREEPI_HOME/recovery-checkpoint"
mkdir -p "$checkpoint_dir"

base_sha="${FREEPI_BASE_SHA:-}"
if [[ -z "$base_sha" && -s "$checkpoint_dir/base-sha.txt" ]]; then
  base_sha="$(<"$checkpoint_dir/base-sha.txt")"
fi
if [[ -z "$base_sha" ]]; then
  base_sha="$(git rev-parse HEAD)"
fi
printf '%s\n' "$base_sha" > "$checkpoint_dir/base-sha.txt"

# Satu sesi per run; dipakai ulang oleh semua attempt dalam run yang sama.
# Aturan (lihat .github/workflows/free-pi.yml "Check <freepi> marker"):
#   - Ada marker <freepi: id> di prompt  -> resume sesi itu (satu-satunya cara).
#   - Selain itu (marker <freepi> atau tanpa marker) -> sesi BARU: sesi lama
#     dibersihkan dari cache lokal/checkpoint dan id baru dibuat.
# Tidak ada lagi fallback ke checkpoint session-id.txt, karena itu yang membuat
# run tanpa session id ikut melanjutkan sesi run sebelumnya.
session_id=""
if [[ "${FREEPI_FORCE_NEW_SESSION:-0}" != "1" && -n "${FREEPI_SESSION_ID:-}" ]]; then
  session_id="$FREEPI_SESSION_ID"
  if [[ ! "$session_id" =~ ^[A-Za-z0-9._-]+$ ]]; then
    echo "::error::FREEPI_SESSION_ID tidak valid: '$session_id' (hanya huruf, angka, titik, strip, underscore)."
    exit 2
  fi
fi

if [[ -z "$session_id" ]]; then
  # Sesi baru: buang transcript sesi lama + checkpoint milik sesi lama supaya
  # tidak ada yang bisa di-resume dan cache tidak menumpuk.
  if [[ -d "$FREEPI_HOME/sessions" ]]; then
    find "$FREEPI_HOME/sessions" -mindepth 1 -maxdepth 1 -exec rm -rf {} + 2>/dev/null || true
    echo "Sesi lama dibersihkan dari cache: $FREEPI_HOME/sessions"
  fi
  rm -f "$checkpoint_dir/session-id.txt" \
        "$checkpoint_dir/worktree.patch" \
        "$checkpoint_dir/untracked-files.tar.gz" \
        "$checkpoint_dir/untracked-files.list" 2>/dev/null || true

  session_id="freepi-${GITHUB_RUN_ID:-local}-${GITHUB_RUN_ATTEMPT:-1}-$(date -u +%Y%m%dT%H%M%SZ)"
  echo "Memulai sesi baru: $session_id"
else
  echo "Melanjutkan sesi: $session_id"
fi
printf '%s\n' "$session_id" > "$checkpoint_dir/session-id.txt"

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

  return "$checkpoint_status"
}

write_summary() {
  local result="$1"
  local attempts_used="$2"
  local reason="$3"
  local last_message_file="$4"
  local resumed_count="$5"

  {
    echo "free-pi recovery result: $result"
    echo "Model: free-pi/$model"
    echo "Attempts used: $attempts_used/$max_attempts"
    echo "Resume turns: $resumed_count"
    echo "Session ID: $session_id"
    if [[ -n "$reason" ]]; then
      echo "Last status: $reason"
    fi
    echo
    echo "Final response:"
    if [[ -s "$last_message_file" ]]; then
      cat "$last_message_file"
    else
      echo "No final response was produced. See the freepi-recovery diagnostic artifact."
    fi
  } > "$recap_file"

  cp "$recap_file" "$state_dir/summary-$run_label.txt"
}

session_has_history() {
  # pi menamai file sesi <timestamp>_<session-id>.jsonl; kalau file itu ada,
  # attempt berikutnya melanjutkan sesi yang sama, bukan memulai dari nol.
  find "$FREEPI_HOME/sessions" -type f -name "*${session_id}*.jsonl" -print -quit 2>/dev/null | grep -q .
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

classify_failure() {
  local command_status="$1"
  local tee_status="$2"
  local settled="$3"
  local aborted="$4"
  local errored="$5"
  local blocked="$6"

  if (( command_status == 124 )); then
    echo "attempt timed out after ${attempt_timeout_minutes} minute(s)"
  elif (( command_status == 137 || command_status == 143 )); then
    echo "attempt was terminated by a signal"
  elif (( tee_status != 0 )); then
    echo "failed to persist the free-pi event stream (tee exit $tee_status)"
  elif [[ "$errored" == "true" ]]; then
    echo "free-pi reported an API or stream error"
  elif [[ "$aborted" == "true" ]]; then
    echo "free-pi aborted the run"
  elif [[ "$blocked" == "true" ]]; then
    echo "provider reported blocked or filtered content"
  elif (( command_status != 0 )); then
    echo "pi exited with status $command_status"
  elif [[ "$settled" != "true" ]]; then
    echo "event stream ended without agent_settled"
  else
    echo "unknown interruption"
  fi
}

last_message_file=""
last_failure=""
resume_count=0

for (( attempt = 1; attempt <= max_attempts; attempt++ )); do
  attempt_log="$state_dir/attempt-${run_label}-${attempt}.jsonl"
  last_message_file="$state_dir/last-message-${run_label}-${attempt}.txt"
  rm -f "$last_message_file"

  pi_args=(
    --print
    --mode json
    --model "free-pi/${model}"
    --thinking "$thinking"
    --session-dir "$FREEPI_HOME/sessions"
    --session-id "$session_id"
  )
  # FREEPI_APPROVE=1 memuat AGENTS.md, skill, dan extension dari repo
  # (agent.approveProject di .github/free-pi/config.json). Default: tidak dimuat.
  if [[ "$approve" == "1" ]]; then
    pi_args+=(--approve)
  else
    pi_args+=(--no-approve)
  fi
  if [[ -n "$tools" ]]; then
    pi_args+=(--tools "$tools")
  fi

  recovery_prompt="The previous free-pi execution did not finish successfully. Continue the original task in this same session from the current workspace state. Inspect the transcript and existing edits first. Do not restart completed work, duplicate changes, or revert correct progress. Finish only the remaining work and run appropriate verification. If some content or operation was blocked by a safety/content policy, do not bypass the policy; continue the allowed parts and use a safe, compliant alternative. If the task is already complete, verify it and return the final summary. Previous failure: ${last_failure:-workflow interruption or restored session}."

  if session_has_history; then
    mode="resume session $session_id (attempt $attempt)"
    resume_count=$((resume_count + 1))
    {
      echo
      echo "===== free-pi attempt $attempt/$max_attempts: $mode ====="
    } | tee -a "$execution_log"

    # Resume sesi: teruskan instruksi baru dari prompt_file (mis. perubahan
    # prompt.md dengan marker <freepi: id>) BERSAMA recovery instruction, supaya
    # model tidak mulai dari nol tapi tahu apa yang diminta sekarang.
    resume_full_prompt="$(cat "$prompt_file" 2>/dev/null || true)"
    if [[ -n "$resume_full_prompt" ]]; then
      resume_input="RESUMED TASK (dari prompt.md / prompt input run ini):\n\n${resume_full_prompt}\n\n---\n\n${recovery_prompt}"
    else
      resume_input="$recovery_prompt"
    fi

    set +e
    timeout --signal=TERM --kill-after=30s "${attempt_timeout_minutes}m" \
      pi "${pi_args[@]}" "$resume_input" 2>&1 | tee "$attempt_log"
    pipeline_status=("${PIPESTATUS[@]}")
    set -e
  else
    mode="start initial session $session_id"
    {
      echo
      echo "===== free-pi attempt $attempt/$max_attempts: $mode ====="
    } | tee -a "$execution_log"

    set +e
    timeout --signal=TERM --kill-after=30s "${attempt_timeout_minutes}m" \
      pi "${pi_args[@]}" < "$prompt_file" 2>&1 | tee "$attempt_log"
    pipeline_status=("${PIPESTATUS[@]}")
    set -e
  fi

  command_status="${pipeline_status[0]}"
  tee_status="${pipeline_status[1]}"
  cat "$attempt_log" >> "$execution_log"

  node "$events_tool" last-message "$attempt_log" > "$last_message_file" || true

  status_output="$(node "$events_tool" status "$attempt_log" || true)"
  settled="false"; aborted="false"; errored="false"; blocked="false"; turns="0"
  while IFS='=' read -r key value; do
    case "$key" in
      settled) settled="$value" ;;
      aborted) aborted="$value" ;;
      errored) errored="$value" ;;
      blocked) blocked="$value" ;;
      turns) turns="$value" ;;
      *) ;;
    esac
  done <<< "$status_output"

  set +e
  checkpoint_worktree
  checkpoint_status=$?
  set -e
  if (( checkpoint_status != 0 )); then
    echo "::warning::Could not persist the worktree checkpoint (exit $checkpoint_status)"
  fi

  echo "attempt $attempt: exit=$command_status turns=$turns settled=$settled aborted=$aborted errored=$errored blocked=$blocked"

  if (( command_status == 0 && tee_status == 0 )) \
    && [[ "$settled" == "true" && "$aborted" == "false" && "$errored" == "false" && "$blocked" == "false" ]]; then
    echo "free-pi completed successfully on attempt $attempt."
    write_summary "success" "$attempt" "completed" "$last_message_file" "$resume_count"
    exit 0
  fi

  last_failure="$(classify_failure "$command_status" "$tee_status" "$settled" "$aborted" "$errored" "$blocked")"
  echo "::warning::free-pi attempt $attempt failed: $last_failure"

  if (( attempt < max_attempts )); then
    delay="$(retry_delay "$attempt")"
    echo "Resuming the same free-pi session after ${delay}s backoff."
    if (( delay > 0 )); then
      sleep "$delay"
    fi
  fi
done

write_summary "failed" "$max_attempts" "$last_failure" "$last_message_file" "$resume_count"
echo "::error::free-pi did not complete after $max_attempts attempts. The session and worktree checkpoint were preserved."
exit 1
