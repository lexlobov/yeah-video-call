import test from 'node:test';
import assert from 'node:assert/strict';
import { AudioLevelMonitor, measureAudioLevel, SpeakingIndicator } from '../public/audio-level.js';

for (const [name, data] of [['empty', []], ['silence', [0, 0, 0]], ['constant offset', [.4, .4, .4]], ['invalid values', [NaN, Infinity, true, '1']], ['missing', undefined], ['null', null], ['text', 'hello'], ['boolean', false], ['negative scalar', -1]]) {
  test(`no false audio level from ${name}`, () => assert.equal(measureAudioLevel(data).level, 0));
}
test('positive and negative waveform values contribute equally', () => {
  assert.equal(measureAudioLevel([.2, -.2]).rms, .2);
  assert.deepEqual(measureAudioLevel([-.1, .1]), measureAudioLevel([.1, -.1]));
});
test('quiet and loud sounds produce different, increasing levels', () => {
  const quiet = measureAudioLevel([.003, -.003]).level, loud = measureAudioLevel([.1, -.1]).level;
  assert.ok(quiet > 0); assert.ok(loud > quiet); assert.ok(loud <= 1);
});
test('sub-threshold noise is zero and excessive amplitude is clamped', () => {
  assert.equal(measureAudioLevel([.0001, -.0001]).level, 0);
  assert.equal(measureAudioLevel([2, -2]).level, 1);
});
test('DC offset does not change the measured alternating signal', () => {
  assert.ok(Math.abs(measureAudioLevel([.1, -.1]).rms - measureAudioLevel([.4, .2]).rms) < 1e-10);
});

function setup({ Context: override, initialState = 'running', failRead = false, blockedResume = false } = {}) {
  const frames = new Map(), updates = [], contexts = []; let frameId = 0, amplitude = 0;
  class Context {
    constructor() {
      this.state = initialState; this.closed = false; this.connections = [];
      this.analyser = { fftSize: 1024, disconnect() {}, getFloatTimeDomainData: values => { if (failRead) throw Error('Read failed'); for (let i = 0; i < values.length; i++) values[i] = i % 2 ? -amplitude : amplitude; } };
      contexts.push(this);
    }
    createMediaStreamSource(stream) { this.input = stream; return { connect: node => { this.connections.push(node); }, disconnect() {} }; }
    createAnalyser() { return this.analyser; }
    async resume() { if (blockedResume) throw Error('Blocked'); this.state = 'running'; }
    async close() { this.closed = true; this.state = 'closed'; }
  }
  const monitor = new AudioLevelMonitor({ Context: override === undefined ? Context : override, makeStream: track => ({ track }), requestFrame: callback => { frames.set(++frameId, callback); return frameId; }, cancelFrame: id => frames.delete(id), update: value => updates.push(value) });
  const track = { id: 'mic-1', kind: 'audio', readyState: 'live', enabled: true, muted: false, stop: () => { throw Error('Meter must not stop the capture track'); } };
  const tick = () => { const batch = [...frames.values()]; frames.clear(); batch.forEach(callback => callback()); };
  return { monitor, track, updates, contexts, frames, tick, signal: value => { amplitude = value; }, last: () => updates.at(-1) };
}
test('live monitor distinguishes actual silence and sound; source never connects to speakers', () => {
  const x = setup(); x.monitor.start(x.track); assert.equal(x.last().status, 'silent'); assert.equal(x.last().level, 0);
  x.signal(.02); x.tick(); assert.equal(x.last().status, 'signal'); assert.ok(x.last().level > 0);
  x.signal(.2); x.tick(); assert.ok(x.last().level > .8); assert.deepEqual(x.contexts[0].connections, [x.contexts[0].analyser]);
  x.monitor.stop();
});
test('silence releases smoothly and eventually reaches zero', () => {
  const x = setup(); x.signal(.1); x.monitor.start(x.track); const loud = x.last().level; x.signal(0); x.tick(); assert.ok(x.last().level < loud); assert.equal(x.last().status, 'silent');
  for (let n = 0; n < 30; n++) x.tick(); assert.equal(x.last().level, 0); x.monitor.stop();
});
for (const field of ['enabled', 'readyState']) {
  test(`${field === 'enabled' ? 'muting' : 'unplugging'} immediately clears meter and releases analysis context`, () => {
    const x = setup(); x.signal(.2); x.monitor.start(x.track); x.track[field] = field === 'enabled' ? false : 'ended'; x.tick();
    assert.deepEqual(x.last(), { level: 0, status: 'off' }); assert.equal(x.frames.size, 0); assert.equal(x.contexts[0].closed, true);
  });
}
test('hardware-muted source does not display old buffered sound', () => {
  const x = setup(); x.signal(.2); x.monitor.start(x.track); x.track.muted = true; x.tick(); assert.deepEqual(x.last(), { level: 0, status: 'silent' }); x.monitor.stop();
});
test('same-track start reuses context; changing mic disposes old context and ignores stale frame', () => {
  const x = setup(); x.monitor.start(x.track); const stale = [...x.frames.values()][0]; x.monitor.start(x.track); assert.equal(x.contexts.length, 1);
  const next = { ...x.track, id: 'mic-2' }; x.monitor.start(next); assert.equal(x.contexts.length, 2); assert.equal(x.contexts[0].closed, true); assert.equal(x.contexts[1].input.track, next);
  const count = x.updates.length; stale(); assert.equal(x.updates.length, count); x.monitor.stop();
});
test('leaving cancels frames, clears meter and does not stop the underlying call track', () => {
  const x = setup(); x.monitor.start(x.track); x.monitor.stop(); assert.deepEqual(x.last(), { level: 0, status: 'off' }); assert.equal(x.frames.size, 0); assert.equal(x.contexts[0].closed, true); assert.equal(x.track.readyState, 'live');
});
test('unsupported audio analysis is reported separately from silence', () => {
  const x = setup({ Context: null }); x.monitor.start(x.track); assert.equal(x.last().status, 'unavailable'); assert.equal(x.frames.size, 0);
});
test('suspended or blocked analysis never reports cached samples as a live signal', async () => {
  const x = setup({ initialState: 'suspended', blockedResume: true }); x.signal(.5); x.monitor.start(x.track); await Promise.resolve(); await Promise.resolve(); x.tick();
  assert.deepEqual(x.last(), { level: 0, status: 'suspended' }); x.monitor.stop();
});
test('analysis error resets bars and releases resources without affecting call capture', () => {
  const x = setup({ failRead: true }); x.monitor.start(x.track); assert.deepEqual(x.last(), { level: 0, status: 'unavailable' }); assert.equal(x.contexts[0].closed, true); assert.equal(x.track.enabled, true);
});
test('non-audio and already-ended tracks never start analysis', () => {
  const x = setup(); x.monitor.start({ ...x.track, kind: 'video' }); x.monitor.start({ ...x.track, readyState: 'ended' }); assert.equal(x.contexts.length, 0); assert.equal(x.last().status, 'off');
});

