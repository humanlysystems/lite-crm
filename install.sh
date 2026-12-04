#!/usr/bin/env bash
# Lite CRM installer for macOS and Linux:
#   curl -fsSL https://litecrm.org/install.sh | bash
#   curl -fsSL https://litecrm.org/install.sh | bash -s -- staging      (options go to scripts/deploy.mjs)
# Downloads Lite CRM into ./lite-crm (or $LITE_CRM_DIR), then runs the deploy, which asks where it should
# run and who the first Admin is. Running it again updates the copy and deploys again.
set -euo pipefail

REPO="https://github.com/humanlysystems/lite-crm"
ARCHIVE="https://codeload.github.com/humanlysystems/lite-crm/tar.gz/refs/heads/master"
DIR="${LITE_CRM_DIR:-lite-crm}"

die() { printf '[x] %s\n' "$*" >&2; exit 1; }

command -v node >/dev/null 2>&1 || die "Node.js 24 or later is needed: https://nodejs.org (or: brew install node)."
NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]')"
[ "$NODE_MAJOR" -ge 24 ] || die "Node.js 24 or later is needed; this is $(node -v)."
command -v npm >/dev/null 2>&1 || die "npm is needed; it comes with Node.js."

if [ -d "$DIR/.git" ]; then
  printf '[*] Updating %s...\n' "$DIR"
  git -C "$DIR" pull --ff-only
elif [ -e "$DIR" ]; then
  die "$DIR already exists and is not a git clone. Remove it, or set LITE_CRM_DIR to another folder."
elif command -v git >/dev/null 2>&1; then
  printf '[*] Downloading Lite CRM into %s...\n' "$DIR"
  git clone --depth 1 "$REPO" "$DIR"
else
  printf '[*] Downloading Lite CRM into %s (no git; later updates need a fresh download)...\n' "$DIR"
  mkdir "$DIR"
  curl -fsSL "$ARCHIVE" | tar -xz -C "$DIR" --strip-components 1
fi

cd "$DIR"
# This script arrives on stdin through the pipe, so the deploy's questions read from the terminal instead.
# With no terminal at all (CI), the deploy reads deploy.<target>.env and needs --yes.
if (exec < /dev/tty) 2>/dev/null; then
  exec node scripts/deploy.mjs "$@" < /dev/tty
fi
exec node scripts/deploy.mjs "$@"
