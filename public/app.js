import { RemoteAudio, audioSnapshot, audioDelta } from './remote-audio.js';
import { ScreenShareController } from './screen-share.js';
import { AudioLevelMonitor, SpeakingIndicator } from './audio-level.js';
import { readRoomResume, saveRoomResume, clearRoomResume, validDisplayName } from './room-resume.js';
import { ensureBrowserSession } from './browser-session.js';
import { MediaController } from './media-controller.js';
const $ = id => document.getElementById(id);
const icon = name => { const s = document.createElementNS('http://www.w3.org/2000/svg', 'svg'); const u = document.createElementNS(s.namespaceURI, 'use'); u.setAttribute('href', `#i-${name}`); s.append(u); return s; };
const initials = name => Array.from(name.trim().split(/\s+/).map(s => Array.from(s)[0]).slice(0, 2).join('')).join('').toUpperCase();
const state = { joined: false, joining: false, preparing: false, id: '', room: '', name: '', audio: true, video: true, hand: false, speaking: false, stream: new MediaStream(), ws: null, peers: new Map(), iceServers: [], started: 0, timer: null, unread: 0, tab: 'chat', panel: innerWidth > 800 };
const mediaBusy = new Set();
state.presenterId = null;
const screenRequests = new Map();
const screen = new ScreenShareController({
  capture: navigator.mediaDevices?.getDisplayMedia ? () => navigator.mediaDevices.getDisplayMedia({ video: { width: { ideal: 1920 }, height: { ideal: 1080 }, frameRate: { ideal: 15, max: 15 } }, audio: false }) : null,
  joined: () => state.joined,
  senders: () => [...state.peers.values()].map(p => p.senders.screen),
  claim: requestId => new Promise((resolve, reject) => {
    const timer = setTimeout(() => { screenRequests.delete(requestId); reject(new Error('Сервер не подтвердил показ. Попробуйте ещё раз.')); }, 6000);
    screenRequests.set(requestId, { resolve, reject, timer }); send({ type: 'screen-start', requestId });
  }),
  release: requestId => { if (requestId) send({ type: 'screen-stop', requestId }); },
  changed: () => renderScreen(),
});
function renderScreen() {
  const own = state.presenterId === state.id && !!state.id;
  const active = state.joined && !!state.presenterId && (!own || ['starting', 'sharing'].includes(screen.phase));
  document.querySelector('.stage').classList.toggle('presenting', active);
  $('screen-stage').hidden = !active;
  const peer = state.peers.get(state.presenterId);
  const stream = active ? (own ? screen.stream : peer?.screenStream) : null;
  const video = $('screen-video');
  if (video.srcObject !== stream) { video.srcObject = stream || null; if (stream) void video.play().catch(() => {}); }
  $('screen-title').textContent = own ? 'Вы показываете экран' : `${peer?.info.name || 'Участник'} показывает экран`;
  $('screen-waiting').hidden = !!stream?.getVideoTracks().some(t => t.readyState === 'live' && !t.muted);
  $('stop-screen').hidden = !own;
  const sharing = screen.phase !== 'idle';
  $('share-screen').setAttribute('aria-pressed', String(sharing));
  $('share-screen').setAttribute('aria-label', sharing ? 'Остановить демонстрацию экрана' : 'Показать экран');
  $('share-screen').querySelector('small').textContent = sharing ? 'Остановить' : 'Экран';
  $('share-screen').disabled = screen.phase === 'stopping' || (!sharing && !!state.presenterId && !own);
  $('share-screen').title = !sharing && state.presenterId && !own ? 'Другой участник показывает экран' : 'Демонстрация экрана';
  $('alone').hidden = active || state.peers.size > 0;
}
async function toggleScreen() {
  if (!state.joined) return;
  if (screen.phase !== 'idle') { await screen.stop(); return; }
  try { await screen.start(); }
  catch (e) {
    if (!state.joined) return;
    const message = ['NotAllowedError', 'AbortError'].includes(e.name) ? 'Показ не начат. Выберите экран или окно и разрешите демонстрацию.' : e.name === 'NotReadableError' ? 'Не удалось захватить экран. Проверьте разрешение на запись экрана в настройках системы.' : e.message || 'Не удалось начать демонстрацию экрана.';
    toast(message);
  }
}

const outputProbe = new Audio();
const media = new MediaController({
  devices: navigator.mediaDevices, stream: state.stream,
  senders: kind => [...state.peers.values()].map(p => p.senders[kind]),
  outputs: () => [outputProbe, ...document.querySelectorAll('.tile:not(.self) audio')],
  outputSupported: typeof outputProbe.setSinkId === 'function',
  changed: () => {
    state.audio = media.enabled('audio'); state.video = media.enabled('video');
    syncButtons(); updateDeviceSelectors();
    if (state.preparing) updatePreview();
    if (state.joined) { shareState(); startMeter(); }
  },
  ended: kind => { toast(`${kind === 'audio' ? 'Микрофон отключён' : 'Камера отключена'}. Выберите другое устройство и включите его.`); void refreshDevices(); },
});
const levelMonitor = new AudioLevelMonitor({ update: renderMicLevel });
const speakingMonitor = new SpeakingIndicator({ changed: active => {
  state.speaking = active;
  document.querySelector('.tile.self')?.classList.toggle('speaking', active && state.audio);
  if (state.joined) send({ type: 'voice', speaking: active });
} });
let deviceList = [], speakerContext, speakerTimer, refreshSerial = 0;

