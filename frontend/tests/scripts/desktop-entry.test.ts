/**
 * Linux AppImage .desktop entry generation (#623).
 *
 * The generated entry must declare the deep-link scheme via a
 * `MimeType=x-scheme-handler/<scheme>;` line — without it the browser's "Open
 * with" dialog (and xdg-mime) has no handler to offer for a matou:// sign-in
 * link, and app.setAsDefaultProtocolClient is a Linux no-op.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  buildDesktopEntry,
  schemeHandlerMimeType,
  quoteExecPath,
  pointStableLaunchPath,
} from '../../src-electron/desktop-entry';

const params = {
  name: 'Whakatōhea',
  executableName: 'whakatohea-demo',
  execPath: '/home/ben/.local/share/whakatohea-demo/whakatohea-demo.AppImage',
  scheme: 'matou',
  iconPath: '/home/ben/.local/share/icons/hicolor/256x256/apps/whakatohea-demo.png',
};

describe('buildDesktopEntry (#623)', () => {
  it('declares the scheme handler so the browser can route matou:// links', () => {
    const entry = buildDesktopEntry(params);
    expect(entry).toContain('MimeType=x-scheme-handler/matou;');
  });

  it('carries the exec, icon and WM class keys', () => {
    const entry = buildDesktopEntry(params);
    expect(entry).toContain('[Desktop Entry]');
    expect(entry).toContain('Name=Whakatōhea');
    expect(entry).toContain('Exec=/home/ben/.local/share/whakatohea-demo/whakatohea-demo.AppImage %U');
    // An ABSOLUTE icon path: GNOME Shell reads only the hicolor dirs that existed
    // when it started, and a first install creates them later, so a theme name
    // falls back to the gear until the next login (#651).
    expect(entry).toContain('Icon=/home/ben/.local/share/icons/hicolor/256x256/apps/whakatohea-demo.png');
    expect(entry).toContain('StartupWMClass=whakatohea-demo');
  });

  it('uses the given scheme in the MimeType line', () => {
    const entry = buildDesktopEntry({ ...params, scheme: 'other' });
    expect(entry).toContain('MimeType=x-scheme-handler/other;');
    expect(entry).not.toContain('x-scheme-handler/matou');
  });

  // #897 fault 2: a quoted Exec= path makes the xdg-mime `desktop_file_to_binary`
  // helper take `"…"` (quotes included) as the program, skip the entry, and name
  // the wrong community app. A bare path for the safe stable path fixes it.
  it('writes Exec= bare when the path needs no quoting (#897 fault 2)', () => {
    const entry = buildDesktopEntry(params);
    expect(entry).toContain('Exec=/home/ben/.local/share/whakatohea-demo/whakatohea-demo.AppImage %U');
    expect(entry).not.toContain('Exec="');
  });

  // #897 fault 1: the Exec= path carries no version, so it survives an update
  // that renames the AppImage file.
  it('writes a version-free Exec= path (#897 fault 1)', () => {
    const entry = buildDesktopEntry(params);
    expect(entry).not.toMatch(/Exec=.*\d+\.\d+\.\d+/);
  });

  it('quotes Exec= when the path contains a space, keeping the launcher valid (#897)', () => {
    const entry = buildDesktopEntry({
      ...params,
      execPath: '/home/My User/.local/share/whakatohea-demo/whakatohea-demo.AppImage',
    });
    expect(entry).toContain('Exec="/home/My User/.local/share/whakatohea-demo/whakatohea-demo.AppImage" %U');
  });
});

describe('quoteExecPath (#897)', () => {
  it('leaves a safe path bare', () => {
    expect(quoteExecPath('/home/ben/.local/share/whakatohea-demo/whakatohea-demo.AppImage')).toBe(
      '/home/ben/.local/share/whakatohea-demo/whakatohea-demo.AppImage',
    );
  });

  it('double-quotes a path with a space', () => {
    expect(quoteExecPath('/home/My User/app.AppImage')).toBe('"/home/My User/app.AppImage"');
  });

  it('quotes and escapes reserved shell characters', () => {
    expect(quoteExecPath('/home/a$b/app.AppImage')).toBe('"/home/a\\$b/app.AppImage"');
    expect(quoteExecPath('/home/a"b/app.AppImage')).toBe('"/home/a\\"b/app.AppImage"');
    expect(quoteExecPath('/home/a`b/app.AppImage')).toBe('"/home/a\\`b/app.AppImage"');
  });

  it('doubles a literal percent so it is not read as a field code', () => {
    // A bare path keeps its %% (safe), a quoted one too.
    expect(quoteExecPath('/home/a%b/app.AppImage')).toBe('/home/a%%b/app.AppImage');
    expect(quoteExecPath('/home/a %b/app.AppImage')).toBe('"/home/a %%b/app.AppImage"');
  });
});

describe('pointStableLaunchPath (#897 fault 1)', () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'launchpath-'));
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('creates the symlink when absent', () => {
    const link = path.join(dir, 'app.AppImage');
    const target = path.join(dir, 'App-1.0.0.AppImage');
    fs.writeFileSync(target, 'x');
    pointStableLaunchPath(link, target);
    expect(fs.readlinkSync(link)).toBe(target);
  });

  it('retargets a stale symlink to the renamed AppImage (the update case)', () => {
    const link = path.join(dir, 'app.AppImage');
    const oldTarget = path.join(dir, 'App-1.0.0.AppImage');
    const newTarget = path.join(dir, 'App-1.1.0.AppImage');
    fs.symlinkSync(oldTarget, link); // old file already gone — dangling
    fs.writeFileSync(newTarget, 'x');
    pointStableLaunchPath(link, newTarget);
    expect(fs.readlinkSync(link)).toBe(newTarget);
  });

  it('no-ops when the symlink already points at the target', () => {
    const link = path.join(dir, 'app.AppImage');
    const target = path.join(dir, 'App-1.0.0.AppImage');
    fs.writeFileSync(target, 'x');
    fs.symlinkSync(target, link);
    // A no-op must not even call rm/symlink/rename — inject a throwing fs.
    const sentinel = {
      readlinkSync: fs.readlinkSync,
      rmSync: () => {
        throw new Error('should not be called');
      },
      symlinkSync: () => {
        throw new Error('should not be called');
      },
      renameSync: () => {
        throw new Error('should not be called');
      },
    };
    expect(() => pointStableLaunchPath(link, target, sentinel)).not.toThrow();
    expect(fs.readlinkSync(link)).toBe(target);
  });

  it('never deletes a real file that already is the target', () => {
    const p = path.join(dir, 'app.AppImage');
    fs.writeFileSync(p, 'running-binary');
    pointStableLaunchPath(p, p);
    expect(fs.existsSync(p)).toBe(true);
    expect(fs.readFileSync(p, 'utf-8')).toBe('running-binary');
  });
});

describe('schemeHandlerMimeType', () => {
  it('formats the xdg-mime type for a scheme', () => {
    expect(schemeHandlerMimeType('matou')).toBe('x-scheme-handler/matou');
  });
});
