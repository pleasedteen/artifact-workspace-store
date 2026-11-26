#!/usr/bin/env bash
# End-to-end offline verification for SnapVault.
# Demonstrates: sublinear rebase metadata access, conflicts, GC interleaving,
# SIGKILL/reopen atomicity, and corruption isolation.

set -euo pipefail

ROOT=$(CDPATH= cd -P "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
WORK=$(mktemp -d "${TMPDIR:-/tmp}/snapvault-verify.XXXXXX")
VAULT="$WORK/vault"
trap 'rm -rf "$WORK"' EXIT
START_SECONDS=$SECONDS

sv() {
  "$ROOT/bin/sv" --home "$VAULT" "$@"
}

section() {
  printf '\n== %s ==\n' "$1"
}

key_value() {
  sed -n "s/^$2=//p" | head -n 1
}

version_value() {
  key_value /dev/stdin version
}

expect_failure_code() {
  local expected=$1
  shift
  set +e
  "$@"
  local rc=$?
  set -e
  if [[ $rc -ne $expected ]]; then
    echo "expected exit code $expected, got $rc: $*" >&2
    exit 1
  fi
}

section "0. offline setup"
echo "root=$ROOT"
echo "work=$WORK"
node --version
sv init >/dev/null

V1_OUT=$(sv import "$ROOT/fixtures/v1" -m old-baseline)
V1=$(printf '%s\n' "$V1_OUT" | key_value /dev/stdin version)
V2_OUT=$(sv import "$ROOT/fixtures/v2" -m new-baseline)
V2=$(printf '%s\n' "$V2_OUT" | key_value /dev/stdin version)
echo "imported $V1 and $V2"

sv restore "$V1" "$WORK/restore-v1" >/dev/null
grep -q 'old-1' "$WORK/restore-v1/README.md"
echo "healthy_full_restore=ok"

section "1. same-result merge, independent save-as, and dedup"
sv workspace create clean --base "$V1" >/dev/null
SAME_WRITE=$(sv workspace write clean src/same.txt "$ROOT/fixtures/workspace/same-result.txt")
SAME_WRITE_HASH=$(printf '%s\n' "$SAME_WRITE" | key_value /dev/stdin hash)
V2_SAME_HASH=$(sv locate "$V2" src/same.txt | key_value /dev/stdin hash)
[[ "$SAME_WRITE_HASH" == "$V2_SAME_HASH" ]]
echo "dedup_shared_hash=$SAME_WRITE_HASH"

sv workspace write clean src/work-only.txt --text 'workspace-only-content' >/dev/null
sv rebase clean "$V2" | tee "$WORK/clean-rebase.out"
grep -q '^dropped_edits=1$' "$WORK/clean-rebase.out"
grep -q '^kept_edits=1$' "$WORK/clean-rebase.out"

SAVED_OUT=$(sv save-as clean -m clean-snapshot)
SAVED=$(printf '%s\n' "$SAVED_OUT" | key_value /dev/stdin version)
sv restore "$SAVED" "$WORK/restore-saved" >/dev/null
grep -q 'workspace-only-content' "$WORK/restore-saved/src/work-only.txt"
echo "save_as_restore=ok saved=$SAVED"

sv workspace write clean after-save.txt --text 'later edit must not alter saved version' >/dev/null
if sv cat "$SAVED" after-save.txt >/dev/null 2>&1; then
  echo "saved version was mutated by a later workspace edit" >&2
  exit 1
fi
sv workspace cat clean after-save.txt | grep -q 'later edit'
echo "save_as_independence=ok"

STATS=$(sv stats)
PHYS=$(printf '%s\n' "$STATS" | key_value /dev/stdin physicalFiles)
ROWS=$(printf '%s\n' "$STATS" | key_value /dev/stdin blobRows)
[[ "$PHYS" == "$ROWS" ]]
echo "dedup_store_rows=$ROWS physical_blobs=$PHYS"

section "2. conflict and illegal-directory report; workspace stays intact"
sv workspace create conflict --base "$V1" >/dev/null
sv workspace write conflict src/app.ts "$ROOT/fixtures/workspace/app.work.ts" >/dev/null
sv workspace write conflict src/same.txt "$ROOT/fixtures/workspace/same-result.txt" >/dev/null
sv workspace rm conflict delete-me.txt >/dev/null
sv workspace write conflict dup/path/new.txt "$ROOT/fixtures/workspace/nested-new.txt" >/dev/null

set +e
sv rebase conflict "$V2" >"$WORK/conflict.out" 2>&1
CONFLICT_RC=$?
set -e
if [[ $CONFLICT_RC -ne 2 ]]; then
  cat "$WORK/conflict.out" >&2
  echo "expected rebase conflict exit 2, got $CONFLICT_RC" >&2
  exit 1
fi
cat "$WORK/conflict.out"
grep -q 'src/app.ts' "$WORK/conflict.out"
grep -q 'delete-me.txt' "$WORK/conflict.out"
grep -q 'dup -> dup/path/new.txt' "$WORK/conflict.out"
sv workspace open conflict | grep -q '^base=v1$'
sv workspace open conflict | grep -q '^edits=4$'
sv workspace cat conflict src/app.ts | grep -q 'duty-offline'
echo "conflict_abort_atomic=ok"

section "3. sublinear open/rebase metadata path-record counts"
run_scale_case() {
  local n=$1
  local v1dir="$WORK/scale-${n}-v1"
  local v2dir="$WORK/scale-${n}-v2"
  node "$ROOT/scripts/make-scale.mjs" "$v1dir" "$v2dir" "$n" >/dev/null

  local imp1 imp2 b1 b2
  imp1=$(sv import "$v1dir" -m "scale-$n-old")
  imp2=$(sv import "$v2dir" -m "scale-$n-new")
  b1=$(printf '%s\n' "$imp1" | key_value /dev/stdin version)
  b2=$(printf '%s\n' "$imp2" | key_value /dev/stdin version)

  sv workspace create "scale$n" --base "$b1" >/dev/null
  cp "$v2dir/files/file-000001.txt" "$WORK/same-$n.txt"
  sv workspace write "scale$n" files/file-000001.txt "$WORK/same-$n.txt" >/dev/null
  sv workspace write "scale$n" src/local-only.txt --text 'fixed local edit' >/dev/null

  local open_out check_out rebase_out
  open_out=$(sv workspace open "scale$n")
  check_out=$(sv rebase-check "scale$n" "$b2")
  rebase_out=$(sv rebase "scale$n" "$b2")
  echo "$check_out" | grep -E '^(REBASE_CHECKED_PATH_RECORDS|rebase_version_entry_records|rebase_edit_path_records)='

  SCALE_VERSION_RECORDS=$((n + 1)) # n files plus the explicit files/ directory
  SCALE_OPEN_COUNT=$(printf '%s\n' "$open_out" | key_value /dev/stdin open_checked_path_records)
  SCALE_REBASE_COUNT=$(printf '%s\n' "$check_out" | key_value /dev/stdin REBASE_CHECKED_PATH_RECORDS)
  printf '%s\n' "$rebase_out" | grep -q '^dropped_edits=1$'
}

run_scale_case 200
SMALL_VERSION_RECORDS=$SCALE_VERSION_RECORDS
SMALL_OPEN=$SCALE_OPEN_COUNT
SMALL_REBASE=$SCALE_REBASE_COUNT

run_scale_case 2000
LARGE_VERSION_RECORDS=$SCALE_VERSION_RECORDS
LARGE_OPEN=$SCALE_OPEN_COUNT
LARGE_REBASE=$SCALE_REBASE_COUNT

echo "SCALE_RESULT small_paths=$SMALL_VERSION_RECORDS open_records=$SMALL_OPEN rebase_checked=$SMALL_REBASE"
echo "SCALE_RESULT large_paths=$LARGE_VERSION_RECORDS open_records=$LARGE_OPEN rebase_checked=$LARGE_REBASE"
if [[ "$SMALL_OPEN" != "$LARGE_OPEN" || "$SMALL_REBASE" != "$LARGE_REBASE" ]]; then
  echo "path-record access grew with directory scale for a fixed edit set" >&2
  exit 1
fi
echo "sublinear_path_record_growth=ok constant_checked=$LARGE_REBASE"

section "4. delete base version, pinned reads, and interleaved GC"
sv workspace create pin --base "$V1" >/dev/null
sv workspace create crashws --base "$V1" >/dev/null
sv workspace write crashws crash-note.txt --text 'crash boundary note' >/dev/null

G_OUT=$(sv import "$ROOT/fixtures/garbage" -m garbage)
G=$(printf '%s\n' "$G_OUT" | key_value /dev/stdin version)
GARBAGE_BLOB=$(sv locate "$G" gc-only.txt | key_value /dev/stdin blob_path)
sv delete-version "$G" >/dev/null

DELETE_V1=$(sv delete-version "$V1")
printf '%s\n' "$DELETE_V1" | grep -q 'pinned_by_workspaces=.*conflict'
printf '%s\n' "$DELETE_V1" | grep -q 'pinned_by_workspaces=.*pin'
if sv cat "$V1" README.md >/dev/null 2>&1; then
  echo "deleted version should not be directly readable" >&2
  exit 1
fi
sv workspace cat pin README.md | grep -q 'old-1'
echo "deleted_base_workspace_read=ok"

GC_LOG="$WORK/gc-interleave.log"
: >"$GC_LOG"
WRITE_PIDS=()
for i in $(seq 1 16); do
  printf 'interleave-%s\n' "$i" >"$WORK/inter-$i.txt"
  "$ROOT/bin/sv" --home "$VAULT" workspace write pin "inter/file-$i.txt" "$WORK/inter-$i.txt" >/dev/null 2>&1 &
  WRITE_PIDS+=($!)
done

GC_PIDS=()
for j in $(seq 1 6); do
  "$ROOT/bin/sv" --home "$VAULT" gc >>"$GC_LOG" 2>&1 &
  GC_PIDS+=($!)
  sleep 0.08
done

WRITE_FAILURES=0
for pid in "${WRITE_PIDS[@]}"; do
  if ! wait "$pid"; then WRITE_FAILURES=$((WRITE_FAILURES + 1)); fi
done
GC_FAILURES=0
for pid in "${GC_PIDS[@]}"; do
  if ! wait "$pid"; then GC_FAILURES=$((GC_FAILURES + 1)); fi
done
[[ $WRITE_FAILURES -eq 0 ]]
[[ $GC_FAILURES -eq 0 ]]
sv gc >/dev/null
if [[ -e "$GARBAGE_BLOB" ]]; then
  echo "GC did not release unreachable blob: $GARBAGE_BLOB" >&2
  exit 1
fi
sv workspace cat pin README.md | grep -q 'old-1'
sv workspace cat pin inter/file-8.txt | grep -q 'interleave-8'
sv workspace export pin "$WORK/pin-export" >/dev/null
for i in $(seq 1 16); do test -f "$WORK/pin-export/inter/file-$i.txt"; done
grep -q 'reachable_blobs=' "$GC_LOG"
echo "gc_interleave=ok parallel_writes=16 parallel_gc=6 garbage_released=yes pinned_workspace_read=ok"

section "5. SIGKILL during save-as and rebase; reopen shows complete state"
count_all_versions() {
  sv versions --all | tail -n +2 | wc -l | tr -d ' '
}
BEFORE_ALL=$(count_all_versions)

set +e
SV_FAULT=save-before-commit "$ROOT/bin/sv" --home "$VAULT" save-as crashws -m killed-save >"$WORK/kill-save.out" 2>&1
SAVE_KILL_RC=$?
set -e
[[ $SAVE_KILL_RC -eq 137 ]]
AFTER_SAVE_KILL=$(count_all_versions)
[[ "$BEFORE_ALL" == "$AFTER_SAVE_KILL" ]]
sv workspace open crashws | grep -q '^base=v1$'
sv workspace open crashws | grep -q '^edits=1$'
echo "save_sigkill_atomic=ok rc=$SAVE_KILL_RC"

set +e
SV_FAULT=rebase-before-commit "$ROOT/bin/sv" --home "$VAULT" rebase crashws "$V2" >"$WORK/kill-rebase.out" 2>&1
REBASE_KILL_RC=$?
set -e
[[ $REBASE_KILL_RC -eq 137 ]]
sv workspace open crashws | grep -q '^base=v1$'
sv workspace open crashws | grep -q '^edits=1$'
echo "rebase_sigkill_atomic=ok rc=$REBASE_KILL_RC"

sv rebase crashws "$V2" | grep -q '^REBASE_CHECKED_PATH_RECORDS='
RECOVERED_OUT=$(sv save-as crashws -m recovered-after-kill)
RECOVERED=$(printf '%s\n' "$RECOVERED_OUT" | key_value /dev/stdin version)
sv workspace cat crashws crash-note.txt | grep -q 'crash boundary note'
sv restore "$RECOVERED" "$WORK/recovered-restore" >/dev/null
grep -q 'crash boundary note' "$WORK/recovered-restore/crash-note.txt"
echo "reopen_continue_and_save=ok recovered=$RECOVERED recovered_restore=ok"

G2_OUT=$(sv import "$ROOT/fixtures/garbage" -m garbage-crash)
G2=$(printf '%s\n' "$G2_OUT" | key_value /dev/stdin version)
sv delete-version "$G2" >/dev/null
set +e
SV_FAULT=gc-mid-delete "$ROOT/bin/sv" --home "$VAULT" gc >"$WORK/gc-kill.out" 2>&1
GC_KILL_RC=$?
set -e
[[ $GC_KILL_RC -eq 137 ]]
GC_RERUN=$(sv gc)
printf '%s\n' "$GC_RERUN" | grep -q '^deleted_blob_rows=1$'
echo "gc_sigkill_rerunnable=ok rc=$GC_KILL_RC"

section "6. corruption detection and isolation"
CVER_OUT=$(sv import "$ROOT/fixtures/v1" -m corruption-target)
CVER=$(printf '%s\n' "$CVER_OUT" | key_value /dev/stdin version)
CORRUPT_LOC=$(sv locate "$CVER" data/corrupt-me.txt)
CORRUPT_BLOB=$(printf '%s\n' "$CORRUPT_LOC" | key_value /dev/stdin blob_path)
chmod u+w "$CORRUPT_BLOB"
printf 'external tamper\n' >>"$CORRUPT_BLOB"

set +e
sv cat "$CVER" data/corrupt-me.txt >"$WORK/bad-cat.out" 2>"$WORK/bad-cat.err"
BAD_RC=$?
set -e
[[ $BAD_RC -eq 3 ]]
grep -q "受损路径: $CVER:data/corrupt-me.txt" "$WORK/bad-cat.err"
cat "$WORK/bad-cat.err"

HEALTHY=$(sv cat "$CVER" data/healthy.txt)
[[ "$HEALTHY" == *'healthy fixture content: alpha'* ]]
echo "healthy_path_still_readable=ok"

rm -rf "$WORK/bad-restore"
set +e
sv restore "$CVER" "$WORK/bad-restore" >"$WORK/bad-restore.out" 2>"$WORK/bad-restore.err"
RESTORE_RC=$?
set -e
[[ $RESTORE_RC -eq 3 ]]
if [[ -e "$WORK/bad-restore" ]]; then
  echo "corrupt full restore unexpectedly delivered a directory" >&2
  exit 1
fi
grep -q '整版校验失败' "$WORK/bad-restore.err"
grep -q 'data/corrupt-me.txt' "$WORK/bad-restore.err"
echo "full_restore_waits_for_verification=ok"

section "7. final repository stats"
sv stats

ELAPSED=$((SECONDS - START_SECONDS))
echo "VERIFY_OK elapsed_seconds=$ELAPSED work=$WORK"
if (( ELAPSED >= 80 )); then
  echo "verification took $ELAPSED seconds, exceeding 80" >&2
  exit 1
fi