function clearDeviceErrors() { $('prepare-error').textContent = ''; $('audio-menu-error').textContent = ''; }
function reportDeviceError(error, kind) {
  const message = kind === 'output'
    ? error.name === 'NotSupportedError' ? 'Выбор динамиков недоступен в этом браузере. Используйте настройки звука системы.' : 'Не удалось переключить динамики. Проверьте доступ и подключение устройства; прежний выход сохранён.'
    : mediaError(error, kind);
  if (state.preparing) $('prepare-error').textContent = message;
  else if (!$('audio-menu').hidden) $('audio-menu-error').textContent = message;
  toast(message);
}
function updateBusy() {
  $('pending-device-request').hidden = !state.preparing || !mediaBusy.size;
  for (const [kind, ids] of [['audio', ['mic', 'prepare-mic', 'prepare-microphone', 'call-microphone']], ['video', ['camera', 'prepare-camera', 'prepare-camera-source']]])
    for (const id of ids) $(id).disabled = mediaBusy.has(kind) || state.joining;
  $('prepare-join').disabled = !!mediaBusy.size || state.joining;
}
function fillDevices(id, kind, selected) {
  const select = $(id); select.replaceChildren();
  const defaults = deviceList.find(d => d.kind === kind && d.deviceId === 'default');
  select.add(new Option(defaults?.label || (kind === 'audiooutput' ? 'Системное устройство' : 'По умолчанию'), ''));
  let index = 0;
  for (const d of deviceList.filter(d => d.kind === kind && d.deviceId && d.deviceId !== 'default')) {
    index++; select.add(new Option(d.label || `${kind === 'audioinput' ? 'Микрофон' : kind === 'videoinput' ? 'Камера' : 'Динамики'} ${index}`, d.deviceId));
  }
  select.value = selected;
  if (select.selectedIndex < 0) select.value = '';
}
function updateDeviceSelectors() {
  for (const id of ['prepare-microphone', 'call-microphone']) fillDevices(id, 'audioinput', media.inputs.audio);
  fillDevices('prepare-camera-source', 'videoinput', media.inputs.video);
  for (const id of ['prepare-speaker', 'call-speaker']) { fillDevices(id, 'audiooutput', media.output); $(id).disabled = !media.outputSupported; }
  const hint = media.outputSupported ? 'Выберите наушники или динамики для звука встречи.' : 'Выбор выхода не поддерживается браузером. Используется устройство из настроек системы.';
  $('prepare-output-hint').dataset.supported = String(media.outputSupported); $('prepare-output-hint').textContent = hint; $('call-output-hint').textContent = hint;
  $('choose-speaker').hidden = !media.outputSupported || typeof navigator.mediaDevices?.selectAudioOutput !== 'function';
  $('device-list-hint').textContent = deviceList.some(d => d.label) ? 'Устройства обновляются автоматически при подключении и отключении.' : 'Чтобы увидеть названия устройств, разрешите доступ, включив микрофон или камеру.';
  $('call-mic-hint').textContent = state.audio ? 'Микрофон переключится без выхода из встречи.' : 'Выбор устройства не включает выключенный микрофон.';
}
async function refreshDevices() {
  const serial = ++refreshSerial;
  try {
    const devices = await media.enumerate();
    if (serial !== refreshSerial) return;
    deviceList = devices;
    for (const kind of ['audio', 'video']) {
      const selected = media.inputs[kind];
      if (selected && !deviceList.some(d => d.kind === (kind === 'audio' ? 'audioinput' : 'videoinput') && d.deviceId === selected)) {
        if (media.enabled(kind)) await media.setEnabled(kind, false);
        media.inputs[kind] = ''; toast('Выбранное устройство отключено. Выберите доступное устройство.');
      }
    }
    if (media.output && !deviceList.some(d => d.kind === 'audiooutput' && d.deviceId === media.output)) { await media.selectOutput(''); toast('Динамики отключены. Звук направлен на системное устройство.'); }
    updateDeviceSelectors();
  } catch { $('device-list-hint').textContent = 'Не удалось получить список устройств. Проверьте разрешения браузера и нажмите «Обновить устройства».'; }
}
function renderMicLevel({ level, status }) {
  speakingMonitor.update(level, status, state.audio && (state.preparing || state.joined));
  const value = Math.round(level * 100);
  $('mic-level-fill').style.transform = `scaleX(${level})`;
  $('call-level-fill').style.transform = `scaleX(${level})`;
  $('mic').style.setProperty('--mic-level', level.toFixed(3));
  $('mic').dataset.levelState = status;
  $('call-mic-bars').hidden = !state.audio || ['off', 'unavailable'].includes(status);
  const labels = { off: 'Микрофон выключен', signal: 'Есть сигнал', silent: 'Нет сигнала', suspended: 'Индикатор приостановлен', unavailable: 'Индикатор недоступен' };
  const text = labels[status] || labels.off;
  if ($('call-level-status').textContent !== text) $('call-level-status').textContent = text;
  $('call-level-meter').setAttribute('aria-valuenow', String(value));
  $('call-level-meter').setAttribute('aria-valuetext', `${text}, ${value}%`);
  $('resume-mic-meter').hidden = status !== 'suspended';
  $('mic').title = state.audio ? `Микрофон включён. ${text}` : text;
  if (state.preparing && state.audio) {
    $('mic-level-label').textContent = status === 'unavailable' ? 'Индикатор уровня недоступен в этом браузере.' : status === 'suspended' ? 'Браузер приостановил индикатор звука.' : 'Скажите пару слов — индикатор покажет уровень звука.';
  }
}
function stopMeter() { levelMonitor.stop(); }
function startMeter() {
  const track = media.track('audio');
  if (!state.audio || !(state.preparing || state.joined)) { stopMeter(); return; }
  levelMonitor.start(track);
}
function updatePreview() {
  const video = $('preview-video'); video.srcObject = state.stream; video.hidden = !state.video;
  $('preview-placeholder').hidden = state.video; $('preview-caption').textContent = 'Камера выключена';
  $('preview-name').textContent = state.name ? `${state.name} (вы)` : 'Вы'; $('preview-avatar').textContent = initials(state.name) || 'Я';
  $('prepare-mic-state').textContent = state.audio ? 'Включён' : 'Выключен';
  $('mic-level-label').textContent = state.audio ? 'Скажите пару слов — индикатор покажет уровень звука.' : 'Включите микрофон, чтобы проверить уровень звука.';
  if (state.video) void video.play().catch(() => {});
  startMeter();
}
async function prepareMeeting(event) {
  event?.preventDefault(); if (state.preparing || state.joined || state.joining) return;
  if (mediaBusy.size) { $('join-error').textContent = 'Завершите запрос доступа к устройству в браузере, затем повторите попытку.'; return; }
  const name = $('name').value.trim();
  if (!validDisplayName(name)) { $('join-error').textContent = 'Введите имя от 1 до 40 символов.'; $('name').focus(); return; }
  if (new URL(location.href).searchParams.has('room') && !roomFromUrl()) { $('join-error').textContent = 'Ссылка на комнату некорректна. Вернитесь на главную и создайте встречу.'; return; }
  const desired = { audio: state.audio, video: state.video };
  state.name = name; $('prepare-name').value = name; state.room = roomFromUrl() || crypto.randomUUID(); state.preparing = true;
  const preparationEpoch = media.epoch;
  state.audio = media.enabled('audio'); state.video = media.enabled('video');
  $('lobby').hidden = true; $('preparation').hidden = false; clearDeviceErrors(); syncButtons(); updatePreview();
  $('prepare-title').focus();
  for (const kind of ['audio', 'video']) if (desired[kind]) {
    mediaBusy.add(kind); updateBusy();
    try { await media.setEnabled(kind, true); } catch (e) { if (preparationEpoch === media.epoch) reportDeviceError(e, kind); }
    finally { if (preparationEpoch === media.epoch) mediaBusy.delete(kind); updateBusy(); }
    if (!state.preparing || preparationEpoch !== media.epoch) return;
  }
  await refreshDevices();
}
async function selectInput(kind, select) {
  if (mediaBusy.has(kind)) return;
  const epoch = media.epoch;
  mediaBusy.add(kind); updateBusy();
  try { await media.selectInput(kind, select.value); clearDeviceErrors(); await refreshDevices(); }
  catch (e) { if (epoch === media.epoch) reportDeviceError(e, kind); updateDeviceSelectors(); }
  finally { if (epoch === media.epoch) mediaBusy.delete(kind); updateBusy(); }
}
async function selectOutput(id) {
  for (const key of ['prepare-speaker', 'call-speaker']) $(key).disabled = true;
  try { await media.selectOutput(id); clearDeviceErrors(); }
  catch (e) { reportDeviceError(e, 'output'); }
  finally { updateDeviceSelectors(); }
}
function closeAudioMenu(focus = true) { $('audio-menu').hidden = true; $('audio-menu-toggle').setAttribute('aria-expanded', 'false'); if (focus && state.joined) $('audio-menu-toggle').focus(); }
function stopSpeakerTest() {
  clearTimeout(speakerTimer); outputProbe.pause(); outputProbe.srcObject = null;
  if (speakerContext) void speakerContext.close().catch(() => {}); speakerContext = null;
  $('test-speaker').disabled = false;
}
async function testSpeaker() {
  stopSpeakerTest(); $('test-speaker').disabled = true;
  try {
    const Context = window.AudioContext || window.webkitAudioContext;
    if (!Context) throw Object.assign(new Error(), { name: 'NotSupportedError' });
    const context = new Context(); speakerContext = context;
    const destination = context.createMediaStreamDestination(); const tone = context.createOscillator(); const gain = context.createGain();
    tone.frequency.value = 440; gain.gain.setValueAtTime(0, context.currentTime); gain.gain.linearRampToValueAtTime(.15, context.currentTime + .03); gain.gain.linearRampToValueAtTime(0, context.currentTime + .45);
    tone.connect(gain).connect(destination); outputProbe.srcObject = destination.stream;
    await media.applyOutput(outputProbe); await context.resume(); await outputProbe.play(); tone.start(); tone.stop(context.currentTime + .5);
    speakerTimer = setTimeout(stopSpeakerTest, 650);
  } catch (e) { stopSpeakerTest(); reportDeviceError(e, 'output'); }
}
let toastTimer;
function toast(text) { $('toast').textContent = text; $('toast').hidden = false; clearTimeout(toastTimer); toastTimer = setTimeout(() => { $('toast').hidden = true; }, 5000); }
function roomFromUrl(value = location.href) { try { const u = new URL(value); if (u.origin !== location.origin) return ''; const r = u.searchParams.get('room'); return r && /^[a-z0-9-]{8,64}$/.test(r) ? r : ''; } catch { return ''; } }
function lobbyText() { const incoming = roomFromUrl(); $('join').querySelector('span').textContent = 'Продолжить'; $('join-title').textContent = incoming ? 'Вас ждут на встрече' : 'Давайте встретимся'; $('join-subtitle').textContent = incoming ? 'Представьтесь и присоединяйтесь к разговору.' : 'Одна ссылка — и все на месте.'; }
function showPanel(open = state.panel, tab = state.tab) { state.panel = open; state.tab = tab; $('sidebar').hidden = !open; $('chat-panel').hidden = tab !== 'chat'; $('people-panel').hidden = tab !== 'people'; $('chat-tab').classList.toggle('active', tab === 'chat'); $('people-tab').classList.toggle('active', tab === 'people'); $('chat-tab').setAttribute('aria-pressed', String(tab === 'chat')); $('people-tab').setAttribute('aria-pressed', String(tab === 'people')); $('toggle-chat').setAttribute('aria-pressed', String(open)); if (open && tab === 'chat') { state.unread = 0; $('unread').hidden = true; scrollChat(); } }
function syncButtons() {
  for (const kind of ['audio', 'video']) { const on = state[kind]; const camera = kind === 'video'; const label = camera ? 'камеру' : 'микрофон'; const btn = $(camera ? 'camera' : 'mic'); const prepare = $(camera ? 'prepare-camera' : 'prepare-mic'); prepare.setAttribute('aria-pressed', String(on)); prepare.setAttribute('aria-label', `${on ? 'Выключить' : 'Включить'} ${label}`); prepare.querySelector('span').textContent = camera ? `Камера ${on ? 'включена' : 'выключена'}` : `Микрофон ${on ? 'включён' : 'выключен'}`; btn.setAttribute('aria-pressed', String(on)); btn.setAttribute('aria-label', `${on ? 'Выключить' : 'Включить'} ${label}`); const lobby = $(camera ? 'lobby-camera' : 'lobby-mic'); lobby.setAttribute('aria-pressed', String(on)); lobby.querySelector('span').textContent = camera ? `Камера ${on ? 'включена' : 'выключена'}` : `Микрофон ${on ? 'включён' : 'выключен'}`; }
  $('hand').setAttribute('aria-pressed', String(state.hand)); $('hand').setAttribute('aria-label', state.hand ? 'Опустить руку' : 'Поднять руку'); $('hand').querySelector('small').textContent = state.hand ? 'Опустить руку' : 'Поднять руку';
}
function send(message) { if (state.ws?.readyState === WebSocket.OPEN) state.ws.send(JSON.stringify(message)); }
function shareState() { if (state.joined) { send({ type: 'state', audio: state.audio, video: state.video, hand: state.hand }); renderSelf(); renderPeople(); } syncButtons(); }
function userInfo() { return { id: state.id, name: state.name, audio: state.audio, video: state.video, hand: state.hand, speaking: state.speaking }; }
function addTile(peer, self = false) {
  const tile = document.createElement('div'); tile.className = `tile${self ? ' self' : ''}`; tile.dataset.peer = peer.id;
  const avatar = document.createElement('div'); avatar.className = 'avatar'; avatar.textContent = initials(peer.name);
  const video = document.createElement('video'); video.autoplay = true; video.playsInline = true; video.muted = true;
  const label = document.createElement('div'); label.className = 'tile-name';
  const status = document.createElement('span'); status.className = 'tile-status'; status.textContent = self ? 'Вы' : 'Подключаемся…'; status.hidden = self;
  const hand = document.createElement('span'); hand.className = 'tile-hand'; hand.append(icon('hand')); hand.hidden = !peer.hand;
  tile.append(avatar, video, label, status, hand); $('tiles').append(tile);
  tile.addEventListener('click', () => { void video.play().catch(() => {}); if (!self) void state.peers.get(peer.id)?.playback.play(); });
  return tile;
}
function updateTile(tile, peer, self = false) { if (!tile) return; tile.classList.toggle('speaking', peer.audio && peer.speaking === true); const name = tile.querySelector('.tile-name'); name.replaceChildren(); if (!peer.audio) name.append(icon('mic')); const text = document.createElement('span'); text.className = 'tile-name-text'; text.textContent = `${peer.name}${self ? ' (вы)' : ''}`; name.append(text); tile.querySelector('.tile-hand').hidden = !peer.hand; tile.querySelector('video').style.opacity = peer.video ? '1' : '0'; tile.querySelector('.avatar').hidden = peer.video && !!tile.querySelector('video').srcObject?.getVideoTracks().length; }
function renderSelf() { let tile = document.querySelector('.tile.self'); if (!tile) tile = addTile(userInfo(), true); const v = tile.querySelector('video'); v.srcObject = state.stream; v.play().catch(() => {}); updateTile(tile, userInfo(), true); }
function renderPeople() { const all = [userInfo(), ...[...state.peers.values()].map(p => p.info)]; $('people-list').replaceChildren(); for (const p of all) { const row = document.createElement('div'); row.className = 'person-row'; const avatar = document.createElement('span'); avatar.className = 'mini-avatar'; avatar.textContent = initials(p.name); const name = document.createElement('span'); name.className = 'person-name'; name.textContent = `${p.name}${p.id === state.id ? ' (вы)' : ''}`; row.append(avatar, name); if (p.hand) row.append(icon('hand')); if (!p.audio) row.append(icon('mic')); $('people-list').append(row); } const n = all.length; $('participants-count').textContent = `${n} / 10 участников`; $('people-count').textContent = n; $('tiles').dataset.count = n; $('tiles').classList.toggle('many', n > 4); $('alone').hidden = n > 1; renderScreen(); }
function scrollChat() { requestAnimationFrame(() => { $('messages').scrollTop = $('messages').scrollHeight; }); }
function systemMessage(text) { const el = document.createElement('p'); el.className = 'system-message'; el.textContent = text; $('messages').append(el); scrollChat(); }
function receiveChat(m) { $('chat-empty').hidden = true; const el = document.createElement('article'); el.className = `message${m.from === state.id ? ' own' : ''}`; const meta = document.createElement('div'); meta.className = 'message-meta'; const author = document.createElement('strong'); author.textContent = m.from === state.id ? 'Вы' : m.name; const at = document.createElement('time'); at.dateTime = new Date(m.at).toISOString(); at.textContent = new Date(m.at).toLocaleTimeString('ru', { hour: '2-digit', minute: '2-digit' }); meta.append(author, at); const body = document.createElement('div'); body.className = 'message-body'; body.textContent = m.text; el.append(meta, body); $('messages').append(el); if ($('messages').children.length > 500) $('messages').children[1]?.remove(); if (!state.panel || state.tab !== 'chat') { state.unread++; $('unread').hidden = false; $('unread').textContent = state.unread; } scrollChat(); }

