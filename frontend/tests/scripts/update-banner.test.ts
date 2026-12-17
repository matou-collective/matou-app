// @vitest-environment happy-dom
//
// The Electron "restart to update" banner must show whenever an update has
// finished downloading, regardless of whether the download completed before or
// after the banner mounted. Before #895 the banner relied only on a one-shot
// `update-downloaded` IPC event; a download that finished before the renderer
// mounted sent the signal to nobody and the banner never appeared.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mount, flushPromises } from '@vue/test-utils';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const { default: UpdateBanner } = await import('../../src/components/base/UpdateBanner.vue');

interface FakeElectronAPI {
  isElectron: true;
  onUpdateDownloaded: (cb: () => void) => void;
  isUpdateDownloaded: () => Promise<boolean>;
  installUpdate: () => Promise<void>;
}

// Build a fake preload bridge. `downloaded` seeds the mount-time query;
// `fire()` simulates the one-shot event arriving later.
function fakeAPI(downloaded: boolean) {
  let listener: (() => void) | null = null;
  const installUpdate = vi.fn().mockResolvedValue(undefined);
  const api: FakeElectronAPI = {
    isElectron: true,
    onUpdateDownloaded: (cb: () => void) => {
      listener = cb;
    },
    isUpdateDownloaded: () => Promise.resolve(downloaded),
    installUpdate,
  };
  return { api, fire: () => listener?.(), installUpdate };
}

describe('UpdateBanner (Electron)', () => {
  beforeEach(() => {
    vi.stubGlobal('window', window);
  });
  afterEach(() => {
    delete (window as unknown as { electronAPI?: unknown }).electronAPI;
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('shows the banner when an update was already downloaded before it mounted', async () => {
    const { api } = fakeAPI(true);
    (window as unknown as { electronAPI: FakeElectronAPI }).electronAPI = api;
    const w = mount(UpdateBanner);
    await flushPromises();
    expect(w.text()).toContain('A new version is available.');
  });

  it('shows the banner when the update-downloaded event fires after it mounted', async () => {
    const { api, fire } = fakeAPI(false);
    (window as unknown as { electronAPI: FakeElectronAPI }).electronAPI = api;
    const w = mount(UpdateBanner);
    await flushPromises();
    expect(w.find('.update-banner').exists()).toBe(false);
    fire();
    await flushPromises();
    expect(w.text()).toContain('A new version is available.');
  });

  it('stays hidden when no update is downloaded', async () => {
    const { api } = fakeAPI(false);
    (window as unknown as { electronAPI: FakeElectronAPI }).electronAPI = api;
    const w = mount(UpdateBanner);
    await flushPromises();
    expect(w.find('.update-banner').exists()).toBe(false);
  });

  it('Restart Now asks the main process to install', async () => {
    const { api, installUpdate } = fakeAPI(true);
    (window as unknown as { electronAPI: FakeElectronAPI }).electronAPI = api;
    const w = mount(UpdateBanner);
    await flushPromises();
    await w.get('button.update-banner-restart').trigger('click');
    expect(installUpdate).toHaveBeenCalled();
  });

  it('stays hidden outside Electron (no preload bridge)', async () => {
    const w = mount(UpdateBanner);
    await flushPromises();
    expect(w.find('.update-banner').exists()).toBe(false);
  });

  it('does not throw when an older preload bridge omits the query method', async () => {
    // An older Electron shell exposes onUpdateDownloaded/installUpdate but not
    // isUpdateDownloaded; the mount-time query must be guarded so it degrades to
    // the listen-only path rather than crashing the mounted batch.
    const { api, fire } = fakeAPI(true);
    delete (api as Partial<FakeElectronAPI>).isUpdateDownloaded;
    (window as unknown as { electronAPI: FakeElectronAPI }).electronAPI = api;
    const w = mount(UpdateBanner);
    await flushPromises();
    expect(w.find('.update-banner').exists()).toBe(false);
    fire();
    await flushPromises();
    expect(w.text()).toContain('A new version is available.');
  });
});

// Source-level checks of the main-process latch + its query handler and the
// preload bridge method. The component tests above exercise the renderer against
// a hand-written fake; these pin the Electron side so dropping the latch or the
// handler is caught here (#895).
describe('the Electron main process latches and exposes the downloaded state', () => {
  const read = (rel: string) => readFileSync(join(__dirname, '../..', rel), 'utf8');

  it('electron-main latches update-downloaded and answers is-update-downloaded', () => {
    const main = read('src-electron/electron-main.ts');
    // The update-downloaded handler sets the latch...
    expect(main).toMatch(/update-downloaded['"][^)]*\)\s*=>\s*\{[\s\S]*?updateDownloaded\s*=\s*true/);
    // ...and a query handler returns it.
    expect(main).toMatch(/ipcMain\.handle\(\s*['"]is-update-downloaded['"]\s*,\s*\(\)\s*=>\s*updateDownloaded\s*\)/);
  });

  it('the preload bridge exposes isUpdateDownloaded as an invoke of that channel', () => {
    const preload = read('src-electron/electron-preload.ts');
    expect(preload).toMatch(/isUpdateDownloaded:\s*\(\)\s*=>\s*ipcRenderer\.invoke\(\s*['"]is-update-downloaded['"]\s*\)/);
  });
});
