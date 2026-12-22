import {
  DEFAULT_ASMR_SETTINGS,
  type AsmrEvent,
  type AsmrSettings,
  type IAsmrAudioEngine,
  type MaterialPresetId,
} from '../../types/squishy';

/**
 * AsmrAudioEngine — 100% procedural Web Audio ASMR synthesizer for MochiPop.
 *
 * No audio files. Every sound is built at trigger time from three generated
 * noise beds (white, pink, sparse cellophane crackle) plus oscillators.
 *
 * Signal flow:
 *   squish / pouch / pop / chime buses -> master gain -> warm lowpass -> rumble highpass
 *   -> gentle compressor -> tanh soft clipper -> destination
 * The soft clipper tops out at ~0.76 full scale, so the output cannot clip.
 */

type NoiseColor = 'white' | 'pink' | 'crackle';

interface NoiseOpts {
  bus: GainNode;
  color?: NoiseColor;
  /** absolute AudioContext time */
  at: number;
  dur: number;
  gain: number;
  attack?: number;
  hold?: number;
  type?: BiquadFilterType;
  f0: number;
  f1?: number;
  q?: number;
  pan?: number;
  rate?: number;
  rate1?: number;
}

interface ToneOpts {
  bus: GainNode;
  wave?: OscillatorType;
  /** absolute AudioContext time */
  at: number;
  dur: number;
  gain: number;
  attack?: number;
  f0: number;
  f1?: number;
  /** seconds the f0 -> f1 glide takes (defaults to dur) */
  sweep?: number;
  detune?: number;
  pan?: number;
  /** optional lowpass cutoff; lpQ is the resonance peak in dB */
  lp?: number;
  lpQ?: number;
  /** decaying pitch wobble: rate in Hz, depth in Hz */
  vib?: { rate: number; depth: number; delay?: number };
  /** amplitude wobble: rate in Hz, depth 0..1 */
  trem?: { rate: number; depth: number };
}

const PENTATONIC = [0, 2, 4, 7, 9];
const GLASS_GRAINS = [2637, 3136, 3520, 4186, 4699, 5274, 6272];
const SPARKLE_NOTES = [2093, 2349, 2637, 3136, 3520, 4186, 4699, 5274];
const FEVER_CHORD = [523.25, 659.25, 783.99, 880, 1046.5, 1318.51];
const MAX_VOICES = 72;
/** Rebound fundamental per material, in Hz. */
const RELEASE_BASE: Record<MaterialPresetId, number> = {
  'water-jelly': 190,
  'mochi-cream': 125,
  'flocked-sugar': 150,
  'aurora-pearl': 222,
};

const clamp = (v: number, lo: number, hi: number): number =>
  Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : lo;
const clamp01 = (v: number): number => clamp(v, 0, 1);
const rand = (lo: number, hi: number): number => lo + Math.random() * (hi - lo);
const pick = <T,>(items: readonly T[]): T => items[Math.floor(Math.random() * items.length)];
/** Slider position -> gain. The exponent makes the slider feel even to the ear. */
const volumeCurve = (v: number): number => Math.pow(clamp01(v), 1.6);

export class AsmrAudioEngine implements IAsmrAudioEngine {
  private settings: AsmrSettings;
  private ctx: AudioContext | null = null;
  private master: GainNode | null = null;
  private squishBus!: GainNode;
  private pouchBus!: GainNode;
  private popBus!: GainNode;
  private chimeBus!: GainNode;
  /** Always-on bus feeding the master and the echo. Sprinkles go here; the chime bus feeds it. */
  private fxBus!: GainNode;
  private white!: AudioBuffer;
  private pink!: AudioBuffer;
  private crackles: AudioBuffer[] = [];
  private voices = 0;
  private lastFired: Record<string, number> = {};
  private disposed = false;
  private hiddenSuspended = false;

