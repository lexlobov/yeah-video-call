import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { createHmac } from 'node:crypto';
import WebSocket from 'ws';
import { createApp } from '../server.mjs';

async function setup(t) {
  const app = createApp();
  app.server.listen(0, '127.0.0.1'); await once(app.server, 'listening');
  const origin = `http://127.0.0.1:${app.server.address().port}`;
  t.after(() => app.close());
  async function browser() {
    const response = await fetch(origin + '/session', { method: 'POST', headers: { Origin: origin } });
    assert.equal(response.status, 200);
    return response.headers.get('set-cookie').split(';')[0];
  }
  async function connect(cookie) {
    if (cookie === undefined) cookie = await browser();
    const ws = new WebSocket(origin.replace('http', 'ws') + '/ws', { origin, headers: { Cookie: cookie } });
    const inbox = []; const waiters = [];
    ws.on('message', data => { const m = JSON.parse(data); const i = waiters.findIndex(w => w.predicate(m)); if (i >= 0) { const w = waiters.splice(i, 1)[0]; clearTimeout(w.timer); w.resolve(m); } else inbox.push(m); });
    await once(ws, 'open');
    ws.take = (predicate = () => true) => { const i = inbox.findIndex(predicate); if (i >= 0) return Promise.resolve(inbox.splice(i, 1)[0]); return new Promise((resolve, reject) => { const w = { predicate, resolve, timer: setTimeout(() => { const i = waiters.indexOf(w); if (i >= 0) waiters.splice(i, 1); reject(Error('Message timeout')); }, 1500) }; waiters.push(w); }); };
    ws.sendJSON = m => ws.send(JSON.stringify(m));
    ws.join = async (room = randomUUID(), name = 'Участник') => { ws.sendJSON({ type: 'join', room, name, audio: false, video: false }); return ws.take(m => ['joined', 'error'].includes(m.type)); };
    return ws;
  }
  return { ...app, origin, connect, browser };
}

test('HTTP serves the app and security headers; unknown files and mutations rejected', async t => {
  const { origin } = await setup(t);
  const r = await fetch(origin); assert.equal(r.status, 200); assert.match(await r.text(), /Устройтесь поудобнее/); assert.match(r.headers.get('content-security-policy'), /frame-ancestors 'none'/);
  assert.equal((await fetch(origin + '/health')).status, 200);
  assert.equal((await fetch(origin + '/server.mjs')).status, 404);
  assert.equal((await fetch(origin, { method: 'POST' })).status, 405);
});

test('10 simultaneous participants accepted, 11th rejected; slot reusable after leave', async t => {
  const { connect, rooms } = await setup(t); const room = randomUUID(); const clients = [];
  for (let n = 1; n <= 10; n++) { const c = await connect(); clients.push(c); const m = await c.join(room, `Участник ${n}`); assert.equal(m.type, 'joined'); assert.equal(m.peers.length, n - 1); assert.equal(m.maxParticipants, 10); }
  const extra = await connect(); const rejected = await extra.join(room); assert.equal(rejected.code, 'ROOM_FULL'); assert.equal(rooms.get(room).size, 10);
  const left = clients[0].take(m => m.type === 'peer-left'); clients[9].close(); await left;
  assert.equal((await extra.join(room)).type, 'joined'); assert.equal(rooms.get(room).size, 10);
});

