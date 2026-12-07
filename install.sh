#!/usr/bin/env bash
# Lite CRM installer for macOS and Linux:
#   curl -fsSL https://litecrm.org/install.sh | bash
#   curl -fsSL https://litecrm.org/install.sh | bash -s -- staging      (options go to scripts/deploy.mjs)
# Downloads the newest Lite CRM release into ./lite-crm (or $LITE_CRM_DIR), then runs the deploy, which asks
# where it should run and who the first Admin is. Running it again moves the copy to the newest release and
# deploys again. Set LITE_CRM_VERSION (a release tag such as v1.2.0) to install that release instead.
set -euo pipefail

REPO="https://github.com/humanlysystems/lite-crm"
DIR="${LITE_CRM_DIR:-lite-crm}"
# The release workflow writes the release's own tag here in the copy it attaches, so that script installs its
# own release. Empty (as in the repository) means "find the newest release". LITE_CRM_VERSION overrides both.
PINNED_VERSION=""
# The commit that tag named when the release was made, written alongside it. A tag moved on GitHub afterwards
# no longer matches, and the install stops instead of deploying code that release never contained.
PINNED_COMMIT=""

die() { printf '[x] %s\n' "$*" >&2; exit 1; }

# Releases, not the main branch: a release is a tested point the deploy and its migrations were checked at.
# GitHub's /releases/latest redirects to /releases/tag/<newest tag>, so no API call or JSON parsing is needed,
# and nothing has to change on litecrm.org when a release is cut.
latest_release() {
  local url
  url="$(curl -fsSLI -o /dev/null -w '%{url_effective}' "$REPO/releases/latest")" || die "Could not reach GitHub to find the newest release."
  case "$url" in
    */releases/tag/*) printf '%s' "${url##*/releases/tag/}" ;;
    *) die "No Lite CRM release is published yet." ;;
  esac
}
# Everything that acts lives in main, called on the script's last line: when piped into bash, a download cut off
# part-way then defines a function that never runs, instead of running half a script.
main() {
VERSION="${LITE_CRM_VERSION:-${PINNED_VERSION:-$(latest_release)}}"
# A tag only ever comes from GitHub's redirect or the person running this; still, refuse anything that isn't
# tag-shaped before it reaches git or a URL.
[[ "$VERSION" =~ ^v[0-9]+\.[0-9]+\.[0-9]+([.-][A-Za-z0-9.]+)?$ ]] || die "\"$VERSION\" isn't a release tag (such as v1.2.0)."
# The commit pin covers only the release this copy was attached to; LITE_CRM_VERSION naming another goes by tag.
EXPECTED_COMMIT=""
[ "$VERSION" = "$PINNED_VERSION" ] && EXPECTED_COMMIT="$PINNED_COMMIT"
# The download by commit can't be swapped by moving the tag; by tag only when there is no commit to go by.
ARCHIVE="https://codeload.github.com/humanlysystems/lite-crm/tar.gz/${EXPECTED_COMMIT:-refs/tags/$VERSION}"

command -v node >/dev/null 2>&1 || die "Node.js 24 or later is needed: https://nodejs.org (or: brew install node)."
NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]')"
[ "$NODE_MAJOR" -ge 24 ] || die "Node.js 24 or later is needed; this is $(node -v)."
command -v npm >/dev/null 2>&1 || die "npm is needed; it comes with Node.js."

if [ -d "$DIR/.git" ]; then
  printf '[*] Updating %s to Lite CRM %s...\n' "$DIR" "$VERSION"
  # Local edits would be overwritten by the checkout; stop rather than lose them.
  git -C "$DIR" diff --quiet HEAD || die "$DIR has local changes. Commit or remove them, then run this again."
  git -C "$DIR" fetch --depth 1 origin tag "$VERSION"
  git -C "$DIR" checkout --quiet --detach "refs/tags/$VERSION"
elif [ -e "$DIR" ]; then
  die "$DIR already exists and is not a git clone. Remove it, or set LITE_CRM_DIR to another folder."
elif command -v git >/dev/null 2>&1; then
  printf '[*] Downloading Lite CRM %s into %s...\n' "$VERSION" "$DIR"
  git -c advice.detachedHead=false clone --depth 1 --branch "$VERSION" "$REPO" "$DIR"
else
  printf '[*] Downloading Lite CRM %s into %s (no git; later updates need a fresh download)...\n' "$VERSION" "$DIR"
  mkdir "$DIR"
  curl -fsSL "$ARCHIVE" | tar -xz -C "$DIR" --strip-components 1
fi

if [ -n "$EXPECTED_COMMIT" ] && [ -d "$DIR/.git" ]; then
  [ "$(git -C "$DIR" rev-parse HEAD)" = "$EXPECTED_COMMIT" ] || die "Release $VERSION on GitHub no longer matches the commit it was published with. Nothing was deployed; report this at $REPO/issues."
fi

cd "$DIR"
# This script arrives on stdin through the pipe, so the deploy's questions read from the terminal instead.
# With no terminal at all (CI), the deploy reads deploy.<target>.env and needs --yes.
if (exec < /dev/tty) 2>/dev/null; then
  exec node scripts/deploy.mjs "$@" < /dev/tty
fi
exec node scripts/deploy.mjs "$@"
}

main "$@"
