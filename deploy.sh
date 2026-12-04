#!/usr/bin/env bash
# Build, check and deploy Lite CRM to your own Cloudflare account.
#
#   ./deploy.sh --dry-run      build, typecheck, tests, bundle the Worker. Needs no account; uploads nothing.
#   ./deploy.sh staging        a separate copy on workers.dev with its own database, bucket and queues
#   ./deploy.sh production     the real one; asks you to type a confirmation first
#
# Before staging or production:
#   - sign in with `npx wrangler login`, or export CLOUDFLARE_API_TOKEN (and CLOUDFLARE_ACCOUNT_ID if the
#     token reaches more than one account). This script never reads, prints or stores a token.
#   - copy deploy.env.example to deploy.<target>.env and fill it in (untracked).
#   - put AUTH_SECRET and TURNSTILE_SECRET in .dev.vars (untracked); they are sent as Worker secrets via stdin.
#   - optional: ADMIN_EMAIL=you@company.example, or the untracked .admin-email file, for the first Admin.
#
# Every step is safe to repeat: resources are created only when missing, secrets are set only when missing
# (--rotate-secrets overwrites), the first Admin is added only to an empty users table.
set -Eeuo pipefail
# A trace would print secret values; keep it off even if the caller exported SHELLOPTS or BASH_ENV.
set +x

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$ROOT_DIR"

TARGET=""
DRY_RUN=false
ROTATE_SECRETS=false
for argument in "$@"; do
  case "$argument" in
    --dry-run) DRY_RUN=true ;;
    --rotate-secrets) ROTATE_SECRETS=true ;;
    staging | production) TARGET="$argument" ;;
    *) printf 'Usage: ./deploy.sh --dry-run | staging | production [--rotate-secrets]\n' >&2; exit 2 ;;
  esac
done
if ! $DRY_RUN && [[ -z "$TARGET" ]]; then
  printf 'Usage: ./deploy.sh --dry-run | staging | production [--rotate-secrets]\n' >&2
  exit 2
fi

info() { printf '[*] %s\n' "$*"; }
ok()   { printf '[ok] %s\n' "$*"; }
warn() { printf '[!] %s\n' "$*"; }
die()  { printf '[x] %s\n' "$*" >&2; exit 1; }

for tool in node npm npx; do command -v "$tool" >/dev/null 2>&1 || die "$tool is required (Node 24 or later)."; done

# --- Build and check (every mode) ---------------------------------------------------------------
[[ -d node_modules ]] || { info "Installing dependencies..."; npm ci --ignore-scripts; npm rebuild workerd esbuild; }
info "Building the web app, typechecking and running the tests..."
npm run check
info "Bundling the Worker (no upload)..."
npx wrangler deploy --dry-run --outdir "${TMPDIR:-/tmp}/lite-crm-dry-run" >/dev/null
ok "Worker bundle is valid."

if $DRY_RUN; then
  ok "Dry run finished. Nothing was uploaded."
  exit 0
fi

# --- Guards -------------------------------------------------------------------------------------
if [[ "$TARGET" == "production" ]]; then
  [[ -z "$(git status --porcelain 2>/dev/null)" ]] || die "Uncommitted changes. Production deploys only committed code."
  printf 'Deploying to PRODUCTION. Type "deploy production" to go on: '
  read -r confirmation
  [[ "$confirmation" == "deploy production" ]] || die "Not confirmed; nothing was deployed."
fi

# Resource names come from the same code the config generator uses, so they can't drift apart.
resource_name() {
  node --input-type=module -e "import { resourceNames } from './scripts/deploy-config.mjs'; process.stdout.write(resourceNames(process.argv[1])[process.argv[2]]);" "$TARGET" "$1"
}
WORKER_NAME="$(resource_name worker)"
DATABASE_NAME="$(resource_name database)"
BUCKET_NAME="$(resource_name bucket)"
QUEUE_NAME="$(resource_name queue)"
DLQ_NAME="$(resource_name deadLetterQueue)"
GENERATED_CONFIG="wrangler.$TARGET.generated.jsonc"
ENV_FILE="deploy.$TARGET.env"
DEV_VARS_FILE=".dev.vars"