for (const [label, name] of [['empty', ''], ['spaces', '   '], ['over 40', 'a'.repeat(41)], ['number', -10], ['boolean', true], ['object', {}], ['newline', 'a\nb'], ['control', 'a\u0000b']]) {
  test(`invalid participant name: ${label}`, async t => { const { connect } = await setup(t); const c = await connect(); assert.equal((await c.join(randomUUID(), name)).code, 'BAD_JOIN'); });
}
for (const [label, room] of [['empty', ''], ['short', 'abc'], ['path', '../private'], ['number', -1], ['boolean', false]]) {
  test(`invalid room id: ${label}`, async t => { const { connect } = await setup(t); const c = await connect(); assert.equal((await c.join(room)).code, 'BAD_JOIN'); });
}
test('name boundary 40 accepted; duplicate join rejected', async t => { const { connect } = await setup(t); const c = await connect(); assert.equal((await c.join(randomUUID(), 'я'.repeat(40))).type, 'joined'); assert.equal((await c.join()).code, 'ALREADY_JOINED'); });
test('chat delivered to sender and peer, including literal markup; other rooms isolated', async t => {
  const { connect } = await setup(t); const room = randomUUID(); const a = await connect(), b = await connect(), outsider = await connect();
  const aid = (await a.join(room, 'Участник А')).id; await b.join(room); await outsider.join();
  let leaked = false; outsider.on('message', raw => { if (JSON.parse(raw).type === 'chat') leaked = true; });
  const text = '<img src=x onerror=alert(1)> Привет!'; a.sendJSON({ type: 'chat', text });
  for (const c of [a, b]) { const m = await c.take(m => m.type === 'chat'); assert.equal(m.text, text); assert.equal(m.from, aid); assert.equal(m.name, 'Участник А'); assert.ok(m.at > 0); }
  await new Promise(resolve => setTimeout(resolve, 40)); assert.equal(leaked, false);
});
for (const [label, text] of [['empty', ''], ['whitespace', '  \n '], ['too long', 'a'.repeat(2001)], ['number', -10], ['boolean', false], ['null', null], ['array', ['test']], ['control', '\u0000']]) {
  test(`invalid chat text: ${label}`, async t => { const { connect } = await setup(t); const c = await connect(); await c.join(); c.sendJSON({ type: 'chat', text }); assert.equal((await c.take(m => m.type === 'error')).code, 'BAD_CHAT'); });
}
test('chat boundary 2000 accepted; rapid duplicate limited', async t => { const { connect } = await setup(t); const c = await connect(); await c.join(); c.sendJSON({ type: 'chat', text: 'я'.repeat(2000) }); assert.equal((await c.take(m => m.type === 'chat')).text.length, 2000); c.sendJSON({ type: 'chat', text: 'again' }); assert.equal((await c.take(m => m.type === 'error')).code, 'RATE_LIMIT'); });
test('signaling limited to same room; relays offer and ICE with server identity', async t => {
  const { connect } = await setup(t); const a = await connect(), b = await connect(), outsider = await connect(); const room = randomUUID();
  const aid = (await a.join(room)).id, bid = (await b.join(room)).id, oid = (await outsider.join()).id;
  const description = { type: 'offer', sdp: 'v=0\r\n' }; a.sendJSON({ type: 'signal', to: bid, from: 'spoof', data: { description } }); const m = await b.take(m => m.type === 'signal'); assert.equal(m.from, aid); assert.deepEqual(m.data.description, description);
  a.sendJSON({ type: 'signal', to: bid, data: { candidate: { candidate: 'candidate:1', sdpMid: '0', sdpMLineIndex: 0 } } }); assert.equal((await b.take(m => m.type === 'signal')).data.candidate.candidate, 'candidate:1');
  a.sendJSON({ type: 'signal', to: oid, data: { description } }); assert.equal((await a.take(m => m.type === 'error')).code, 'NO_PEER');
  a.sendJSON({ type: 'signal', to: bid, data: { description: { type: 'nope', sdp: true } } }); assert.equal((await a.take(m => m.type === 'error')).code, 'BAD_SIGNAL');
});
test('device state and hand delivered; non-boolean states rejected', async t => {
  const { connect } = await setup(t); const a = await connect(), b = await connect(); const room = randomUUID(); await a.join(room); await b.join(room);
  a.sendJSON({ type: 'state', audio: true, video: false, hand: true }); const m = await b.take(m => m.type === 'peer-state'); assert.equal(m.peer.audio, true); assert.equal(m.peer.hand, true);
  a.sendJSON({ type: 'state', audio: 'true', video: -1, hand: false }); assert.equal((await a.take(m => m.type === 'error')).code, 'BAD_STATE');
});
test('malformed JSON, binary, null, array and unauthenticated chat fail cleanly', async t => {
  const { connect } = await setup(t); const c = await connect();
  for (const raw of ['not json', 'null', '[]', '1', Buffer.from('binary')]) { c.send(raw); assert.equal((await c.take()).code, 'BAD_MESSAGE'); }
  c.sendJSON({ type: 'chat', text: 'before joining' }); assert.equal((await c.take()).code, 'NOT_JOINED');
  assert.equal((await c.join()).type, 'joined'); c.sendJSON({ type: 'unknown' }); assert.equal((await c.take(m => m.type === 'error')).code, 'UNKNOWN_TYPE');
});
test('last departure removes ephemeral room and chat is not stored', async t => { const { connect, rooms } = await setup(t); const c = await connect(); const room = randomUUID(); await c.join(room); assert.equal(rooms.has(room), true); const closed = once(c, 'close'); c.close(); await closed; await new Promise(resolve => setTimeout(resolve, 20)); assert.equal(rooms.has(room), false); });
test('foreign WebSocket origin denied', async t => { const { origin } = await setup(t); const ws = new WebSocket(origin.replace('http', 'ws') + '/ws', { origin: 'https://outside.example' }); const [e] = await once(ws, 'error'); assert.match(e.message, /403/); });
test('oversized payload closes only offending client; server stays available', async t => { const { connect, origin } = await setup(t); const c = await connect(); const closed = once(c, 'close'); c.send('a'.repeat(65537)); const [code] = await closed; assert.equal(code, 1009); assert.equal((await fetch(origin + '/health')).status, 200); });
test('TURN issues expiring credentials without disclosing shared secret', async t => {
  const secret = randomUUID(); const app = createApp({ turnSecret: secret, turnUrls: ['turns:turn.example:443?transport=tcp'] });
  app.server.listen(0, '127.0.0.1'); await once(app.server, 'listening'); t.after(() => app.close());
  const origin = `http://127.0.0.1:${app.server.address().port}`; const session = await fetch(origin + '/session', { method: 'POST', headers: { Origin: origin } }); const cookie = session.headers.get('set-cookie').split(';')[0]; const ws = new WebSocket(origin.replace('http', 'ws') + '/ws', { origin, headers: { Cookie: cookie } }); await once(ws, 'open');
  const message = once(ws, 'message'); ws.send(JSON.stringify({ type: 'join', room: randomUUID(), name: 'Тест', audio: false, video: false }));
  const m = JSON.parse((await message)[0]); const ice = m.iceServers[0]; assert.ok(Number(ice.username.split(':')[0]) > Date.now() / 1000); assert.equal(ice.credential, createHmac('sha1', secret).update(ice.username).digest('base64')); assert.equal(JSON.stringify(m).includes(secret), false);
});