  constructor(initialSettings?: Partial<AsmrSettings>) {
    this.settings = { ...DEFAULT_ASMR_SETTINGS, ...initialSettings };
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', this.handleVisibility);
    }
  }

  /* ------------------------------------------------------------------ */
  /* Public API                                                          */
  /* ------------------------------------------------------------------ */

  /** Call from a user gesture. Safe to call repeatedly. */
  unlock(): void {
    if (this.disposed) return;
    if (!this.ctx) {
      try {
        this.buildGraph();
      } catch {
        this.ctx = null;
        this.master = null;
        return;
      }
    }
    const ctx = this.ctx;
    if (!ctx) return;
    if (ctx.state !== 'running') {
      void ctx.resume().catch(() => undefined);
    }
  }

  updateSettings(partial: Partial<AsmrSettings>): void {
    const next = { ...this.settings, ...partial };
    this.settings = {
      enabled: Boolean(next.enabled),
      masterVolume: clamp01(next.masterVolume),
      squishVolume: clamp01(next.squishVolume),
      pouchVolume: clamp01(next.pouchVolume),
      popVolume: clamp01(next.popVolume),
      ambientChime: Boolean(next.ambientChime),
    };
    this.applySettings(0.045);
  }

  getSettings(): AsmrSettings {
    return { ...this.settings };
  }

  /** True once the AudioContext is actually running (resume is asynchronous). */
  get isUnlocked(): boolean {
    return this.ctx !== null && this.ctx.state === 'running';
  }

  trigger(event: AsmrEvent): void {
    const ctx = this.ctx;
    if (!ctx || this.disposed || !this.settings.enabled) return;
    if (ctx.state !== 'running') {
      if (!this.hiddenSuspended) void ctx.resume().catch(() => undefined);
      return;
    }
    const continuous =
      event.type === 'drag' || event.type === 'pouch-crinkle' || event.type === 'stretch';
    if (continuous && this.voices > MAX_VOICES) return;

    try {
      this.play(event, ctx.currentTime + 0.006);
    } catch {
      // A sound that fails to schedule must never break the caller's frame loop.
    }
  }

  private play(event: AsmrEvent, t: number): void {
    switch (event.type) {
      case 'press':
        if (!this.gate('press', 0.03)) return;
        this.squish(t, event.material, clamp01(event.intensity), false);
        if (event.inPouch) this.crinkle(t, 0.4 + 0.5 * clamp01(event.intensity));
        break;
      case 'drag': {
        if (!this.gate('drag', 0.06)) return;
        const amount = clamp01(clamp01(event.pressure) * 0.55 + clamp01(event.speed) * 0.6);
        if (amount < 0.03) return;
        this.squish(t, event.material, amount, true);
        if (event.inPouch && this.gate('crinkle', 0.05)) {
          this.crinkle(t, 0.2 + 0.6 * clamp01(event.speed));
        }
        break;
      }
      case 'release':
        this.release(t, clamp01(event.elasticity), event.material, 1);
        if (event.inPouch) this.crinkle(t, 0.4);
        break;
      case 'poke':
        this.poke(t, clamp01(event.depth), event.material);
        if (event.inPouch) this.crinkle(t, 0.55);
        break;
      case 'stretch':
        if (!this.gate('stretch', 0.09)) return;
        this.stretch(t, clamp01(event.tension));
        break;
      case 'slap':
        if (!this.gate('slap', 0.04)) return;
        this.slap(t, clamp01(event.power));
        if (event.inPouch) this.crinkle(t, 0.9);
        break;
      case 'pouch-crinkle':
        if (!this.gate('crinkle', 0.04)) return;
        this.crinkle(t, clamp01(event.intensity));
        break;
      case 'pouch-wrap':
        this.pouchWrap(t);
        break;
      case 'pouch-tear':
        this.pouchTear(t);
        break;
      case 'boba-pop':
        this.bobaPop(t, event.pitchOffset, event.combo);
        break;
      case 'pour-start':
        this.pour(t);
        break;
      case 'demold-pop':
        this.demoldPop(t);
        break;
      case 'sprinkle':
        this.sprinkle(t);
        break;
      case 'fever':
        if (this.settings.ambientChime) this.fever(t);
        break;
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    if (typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', this.handleVisibility);
    }
    const ctx = this.ctx;
    this.ctx = null;
    this.master = null;
    if (ctx && ctx.state !== 'closed') {
      void ctx.close().catch(() => undefined);
    }
  }

  /* ------------------------------------------------------------------ */
  /* Graph setup                                                         */
  /* ------------------------------------------------------------------ */

  private handleVisibility = (): void => {
    const ctx = this.ctx;
    if (!ctx || this.disposed) return;
    if (document.hidden) {
      this.hiddenSuspended = true;
      void ctx.suspend().catch(() => undefined);
    } else {
      this.hiddenSuspended = false;
      void ctx.resume().catch(() => undefined);
    }
  };

  private buildGraph(): void {
    const Ctor: typeof AudioContext | undefined =
      window.AudioContext ??
      (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!Ctor) return;
    const ctx = new Ctor({ latencyHint: 'interactive' });

    const master = ctx.createGain();
    master.gain.value = 0; // faded in by applySettings so the unlock is click-free

    const warmth = ctx.createBiquadFilter();
    warmth.type = 'lowpass';
    warmth.frequency.value = 11500;
    warmth.Q.value = 0.5;

    const rumble = ctx.createBiquadFilter();
    rumble.type = 'highpass';
    rumble.frequency.value = 28;
    rumble.Q.value = 0.5;

    const comp = ctx.createDynamicsCompressor();
    comp.threshold.value = -20;
    comp.knee.value = 24;
    comp.ratio.value = 3.5;
    comp.attack.value = 0.006;
    comp.release.value = 0.18;

    const shaper = ctx.createWaveShaper();
    const curve = new Float32Array(2049);
    for (let i = 0; i < curve.length; i++) {
      curve[i] = Math.tanh((i / (curve.length - 1)) * 2 - 1);
    }
    shaper.curve = curve;
    shaper.oversample = '2x';

    master.connect(warmth);
    warmth.connect(rumble);
    rumble.connect(comp);
    comp.connect(shaper);
    shaper.connect(ctx.destination);

    const makeBus = (): GainNode => {
      const bus = ctx.createGain();
      bus.gain.value = 0;
      bus.connect(master);
      return bus;
    };
    this.squishBus = makeBus();
    this.pouchBus = makeBus();
    this.popBus = makeBus();
    this.fxBus = ctx.createGain();
    this.fxBus.gain.value = 0.9;
    this.fxBus.connect(master);
    this.chimeBus = ctx.createGain();
    this.chimeBus.gain.value = 0;
    this.chimeBus.connect(this.fxBus);

    // Soft echo "room" for chimes and sprinkles only.
    const delay = ctx.createDelay(1);
    delay.delayTime.value = 0.27;
    const damp = ctx.createBiquadFilter();
    damp.type = 'lowpass';
    damp.frequency.value = 2600;
    const feedback = ctx.createGain();
    feedback.gain.value = 0.36;
    const wet = ctx.createGain();
    wet.gain.value = 0.3;
    this.fxBus.connect(delay);
    delay.connect(damp);
    damp.connect(feedback);
    feedback.connect(delay);
    damp.connect(wet);
    wet.connect(master);

    this.white = this.makeNoise(ctx, 2, false);
    this.pink = this.makeNoise(ctx, 2.5, true);
    this.crackles = [0, 1, 2, 3].map(() => this.makeCrackle(ctx, 0.9));

    this.ctx = ctx;
    this.master = master;
    this.applySettings(0.09);

    // One silent sample inside the gesture; iOS Safari needs it to open the output.
    const silent = ctx.createBufferSource();
    silent.buffer = ctx.createBuffer(1, 1, ctx.sampleRate);
    silent.connect(ctx.destination);
    silent.start(0);
  }

  private applySettings(timeConstant: number): void {
    const ctx = this.ctx;
    const master = this.master;
    if (!ctx || !master) return;
    const now = ctx.currentTime;
    const s = this.settings;
    master.gain.setTargetAtTime(s.enabled ? volumeCurve(s.masterVolume) : 0, now, timeConstant);
    this.squishBus.gain.setTargetAtTime(volumeCurve(s.squishVolume), now, timeConstant);
    this.pouchBus.gain.setTargetAtTime(volumeCurve(s.pouchVolume), now, timeConstant);
    this.popBus.gain.setTargetAtTime(volumeCurve(s.popVolume), now, timeConstant);
    this.chimeBus.gain.setTargetAtTime(s.ambientChime ? 1 : 0, now, timeConstant);
  }

  /** Decorrelated stereo noise. Pink uses Paul Kellet's filter. */
  private makeNoise(ctx: AudioContext, seconds: number, pink: boolean): AudioBuffer {
    const length = Math.floor(ctx.sampleRate * seconds);
    const buffer = ctx.createBuffer(2, length, ctx.sampleRate);
    for (let ch = 0; ch < 2; ch++) {
      const data = buffer.getChannelData(ch);
      let b0 = 0, b1 = 0, b2 = 0, b3 = 0, b4 = 0, b5 = 0, b6 = 0;
      for (let i = 0; i < length; i++) {
        const w = Math.random() * 2 - 1;
        if (!pink) {
          data[i] = w;
          continue;
        }
        b0 = 0.99886 * b0 + w * 0.0555179;
        b1 = 0.99332 * b1 + w * 0.0750759;
        b2 = 0.969 * b2 + w * 0.153852;
        b3 = 0.8665 * b3 + w * 0.3104856;
        b4 = 0.55 * b4 + w * 0.5329522;
        b5 = -0.7616 * b5 - w * 0.016898;
        data[i] = (b0 + b1 + b2 + b3 + b4 + b5 + b6 + w * 0.5362) * 0.11;
        b6 = w * 0.115926;
      }
    }
    return buffer;
  }

  /**
   * Sparse clustered micro-impulses: the raw material of OPP cellophane.
   * Each impulse is 0.25–2 ms of decaying noise; gaps are mostly tiny with
   * occasional pauses, which is what makes it read as crackle and not hiss.
   */
  private makeCrackle(ctx: AudioContext, seconds: number): AudioBuffer {
    const sr = ctx.sampleRate;
    const length = Math.floor(sr * seconds);
    const buffer = ctx.createBuffer(2, length, sr);
    const raw: Float32Array[] = [new Float32Array(length), new Float32Array(length)];
    for (const data of raw) {
      let i = 0;
      while (i < length) {
        const gap = Math.random() < 0.72 ? rand(0.0004, 0.004) : rand(0.008, 0.035);
        i += Math.floor(gap * sr);
        const amp = 0.25 + 0.75 * Math.random() * Math.random();
        const decay = rand(0.00025, 0.002) * sr;
        const n = Math.floor(decay * 6);
        for (let k = 0; k < n && i + k < length; k++) {
          data[i + k] += (Math.random() * 2 - 1) * amp * Math.exp(-k / decay);
        }
        i += Math.floor(n * 0.3);
      }
    }
    // Bleed a little of each side into the other so single clicks are not hard-panned.
    for (let ch = 0; ch < 2; ch++) {
      const out = buffer.getChannelData(ch);
      const own = raw[ch];
      const other = raw[1 - ch];
      for (let i = 0; i < length; i++) {
        out[i] = own[i] + other[i] * 0.45 + (Math.random() * 2 - 1) * 0.01;
      }
    }
    return buffer;
  }

  /* ------------------------------------------------------------------ */
  /* Voice helpers                                                       */
  /* ------------------------------------------------------------------ */

  /** True if `minInterval` seconds have passed since this key last fired. */
  private gate(key: string, minInterval: number): boolean {
    const now = this.ctx ? this.ctx.currentTime : 0;
    const last = this.lastFired[key];
    if (last !== undefined && now - last < minInterval) return false;
    this.lastFired[key] = now;
    return true;
  }

  private envelope(
    param: AudioParam,
    t: number,
    peak: number,
    attack: number,
    hold: number,
    dur: number
  ): void {
    const p = Math.max(peak, 0.0002);
    param.setValueAtTime(0.0001, t);
    param.linearRampToValueAtTime(p, t + attack);
    if (hold > 0) param.setValueAtTime(p, t + attack + hold);
    param.exponentialRampToValueAtTime(0.0001, Math.max(t + dur, t + attack + hold + 0.012));
  }

  /** Connects `node` to the bus through an optional panner and returns the last node. */
  private toBus(node: AudioNode, bus: GainNode, pan: number | undefined): AudioNode {
    const ctx = this.ctx;
    if (ctx && pan !== undefined && typeof ctx.createStereoPanner === 'function') {
      const panner = ctx.createStereoPanner();
      panner.pan.value = clamp(pan, -1, 1);
      node.connect(panner);
      panner.connect(bus);
      return panner;
    }
    node.connect(bus);
    return node;
  }

  private track(source: AudioScheduledSourceNode, tail: AudioNode): void {
    this.voices++;
    source.onended = () => {
      this.voices = Math.max(0, this.voices - 1);
      try {
        tail.disconnect();
      } catch {
        /* already disconnected */
      }
    };
  }

  private noise(o: NoiseOpts): void {
    const ctx = this.ctx;
    if (!ctx) return;
    const color = o.color ?? 'white';
    const buffer =
      color === 'crackle' ? pick(this.crackles) : color === 'pink' ? this.pink : this.white;
    const src = ctx.createBufferSource();
    src.buffer = buffer;
    src.loop = true;
    const rate = o.rate ?? 1;
    src.playbackRate.setValueAtTime(rate, o.at);
    if (o.rate1 !== undefined) src.playbackRate.linearRampToValueAtTime(o.rate1, o.at + o.dur);

    const filter = ctx.createBiquadFilter();
    filter.type = o.type ?? 'bandpass';
    filter.Q.value = o.q ?? 1;
    filter.frequency.setValueAtTime(clamp(o.f0, 20, 18000), o.at);
    if (o.f1 !== undefined) {
      filter.frequency.exponentialRampToValueAtTime(clamp(o.f1, 20, 18000), o.at + o.dur * 0.9);
    }

    // A narrow bandpass discards most of the noise energy. Make it up so that `gain`
    // means roughly the same loudness whatever the filter.
    let makeup = 1;
    if (filter.type === 'bandpass') {
      const q = Math.max(o.q ?? 1, 0.5);
      const centre = Math.sqrt(o.f0 * (o.f1 ?? o.f0));
      if (color === 'pink') makeup = 2.2 * Math.sqrt(q);
      else if (color === 'white') makeup = clamp(0.43 * Math.sqrt((22050 * q) / centre), 1, 8);
      else makeup = 1.5;
    }
    const env = ctx.createGain();
    this.envelope(env.gain, o.at, o.gain * makeup, o.attack ?? 0.004, o.hold ?? 0, o.dur);

    src.connect(filter);
    filter.connect(env);
    const tail = this.toBus(env, o.bus, o.pan);

    const span = o.dur * Math.max(rate, o.rate1 ?? rate) + 0.1;
    const offset = Math.random() * Math.max(0, buffer.duration - span);
    src.start(o.at, offset);
    src.stop(o.at + o.dur + 0.04);
    this.track(src, tail);
  }

  private tone(o: ToneOpts): void {
    const ctx = this.ctx;
    if (!ctx) return;
    const osc = ctx.createOscillator();
    osc.type = o.wave ?? 'sine';
    if (o.detune) osc.detune.value = o.detune;
    osc.frequency.setValueAtTime(clamp(o.f0, 20, 16000), o.at);
    if (o.f1 !== undefined) {
      osc.frequency.exponentialRampToValueAtTime(clamp(o.f1, 20, 16000), o.at + (o.sweep ?? o.dur));
    }
    const stopAt = o.at + o.dur + 0.04;

    if (o.vib) {
      const lfo = ctx.createOscillator();
      lfo.frequency.value = o.vib.rate;
      const depth = ctx.createGain();
      const start = o.at + (o.vib.delay ?? 0);
      depth.gain.setValueAtTime(0.0001, o.at);
      depth.gain.linearRampToValueAtTime(Math.max(o.vib.depth, 0.001), start + 0.02);
      depth.gain.exponentialRampToValueAtTime(0.001, o.at + o.dur);
      lfo.connect(depth);
      depth.connect(osc.frequency);
      lfo.start(o.at);
      lfo.stop(stopAt);
    }

    let node: AudioNode = osc;
    if (o.lp !== undefined) {
      const lp = ctx.createBiquadFilter();
      lp.type = 'lowpass';
      lp.frequency.value = clamp(o.lp, 40, 18000);
      lp.Q.value = o.lpQ ?? 0.7;
      node.connect(lp);
      node = lp;
    }

    const env = ctx.createGain();
    this.envelope(env.gain, o.at, o.gain, o.attack ?? 0.004, 0, o.dur);
    node.connect(env);
    node = env;

    if (o.trem) {
      const half = clamp01(o.trem.depth) / 2;
      const trem = ctx.createGain();
      trem.gain.value = 1 - half;
      const lfo = ctx.createOscillator();
      lfo.frequency.value = o.trem.rate;
      const amount = ctx.createGain();
      amount.gain.value = half;
      lfo.connect(amount);
      amount.connect(trem.gain);
      lfo.start(o.at);
      lfo.stop(stopAt);
      node.connect(trem);
      node = trem;
    }

    const tail = this.toBus(node, o.bus, o.pan);
    osc.start(o.at);
    osc.stop(stopAt);
    this.track(osc, tail);
  }

  /* ------------------------------------------------------------------ */
  /* Sound design                                                        */
  /* ------------------------------------------------------------------ */

  /** Tiny sticky micro-bubble: a very short upward sine chirp. */
  private plop(bus: GainNode, at: number, gain: number, freq: number): void {
    this.tone({
      bus,
      at,
      dur: rand(0.04, 0.06),
      gain,
      attack: 0.003,
      f0: freq,
      f1: freq * rand(1.6, 2.3),
      sweep: 0.03,
      pan: rand(-0.6, 0.6),
    });
  }

  /** press + drag: the per-material squish texture. `amount` is 0..1. */
  private squish(t: number, material: MaterialPresetId, amount: number, isDrag: boolean): void {
    const bus = this.squishBus;
    const pan = rand(-0.35, 0.35);
    const level = (isDrag ? 0.8 : 1) * (0.5 + 0.8 * amount);

    switch (material) {
      case 'water-jelly':
      default: {
        // Wet silicone squelch: resonant swept pink noise + a higher "wet" formant + plops.
        const dur = isDrag ? rand(0.1, 0.16) : rand(0.17, 0.25);
        const center = 380 + 1100 * amount + rand(-80, 80);
        const up = Math.random() < 0.5;
        this.noise({
          bus, color: 'pink', at: t, dur, gain: 0.6 * level, attack: 0.012,
          f0: up ? center * 0.6 : center * 1.5,
          f1: up ? center * 1.5 : center * 0.55,
          q: 5.5 + 3 * amount, pan,
        });
        this.noise({
          bus, color: 'pink', at: t + 0.01, dur: dur * 0.8, gain: 0.26 * level, attack: 0.01,
          f0: center * 2.3, f1: center * (up ? 3.1 : 1.6), q: 7, pan: -pan,
        });
        const plops = isDrag
          ? Math.random() < 0.3 + 0.5 * amount ? 1 : 0
          : 1 + Math.round(amount * 2);
        for (let i = 0; i < plops; i++) {
          this.plop(bus, t + rand(0.01, dur), 0.085 * level, rand(380, 900));
        }
        break;
      }
      case 'mochi-cream': {
        // Slow-rebound foam sigh: warm low-mid air that swells in, plus a muted pillowy thud.
        const dur = isDrag ? rand(0.2, 0.3) : rand(0.32, 0.46);
        this.noise({
          bus, color: 'pink', type: 'lowpass', at: t, dur, gain: 0.6 * level, attack: dur * 0.35,
          f0: 520 + 500 * amount, f1: 300, q: 0.7, pan,
        });
        this.noise({
          bus, color: 'pink', at: t, dur: dur * 0.9, gain: 0.2 * level, attack: dur * 0.3,
          f0: 900 + 400 * amount, f1: 600, q: 1.2, pan: -pan,
        });
        if (!isDrag) {
          this.tone({
            bus, at: t, dur: 0.16, gain: 0.24 * level, attack: 0.008,
            f0: 118 + 30 * amount, f1: 62, sweep: 0.11, pan: pan * 0.4,
          });
        }
        break;
      }
      case 'flocked-sugar': {
        // Fuzzy velvet-sugar whisper: soft high-mid air + sped-up grain for the "sugar" texture.
        const dur = isDrag ? rand(0.09, 0.15) : rand(0.14, 0.2);
        this.noise({
          bus, color: 'white', at: t, dur, gain: 0.28 * level, attack: dur * 0.3,
          f0: rand(3000, 4200), f1: rand(4200, 5600), q: 0.9, pan,
        });
        this.noise({
          bus, color: 'crackle', at: t, dur, gain: 0.2 * level, attack: dur * 0.25,
          f0: rand(2200, 3400), q: 1.2, rate: rand(1.4, 2.2), pan: -pan,
        });
        if (!isDrag) {
          this.tone({
            bus, at: t, dur: 0.1, gain: 0.1 * level, attack: 0.006,
            f0: 150, f1: 85, sweep: 0.07, pan: pan * 0.4,
          });
        }
        break;
      }
      case 'aurora-pearl': {
        // Silky squelch + crystalline glass micro-grains.
        const dur = isDrag ? rand(0.1, 0.16) : rand(0.16, 0.23);
        const center = 520 + 1000 * amount + rand(-60, 60);
        this.noise({
          bus, color: 'pink', at: t, dur, gain: 0.45 * level, attack: 0.014,
          f0: center * 1.4, f1: center * 0.7, q: 4, pan,
        });
        const grains = isDrag
          ? (Math.random() < 0.6 ? 1 : 0) + (amount > 0.6 ? 1 : 0)
          : 2 + Math.round(amount * 2);
        for (let i = 0; i < grains; i++) {
          this.tone({
            bus, at: t + rand(0, dur + 0.05), dur: rand(0.07, 0.16),
            gain: 0.034 * level * rand(0.5, 1), attack: 0.002,
            f0: pick(GLASS_GRAINS) * rand(0.99, 1.01), pan: rand(-0.7, 0.7),
          });
        }
        if (!isDrag) this.plop(bus, t + rand(0.02, dur), 0.05 * level, rand(600, 1100));
        break;
      }
    }
  }

  /** release: elastic "duang / boing". Pitch depth, wobble and resonance scale with elasticity. */
  private release(t: number, e: number, material: MaterialPresetId, scale: number): void {
    const bus = this.squishBus;
    const base = (RELEASE_BASE[material] ?? 190) * rand(0.96, 1.04);
    const pan = rand(-0.2, 0.2);
    const dur = 0.2 + 0.5 * e;
    const bend = 1.25 + 0.95 * e;
    const wobble = { rate: 8 + 6 * e, delay: 0.05 };

    this.tone({
      bus, at: t, dur, gain: (0.15 + 0.15 * e) * scale, attack: 0.006,
      f0: base * bend, f1: base, sweep: 0.07 + 0.05 * (1 - e),
      vib: { ...wobble, depth: base * (0.03 + 0.16 * e) }, pan,
    });
    this.tone({
      bus, wave: 'triangle', at: t, dur: dur * 0.8, gain: (0.045 + 0.09 * e) * scale, attack: 0.006,
      f0: base * 2 * bend, f1: base * 2, sweep: 0.09,
      lp: base * (3 + 3 * e), lpQ: 1 + 11 * e,
      vib: { ...wobble, depth: base * 2 * (0.03 + 0.16 * e) }, pan: -pan,
    });
    // The skin letting go. Longer and airier for slow-rebound materials.
    this.noise({
      bus, color: 'pink', type: 'lowpass', at: t, dur: 0.1 + 0.22 * (1 - e),
      gain: 0.22 * scale * (1.2 - e), attack: 0.02 + 0.05 * (1 - e), f0: 900, f1: 300, pan,
    });
  }

  /** poke: rubbery dimple thump, then a faint wet suction release. */
  private poke(t: number, depth: number, material: MaterialPresetId): void {
    const bus = this.squishBus;
    const level = 0.5 + 0.5 * depth;
    const tune = (RELEASE_BASE[material] ?? 190) / 190;
    this.tone({
      bus, at: t, dur: 0.13 + 0.05 * depth, gain: 0.3 * level, attack: 0.004,
      f0: (210 + 60 * depth) * tune, f1: 68 * tune, sweep: 0.06,
    });
    this.tone({
      bus, wave: 'triangle', at: t, dur: 0.07, gain: 0.11 * level, attack: 0.003,
      f0: 320 * tune, f1: 120 * tune, lp: 620, lpQ: 4,
    });
    this.noise({
      bus, type: 'lowpass', at: t, dur: 0.035, gain: 0.3 * level, attack: 0.002,
      f0: 1400, f1: 500,
    });
    const suck = t + 0.07 + 0.04 * depth;
    this.noise({
      bus, color: 'pink', at: suck, dur: 0.11, gain: 0.3 * (0.4 + 0.6 * depth), attack: 0.07,
      f0: 450, f1: 1700 + 600 * depth, q: 7, pan: rand(-0.3, 0.3),
    });
    this.plop(bus, suck + 0.115, 0.06 * level, rand(620, 820));
  }

  /** stretch: latex / mochi tension sweep. Called repeatedly while pulling. */
  private stretch(t: number, tension: number): void {
    const bus = this.squishBus;
    const level = 0.3 + 0.7 * tension;
    const dur = rand(0.16, 0.24);
    const pan = rand(-0.3, 0.3);
    const f = 600 + 500 * tension;
    this.noise({
      bus, color: 'pink', at: t, dur, gain: 0.5 * level, attack: dur * 0.4,
      f0: f, f1: f * (1.3 + 0.4 * tension), q: 9, pan,
    });
    this.tone({
      bus, wave: 'triangle', at: t, dur, gain: 0.07 * level, attack: dur * 0.4,
      f0: 140 + 120 * tension, f1: (140 + 120 * tension) * 1.18,
      lp: 900, lpQ: 6, vib: { rate: 24, depth: 4 }, pan: -pan,
    });
    if (tension > 0.25) {
      this.noise({
        bus, color: 'crackle', at: t, dur, gain: 0.12 * tension, attack: 0.02,
        f0: 1500, q: 2, rate: 0.5, pan: -pan,
      });
    }
  }

  /** slap: plump rubber smack + deep jelly jiggle. */
  private slap(t: number, power: number): void {
    const bus = this.squishBus;
    const level = 0.4 + 0.6 * power;
    const pan = rand(-0.2, 0.2);
    this.noise({
      bus, type: 'lowpass', at: t, dur: 0.07, gain: 0.7 * level, attack: 0.002,
      f0: 2400, f1: 500, pan,
    });
    this.noise({
      bus, color: 'pink', at: t, dur: 0.09, gain: 0.4 * level, attack: 0.003,
      f0: 900, f1: 400, q: 2, pan: -pan,
    });
    this.tone({
      bus, at: t, dur: 0.2, gain: 0.32 * level, attack: 0.004, f0: 190, f1: 80, sweep: 0.08,
    });
    const jiggle = 0.5 + 0.3 * power;
    const rate = rand(10, 12.5);
    this.tone({
      bus, at: t + 0.03, dur: jiggle, gain: 0.15 * level, attack: 0.02,
      f0: 74, trem: { rate, depth: 0.7 }, vib: { rate, depth: 5 },
    });
    this.tone({
      bus, at: t + 0.03, dur: jiggle * 0.8, gain: 0.07 * level, attack: 0.02,
      f0: 148, trem: { rate, depth: 0.8 }, vib: { rate, depth: 9 }, pan,
    });
    this.tone({
      bus, wave: 'triangle', at: t + 0.03, dur: jiggle * 0.6, gain: 0.03 * level, attack: 0.02,
      f0: 222, lp: 700, trem: { rate, depth: 0.8 }, pan: -pan,
    });
  }

  /**
   * OPP cellophane crackle: bursts of sparse micro-impulses, each through its own
   * resonant bandpass somewhere in 3.5–9.5 kHz, panned apart.
   */
  private crinkle(t: number, intensity: number): void {
    const bus = this.pouchBus;
    const bursts = 2 + Math.round(intensity * 2.5);
    for (let i = 0; i < bursts; i++) {
      this.noise({
        bus, color: 'crackle',
        at: t + (i === 0 ? 0 : rand(0, 0.05 + 0.09 * intensity)),
        dur: rand(0.05, 0.16),
        gain: (0.55 + 0.9 * intensity) * rand(0.6, 1),
        attack: 0.002,
        f0: rand(3500, 9500), q: rand(2.2, 5),
        rate: rand(0.8, 1.5), pan: rand(-0.8, 0.8),
      });
    }
    this.noise({
      bus, at: t, dur: 0.08, gain: 0.09 + 0.12 * intensity, attack: 0.01,
      f0: 6000, q: 0.8, pan: rand(-0.3, 0.3),
    });
  }

  /** pouch-wrap: cellophane slides over the toy, then a neat tape seal click. */
  private pouchWrap(t: number): void {
    const bus = this.pouchBus;
    this.noise({
      bus, color: 'crackle', at: t, dur: 0.42, gain: 0.5, attack: 0.05, hold: 0.2,
      f0: 4200, f1: 7400, q: 1.6, rate: 0.9, rate1: 1.5, pan: -0.3,
    });
    this.noise({
      bus, at: t, dur: 0.4, gain: 0.1, attack: 0.08, hold: 0.15,
      f0: 5200, f1: 8000, q: 0.7, pan: 0.3,
    });
    this.crinkle(t + 0.1, 0.6);
    this.crinkle(t + 0.25, 0.8);
    // Tape seal: press click, then a softer rub-down tick.
    const seal = t + 0.48;
    this.noise({ bus, at: seal, dur: 0.03, gain: 0.5, attack: 0.001, f0: 2300, q: 2 });
    this.tone({ bus, at: seal, dur: 0.035, gain: 0.14, attack: 0.001, f0: 1350, f1: 700 });
    this.noise({
      bus, at: seal + 0.07, dur: 0.025, gain: 0.26, attack: 0.001, f0: 3100, q: 2.5, pan: 0.2,
    });
    this.tone({
      bus, at: seal + 0.07, dur: 0.03, gain: 0.07, attack: 0.001, f0: 1700, f1: 950, pan: 0.2,
    });
  }

  /** pouch-tear: a rip that speeds up and brightens, then an airy open swoosh. */
  private pouchTear(t: number): void {
    const bus = this.pouchBus;
    this.noise({
      bus, color: 'crackle', at: t, dur: 0.56, gain: 0.8, attack: 0.05, hold: 0.36,
      f0: 2600, f1: 8600, q: 1.4, rate: 0.7, rate1: 2.3, pan: -0.25,
    });
    this.noise({
      bus, color: 'crackle', at: t + 0.04, dur: 0.5, gain: 0.5, attack: 0.05, hold: 0.3,
      f0: 4200, f1: 9400, q: 2.4, rate: 0.9, rate1: 2.6, pan: 0.35,
    });
    this.noise({
      bus, at: t, dur: 0.54, gain: 0.2, attack: 0.08, hold: 0.3,
      f0: 3000, f1: 7200, q: 1.2,
    });
    for (let i = 0; i < 5; i++) {
      const p = i / 4;
      this.crinkle(t + 0.06 + 0.44 * p * p + rand(0, 0.02), 0.45 + 0.5 * p);
    }
    // Final snap as the film parts.
    this.noise({ bus, at: t + 0.55, dur: 0.04, gain: 0.5, attack: 0.001, f0: 5200, q: 1.5 });
    // Airy open swoosh.
    this.noise({
      bus, color: 'pink', at: t + 0.46, dur: 0.55, gain: 0.34, attack: 0.14,
      f0: 480, f1: 2700, q: 0.8, pan: -0.4,
    });
    this.noise({
      bus, type: 'highpass', at: t + 0.5, dur: 0.5, gain: 0.07, attack: 0.16, f0: 5200, pan: 0.4,
    });
  }

  /** boba-pop: "BLOOP-POP". Climbs a pentatonic scale with the combo count. */
  private bobaPop(t: number, pitchOffset: number, combo: number): void {
    const bus = this.popBus;
    const step = clamp(Math.round(combo) - 1, 0, 9);
    const semis = PENTATONIC[step % 5] + 12 * Math.floor(step / 5) + clamp(pitchOffset, -12, 12);
    const base = 310 * Math.pow(2, semis / 12);
    const pan = rand(-0.4, 0.4);

    // BLOOP: resonant bubble, pitch sweeping fast upward.
    this.tone({
      bus, at: t, dur: 0.13, gain: 0.42, attack: 0.004,
      f0: base, f1: base * 2.5, sweep: 0.06, pan,
    });
    this.tone({
      bus, at: t, dur: 0.09, gain: 0.1, attack: 0.004,
      f0: base * 2, f1: base * 5, sweep: 0.06, pan,
    });
    // Juicy body under the bubble.
    this.tone({
      bus, at: t, dur: 0.1, gain: 0.2, attack: 0.004, f0: base * 0.6, f1: base * 0.42, sweep: 0.07,
    });
    // POP: the skin breaks, with a tiny splash.
    const pop = t + 0.055;
    this.noise({
      bus, type: 'highpass', at: pop, dur: 0.04, gain: 0.13, attack: 0.001, f0: 3200, pan: -pan,
    });
    this.noise({
      bus, at: pop, dur: 0.05, gain: 0.3, attack: 0.001, f0: 2400, f1: 4200, q: 2.5, pan,
    });
    for (let i = 0; i < 2; i++) {
      this.plop(bus, pop + rand(0.02, 0.1), 0.045, rand(1300, 2500));
    }
  }

  /** pour-start: viscous silicone glugging into the mold. */
  private pour(t: number): void {
    const bus = this.squishBus;
    this.noise({
      bus, color: 'pink', type: 'lowpass', at: t, dur: 1.5, gain: 0.3, attack: 0.2, hold: 0.9,
      f0: 520, f1: 280, q: 1.2, pan: -0.15,
    });
    this.noise({
      bus, color: 'pink', at: t + 0.05, dur: 1.35, gain: 0.16, attack: 0.25, hold: 0.7,
      f0: 700, f1: 380, q: 3, pan: 0.2,
    });
    // Glugs slow down and deepen as the mold fills.
    let at = t + 0.1;
    for (let i = 0; i < 7; i++) {
      const f = rand(150, 200) - i * 7;
      this.tone({
        bus, at, dur: 0.12, gain: 0.2 - i * 0.012, attack: 0.012,
        f0: f, f1: f * rand(1.5, 1.9), sweep: 0.08, pan: i % 2 === 0 ? -0.25 : 0.25,
      });
      if (Math.random() < 0.6) this.plop(bus, at + rand(0.05, 0.12), 0.04, rand(420, 760));
      at += rand(0.15, 0.2) + i * 0.012;
    }
  }

  /** demold-pop: vacuum builds ("BWOOP"), breaks ("POP"), then a light elastic bounce. */
  private demoldPop(t: number): void {
    const bus = this.popBus;
    this.noise({
      bus, color: 'pink', at: t, dur: 0.28, gain: 0.5, attack: 0.2,
      f0: 180, f1: 1500, q: 7, pan: -0.15,
    });
    this.tone({
      bus, at: t, dur: 0.27, gain: 0.3, attack: 0.16, f0: 78, f1: 270, sweep: 0.25,
    });
    this.tone({
      bus, wave: 'triangle', at: t, dur: 0.27, gain: 0.07, attack: 0.18,
      f0: 156, f1: 540, sweep: 0.25, lp: 1200, lpQ: 5, pan: 0.15,
    });
    const pop = t + 0.27;
    this.tone({
      bus, at: pop, dur: 0.11, gain: 0.44, attack: 0.002, f0: 430, f1: 105, sweep: 0.06,
    });
    this.noise({
      bus, type: 'lowpass', at: pop, dur: 0.04, gain: 0.6, attack: 0.001, f0: 3200, f1: 700,
    });
    this.noise({
      bus, color: 'pink', at: pop + 0.02, dur: 0.22, gain: 0.16, attack: 0.03,
      f0: 900, f1: 2400, q: 0.9, pan: 0.2,
    });
    this.release(pop + 0.07, 0.75, 'water-jelly', 0.6);
  }

  /** sprinkle: fairy glitter shimmer. */
  private sprinkle(t: number): void {
    const bus = this.fxBus;
    const count = 7 + Math.floor(Math.random() * 3);
    for (let i = 0; i < count; i++) {
      const f = pick(SPARKLE_NOTES) * (Math.random() < 0.25 ? 2 : 1);
      const at = t + (i / count) * 0.42 + rand(0, 0.04);
      const pan = rand(-0.8, 0.8);
      this.tone({
        bus, at, dur: rand(0.25, 0.5), gain: 0.1 * rand(0.5, 1), attack: 0.002, f0: f, pan,
      });
      this.tone({
        bus, at, dur: 0.08, gain: 0.025, attack: 0.001, f0: Math.min(f * 2.76, 14000), pan,
      });
    }
    this.noise({ bus, at: t, dur: 0.5, gain: 0.06, attack: 0.1, f0: 8200, q: 1.5 });
  }

  /** fever: music-box / Rhodes pentatonic shimmer chord, rolled upward. */
  private fever(t: number): void {
    const bus = this.chimeBus;
    FEVER_CHORD.forEach((f, i) => {
      const at = t + i * 0.075;
      const pan = -0.6 + (1.2 * i) / (FEVER_CHORD.length - 1);
      const dur = 2.1 - i * 0.12;
      // Body with slow Rhodes-style tremolo, a detuned twin for chorus, and a bell-like tine.
      this.tone({
        bus, at, dur, gain: 0.085, attack: 0.004, f0: f, pan, trem: { rate: 4.6, depth: 0.25 },
      });
      this.tone({ bus, at, dur: dur * 0.8, gain: 0.04, attack: 0.004, f0: f, detune: 7, pan: -pan });
      this.tone({ bus, at, dur: 0.5, gain: 0.03, attack: 0.002, f0: f * 2, pan });
      this.tone({ bus, at, dur: 0.14, gain: 0.014, attack: 0.001, f0: f * 5.4, pan });
    });
    this.tone({
      bus, at: t, dur: 2.4, gain: 0.07, attack: 0.25, f0: 130.81, trem: { rate: 4.6, depth: 0.3 },
    });
    this.tone({ bus, at: t, dur: 2.2, gain: 0.04, attack: 0.3, f0: 196, pan: 0.2 });
    this.sprinkle(t + 0.5);
  }
}