info "Checking your Cloudflare sign-in..."
npx wrangler whoami >/dev/null 2>&1 || die "Wrangler is not signed in. Run: npx wrangler login (or export CLOUDFLARE_API_TOKEN)."
ok "Signed in to Cloudflare."

# --- Resources (create only what is missing) ----------------------------------------------------
# A failed listing stops the run: reading it as "nothing exists" would try to create what already does.
database_id() {
  npx wrangler d1 list --json | node -e '
    let raw = ""; process.stdin.on("data", (c) => raw += c).on("end", () => {
      const match = JSON.parse(raw).find((d) => d.name === process.argv[1]);
      process.stdout.write(match ? (match.uuid || match.id || "") : "");
    });' "$DATABASE_NAME"
}
DATABASE_ID="$(database_id)" || die "Could not list D1 databases; nothing was created."
if [[ -z "$DATABASE_ID" ]]; then
  info "Creating D1 database $DATABASE_NAME..."
  npx wrangler d1 create "$DATABASE_NAME" >/dev/null
  DATABASE_ID="$(database_id)"
fi
[[ "$DATABASE_ID" =~ ^[0-9a-f-]{36}$ ]] || die "Could not find the id of D1 database $DATABASE_NAME."
ok "D1 database $DATABASE_NAME."

BUCKETS="$(npx wrangler r2 bucket list)" || die "Could not list R2 buckets; nothing was created. Is R2 enabled on the account?"
if grep -Eq "^name:[[:space:]]+$BUCKET_NAME[[:space:]]*$" <<< "$BUCKETS"; then
  ok "R2 bucket $BUCKET_NAME."
else
  info "Creating private R2 bucket $BUCKET_NAME..."
  npx wrangler r2 bucket create "$BUCKET_NAME" >/dev/null
  ok "R2 bucket $BUCKET_NAME created."
fi

QUEUES="$(npx wrangler queues list)" || die "Could not list queues; nothing was created."
for queue in "$QUEUE_NAME" "$DLQ_NAME"; do
  # The listing is a table; a queue name is a whole cell, so match it between separators.
  if grep -Eq "(^|[[:space:]│|])$queue([[:space:]│|]|$)" <<< "$QUEUES"; then
    ok "Queue $queue."
  else
    info "Creating queue $queue..."
    npx wrangler queues create "$queue" >/dev/null
    ok "Queue $queue created."
  fi
done

# --- Config, migrations, deploy -----------------------------------------------------------------
generate_config() { node scripts/make-config.mjs "$TARGET" "$DATABASE_ID"; }

# Staging's workers.dev address isn't known before its first deploy. Without APP_ORIGIN, deploy once with a
# stand-in, read the real address from wrangler's output, then deploy again with it.
ORIGIN_KNOWN=true
if [[ "$TARGET" == "staging" ]] && ! grep -Eq '^[[:space:]]*APP_ORIGIN=' "$ENV_FILE" 2>/dev/null && [[ -z "${APP_ORIGIN:-}" ]]; then
  ORIGIN_KNOWN=false
  export APP_ORIGIN="https://$WORKER_NAME.pending.invalid"
fi
generate_config

info "Applying database migrations..."
npx wrangler d1 migrations apply DB --remote --config "$GENERATED_CONFIG"

DEPLOY_LOG="$(mktemp)"
trap 'rm -f "$DEPLOY_LOG"' EXIT
deploy_worker() {
  info "Deploying $WORKER_NAME..."
  npx wrangler deploy --config "$GENERATED_CONFIG" 2>&1 | tee "$DEPLOY_LOG"
}
deploy_worker

