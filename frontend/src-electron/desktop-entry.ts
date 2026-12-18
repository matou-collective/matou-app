/**
 * Linux .desktop entry generation for AppImage desktop integration (#532, #623).
 *
 * Kept out of electron-main.ts (which imports `electron` at module load) so the
 * generated content — and the stable-launch-path symlink logic (#897) — is
 * unit-testable without an Electron runtime, same split as kit-paths.ts. Only
 * node builtins are imported here, never `electron`.
 */
import nodeFs from 'fs';
import path from 'path';

export interface DesktopEntryParams {
  /** Human-readable app name (from the kit brand). */
  name: string;
  /** Kit executable name — the .desktop basename and Icon/StartupWMClass key. */
  executableName: string;
  /**
   * Absolute path the launcher runs. A *stable, version-free* path (an
   * app-maintained symlink) rather than the versioned `$APPIMAGE` file name: an
   * update swaps in a new versioned AppImage and deletes the old, so a launcher
   * naming the old file is dead until the app is found by hand (#897 fault 1).
   */
  execPath: string;
  /** Deep-link scheme this build claims (e.g. `matou`). */
  scheme: string;
  /**
   * Absolute path to the installed icon png. An absolute `Icon=` rather than the
   * theme name: GNOME Shell only reads the hicolor dirs that existed when it
   * started, and a first install creates them later, so a theme name shows the
   * gear until the next login (#651).
   */
  iconPath: string;
}

/**
 * Build the `.desktop` file body for an AppImage install.
 *
 * The `MimeType=x-scheme-handler/<scheme>;` line is what makes the browser's
 * "Open with" dialog — and `xdg-mime` — able to route a `<scheme>://` sign-in
 * link to this app (#623). Without it `app.setAsDefaultProtocolClient` is a
 * no-op on Linux: it only takes effect when a registered .desktp file declares
 * the scheme.
 *
 * Known limit (not solved here, deliberate per the #532 ruling): every branded
 * kit claims the same `<scheme>://` — the links are minted as `matou://…`, so
 * they are not per-community. A machine with two community apps (or a community
 * app plus stock Mātou) hands the link to whichever registered its handler last.
 * Per-community schemes would be a separate ruling, since the IDSS bridge mints
 * the links.
 */
export function buildDesktopEntry({ name, executableName, execPath, scheme, iconPath }: DesktopEntryParams): string {
  return `[Desktop Entry]
Name=${name}
Exec=${quoteExecPath(execPath)} %U
Terminal=false
Type=Application
Icon=${iconPath}
StartupWMClass=${executableName}
Categories=Network;
MimeType=x-scheme-handler/${scheme};
Comment=${name} Community
`;
}

/**
 * Format a path for a `.desktop` `Exec=` field: bare when it needs no quoting,
 * double-quoted (with the reserved characters escaped) when it does.
 *
 * Why bare matters (#897 fault 2): the `xdg-mime` `desktop_file_to_binary`
 * helper takes the first whitespace-delimited token of `Exec=` *including any
 * quote marks*, so a quoted path becomes the non-existent program `"…"`, the
 * entry is skipped, and `xdg-mime query default x-scheme-handler/<scheme>`
 * falls back to the wrong app — the browser's "Open the app on this computer"
 * prompt then names it. A bare path resolves and names the right community app.
 *
 * Why quoting is still needed sometimes: the Desktop Entry spec requires a
 * field containing a space or a reserved character to be double-quoted, with
 * `"`, backtick, `$` and `\` backslash-escaped, so a path under a home dir with
 * a space stays a valid launcher. A stable app-maintained path is space-free in
 * its own component, so in practice it is written bare unless the home dir
 * itself carries a space.
 */
export function quoteExecPath(execPath: string): string {
  // A literal percent must be written `%%` — bare or quoted, the Desktop Entry
  // parser reads `%<char>` as a field code (the `%U` appended by the caller is
  // one such code) otherwise.
  const pct = execPath.replace(/%/g, '%%');
  // Conservative "safe" set: a bare field may contain only these characters (an
  // escaped `%%` included). Anything outside it — a space, a tab, or a reserved
  // character (`"'\\<>~|&;$*?#()` plus backtick) — forces quoting.
  if (/^(?:%%|[A-Za-z0-9_@+=:,./-])+$/.test(pct)) return pct;
  const escaped = pct.replace(/(["`$\\])/g, '\\$1');
  return `"${escaped}"`;
}

/** Minimal `fs` surface `pointStableLaunchPath` needs, so tests can inject one. */
export interface LaunchPathFs {
  readlinkSync(p: string): string;
  rmSync(p: string, opts: { force: boolean }): void;
  symlinkSync(target: string, p: string): void;
  renameSync(from: string, to: string): void;
}

/**
 * Point the stable, version-free launch path (`launchPath`) at the current
 * AppImage (`target`) as a symlink, so the `.desktop` `Exec=` can name a path
 * that does not carry the version (#897 fault 1).
 *
 * Called both on every launch (so the symlink retracks after an update renamed
 * the AppImage) and from the updater's `appimage-filename-updated` handler (so
 * an update applied on quit — which never relaunches the app — still leaves a
 * live launcher).
 *
 * - No-ops when the symlink already points at `target` (avoids needless churn).
 * - No-ops when `launchPath` already *is* `target` — an in-place update can
 *   leave the stable path a real AppImage; deleting it would remove the running
 *   binary.
 * - Replaces atomically (symlink a temp name, then rename over) so the `Exec=`
 *   target is never momentarily absent if interrupted mid-write.
 */
export function pointStableLaunchPath(launchPath: string, target: string, fs: LaunchPathFs = nodeFs): void {
  try {
    if (fs.readlinkSync(launchPath) === target) return;
  } catch {
    // launchPath is absent or not a symlink — fall through and (re)create it.
  }
  if (path.resolve(launchPath) === path.resolve(target)) return;
  const tmp = `${launchPath}.tmp-${process.pid}`;
  try {
    fs.rmSync(tmp, { force: true });
  } catch {
    // best effort — a leftover temp from a crashed write
  }
  fs.symlinkSync(target, tmp);
  fs.renameSync(tmp, launchPath);
}

/** The MimeType declaration for a scheme, e.g. `x-scheme-handler/matou`. */
export function schemeHandlerMimeType(scheme: string): string {
  return `x-scheme-handler/${scheme}`;
}
