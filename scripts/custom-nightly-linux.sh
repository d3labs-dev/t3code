#!/bin/bash
# Publishes the fork's custom nightly from this machine: builds the Linux x64
# CLI archive of the customization branch, which Chamaquita keeps merged with
# upstream's nightlies, attaches it to a new release, installs that build on
# this machine's T3 Code server, then builds the signed Android APK and
# attaches it too. The APK needs the Android SDK and the signing directory.
# Runs from a dedicated worktree, which it resets on every run, so never point
# it at a checkout you work in. Install the timer with `--install`; remove it
# with `--uninstall`.

set -euo pipefail

readonly repository="d3labs-dev/t3code"
readonly upstream_repository="pingdotgg/t3code"
# Work switches the active gh account to one that cannot write to the fork.
readonly github_account="DiegoJohnsonL"
readonly branch="custom-nightly"
readonly state_dir="${XDG_STATE_HOME:-$HOME/.local/state}/d3code-nightly"
readonly unit_name="d3code-nightly"
readonly android_sdk="${ANDROID_HOME:-$HOME/Android/Sdk}"
# An image that can also run arm64 apps, the only ABI the APK holds.
readonly android_system_image="system-images/android-37.0/google_apis_playstore/x86_64"
# The container's HOME is not ours, so the container runner passes this path in.
readonly android_signing_dir="${D3CODE_ANDROID_SIGNING_DIR:-${XDG_CONFIG_HOME:-$HOME/.config}/d3code-nightly/android}"
# Android refuses an update signed with any other key.
readonly android_certificate_sha256="c4dec69aca9c6c1da72b2bf83d506222359bf69067ca34dec29c88603ab0df20"

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
readonly repo_root

log() {
  printf '[d3code-nightly] %s\n' "$*"
}

install_timer() {
  local unit_dir="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
  mkdir -p "$unit_dir"
  cat > "$unit_dir/$unit_name.service" <<EOF
[Unit]
Description=Publish and install the D3 Code custom nightly

[Service]
Type=oneshot
Nice=10
ExecStart=/bin/bash $repo_root/scripts/custom-nightly-linux.sh
EOF
  # A push to the branch starts a build within a minute. A run that finds it
  # already published costs one fetch and one API call.
  cat > "$unit_dir/$unit_name.timer" <<EOF
[Unit]
Description=Check for a new D3 Code custom nightly every minute

[Timer]
OnCalendar=minutely

[Install]
WantedBy=timers.target
EOF
  systemctl --user daemon-reload
  systemctl --user enable --now "$unit_name.timer"
  log "Installed $unit_name.timer. Logs: journalctl --user -u $unit_name"
}

uninstall_timer() {
  local unit_dir="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
  systemctl --user disable --now "$unit_name.timer" 2>/dev/null || true
  rm -f "$unit_dir/$unit_name.service" "$unit_dir/$unit_name.timer"
  systemctl --user daemon-reload
  log "Removed $unit_name.timer. The worktree, $state_dir, and the d3code-nightly-builder Docker image remain."
}

upstream_nightlies() {
  gh api "repos/${upstream_repository}/releases?per_page=30" \
    --jq '.[] | select(.draft == false and .prerelease == true and (.tag_name | contains("-nightly."))) | .tag_name'
}

fetch_upstream_tag() {
  git fetch --quiet --no-tags "https://github.com/${upstream_repository}.git" "refs/tags/$1:refs/tags/$1"
}

merged_upstream_nightly() {
  local tag
  for tag in $(upstream_nightlies); do
    fetch_upstream_tag "$tag"
    if git merge-base --is-ancestor "$tag" HEAD; then
      echo "$tag"
      return
    fi
  done
}

report_failure() {
  local title="$1" summary="$2" log_file="$3"
  if gh issue list --repo "$repository" --state open --search "\"$title\" in:title" --json title --jq '.[].title' | grep -xF "$title" >/dev/null; then
    return
  fi
  gh issue create --repo "$repository" --assignee @me --title "$title" --body "$(printf '%s\n\n```text\n%s\n```\n' "$summary" "$(tail -n 60 "$log_file" | tail -c 6000)")"
}

