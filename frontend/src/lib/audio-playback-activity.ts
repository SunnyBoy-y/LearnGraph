const owners = new Set<object>();
const listeners = new Set<() => void>();

/** Activity only: subscribers may yield their own output, never control another. */
export function setAudioPlaybackActive(owner: object, active: boolean) {
  const changed = active ? !owners.has(owner) : owners.has(owner);
  if (!changed) return;
  if (active) owners.add(owner); else owners.delete(owner);
  [...listeners].forEach(notify => notify());
}

export function hasOtherAudioPlayback(owner?: object) {
  return [...owners].some(current => current !== owner);
}

export function subscribeAudioPlayback(notify: () => void) {
  listeners.add(notify);
  return () => { listeners.delete(notify); };
}
