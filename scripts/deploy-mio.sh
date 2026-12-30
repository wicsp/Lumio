#!/usr/bin/env bash
set -euo pipefail
umask 077

version=$1 digest=$2 peak_kib=$3 retained_runtime=${4:-}
staging=/var/lib/lumio-mio-trial-staging
config=/etc/lumio-mio-trial
hub=lumio-mio-trial.service
runtime=lumio-mio-runtime.service
proxy=lumio-mio-https.service
db=/var/lib/lumio-mio-trial/db
runtime_state=/var/lib/lumio-mio-runtime
base=http://127.0.0.1:17420
public_url=$(systemctl cat "$hub" | sed -n 's/^Environment=LUMIO_PUBLIC_URL=//p')
test -n "$public_url"

exec 9>"$staging/deployment.lock"
flock -n 9 || { echo "Mio already has a deployment in progress." >&2; exit 1; }
# Mio stores the upload, Nix store, runtime updates and database on one
# filesystem. Use unprivileged free space, since the Hub runs without root.
check_space() {
  local available
  read -r _ _ _ available _ < <(df -Pk "$staging" | tail -n 1)
  if [[ ! "$available" =~ ^[0-9]+$ ]] || (( available < $1 )); then
    echo "Insufficient space on Mio: available $available KiB, need $1 KiB before proceeding. Keeping the running Hub." >&2
    exit 1
  fi
}
reserve=$((512 * 1024))
# SQLite may unlink its rollback journal between readdir and stat. Retry the
# complete measurement once, never accept partial output or reduce the reserve.
measure_backup() { du -sk --apparent-size --exclude=updates "$db" | cut -f1; }
backup_kib=$(measure_backup) || backup_kib=$(measure_backup)
[[ "$backup_kib" =~ ^[0-9]+$ ]] || exit 1
check_space "$((peak_kib + backup_kib + reserve))"
stage=$(mktemp -d "$staging/deploy.XXXXXXXX")
echo "Mio deployment and backup: $stage"
trap 'if (( $? != 0 )); then echo "Mio staging: $stage" >&2; fi; rm -rf -- "$stage/deploy.tar.gz" "$stage/lumio" "$stage/updates"' EXIT
cat > "$stage/deploy.tar.gz"

read -r loader flag libs _ < <(systemctl cat "$hub" | sed -n 's/^ExecStart=//p')
test "$flag" = --library-path

old=$(readlink -f "$config/current-lumio")
old_version=$("$loader" --library-path "$libs" "$old" --version)
old_runtime=$("$loader" --library-path "$libs" "$old" runtime --version)
updates=$db/updates
if [[ -n "$retained_runtime" ]]; then
  # Fail closed if another deployment changed either side while we were building.
  test "$old_runtime" = "$retained_runtime"
  test "$(jq -er .current "$updates/versions.json")" = "$old_runtime"
  test -f "$updates/$old_runtime/manifest.json"
  test -f "$updates/$old_runtime/manifest.sig"
fi
printf '%s  %s/deploy.tar.gz\n' "$digest" "$stage" | sha256sum -c
tar -xzf "$stage/deploy.tar.gz" -C "$stage"
rm -f -- "$stage/deploy.tar.gz"
test "$("$loader" --library-path "$libs" "$stage/lumio" --version)" = "$version"
test "$("$loader" --library-path "$libs" "$stage/lumio" runtime --version)" = "${retained_runtime:-$version}"
binary=$(nix-store --add-fixed sha256 "$stage/lumio")
test -x "$binary"
rm -f -- "$stage/lumio"

check_idle() {
  BUN_BE_BUN=1 "$loader" --library-path "$libs" "$binary" -e '
    import { Database } from "bun:sqlite";
    using hub = new Database(process.argv[1], { readonly: true });
    hub.exec("PRAGMA busy_timeout=5000");
    let busy = hub.query("SELECT 1 FROM assistant_turns WHERE status = '\''running'\'' LIMIT 1").get();
    if (!busy && !process.argv[3]) {
      using runtime = new Database(process.argv[2], { readonly: true });
      runtime.exec("PRAGMA busy_timeout=5000");
      busy = runtime.query("SELECT 1 FROM queue WHERE state = '\''running'\'' LIMIT 1").get();
    }
    if (busy) process.exitCode = 75;
  ' "$db/hub.sqlite" "$runtime_state/runtime.sqlite" "$retained_runtime"
}

