#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

LEGACY_SKILLS=(
  "t3-swarm-playbook"
  "t3-neon-swarm"
  "cook-mode"
  "good-cop-bad-cop"
  "translator"
  "swarm-everything-ultra-mode"
  "review"
  "spec"
)

TARGET_DIRS=(
  "$HOME/.gemini/config/skills"
  "$HOME/.claude/skills"
  "$HOME/.codex/skills"
  "$HOME/.agents/skills"
)

if [[ -d "$HOME/.cursor/skills" ]]; then
  TARGET_DIRS+=("$HOME/.cursor/skills")
fi

DRY_RUN=false
UNINSTALL=false
WITH_CLI=false
CLI_BIN_DIR="${DAEDALUS_BIN_DIR:-$HOME/.local/bin}"

for arg in "$@"; do
  case "$arg" in
    --dry-run) DRY_RUN=true ;;
    --uninstall) UNINSTALL=true ;;
    --with-cli) WITH_CLI=true ;;
    -h|--help)
      cat <<EOF
Usage: $(basename "$0") [--dry-run] [--with-cli] [--uninstall]
Installs all skills under skills/doors/ and skills/primitives/ across local agent runtimes.
With --with-cli, also links daedalus, ddl, and design-map into \$DAEDALUS_BIN_DIR (default ~/.local/bin).
EOF
      exit 0
      ;;
    *)
      echo "Unknown option: $arg" >&2
      exit 1
      ;;
  esac
done

SKILL_PATHS=()
for group in doors primitives; do
  group_dir="$SCRIPT_DIR/skills/$group"
  [[ -d "$group_dir" ]] || continue
  for skill_dir in "$group_dir"/*; do
    [[ -f "$skill_dir/SKILL.md" ]] || continue
    SKILL_PATHS+=("$skill_dir")
  done
done

if [[ ${#SKILL_PATHS[@]} -eq 0 ]]; then
  echo "No skills found under $SCRIPT_DIR/skills" >&2
  exit 1
fi

if $UNINSTALL; then
  for dir in "${TARGET_DIRS[@]}"; do
    for src in "${SKILL_PATHS[@]}"; do
      name="$(basename "$src")"
      dest="$dir/$name"
      if [[ -e "$dest" || -L "$dest" ]]; then
        if $DRY_RUN; then
          echo "[dry-run] rm -rf $dest"
        else
          rm -rf "$dest"
          echo "Removed $dest"
        fi
      fi
    done
  done
  if $WITH_CLI; then
    for cmd in daedalus ddl design-map; do
      dest="$CLI_BIN_DIR/$cmd"
      if [[ -L "$dest" ]]; then
        if $DRY_RUN; then
          echo "[dry-run] rm -f $dest"
        else
          rm -f "$dest"
          echo "Removed CLI link $dest"
        fi
      fi
    done
  fi
  exit 0
fi

for dir in "${TARGET_DIRS[@]}"; do
  if $DRY_RUN; then
    echo "[dry-run] mkdir -p $dir"
  else
    mkdir -p "$dir"
  fi
  for old in "${LEGACY_SKILLS[@]}"; do
    old_dest="$dir/$old"
    if [[ -e "$old_dest" || -L "$old_dest" ]]; then
      if $DRY_RUN; then
        echo "[dry-run] rm -rf $old_dest"
      else
        rm -rf "$old_dest"
        echo "Cleaned legacy $old_dest"
      fi
    fi
  done
  for src in "${SKILL_PATHS[@]}"; do
    name="$(basename "$src")"
    dest="$dir/$name"
    if $DRY_RUN; then
      echo "[dry-run] cp -R $src -> $dest"
    else
      rm -rf "$dest"
      cp -R "$src" "$dest"
      echo "Installed $name -> $dest"
    fi
  done
done

if $WITH_CLI; then
  if $DRY_RUN; then
    echo "[dry-run] mkdir -p $CLI_BIN_DIR"
    echo "[dry-run] ln -sfn $SCRIPT_DIR/bin/daedalus.mjs $CLI_BIN_DIR/daedalus"
    echo "[dry-run] ln -sfn $SCRIPT_DIR/bin/daedalus.mjs $CLI_BIN_DIR/ddl"
    echo "[dry-run] ln -sfn $SCRIPT_DIR/bin/design-map.mjs $CLI_BIN_DIR/design-map"
  else
    mkdir -p "$CLI_BIN_DIR"
    chmod +x "$SCRIPT_DIR/bin/daedalus.mjs" "$SCRIPT_DIR/bin/design-map.mjs"
    ln -sfn "$SCRIPT_DIR/bin/daedalus.mjs" "$CLI_BIN_DIR/daedalus"
    ln -sfn "$SCRIPT_DIR/bin/daedalus.mjs" "$CLI_BIN_DIR/ddl"
    ln -sfn "$SCRIPT_DIR/bin/design-map.mjs" "$CLI_BIN_DIR/design-map"
    echo "Linked CLI commands (daedalus, ddl, design-map) -> $CLI_BIN_DIR"
  fi
fi

echo "Done. Installed ${#SKILL_PATHS[@]} skills across ${#TARGET_DIRS[@]} runtimes."
