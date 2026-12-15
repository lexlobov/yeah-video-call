// Capture and routing live here so switching hardware can be tested without a camera.
export class MediaController {
  constructor({ devices, stream, senders = () => [], outputs = () => [], outputSupported = false, changed = () => {}, ended = () => {} }) {
    Object.assign(this, { devices, stream, senders, outputs, outputSupported, changed, ended });
    this.inputs = { audio: '', video: '' };
    this.output = '';
    this.epoch = 0;
    this.queues = { audio: Promise.resolve(), video: Promise.resolve(), output: Promise.resolve() };
  }
  track(kind) { return this.stream.getTracks().find(t => t.kind === kind && t.readyState === 'live'); }
  enabled(kind) { return !!this.track(kind)?.enabled; }
  serial(kind, action) {
    const epoch = this.epoch;
    const next = this.queues[kind].catch(() => {}).then(() => epoch === this.epoch ? action(epoch) : undefined);
    this.queues[kind] = next;
    return next;
  }
  validId(id) { if (typeof id !== 'string' || id.length > 512) throw new TypeError('Invalid device ID'); }
  constraints(kind, id) {
    const selected = id ? { deviceId: { exact: id } } : {};
    return kind === 'audio'
      ? { audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, ...selected }, video: false }
      : { audio: false, video: { width: { ideal: 640, max: 640 }, height: { ideal: 360, max: 360 }, frameRate: { ideal: 15, max: 15 }, ...selected } };
  }
  async replace(kind, track, previous) {
    const updated = new Set();
    // A participant can join while a device replacement is awaiting the browser.
    for (;;) {
      const batch = this.senders(kind).filter(s => s && !updated.has(s));
      if (!batch.length) return;
      batch.forEach(s => updated.add(s));
      const results = await Promise.allSettled(batch.map(s => s.replaceTrack(track)));
      const failed = results.find(r => r.status === 'rejected');
      if (failed) {
        await Promise.allSettled([...updated].map(s => s.replaceTrack(previous || null)));
        throw failed.reason;
      }
    }
  }
  async capture(kind, id, epoch) {
    if (!this.devices?.getUserMedia) throw Object.assign(new Error('Media not supported'), { name: 'NotSupportedError' });
    const acquired = await this.devices.getUserMedia(this.constraints(kind, id));
    const tracks = acquired.getTracks();
    const track = tracks.find(t => t.kind === kind);
    if (!track) { tracks.forEach(t => t.stop()); throw Object.assign(new Error('Missing track'), { name: 'NotFoundError' }); }
    tracks.filter(t => t !== track).forEach(t => t.stop());
    if (epoch !== this.epoch) { track.stop(); return; }
    const previous = this.track(kind);
    try { await this.replace(kind, track, previous); }
    catch (e) { track.stop(); throw e; }
    if (epoch !== this.epoch) { track.stop(); return; }
    for (const old of this.stream.getTracks().filter(t => t.kind === kind)) { this.stream.removeTrack(old); old.stop(); }
    this.stream.addTrack(track);
    track.enabled = true;
    this.inputs[kind] = id;
    track.addEventListener('ended', () => {
      if (!this.stream.getTracks().includes(track)) return;
      this.stream.removeTrack(track);
      void this.replace(kind, null, null).catch(() => {});
      this.changed(); this.ended(kind);
    }, { once: true });
    this.changed();
  }
  setEnabled(kind, on) {
    if (!['audio', 'video'].includes(kind) || typeof on !== 'boolean') return Promise.reject(new TypeError('Invalid media state'));
    return this.serial(kind, async epoch => {
      if (on) { if (!this.enabled(kind)) await this.capture(kind, this.inputs[kind], epoch); }
      else {
        const old = this.track(kind);
        await this.replace(kind, null, old);
        if (epoch !== this.epoch) return;
        for (const track of this.stream.getTracks().filter(t => t.kind === kind)) { this.stream.removeTrack(track); track.stop(); }
        this.changed();
      }
    });
  }
  selectInput(kind, id) {
    if (!['audio', 'video'].includes(kind)) return Promise.reject(new TypeError('Invalid input kind'));
    try { this.validId(id); } catch (e) { return Promise.reject(e); }
    return this.serial(kind, async epoch => {
      if (this.inputs[kind] === id) return;
      if (this.enabled(kind)) await this.capture(kind, id, epoch);
      else { this.inputs[kind] = id; this.changed(); }
    });
  }
  selectOutput(id) {
    try { this.validId(id); } catch (e) { return Promise.reject(e); }
    return this.serial('output', async epoch => {
      if (!this.outputSupported && id) throw Object.assign(new Error('Output selection not supported'), { name: 'NotSupportedError' });
      const elements = this.outputs().filter(el => typeof el.setSinkId === 'function');
      const previous = this.output;
      const results = await Promise.allSettled(elements.map(el => el.setSinkId(id)));
      const failed = results.find(r => r.status === 'rejected');
      if (failed) { await Promise.allSettled(elements.map(el => el.setSinkId(previous))); throw failed.reason; }
      if (epoch !== this.epoch) return;
      this.output = id; this.changed();
    });
  }
  async applyOutput(element) { if (this.output && typeof element.setSinkId === 'function') await element.setSinkId(this.output); }
  async enumerate() {
    if (!this.devices?.enumerateDevices) return [];
    return (await this.devices.enumerateDevices()).filter(d => ['audioinput', 'videoinput', 'audiooutput'].includes(d.kind));
  }
  stopAll() {
    this.epoch++;
    this.queues = { audio: Promise.resolve(), video: Promise.resolve(), output: Promise.resolve() };
    for (const track of this.stream.getTracks()) { this.stream.removeTrack(track); track.stop(); }
    this.changed();
  }
}