test('browser cookie is persistent, HttpOnly, Strict and reused without rotation', async t => {
  const { origin, browser } = await setup(t);
  const r = await fetch(origin + '/session', { method: 'POST', headers: { Origin: origin } });
  const header = r.headers.get('set-cookie'); assert.match(header, /HttpOnly/); assert.match(header, /SameSite=Strict/); assert.match(header, /Max-Age=31536000/); assert.match(header, /Path=\//);
  assert.doesNotMatch(JSON.stringify(await r.json()), /yeah_browser/);
  const cookie = header.split(';')[0];
  assert.equal((await fetch(origin + '/session', { headers: { Cookie: cookie } })).status, 200);
  assert.equal((await fetch(origin + '/session', { method: 'POST', headers: { Origin: origin, Cookie: cookie } })).headers.get('set-cookie'), null);
  assert.notEqual(await browser(), cookie);
});
test('session check without cookie reports required cookie; foreign creation and invalid method rejected', async t => {
  const { origin } = await setup(t);
  assert.equal((await fetch(origin + '/session')).status, 401);
  assert.equal((await fetch(origin + '/session', { method: 'POST', headers: { Origin: 'https://outside.example' } })).status, 403);
  assert.equal((await fetch(origin + '/session', { method: 'DELETE' })).status, 405);
});
for (const [label, cookie] of [['missing', ''], ['short', 'yeah_browser=abc'], ['invalid chars', 'yeah_browser=' + '!'.repeat(43)], ['oversized', 'yeah_browser=' + 'x'.repeat(4096)], ['duplicate', 'yeah_browser=' + 'a'.repeat(43) + '; yeah_browser=' + 'b'.repeat(43)]]) {
  test(`invalid browser cookie: ${label}`, async t => {
    const { origin } = await setup(t);
    assert.equal((await fetch(origin + '/session', { headers: { Cookie: cookie } })).status, 401);
    const ws = new WebSocket(origin.replace('http', 'ws') + '/ws', { origin, headers: { Cookie: cookie } });
    const [error] = await once(ws, 'error'); assert.match(error.message, /401/);
    const repaired = await fetch(origin + '/session', { method: 'POST', headers: { Origin: origin, Cookie: cookie } });
    assert.equal(repaired.status, 200); assert.ok(repaired.headers.get('set-cookie'));
  });
}
test('same browser takes over the existing room participant; old close cannot remove new connection', async t => {
  const { connect, browser, rooms } = await setup(t); const cookie = await browser(); const room = randomUUID();
  const first = await connect(cookie); const original = await first.join(room, 'Original');
  const observer = await connect(); await observer.join(room, 'Observer');
  const replaced = first.take(m => m.type === 'session-replaced'); const closed = once(first, 'close');
  const next = await connect(cookie); const joined = await next.join(room, 'Renamed');
  assert.equal(joined.id, original.id); assert.equal(joined.peers.length, 1); assert.ok(joined.peers.every(p => p.id !== joined.id));
  assert.equal((await replaced).type, 'session-replaced'); assert.equal((await closed)[0], 4001);
  const reconnected = await observer.take(m => m.type === 'peer-reconnected'); assert.equal(reconnected.peer.id, original.id);
  assert.equal(rooms.get(room).size, 2); assert.equal(rooms.get(room).get(joined.id).userName, 'Renamed');
  next.sendJSON({ type: 'chat', text: 'still connected' }); assert.equal((await observer.take(m => m.type === 'chat')).from, original.id);
});
test('rejoining after reload keeps identity even after last connection has left', async t => {
  const { connect, browser, rooms } = await setup(t); const cookie = await browser(); const room = randomUUID();
  const first = await connect(cookie); const id = (await first.join(room)).id; const closed = once(first, 'close'); const serverClosed = once(rooms.get(room).get(id), 'close'); first.close(); await Promise.all([closed, serverClosed]);
  assert.equal(rooms.has(room), false);
  const next = await connect(cookie); assert.equal((await next.join(room)).id, id); assert.equal(rooms.get(room).size, 1);
});
test('two browsers with the same name remain different participants; claimed peer ID is ignored', async t => {
  const { connect, rooms } = await setup(t); const room = randomUUID(); const a = await connect(), b = await connect(); const aid = (await a.join(room, 'Same name')).id;
  b.sendJSON({ type: 'join', room, name: 'Same name', audio: false, video: false, id: aid, browserId: aid });
  const m = await b.take(m => m.type === 'joined'); assert.notEqual(m.id, aid); assert.equal(rooms.get(room).size, 2);
});
test('same browser may join different rooms without disconnecting either', async t => {
  const { connect, browser, rooms } = await setup(t); const cookie = await browser(); const room1 = randomUUID(), room2 = randomUUID();
  const a = await connect(cookie), b = await connect(cookie); const aid = (await a.join(room1)).id, bid = (await b.join(room2)).id;
  assert.notEqual(aid, bid); assert.equal(rooms.get(room1).size, 1); assert.equal(rooms.get(room2).size, 1); assert.equal(a.readyState, WebSocket.OPEN);
});
test('existing browser can reconnect to a full room while a new browser is rejected', async t => {
  const { connect, browser, rooms } = await setup(t); const cookie = await browser(); const room = randomUUID();
  const first = await connect(cookie); const id = (await first.join(room)).id;
  for (let n = 0; n < 9; n++) await (await connect()).join(room);
  const replacement = await connect(cookie); const m = await replacement.join(room); assert.equal(m.type, 'joined'); assert.equal(m.id, id); assert.equal(m.peers.length, 9); assert.equal(rooms.get(room).size, 10);
  assert.equal((await (await connect()).join(room)).code, 'ROOM_FULL');
});
test('simultaneous connections from the same browser leave one participant and one owner', async t => {
  const { connect, browser, rooms } = await setup(t); const cookie = await browser(); const room = randomUUID();
  const clients = await Promise.all([connect(cookie), connect(cookie), connect(cookie)]);
  const joined = await Promise.all(clients.map(c => c.join(room)));
  assert.equal(new Set(joined.map(m => m.id)).size, 1); assert.ok(joined.every(m => m.peers.length === 0)); assert.equal(rooms.get(room).size, 1);
});
test('superseded connection cannot send chat or overwrite new participant state', async t => {
  const { connect, browser, rooms } = await setup(t); const cookie = await browser(); const room = randomUUID();
  const old = await connect(cookie); const id = (await old.join(room)).id; const stale = rooms.get(room).get(id);
  const observer = await connect(); await observer.join(room); let leaked = false;
  observer.on('message', raw => { if (['chat', 'peer-state', 'peer-left'].includes(JSON.parse(raw).type)) leaked = true; });
  const closed = once(old, 'close'); const next = await connect(cookie); await next.join(room); await closed;
  stale.emit('message', Buffer.from(JSON.stringify({ type: 'chat', text: 'stale' })), false);
  stale.emit('message', Buffer.from(JSON.stringify({ type: 'state', audio: true, video: true, hand: true })), false);
  await new Promise(resolve => setTimeout(resolve, 30)); assert.equal(leaked, false); assert.equal(rooms.get(room).get(id).audio, false);
});
test('browser identity survives application restart without exposing the cookie token', async t => {
  const firstApp = await setup(t), secondApp = await setup(t); const cookie = await firstApp.browser(); const room = randomUUID();
  const first = await firstApp.connect(cookie), second = await secondApp.connect(cookie);
  const a = await first.join(room), b = await second.join(room); assert.equal(a.id, b.id); assert.equal(JSON.stringify(a).includes(cookie.split('=')[1]), false);
});
test('HTTPS configured origin produces a Secure cookie', async t => {
  const app = createApp({ allowedOrigin: 'https://meet.example' }); app.server.listen(0, '127.0.0.1'); await once(app.server, 'listening'); t.after(() => app.close());
  const r = await fetch(`http://127.0.0.1:${app.server.address().port}/session`, { method: 'POST', headers: { Origin: 'https://meet.example' } }); assert.match(r.headers.get('set-cookie'), /; Secure/);
});
test('invalid replacement request leaves the original participant connected', async t => {
  const { connect, browser, rooms } = await setup(t); const cookie = await browser(); const room = randomUUID();
  const first = await connect(cookie); const id = (await first.join(room)).id; const next = await connect(cookie);
  assert.equal((await next.join(room, '   ')).code, 'BAD_JOIN'); assert.equal(rooms.get(room).size, 1); assert.equal(first.readyState, WebSocket.OPEN); assert.equal(rooms.get(room).get(id).superseded, undefined);
});

test('screen ownership, late join metadata, foreign stop and stale release fencing', async t => {
  const {connect}=await setup(t);const a=await connect(),b=await connect();const room=randomUUID();const aid=(await a.join(room)).id;await b.join(room);
  a.sendJSON({type:'screen-start',requestId:'screen-0001'});await a.take(m=>m.type==='screen-accepted');assert.equal((await b.take(m=>m.type==='screen-changed')).presenterId,aid);
  b.sendJSON({type:'screen-start',requestId:'screen-0002'});assert.equal((await b.take(m=>m.type==='error')).code,'SCREEN_BUSY');
  b.sendJSON({type:'screen-stop',requestId:'screen-0001'});assert.equal((await b.take(m=>m.type==='error')).code,'NOT_SCREEN_OWNER');
  const c=await connect();assert.equal((await c.join(room)).presenterId,aid);
  a.sendJSON({type:'screen-stop',requestId:'screen-0001'});await a.take(m=>m.type==='screen-stopped');assert.equal((await c.take(m=>m.type==='screen-changed')).presenterId,null);
  a.sendJSON({type:'screen-start',requestId:'screen-0003'});await a.take(m=>m.type==='screen-accepted');
  a.sendJSON({type:'screen-stop',requestId:'screen-0001'});await a.take(m=>m.type==='screen-stopped');const d=await connect();assert.equal((await d.join(room)).presenterId,aid);
});
for(const requestId of ['',true,-1,null,{},'x','a'.repeat(65)]) test(`invalid screen request ${JSON.stringify(requestId)}`,async t=>{const {connect}=await setup(t);const a=await connect();await a.join();a.sendJSON({type:'screen-start',requestId});assert.equal((await a.take(m=>m.type==='error')).code,'BAD_SCREEN_REQUEST');});
test('screen request requires join; simultaneous claims have one winner; owner disconnect clears',async t=>{
 const {connect,rooms}=await setup(t);const a=await connect(),b=await connect();a.sendJSON({type:'screen-start',requestId:'screen-0001'});assert.equal((await a.take()).code,'NOT_JOINED');const room=randomUUID();await a.join(room);await b.join(room);for(const [i,c] of [a,b].entries())c.sendJSON({type:'screen-start',requestId:`screen-000${i}`});const results=await Promise.all([a,b].map(c=>c.take(m=>m.type==='screen-accepted'||m.type==='error')));assert.equal(results.filter(m=>m.type==='screen-accepted').length,1);const winner=results[0].type==='screen-accepted'?a:b;const other=winner===a?b:a;await other.take(m=>m.type==='screen-changed'&&m.presenterId);winner.close();assert.equal((await other.take(m=>m.type==='screen-changed')).presenterId,null);assert.equal(rooms.get(room).presentation,null);
});
test('same browser takeover clears presentation; nonowner departure preserves it',async t=>{const {connect,browser,rooms}=await setup(t);const cookie=await browser();const a=await connect(cookie),b=await connect();const room=randomUUID();await a.join(room);await b.join(room);a.sendJSON({type:'screen-start',requestId:'screen-0001'});await a.take(m=>m.type==='screen-accepted');b.close();await a.take(m=>m.type==='peer-left');assert.ok(rooms.get(room).presentation);const replacement=await connect(cookie);assert.equal((await replacement.join(room)).presenterId,null);assert.equal(rooms.get(room).presentation,null);});

test('screen media section is relayed with SDP and malformed metadata stripped',async t=>{const {connect}=await setup(t);const a=await connect(),b=await connect();const room=randomUUID();await a.join(room);const bid=(await b.join(room)).id;const description={type:'offer',sdp:'v=0\r\n'};a.sendJSON({type:'signal',to:bid,data:{description,screenMid:'5'}});assert.equal((await b.take(m=>m.type==='signal')).data.screenMid,'5');for(const screenMid of [true,-1,{},'a'.repeat(33),'../5']){a.sendJSON({type:'signal',to:bid,data:{description,screenMid}});assert.equal((await b.take(m=>m.type==='signal')).data.screenMid,undefined);}});

test('voice activity reaches peers, late join gets active speaker, mute clears it',async t=>{const {connect}=await setup(t);const room=randomUUID(),a=await connect(),b=await connect();const aid=(await a.join(room)).id;await b.join(room);a.sendJSON({type:'voice',speaking:true});const muted=await connect();assert.equal((await muted.join(room)).peers.find(p=>p.id===aid).speaking,false);a.sendJSON({type:'state',audio:true,video:false,hand:false});await b.take(m=>m.type==='peer-state');a.sendJSON({type:'voice',speaking:true});assert.deepEqual(await b.take(m=>m.type==='peer-speaking'),{type:'peer-speaking',id:aid,speaking:true});const late=await connect();assert.equal((await late.join(room)).peers.find(p=>p.id===aid).speaking,true);a.sendJSON({type:'state',audio:false,video:false,hand:false});assert.equal((await b.take(m=>m.type==='peer-state')).peer.speaking,false);});
for(const speaking of [null,'true',1,-1,{},[]])test(`invalid voice value ${JSON.stringify(speaking)} rejected`,async t=>{const {connect}=await setup(t);const a=await connect();await a.join();a.sendJSON({type:'voice',speaking});assert.equal((await a.take(m=>m.type==='error')).code,'BAD_VOICE');});
test('voice change is deduplicated, other rooms isolated and takeover resets activity',async t=>{const {connect,browser}=await setup(t);const cookie=await browser();const a=await connect(cookie),b=await connect(),other=await connect();const room=randomUUID();const aid=(await a.join(room)).id;await b.join(room);await other.join();let voices=0,leaks=0;b.on('message',data=>{if(JSON.parse(data).type==='peer-speaking')voices++;});other.on('message',data=>{if(JSON.parse(data).type==='peer-speaking')leaks++;});a.sendJSON({type:'state',audio:true,video:false,hand:false});await b.take(m=>m.type==='peer-state');a.sendJSON({type:'voice',speaking:true});await b.take(m=>m.type==='peer-speaking');a.sendJSON({type:'voice',speaking:true});a.sendJSON({type:'chat',text:'voice test barrier'});await b.take(m=>m.type==='chat');assert.equal(voices,1);assert.equal(leaks,0);const replacement=await connect(cookie);await replacement.join(room);const moved=await b.take(m=>m.type==='peer-reconnected');assert.equal(moved.peer.id,aid);assert.equal(moved.peer.speaking,false);});
