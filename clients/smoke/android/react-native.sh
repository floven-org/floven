#!/usr/bin/env bash
set -euo pipefail
root=$(cd "$(dirname "$0")/../../.." && pwd)
out=${FLOVEN_RN_PROBE_DIR:-$(mktemp -d)}
app=floven.probe.hermesqueue
activity="$app/.ReactNativeProbe"
gradle_bin=${GRADLE_BIN:-gradle}
: "${ANDROID_HOME:?Set ANDROID_HOME to the Android SDK directory}"
cd "$root"
bun run build
bun clients/smoke/generate.ts "$out"
mkdir -p "$out"/app/src/main/{java,assets}
cp clients/smoke/react-native.js "$out"/index.js
cp clients/smoke/vectors.json "$out"/
cp clients/smoke/android/ReactNativeProbe.kt "$out"/app/src/main/java/
cat > "$out"/package.json <<'JSON'
{
  "name": "floven-hermes-probe",
  "private": true,
  "dependencies": {
    "@react-native-async-storage/async-storage": "2.2.0",
    "react": "19.3.0",
    "react-native": "0.89.1"
  },
  "devDependencies": {
    "@react-native-community/cli": "21.1.2",
    "@react-native/babel-preset": "0.89.1",
    "@react-native/community-cli-plugin": "0.89.1",
    "@react-native/metro-config": "0.89.1"
  }
}
JSON
cat > "$out"/babel.config.js <<'JS'
module.exports = { presets: ['module:@react-native/babel-preset'] };
JS
cat > "$out"/metro.config.js <<'JS'
const {getDefaultConfig} = require('@react-native/metro-config');
module.exports = getDefaultConfig(__dirname);
JS
cd "$out"
npm install --no-audit --no-fund
mkdir -p node_modules/@floven/sdk
cp "$root"/package.json node_modules/@floven/sdk/
cp -R "$root"/dist node_modules/@floven/sdk/
npx --no-install react-native bundle --entry-file index.js --platform android --dev false \
    --max-workers 2 --bundle-output app/src/main/assets/index.android.bundle
rn_native_setup=node_modules/react-native/ReactAndroid/cmake-utils/default-app-setup
mkdir -p app/src/main/jni
cp "$rn_native_setup"/{CMakeLists.txt,OnLoad.cpp} app/src/main/jni/
# React Native registers AsyncStorage's generated TurboModule through this provider.
cat > app/src/main/jni/autolinking.h <<'CPP'
#pragma once
#include "rnasyncstorage.h"

namespace facebook::react {
inline void autolinking_registerProviders(
    const std::shared_ptr<const ComponentDescriptorProviderRegistry>&) {}

inline std::shared_ptr<TurboModule> autolinking_cxxModuleProvider(
    const std::string&, const std::shared_ptr<CallInvoker>&) {
  return nullptr;
}

inline std::shared_ptr<TurboModule> autolinking_ModuleProvider(
    const std::string& name, const JavaTurboModule::InitParams& params) {
  return rnasyncstorage_ModuleProvider(name, params);
}
}
CPP
async_storage=node_modules/@react-native-async-storage/async-storage
async_src="$async_storage/android/src"
node node_modules/@react-native/codegen/lib/cli/combine/combine-js-to-schema-cli.js \
    --platform android async-storage-schema.json "$async_storage/src/NativeAsyncStorageModule.ts"
node node_modules/react-native/scripts/generate-specs-cli.js \
    --platform android --schemaPath async-storage-schema.json --outputDir async-storage-codegen \
    --libraryName rnasyncstorage --javaPackageName com.reactnativecommunity.asyncstorage --libraryType modules
cp async-storage-codegen/jni/{rnasyncstorage.h,rnasyncstorage-generated.cpp} app/src/main/jni/
async_package=com/reactnativecommunity/asyncstorage
mkdir -p "app/src/main/java/$async_package"
for set in main javaPackage; do
    cp "$async_src/$set/java/$async_package/"*.java "app/src/main/java/$async_package/"
done
cp "async-storage-codegen/java/$async_package/NativeAsyncStorageModuleSpec.java" "app/src/main/java/$async_package/"
cat > "app/src/main/java/$async_package/BuildConfig.java" <<'JAVA'
package com.reactnativecommunity.asyncstorage;