function createPeer(info) {
  if (state.peers.has(info.id)) return state.peers.get(info.id);
  const pc = new RTCPeerConnection({ iceServers: state.iceServers });
  const tile = addTile(info); const remoteStream = new MediaStream(); tile.querySelector('video').srcObject = remoteStream;
  const p = { pc, info, tile, remoteStream, screenStream: new MediaStream(), polite: state.id > info.id, makingOffer: false, ignoreOffer: false, candidates: [], queue: Promise.resolve(), senders: {} };
  const audio = document.createElement('audio'); audio.autoplay = true; audio.hidden = true; tile.append(audio);
  p.audioElement = audio;
  p.playback = new RemoteAudio(audio, { changed: () => renderPlayback(p) });
  state.peers.set(info.id, p);
  void media.applyOutput(audio).catch(e => reportDeviceError(e, 'output'));
  for (const kind of ['audio', 'video']) { const track = state.stream.getTracks().find(t => t.kind === kind); const transceiver = pc.addTransceiver(track || kind, { direction: 'sendrecv', streams: [state.stream], ...(kind === 'video' ? { sendEncodings: [{ maxBitrate: 280000, maxFramerate: 15, scaleResolutionDownBy: 1 }] } : {}) }); p.senders[kind] = transceiver.sender; }
  p.screenTransceiver = pc.addTransceiver((['starting', 'sharing'].includes(screen.phase) && screen.track) || 'video', { direction: 'sendrecv', ...(screen.stream ? { streams: [screen.stream] } : {}), sendEncodings: [{ maxBitrate: 1500000, maxFramerate: 15 }] });
  p.senders.screen = p.screenTransceiver.sender;
  pc.onicecandidate = ({ candidate }) => { if (candidate) send({ type: 'signal', to: info.id, data: { candidate: candidate.toJSON() } }); };
  pc.onnegotiationneeded = async () => { try { p.makingOffer = true; await pc.setLocalDescription(); send({ type: 'signal', to: info.id, data: { description: pc.localDescription.toJSON(), screenMid: p.screenTransceiver.mid } }); } catch (e) { if (pc.signalingState !== 'closed') connectionError(p); } finally { p.makingOffer = false; } };
  pc.ontrack = ({ track, transceiver }) => {
    if (track.kind === 'video' && p.remoteScreenMid != null && transceiver.mid === p.remoteScreenMid) {
      p.screenStream.addTrack(track);
      for (const event of ['mute', 'unmute', 'ended']) track.addEventListener(event, renderScreen);
      renderScreen(); return;
    } if (track.kind === 'audio') { p.playback.attach(track); return; } if (!remoteStream.getTracks().some(t => t.id === track.id)) remoteStream.addTrack(track); updateTile(tile, p.info); const v = tile.querySelector('video'); v.play().catch(() => {}); };
  pc.onconnectionstatechange = () => { const s = tile.querySelector('.tile-status'); if (pc.connectionState === 'connected') { renderPlayback(p); $('call-error').textContent = ''; } else if (pc.connectionState === 'failed') { s.hidden = false; s.textContent = 'Нет соединения'; connectionError(p); } else if (pc.connectionState === 'disconnected') { s.hidden = false; s.textContent = 'Восстанавливаем связь…'; } };
  pc.oniceconnectionstatechange = () => { if (pc.iceConnectionState === 'failed') pc.restartIce(); };
  updateTile(tile, info); renderPeople(); return p;
}

