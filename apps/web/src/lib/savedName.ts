/** The display name someone last used, so they are not asked for it on every room. */
const KEY = 'agent-room:name';

export function readSavedName(): string {
  try { return localStorage.getItem(KEY) ?? ''; } catch { return ''; }
}

export function saveName(name: string): void {
  try { if (name.trim()) localStorage.setItem(KEY, name.trim()); } catch { /* private mode: just ask again next time */ }
}
