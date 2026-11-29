#!/bin/sh
# Bundles src/pitchShift.src.js + vendor/SignalsmithStretch.js into a single Spicetify extension file.
cd "$(dirname "$0")"
{
  echo "// NAME: Pitch Shift"
  echo "// DESCRIPTION: Change the pitch of whatever Spotify is playing (semitones + cents), without changing speed."
  echo "// Bundles Signalsmith Stretch 1.3.2 (https://signalsmith-audio.co.uk/code/stretch/) — MIT License, (c) Geraint Luff / Signalsmith Audio Ltd."
  echo "(function () {"
  cat vendor/SignalsmithStretch.js
  echo
  cat src/pitchShift.src.js
  echo "})();"
} > pitchShift.js
echo "built pitchShift.js ($(wc -c < pitchShift.js) bytes)"
