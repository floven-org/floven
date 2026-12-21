#!/usr/bin/env bash
set -euo pipefail

device=${1:?Pass the UDID of a booted iOS simulator}
flutter=${FLUTTER:-flutter}
root=$(cd "$(dirname "$0")/../.." && pwd)
out=$(mktemp -d "${TMPDIR:-/tmp}/floven-flutter-ios.XXXXXX")
echo "Flutter smoke workspace: $out"

bun "$root/clients/smoke/generate.ts" "$out/generated"
suffix=$(basename "$out" | cut -d . -f 2 | tr "[:upper:]" "[:lower:]")
"$flutter" create --platforms=ios --project-name floven_delivery --org "org.floven.smoke$suffix" --no-pub "$out/app"
cd "$out/app"
cp "$root/clients/smoke/flutter_delivery.dart" lib/main.dart
cp "$root/clients/smoke/dart_delivery.dart" "$root/clients/adapters/tracking_lifecycle.dart" lib/
cp "$root/clients/smoke/vectors.json" .
cat > pubspec.yaml <<'YAML'
name: floven_delivery
publish_to: none
environment:
  sdk: '>=3.0.0 <4.0.0'
dependencies:
  flutter:
    sdk: flutter
  floven_events:
    path: ../generated/dart
flutter:
  assets:
    - vectors.json
YAML

"$flutter" build ios --simulator --debug
app=build/ios/iphonesimulator/Runner.app
bundle=$(/usr/libexec/PlistBuddy -c 'Print CFBundleIdentifier' "$app/Info.plist")
xcrun simctl install "$device" "$app"
container=$(xcrun simctl get_app_container "$device" "$bundle" data)
status="$container/tmp/floven-delivery/status"
for phase in seed replay revoked; do
    xcrun simctl launch "$device" "$bundle"
    for ((attempt=0; attempt<120; attempt++)); do
        if [[ -f "$status" ]] && [[ $(cat "$status") == "$phase "* ]]; then break; fi
        sleep 1
    done
    actual=$(cat "$status")
    printf '%s\n' "$actual"
    [[ "$actual" == "$phase PASS" ]]
    xcrun simctl terminate "$device" "$bundle"
done
