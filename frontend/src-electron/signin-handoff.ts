/**
 * The sign-in hand-off (#893 follow-up): a community app that the OS opened for
 * ANOTHER community's sign-in link passes the link to that community's app on
 * this computer, so the right app opens.
 *
 * Why it is needed: every branded kit claims the one `matou://` scheme, and the
 * OS keeps a single handler per scheme — so "Have the app on this computer?
 * Open it" opens whichever community app registered last. The link itself names
 * its community through `door=` (the community's own sign-in address, which the
 * sign-in is bound to — idss ADR 0236 §5). So the apps keep a small shared
 * register of "which installed app serves which door", and the app that
 * receives a link for a door that is not its own looks the door up and starts
 * the app that serves it. When no installed app serves the door the link is
 * delivered as before, and the renderer shows the #893 refusal page.
 *
 * The register is one JSON file per app in a per-user folder every kit shares
 * (`<appData>/matou-community-apps/<executableName>.json`). Each app writes
 * only its own file, when its renderer learns the community's sign-in address.
 * The folder is as trusted as the per-user places the OS itself reads handlers
 * from (a Linux `.desktop` file, the Windows per-user registry): anything that
 * can write there could already claim the scheme outright.
 *
 * Kept out of electron-main.ts (which imports `electron` at module load) so it
 * is unit-testable without an Electron runtime — same split as desktop-entry.ts.
 * Only node builtins and the import-free door rule are used here.
 */
import nodeFs from 'fs';
import path from 'path';
import { normalizeDoor } from 'src/lib/signin/door';

/** The folder name, under Electron's `appData`, that every kit's app shares. */
export const HANDOFF_REGISTER_DIR = 'matou-community-apps';

/** What one installed community app says about itself. */
export interface HandoffRecord {
  /** The kit executable name — the record's file name and identity. */
  id: string;
  /** The app's display name (for logs only; never shown as a fact). */
  name: string;
  /** The community's sign-in address this app serves, normalized. */
  door: string;
  /** The platform the record was written on. */
  platform: string;
  /** Windows/Linux: the program to start with the link as its argument. */
  execPath?: string;
  /** macOS: the `.app` bundle to open the link with. */
  bundlePath?: string;
}

/** Minimal `fs` surface the register needs, so tests can inject one. */
export interface HandoffFs {
  mkdirSync(p: string, opts: { recursive: true }): unknown;
  writeFileSync(p: string, data: string): void;
  renameSync(from: string, to: string): void;
  readdirSync(p: string): string[];
  readFileSync(p: string, enc: 'utf8'): string;
  existsSync(p: string): boolean;
}

/** The shared register folder under Electron's `appData` base. */
export function handoffRegisterDir(appDataDir: string): string {
  return path.join(appDataDir, HANDOFF_REGISTER_DIR);
}

/**
 * The `door=` of a `matou://signin?…` link, normalized — or null when the URL
 * is not a sign-in link or carries no door. Tolerates the `/` Windows inserts
 * after the host (`matou://signin/?…`, #698).
 */
export function signinDoorOf(url: string, scheme: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(url.trim());
  } catch {
    return null;
  }
  if (parsed.protocol !== `${scheme}:` || parsed.hostname !== 'signin') return null;
  const door = normalizeDoor(parsed.searchParams.get('door') ?? '');
  return door || null;
}

export interface SelfLaunchParams {
  platform: string;
  /** `process.execPath`. */
  execPath: string;
  /** `$APPIMAGE` when running as a Linux AppImage. */
  appImagePath?: string | undefined;
  /** The stable, version-free AppImage launch path (#897), when there is one. */
  stableLaunchPath?: string | undefined;
}

/**
 * How another app should start THIS app with a link.
 *
 *  - macOS: the `.app` bundle (links reach a Mac app through `open-url`, not
 *    argv, so the bundle is opened with the link). Null outside a bundle.
 *  - Linux AppImage: the stable launch path, which survives updates (#897);
 *    `process.execPath` there is inside the AppImage's temporary mount.
 *  - Otherwise (Windows, an unpacked Linux build): the executable itself.
 */