# GitHub lists releases by tag text, not by date, so never trust the list's order.
published_tag_of() {
  gh api "repos/${repository}/releases?per_page=100" \
    --jq "[.[] | select(.draft == false and ((.body // \"\") | contains(\"<!-- custom-commit: $1 -->\")))][0].tag_name // \"\""
}

latest_published_body() {
  gh api "repos/${repository}/releases?per_page=100" \
    --jq '[.[] | select(.draft == false and .prerelease == true and ((.body // "") | contains("<!-- upstream-release:")))] | sort_by(.published_at) | last | .body // ""'
}

marker() {
  sed -n "s/.*<!-- $1: \([^ ]*\) -->.*/\1/p" <<< "$2"
}

build_cli_archive() {
  local version="$1" output_dir="$2"
  local work_dir="$state_dir/work"
  rm -rf "$work_dir"
  mkdir -p "$work_dir/cli-resource-monitor/linux-x64" "$output_dir"

  vp install --filter=t3... --filter=@t3tools/web... --filter=@t3tools/desktop... --filter=@t3tools/scripts...
  node scripts/update-release-package-versions.ts "$version"

  local key
  for key in T3CODE_CLERK_PUBLISHABLE_KEY T3CODE_CLERK_JWT_TEMPLATE T3CODE_CLERK_CLI_OAUTH_CLIENT_ID T3CODE_RELAY_URL; do
    export "$key=$(sed -n "s/^$key=//p" .env.example)"
  done
  export T3CODE_TELEMETRY_CHANNEL=dev

  vp run build:desktop
  cargo build --locked --release --manifest-path native/resource-monitor/Cargo.toml --target x86_64-unknown-linux-gnu
  cp native/resource-monitor/target/x86_64-unknown-linux-gnu/release/t3-resource-monitor "$work_dir/cli-resource-monitor/linux-x64/"
  node apps/server/scripts/cli.ts build-exe --verbose
  node scripts/build-cli-archive.ts \
    --platform linux \
    --arch x64 \
    --version "$version" \
    --resource-monitor-dir "$work_dir/cli-resource-monitor" \
    --output-dir "$output_dir"
  node scripts/smoke-cli-archive.ts --archive "$output_dir"/t3-*.tar.gz --expect-version "$version"
  (cd "$output_dir" && sha256sum t3-*.tar.gz > SHA256SUMS)
}

build_android() {
  local version="$1" version_code="$2" output_dir="$3"
  local apk="$output_dir/T3-Code-$version-android-arm64.apk"
  mkdir -p "$output_dir"
  vp install --filter=@t3tools/mobile-nitro...

  T3CODE_ANDROID_KEYSTORE="$android_signing_dir/release.p12"
  T3CODE_ANDROID_KEYSTORE_PASSWORD="$(< "$android_signing_dir/keystore-password")"
  export T3CODE_ANDROID_KEYSTORE T3CODE_ANDROID_KEYSTORE_PASSWORD
  if [[ -f "$android_signing_dir/google-services.json" ]]; then
    export T3CODE_ANDROID_GOOGLE_SERVICES_FILE="$android_signing_dir/google-services.json"
  fi
  if [[ -f "$android_signing_dir/expo.env" ]]; then
    set -a && source "$android_signing_dir/expo.env" && set +a
  fi
  scripts/build-custom-android-apk.sh "$version" "$version_code" "$apk"

  local build_tools
  build_tools="$(find "$android_sdk/build-tools" -mindepth 1 -maxdepth 1 -type d | sort -V | tail -1)"
  "$build_tools/aapt2" dump badging "$apk" \
    | grep -F "package: name='com.t3tools.t3code.preview' versionCode='$version_code'"
  "$build_tools/apksigner" verify --print-certs "$apk" \
    | grep -F "certificate SHA-256 digest: $android_certificate_sha256"
}

