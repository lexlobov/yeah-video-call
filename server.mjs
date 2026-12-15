import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { randomUUID, randomBytes, createHash, createHmac } from 'node:crypto';
import { WebSocketServer, WebSocket } from 'ws';

const PUBLIC = new URL('./public/', import.meta.url);
const MAX = 10;
const validRoom = value => typeof value === 'string' && /^[a-z0-9-]{8,64}$/.test(value);
const clean = value => typeof value === 'string' ? value.trim() : '';
const invalidControls = value => /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(value);
const COOKIE = 'yeah_browser';
function browserToken(req) {
  const values = (req.headers.cookie || '').split(';').map(s => s.trim()).filter(s => s.startsWith(`${COOKIE}=`));
  if (values.length !== 1) return null;
  const value = values[0].slice(COOKIE.length + 1);
  return /^[A-Za-z0-9_-]{43}$/.test(value) ? value : null;
}
const participantId = (token, room) => createHash('sha256').update(`yeah-participant\0${room}\0${token}`).digest('hex');

export function createApp({ iceServers = [], turnSecret = '', turnUrls = [], allowedOrigin = '' } = {}) {
  const rooms = new Map();
  const send = (ws, data) => { if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(data)); };
  const error = (ws, code, message) => send(ws, { type: 'error', code, message });
  const broadcast = (room, data, except) => { for (const p of room.values()) if (p !== except) send(p, data); };
  const info = p => ({ id: p.id, name: p.userName, audio: p.audio, video: p.video, hand: p.hand, speaking: p.audio && p.speaking === true });
  const clearPresentation = (room, id) => {
    if (room.presentation?.ownerId !== id) return;
    room.presentation = null;
    broadcast(room, { type: 'screen-changed', presenterId: null });
  };
  const server = http.createServer(async (req, res) => {
    const path = new URL(req.url, 'http://localhost').pathname;
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Permissions-Policy', 'camera=(self), microphone=(self), display-capture=(self), speaker-selection=(self)');
    res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; media-src 'self' blob:; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'");
    if (path === '/session') {
      res.setHeader('Cache-Control', 'no-store'); res.setHeader('Content-Type', 'application/json');
      if (req.method === 'POST') {
        const expected = allowedOrigin || `${req.socket.encrypted ? 'https' : 'http'}://${req.headers.host}`;
        if (req.headers.origin !== expected) { res.writeHead(403).end('{"error":"BAD_ORIGIN"}'); return; }
        if (!browserToken(req)) {
          const secure = expected.startsWith('https:') ? '; Secure' : '';
          res.setHeader('Set-Cookie', `${COOKIE}=${randomBytes(32).toString('base64url')}; Path=/; Max-Age=31536000; HttpOnly; SameSite=Strict${secure}`);
        }
        res.end('{"ok":true}'); return;
      }
      if (req.method === 'GET') {
        if (!browserToken(req)) res.writeHead(401).end('{"error":"COOKIE_REQUIRED"}');
        else res.end('{"ok":true}');
        return;
      }
      res.writeHead(405).end('{"error":"METHOD_NOT_ALLOWED"}'); return;
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405).end(); return; }
    if (path === '/health') { res.setHeader('Content-Type', 'application/json'); res.end('{"ok":true}'); return; }
    const files = { '/audio-level.js': ['audio-level.js', 'text/javascript; charset=utf-8'], '/room-resume.js': ['room-resume.js', 'text/javascript; charset=utf-8'], '/browser-session.js': ['browser-session.js', 'text/javascript; charset=utf-8'], '/media-controller.js': ['media-controller.js', 'text/javascript; charset=utf-8'], '/': ['index.html', 'text/html; charset=utf-8'], '/app.js': ['app.js', 'text/javascript; charset=utf-8'], '/style.css': ['style.css', 'text/css; charset=utf-8'], '/icon.svg': ['icon.svg', 'image/svg+xml'] };
    files['/remote-audio.js'] = ['remote-audio.js', 'text/javascript; charset=utf-8'];
    files['/screen-share.js'] = ['screen-share.js', 'text/javascript; charset=utf-8'];
    const file = files[path];
    if (!file) { res.writeHead(404).end('Not found'); return; }
    try { const data = await readFile(new URL(file[0], PUBLIC)); res.setHeader('Content-Type', file[1]); res.setHeader('Cache-Control', 'no-store'); res.end(data); }
    catch { res.writeHead(500).end('Server error'); }
  });
  const wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });
  server.on('upgrade', (req, socket, head) => {
    const expected = allowedOrigin || `${socket.encrypted ? 'https' : 'http'}://${req.headers.host}`;
    if (req.url !== '/ws' || req.headers.origin !== expected) { socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n'); return; }
    const token = browserToken(req);
    if (!token) { socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n'); return; }
    wss.handleUpgrade(req, socket, head, ws => { ws.browserToken = token; wss.emit('connection', ws); });
  });
  wss.on('connection', ws => {
    ws.id = randomUUID(); ws.alive = true; ws.bucket = 120; ws.lastRefill = Date.now();
    const joinTimer = setTimeout(() => { if (!ws.roomId) ws.close(1008, 'Join timeout'); }, 15000);
    joinTimer.unref();
    ws.on('pong', () => { ws.alive = true; });
    ws.on('error', () => {});
    ws.on('message', (raw, binary) => {
      if (ws.superseded || (ws.roomId && rooms.get(ws.roomId)?.get(ws.id) !== ws)) return;
      const now = Date.now(); ws.bucket = Math.min(120, ws.bucket + (now - ws.lastRefill) / 50); ws.lastRefill = now;
      if (ws.bucket < 1) { error(ws, 'RATE_LIMIT', 'Слишком много действий. Подождите немного.'); return; }
      ws.bucket--;
      let m; try { if (binary) throw Error(); m = JSON.parse(raw); if (!m || typeof m !== 'object' || Array.isArray(m)) throw Error(); }
      catch { error(ws, 'BAD_MESSAGE', 'Некорректный формат сообщения.'); return; }
      if (m.type === 'join') {
        if (ws.roomId) { error(ws, 'ALREADY_JOINED', 'Вы уже в комнате.'); return; }
        const name = clean(m.name);
        if (!validRoom(m.room) || !name || name.length > 40 || /[\r\n]/.test(name) || invalidControls(name) || typeof m.audio !== 'boolean' || typeof m.video !== 'boolean') { error(ws, 'BAD_JOIN', 'Проверьте имя (до 40 символов) и ссылку на комнату.'); return; }
        const room = rooms.get(m.room) || new Map();
        const id = participantId(ws.browserToken, m.room);
        const previous = room.get(id);
        if (room.size >= MAX && !previous) { error(ws, 'ROOM_FULL', 'В комнате уже 10 участников. Попробуйте позже.'); return; }
        ws.id = id; ws.roomId = m.room; ws.userName = name; ws.audio = m.audio; ws.video = m.video;
        ws.speaking = false; ws.hand = previous?.hand || false; ws.lastChat = previous?.lastChat || 0;
        clearTimeout(joinTimer);
        const peers = [...room.values()].filter(p => p !== previous).map(info);
        room.set(ws.id, ws); rooms.set(m.room, room);
        if (previous) {
          clearPresentation(room, ws.id);
          previous.superseded = true;
          send(previous, { type: 'session-replaced', message: 'Вы продолжили встречу в другой вкладке или окне. Эта вкладка отключена от звонка.' });
          previous.close(4001, 'Session moved to another tab');
        }
        const sessionIce = [...iceServers];
        if (turnSecret && turnUrls.length) {
          const username = `${Math.floor(Date.now() / 1000) + 43200}:${ws.id}`;
          sessionIce.push({ urls: turnUrls, username, credential: createHmac('sha1', turnSecret).update(username).digest('base64') });
        }
        send(ws, { type: 'joined', id: ws.id, peers, maxParticipants: MAX, hand: ws.hand, iceServers: sessionIce, presenterId: room.presentation?.ownerId || null });
        broadcast(room, { type: previous ? 'peer-reconnected' : 'peer-joined', peer: info(ws) }, ws); return;
      }
      if (!ws.roomId) { error(ws, 'NOT_JOINED', 'Сначала подключитесь к комнате.'); return; }
      const room = rooms.get(ws.roomId);
      if (m.type === 'screen-start' || m.type === 'screen-stop') {
        const requestId = m.requestId;
        if (typeof requestId !== 'string' || !/^[a-zA-Z0-9-]{8,64}$/.test(requestId)) { error(ws, 'BAD_SCREEN_REQUEST', 'Некорректный запрос демонстрации экрана.'); return; }
        const fail = (code, message) => send(ws, { type: 'error', code, message, requestId });
        if (m.type === 'screen-start') {
          if (room.presentation && (room.presentation.ownerId !== ws.id || room.presentation.requestId !== requestId)) { fail('SCREEN_BUSY', 'Другой участник уже показывает экран. Дождитесь окончания показа.'); return; }
          room.presentation = { ownerId: ws.id, requestId };
          send(ws, { type: 'screen-accepted', requestId });
          broadcast(room, { type: 'screen-changed', presenterId: ws.id });
        } else {
          if (room.presentation && room.presentation.ownerId !== ws.id) { fail('NOT_SCREEN_OWNER', 'Остановить показ может только его участник.'); return; }
          if (room.presentation?.requestId === requestId) clearPresentation(room, ws.id);
          send(ws, { type: 'screen-stopped', requestId });
        }
      } else if (m.type === 'chat') {
        const text = clean(m.text);
        if (!text || text.length > 2000 || invalidControls(text)) { error(ws, 'BAD_CHAT', 'Сообщение должно содержать от 1 до 2000 символов.'); return; }
        if (now - (ws.lastChat || 0) < 250) { error(ws, 'RATE_LIMIT', 'Отправляйте сообщения чуть медленнее.'); return; }
        ws.lastChat = now;
        broadcast(room, { type: 'chat', id: randomUUID(), from: ws.id, name: ws.userName, text, at: now });
      } else if (m.type === 'signal') {
        const target = room.get(m.to);
        if (!target || target === ws) { error(ws, 'NO_PEER', 'Участник уже вышел из комнаты.'); return; }
        const data = m.data;
        const description = data?.description;
        const candidate = data?.candidate;
        const validDescription = description && ['offer', 'answer'].includes(description.type) && typeof description.sdp === 'string' && description.sdp.length <= 50000;
        const validCandidate = candidate && typeof candidate.candidate === 'string' && candidate.candidate.length <= 4000;
        if (!validDescription && !validCandidate) { error(ws, 'BAD_SIGNAL', 'Некорректные данные подключения.'); return; }
        send(target, { type: 'signal', from: ws.id, data: validDescription ? { description, ...(typeof data.screenMid === 'string' && /^[a-zA-Z0-9_-]{1,32}$/.test(data.screenMid) ? { screenMid: data.screenMid } : {}) } : { candidate } });
      } else if (m.type === 'voice') {
        if (typeof m.speaking !== 'boolean') { error(ws, 'BAD_VOICE', 'Некорректное состояние активности микрофона.'); return; }
        const speaking = ws.audio && m.speaking;
        if (speaking !== ws.speaking) { ws.speaking = speaking; broadcast(room, { type: 'peer-speaking', id: ws.id, speaking }, ws); }
      } else if (m.type === 'state') {
        if (typeof m.audio !== 'boolean' || typeof m.video !== 'boolean' || typeof m.hand !== 'boolean') { error(ws, 'BAD_STATE', 'Некорректное состояние устройств.'); return; }
        ws.audio = m.audio; ws.video = m.video; ws.hand = m.hand; if (!ws.audio) ws.speaking = false;
        broadcast(room, { type: 'peer-state', peer: info(ws) }, ws);
      } else error(ws, 'UNKNOWN_TYPE', 'Неизвестное действие.');
    });
    ws.on('close', () => {
      clearTimeout(joinTimer);
      const room = rooms.get(ws.roomId);
      if (!room || room.get(ws.id) !== ws) return;
      clearPresentation(room, ws.id);
      room.delete(ws.id); broadcast(room, { type: 'peer-left', id: ws.id });
      if (!room.size) rooms.delete(ws.roomId);
    });
  });
  const heartbeat = setInterval(() => { for (const ws of wss.clients) { if (!ws.alive) { ws.terminate(); continue; } ws.alive = false; ws.ping(); } }, 15000);
  heartbeat.unref();
  const close = async () => { clearInterval(heartbeat); for (const ws of wss.clients) ws.terminate(); await new Promise(resolve => wss.close(resolve)); await new Promise(resolve => server.close(resolve)); };
  return { server, rooms, close };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  try { process.loadEnvFile(); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  let iceServers;
  try { iceServers = JSON.parse(process.env.ICE_SERVERS_JSON || '[{"urls":"stun:stun.l.google.com:19302"}]'); if (!Array.isArray(iceServers)) throw Error(); }
  catch { console.error('ICE_SERVERS_JSON must be a JSON array'); process.exit(1); }
  const turnUrls = (process.env.TURN_URLS || '').split(',').map(s => s.trim()).filter(Boolean);
  if (turnUrls.some(s => !/^turns?:/.test(s)) || (turnUrls.length && !process.env.TURN_SHARED_SECRET)) { console.error('TURN_URLS requires valid TURN URLs and TURN_SHARED_SECRET'); process.exit(1); }
  const app = createApp({ iceServers, allowedOrigin: process.env.PUBLIC_ORIGIN || '', turnSecret: process.env.TURN_SHARED_SECRET || '', turnUrls });
  const port = Number(process.env.PORT || 3000);
  if (!Number.isInteger(port) || port < 0 || port > 65535) { console.error('Invalid PORT'); process.exit(1); }
  app.server.listen(port, process.env.HOST || '127.0.0.1', () => console.log(`Yeah Call: http://${process.env.HOST || '127.0.0.1'}:${app.server.address().port}`));
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, async () => { await app.close(); process.exit(0); });
}
