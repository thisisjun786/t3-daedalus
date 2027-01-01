#!/usr/bin/env bash
set -euo pipefail

APP_DIR="${DESIGN_MAP_APP_DIR:-/data/apps/design-map}"
REPOS_DIR="${REPOS_PATH:-${APP_DIR}/repos}"
LOCK_FILE="${DESIGN_MAP_SYNC_LOCK:-/tmp/design-map-sync.lock}"

if [ ! -d "${REPOS_DIR}" ]; then
  echo "design-map-sync: repos dir not found: ${REPOS_DIR}" >&2
  exit 0
fi

if command -v flock >/dev/null 2>&1; then
  exec 9>"${LOCK_FILE}"
  if ! flock -n 9; then
    exit 0
  fi
fi

export GIT_TERMINAL_PROMPT=0

failures=0

for repo in "${REPOS_DIR}"/*; do
  [ -d "${repo}/.git" ] || [ -f "${repo}/.git" ] || continue
  name="$(basename "${repo}")"

  if [ -n "$(git -C "${repo}" status --porcelain 2>/dev/null || true)" ]; then
    echo "design-map-sync: skipping dirty repo ${name}" >&2
    continue
  fi

  branch="$(git -C "${repo}" symbolic-ref --quiet --short HEAD 2>/dev/null || true)"
  if [ -z "${branch}" ]; then
    echo "design-map-sync: skipping detached HEAD in ${name}" >&2
    continue
  fi

  before="$(git -C "${repo}" rev-parse --short HEAD 2>/dev/null || echo unknown)"

  if ! git -C "${repo}" fetch --quiet origin "+refs/heads/${branch}:refs/remotes/origin/${branch}"; then
    echo "design-map-sync: fetch failed for ${name} (kept ${before})" >&2
    failures=$((failures + 1))
    continue
  fi

  upstream="origin/${branch}"
  if ! git -C "${repo}" merge --ff-only --quiet "${upstream}"; then
    echo "design-map-sync: non-fast-forward in ${name} (kept ${before})" >&2
    failures=$((failures + 1))
    continue
  fi

  after="$(git -C "${repo}" rev-parse --short HEAD 2>/dev/null || echo unknown)"
  if [ "${before}" != "${after}" ]; then
    echo "design-map-sync: updated ${name} ${before} -> ${after}"
  fi
done

if [ "${failures}" -gt 0 ]; then
  exit 1
fi