# Runs this script with the given arguments in the builder image. The container
# sees the worktree, its git directory, the state directory, and the Android SDK
# and signing directory when they exist, all at their host paths. It runs as
# this user so every file it writes stays ours. The SDK is writable because AGP
# installs components it misses. Java ignores HOME, so GRADLE_USER_HOME keeps
# Gradle's cache in the state directory instead of the discarded container.
run_in_container() {
  local image="d3code-nightly-builder"
  local git_common_dir
  git_common_dir="$(git -C "$repo_root" rev-parse --path-format=absolute --git-common-dir)"
  mkdir -p "$state_dir/home"
  local android_mounts=()
  if [[ -d "$android_sdk" ]]; then
    android_mounts+=(--volume "$android_sdk:$android_sdk")
  fi
  if [[ -d "$android_signing_dir" ]]; then
    android_mounts+=(--volume "$android_signing_dir:$android_signing_dir:ro")
  fi
  docker build --quiet --tag "$image" \
    --build-arg "NODE_VERSION=$(jq -r .engines.node "$repo_root/package.json")" \
    --build-arg "VITE_PLUS_VERSION=$(sed -nE 's/^  vite-plus: ([0-9][^ ]*)$/\1/p' "$repo_root/pnpm-workspace.yaml")" \
    --build-arg "PNPM_VERSION=$(jq -r '.packageManager | sub("^pnpm@"; "")' "$repo_root/package.json")" \
    --file "$repo_root/scripts/custom-nightly-linux.Dockerfile" "$repo_root/scripts"
  # The APK build peaks near 7 GiB; the cap keeps it from pushing the T3 server and agents into OOM.
  docker run --rm \
    --memory 12g \
    --user "$(id -u):$(id -g)" \
    --env HOME="$state_dir/home" \
    --env GRADLE_USER_HOME="$state_dir/home/.gradle" \
    --env JAVA_HOME=/usr/lib/jvm/java-17-openjdk-amd64 \
    --env ANDROID_HOME="$android_sdk" \
    --env D3CODE_ANDROID_SIGNING_DIR="$android_signing_dir" \
    --volume "$repo_root:$repo_root" \
    --volume "$git_common_dir:$git_common_dir:ro" \
    --volume "$state_dir:$state_dir" \
    "${android_mounts[@]}" \
    --workdir "$repo_root" \
    "$image" \
    bash scripts/custom-nightly-linux.sh "$@"
}