function speakingSetup() {
  let time=0,id=0;const timers=new Map(),changes=[];
  const detector=new SpeakingIndicator({changed:v=>changes.push(v),now:()=>time,schedule:(fn,delay)=>{timers.set(++id,{fn,at:time+delay});return id;},cancel:id=>timers.delete(id)});
  const advance=amount=>{time+=amount;for(const [id,timer]of [...timers])if(timer.at<=time){timers.delete(id);timer.fn();}};
  return{detector,changes,timers,advance};
}
test('speaking threshold, hysteresis and short pauses produce one stable interval',()=>{const {detector:d,changes,advance}=speakingSetup();d.update(.339,'signal');assert.equal(d.active,false);d.update(.34,'signal');assert.equal(d.active,true);advance(200);d.update(.26,'signal');advance(200);assert.equal(d.active,true);d.update(0,'silent');advance(150);assert.equal(d.active,false);assert.deepEqual(changes,[true,false]);});
for(const [label,level,status,enabled]of [['mute',.8,'signal',false],['suspended',.8,'suspended',true],['unavailable',.8,'unavailable',true],['ended',0,'off',true],['negative',-1,'signal',true],['over range',2,'signal',true],['NaN',NaN,'signal',true],['text','1','signal',true],['boolean',true,'signal',true]])test(`speaking clears immediately: ${label}`,()=>{const {detector:d,timers}=speakingSetup();d.update(.8,'signal');d.update(level,status,enabled);assert.equal(d.active,false);assert.equal(timers.size,0);});
test('silence never starts speaking; repeated frames do not flood updates or timers',()=>{const {detector:d,changes,timers,advance}=speakingSetup();d.update(.8,'silent');d.update(.1,'signal');assert.equal(d.active,false);for(let i=0;i<100;i++)d.update(.8,'signal');assert.deepEqual(changes,[true]);assert.equal(timers.size,1);advance(350);assert.deepEqual(changes,[true,false]);});
test('stop fences a stale timer and permits a new speech interval',()=>{const {detector:d,timers,changes}=speakingSetup();d.update(.8,'signal');const stale=[...timers.values()][0].fn;d.stop();d.update(.9,'signal');stale();assert.equal(d.active,true);assert.deepEqual(changes,[true,false,true]);d.stop();d.stop();assert.deepEqual(changes,[true,false,true,false]);});