# Only the explicit busy signal is retryable. Require two consecutive
# idle samples so the last NDJSON frame has time to reach the proxy.
wait_idle() {
  local idle=0 status
  for _ in {1..61}; do
    if check_idle; then
      idle=$((idle + 1))
      if (( idle >= 2 )); then return 0; fi
    else
      status=$?
      if (( status != 75 )); then return "$status"; fi
      idle=0
    fi
    sleep 1
  done
  echo "Mio is still busy. Leaving the running version in place." >&2
  return 1
}

verify_web() {
  local endpoint=$1 expected=$2
  curl -fsS --max-time 4 "$endpoint/health" |
    jq -e --arg version "$expected" '.ok == true and .version == $version' >/dev/null || return
  for path in / /assets/app.js /assets/app.css; do
    # A Runtime downloading its update can share the public link with this check.
    curl -fsS --compressed --connect-timeout 5 --max-time 60 --speed-limit 1024 --speed-time 15 \
      "$endpoint$path" -o /dev/null || return
  done
}

verify_runtime() {
  BUN_BE_BUN=1 "$loader" --library-path "$libs" "$binary" -e '
    import { Database } from "bun:sqlite";
    using hub = new Database(process.argv[1], { readonly: true });
    hub.exec("PRAGMA busy_timeout=5000");
    const row = hub.query("SELECT 1 FROM runtimes WHERE name = '\''mio'\'' AND last_seen >= ? AND json_extract(registration, '\''$.version'\'') = ?").get(process.argv[2], process.argv[3]);
    process.exitCode = row ? 0 : 1;
  ' "$db/hub.sqlite" "$1" "$2"
}

restart_and_verify() {
  local expected=$1 runtime_version=$2 started
  started=$(date -u +%Y-%m-%dT%H:%M:%S.000Z)
  # Keep the existing HTTPS connections alive while the old Hub drains.
  systemctl start "$proxy" || return
  if [[ -n "$retained_runtime" ]]; then
    systemctl restart "$hub" || return
  else
    systemctl restart "$hub" "$runtime" || return
  fi
  for _ in {1..30}; do
    if verify_web "$base" "$expected" && verify_web "$public_url" "$expected" && verify_runtime "$started" "$runtime_version"; then
      return
    fi
    sleep 1
  done
  return 1
}

switch_link() {
  local target=$1 link=$2
  ln -sfn "$target" "$link.new"
  mv -Tf "$link.new" "$link"
}

if [[ "$old_version" = "$version" && "$old_runtime" = "${retained_runtime:-$version}" ]]; then
  verify_web "$public_url" "$version"
  echo "Mio is already serving $version."
  exit
fi

wait_idle
LUMIO_STATE_DIR="$db" "$loader" --library-path "$libs" "$old" hub backup business "$stage/business" >/dev/null
"$loader" --library-path "$libs" "$old" hub backup verify "$stage/business" >/dev/null

if [[ -z "$retained_runtime" ]]; then
  mkdir -p "$updates"
  chown --reference="$db" "$updates"
  if [ -e "$updates/versions.json" ]; then
    cp -p "$updates/versions.json" "$stage/previous-updates.json"
  fi
  if [ ! -d "$updates/$version" ]; then
    incoming=$(mktemp -d "$updates/.mio-deploy.XXXXXXXX")
    cp -a "$stage/updates/$version/." "$incoming"
    chown -R --reference="$db" "$incoming"
    mv -T "$incoming" "$updates/$version"
  fi
fi
check_space "$reserve"
wait_idle
if [[ -z "$retained_runtime" ]]; then
  jq -n --arg current "$version" --arg previous "$old_runtime" '{current:$current,previous:$previous}' > "$updates/.versions.new"
  chown --reference="$db" "$updates/.versions.new"
  mv -Tf "$updates/.versions.new" "$updates/versions.json"
fi

