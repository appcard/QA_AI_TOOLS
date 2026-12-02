#!/bin/sh
# Build and sign mini-clicker.apk. No Gradle, no network: the only compile
# dependency is android.jar. See README.md for why this tool exists.
set -e
cd "$(dirname "$0")"

# Defaults are the Windows box this was first built on; on macOS the SDK lives under
# ~/Library and the build tools carry no .bat/.exe suffix. Override any of these:
#   API=30 BUILD_TOOLS=30.0.2 ./build.sh
case "$(uname -s)" in
  Darwin) SDK_DEFAULT="$HOME/Library/Android/sdk"; JAVA_DEFAULT=$(/usr/libexec/java_home 2>/dev/null || true); BAT=""; EXE="" ;;
  *)      SDK_DEFAULT="$HOME/AppData/Local/Android/Sdk"; JAVA_DEFAULT="/c/Program Files/Java/jdk-24"; BAT=".bat"; EXE=".exe" ;;
esac
JAVA_HOME=${JAVA_HOME:-$JAVA_DEFAULT}
SDK=${ANDROID_SDK:-$SDK_DEFAULT}
API=${API:-31}                 # match the terminal's Android version
BUILD_TOOLS=${BUILD_TOOLS:-36.1.0}

export PATH="$JAVA_HOME/bin:$PATH"
AJAR="$SDK/platforms/android-$API/android.jar"
BT="$SDK/build-tools/$BUILD_TOOLS"

rm -rf build/classes build/dex
mkdir -p build/classes build/dex

javac --release 11 -nowarn -cp "$AJAR" -d build/classes src/com/ntr/miniclick/Clicker.java
"$BT/d8$BAT" --min-api 21 --lib "$AJAR" --output build/dex build/classes/com/ntr/miniclick/*.class  # inner classes too (anonymous Comparator)
"$BT/aapt2$EXE" link -I "$AJAR" --manifest AndroidManifest.xml -o build/base.apk \
  --min-sdk-version 21 --target-sdk-version "$API"

cp build/base.apk build/unsigned.apk
# `jar` updates the zip in place; Compress-Archive is unreliable on this box.
(cd build/dex && jar --update --file ../unsigned.apk classes.dex)
"$BT/zipalign$EXE" -f 4 build/unsigned.apk build/aligned.apk

# Throwaway signing key — the APK is only ever installed by hand on a test terminal.
[ -f build/debug.keystore ] || keytool -genkeypair -keystore build/debug.keystore \
  -storepass android -keypass android -alias ntrclicker -keyalg RSA -keysize 2048 \
  -validity 10000 -dname "CN=NTR Mini Clicker"

"$BT/apksigner$BAT" sign --ks build/debug.keystore --ks-pass pass:android \
  --key-pass pass:android --ks-key-alias ntrclicker \
  --out build/mini-clicker.apk build/aligned.apk

echo "built build/mini-clicker.apk"
echo "install: adb install -r -t tools/mini-clicker/build/mini-clicker.apk"
