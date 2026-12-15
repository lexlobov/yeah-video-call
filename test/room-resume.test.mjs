import test from 'node:test';
import assert from 'node:assert/strict';
import { readRoomResume, saveRoomResume, clearRoomResume, validDisplayName } from '../public/room-resume.js';
const room = 'meeting-12345';
function storage(initial) {
  let value = initial;
  return { getItem: () => value, setItem: (_, next) => { value = next; }, removeItem: () => { value = null; } };
}
test('joined room and trimmed name survive reload until explicit exit', () => {
  const s = storage(); assert.equal(saveRoomResume(s, room, ' Александр '), true);
  assert.deepEqual(readRoomResume(s, room), { room, name: 'Александр' });
  clearRoomResume(s); assert.equal(readRoomResume(s, room), null);
});
test('an unrelated room never resumes the previous call', () => {
  const s = storage(); saveRoomResume(s, room, 'Александр'); assert.equal(readRoomResume(s, 'other-meeting'), null);
});
for (const [label, value] of [['missing', null], ['invalid JSON', '{'], ['null', 'null'], ['array', '[]'], ['old version', JSON.stringify({ version: 0, room, name: 'User' })], ['invalid room', JSON.stringify({ version: 1, room: '../private', name: 'User' })]]) {
  test(`invalid resume record falls back safely: ${label}`, () => { assert.equal(readRoomResume(storage(value), room), null); });
}
for (const [label, name] of [['empty', ''], ['whitespace', '   '], ['number', -1], ['boolean', true], ['too long', 'a'.repeat(41)], ['newline', 'a\nb'], ['control', 'a\u0000b']]) {
  test(`invalid saved name is not restored: ${label}`, () => {
    assert.equal(validDisplayName(name), false); const s = storage(JSON.stringify({ version: 1, room, name })); assert.equal(readRoomResume(s, room), null); assert.equal(saveRoomResume(s, room, name), false);
  });
}
test('40-character name is accepted and can be updated on preparation', () => {
  const s = storage(); assert.equal(saveRoomResume(s, room, 'я'.repeat(40)), true); assert.equal(readRoomResume(s, room).name.length, 40);
  saveRoomResume(s, room, 'Новое имя'); assert.equal(readRoomResume(s, room).name, 'Новое имя');
});
test('unavailable storage does not break preparation or joining', () => {
  const s = { getItem: () => { throw Error(); }, setItem: () => { throw Error(); }, removeItem: () => { throw Error(); } };
  assert.equal(readRoomResume(s, room), null); assert.equal(saveRoomResume(s, room, 'User'), false); assert.doesNotThrow(() => clearRoomResume(s));
});
test('reload upgrades an older call using saved name, but fresh navigation does not', () => {
  const s = storage(null);
  assert.deepEqual(readRoomResume(s, room, { reload: true, savedName: 'Александр' }), { room, name: 'Александр' });
  assert.equal(readRoomResume(s, room, { reload: false, savedName: 'Александр' }), null);
});
test('explicit exit suppresses reload fallback, including with a saved name', () => {
  const s = storage(null); clearRoomResume(s);
  assert.equal(readRoomResume(s, room, { reload: true, savedName: 'Александр' }), null);
});
