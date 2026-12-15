// Screen capture is independent of camera/microphone tracks.
export class ScreenShareController {
  constructor({ capture, claim, release, senders, joined, changed = () => {} }) {
    Object.assign(this, { capture, claim, release, senders, joined, changed });
    this.phase = 'idle'; this.stream = null; this.requestId = null; this.epoch = 0;
  }
  get track() { return this.stream?.getVideoTracks().find(t => t.readyState === 'live') || null; }
  notify(phase) { this.phase = phase; this.changed(); }
  start() {
    if (this.phase !== 'idle' || !this.joined()) return Promise.resolve();
    if (!this.capture) return Promise.reject(Object.assign(new Error('Демонстрация экрана недоступна в этом браузере.'), { name: 'NotSupportedError' }));
    const epoch = ++this.epoch;
    this.requestId = crypto.randomUUID(); const requestId = this.requestId;
    this.notify('picking');
    // Invoke capture before awaiting anything: browsers require a user gesture.
    let capture;
    try { capture = this.capture(); } catch (error) { capture = Promise.reject(error); }
    const active = () => epoch === this.epoch && this.joined();
    this.task = (async () => {
      try {
        const stream = await capture;
        if (!active()) { stream.getTracks().forEach(t => t.stop()); return; }
        this.stream = stream;
        stream.getAudioTracks().forEach(t => { t.stop(); stream.removeTrack(t); });
        const track = this.track;
        if (!track) throw new Error('Не удалось получить изображение экрана. Выберите другое окно.');
        track.contentHint = 'detail';
        track.addEventListener('ended', () => { void this.stop(); }, { once: true });
        this.notify('claiming'); await this.claim(requestId);
        if (!active()) return;
        this.notify('starting');
        const attached = new Set();
        while (active()) {
          const pending = this.senders().filter(s => s && !attached.has(s));
          if (!pending.length) break;
          await Promise.all(pending.map(async s => { await s.replaceTrack(track); attached.add(s); }));
        }
        if (active() && this.track) this.notify('sharing');
      } catch (error) {
        if (active()) { this.epoch++; throw error; }
      } finally {
        if (!active()) await this.finish(requestId);
      }
    })();
    return this.task;
  }
  async finish(requestId) {
    this.stream?.getTracks().forEach(t => t.stop()); this.stream = null;
    this.release(requestId);
    await Promise.allSettled(this.senders().filter(Boolean).map(s => s.replaceTrack(null)));
    this.requestId = null; this.notify('idle');
  }
  stop() {
    if (this.phase === 'idle') return Promise.resolve();
    this.epoch++;
    this.stream?.getTracks().forEach(t => t.stop());
    this.release(this.requestId);
    const wasSharing = this.phase === 'sharing'; this.notify('stopping');
    // An outstanding picker/replaceTrack must settle before another capture can start.
    if (wasSharing) this.task = this.finish(this.requestId);
    return this.task?.catch(() => {});
  }
}
