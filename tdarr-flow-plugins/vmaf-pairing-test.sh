#!/usr/bin/env bash
# Checks that Run VMAF Quality Check's re-timestamping pairs frame N with frame N whatever the two containers are
# (issue #159). The same video stream is written to MP4 and copied to Matroska, so every correct pair is identical and
# ffmpeg's psnr filter, which pairs frames by timestamp the same way libvmaf's does, reports "inf" for it. The filter text
# comes from the plugin itself. Needs ffmpeg and node; no GPU and no libvmaf.
#
#   tdarr-flow-plugins/vmaf-pairing-test.sh
set -euo pipefail

fail() { echo "FAIL: $*" >&2; exit 1; }
cd "$(dirname "$0")/.."
plugin=./tdarr-flow-plugins/root/defaults/tdarr-plugins/LocalFlowPlugins/video/runVmaf/1.0.0/index.js
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

# number of pairs that are not identical; arguments: reference, encode, re-timestamping filters
wrong_pairs() {
  rm -f "$work/psnr.log"
  ffmpeg -v error -nostdin -xerror -i "$1" -i "$2" -an \
    -filter_complex "[0:v]$3[ref];[1:v]$3[dist];[dist][ref]psnr=stats_file=$work/psnr.log" -f null -
  [ "$(wc -l < "$work/psnr.log")" -ge 240 ] || fail "psnr compared fewer than 240 frames of $1 and $2"
  grep -vc 'psnr_avg:inf' "$work/psnr.log" || true
}

for r in 24000/1001 30000/1001 24/1; do
  num=${r%/*}; den=${r#*/}
  ffmpeg -v error -nostdin -y -f lavfi -i "testsrc2=size=320x240:rate=$r" -frames:v 240 \
    -c:v mpeg4 -q:v 2 -video_track_timescale "$num" "$work/a.mp4"
  ffmpeg -v error -nostdin -y -i "$work/a.mp4" -c copy "$work/a.mkv"
  retime=$(node -e 'console.log(require(process.argv[1]).retimeFilter({ num: Number(process.argv[2]), den: Number(process.argv[3]) }))' "$plugin" "$num" "$den")
  for pair in mp4:mkv mkv:mp4 mp4:mp4 mkv:mkv; do
    n=$(wrong_pairs "$work/a.${pair%:*}" "$work/a.${pair#*:}" "$retime")
    [ "$n" = 0 ] || fail "$r, reference ${pair%:*}, encode ${pair#*:}: $n frames paired with the wrong frame ($retime)"
    echo "   ok   $r, reference ${pair%:*}, encode ${pair#*:}: every frame paired with itself"
  done
  # the test must be able to see the fault: the filter used before the fix mispairs an MP4 reference with an MKV encode
  n=$(wrong_pairs "$work/a.mp4" "$work/a.mkv" "setpts=N*$den/($num*TB)")
  [ "$n" -gt 0 ] || fail "$r: the old filter paired every frame correctly, so this test proves nothing"
  echo "   ok   $r: the old filter mispairs $n of 240 frames (MP4 reference, MKV encode)"
done
