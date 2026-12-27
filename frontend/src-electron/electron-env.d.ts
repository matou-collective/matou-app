/**
 * TypeScript declarations for the Electron preload API.
 */
export interface ElectronAPI {
  isElectron: true;
  platform: string;
  // CPU architecture of this build (arm64 | x64)
  arch: string;
  getBackendPort: () => Promise<number>;
  getDataDir: () => Promise<string>;
  getApiToken: () => Promise<string>;
  secureStorageGet: (key: string) => Promise<string | null>;
  secureStorageSet: (key: string, value: string) => Promise<void>;
  secureStorageRemove: (key: string) => Promise<void>;
  notify: (payload: { title: string; body: string; data?: Record<string, string> }) => void;
  onNotificationClicked: (callback: (data: Record<string, string>) => void) => void;
  onDeepLink: (callback: (url: string) => void) => void;
  registerSigninDoor: (door: string) => Promise<boolean>;
}

declare global {
  interface Window {
    electronAPI?: ElectronAPI;
  }
}