export function selfLaunchTarget(p: SelfLaunchParams): Pick<HandoffRecord, 'execPath' | 'bundlePath'> | null {
  if (p.platform === 'darwin') {
    const m = /^(.*\.app)\/Contents\/MacOS\/[^/]+$/.exec(p.execPath);
    return m ? { bundlePath: m[1] } : null;
  }
  if (p.platform === 'linux' && p.appImagePath) {
    return { execPath: p.stableLaunchPath || p.appImagePath };
  }
  return p.execPath ? { execPath: p.execPath } : null;
}

/** Write (replace) this app's record. Atomic: a temp file renamed into place. */
export function writeHandoffRecord(dir: string, record: HandoffRecord, fs: HandoffFs = nodeFs): void {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${record.id}.json`);
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify({ ...record, door: normalizeDoor(record.door) }, null, 2));
  fs.renameSync(tmp, file);
}

function parseRecord(raw: string): HandoffRecord | null {
  let v: unknown;
  try {
    v = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!v || typeof v !== 'object') return null;
  const r = v as Record<string, unknown>;
  if (typeof r.id !== 'string' || typeof r.door !== 'string' || !r.id || !r.door) return null;
  const record: HandoffRecord = {
    id: r.id,
    name: typeof r.name === 'string' ? r.name : r.id,
    door: normalizeDoor(r.door),
    platform: typeof r.platform === 'string' ? r.platform : '',
  };
  if (typeof r.execPath === 'string' && r.execPath) record.execPath = r.execPath;
  if (typeof r.bundlePath === 'string' && r.bundlePath) record.bundlePath = r.bundlePath;
  return record;
}

/** Every readable record in the register. A missing folder or a damaged file is skipped. */
export function readHandoffRecords(dir: string, fs: HandoffFs = nodeFs): HandoffRecord[] {
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return [];
  }
  const records: HandoffRecord[] = [];
  for (const name of names.sort()) {
    if (!name.endsWith('.json')) continue;
    try {
      const record = parseRecord(fs.readFileSync(path.join(dir, name), 'utf8'));
      // The file name is the identity: a record claiming another app's id is ignored.
      if (record && `${record.id}.json` === name) records.push(record);
    } catch {
      /* unreadable — skip */
    }
  }
  return records;
}

/** This app's own recorded door, or null when it has not recorded one yet. */
export function ownRecordedDoor(dir: string, selfId: string, fs: HandoffFs = nodeFs): string | null {
  return readHandoffRecords(dir, fs).find((r) => r.id === selfId)?.door ?? null;
}

/** The program + arguments that start `record`'s app with `url`, or null if it cannot be started here. */
export function handoffCommand(
  record: HandoffRecord,
  url: string,
  platform: string,
): { command: string; args: string[] } | null {
  if (platform === 'darwin') {
    return record.bundlePath ? { command: '/usr/bin/open', args: ['-a', record.bundlePath, url] } : null;
  }
  return record.execPath ? { command: record.execPath, args: [url] } : null;
}

export interface HandoffLookup {
  dir: string;
  /** This app's kit executable name — never hand a link to ourselves. */
  selfId: string;
  platform: string;
  /** The link the OS delivered. */
  url: string;
  scheme: string;
  fs?: HandoffFs;
}

/**
 * Decide whether the link should go to another installed app.
 *
 * Returns the app to start and how, or null to keep the link here — when it is
 * not a sign-in link, when its door is this app's own, or when no other
 * installed app serves that door (the renderer then refuses it, #893).
 *
 * This app's own door wins: if this app has recorded the same door, the link
 * stays here even if another record also names it. An app can only ever be
 * handed a link for the door it recorded itself, and it never hands on its own
 * door, so two apps cannot pass a link back and forth.
 */
export function findHandoff(q: HandoffLookup): { record: HandoffRecord; command: string; args: string[] } | null {
  const fs = q.fs ?? nodeFs;
  const door = signinDoorOf(q.url, q.scheme);
  if (!door) return null;
  const records = readHandoffRecords(q.dir, fs);
  if (records.some((r) => r.id === q.selfId && r.door === door)) return null;
  for (const record of records) {
    if (record.id === q.selfId || record.door !== door) continue;
    const cmd = handoffCommand(record, q.url, q.platform);
    if (!cmd) continue;
    // The app must still be installed where it said it was.
    const target = q.platform === 'darwin' ? record.bundlePath : record.execPath;
    if (!target || !fs.existsSync(target)) continue;
    return { record, ...cmd };
  }
  return null;
}
