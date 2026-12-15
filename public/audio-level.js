export function measureAudioLevel(samples) {
  if (!samples || typeof samples[Symbol.iterator] !== 'function') return { rms: 0, level: 0 };
  let count = 0, sum = 0;
  for (const value of samples) if (typeof value === 'number' && Number.isFinite(value)) { count++; sum += value; }
  if (!count) return { rms: 0, level: 0 };
  // Ignore a DC offset: a stuck constant waveform is not audible input.
  const mean = sum / count; let energy = 0;
  for (const value of samples) if (typeof value === 'number' && Number.isFinite(value)) energy += (value - mean) ** 2;
  const rms = Math.sqrt(energy / count);
  const db = rms > 0 ? 20 * Math.log10(rms) : -Infinity;
  return { rms, level: Math.max(0, Math.min(1, (db + 60) / 48)) };
}

export class AudioLevelMonitor {
  constructor({ Context = globalThis.AudioContext || globalThis.webkitAudioContext, makeStream = track => new MediaStream([track]), requestFrame = callback => requestAnimationFrame(callback), cancelFrame = id => cancelAnimationFrame(id), update = () => {} } = {}) {
    Object.assign(this, { Context, makeStream, requestFrame, cancelFrame, update });
    this.track = null; this.context = null; this.frame = null; this.level = 0;
  }
  start(track) {
    if (!track || track.kind !== 'audio' || track.readyState !== 'live' || !track.enabled) { this.stop(); return; }
    if (this.track === track) return;
    this.stop({ notify: false }); this.track = track;
    if (typeof this.Context !== 'function') { this.update({ level: 0, status: 'unavailable' }); return; }
    try {
      const context = new this.Context(); this.context = context;
      this.source = context.createMediaStreamSource(this.makeStream(track));
      this.analyser = context.createAnalyser(); this.analyser.fftSize = 1024;
      this.source.connect(this.analyser); // No connection to speakers: never play microphone audio locally.
      this.samples = new Float32Array(this.analyser.fftSize);
      const draw = () => {
        if (this.context !== context) return;
        if (track.readyState !== 'live' || !track.enabled) { this.stop(); return; }
        try {
          if (context.state === 'closed') throw new Error('Closed audio context');
          if (context.state !== 'running') { this.level = 0; this.update({ level: 0, status: 'suspended' }); }
          else {
            this.analyser.getFloatTimeDomainData(this.samples);
            const measured = track.muted ? { level: 0 } : measureAudioLevel(this.samples);
            this.level = track.muted ? 0 : measured.level >= this.level ? measured.level : this.level * .75 + measured.level * .25;
            if (this.level < .005) this.level = 0;
            this.update({ level: this.level, status: measured.level > .01 ? 'signal' : 'silent' });
          }
          this.frame = this.requestFrame(draw);
        } catch { this.stop({ notify: false }); this.update({ level: 0, status: 'unavailable' }); }
      };
      void this.resume(); draw();
    } catch { this.stop({ notify: false }); this.update({ level: 0, status: 'unavailable' }); }
  }
  async resume() {
    const context = this.context;
    if (!context || context.state === 'running') return;
    try { await context.resume(); }
    catch { if (this.context === context) this.update({ level: 0, status: 'suspended' }); }
  }
  stop({ notify = true } = {}) {
    const context = this.context; this.context = null; this.track = null; this.level = 0;
    if (this.frame !== null) this.cancelFrame(this.frame); this.frame = null;
    try { this.source?.disconnect(); this.analyser?.disconnect(); } catch {}
    this.source = null; this.analyser = null; this.samples = null;
    if (context) { try { void Promise.resolve(context.close()).catch(() => {}); } catch {} }
    if (notify) this.update({ level: 0, status: 'off' });
  }
}

// Use the existing microphone analyser; no additional capture or audio playback.
export class SpeakingIndicator {
  constructor({ changed = () => {}, now = () => performance.now(), schedule = (fn, delay) => setTimeout(fn, delay), cancel = id => clearTimeout(id), threshold = .34, releaseThreshold = .25, hold = 350 } = {}) {
    Object.assign(this, { changed, now, schedule, cancel, threshold, releaseThreshold, hold });
    this.active = false; this.timer = null; this.deadline = 0; this.epoch = 0;
  }
  update(level, status, enabled = true) {
    if (!enabled || !['signal', 'silent'].includes(status) || !Number.isFinite(level) || level < 0 || level > 1) { this.stop(); return; }
    if (status !== 'signal' || level < (this.active ? this.releaseThreshold : this.threshold)) return;
    this.deadline = this.now() + this.hold;
    if (!this.active) { this.active = true; this.changed(true); }
    if (this.timer === null) this.arm();
  }
  arm() {
    const epoch = this.epoch;
    this.timer = this.schedule(() => {
      if (epoch !== this.epoch) return;
      this.timer = null;
      if (this.now() < this.deadline) this.arm();
      else this.stop();
    }, Math.max(0, this.deadline - this.now()));
  }
  stop() {
    this.epoch++;
    if (this.timer !== null) this.cancel(this.timer);
    this.timer = null;
    if (this.active) { this.active = false; this.changed(false); }
  }
}