if ! $ORIGIN_KNOWN; then
  APP_ORIGIN="$(grep -Eo "https://$WORKER_NAME\.[A-Za-z0-9-]+\.workers\.dev" "$DEPLOY_LOG" | head -n 1 || true)"
  [[ -n "$APP_ORIGIN" ]] || die "Deployed, but wrangler printed no workers.dev address. Set APP_ORIGIN in $ENV_FILE and run again."
  export APP_ORIGIN
  info "Staging lives at $APP_ORIGIN; deploying again with that address."
  generate_config
  deploy_worker
  warn "Add APP_ORIGIN=$APP_ORIGIN to $ENV_FILE so later runs deploy once."
fi
SITE_ORIGIN="$(node --input-type=module -e "import { readFileSync } from 'node:fs'; import { stripJsonComments } from './scripts/deploy-config.mjs'; process.stdout.write(JSON.parse(stripJsonComments(readFileSync(process.argv[1], 'utf8'))).vars.APP_ORIGIN);" "$GENERATED_CONFIG")"

# --- Secrets (values travel through stdin only) -------------------------------------------------
# After the deploy, because `wrangler secret put` needs the Worker to exist. A failed listing stops the run:
# reading it as "no secrets yet" would overwrite every secret.
EXISTING_SECRETS="$(npx wrangler secret list --config "$GENERATED_CONFIG" 2>/dev/null)" || die "Could not list the Worker's secrets; none were changed."
dev_var() { # Reads KEY from .dev.vars without sourcing it (it is data, not shell). Strips one pair of quotes.
  local wanted="$1" line value
  [[ -r "$DEV_VARS_FILE" ]] || return 1
  while IFS= read -r line || [[ -n "$line" ]]; do
    line="${line%$'\r'}"
    [[ "$line" == "$wanted="* ]] || continue
    value="${line#*=}"
    if [[ "$value" =~ ^\"(.*)\"$ || "$value" =~ ^\'(.*)\'$ ]]; then value="${BASH_REMATCH[1]}"; fi
    printf '%s' "$value"
    return 0
  done < "$DEV_VARS_FILE"
  return 1
}
for secret_name in AUTH_SECRET TURNSTILE_SECRET; do
  if ! $ROTATE_SECRETS && grep -q "\"$secret_name\"" <<< "$EXISTING_SECRETS"; then
    ok "$secret_name is set (--rotate-secrets to replace it)."
    continue
  fi
  secret_value="$(dev_var "$secret_name" || true)"
  # Cloudflare's always-pass test secret would let every bot through the sign-in check.
  if [[ "$secret_name" == "TURNSTILE_SECRET" && "$secret_value" == 1x0000000000000000000000000000000AA ]]; then secret_value=""; fi
  if [[ -z "$secret_value" && "$secret_name" == "AUTH_SECRET" ]]; then
    # Signs sessions and seals webhook secrets. A fresh random one is right for a new install.
    secret_value="$(node -e 'process.stdout.write(require("node:crypto").randomBytes(32).toString("hex"))')"
  fi
  if [[ -z "$secret_value" ]]; then
    warn "$secret_name is not in $DEV_VARS_FILE (or is the test value). Set it: npx wrangler secret put $secret_name --config $GENERATED_CONFIG"
    continue
  fi
  printf '%s' "$secret_value" | npx wrangler secret put "$secret_name" --config "$GENERATED_CONFIG" >/dev/null
  ok "$secret_name set."
done
unset secret_value

# --- First Admin ----------------------------------------------------------------------------------
if [[ -n "${ADMIN_EMAIL:-}" || -s .admin-email ]]; then
  WRANGLER_CONFIG_FLAG="--config=$GENERATED_CONFIG" node scripts/seed-admin.mjs --remote
else
  warn "No ADMIN_EMAIL or .admin-email: no first Admin added. Run: ADMIN_EMAIL=you@company.example ./deploy.sh $TARGET"
fi

# --- Smoke test -----------------------------------------------------------------------------------
info "Smoke testing $SITE_ORIGIN..."
node scripts/smoke.mjs "$SITE_ORIGIN" || die "Deployed, but the smoke test failed."
ok "Lite CRM is up at $SITE_ORIGIN."
