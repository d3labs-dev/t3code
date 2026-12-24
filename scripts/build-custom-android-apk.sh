#!/bin/bash
# Builds the fork's signed Android APK from apps/mobile-nitro. The app updates itself from GitHub releases.
# Needs Bun, Java 17 in JAVA_HOME, the Android SDK in ANDROID_HOME, and the release
# keystore in T3CODE_ANDROID_KEYSTORE with its password in T3CODE_ANDROID_KEYSTORE_PASSWORD.

set -euo pipefail

if [[ $# -ne 3 ]]; then
  echo "Usage: $0 <version-name> <version-code> <output.apk>" >&2
  exit 1
fi
: "${T3CODE_ANDROID_KEYSTORE:?Set T3CODE_ANDROID_KEYSTORE to the release keystore path.}"
: "${T3CODE_ANDROID_KEYSTORE_PASSWORD:?Set T3CODE_ANDROID_KEYSTORE_PASSWORD.}"

keystore="$(cd "$(dirname "$T3CODE_ANDROID_KEYSTORE")" && pwd)/$(basename "$T3CODE_ANDROID_KEYSTORE")"
output="$(cd "$(dirname "$3")" && pwd)/$(basename "$3")"
repo_root="$(cd "$(dirname "$0")/.." && pwd)"

export NITRO_ANDROID_KEYSTORE_PATH="$keystore"
export NITRO_ANDROID_KEYSTORE_PASSWORD="$T3CODE_ANDROID_KEYSTORE_PASSWORD"
export NITRO_ANDROID_KEY_ALIAS="${T3CODE_ANDROID_KEY_ALIAS:-t3code-custom}"
export NITRO_ANDROID_KEY_PASSWORD="$T3CODE_ANDROID_KEYSTORE_PASSWORD"

cd "$repo_root"
vp run --filter @t3tools/mobile-nitro prepare:native

cd apps/mobile-nitro/android
# Incremental Kotlin drops classes once pnpm moves a patched package, so nothing compiled
# earlier may survive. The slow part, the C++ in .nitro/android/cxx, is safe to reuse.
rm -rf app/build ../.nitro/android/runtime-build ../node_modules/nitro-ui-cli/android/gradle-plugin/build
# Release lint gates nothing the fork's checks miss. d3code.gradle builds without
# notifications when both of the last two properties are empty, and fails when one is.
./gradlew :app:assembleRelease \
  --no-build-cache \
  -x lintVitalRelease \
  -PnitroUIAbis=arm64-v8a \
  "-PnitroVersionName=$1" \
  "-PnitroVersionCode=$2" \
  "-Pd3codeReleasesUrl=${T3CODE_ANDROID_UPDATE_RELEASES_URL:-https://api.github.com/repos/d3labs-dev/t3code/releases}" \
  "-Pd3codeExpoProjectId=${T3CODE_EXPO_PROJECT_ID:-}" \
  "-Pd3codeGoogleServicesFile=${T3CODE_ANDROID_GOOGLE_SERVICES_FILE:-}"
cp app/build/outputs/apk/release/app-release.apk "$output"
echo "Built $output"
