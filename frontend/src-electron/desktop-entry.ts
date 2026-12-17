/**
 * Linux .desktop entry generation for AppImage desktop integration (#532, #623).
 *
 * Kept out of electron-main.ts (which imports `electron` at module load) so the
 * generated content is unit-testable without an Electron runtime — same split
 * as kit-paths.ts.
 */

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
  // Conservative "safe" set: anything outside it (space, tab, and the reserved
  // characters `"'\\<>~|&;$*?#()` plus backtick) forces quoting.
  if (/^[A-Za-z0-9_@%+=:,./-]+$/.test(execPath)) return execPath;
  const escaped = execPath.replace(/(["`$\\])/g, '\\$1');
  return `"${escaped}"`;
}

/** The MimeType declaration for a scheme, e.g. `x-scheme-handler/matou`. */
export function schemeHandlerMimeType(scheme: string): string {
  return `x-scheme-handler/${scheme}`;
}