function renderPlayback(p) {
  const status = p.tile.querySelector('.tile-status');
  if (!['failed', 'disconnected', 'closed'].includes(p.pc.connectionState)) {
    const text = { blocked: 'Нажмите, чтобы включить звук', failed: 'Не удалось включить звук', waiting: 'Нажмите, чтобы повторить звук' }[p.playback?.state];
    if (text) { status.textContent = text; status.hidden = false; }
    else if (p.pc.connectionState === 'connected') status.hidden = true;
  }
  const blocked = [...state.peers.values()].some(peer => ['blocked', 'failed', 'waiting'].includes(peer.playback?.state));
  $('enable-call-audio').hidden = !state.joined || !blocked;
}
function enableCallAudio() {
  // Start all play() calls before awaiting any promise: important for Safari taps.
  const pending = [...state.peers.values()].map(p => p.playback.play());
  void Promise.all(pending);
}
async function checkCallAudio() {
  const epoch = media.epoch;
  if (!state.joined || $('check-call-audio').disabled) return;
  $('check-call-audio').disabled = true; $('audio-diagnostics').textContent = 'Говорите несколько секунд — проверяем передачу…';
  try {
    const peers = [...state.peers.values()];
    const before = await Promise.all(peers.map(async p => audioSnapshot(await p.pc.getStats())));
    await new Promise(resolve => setTimeout(resolve, 1500));
    if (!state.joined || epoch !== media.epoch) return;
    const lines = ['Микрофон: ' + $('call-level-status').textContent];
    if (!peers.length) lines.push('Для проверки передачи нужен второй участник.');
    for (const [i, p] of peers.entries()) {
      if (state.peers.get(p.info.id) !== p) continue;
      const delta = audioDelta(before[i], audioSnapshot(await p.pc.getStats()));
      const playback = { playing: p.audioElement.paused ? 'приостановлено' : 'запущено', blocked: 'браузер требует нажатия', failed: 'ошибка', waiting: 'нужно повторить запуск', starting: 'запускается', idle: 'аудиодорожка не получена' }[p.playback.state];
      lines.push(`${p.info.name}: отправлено ${delta.sent}, получено ${delta.received} аудиопакетов за 1,5 с.`, `Входящий уровень: ${delta.inputLevel === null ? 'не предоставлен браузером' : (delta.inputLevel * 100).toFixed(1) + '%'}. Воспроизведение: ${playback}.`);
    }
    lines.push('Наличие пакетов само по себе не подтверждает слышимость голоса.');
    if (state.joined && epoch === media.epoch) $('audio-diagnostics').textContent = lines.join('\n');
  } catch { if (state.joined && epoch === media.epoch) $('audio-diagnostics').textContent = 'Не удалось прочитать состояние звука. Повторите проверку.'; }
  finally { if (epoch === media.epoch) $('check-call-audio').disabled = false; }
}