# Draft first so servers, which take the newest published nightly, never see
# the release before its archive is attached.
publish_release() {
  local version="$1" upstream_tag="$2" commit="$3" upstream_changes="$4" assets_dir="$5"
  local notes_file="$state_dir/release-notes.md"
  cat > "$notes_file" <<EOF
Automated custom build of T3 Code for Linux x64. The Android APK and the macOS app are attached once they are built.

Upstream release: \`${upstream_tag}\`

<!-- upstream-release: ${upstream_tag} -->
<!-- custom-commit: ${commit} -->
EOF
  # The update popover shows a release's last eight list items, so upstream's changes go last.
  if [[ -n "$upstream_changes" ]]; then
    printf '\n## Upstream changes\n\n%s\n' "$upstream_changes" >> "$notes_file"
  fi
  gh release create "v$version" "$assets_dir"/t3-*.tar.gz "$assets_dir/SHA256SUMS" \
    --repo "$repository" \
    --target "$commit" \
    --title "D3 Code $version" \
    --notes-file "$notes_file" \
    --prerelease \
    --draft
  gh release edit "v$version" --repo "$repository" --draft=false
}

# Called as an `if` condition, where bash ignores `set -e`, so `t3 update` must stay last.
install_build() {
  local version="$1"
  local t3_home="${T3CODE_HOME:-$HOME/.t3}"
  local t3="t3"
  local service_state="$t3_home/runtime/service-state.json"
  if [[ -f "$service_state" ]]; then
    t3="$t3_home/runtime/versions/$(jq -r .activeVersion "$service_state")/t3"
  fi
  "$t3" update "$version" --yes
}

# Opens the APK on a new emulator of its own and fails unless the app stays running.
check_android_launch() {
  local apk="$1" package="com.t3tools.t3code.preview" port=5680
  local avd_home="$state_dir/launch-check-avd"
  if (: < "/dev/tcp/127.0.0.1/$port") 2>/dev/null; then
    log "Port $port is taken, so the launch check cannot start its emulator."
    return 1
  fi

  rm -rf "$avd_home"
  mkdir -p "$avd_home/launch-check.avd"
  echo "path=$avd_home/launch-check.avd" > "$avd_home/launch-check.ini"
  cat > "$avd_home/launch-check.avd/config.ini" <<EOF
abi.type=x86_64
disk.dataPartition.size=6G
hw.cpu.arch=x86_64
hw.cpu.ncore=4
hw.lcd.density=420
hw.lcd.height=2424
hw.lcd.width=1080
hw.ramSize=4G
image.sysdir.1=$android_system_image/
tag.id=google_apis_playstore
EOF

  log "Opening $(basename "$apk") on an emulator."
  ANDROID_HOME="$android_sdk" ANDROID_AVD_HOME="$avd_home" "$android_sdk/emulator/emulator" \
    -avd launch-check -port "$port" -no-window -no-audio -no-snapshot -no-metrics -gpu swiftshader_indirect \
    > "$state_dir/launch-check.log" 2>&1 &
  local emulator_pid=$!
  trap "kill $emulator_pid 2>/dev/null || true; wait $emulator_pid || true; rm -rf '$avd_home'" EXIT

  local adb=("$android_sdk/platform-tools/adb" -s "emulator-$port")
  until [[ "$("${adb[@]}" shell getprop sys.boot_completed 2>/dev/null)" == 1 ]]; do
    kill -0 "$emulator_pid"
    sleep 2
  done
  "${adb[@]}" install --abi arm64-v8a "$apk"
  "${adb[@]}" shell am start -W -n "$package/.MainActivity"
  sleep 30

  local crashes
  crashes="$("${adb[@]}" logcat -d -b crash)"
  if grep -qF "$package" <<< "$crashes" || ! "${adb[@]}" shell pidof "$package"; then
    log "The app did not stay open."
    grep -F -m 1 -A 30 "$package" <<< "$crashes" || true
    return 1
  fi
  log "The app stayed open."
}

# Called as an `if` condition, where bash ignores `set -e`, so every step checks
# its own failure. The Android app offers a release only when its notes carry
# the version-code marker next to an uploaded APK.
attach_android() {
  local version="$1" version_code="$2" apk_dir="$3"
  local version_code_marker="<!-- android-version-code: $version_code -->"
  local notes_file="$state_dir/release-notes.md"
  gh release view "v$version" --repo "$repository" --json body --jq .body > "$notes_file" || return
  if ! grep -qF "$version_code_marker" "$notes_file"; then
    printf '\n%s\n' "$version_code_marker" >> "$notes_file" || return
    gh release edit "v$version" --repo "$repository" --notes-file "$notes_file" || return
  fi
  gh release upload "v$version" "$apk_dir"/*.apk --repo "$repository" --clobber
}

publish_nightly() {
  mkdir -p "$state_dir"
  local log_file="$state_dir/last-run.log"

  cd "$repo_root"
  GH_TOKEN="$(gh auth token --user "$github_account")"
  export GH_TOKEN

  git fetch --no-tags origin "$branch"
  git checkout --quiet --force --detach "origin/$branch"
  git reset --quiet --hard
  git clean --quiet -fd

  local commit published_tag
  commit="$(git rev-parse HEAD)"
  published_tag="$(published_tag_of "$commit")"
  if [[ -n "$published_tag" ]]; then
    log "${commit:0:10} is already published as ${published_tag}."
    return
  fi
  local published_upstream_tag
  published_upstream_tag="$(marker upstream-release "$(latest_published_body)")"

  local upstream_tag
  upstream_tag="$(merged_upstream_nightly)"
  if [[ -z "$upstream_tag" ]]; then
    log "${branch} holds none of upstream's recent nightlies."
    return 1
  fi

  # A build that failed retries only once the branch moves.
  local failed_marker="$state_dir/failed-build"
  if [[ "$(cat "$failed_marker" 2>/dev/null)" == "$upstream_tag $commit" ]]; then
    log "The build of ${upstream_tag} on ${commit} already failed; waiting for a new commit."
    return
  fi

  local package_version stable_version major minor patch version
  package_version="$(jq -r .version apps/desktop/package.json)"
  stable_version="${package_version%%-*}"
  IFS=. read -r major minor patch <<< "$stable_version"
  # 1HHMM: fixed width without a leading zero, so tags sort by time as text and stay valid semver.
  version="${major}.${minor}.$((patch + 1))-nightly.$(date -u +%Y%m%d).$((10000 + 10#$(date -u +%H%M)))"

  local upstream_changes=""
  if [[ -n "$published_upstream_tag" && "$published_upstream_tag" != "$upstream_tag" ]]; then
    fetch_upstream_tag "$published_upstream_tag"
    # GitHub rejects release notes over 125,000 characters, which a few days of upstream exceed.
    upstream_changes="$(git log --reverse --first-parent --format='- %s' "${published_upstream_tag}..${upstream_tag}" | tail -n 500)"
  fi

  exec > >(tee "$log_file") 2>&1
  log "Building ${version} from ${upstream_tag} on ${commit}."
  local assets_dir="$state_dir/release"
  rm -rf "$assets_dir"
  # A separate process, because bash ignores `set -e` inside an `if` condition.
  if ! bash "$repo_root/scripts/custom-nightly-linux.sh" --build-in-container "$version" "$assets_dir"; then
    echo "$upstream_tag $commit" > "$failed_marker"
    report_failure "Custom nightly build of ${commit:0:10} failed" \
      "The Linux builder could not build \`$commit\` on \`$branch\`, so no release was published. It retries once \`$branch\` moves." \
      "$log_file"
    git reset --quiet --hard
    return 1
  fi
  git reset --quiet --hard

  publish_release "$version" "$upstream_tag" "$commit" "$upstream_changes" "$assets_dir"
  rm -f "$failed_marker"
  log "Published v${version}."

  local failed=false
  if install_build "$version"; then
    log "Installed v${version} on this machine."
  else
    report_failure "Custom nightly install of v${version} failed" \
      "The Linux builder published \`v$version\` but could not install it on this machine. The update button or \`t3 update $version\` can install it." \
      "$log_file"
    failed=true
  fi

  # Minutes since the epoch keep version codes increasing across builds.
  local version_code=$(($(date -u +%s) / 60))
  local android_dir="$state_dir/android"
  rm -rf "$android_dir"
  if bash "$repo_root/scripts/custom-nightly-linux.sh" --build-android-in-container "$version" "$version_code" "$android_dir" \
    && timeout 15m bash "$repo_root/scripts/custom-nightly-linux.sh" --check-android-launch "$android_dir"/*.apk \
    && attach_android "$version" "$version_code" "$android_dir"; then
    log "Attached the Android APK to v${version}."
  else
    report_failure "Custom nightly APK of v${version} failed" \
      "The Linux builder published \`v$version\` without its Android APK, so phones keep their version. It retries once \`$branch\` moves." \
      "$log_file"
    failed=true
  fi
  git reset --quiet --hard
  [[ "$failed" == false ]]
}

main() {
  case "${1:-}" in
    --install) install_timer ;;
    --uninstall) uninstall_timer ;;
    --build-in-container) run_in_container --build-cli-archive "$2" "$3" ;;
    --build-android-in-container) run_in_container --build-android "$2" "$3" "$4" ;;
    --build-cli-archive) cd "$repo_root" && build_cli_archive "$2" "$3" ;;
    --build-android) cd "$repo_root" && build_android "$2" "$3" "$4" ;;
    --check-android-launch) check_android_launch "$2" ;;
    *) publish_nightly ;;
  esac
}

# Each run checks out a new copy of this file, so bash must not read past this line.
main "$@"; exit
