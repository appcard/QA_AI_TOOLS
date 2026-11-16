#!/bin/sh
# Build and sign mini-clicker.apk. No Gradle, no network: the only compile
# dependency is android.jar. See README.md for why this tool exists.
set -e
cd "$(dirname "$0")"

JAVA_HOME=${JAVA_HOME:-/c/Program Files/Java/jdk-24}
SDK=${ANDROID_SDK:-$HOME/AppData/Local/Android/Sdk}
API=${API:-31}                 # match the terminal's Android version
BUILD_TOOLS=${BUILD_TOOLS:-36.1.0}

export PATH="$JAVA_HOME/bin:$PATH"
AJAR="$SDK/platforms/android-$API/android.jar"
BT="$SDK/build-tools/$BUILD_TOOLS"

rm -rf build/classes build/dex
mkdir -p build/classes build/dex

javac --release 11 -nowarn -cp "$AJAR" -d build/classes src/com/ntr/miniclick/Clicker.java
"$BT/d8.bat" --min-api 21 --lib "$AJAR" --output build/dex build/classes/com/ntr/miniclick/*.class  # inner classes too (anonymous Comparator)
"$BT/aapt2.exe" link -I "$AJAR" --manifest AndroidManifest.xml -o build/base.apk \
  --min-sdk-version 21 --target-sdk-version "$API"

cp build/base.apk build/unsigned.apk
# `jar` updates the zip in place; Compress-Archive is unreliable on this box.
(cd build/dex && jar --update --file ../unsigned.apk classes.dex)
"$BT/zipalign.exe" -f 4 build/unsigned.apk build/aligned.apk

# Throwaway signing key — the APK is only ever installed by hand on a test terminal.
[ -f build/debug.keystore ] || keytool -genkeypair -keystore build/debug.keystore \
  -storepass android -keypass android -alias ntrclicker -keyalg RSA -keysize 2048 \
  -validity 10000 -dname "CN=NTR Mini Clicker"

"$BT/apksigner.bat" sign --ks build/debug.keystore --ks-pass pass:android \
  --key-pass pass:android --ks-key-alias ntrclicker \
  --out build/mini-clicker.apk build/aligned.apk

echo "built build/mini-clicker.apk"
echo "install: adb install -r -t tools/mini-clicker/build/mini-clicker.apk"