function connectionError(p) { $('call-error').textContent = `Не удалось установить медиасвязь с участником «${p.info.name}». Попробуйте переподключиться. Чат доступен.`; }
async function handleSignal(p, data) { const { pc } = p; try { if (data.description) { const description = data.description; const collision = description.type === 'offer' && (p.makingOffer || pc.signalingState !== 'stable'); p.ignoreOffer = !p.polite && collision; if (p.ignoreOffer) { p.candidates = []; return; } p.remoteScreenMid = typeof data.screenMid === 'string' ? data.screenMid : null; await pc.setRemoteDescription(description); for (const candidate of p.candidates.splice(0)) await pc.addIceCandidate(candidate); if (description.type === 'offer') { await pc.setLocalDescription(); send({ type: 'signal', to: p.info.id, data: { description: pc.localDescription.toJSON(), screenMid: p.screenTransceiver.mid } }); } } else if (data.candidate && !p.ignoreOffer) { if (pc.remoteDescription) await pc.addIceCandidate(data.candidate); else p.candidates.push(data.candidate); } } catch { if (pc.signalingState !== 'closed' && !p.ignoreOffer) connectionError(p); } }
function dropPeer(id, notify = true) { const p = state.peers.get(id); if (!p) return; p.pc.onnegotiationneeded = null; p.pc.onconnectionstatechange = null; p.pc.oniceconnectionstatechange = null; p.playback.clear(); p.pc.close(); p.tile.remove(); state.peers.delete(id); if (notify) systemMessage(`${p.info.name} покидает встречу`); renderPeople(); }

