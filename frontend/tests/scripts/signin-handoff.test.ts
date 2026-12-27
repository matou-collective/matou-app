/**
 * The sign-in hand-off register (#893 follow-up): each installed community app
 * records the sign-in door it serves, and an app the OS opened for another
 * community's `matou://signin` link looks the door up and starts the app that
 * serves it. Driven against a real temp folder.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  findHandoff,
  handoffCommand,
  handoffRegisterDir,
  ownRecordedDoor,
  readHandoffRecords,
  selfLaunchTarget,
  signinDoorOf,
  writeHandoffRecord,
} from '../../src-electron/signin-handoff';

const TUIA_DOOR = 'https://id.tuia.example/login';
const WKT_DOOR = 'https://id.wkt.example/login';
const link = (door: string) =>
  `matou://signin?c=n1&door=${encodeURIComponent(door)}&name=X&present=${encodeURIComponent(door + '/app/present')}`;

let root: string;
let dir: string;
let tuiaExe: string;
let wktExe: string;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-'));
  dir = handoffRegisterDir(root);
  tuiaExe = path.join(root, 'tu-ia.AppImage');
  wktExe = path.join(root, 'wkt.AppImage');
  fs.writeFileSync(tuiaExe, '');
  fs.writeFileSync(wktExe, '');
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

const record = (id: string, door: string, execPath: string) =>
  writeHandoffRecord(dir, { id, name: id, door, platform: 'linux', execPath });

describe('signinDoorOf', () => {
  it('reads the door of a sign-in link, normalized', () => {
    expect(signinDoorOf(link(TUIA_DOOR + '/'), 'matou')).toBe(TUIA_DOOR);
  });
  it('reads the link as Windows delivers it (slash after the host, #698)', () => {
    expect(signinDoorOf(`matou://signin/?door=${encodeURIComponent(TUIA_DOOR)}&c=1`, 'matou')).toBe(TUIA_DOOR);
  });
  it('is null for other link kinds, other schemes, no door and junk', () => {
    expect(signinDoorOf('matou://pair?id=s1', 'matou')).toBeNull();
    expect(signinDoorOf('matou://inbox', 'matou')).toBeNull();
    expect(signinDoorOf(`other://signin?door=${encodeURIComponent(TUIA_DOOR)}`, 'matou')).toBeNull();
    expect(signinDoorOf('matou://signin?c=1', 'matou')).toBeNull();
    expect(signinDoorOf('not a link', 'matou')).toBeNull();
  });
});

describe('selfLaunchTarget', () => {
  it('names the stable AppImage path on Linux, not the versioned file', () => {
    expect(
      selfLaunchTarget({
        platform: 'linux',
        execPath: '/tmp/.mount_x/tu-ia',
        appImagePath: '/home/b/Downloads/tu-ia-0.8.17-build.4-linux.AppImage',
        stableLaunchPath: '/home/b/.local/share/tu-ia/tu-ia.AppImage',
      }),
    ).toEqual({ execPath: '/home/b/.local/share/tu-ia/tu-ia.AppImage' });
  });
  it('names the executable on Windows', () => {
    expect(selfLaunchTarget({ platform: 'win32', execPath: 'C:\\Users\\b\\AppData\\Local\\Programs\\tu-ia\\Tu+IA.exe' })).toEqual({
      execPath: 'C:\\Users\\b\\AppData\\Local\\Programs\\tu-ia\\Tu+IA.exe',
    });
  });
  it('names the .app bundle on macOS, and nothing outside a bundle', () => {
    expect(selfLaunchTarget({ platform: 'darwin', execPath: '/Applications/Tu+IA.app/Contents/MacOS/Tu+IA' })).toEqual({
      bundlePath: '/Applications/Tu+IA.app',
    });
    expect(selfLaunchTarget({ platform: 'darwin', execPath: '/usr/local/bin/electron' })).toBeNull();
  });
});

describe('handoffCommand', () => {
  it('starts the program with the link as its argument on Windows and Linux', () => {
    const r = { id: 'a', name: 'a', door: TUIA_DOOR, platform: 'linux', execPath: '/x/a.AppImage' };
    expect(handoffCommand(r, link(TUIA_DOOR), 'linux')).toEqual({ command: '/x/a.AppImage', args: [link(TUIA_DOOR)] });
    expect(handoffCommand(r, link(TUIA_DOOR), 'win32')).toEqual({ command: '/x/a.AppImage', args: [link(TUIA_DOOR)] });
  });
  it('opens the link with the bundle on macOS', () => {
    const r = { id: 'a', name: 'a', door: TUIA_DOOR, platform: 'darwin', bundlePath: '/Applications/A.app' };
    expect(handoffCommand(r, link(TUIA_DOOR), 'darwin')).toEqual({
      command: '/usr/bin/open',
      args: ['-a', '/Applications/A.app', link(TUIA_DOOR)],
    });
    expect(handoffCommand({ ...r, bundlePath: undefined }, link(TUIA_DOOR), 'darwin')).toBeNull();
  });
});

describe('the register', () => {
  it('keeps one record per app, replaced on rewrite, with the door normalized', () => {
    record('tu-ia', TUIA_DOOR + '/', tuiaExe);
    record('tu-ia', TUIA_DOOR, tuiaExe);
    expect(readHandoffRecords(dir)).toEqual([
      { id: 'tu-ia', name: 'tu-ia', door: TUIA_DOOR, platform: 'linux', execPath: tuiaExe },
    ]);
    expect(ownRecordedDoor(dir, 'tu-ia')).toBe(TUIA_DOOR);
    expect(ownRecordedDoor(dir, 'wkt')).toBeNull();
  });
  it('reads as empty when the folder does not exist', () => {
    expect(readHandoffRecords(path.join(root, 'nope'))).toEqual([]);
  });
  it('skips a damaged file and a record that claims another app\'s id', () => {
    record('tu-ia', TUIA_DOOR, tuiaExe);
    fs.writeFileSync(path.join(dir, 'broken.json'), '{not json');
    fs.writeFileSync(path.join(dir, 'imposter.json'), JSON.stringify({ id: 'tu-ia', door: WKT_DOOR, execPath: wktExe }));
    expect(readHandoffRecords(dir).map((r) => r.id)).toEqual(['tu-ia']);
  });
});

describe('findHandoff', () => {
  const q = (selfId: string, url: string, platform = 'linux') => ({ dir, selfId, platform, url, scheme: 'matou' });

  it("hands another community's link to the installed app that serves its door", () => {
    record('tu-ia', TUIA_DOOR, tuiaExe);
    record('wkt', WKT_DOOR, wktExe);
    const found = findHandoff(q('wkt', link(TUIA_DOOR)));
    expect(found?.record.id).toBe('tu-ia');
    expect(found?.command).toBe(tuiaExe);
    expect(found?.args).toEqual([link(TUIA_DOOR)]);
  });
  it("keeps this app's own link", () => {
    record('tu-ia', TUIA_DOOR, tuiaExe);
    record('wkt', WKT_DOOR, wktExe);
    expect(findHandoff(q('tu-ia', link(TUIA_DOOR)))).toBeNull();
  });
  it('keeps the link when this app serves the door too, even if another record names it', () => {
    record('tu-ia', TUIA_DOOR, tuiaExe);
    record('tu-ia-copy', TUIA_DOOR, wktExe);
    expect(findHandoff(q('tu-ia', link(TUIA_DOOR)))).toBeNull();
  });
  it('keeps the link when no installed app serves the door (the renderer refuses it)', () => {
    record('wkt', WKT_DOOR, wktExe);
    expect(findHandoff(q('wkt', link(TUIA_DOOR)))).toBeNull();
  });
  it('hands on before this app has recorded a door of its own', () => {
    record('tu-ia', TUIA_DOOR, tuiaExe);
    expect(findHandoff(q('fresh-install', link(TUIA_DOOR)))?.record.id).toBe('tu-ia');
  });
  it('skips an app that is no longer where it said it was', () => {
    record('tu-ia', TUIA_DOOR, path.join(root, 'gone.AppImage'));
    expect(findHandoff(q('wkt', link(TUIA_DOOR)))).toBeNull();
  });
  it('never hands on a pairing or inbox link', () => {
    record('tu-ia', TUIA_DOOR, tuiaExe);
    expect(findHandoff(q('wkt', 'matou://pair?id=s1&pk=E&s=0A'))).toBeNull();
    expect(findHandoff(q('wkt', 'matou://inbox'))).toBeNull();
  });
  it('opens the bundle on macOS', () => {
    const bundle = path.join(root, 'Tu+IA.app');
    fs.mkdirSync(bundle);
    writeHandoffRecord(dir, { id: 'tu-ia', name: 'Tu+IA', door: TUIA_DOOR, platform: 'darwin', bundlePath: bundle });
    const found = findHandoff(q('wkt', link(TUIA_DOOR), 'darwin'));
    expect(found?.command).toBe('/usr/bin/open');
    expect(found?.args).toEqual(['-a', bundle, link(TUIA_DOOR)]);
  });
  it('two apps cannot pass a link back and forth', () => {
    record('tu-ia', TUIA_DOOR, tuiaExe);
    record('wkt', WKT_DOOR, wktExe);
    // wkt hands tu-ia's link to tu-ia; tu-ia keeps it.
    expect(findHandoff(q('wkt', link(TUIA_DOOR)))?.record.id).toBe('tu-ia');
    expect(findHandoff(q('tu-ia', link(TUIA_DOOR)))).toBeNull();
  });
});
