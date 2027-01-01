#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"

APP_DIR="${DESIGN_MAP_APP_DIR:-/data/apps/design-map}"
DATA_DIR="${DATA_PATH:-${APP_DIR}/data}"
REPOS_DIR="${REPOS_PATH:-${APP_DIR}/repos}"
PORT="${PORT:-8796}"
ENV_FILE="${APP_DIR}/.env"

if ! command -v docker >/dev/null 2>&1; then
  echo "error: docker is required but not installed" >&2
  exit 1
fi

if ! docker compose version >/dev/null 2>&1; then
  echo "error: docker compose plugin is required" >&2
  exit 1
fi

mkdir -p "${APP_DIR}" "${DATA_DIR}/dialogues" "${REPOS_DIR}"

if [ ! -f "${DATA_DIR}/projects.json" ]; then
  printf '{\n  "version": 1,\n  "projects": []\n}\n' > "${DATA_DIR}/projects.json"
fi

if [ ! -f "${ENV_FILE}" ]; then
  cat > "${ENV_FILE}" <<EOF
DATA_PATH=${DATA_DIR}
REPOS_PATH=${REPOS_DIR}
PORT=${PORT}
EOF
fi

docker compose \
  --project-directory "${REPO_ROOT}" \
  --env-file "${ENV_FILE}" \
  -f "${REPO_ROOT}/compose.yaml" \
  up -d --build

# Install systemd user timer to keep mounted repos fast-forward synced
if command -v systemctl >/dev/null 2>&1 && systemctl --user status >/dev/null 2>&1; then
  USER_SYSTEMD_DIR="${HOME}/.config/systemd/user"
  mkdir -p "${USER_SYSTEMD_DIR}"
  chmod +x "${SCRIPT_DIR}/sync-repos.sh"

  cat > "${USER_SYSTEMD_DIR}/design-map-sync.service" <<EOF
[Unit]
Description=Fast-forward sync design-map hub repositories
After=network-online.target
Wants=network-online.target

[Service]
Type=oneshot
Environment=DESIGN_MAP_APP_DIR=${APP_DIR}
Environment=REPOS_PATH=${REPOS_DIR}
ExecStart=${SCRIPT_DIR}/sync-repos.sh
EOF

  cat > "${USER_SYSTEMD_DIR}/design-map-sync.timer" <<EOF
[Unit]
Description=Periodically sync design-map hub repositories

[Timer]
OnBootSec=1min
OnUnitActiveSec=2min
RandomizedDelaySec=15s
Persistent=true

[Install]
WantedBy=timers.target
EOF

  systemctl --user daemon-reload
  systemctl --user enable --now design-map-sync.timer
fi

cat <<EOF

design-map hub is running on http://127.0.0.1:${PORT}

Data directory:      ${DATA_DIR}
Private dialogues:   ${DATA_DIR}/dialogues/<project-id>/  (local-only, never served publicly)
Read-only repos:     ${REPOS_DIR}
Auto-sync script:    ${SCRIPT_DIR}/sync-repos.sh (every 2m via systemd --user timer)

Next steps on core:
  1. Expose privately over Tailscale Serve:
     tailscale serve --bg --https=443 http://127.0.0.1:${PORT}
     # Or mount under a subpath if port 443 already serves another app:
     # tailscale serve --bg --https=443 --set-path=/design-map http://127.0.0.1:${PORT}

  2. Clone or mount each repo with .design-map/ into ${REPOS_DIR}/<repo-name>, then register it:
     docker exec design-map node bin/design-map.mjs project add /repos/<repo-name> --data /data

  3. Verify health:
     curl -fsS http://127.0.0.1:${PORT}/api/health
EOF