function mediaError(e, kind) { const device = kind === 'video' ? 'камере' : 'микрофону'; return e.name === 'NotAllowedError' ? `Нет доступа к ${device}. Разрешите доступ в настройках браузера.` : e.name === 'NotSupportedError' ? 'Этот браузер не поддерживает доступ к устройствам. Откройте встречу в браузере с поддержкой камеры и микрофона.' : ['NotFoundError', 'OverconstrainedError'].includes(e.name) ? `${kind === 'video' ? 'Камера не найдена' : 'Микрофон не найден'}. Можно продолжить без устройства.` : `Не удалось подключиться к ${device}. Проверьте, не занято ли устройство.`; }
async function toggleDevice(kind) {
  if (state.joining || mediaBusy.has(kind)) return;
  if (!state.joined && !state.preparing) { state[kind] = !state[kind]; syncButtons(); return; }
  const epoch = media.epoch;
  mediaBusy.add(kind); updateBusy();
  try { await media.setEnabled(kind, !media.enabled(kind)); clearDeviceErrors(); await refreshDevices(); }
  catch (e) { if (epoch === media.epoch) reportDeviceError(e, kind); }
  finally { if (epoch === media.epoch) mediaBusy.delete(kind); updateBusy(); syncButtons(); }
}

let sessionAbort;
function cleanup(reason = '', { preserveResume = false } = {}) { if (!preserveResume) { try { clearRoomResume(sessionStorage); } catch {} } sessionAbort?.abort(); sessionAbort = null; void screen.stop();
  for (const request of screenRequests.values()) { clearTimeout(request.timer); request.reject(new Error('Встреча завершена.')); } screenRequests.clear();
  state.presenterId = null; $('enable-call-audio').hidden = true; $('audio-diagnostics').textContent = ''; $('check-call-audio').disabled = false;
  const ws = state.ws; state.ws = null; state.joined = false; state.joining = false; state.preparing = false; mediaBusy.clear(); refreshSerial++; closeAudioMenu(false); stopMeter(); stopSpeakerTest(); if (ws) { ws.onclose = null; ws.onmessage = null; ws.onerror = null; ws.onopen = null; ws.close(); } for (const p of state.peers.values()) { p.pc.onnegotiationneeded = null; p.pc.onconnectionstatechange = null; p.pc.oniceconnectionstatechange = null; p.playback.clear(); p.pc.close(); } state.peers.clear(); media.stopAll(); state.stream = media.stream; $('preview-video').srcObject = null; $('preparation').hidden = true; clearInterval(state.timer); state.hand = false; state.id = ''; $('tiles').replaceChildren(); $('messages').replaceChildren($('chat-empty')); $('chat-empty').hidden = false; $('message').value = ''; $('send').disabled = true; $('call-error').textContent = ''; $('meeting').hidden = true; $('lobby').hidden = false; $('join').disabled = false; $('join-error').textContent = reason; $('prepare-error').textContent = ''; $('prepare-join').disabled = false; $('invite-dialog').close(); state.unread = 0; $('unread').hidden = true; document.title = 'Yeah — быть на связи'; syncButtons(); updateBusy(); lobbyText(); }
