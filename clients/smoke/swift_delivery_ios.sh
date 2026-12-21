#!/usr/bin/env bash
set -euo pipefail

device=${1:?Pass the UDID of a booted iOS simulator}
root=$(cd "$(dirname "$0")/../.." && pwd)
out=$(mktemp -d "${TMPDIR:-/tmp}/floven-swift-ios.XXXXXX")
echo "Swift smoke workspace: $out"
bun "$root/clients/smoke/generate.ts" "$out"
sdk=$(xcrun --sdk iphonesimulator --show-sdk-path)
client="$out/swift/Sources/FlovenEvents/Client.swift"
xcrun --sdk iphonesimulator swiftc -target arm64-apple-ios16.0-simulator -sdk "$sdk" \
    "$client" "$root/clients/smoke/swift.swift" "$root/clients/adapters/TrackingView.swift" -o "$out/ios-vectors"
xcrun simctl spawn "$device" "$out/ios-vectors" "$root/clients/smoke/vectors.json"
xcrun --sdk iphonesimulator swiftc -target arm64-apple-ios16.0-simulator -sdk "$sdk" \
    "$client" "$root/clients/smoke/swift_delivery.swift" -o "$out/ios-delivery"
for phase in seed replay revoked; do
    xcrun simctl spawn "$device" "$out/ios-delivery" "$phase" "$out/storage" "$root/clients/smoke/vectors.json"
done
