// Keep remote audio independent from video rendering and camera state.
export class RemoteAudio {
  constructor(element, { makeStream = track => new MediaStream([track]), changed = () => {} } = {}) {
    Object.assign(this, { element, makeStream, changed }); this.state = 'idle'; this.serial = 0; this.track = null;
  }
  attach(track) {
    this.clear();
    if (!track || track.kind !== 'audio' || track.readyState !== 'live') return;
    this.track = track; this.element.srcObject = this.makeStream(track);
    this.unmute = () => { void this.play(); }; this.ended = () => this.clear();
    track.addEventListener('unmute', this.unmute); track.addEventListener('ended', this.ended);
    void this.play();
  }
  async play() {
    if (!this.track || this.track.readyState !== 'live') return;
    const serial = ++this.serial; this.state = 'starting'; this.changed();
    try {
      // Call immediately, while a tap's user activation is still available.
      await this.element.play();
      if (serial !== this.serial) return;
      this.state = 'playing';
    } catch (error) {
      if (serial !== this.serial) return;
      this.state = error.name === 'NotAllowedError' ? 'blocked' : error.name === 'AbortError' ? 'waiting' : 'failed';
    }
    this.changed();
  }
  clear() {
    this.serial++;
    if (this.track) { this.track.removeEventListener('unmute', this.unmute); this.track.removeEventListener('ended', this.ended); }
    this.track = null; this.element.pause(); this.element.srcObject = null; this.state = 'idle'; this.changed();
  }
}

export function audioSnapshot(stats) {
  const result = new Map();
  for (const s of stats.values()) {
    if (!['inbound-rtp', 'outbound-rtp'].includes(s.type) || (s.kind || s.mediaType) !== 'audio' || s.isRemote) continue;
    result.set(s.id, { type: s.type, packets: s.type === 'outbound-rtp' ? s.packetsSent : s.packetsReceived, energy: s.totalAudioEnergy, duration: s.totalSamplesDuration });
  }
  return result;
}
export function audioDelta(before, after) {
  let sent = 0, received = 0, energy = 0, duration = 0, measured = false;
  const delta = (a, b) => Number.isFinite(a) && Number.isFinite(b) ? Math.max(0, b - a) : 0;
  for (const [id, current] of after) {
    const previous = before.get(id); if (!previous || previous.type !== current.type) continue;
    if (current.type === 'outbound-rtp') sent += delta(previous.packets, current.packets);
    else {
      received += delta(previous.packets, current.packets);
      if ([previous.energy, current.energy, previous.duration, current.duration].every(Number.isFinite) && current.duration > previous.duration && current.energy >= previous.energy) {
        energy += current.energy - previous.energy; duration += current.duration - previous.duration; measured = true;
      }
    }
  }
  return { sent, received, inputLevel: measured && duration > 0 ? Math.min(1, Math.sqrt(energy / duration)) : null };
}