async function join(event) {
  event.preventDefault(); if (state.joining || state.joined || !state.preparing || mediaBusy.size) return;
  const name = $('prepare-name').value.trim(); if (!validDisplayName(name)) { $('prepare-error').textContent = 'Введите имя от 1 до 40 символов.'; $('prepare-name').focus(); return; }
  if (new URL(location.href).searchParams.has('room') && !roomFromUrl()) { $('join-error').textContent = 'Ссылка на комнату некорректна. Вернитесь на главную и создайте встречу.'; return; }
  state.joining = true; updateBusy(); $('prepare-join').disabled = true; state.name = name; $('join').disabled = true; $('join').querySelector('span').textContent = 'Подключаемся…'; $('join-error').textContent = '';
  const room = state.room || roomFromUrl() || crypto.randomUUID(); state.room = room;
  const epoch = media.epoch;
  try {
    const controller = new AbortController(); sessionAbort = controller;
    const sessionTimeout = setTimeout(() => controller.abort(), 8000);
    try { await ensureBrowserSession({ signal: controller.signal }); } finally { clearTimeout(sessionTimeout); if (sessionAbort === controller) sessionAbort = null; }
    if (!state.joining || epoch !== media.epoch) return;
    const ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`); state.ws = ws;
    const timeout = setTimeout(() => { if (state.ws === ws && !state.joined) cleanup('Сервер не ответил. Проверьте соединение и повторите попытку.'); }, 12000);
    ws.onopen = () => { if (state.ws === ws) send({ type: 'join', room, name, audio: state.audio, video: state.video }); };
    ws.onmessage = ({ data }) => {
      if (state.ws !== ws) return;
      let m; try { m = JSON.parse(data); } catch { return; }
      if (m.type === 'joined') { clearTimeout(timeout); state.joined = true; state.joining = false; state.preparing = false; updateBusy(); $('preview-video').srcObject = null; $('preparation').hidden = true; state.id = m.id; state.presenterId = m.presenterId || null; state.hand = m.hand === true; syncButtons(); try { localStorage.setItem('yeah.displayName', name); } catch {} try { saveRoomResume(sessionStorage, room, name); } catch {} state.iceServers = m.iceServers; const url = new URL(location.href); url.search = ''; url.searchParams.set('room', room); history.replaceState({}, '', url); $('invite-url').value = url.href; $('lobby').hidden = true; $('meeting').hidden = false; $('join').disabled = false; $('connection-label').textContent = 'Встреча началась'; document.title = 'Встреча — Yeah'; state.started = Date.now(); state.timer = setInterval(() => { const seconds = Math.floor((Date.now() - state.started) / 1000); $('timer').textContent = `${String(Math.floor(seconds / 60)).padStart(2, '0')}:${String(seconds % 60).padStart(2, '0')}`; }, 1000); $('timer').textContent = '00:00'; renderSelf(); startMeter(); send({ type: 'voice', speaking: state.speaking && state.audio }); for (const peer of m.peers) createPeer(peer); renderPeople(); showPanel(); }
      else if (m.type === 'screen-accepted') { const request = screenRequests.get(m.requestId); if (request) { clearTimeout(request.timer); screenRequests.delete(m.requestId); request.resolve(); } }
      else if (m.type === 'screen-changed') { state.presenterId = m.presenterId; renderScreen(); }
      else if (m.type === 'error') {
        const request = screenRequests.get(m.requestId);
        if (request) { clearTimeout(request.timer); screenRequests.delete(m.requestId); request.reject(new Error(m.message)); return; } if (!state.joined) { clearTimeout(timeout); cleanup(m.message); } else if (m.code !== 'NO_PEER') toast(m.message); }
      else if (m.type === 'peer-joined') { createPeer(m.peer); systemMessage(`${m.peer.name} присоединяется к встрече`); }
      else if (m.type === 'session-replaced') { clearTimeout(timeout); cleanup(m.message); }
      else if (m.type === 'peer-reconnected') { dropPeer(m.peer.id, false); createPeer(m.peer); systemMessage(`${m.peer.name} переподключился к встрече`); }
      else if (m.type === 'peer-speaking') { const p = state.peers.get(m.id); if (p) { p.info.speaking = m.speaking === true; updateTile(p.tile, p.info); } }
      else if (m.type === 'peer-state') { const p = state.peers.get(m.peer.id); if (p) { const raised = !p.info.hand && m.peer.hand; p.info = m.peer; updateTile(p.tile, p.info); renderPeople(); if (raised) toast(`${p.info.name} поднимает руку`); } }
      else if (m.type === 'peer-left') dropPeer(m.id);
      else if (m.type === 'chat') receiveChat(m);
      else if (m.type === 'signal') { const p = state.peers.get(m.from); if (p) p.queue = p.queue.then(() => handleSignal(p, m.data)); }
    };
    ws.onclose = event => { if (state.ws !== ws) return; clearTimeout(timeout); if (event.code === 4001) { cleanup('Вы продолжили встречу в другой вкладке или окне. Эта вкладка отключена от звонка.'); return; } cleanup('Связь с сервером прервалась. Подключитесь к встрече ещё раз.'); };
    ws.onerror = () => { if (state.ws !== ws) return; clearTimeout(timeout); cleanup('Не удалось подключиться. Проверьте соединение и повторите попытку.'); };
  } catch (e) { if (epoch !== media.epoch) return; cleanup(e.code === 'COOKIES_DISABLED' ? e.message : 'Не удалось начать встречу. Проверьте соединение и повторите попытку.'); }
}

async function copyLink() { try { await navigator.clipboard.writeText($('invite-url').value); toast('Ссылка скопирована. Отправьте её участникам.'); return true; } catch { $('invite-dialog').showModal(); $('invite-url').focus(); $('invite-url').select(); toast('Скопируйте выделенную ссылку вручную.'); return false; } }
$('join-form').addEventListener('submit', prepareMeeting);
$('prepare-join').addEventListener('click', join);
$('prepare-name').addEventListener('input', () => {
  state.name = $('prepare-name').value.trim(); $('name').value = $('prepare-name').value;
  if (validDisplayName(state.name)) { $('prepare-error').textContent = ''; try { if (readRoomResume(sessionStorage, state.room)) saveRoomResume(sessionStorage, state.room, state.name); } catch {} }
  updatePreview();
});
$('cancel-device-request').addEventListener('click', () => { media.stopAll(); mediaBusy.clear(); clearDeviceErrors(); updateBusy(); syncButtons(); });
$('prepare-back').addEventListener('click', () => cleanup());
$('prepare-home').addEventListener('click', event => { event.preventDefault(); cleanup(); history.pushState({}, '', '/'); lobbyText(); });
$('prepare-mic').addEventListener('click', () => toggleDevice('audio'));
$('prepare-camera').addEventListener('click', () => toggleDevice('video'));
for (const id of ['prepare-microphone', 'call-microphone']) $(id).addEventListener('change', () => selectInput('audio', $(id)));
$('prepare-camera-source').addEventListener('change', () => selectInput('video', $('prepare-camera-source')));
for (const id of ['prepare-speaker', 'call-speaker']) $(id).addEventListener('change', () => selectOutput($(id).value));
$('refresh-devices').addEventListener('click', refreshDevices);
$('test-speaker').addEventListener('click', testSpeaker);
$('choose-speaker').addEventListener('click', async () => {
  try { const device = await navigator.mediaDevices.selectAudioOutput(); await refreshDevices(); await selectOutput(device.deviceId); }
  catch (e) { reportDeviceError(e, 'output'); }
});
$('audio-menu-toggle').addEventListener('click', () => {
  if (!$('audio-menu').hidden) { closeAudioMenu(); return; }
  $('audio-menu').hidden = false; $('audio-menu-toggle').setAttribute('aria-expanded', 'true');
  $('audio-menu-error').textContent = ''; void refreshDevices(); $('call-microphone').focus();
});
$('enable-call-audio').addEventListener('click', enableCallAudio);
$('retry-call-audio').addEventListener('click', enableCallAudio);
$('check-call-audio').addEventListener('click', checkCallAudio);
$('resume-mic-meter').addEventListener('click', () => levelMonitor.resume());
$('audio-menu-close').addEventListener('click', () => closeAudioMenu());
document.addEventListener('keydown', event => { if (event.key === 'Escape' && !$('audio-menu').hidden) { closeAudioMenu(); event.preventDefault(); } });
document.addEventListener('click', event => { if (!$('audio-menu').hidden && !$('audio-menu').contains(event.target) && !$('audio-menu-toggle').contains(event.target)) closeAudioMenu(false); });
navigator.mediaDevices?.addEventListener?.('devicechange', () => { if (state.preparing || state.joined) void refreshDevices(); });
$('lobby-mic').addEventListener('click', () => toggleDevice('audio')); $('lobby-camera').addEventListener('click', () => toggleDevice('video'));
$('mic').addEventListener('click', () => toggleDevice('audio')); $('camera').addEventListener('click', () => toggleDevice('video'));
$('share-screen').addEventListener('click', toggleScreen);
$('stop-screen').addEventListener('click', () => screen.stop());
$('hand').addEventListener('click', () => { state.hand = !state.hand; shareState(); });
$('invite').addEventListener('click', () => $('invite-dialog').showModal()); $('invite-empty').addEventListener('click', copyLink); $('copy-invite').addEventListener('click', async () => { if (await copyLink()) $('invite-dialog').close(); });
$('leave').addEventListener('click', () => { cleanup(); toast('Вы вышли из встречи. Можно присоединиться снова.'); });
$('home').addEventListener('click', e => { e.preventDefault(); cleanup(); history.pushState({}, '', '/'); lobbyText(); });
$('toggle-chat').addEventListener('click', () => showPanel(!state.panel, 'chat')); $('close-panel').addEventListener('click', () => showPanel(false)); $('chat-tab').addEventListener('click', () => showPanel(true, 'chat')); $('people-tab').addEventListener('click', () => showPanel(true, 'people'));
$('message').addEventListener('input', () => { $('send').disabled = !state.joined || !$('message').value.trim(); $('message-count').textContent = $('message').value.length > 1800 ? `${$('message').value.length} / 2000` : 'Enter — отправить'; });
$('chat-form').addEventListener('submit', e => { e.preventDefault(); const text = $('message').value.trim(); if (!state.joined || !text) return; if (text.length > 2000) { toast('Сообщение должно содержать не больше 2000 символов.'); return; } send({ type: 'chat', text }); $('message').value = ''; $('send').disabled = true; $('message-count').textContent = 'Enter — отправить'; });
$('message').addEventListener('keydown', e => { if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); $('chat-form').requestSubmit(); } });
$('open-link').addEventListener('click', () => { $('join-form').hidden = true; $('open-link').hidden = true; $('link-form').hidden = false; $('room-link').focus(); });
$('cancel-link').addEventListener('click', () => { $('join-form').hidden = false; $('open-link').hidden = false; $('link-form').hidden = true; $('link-error').textContent = ''; });
$('link-form').addEventListener('submit', e => { e.preventDefault(); const room = roomFromUrl($('room-link').value.trim()); if (!room) { $('link-error').textContent = 'Вставьте полную ссылку на встречу этого сервиса.'; return; } history.pushState({}, '', `/?room=${room}`); lobbyText(); $('cancel-link').click(); $('name').focus(); });
window.addEventListener('popstate', () => { if (state.joined || state.joining || state.preparing) cleanup(); lobbyText(); });
// Close the overlay on narrow screens, and restore the docked panel on desktop.
// This also handles resizing or rotating a device after entering a meeting.
const narrowLayout = matchMedia('(max-width: 800px)');
narrowLayout.addEventListener('change', e => showPanel(!e.matches, state.tab));
window.addEventListener('pagehide', () => cleanup('', { preserveResume: true }));
try { const saved = localStorage.getItem('yeah.displayName'); if (validDisplayName(saved)) $('name').value = saved; } catch {}
lobbyText(); syncButtons(); showPanel(); updateDeviceSelectors();

// Only resume the room this tab actually joined; an unrelated invite still starts normally.
try {
  const reload = performance.getEntriesByType('navigation')[0]?.type === 'reload';
  const resume = readRoomResume(sessionStorage, roomFromUrl(), { reload, savedName: $('name').value });
  if (resume) { $('name').value = resume.name; state.audio = false; state.video = false; void prepareMeeting(); }
} catch {}
