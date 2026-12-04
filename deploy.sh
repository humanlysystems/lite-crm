#!/usr/bin/env sh
# Deploys Lite CRM to your Cloudflare account. The work is in scripts/deploy.mjs, which runs the same on
# macOS, Linux and Windows (node scripts/deploy.mjs); this wrapper keeps ./deploy.sh working.
#   ./deploy.sh                production; asks where it runs and who the first Admin is
#   ./deploy.sh staging        a separate copy on workers.dev
#   ./deploy.sh --dry-run      build, check and bundle only; uploads nothing
set -eu
cd "$(dirname "$0")"
exec node scripts/deploy.mjs "$@"
