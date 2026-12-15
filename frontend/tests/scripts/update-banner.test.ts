// @vitest-environment happy-dom
//
// The Electron "restart to update" banner must show whenever an update has
// finished downloading, regardless of whether the download completed before or
// after the banner mounted. Before #895 the banner relied only on a one-shot
// `update-downloaded` IPC event; a download that finished before the renderer
// mounted sent the signal to nobody and the banner never appeared.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mount, flushPromises } from '@vue/test-utils';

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
});