switch_link "$old" /nix/var/nix/gcroots/lumio-mio-previous
switch_link "$binary" /nix/var/nix/gcroots/lumio-mio-current
switch_link "$old" "$config/previous-lumio"
switch_link "$binary" "$config/current-lumio"
if ! restart_and_verify "$version" "${retained_runtime:-$version}"; then
  switch_link "$old" "$config/current-lumio"
  switch_link "$old" /nix/var/nix/gcroots/lumio-mio-current
  if [[ -z "$retained_runtime" ]]; then
    if [ -f "$stage/previous-updates.json" ]; then
      cp -p "$stage/previous-updates.json" "$updates/.versions.new"
      mv -Tf "$updates/.versions.new" "$updates/versions.json"
    else
      rm -f "$updates/versions.json"
    fi
  fi
  if restart_and_verify "$old_version" "$old_runtime"; then
    echo "Mio activation failed. Verified rollback to $old_version." >&2
  else
    echo "Mio activation and rollback checks failed. See $stage." >&2
  fi
  exit 1
fi
if [[ -z "$retained_runtime" ]]; then
  for folder in "$updates"/*; do
    name=$(basename "$folder")
    if [[ -d "$folder" && "$name" =~ ^[0-9]+\.[0-9]+\.[0-9]+([.-][a-zA-Z0-9.-]+)?$ && "$name" != "$version" && "$name" != "$old_runtime" ]]; then
      rm -rf -- "$folder"
    fi
  done
fi
# Rotate only complete deployment snapshots. Caller holds deployment.lock.
rotate_business_backups() (
  set -euo pipefail
  cd "$staging" || return 1
  local dir created rows count=0 days=0 last="" item
  local -a retained=() expired=()
  rows=$(
    for dir in deploy.????????; do
      [[ "$dir" =~ ^deploy\.[A-Za-z0-9]{8}$ && -d "$dir" && ! -L "$dir" ]] || continue
      [[ ! -e "$dir/.keep" && ! -L "$dir/.keep" ]] || continue
      [[ -d "$dir/business" && ! -L "$dir/business" ]] || continue
      [[ -f "$dir/business/hub.sqlite" && -d "$dir/business/files" && -f "$dir/business/manifest.json" ]] || continue
      [[ ! -L "$dir/business/hub.sqlite" && ! -L "$dir/business/files" && ! -L "$dir/business/manifest.json" ]] || continue
      created=$(jq -er 'select(.schema_version == 1) | .created' "$dir/business/manifest.json") || continue
      [[ "$created" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3}Z$ ]] || continue
      printf '%s %s\n' "$created" "$dir"
    done | LC_ALL=C sort -r
  ) || return 1
  while read -r created dir; do
    [[ -n "$dir" ]] || continue
    count=$((count+1))
    if [[ "${created:0:10}" != "$last" ]]; then
      days=$((days+1))
      last=${created:0:10}
      if (( days <= 7 )); then retained+=("$dir"); continue; fi
    fi
    if (( count <= 5 )) || [[ "$staging/$dir" == "$stage" ]]; then retained+=("$dir"); else expired+=("$dir"); fi
  done <<< "$rows"
  echo "Mio backups: $count eligible, ${#retained[@]} retained, ${#expired[@]} expired."
  (( ${#expired[@]} )) || return 0
  for dir in "${retained[0]}" "${retained[1]}"; do
    "$loader" --library-path "$libs" "$binary" hub backup verify "$staging/$dir/business" >/dev/null || return 1
    echo "Verified backup $dir."
  done
  [[ "$1" == apply ]] || return 0
  for dir in "${expired[@]}"; do
    [[ "$dir" =~ ^deploy\.[A-Za-z0-9]{8}$ && ! -L "$dir" && ! -e "$dir/.keep" && ! -L "$dir/.keep" ]] || return 1
    rm -rf -- "$dir/business" || return 1
    # Leave any unrelated files in place.
    for item in previous-updates.json ._lumio ._updates; do
      if [[ -f "$dir/$item" ]]; then rm -f -- "$dir/$item" || return 1; fi
    done
    rmdir "$dir" 2>/dev/null || true
  done
)
if ! rotate_business_backups apply; then echo "Mio backup rotation stopped. Check retained snapshots." >&2; fi
echo "Verified $version at $public_url with a fresh Mio Runtime heartbeat."
