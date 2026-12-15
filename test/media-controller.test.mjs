import test from 'node:test';
import assert from 'node:assert/strict';
import { MediaController } from '../public/media-controller.js';

class Track extends EventTarget {
  constructor(kind) { super(); this.kind = kind; this.id = Math.random().toString(); this.enabled = true; this.readyState = 'live'; }
  stop() { this.readyState = 'ended'; }
}
class Stream {
  constructor(tracks = []) { this.tracks = tracks; }
  getTracks() { return [...this.tracks]; }
  addTrack(track) { this.tracks.push(track); }
  removeTrack(track) { this.tracks = this.tracks.filter(t => t !== track); }
}
function setup(options = {}) {
  const requests = [], captures = [], senders = [], outputs = [];
  const devices = { getUserMedia: async constraints => { requests.push(constraints); const track = new Track(constraints.audio ? 'audio' : 'video'); captures.push(track); return new Stream([track]); }, enumerateDevices: async () => [] };
  const stream = new Stream();
  const media = new MediaController({ devices, stream, senders: () => senders, outputs: () => outputs, outputSupported: true, ...options });
  return { media, devices, stream, requests, captures, senders, outputs };
}
test('selecting a microphone while muted never captures or enables it', async () => {
  const { media, requests } = setup(); await media.selectInput('audio', 'usb-mic');
  assert.equal(media.inputs.audio, 'usb-mic'); assert.equal(media.enabled('audio'), false); assert.equal(requests.length, 0);
});
for (const kind of ['audio', 'video']) {
  test(`enable selected ${kind} uses exact hardware ID`, async () => { const { media, requests } = setup(); await media.selectInput(kind, 'hardware-id'); await media.setEnabled(kind, true); assert.deepEqual(requests[0][kind].deviceId, { exact: 'hardware-id' }); assert.equal(media.enabled(kind), true); });
  test(`disable ${kind} stops capture and detaches track from peers`, async () => { const { media, senders } = setup(); let sent; senders.push({ replaceTrack: async t => { sent = t; } }); await media.setEnabled(kind, true); const old = media.track(kind); await media.setEnabled(kind, false); assert.equal(old.readyState, 'ended'); assert.equal(sent, null); assert.equal(media.track(kind), undefined); });
}
test('live microphone switch updates all peers and stops old capture', async () => {
  const { media, senders } = setup(); const routed = [null, null, null]; routed.forEach((_, i) => senders.push({ replaceTrack: async t => { routed[i] = t; } }));
  await media.setEnabled('audio', true); const old = media.track('audio'); await media.selectInput('audio', 'usb-mic'); const current = media.track('audio');
  assert.notEqual(current, old); assert.equal(old.readyState, 'ended'); assert.equal(current.enabled, true); assert.ok(routed.every(t => t === current));
});
test('denied permission leaves microphone off and allows a later retry', async () => {
  const { media, devices } = setup(); const acquire = devices.getUserMedia; devices.getUserMedia = async () => { throw Object.assign(Error(), { name: 'NotAllowedError' }); };
  await assert.rejects(media.setEnabled('audio', true), { name: 'NotAllowedError' }); assert.equal(media.enabled('audio'), false);
  devices.getUserMedia = acquire; await media.setEnabled('audio', true); assert.equal(media.enabled('audio'), true);
});
test('unavailable selected microphone keeps previous capture and selection', async () => {
  const { media, devices } = setup(); await media.setEnabled('audio', true); const old = media.track('audio');
  devices.getUserMedia = async () => { throw Object.assign(Error(), { name: 'NotFoundError' }); };
  await assert.rejects(media.selectInput('audio', 'missing'), { name: 'NotFoundError' }); assert.equal(media.track('audio'), old); assert.equal(old.readyState, 'live'); assert.equal(media.inputs.audio, '');
});
test('replaceTrack failure rolls peers back and disposes new capture', async () => {
  const { media, senders, captures } = setup(); await media.setEnabled('audio', true); const old = media.track('audio'); let first;
  senders.push({ replaceTrack: async t => { first = t; } }, { replaceTrack: async t => { if (t !== old) throw Error('replace failed'); } });
  await assert.rejects(media.selectInput('audio', 'new-mic'), /replace failed/);
  assert.equal(first, old); assert.equal(media.track('audio'), old); assert.equal(old.readyState, 'live'); assert.equal(captures[1].readyState, 'ended');
});
test('leaving during permission request disposes the late track', async () => {
  let resolve; const { media, devices, stream } = setup(); devices.getUserMedia = () => new Promise(r => { resolve = r; });
  const pending = media.setEnabled('video', true); await Promise.resolve(); await Promise.resolve(); media.stopAll();
  const late = new Track('video'); resolve(new Stream([late])); await pending;
  assert.equal(late.readyState, 'ended'); assert.equal(stream.getTracks().length, 0);
});
test('queued stale captures are cancelled when leaving', async () => {
  const { media, requests } = setup(); const pending = media.setEnabled('audio', true); media.stopAll(); await pending; assert.equal(requests.length, 0);
});
test('cancelled permission request cannot block a fresh request or overwrite it later', async () => {
  const { media, devices } = setup(); let resolveFirst;
  devices.getUserMedia = () => new Promise(resolve => { resolveFirst = resolve; });
  const pending = media.setEnabled('audio', true); await Promise.resolve(); await Promise.resolve();
  media.stopAll();
  const current = new Track('audio'); devices.getUserMedia = async () => new Stream([current]);
  await media.setEnabled('audio', true); assert.equal(media.track('audio'), current);
  const late = new Track('audio'); resolveFirst(new Stream([late])); await pending;
  assert.equal(media.track('audio'), current); assert.equal(current.readyState, 'live'); assert.equal(late.readyState, 'ended');
});
test('participant joining during a microphone switch also receives the new track', async () => {
  const { media, senders } = setup(); await media.setEnabled('audio', true); let lateTrack;
  const lateSender = { replaceTrack: async track => { lateTrack = track; } };
  senders.push({ replaceTrack: async () => { if (!senders.includes(lateSender)) senders.push(lateSender); } });
  await media.selectInput('audio', 'new-mic'); assert.equal(lateTrack, media.track('audio'));
});
test('hardware-ended event updates UI and detaches the ended microphone', async () => {
  let changes = 0, ended = ''; const { media, senders } = setup({ changed: () => changes++, ended: kind => { ended = kind; } });
  let sent; senders.push({ replaceTrack: async track => { sent = track; } }); await media.setEnabled('audio', true); const track = media.track('audio');
  track.stop(); track.dispatchEvent(new Event('ended')); await Promise.resolve(); assert.equal(media.enabled('audio'), false); assert.equal(sent, null); assert.equal(ended, 'audio'); assert.ok(changes >= 2);
});
for (const value of [false, -1, null, {}, 'x'.repeat(513)]) {
  test(`invalid microphone ID rejected: ${typeof value}/${String(value).slice(0, 12)}`, async () => { const { media, requests } = setup(); await assert.rejects(media.selectInput('audio', value), TypeError); assert.equal(requests.length, 0); });
}
test('speaker selection updates existing media and future peers', async () => {
  const { media, outputs } = setup(); const routed = []; outputs.push({ setSinkId: async id => { routed.push(id); } });
  await media.selectOutput('headset'); let future; await media.applyOutput({ setSinkId: async id => { future = id; } }); assert.deepEqual(routed, ['headset']); assert.equal(future, 'headset'); assert.equal(media.output, 'headset');
});
test('speaker rejection restores old output on every element', async () => {
  const { media, outputs } = setup(); let first; outputs.push({ setSinkId: async id => { first = id; } }, { setSinkId: async id => { if (id) throw Object.assign(Error(), { name: 'NotAllowedError' }); } });
  await assert.rejects(media.selectOutput('blocked'), { name: 'NotAllowedError' }); assert.equal(first, ''); assert.equal(media.output, '');
});
test('unsupported speaker selection keeps the system default', async () => { const { media } = setup({ outputSupported: false }); await assert.rejects(media.selectOutput('headset'), { name: 'NotSupportedError' }); await media.selectOutput(''); assert.equal(media.output, ''); });
test('missing media API produces a controlled unsupported error', async () => { const { media } = setup({ devices: undefined }); assert.deepEqual(await media.enumerate(), []); await assert.rejects(media.setEnabled('audio', true), { name: 'NotSupportedError' }); });
test('device enumeration returns only relevant hardware', async () => { const { media, devices } = setup(); devices.enumerateDevices = async () => [{ kind: 'audioinput', deviceId: 'mic' }, { kind: 'audiooutput', deviceId: 'speaker' }, { kind: 'videoinput', deviceId: 'camera' }, { kind: 'other' }]; assert.equal((await media.enumerate()).length, 3); });
