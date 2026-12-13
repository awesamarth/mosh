#!/bin/sh
set -eu
here=$(CDPATH= cd -- "$(dirname "$0")" && pwd)
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
cd "$tmp"
archive=${MOSH_ARCHIVE:-"$tmp/ffmpeg.tar.xz"}
if [ ! -f "$archive" ]; then
  curl -fsSL https://ffmpeg.org/releases/ffmpeg-7.1.2.tar.xz -o "$tmp/ffmpeg.tar.xz"
  archive="$tmp/ffmpeg.tar.xz"
fi
node -e 'if(require("crypto").createHash("sha256").update(require("fs").readFileSync(process.argv[1])).digest("hex") !== "089bc60fb59d6aecc5d994ff530fd0dcb3ee39aa55867849a2bbc4e555f9c304") throw Error("FFmpeg SHA256 mismatch")' "$archive"
tar xf "$archive"
cd ffmpeg-7.1.2
cp "$here/controls.h" libavcodec/
node -e '
const fs = require("fs"), file="libavcodec/mpegvideo_dec.c";
const src=fs.readFileSync(file,"utf8"), tag="void ff_mpv_reconstruct_mb(";
if (src.split(tag).length !== 2) throw Error("Unexpected FFmpeg source");
fs.writeFileSync(file, src.replace(tag,"static void mosh_original_mb(") + "\n" + fs.readFileSync(process.argv[1],"utf8"));
' "$here/hook.inc"
cc=${CC:-cc}
flags=""
if [ "$(uname -s)" = Darwin ]; then
  sdk=${SDKROOT:-$(xcrun --show-sdk-path)}
  if ! echo 'int main(void){return 0;}' | "$cc" -isysroot "$sdk" -x c - -o test-link 2>/dev/null; then
    sdk=/Library/Developer/CommandLineTools/SDKs/MacOSX15.2.sdk
  fi
  flags="-isysroot $sdk -mmacosx-version-min=13.0"
fi
./configure --cc="$cc" --extra-cflags="$flags" --extra-ldflags="$flags" \
  --disable-everything --disable-autodetect --disable-doc --disable-debug --disable-network \
  --disable-programs --disable-avdevice --disable-avformat --disable-avfilter --disable-swscale \
  --disable-swresample --disable-x86asm --enable-decoder=mpeg4 || { tail -30 ffbuild/config.log; exit 1; }
make -s -j"${JOBS:-6}" libavcodec/libavcodec.a libavutil/libavutil.a
"$cc" $flags -O2 -I. "$here/decode.c" libavcodec/libavcodec.a libavutil/libavutil.a -lm -lpthread -o mosh-decode
cp mosh-decode "$here/mosh-decode.tmp"
mv "$here/mosh-decode.tmp" "$here/mosh-decode"
