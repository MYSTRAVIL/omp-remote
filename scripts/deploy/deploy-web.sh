#!/usr/bin/env bash
# Atomic PWA release for omp-remote on the VPS.
#
# Runs ON the server (piped over ssh). Lands a built apps/web/dist tarball as a
# versioned release under /var/www/omp-remote-releases/<build-id> and flips the
# nginx-served symlink /var/www/omp-remote to it with a single atomic rename — no
# nginx reload, no downtime. The first run migrates the legacy directory layout
# into a preserved release. Keeps the last N releases for one-command rollback.
#
# Invoked by scripts/deploy/web.ts as:
#   ssh <host> 'bash -s -- <build-id> <tarball-path> [keep] [target]' < deploy-web.sh
# where <tarball-path> is a gzip tar of the flat dist/ contents already on the box.
# <target> is `live` (default) or `preview`: a phone-review build that nginx
# serves at /preview/ from the symlink /var/www/omp-remote-preview/preview.
set -euo pipefail

# The box leaves OMP_DEPLOY_ROOT unset. The tests set it to a scratch directory
# that then stands in for the box's file system.
base="${OMP_DEPLOY_ROOT:-}"

build_id="${1:?build id required}"
tarball="${2:?tarball path required}"
keep="${3:-5}"
target="${4:-live}"

case "$target" in
  live)
    root=$base/var/www/omp-remote
    releases=$base/var/www/omp-remote-releases
    ;;
  preview)
    root=$base/var/www/omp-remote-preview/preview
    releases=$base/var/www/omp-remote-preview/releases
    ;;
  *) echo "deploy-web: unknown target: $target" >&2; exit 1 ;;
esac
stage=""
trap 'rm -f "$tarball"; if [ -n "$stage" ]; then rm -rf "$stage"; fi' EXIT

[ -f "$tarball" ] || { echo "deploy-web: tarball not found: $tarball" >&2; exit 1; }

mkdir -p "$releases"
# Unpack into a staging directory (a dot name, so pruning and the release glob
# skip it), then move it into place. Never touch an existing release: a redeploy
# of the same sha may be the live target, so it gets a new directory name.
stage="$(mktemp -d "$releases/.stage.XXXXXX")"
tar -xzf "$tarball" -C "$stage"
rm -f "$tarball"
# nginx-served: directories traversable, files world-readable.
find "$stage" -type d -exec chmod 755 {} +
find "$stage" -type f -exec chmod 644 {} +
dest="$releases/$build_id"
[ -e "$dest" ] && dest="$releases/$build_id-$(date -u +%Y%m%dT%H%M%SZ)"
mv -T "$stage" "$dest"
stage=""

# One-time migration: a real directory root is preserved as a release so nothing
# is lost, then removed so the symlink can take its place.
if [ -e "$root" ] && [ ! -L "$root" ]; then
  cp -a "$root" "$releases/legacy-$(date -u +%Y%m%dT%H%M%SZ)"
  rm -rf "$root"
fi

# Atomic flip: create the new symlink under a temp name, then rename over the
# live one. rename(2) is atomic, so a request never sees a missing root.
ln -sfnT "$dest" "$root.next"
mv -T "$root.next" "$root"

# Prune releases beyond `keep` (newest first); never delete the live target.
current="$(readlink -f "$root")"
n=0
while IFS= read -r d; do
  d="${d%/}"
  n=$((n + 1))
  [ "$n" -le "$keep" ] && continue
  [ "$(readlink -f "$d")" = "$current" ] && continue
  rm -rf "$d"
done < <(ls -1dt "$releases"/*/ 2>/dev/null)

echo "DEPLOYED build=$build_id -> $current"
# The app's JS and CSS carry content hashes; index.html names the entries.
entries="$(grep -o 'assets/[^"]*\.\(js\|css\)' "$root/index.html" || true)"
for f in index.html sw.js $entries; do
  [ -f "$root/$f" ] && printf '%s %s\n' "$f" "$(sha256sum "$root/$f" | cut -d' ' -f1)"
done
# A preview ships no service worker.
if [ -f "$root/sw.js" ]; then
  printf 'sw-cache=%s\n' "$(grep -o 'omp-remote-shell-[a-z0-9]*' "$root/sw.js" | head -1)"
fi
