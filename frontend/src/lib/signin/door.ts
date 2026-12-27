/**
 * The one rule for comparing sign-in doors: trim, and strip trailing slashes,
 * so `https://id.example.nz/` and `…nz` are one door.
 *
 * Kept free of every other import so the renderer's known-doors store and the
 * Electron main process (the sign-in hand-off, `src-electron/signin-handoff.ts`)
 * compare doors with the byte-for-byte-same rule.
 */
export function normalizeDoor(url: string): string {
  return url.trim().replace(/\/+$/, '');
}
