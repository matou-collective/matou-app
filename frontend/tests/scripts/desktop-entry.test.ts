/**
 * Linux AppImage .desktop entry generation (#623).
 *
 * The generated entry must declare the deep-link scheme via a
 * `MimeType=x-scheme-handler/<scheme>;` line — without it the browser's "Open
 * with" dialog (and xdg-mime) has no handler to offer for a matou:// sign-in
 * link, and app.setAsDefaultProtocolClient is a Linux no-op.
 */
import { describe, it, expect } from 'vitest';
import { buildDesktopEntry, schemeHandlerMimeType, quoteExecPath } from '../../src-electron/desktop-entry';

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
});

describe('schemeHandlerMimeType', () => {
  it('formats the xdg-mime type for a scheme', () => {
    expect(schemeHandlerMimeType('matou')).toBe('x-scheme-handler/matou');
  });
});
