// NAME: Pitch Shift
// AUTHOR: you
// DESCRIPTION: Change the pitch of whatever Spotify is playing (semitones + cents), without changing speed.
//
// How it works: Spotify desktop plays audio natively, so the UI layer cannot touch it directly.
// Route Spotify's output into a virtual audio cable (e.g. VB-Audio "CABLE Input"); this extension
// captures "CABLE Output", pitch-shifts it with a phase-vocoder AudioWorklet and plays it to your
// real speakers/headphones. Spotify must be started with --use-fake-ui-for-media-stream so the
// capture permission is granted (see README).

(function PitchShift() {
  if (!window.Spicetify || !Spicetify.Player || !Spicetify.Platform || !Spicetify.PopupModal || !Spicetify.LocalStorage || !Spicetify.Playbar) {
    setTimeout(PitchShift, 300);
    return;
  }

  // ---------------------------------------------------------------- DSP (AudioWorklet source)
  const WORKLET_SRC = String.raw`
class FFT {
  constructor(n) {
    this.n = n;
    this.rev = new Uint32Array(n);
    const bits = Math.log2(n);
    for (let i = 0; i < n; i++) {
      let r = 0;
      for (let b = 0; b < bits; b++) r |= ((i >> b) & 1) << (bits - 1 - b);
      this.rev[i] = r;
    }
    this.cos = new Float64Array(n / 2);
    this.sin = new Float64Array(n / 2);
    for (let i = 0; i < n / 2; i++) {
      this.cos[i] = Math.cos((2 * Math.PI * i) / n);
      this.sin[i] = Math.sin((2 * Math.PI * i) / n);
    }
  }
  // in-place, sign = -1 forward, +1 inverse (unnormalised)
  run(re, im, sign) {
    const n = this.n, rev = this.rev;
    for (let i = 0; i < n; i++) {
      const j = rev[i];
      if (j > i) {
        let t = re[i]; re[i] = re[j]; re[j] = t;
        t = im[i]; im[i] = im[j]; im[j] = t;
      }
    }
    for (let size = 2; size <= n; size <<= 1) {
      const half = size >> 1, step = n / size;
      for (let start = 0; start < n; start += size) {
        for (let k = 0, t = 0; k < half; k++, t += step) {
          const wr = this.cos[t], wi = sign * this.sin[t];
          const a = start + k, b = a + half;
          const xr = re[b] * wr - im[b] * wi;
          const xi = re[b] * wi + im[b] * wr;
          re[b] = re[a] - xr; im[b] = im[a] - xi;
          re[a] += xr; im[a] += xi;
        }
      }
    }
  }
}

// Streaming phase-vocoder pitch shifter using peak-region shifting with phase locking
// (Laroche & Dolson, 1999). Each spectral peak and its surrounding bins are moved as one unit,
// which keeps the partial's phase coherent and avoids the "phasey" sound of per-bin shifting.
class Shifter {
  constructor(N, osamp, sr, fft, win) {
    this.N = N; this.osamp = osamp; this.hop = N / osamp; this.latency = N - this.hop;
    this.fft = fft; this.win = win;
    const H = N / 2 + 1;
    this.inFIFO = new Float32Array(N);
    this.outFIFO = new Float32Array(N);
    this.outAccum = new Float64Array(2 * N);
    this.re = new Float64Array(N); this.im = new Float64Array(N);
    this.yr = new Float64Array(H); this.yi = new Float64Array(H);
    this.mag = new Float64Array(H);
    this.phase = new Float64Array(H);
    this.lastPhase = new Float64Array(H);
    this.peaks = new Int32Array(H); this.nPeaks = 0;
    this.prevPeaks = new Int32Array(H); this.nPrev = 0;
    this.phi = new Float64Array(H); this.prevPhi = new Float64Array(H);
    this.rover = this.latency;
  }
  frame(ratio) {
    const N = this.N, half = N / 2, R = this.hop, win = this.win;
    const re = this.re, im = this.im, mag = this.mag, phase = this.phase, yr = this.yr, yi = this.yi;
    const TWO_PI = 2 * Math.PI;

    for (let k = 0; k < N; k++) { re[k] = this.inFIFO[k] * win[k]; im[k] = 0; }
    this.fft.run(re, im, -1);

    let maxMag = 0;
    for (let k = 0; k <= half; k++) {
      mag[k] = Math.hypot(re[k], im[k]);
      phase[k] = Math.atan2(im[k], re[k]);
      if (mag[k] > maxMag) maxMag = mag[k];
    }

    // peak picking: local max over +-2 bins, ignore bins far below the loudest (-90 dB)
    const thr = maxMag * 3e-5;
    let np = 0;
    for (let k = 2; k <= half - 2; k++) {
      const m = mag[k];
      if (m > thr && m > mag[k - 1] && m >= mag[k + 1] && m > mag[k - 2] && m >= mag[k + 2]) this.peaks[np++] = k;
    }

    yr.fill(0); yi.fill(0);
    let j = 0; // pointer into previous frame's peaks (both sorted)
    for (let p = 0; p < np; p++) {
      const kp = this.peaks[p];
      // instantaneous frequency of the peak (rad/sample)
      let dev = phase[kp] - this.lastPhase[kp] - (TWO_PI * kp * R) / N;
      dev -= TWO_PI * Math.round(dev / TWO_PI);
      const omega = (TWO_PI * kp) / N + dev / R;
      const dOmega = (ratio - 1) * omega;
      const dk = Math.round((dOmega * N) / TWO_PI);

      // link to nearest peak in previous frame to continue its phase rotation
      let prevPhi = 0;
      if (this.nPrev > 0) {
        while (j + 1 < this.nPrev && Math.abs(this.prevPeaks[j + 1] - kp) <= Math.abs(this.prevPeaks[j] - kp)) j++;
        prevPhi = this.prevPhi[j];
      }
      let phi = prevPhi + dOmega * R;
      phi -= TWO_PI * Math.round(phi / TWO_PI);
      this.phi[p] = phi;

      // region of influence: halfway to neighbouring peaks
      const lo = p === 0 ? 0 : ((this.peaks[p - 1] + kp) >> 1) + 1;
      const hi = p === np - 1 ? half : (kp + this.peaks[p + 1]) >> 1;
      const c = Math.cos(phi), s = Math.sin(phi);
      for (let k = lo; k <= hi; k++) {
        const t = k + dk;
        if (t < 0 || t > half) continue;
        yr[t] += re[k] * c - im[k] * s;
        yi[t] += re[k] * s + im[k] * c;
      }
    }

    // swap peak history
    let tp = this.prevPeaks; this.prevPeaks = this.peaks; this.peaks = tp; this.nPrev = np;
    let tf = this.prevPhi; this.prevPhi = this.phi; this.phi = tf;
    let tl = this.lastPhase; this.lastPhase = this.phase; this.phase = tl;

    // rebuild full Hermitian spectrum and inverse FFT
    re[0] = yr[0]; im[0] = 0;
    re[half] = yr[half]; im[half] = 0;
    for (let k = 1; k < half; k++) {
      re[k] = yr[k]; im[k] = yi[k];
      re[N - k] = yr[k]; im[N - k] = -yi[k];
    }
    this.fft.run(re, im, 1);

    // Hann analysis * Hann synthesis overlap-adds to 3*osamp/8
    const scale = 8 / (3 * N * this.osamp);
    for (let k = 0; k < N; k++) this.outAccum[k] += win[k] * re[k] * scale;
  }
  process(input, output, ratio) {
    const N = this.N, hop = this.hop, lat = this.latency;
    for (let i = 0; i < input.length; i++) {
      this.inFIFO[this.rover] = input[i];
      output[i] = this.outFIFO[this.rover - lat];
      this.rover++;
      if (this.rover < N) continue;
      this.rover = lat;
      this.frame(ratio);
      for (let k = 0; k < hop; k++) this.outFIFO[k] = this.outAccum[k];
      this.outAccum.copyWithin(0, hop, hop + N);
      this.outAccum.fill(0, N, 2 * N);
      this.inFIFO.copyWithin(0, hop, N);
    }
  }
}

class PitchShiftProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const o = (options && options.processorOptions) || {};
    this.N = o.fftSize || 2048;
    this.osamp = o.osamp || 8;
    this.ratio = 1;
    this.fft = new FFT(this.N);
    this.win = new Float64Array(this.N);
    for (let k = 0; k < this.N; k++) this.win[k] = 0.5 - 0.5 * Math.cos((2 * Math.PI * k) / this.N);
    this.shifters = [];
    this.port.onmessage = (e) => { if (typeof e.data.ratio === "number") this.ratio = e.data.ratio; };
  }
  process(inputs, outputs) {
    const inp = inputs[0], out = outputs[0];
    if (!inp || inp.length === 0) { for (const ch of out) ch.fill(0); return true; }
    for (let c = 0; c < out.length; c++) {
      const src = inp[Math.min(c, inp.length - 1)];
      if (Math.abs(this.ratio - 1) < 1e-4) { out[c].set(src); continue; }
      if (!this.shifters[c]) this.shifters[c] = new Shifter(this.N, this.osamp, sampleRate, this.fft, this.win);
      this.shifters[c].process(src, out[c], this.ratio);
    }
    return true;
  }
}
registerProcessor("pitch-shift-processor", PitchShiftProcessor);
`;

  // ---------------------------------------------------------------- settings
  const LS = Spicetify.LocalStorage;
  const KEY = "pitch-shift:";
  const settings = {
    enabled: LS.get(KEY + "enabled") !== "false",
    semitones: Number(LS.get(KEY + "semitones") || 0),
    cents: Number(LS.get(KEY + "cents") || 0),
    inputLabel: LS.get(KEY + "inputLabel") || "",
    outputLabel: LS.get(KEY + "outputLabel") || "",
    quality: LS.get(KEY + "quality") || "high", // "high" = Signalsmith Stretch, "light" = built-in vocoder
  };
  const save = () => {
    for (const k of Object.keys(settings)) LS.set(KEY + k, String(settings[k]));
  };
  const ratio = () => Math.pow(2, (settings.semitones + settings.cents / 100) / 12);

  const CABLE_IN_RE = /cable output|vb-audio|voicemeeter out|virtual cable|blackhole/i; // capture side
  const CABLE_OUT_RE = /cable input|vb-audio|voicemeeter|virtual cable|blackhole/i; // render side (never output there)

  // ---------------------------------------------------------------- audio engine
  const engine = { ctx: null, stream: null, node: null, kind: null, fallbackReason: null, status: "Stopped", error: null, inputName: "", outputName: "" };
  const totalSemis = () => settings.semitones + settings.cents / 100;

  const withTimeout = (p, ms, msg) =>
    Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error(msg)), ms))]);

  async function listDevices() {
    let devs = await navigator.mediaDevices.enumerateDevices();
    if (devs.some((d) => d.kind === "audioinput" && !d.label)) {
      // labels are hidden until capture permission is granted once
      const s = await withTimeout(navigator.mediaDevices.getUserMedia({ audio: true }), 4000, "PERMISSION_TIMEOUT");
      s.getTracks().forEach((t) => t.stop());
      devs = await navigator.mediaDevices.enumerateDevices();
    }
    const real = (d) => d.deviceId !== "default" && d.deviceId !== "communications";
    const inputs = devs.filter((d) => d.kind === "audioinput" && real(d));
    const outputs = devs.filter((d) => d.kind === "audiooutput" && real(d) && !CABLE_OUT_RE.test(d.label));
    const defOut = devs.find((d) => d.kind === "audiooutput" && d.deviceId === "default");
    return { inputs, outputs, defaultOutputLabel: defOut ? defOut.label.replace(/^Default - /, "") : "" };
  }

  function pickDevices({ inputs, outputs, defaultOutputLabel }) {
    const input =
      inputs.find((d) => settings.inputLabel && d.label === settings.inputLabel) ||
      inputs.find((d) => CABLE_IN_RE.test(d.label));
    const output =
      outputs.find((d) => settings.outputLabel && d.label === settings.outputLabel) ||
      outputs.find((d) => d.label === defaultOutputLabel) ||
      outputs[0];
    return { input, output };
  }

  // ---- route Spotify's native player into the cable (and back) via its own output-device API
  const nativeOut = () => Spicetify.Platform.ExclusiveModeAPI;

  async function routeToCable(inputLabel) {
    // Spotify registers this API a few seconds after extensions load, so wait for it
    let X = nativeOut();
    for (let i = 0; i < 75 && !(X && X.audioDevices); i++) {
      await new Promise((r) => setTimeout(r, 200));
      X = nativeOut();
    }
    if (!X || !X.audioDevices) throw new Error("Spotify's output-device API is unavailable; set Spotify's output to CABLE Input in the Windows Volume mixer instead.");
    let devs = [];
    for (let i = 0; i < 25 && !devs.length; i++) {
      devs = X.audioDevices().filter((d) => d.present && d.id);
      if (!devs.length) await new Promise((r) => setTimeout(r, 200));
    }
    const cable =
      devs.find((d) => d.interface && inputLabel.includes(d.interface) && /input/i.test(d.description) && !/16ch/i.test(d.description)) ||
      devs.find((d) => d.interface && inputLabel.includes(d.interface) && !/16ch/i.test(d.description)) ||
      devs.find((d) => CABLE_OUT_RE.test(d.description) && !/16ch/i.test(d.description));
    if (!cable) throw new Error("Couldn't find the cable's playback side (e.g. \"CABLE Input\") in Spotify's device list.");
    const current = (await X.getSelectedAudioOutputDevice()) || "";
    if (current !== cable.id) {
      LS.set(KEY + "prevNativeDevice", current);
      await X.setSelectedAudioOutputDevice(cable.id, false);
    }
    engine.routed = true;
  }

  async function restoreRouting() {
    const X = nativeOut();
    if (!X || !X.setSelectedAudioOutputDevice) return;
    const current = (await X.getSelectedAudioOutputDevice()) || "";
    const dev = X.audioDevices().find((d) => d.id === current);
    // only undo our own change: if Spotify currently points at a virtual cable, put it back
    if (engine.routed || (dev && CABLE_OUT_RE.test(dev.description))) {
      const prev = LS.get(KEY + "prevNativeDevice") || "";
      const prevOk = !prev || X.audioDevices().some((d) => d.id === prev && d.present);
      await X.setSelectedAudioOutputDevice(prevOk ? prev : "", false);
    }
    engine.routed = false;
  }

  async function stop() {
    if (engine.stream) engine.stream.getTracks().forEach((t) => t.stop());
    if (engine.ctx) await engine.ctx.close().catch(() => {});
    engine.ctx = engine.stream = engine.node = engine.wet = engine.dry = null;
    engine.status = "Stopped";
  }

  async function start() {
    await stop();
    engine.error = null;
    engine.status = "Starting…";
    refreshUI();
    try {
      const devs = await listDevices();
      const { input, output } = pickDevices(devs);
      if (!input) throw new Error("NO_CABLE");
      if (!output) throw new Error("No output device found.");
      engine.inputName = input.label;
      engine.outputName = output.label;

      engine.stream = await withTimeout(
        navigator.mediaDevices.getUserMedia({
          audio: {
            deviceId: { exact: input.deviceId },
            echoCancellation: false,
            noiseSuppression: false,
            autoGainControl: false,
            channelCount: { ideal: 2 },
            sampleRate: { ideal: 48000 },
          },
        }),
        6000,
        "PERMISSION_TIMEOUT"
      );
      const track = engine.stream.getAudioTracks()[0];
      const sr = (track.getSettings && track.getSettings().sampleRate) || 48000;

      const ctx = new AudioContext({ sampleRate: sr, latencyHint: "playback" });
      engine.ctx = ctx;
      // Always use an explicit device id: if Windows routes "Spotify" to the cable per-app,
      // the default device for this process would be the cable itself (feedback loop).
      if (ctx.setSinkId) await ctx.setSinkId(output.deviceId);

      const src = ctx.createMediaStreamSource(engine.stream);
      const channelOpts = { numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [2] };
      let node = null;
      engine.fallbackReason = null;

      if (settings.quality === "high") {
        try {
          if (typeof SignalsmithStretch !== "function") throw new Error("library not bundled");
          node = await withTimeout(SignalsmithStretch(ctx, channelOpts), 8000, "Signalsmith took too long to load");
          node.schedule({ active: true, semitones: totalSemis(), formantCompensation: false });
          engine.kind = "high";
        } catch (e) {
          console.warn("[pitch-shift] high-quality engine unavailable, using built-in", e);
          engine.fallbackReason = String(e.message || e);
          node = null;
        }
      }
      if (!node) {
        const url = URL.createObjectURL(new Blob([WORKLET_SRC], { type: "application/javascript" }));
        await ctx.audioWorklet.addModule(url);
        URL.revokeObjectURL(url);
        node = new AudioWorkletNode(ctx, "pitch-shift-processor", { ...channelOpts, processorOptions: { fftSize: 2048, osamp: 8 } });
        node.port.postMessage({ ratio: ratio() });
        engine.kind = "light";
      }
      engine.node = node;

      // At exactly 0 semitones the audio bypasses the shifter entirely (bit-clean passthrough).
      engine.wet = ctx.createGain();
      engine.dry = ctx.createGain();
      src.connect(node).connect(engine.wet).connect(ctx.destination);
      src.connect(engine.dry).connect(ctx.destination);
      setBypass(true);
      await ctx.resume();
      await routeToCable(input.label);
      engine.status = "Running";
    } catch (e) {
      await stop();
      await restoreRouting().catch(() => {});
      engine.status = "Error";
      engine.error =
        e.message === "NO_CABLE"
          ? "No virtual audio cable found. Install VB-Audio Virtual Cable (or pick an input below)."
          : e.message === "PERMISSION_TIMEOUT"
          ? "Audio capture was blocked. Start Spotify with the --use-fake-ui-for-media-stream flag (see README)."
          : String(e.message || e);
      console.error("[pitch-shift]", e);
    }
    refreshUI();
  }

  function setBypass(instant) {
    if (!engine.ctx || !engine.wet) return;
    const shifting = Math.abs(totalSemis()) > 1e-6;
    const t = engine.ctx.currentTime, ramp = instant ? 0.001 : 0.05;
    engine.wet.gain.setTargetAtTime(shifting ? 1 : 0, t, ramp);
    engine.dry.gain.setTargetAtTime(shifting ? 0 : 1, t, ramp);
  }

  function applyPitch() {
    if (engine.node) {
      if (engine.kind === "high") engine.node.schedule({ semitones: totalSemis() });
      else engine.node.port.postMessage({ ratio: ratio() });
    }
    setBypass(false);
    save();
    refreshUI();
  }

  function setSemitones(v) {
    settings.semitones = Math.max(-12, Math.min(12, Math.round(v)));
    applyPitch();
  }

  // ---------------------------------------------------------------- UI
  // Tuner gauge: arc with tick marks, needle and pivot
  const ICON = `<svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" stroke-linecap="round">
    <path d="M1.5 12a6.5 6.5 0 0 1 13 0" stroke-width="1.5"/>
    <path d="M8 6.9V5.5M4.4 8.4l-1-1M11.6 8.4l1-1M2.9 11h1.2M11.9 11h1.2" stroke-width="1.2"/>
    <path d="M8 12l2.6-4.6" stroke-width="1.5"/>
    <circle cx="8" cy="12" r="1.3" fill="currentColor" stroke="none"/>
  </svg>`;

  const button = new Spicetify.Playbar.Button("Pitch", ICON, () => openPanel(), false, false);
  button.register();

  let panel = null;

  function fmt() {
    const s = settings.semitones, c = settings.cents;
    const st = (s > 0 ? "+" : "") + s + " st";
    return c ? `${st} ${c > 0 ? "+" : ""}${c}¢` : st;
  }

  function refreshUI() {
    button.label = `Pitch: ${fmt()}`;
    button.active = engine.status === "Running" && (settings.semitones !== 0 || settings.cents !== 0);
    if (!panel || !document.body.contains(panel)) return;
    panel.querySelector("#ps-value").textContent = fmt();
    panel.querySelector("#ps-semi").value = settings.semitones;
    panel.querySelector("#ps-cents").value = settings.cents;
    panel.querySelector("#ps-cents-val").textContent = (settings.cents > 0 ? "+" : "") + settings.cents + "¢";
    panel.querySelector("#ps-enabled").checked = settings.enabled;
    panel.querySelector("#ps-quality").value = settings.quality;
    const st = panel.querySelector("#ps-status");
    const kindName = engine.kind === "high" ? "High quality" : "Light";
    st.textContent =
      engine.status === "Running"
        ? `Running (${kindName}) · ${engine.inputName} → ${engine.outputName}` +
          (engine.fallbackReason ? ` — High quality failed to load (${engine.fallbackReason}), using Light.` : "")
        : engine.error || engine.status;
    st.style.color = engine.status === "Error" ? "#f15e6c" : "";
  }

  async function fillDeviceSelects() {
    if (!panel) return;
    let devs;
    try { devs = await listDevices(); } catch { return; }
    const { input, output } = pickDevices(devs);
    const fill = (sel, list, chosen) => {
      sel.innerHTML = "";
      if (!chosen) {
        const o = document.createElement("option");
        o.textContent = "— select your virtual cable —";
        o.disabled = o.selected = true;
        sel.appendChild(o);
      }
      for (const d of list) {
        const o = document.createElement("option");
        o.value = d.label;
        o.textContent = d.label || "(unnamed device)";
        if (chosen && d.deviceId === chosen.deviceId) o.selected = true;
        sel.appendChild(o);
      }
    };
    fill(panel.querySelector("#ps-in"), devs.inputs, input);
    fill(panel.querySelector("#ps-out"), devs.outputs, output);
  }

  function openPanel() {
    const el = document.createElement("div");
    el.innerHTML = `
      <style>
        .ps-wrap { display:flex; flex-direction:column; gap:14px; min-width:340px; }
        .ps-big { font-size:28px; font-weight:700; text-align:center; font-variant-numeric:tabular-nums; }
        .ps-row { display:flex; align-items:center; gap:8px; }
        .ps-row input[type=range] { flex:1; accent-color: var(--spice-button, #1db954); }
        .ps-wrap button { background:var(--spice-button-secondary, #333); color:var(--spice-text, #fff); border:0; border-radius:999px; padding:6px 14px; cursor:pointer; font-weight:600; }
        .ps-wrap button:hover { filter:brightness(1.2); }
        .ps-wrap select { flex:1; background:var(--spice-main-elevated, #282828); color:var(--spice-text, #fff); border:1px solid #555; border-radius:4px; padding:4px; min-width:0; }
        .ps-wrap label.ps-l { width:56px; opacity:.8; font-size:13px; }
        .ps-presets { display:flex; flex-wrap:wrap; gap:6px; justify-content:center; }
        .ps-status { font-size:12px; opacity:.85; line-height:1.4; }
      </style>
      <div class="ps-wrap">
        <div class="ps-big" id="ps-value"></div>
        <div class="ps-row">
          <button id="ps-down">−1</button>
          <input type="range" id="ps-semi" min="-12" max="12" step="1">
          <button id="ps-up">+1</button>
        </div>
        <div class="ps-row">
          <label class="ps-l">Fine</label>
          <input type="range" id="ps-cents" min="-100" max="100" step="5">
          <span id="ps-cents-val" style="width:44px;text-align:right;font-variant-numeric:tabular-nums"></span>
        </div>
        <div class="ps-presets">
          <button data-st="-12">−12</button><button data-st="-5">−5</button><button data-st="-2">−2</button>
          <button data-st="0">Reset</button>
          <button data-st="2">+2</button><button data-st="5">+5</button><button data-st="12">+12</button>
        </div>
        <hr style="border:0;border-top:1px solid #444;width:100%">
        <div class="ps-row">
          <label class="ps-l">Quality</label>
          <select id="ps-quality">
            <option value="high">High (Signalsmith Stretch)</option>
            <option value="light">Light (built-in, lower latency)</option>
          </select>
        </div>
        <div class="ps-row"><label class="ps-l">From</label><select id="ps-in"></select></div>
        <div class="ps-row"><label class="ps-l">To</label><select id="ps-out"></select></div>
        <div class="ps-row">
          <label style="display:flex;gap:6px;align-items:center;cursor:pointer"><input type="checkbox" id="ps-enabled"> Enabled</label>
          <span style="flex:1"></span>
          <button id="ps-restart">Restart audio</button>
        </div>
        <div class="ps-status" id="ps-status"></div>
        <div class="ps-status" style="opacity:.6">Shortcuts: Ctrl+Alt+↑ / ↓ semitone, Ctrl+Alt+0 reset.</div>
      </div>`;
    panel = el;
    el.querySelector("#ps-semi").addEventListener("input", (e) => setSemitones(Number(e.target.value)));
    el.querySelector("#ps-cents").addEventListener("input", (e) => { settings.cents = Number(e.target.value); applyPitch(); });
    el.querySelector("#ps-down").addEventListener("click", () => setSemitones(settings.semitones - 1));
    el.querySelector("#ps-up").addEventListener("click", () => setSemitones(settings.semitones + 1));
    el.querySelectorAll("[data-st]").forEach((b) =>
      b.addEventListener("click", () => {
        settings.cents = 0;
        setSemitones(Number(b.dataset.st));
      })
    );
    el.querySelector("#ps-in").addEventListener("change", (e) => { settings.inputLabel = e.target.value; save(); if (settings.enabled) start(); });
    el.querySelector("#ps-out").addEventListener("change", (e) => { settings.outputLabel = e.target.value; save(); if (settings.enabled) start(); });
    el.querySelector("#ps-quality").addEventListener("change", (e) => {
      settings.quality = e.target.value; save();
      if (settings.enabled) start(); else refreshUI();
    });
    el.querySelector("#ps-enabled").addEventListener("change", (e) => {
      settings.enabled = e.target.checked; save();
      settings.enabled ? start() : stop().then(restoreRouting).then(refreshUI);
    });
    el.querySelector("#ps-restart").addEventListener("click", () => start());

    Spicetify.PopupModal.display({ title: "Pitch Shift", content: el, isLarge: false });
    refreshUI();
    fillDeviceSelects();
  }

  // ---------------------------------------------------------------- shortcuts & lifecycle
  try {
    Spicetify.Keyboard.registerShortcut({ key: Spicetify.Keyboard.KEYS.ARROW_UP, ctrl: true, alt: true }, () => setSemitones(settings.semitones + 1));
    Spicetify.Keyboard.registerShortcut({ key: Spicetify.Keyboard.KEYS.ARROW_DOWN, ctrl: true, alt: true }, () => setSemitones(settings.semitones - 1));
    Spicetify.Keyboard.registerShortcut({ key: "0", ctrl: true, alt: true }, () => { settings.cents = 0; setSemitones(0); });
  } catch (e) {
    console.warn("[pitch-shift] shortcuts unavailable", e);
  }

  navigator.mediaDevices.addEventListener?.("devicechange", () => {
    if (panel && document.body.contains(panel)) fillDeviceSelects();
  });

  window.PitchShift = { start, stop, restoreRouting, engine, settings, setSemitones };
  refreshUI();
  if (settings.enabled) start();
  else restoreRouting().catch(() => {});
})();