final class BuildConfig {
    static final long AsyncStorage_db_size = 6L;
    static final boolean AsyncStorage_useDedicatedExecutor = false;
    static final boolean AsyncStorage_useNextStorage = false;
    static final boolean IS_NEW_ARCHITECTURE_ENABLED = true;
}
JAVA
cat > settings.gradle.kts <<'GRADLE'
pluginManagement { repositories { google(); mavenCentral(); gradlePluginPortal() } }
dependencyResolutionManagement { repositories { google(); mavenCentral() } }
rootProject.name = "FlovenHermesProbe"
include(":app")
GRADLE
cat > gradle.properties <<'GRADLE'
android.useAndroidX=true
GRADLE
cat > app/build.gradle.kts <<'GRADLE'
plugins { id("com.android.application") version "9.5.3" }
val compileAppModules = providers.gradleProperty("compileAppModules").isPresent
android {
    namespace = "floven.probe.hermesqueue"
    compileSdk = 36
    ndkVersion = "27.1.12297006"
    if (compileAppModules) {
        buildFeatures { prefab = true }
        externalNativeBuild.cmake {
            path = file("src/main/jni/CMakeLists.txt")
            version = "3.22.1"
        }
    }
    defaultConfig {
        applicationId = namespace
        minSdk = 26
        targetSdk = 35
        versionCode = providers.gradleProperty("probeVersion").getOrElse("1").toInt()
        versionName = versionCode.toString()
        ndk { abiFilters.add("arm64-v8a") }
        if (compileAppModules) {
            externalNativeBuild.cmake.arguments(
                "-DREACT_ANDROID_DIR=${rootDir}/node_modules/react-native/ReactAndroid",
                "-DPROJECT_BUILD_DIR=${layout.buildDirectory.get().asFile}",
                "-DANDROID_STL=c++_shared",
            )
        }
    }
}
dependencies {
    implementation("com.facebook.react:react-android:0.89.1")
    implementation("com.facebook.hermes:hermes-android:260318099.0.9")
}
GRADLE
cat > app/src/main/AndroidManifest.xml <<'XML'
<manifest xmlns:android="http://schemas.android.com/apk/res/android">
    <uses-permission android:name="android.permission.INTERNET"/>
    <application android:label="Floven Hermes Probe" android:name=".ProbeApplication" android:allowBackup="false"
        android:theme="@style/Theme.AppCompat.Light.NoActionBar">
        <activity android:name=".ReactNativeProbe" android:exported="true" android:launchMode="singleTask" />
    </application>
</manifest>
XML

wait_for_log() {
    for _ in {1..90}; do
        pid=$(adb shell pidof -s "$app" | tr -d '\r' || :)
        if [[ -n $pid ]]; then
            logs=$(adb logcat -d --pid="$pid" -s ReactNativeJS:I AndroidRuntime:E)
            if [[ $logs == *"FlovenSmoke FAIL"* || $logs == *"FATAL EXCEPTION"* ]]; then
                printf '%s\n' "$logs"
                return 1
            fi
            if [[ $logs == *"FlovenSmoke RN Hermes $1"* ]]; then
                printf '%s\n' "$logs"
                return 0
            fi
        fi
        sleep 1
    done
    echo "Timed out waiting for $1" >&2
    return 1
}

start_probe() { adb shell am start -n "$activity"; }
restart_probe() {
    adb shell am force-stop "$app"
    start_probe
}

# Package the probe's module with the native runtime libraries from the React Native AAR.
"$gradle_bin" :app:externalNativeBuildDebug -PcompileAppModules
app_modules=$(find app/build/intermediates/cxx -path '*/obj/arm64-v8a/libappmodules.so' -print -quit)
mkdir -p app/src/main/jniLibs/arm64-v8a
cp "$app_modules" app/src/main/jniLibs/arm64-v8a/
"$gradle_bin" :app:assembleDebug
adb install -r -d app/build/outputs/apk/debug/app-debug.apk
adb shell pm clear "$app"
restart_probe
wait_for_log SEEDED
adb shell am force-stop "$app"
"$gradle_bin" :app:assembleDebug -PprobeVersion=2
adb install -r app/build/outputs/apk/debug/app-debug.apk
restart_probe
wait_for_log IN_FLIGHT
adb shell input keyevent KEYCODE_HOME
wait_for_log BACKGROUND
start_probe
wait_for_log REVOKED
restart_probe
wait_for_log PASS
echo "Hermes APK and Gradle sources: $out"
