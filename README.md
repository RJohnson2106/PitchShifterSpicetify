# Pitch Shift for Spicetify

![Pitch Shift panel](preview.png)

Pitch Shift changes the pitch of anything Spotify plays by ±12 semitones, with ±100 cents of fine tuning. Playback speed stays the same. You can use it for singing along in a different key, practising an instrument against a track, or just hearing songs differently.

**Windows only for now.** It's tested on Spotify 1.3.11 with Spicetify 2.46.

## Why it needs a virtual audio cable
The Spotify desktop app decodes and plays music in its native engine, so a Spicetify extension never gets to touch the sound directly. Pitch Shift works around this:

```
Spotify ──► CABLE Input (virtual cable) ──► CABLE Output ──► [Pitch Shift] ──► your headphones / speakers
```

The extension switches Spotify's output to the cable when it starts, and back when you turn it off.

## Setup (one time)
1. **Install the extension** from the Spicetify Marketplace (search for "Pitch Shift"). Or install it manually by copying `pitchShift.js` into `%APPDATA%\spicetify\Extensions`, then running `spicetify config extensions pitchShift.js` and `spicetify apply`.
2. **Install VB-Audio Virtual Cable** (free) from https://vb-audio.com/Cable/, then reboot if it asks you to.
3. **Let Spotify capture audio.** Spotify has no permission prompt for audio capture, so it must be started with the `--use-fake-ui-for-media-stream` flag. Set this up in two places:
   - **Spicetify's config,** so `spicetify apply` and `spicetify restart` use the flag: open `%APPDATA%\spicetify\config-xpui.ini` and set
     `spotify_launch_flags = --use-fake-ui-for-media-stream`
     (Running `spicetify config spotify_launch_flags ...` doesn't work here, because Spicetify mistakes the `--` value for one of its own options.)
   - **Your Spotify shortcuts** (Start menu, desktop, taskbar): right-click the shortcut → Properties → add ` --use-fake-ui-for-media-stream` to the end of **Target**. For a pinned taskbar icon, Shift+right-click → Properties.
4. Restart Spotify and click the **tuner icon** (a gauge with a needle) in the playbar. The status line should say *Running*.

> **Security note:** `--use-fake-ui-for-media-stream` approves audio capture without asking for anything running inside Spotify, including other extensions you install. Pitch Shift only captures the virtual cable.

## Use
- The slider and the ±1 buttons change semitones. **Fine** adjusts cents. The preset buttons jump straight to a value.
- Shortcuts: **Ctrl+Alt+↑ / ↓** move one semitone, and **Ctrl+Alt+0** resets.
- **From** should be *CABLE Output*. **To** is where you want to hear the result.
- Unchecking **Enabled** sends Spotify's output straight back to your normal device.
- Your settings are remembered. At exactly 0 semitones the audio skips the shifter and passes through unchanged.

## Quality modes
- **High (default):** uses [Signalsmith Stretch](https://signalsmith-audio.co.uk/code/stretch/) 1.3.2 (MIT licence). Drum hits stay sharp, chords wobble less, and it uses about 1–2% of one CPU core. It adds about 120 ms of delay.
- **Light:** the built-in phase vocoder (peak-locked, FFT 2048 with 8× overlap). It has less delay (about 50 ms) but sounds a bit more "phasey". If High can't load, the extension switches to Light automatically.

Offline comparison (higher sharpness and lower warble are better):

| shift | engine | click sharpness | chord warble | CPU (10 s stereo) |
|---|---|---|---|---|
| −7 | Light | 0.77 | 0.187 | 366 ms |
| −7 | High | 0.99 | 0.148 | 122 ms |
| +4 | Light | 0.82 | 0.114 | |
| +4 | High | 0.99 | 0.105 | |
| +12 | Light | 0.94 | 0.100 | |
| +12 | High | 1.00 | 0.041 | |

## Troubleshooting
| Status message | Fix |
|---|---|
| *No virtual audio cable found* | Install VB-Audio Virtual Cable, or pick your cable's output under **From**. |
| *Audio capture was blocked* | Spotify wasn't started with `--use-fake-ui-for-media-stream` (see setup step 3). |
| Running, but no sound | Click **Restart audio**, and check that **To** is your real headphones/speakers. |
| Lyrics are slightly ahead | That's expected: the processing adds a little delay. |

## Limitations
- **No speed control.** The extension only receives audio as Spotify plays it, in real time, so it can't speed playback up. Spotify's own music speed control is limited to certain accounts.
- **Windows only.** macOS and Linux would need a different virtual cable (e.g. BlackHole) and haven't been tested.

## Building from source
`pitchShift.js` is generated. Edit `src/pitchShift.src.js` and run `sh build.sh`. That joins it with `vendor/SignalsmithStretch.js` into the single file that Spicetify and the Marketplace load.

## Uninstall
Uncheck **Enabled** first, so Spotify's output goes back to normal. Then remove the extension from the Marketplace, or run `spicetify config extensions pitchShift.js-` and then `spicetify apply`.

## License
MIT. See [LICENSE](LICENSE) and [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
