(() => {
  // ---------- DOM ----------
  const cv = document.getElementById("cv");
  const g = cv.getContext("2d");
  const ui = document.getElementById("ui");
  const toast = document.getElementById("toast");

  const say = (msg) => {
    toast.textContent = msg;
    toast.style.opacity = "1";
    clearTimeout(say._t);
    say._t = setTimeout(() => (toast.style.opacity = "0"), 950);
  };

  const el = (tag, props = {}, kids = []) => {
    const n = document.createElement(tag);
    for (const [k, v] of Object.entries(props)) {
      if (k === "class") n.className = v;
      else if (k === "text") n.textContent = v;
      else if (k.startsWith("on")) n.addEventListener(k.slice(2), v);
      else n.setAttribute(k, v);
    }
    kids.forEach((c) => n.appendChild(c));
    return n;
  };

  const clamp01 = (v) => Math.max(0, Math.min(1, v));
  const rng = (a, b) => a + Math.random() * (b - a);

  // ---------- CANVAS FIT (no jostle) ----------
  let DPR = 1;
  const fit = () => {
    DPR = Math.max(1, Math.min(3, window.devicePixelRatio || 1));
    const w = Math.floor(innerWidth);
    const h = Math.floor(innerHeight);

    cv.style.width = w + "px";
    cv.style.height = h + "px";
    cv.width = Math.floor(w * DPR);
    cv.height = Math.floor(h * DPR);

    g.setTransform(DPR, 0, 0, DPR, 0, 0);
    g.imageSmoothingEnabled = false;
  };
  addEventListener("resize", fit, { passive: true });
  fit();

  // ---------- STATE ----------
  const S = {
    drive: 0.62,
    time: 0.42,
    chaos: 0.28,
    space: 0.38,
    taste: 0.45,
    crush: 0.1,
    gate: 0.1,
    warp: 0.1,

    mode: 0, // 0 DRONE, 1 PULSE, 2 IMPACT
    glitch: true,

    midiOutOn: true,
    midiThruOn: false,
    midiChannel: 1,

    bend: 0,
  };

  const KNOBS = [
    { key: "drive", name: "drive" },
    { key: "time", name: "time" },
    { key: "chaos", name: "chaos" },
    { key: "space", name: "space" },
    { key: "taste", name: "taste" },
    { key: "crush", name: "crush" },
    { key: "gate", name: "gate" },
    { key: "warp", name: "warp" },
  ];

  // ---------- KNOB ROUTING (no learning, no numbers in UI) ----------
  const KNOB_KEYS = ["drive", "time", "chaos", "space", "taste", "crush", "gate", "warp"];
  let knobIdx = 0;

  const knobDelta = (val) => {
    val &= 127;
    if (val === 64) return 0;
    if (val >= 1 && val <= 63) return val / 63;
    if (val >= 65 && val <= 127) return -((128 - val) / 63);
    return 0;
  };

  // ---------- AUDIO ----------
  let ctx = null;
  let pre, tone, shaper, post;
  let delay, dWet, dFB;
  let tremGain, tremOsc, tremDepth;
  let ringMul, ringOsc, ringMix;
  let crushNode = null,
    crushMix;
  let comp, limiter, ana, scope;

  const curve = (a) => {
    const n = 2048;
    const c = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      const x = (i / (n - 1)) * 2 - 1;
      c[i] = Math.tanh(x * a);
    }
    return c;
  };

  async function initAudio() {
    ctx = new (AudioContext || webkitAudioContext)();

    try {
      const workletCode = `
        class BitCrushProcessor extends AudioWorkletProcessor {
          static get parameterDescriptors(){
            return [
              { name:"bits", defaultValue:12, minValue:2, maxValue:16, automationRate:"k-rate" },
              { name:"down", defaultValue:1,  minValue:1, maxValue:32, automationRate:"k-rate" }
            ];
          }
          constructor(){ super(); this._phase=0; this._last=0; }
          process(inputs, outputs, params){
            const input = inputs[0], output = outputs[0];
            if(!input || input.length===0) return true;
            const bits = (params.bits && params.bits.length) ? params.bits[0] : 12;
            const down = (params.down && params.down.length) ? params.down[0] : 1;
            const step = Math.pow(0.5, bits);
            for(let c=0;c<input.length;c++){
              const inp=input[c], out=output[c];
              for(let i=0;i<inp.length;i++){
                if(this._phase++ >= down){
                  this._phase=0;
                  this._last = step * Math.round(inp[i]/step);
                }
                out[i]=this._last;
              }
            }
            return true;
          }
        }
        registerProcessor("bitcrush", BitCrushProcessor);
      `;
      const blob = new Blob([workletCode], { type: "application/javascript" });
      const url = URL.createObjectURL(blob);
      await ctx.audioWorklet.addModule(url);
      URL.revokeObjectURL(url);
      crushNode = new AudioWorkletNode(ctx, "bitcrush");
    } catch (e) {
      crushNode = null;
      console.warn("bitcrush worklet unavailable:", e);
    }

    pre = ctx.createGain();

    tone = ctx.createBiquadFilter();
    tone.type = "lowpass";

    shaper = ctx.createWaveShaper();
    shaper.oversample = "4x";

    post = ctx.createGain();

    delay = ctx.createDelay(2.8);
    dWet = ctx.createGain();
    dFB = ctx.createGain();
    delay.connect(dFB).connect(delay);

    tremGain = ctx.createGain();
    tremGain.gain.value = 1.0;

    tremOsc = ctx.createOscillator();
    tremOsc.type = "square";
    tremDepth = ctx.createGain();
    tremDepth.gain.value = 0.0;
    tremOsc.connect(tremDepth).connect(tremGain.gain);
    tremOsc.start();

    ringMul = ctx.createGain();
    ringMul.gain.value = 0.0;

    ringOsc = ctx.createOscillator();
    ringOsc.type = "sine";
    ringOsc.connect(ringMul.gain);
    ringOsc.start();

    ringMix = ctx.createGain();
    ringMix.gain.value = 0.0;

    crushMix = ctx.createGain();
    crushMix.gain.value = 0.0;

    comp = ctx.createDynamicsCompressor();
    comp.attack.value = 0.004;
    comp.release.value = 0.12;

    limiter = ctx.createDynamicsCompressor();
    limiter.attack.value = 0.002;
    limiter.release.value = 0.1;

    ana = ctx.createAnalyser();
    ana.fftSize = 512;
    scope = ctx.createAnalyser();
    scope.fftSize = 2048;

    pre.connect(tone).connect(shaper).connect(post);

    post.connect(delay);
    delay.connect(dWet).connect(comp);

    post.connect(comp);

    post.connect(tremGain);

    tremGain.connect(ringMul).connect(ringMix).connect(comp);

    if (crushNode) {
      tremGain.connect(crushNode).connect(crushMix).connect(comp);
    }

    comp.connect(limiter).connect(ctx.destination);
    limiter.connect(ana);
    limiter.connect(scope);

    apply(true);
  }

  function apply(instant = false) {
    if (!ctx) return;
    const t = ctx.currentTime;
    const z = instant ? 0.001 : 0.05;

    shaper.curve = curve(6 + S.drive * 30 + S.taste * 8);
    post.gain.setTargetAtTime(0.92 + S.drive * 0.88, t, z);

    comp.threshold.setTargetAtTime(-32 + S.drive * 14, t, z);
    comp.ratio.setTargetAtTime(8 + S.drive * 6, t, z);

    limiter.threshold.setTargetAtTime(-14 + S.drive * 5, t, z);
    limiter.ratio.setTargetAtTime(14, t, z);

    delay.delayTime.setTargetAtTime(0.06 + S.time * 0.62, t, z);
    dWet.gain.setTargetAtTime(0.03 + S.space * 0.62, t, z);
    dFB.gain.setTargetAtTime(Math.min(0.92, 0.1 + S.space * 0.78), t, z);

    const base = [1200, 2200, 2700][S.mode] + S.taste * 900 - S.crush * 700;
    tone.frequency.setTargetAtTime(base, t, z);
    tone.Q.setTargetAtTime(0.8 + S.space * 2.0 + S.chaos * 2.4, t, z);

    const gateDepth = S.gate * 0.92;
    tremGain.gain.setTargetAtTime(1.0 - gateDepth * 0.72, t, z);
    tremDepth.gain.setTargetAtTime(gateDepth, t, z);
    tremOsc.frequency.setTargetAtTime(2 + S.time * 18 + S.chaos * 7, t, z);

    ringOsc.frequency.setTargetAtTime(18 + S.warp * 520 + S.taste * 40, t, z);
    ringMix.gain.setTargetAtTime(S.warp * 0.88, t, z);

    if (crushNode) {
      const bits = Math.round(16 - S.crush * 13);
      const down = Math.round(1 + S.crush * 18);
      crushNode.parameters.get("bits").setValueAtTime(bits, t);
      crushNode.parameters.get("down").setValueAtTime(down, t);
      crushMix.gain.setTargetAtTime(S.crush * 0.98, t, z);
    }
  }

  // ---------- VOICES ----------
  const activePointer = new Map();
  const heldMidi = new Map();

  const midiToHz = (m) => 440 * Math.pow(2, (m - 69) / 12);
  const hzToMidi = (hz) => 69 + 12 * Math.log2(hz / 440);

  function chooseMidi(base) {
    const badChance = 0.06 + S.taste * 0.78 + S.chaos * 0.12;
    if (Math.random() < badChance) {
      const opts = [6, -6, 1, -1, 7, -7, 2, -2, 11, -11];
      return Math.round(base + opts[Math.floor(Math.random() * opts.length)] + (Math.random() * 2 - 1) * 2);
    }
    const scale = [0, 2, 3, 5, 7, 10];
    return Math.round(base + scale[Math.floor(Math.random() * scale.length)]);
  }

  function spawn(freq, vel = 0.8) {
    if (!ctx) return null;
    const t = ctx.currentTime;

    const v = { released: false, o1: null, o2: null, g: null };

    const o1 = ctx.createOscillator();
    const o2 = ctx.createOscillator();
    const g1 = ctx.createGain();
    const g2 = ctx.createGain();
    const amp = ctx.createGain();
    const vf = ctx.createBiquadFilter();
    vf.type = "bandpass";

    const bendSemis = S.bend * 2;
    const det = (Math.random() * 2 - 1) * S.chaos * 18;

    const f1 = freq * Math.pow(2, det / 1200) * Math.pow(2, bendSemis / 12);
    const f2 = f1 * (S.mode === 0 ? rng(0.997, 1.003) : rng(0.992, 1.008));

    o1.type = S.mode === 2 ? "square" : "sawtooth";
    o2.type = S.mode === 0 ? "triangle" : "sine";
    o1.frequency.setValueAtTime(f1, t);
    o2.frequency.setValueAtTime(f2, t);

    g1.gain.value = S.mode === 2 ? 0.6 : 0.72;
    g2.gain.value = S.mode === 0 ? 0.46 : 0.26;

    const bp = Math.min(6800, Math.max(140, freq * (S.mode === 2 ? 2.3 : 1.4)));
    vf.frequency.setValueAtTime(bp, t);
    vf.Q.setValueAtTime(0.8 + S.chaos * 4.2 + S.taste * 2.3 + S.warp * 1.5, t);

    amp.gain.value = 0.0001;

    o1.connect(g1).connect(vf);
    o2.connect(g2).connect(vf);
    vf.connect(amp).connect(pre);

    o1.start();
    o2.start();

    const peak = (0.1 + vel * 0.42) * (1.0 + S.drive * 0.25);
    const timeStretch = 0.7 + S.time * 1.6;

    if (S.mode === 0) {
      amp.gain.exponentialRampToValueAtTime(peak, t + 0.1);
    } else if (S.mode === 1) {
      amp.gain.exponentialRampToValueAtTime(peak, t + 0.012);
      amp.gain.exponentialRampToValueAtTime(0.0001, t + (0.1 + 0.22 * timeStretch));
      o1.stop(t + 0.9);
      o2.stop(t + 0.9);
    } else {
      amp.gain.exponentialRampToValueAtTime(peak, t + 0.008);
      amp.gain.exponentialRampToValueAtTime(0.0001, t + (0.06 + 0.16 * timeStretch));
      o1.stop(t + 0.8);
      o2.stop(t + 0.8);
    }

    v.o1 = o1;
    v.o2 = o2;
    v.g = amp;
    return v;
  }

  function release(v) {
    if (!v || v.released || !ctx) return;
    v.released = true;
    const t = ctx.currentTime;
    const rel = 0.08 + S.time * 0.55;

    try {
      v.g.gain.cancelScheduledValues(t);
      const cur = Math.max(0.0002, v.g.gain.value || 0.001);
      v.g.gain.setValueAtTime(cur, t);
      v.g.gain.exponentialRampToValueAtTime(0.0001, t + rel);
    } catch (_) {}

    const stopAt = t + rel + 0.05;
    try {
      v.o1.stop(stopAt);
    } catch (_) {}
    try {
      v.o2.stop(stopAt);
    } catch (_) {}
  }

  function panic() {
    for (const v of activePointer.values()) release(v);
    activePointer.clear();
    for (const v of heldMidi.values()) release(v);
    heldMidi.clear();

    if (ctx) {
      const t = ctx.currentTime;
      dWet.gain.setTargetAtTime(0.0001, t, 0.01);
      dFB.gain.setTargetAtTime(0.0001, t, 0.01);
      setTimeout(() => apply(), 280);
    }
    say("panic");
  }

  // ---------- MIDI (no learning UI, no mapping text) ----------
  let midiAccess = null,
    midiIn = null,
    midiOut = null;

  const chStatus = (base) => base + (Math.min(16, Math.max(1, S.midiChannel)) - 1);

  const sendOut = (bytes) => {
    if (!midiOut || !S.midiOutOn) return;
    try {
      midiOut.send(bytes);
    } catch (_) {}
  };

  const outNoteOn = (note, vel = 110) => sendOut([chStatus(0x90), note & 127, Math.min(127, Math.max(1, vel | 0))]);
  const outNoteOff = (note) => sendOut([chStatus(0x80), note & 127, 0]);

  function setKnobValue(key, val01) {
    S[key] = clamp01(val01);
    setKnobUI(key, S[key]);
    apply();
  }

  // Pads -> on-screen pads
  const PAD_START = 36;
  const PAD_COUNT = 16;

  function onMIDI(ev) {
    const [st, d1, d2] = ev.data;
    const cmd = st & 0xf0;

    // Notes (pads + keys)
    if (cmd === 0x90 && d2 > 0) {
      const note = d1 & 127;
      const vel01 = (d2 & 127) / 127;

      // pad hit -> macro pad
      if (note >= PAD_START && note < PAD_START + PAD_COUNT) {
        triggerMacro(note - PAD_START);
        if (S.midiThruOn) outNoteOn(note, Math.round(vel01 * 127));
        return;
      }

      if (S.mode === 0) {
        const v = spawn(midiToHz(note), 0.3 + vel01 * 0.75);
        if (v) heldMidi.set(note, v);
      } else {
        spawn(midiToHz(note), 0.3 + vel01 * 0.75);
      }

      if (S.midiThruOn) outNoteOn(note, Math.round(vel01 * 127));
      return;
    }

    if (cmd === 0x80 || (cmd === 0x90 && d2 === 0)) {
      const note = d1 & 127;

      if (note >= PAD_START && note < PAD_START + PAD_COUNT) {
        if (S.midiThruOn) outNoteOff(note);
        return;
      }

      const v = heldMidi.get(note);
      if (v) {
        heldMidi.delete(note);
        release(v);
      }
      if (S.midiThruOn) outNoteOff(note);
      return;
    }

    // Knobs (generic motion)
    if (cmd === 0xb0) {
      const raw = d2 & 127;
      const d = knobDelta(raw);

      if (d !== 0) {
        const key = KNOB_KEYS[knobIdx % KNOB_KEYS.length];
        knobIdx++;

        const step = 0.04;
        setKnobValue(key, S[key] + d * step);
      }
      return;
    }

    // Pitch bend
    if (cmd === 0xe0) {
      const v = (d2 << 7) | d1;
      S.bend = (v - 8192) / 8192;
      if (S.midiThruOn) sendOut([chStatus(0xe0), d1 & 127, d2 & 127]);
      return;
    }
  }

  async function initMIDI() {
    if (!navigator.requestMIDIAccess) return false;
    try {
      midiAccess = await navigator.requestMIDIAccess({ sysex: false });
      midiAccess.onstatechange = refreshPorts;
      refreshPorts();
      return true;
    } catch (_) {
      return false;
    }
  }

  // ---------- CANVAS PLAY ----------
  function xyToFreq(x, y) {
    const min = 55,
      max = 1100;
    const f = min * Math.pow(max / min, x);
    if (ctx) {
      const cut = 260 + (1 - y) * 5600;
      tone.frequency.setTargetAtTime(cut + S.taste * 900 - S.crush * 650, ctx.currentTime, 0.04);
    }
    return f;
  }
  const xyVel = (y) => 0.35 + y * 0.65;

  let pointerDown = false;
  function pointerStart(e) {
    pointerDown = true;
    try {
      cv.setPointerCapture(e.pointerId);
    } catch (_) {}
    const x = e.clientX / innerWidth,
      y = e.clientY / innerHeight;
    const f = xyToFreq(x, y);
    const v = xyVel(1 - y);

    if (S.mode === 0) {
      const prev = activePointer.get(e.pointerId);
      if (prev) release(prev);
      const voice = spawn(f, v);
      if (voice) activePointer.set(e.pointerId, voice);
    } else {
      spawn(f, v);
    }
  }

  function pointerMove(e) {
    if (!pointerDown) return;
    if (S.mode !== 0) return;
    const voice = activePointer.get(e.pointerId);
    if (!voice || !ctx) return;

    const x = e.clientX / innerWidth,
      y = e.clientY / innerHeight;
    const f = xyToFreq(x, y);

    try {
      voice.o1.frequency.setTargetAtTime(f, ctx.currentTime, 0.04);
      voice.o2.frequency.setTargetAtTime(f * 0.997, ctx.currentTime, 0.05);
    } catch (_) {}
  }

  function pointerEnd(e) {
    pointerDown = false;
    try {
      cv.releasePointerCapture(e.pointerId);
    } catch (_) {}
    const voice = activePointer.get(e.pointerId);
    if (voice) {
      activePointer.delete(e.pointerId);
      release(voice);
    }
  }

  // ---------- ROLLERS ----------
  function currentBaseMidi() {
    for (const v of activePointer.values()) {
      try {
        return hzToMidi(v.o1.frequency.value || 220);
      } catch (_) {}
      break;
    }
    return 60;
  }

  function rollerNote(midi, vel = 118, ms = 120) {
    const hz = midiToHz(midi);
    const prevMode = S.mode;
    S.mode = 2;
    apply();
    spawn(hz, 0.74);
    S.mode = prevMode;
    apply();

    outNoteOn(midi, vel);
    setTimeout(() => outNoteOff(midi), ms);
  }

  const actions = {
    roll() {
      const base = currentBaseMidi();
      const steps = 22 + Math.floor(S.drive * 10);
      const gap = 30 - S.chaos * 10;
      for (let i = 0; i < steps; i++) {
        setTimeout(() => rollerNote(chooseMidi(base + i * 0.6), 118, 120), i * gap);
      }
      say("roll");
    },
    arp() {
      const base = currentBaseMidi();
      const steps = 18 + Math.floor(S.time * 20);
      const gap = 34 - S.chaos * 12;
      for (let i = 0; i < steps; i++) {
        setTimeout(() => rollerNote(chooseMidi(base + i * 0.8), 112, 110), i * gap);
      }
      say("arp");
    },
    cluster() {
      const base = currentBaseMidi();
      const n = 5 + Math.floor(S.taste * 7);
      for (let i = 0; i < n; i++) rollerNote(chooseMidi(base + (Math.random() * 6 - 3)), 124, 160);
      say("cluster");
    },
    wreck() {
      const base = currentBaseMidi();
      const steps = 52 + Math.floor(S.drive * 16);
      const gap = 14 - S.chaos * 6;
      for (let i = 0; i < steps; i++) {
        setTimeout(() => rollerNote(chooseMidi(base + (Math.random() * 18 - 9)), 126, 90), i * gap);
      }
      setTimeout(() => actions.resolve(), steps * gap + 120);
      say("wreck");
    },
    resolve() {
      [0, 3, 7, 12].forEach((d, i) => setTimeout(() => rollerNote(60 + d, 120, 220), i * 55));
      say("resolve");
    },
  };

  // ---------- MACRO PADS ----------
  const MACROS = [
    { name: "MAX GLITCH", cls: "pink", snap: { drive: 0.92, time: 0.28, chaos: 0.88, space: 0.64, taste: 0.82, crush: 0.78, gate: 0.62, warp: 0.66 }, hit: () => actions.wreck() },
    { name: "BASS PUNCH", cls: "green", snap: { drive: 0.86, time: 0.18, chaos: 0.18, space: 0.22, taste: 0.30, crush: 0.12, gate: 0.06, warp: 0.08 }, hit: () => actions.cluster() },
    { name: "SPACE TUNNEL", cls: "purp", snap: { drive: 0.72, time: 0.84, chaos: 0.42, space: 0.92, taste: 0.58, crush: 0.18, gate: 0.24, warp: 0.34 }, hit: () => actions.arp() },
    { name: "BIT DEMON", cls: "pink", snap: { drive: 0.94, time: 0.32, chaos: 0.52, space: 0.46, taste: 0.92, crush: 0.92, gate: 0.18, warp: 0.55 }, hit: () => actions.roll() },

    { name: "GATE RAGE", cls: "blue", snap: { drive: 0.78, time: 0.55, chaos: 0.55, space: 0.28, taste: 0.72, crush: 0.22, gate: 0.92, warp: 0.30 }, hit: () => actions.arp() },
    { name: "METAL WARP", cls: "green", snap: { drive: 0.82, time: 0.42, chaos: 0.48, space: 0.36, taste: 0.64, crush: 0.22, gate: 0.18, warp: 0.92 }, hit: () => actions.cluster() },
    { name: "CLEAN-ish", cls: "blue", snap: { drive: 0.55, time: 0.40, chaos: 0.14, space: 0.22, taste: 0.20, crush: 0.00, gate: 0.00, warp: 0.00 }, hit: () => actions.resolve() },
    { name: "PANIC", cls: "purp", snap: null, hit: () => panic() },

    { name: "ROLL", cls: "blue", snap: null, hit: () => actions.roll() },
    { name: "ARP", cls: "purp", snap: null, hit: () => actions.arp() },
    { name: "CLUSTER", cls: "green", snap: null, hit: () => actions.cluster() },
    { name: "WRECK", cls: "pink", snap: null, hit: () => actions.wreck() },

    { name: "RESOLVE", cls: "green", snap: null, hit: () => actions.resolve() },
    {
      name: "MODE+",
      cls: "purp",
      snap: null,
      hit: () => {
        if (S.mode === 0) {
          for (const v of activePointer.values()) release(v);
          activePointer.clear();
        }
        S.mode = (S.mode + 1) % 3;
        apply();
        if (modeBtn) modeBtn.textContent = "MODE: " + ["DRONE", "PULSE", "IMPACT"][S.mode];
        say(["drone", "pulse", "impact"][S.mode]);
      },
    },
    {
      name: "GLITCH",
      cls: "pink",
      snap: null,
      hit: () => {
        S.glitch = !S.glitch;
        if (glitchBtn) glitchBtn.classList.toggle("on", S.glitch);
        say(S.glitch ? "glitch" : "clean");
      },
    },
    {
      name: "RANDOM",
      cls: "blue",
      snap: null,
      hit: () => {
        const r = () => Math.random();
        applySnapshot({ drive: r(), time: r(), chaos: r(), space: r(), taste: r(), crush: r(), gate: r(), warp: r() });
        say("random");
      },
    },
  ];

  function applySnapshot(snap) {
    if (!snap) return;
    for (const k of Object.keys(snap)) setKnobValue(k, snap[k]);
  }

  // ---------- VISUALS ----------
  function draw() {
    requestAnimationFrame(draw);
    g.clearRect(0, 0, innerWidth, innerHeight);
    if (!ctx) return;

    const spec = new Uint8Array(ana.frequencyBinCount);
    const wav = new Uint8Array(scope.fftSize);
    ana.getByteFrequencyData(spec);
    scope.getByteTimeDomainData(wav);

    g.fillStyle = "rgba(0,0,0,.25)";
    g.fillRect(0, 0, innerWidth, innerHeight);

    const count = Math.min(220, spec.length);
    const barW = Math.max(2, Math.floor(innerWidth / (count * 1.25)));
    const baseY = innerHeight * 0.64;
    const hMax = innerHeight * (0.26 + S.drive * 0.18 + S.crush * 0.08);

    const col =
      S.mode === 0 ? "rgba(0,245,255,.70)" : S.mode === 1 ? "rgba(181,107,255,.65)" : "rgba(57,255,20,.58)";

    g.globalCompositeOperation = "lighter";
    for (let i = 0; i < count; i++) {
      const v = spec[i] / 255;
      const h = v * hMax;
      g.fillStyle = col;
      g.fillRect(16 + i * (barW + 1), baseY - h, barW, h);
    }

    g.lineWidth = 2 + S.space * 1.6 + S.warp * 1.0;
    g.strokeStyle = "rgba(255,43,214,.42)";
    g.beginPath();
    for (let i = 0; i < wav.length; i++) {
      const x = (i / (wav.length - 1)) * innerWidth;
      const y = innerHeight * 0.3 + ((wav[i] - 128) / 128) * (innerHeight * (0.11 + S.space * 0.06));
      i ? g.lineTo(x, y) : g.moveTo(x, y);
    }
    g.stroke();

    if (S.glitch) {
      const chance = 0.04 + S.taste * 0.14 + S.chaos * 0.14 + S.crush * 0.10;
      if (Math.random() < chance) {
        const slices = 1 + Math.floor(S.taste * 6);
        for (let i = 0; i < slices; i++) {
          const y = Math.floor(rng(0, innerHeight));
          const h = Math.floor(rng(10, 56));
          const dx = Math.floor(rng(-70, 70) * (1 + S.chaos * 1.6));
          g.drawImage(cv, 0, y, innerWidth, h, dx, y, innerWidth, h);
        }
      }
    }

    g.globalCompositeOperation = "source-over";
  }

  // ---------- UI ----------
  const knobCaps = new Map();
  const padButtons = [];
  let modeBtn, glitchBtn, statusLine;

  function setKnobUI(key, val) {
    const cap = knobCaps.get(key);
    if (cap) cap.style.setProperty("--v", String(clamp01(val)));
  }

  function makeKnob({ key, name }) {
    let v = S[key];

    const cap = el("div", { class: "cap" });
    cap.style.setProperty("--v", v);
    knobCaps.set(key, cap);

    const lbl = el("div", { class: "lbl", text: name });

    let sy = 0,
      sv = 0;
    cap.addEventListener("pointerdown", (e) => {
      cap.setPointerCapture(e.pointerId);
      sy = e.clientY;
      sv = v;
      ctx && ctx.resume();
    });
    cap.addEventListener("pointermove", (e) => {
      if (!cap.hasPointerCapture(e.pointerId)) return;
      v = clamp01(sv + (sy - e.clientY) / 170);
      setKnobValue(key, v);
    });
    cap.addEventListener("pointerup", (e) => cap.releasePointerCapture(e.pointerId));

    return el("div", { class: "kn" }, [cap, lbl]);
  }

  function updateStatus() {
    if (!statusLine) return;
    statusLine.textContent = midiIn ? "midi: live" : "midi: none";
  }

  function makeTopBar() {
    modeBtn = el("button", {
      text: "MODE: DRONE",
      onclick: () => {
        if (S.mode === 0) {
          for (const v of activePointer.values()) release(v);
          activePointer.clear();
        }
        S.mode = (S.mode + 1) % 3;
        apply();
        modeBtn.textContent = "MODE: " + ["DRONE", "PULSE", "IMPACT"][S.mode];
        say(["drone", "pulse", "impact"][S.mode]);
      },
    });

    glitchBtn = el("button", {
      class: "alt on",
      text: "GLITCH",
      onclick: () => {
        S.glitch = !S.glitch;
        glitchBtn.classList.toggle("on", S.glitch);
        say(S.glitch ? "glitch" : "clean");
      },
    });

    const outBtn = el("button", {
      text: "MIDI OUT",
      onclick: () => {
        S.midiOutOn = !S.midiOutOn;
        outBtn.classList.toggle("on", S.midiOutOn);
      },
    });
    outBtn.classList.toggle("on", S.midiOutOn);

    const thruBtn = el("button", {
      text: "THRU",
      onclick: () => {
        S.midiThruOn = !S.midiThruOn;
        thruBtn.classList.toggle("on", S.midiThruOn);
      },
    });
    thruBtn.classList.toggle("on", S.midiThruOn);

    const panicBtn = el("button", { class: "bad", text: "PANIC", onclick: panic });

    statusLine = el("span", { class: "tiny", text: "midi: —" });
    updateStatus();

    return el("div", { class: "panel" }, [
      el("div", { class: "row" }, [modeBtn, glitchBtn, outBtn, thruBtn, panicBtn, statusLine]),
      el("div", { class: "tiny", text: "turn knobs, smash pads, make noise." }),
    ]);
  }

  function makeKnobPanel() {
    const wrap = el("div", { class: "knwrap" }, KNOBS.map(makeKnob));
    return el("div", { class: "panel" }, [wrap]);
  }

  function triggerMacro(idx) {
    const m = MACROS[idx];
    if (!m) return;

    const b = padButtons[idx];
    if (b) {
      b.classList.add("hit");
      setTimeout(() => b.classList.remove("hit"), 120);
    }

    if (m.snap) applySnapshot(m.snap);
    if (m.hit) m.hit();
  }

  function makeMacroPads() {
    const grid = el("div", { class: "pads" });
    MACROS.forEach((m, idx) => {
      const btn = el("button", { class: `pad ${m.cls}`, text: m.name, onclick: () => triggerMacro(idx) });
      padButtons[idx] = btn;
      grid.appendChild(btn);
    });

    return el("div", { class: "panel" }, [
      el("div", { class: "tiny", text: "pads = big moves. panic = off switch." }),
      grid,
    ]);
  }

  function makeMIDIBox() {
    const inSel = el("select", {});
    const outSel = el("select", {});
    const chSel = el("select", {});
    for (let i = 1; i <= 16; i++) chSel.appendChild(el("option", { value: String(i), text: String(i) }));
    chSel.value = String(S.midiChannel);
    chSel.onchange = () => {
      S.midiChannel = parseInt(chSel.value, 10) || 1;
    };

    function fillPorts() {
      if (!midiAccess) return;

      const prevIn = inSel.value,
        prevOut = outSel.value;
      inSel.innerHTML = "";
      outSel.innerHTML = "";

      inSel.appendChild(el("option", { value: "", text: "midi in: (none)" }));
      outSel.appendChild(el("option", { value: "", text: "midi out: (none)" }));

      for (const input of midiAccess.inputs.values()) inSel.appendChild(el("option", { value: input.id, text: input.name || input.id }));
      for (const output of midiAccess.outputs.values()) outSel.appendChild(el("option", { value: output.id, text: output.name || output.id }));

      if (prevIn && midiAccess.inputs.get(prevIn)) inSel.value = prevIn;
      if (prevOut && midiAccess.outputs.get(prevOut)) outSel.value = prevOut;

      if (!inSel.value) {
        const first = [...midiAccess.inputs.values()][0];
        if (first) inSel.value = first.id;
      }
      if (!outSel.value) {
        const first = [...midiAccess.outputs.values()][0];
        if (first) outSel.value = first.id;
      }

      inSel.onchange();
      outSel.onchange();
    }

    inSel.onchange = () => {
      const id = inSel.value;
      if (midiIn) midiIn.onmidimessage = null;
      midiIn = id && midiAccess ? midiAccess.inputs.get(id) : null;
      if (midiIn) midiIn.onmidimessage = onMIDI;
      updateStatus();
      say(midiIn ? "midi in" : "no midi in");
    };

    outSel.onchange = () => {
      const id = outSel.value;
      midiOut = id && midiAccess ? midiAccess.outputs.get(id) : null;
      say(midiOut ? "midi out" : "no midi out");
    };

    makeMIDIBox._fillPorts = fillPorts;

    return el("div", { class: "panel" }, [
      el("div", { class: "row" }, [inSel, outSel, el("span", { class: "tiny", text: "ch" }), chSel]),
      el("div", { class: "tiny", text: "if your DAW can’t see the browser, it’s a routing problem, not magic." }),
    ]);
  }

  function refreshPorts() {
    if (makeMIDIBox._fillPorts) makeMIDIBox._fillPorts();
  }

  // ---------- START ----------
  let started = false;

  document.getElementById("startBtn").onclick = async () => {
    if (started) return;
    started = true;

    await initAudio();
    try {
      await ctx.resume();
    } catch (_) {}

    cv.addEventListener("pointerdown", (e) => {
      ctx.resume();
      pointerStart(e);
    });
    cv.addEventListener("pointermove", pointerMove);
    cv.addEventListener("pointerup", pointerEnd);
    cv.addEventListener("pointercancel", pointerEnd);

    document.getElementById("gate").style.display = "none";
    ui.appendChild(makeTopBar());
    ui.appendChild(makeKnobPanel());
    ui.appendChild(makeMacroPads());
    ui.appendChild(makeMIDIBox());

    const ok = await initMIDI();
    say(ok ? "armed" : "armed (midi unavailable)");

    apply(true);
    requestAnimationFrame(draw);
  };

  addEventListener(
    "pointerdown",
    async () => {
      if (ctx && ctx.state === "suspended") {
        try {
          await ctx.resume();
        } catch (_) {}
      }
    },
    { passive: true }
  );
})();
