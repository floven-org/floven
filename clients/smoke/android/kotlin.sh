#!/usr/bin/env bash
set -euo pipefail
root=$(cd "$(dirname "$0")/../../.." && pwd)
out=$(mktemp -d)
app=floven.probe.kotlinqueue
gradle_bin=${GRADLE_BIN:-gradle}
: "${ANDROID_HOME:?Set ANDROID_HOME to the Android SDK directory}"
cd "$root"
bun clients/smoke/generate.ts "$out"
cd "$out"
mkdir -p app/src/main/{java,assets}
cp "$root"/clients/smoke/{kotlin.kt,android/KotlinProbe.kt} app/src/main/java/
cp "$root"/clients/smoke/vectors.json app/src/main/assets/
cat > settings.gradle.kts <<'GRADLE'
pluginManagement { repositories { google(); mavenCentral(); gradlePluginPortal() } }
dependencyResolutionManagement { repositories { google(); mavenCentral() } }
rootProject.name = "FlovenKotlinProbe"
include(":app")
includeBuild("kotlin")
GRADLE
cat > app/build.gradle.kts <<'GRADLE'
plugins { id("com.android.application") version "9.5.3" }
android {
    namespace = "floven.probe.kotlinqueue"
    compileSdk = 36
    defaultConfig {
        applicationId = namespace
        minSdk = 26
        targetSdk = 35
        versionCode = providers.gradleProperty("probeVersion").getOrElse("1").toInt()
        versionName = versionCode.toString()
    }
}
dependencies {
    implementation("floven.events:floven-events:0.2.0")
    implementation("org.jetbrains.kotlinx:kotlinx-coroutines-core:1.10.2")
}
GRADLE
cat > app/src/main/AndroidManifest.xml <<'XML'
<manifest xmlns:android="http://schemas.android.com/apk/res/android">
    <application android:label="Floven Kotlin Probe" android:allowBackup="false">
        <activity android:name=".KotlinProbe" android:exported="true" />
    </application>
</manifest>
XML

run_phase() {
    adb shell am force-stop "$app"
    adb shell am start -n "$app/.KotlinProbe" --es phase "$1"
    for _ in {1..90}; do
        pid=$(adb shell pidof -s "$app" | tr -d '\r' || :)
        if [[ -n $pid ]]; then
            logs=$(adb logcat -d --pid="$pid" -s FlovenKotlin:I System.out:I)
            if [[ $logs == *"FAIL $1"* ]]; then
                printf '%s\n' "$logs"
                return 1
            fi
            if [[ $logs == *"PASS $1"* ]]; then
                printf '%s\n' "$logs"
                return 0
            fi
        fi
        sleep 1
    done
    echo "Timed out waiting for $1" >&2
    return 1
}

"$gradle_bin" :app:assembleDebug
adb install -r -d app/build/outputs/apk/debug/app-debug.apk
adb shell pm clear "$app"
run_phase seed
adb shell am force-stop "$app"
"$gradle_bin" :app:assembleDebug -PprobeVersion=2
adb install -r -d app/build/outputs/apk/debug/app-debug.apk
run_phase replay
run_phase consent
echo "Kotlin APKs and Gradle sources: $out"
