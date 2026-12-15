const roomValid = room => typeof room === 'string' && /^[a-z0-9-]{8,64}$/.test(room);
export const validDisplayName = name => typeof name === 'string' && !!name.trim() && name.trim().length <= 40 && !/[\u0000-\u001f\u007f]/.test(name);
const KEY = 'yeah.roomResume';

export function readRoomResume(storage, room, { reload = false, savedName } = {}) {
  if (!roomValid(room)) return null;
  try {
    const raw = storage.getItem(KEY);
    // Upgrade an already-open call from the release before resume records existed.
    if (raw === null && reload && validDisplayName(savedName)) return { room, name: savedName.trim() };
    const value = JSON.parse(raw);
    if (!value || Array.isArray(value) || value.version !== 1 || value.room !== room || !validDisplayName(value.name)) return null;
    return { room, name: value.name.trim() };
  } catch { return null; }
}
export function saveRoomResume(storage, room, name) {
  if (!roomValid(room) || !validDisplayName(name)) return false;
  try { storage.setItem(KEY, JSON.stringify({ version: 1, room, name: name.trim() })); return true; } catch { return false; }
}
export function clearRoomResume(storage) {
  // A tombstone distinguishes explicit Exit/Back from an older version's missing record.
  try { storage.setItem(KEY, JSON.stringify({ version: 1, dismissed: true })); } catch {}
}
