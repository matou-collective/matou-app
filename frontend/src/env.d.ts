/// <reference types="vite/client" />

interface ElectronAPI {
  isElectron: true;
  secureStorageGet(key: string): Promise<string | null>;
  secureStorageSet(key: string, value: string): Promise<void>;
  secureStorageRemove(key: string): Promise<void>;
  notify(payload: { title: string; body: string; data?: Record<string, string> }): void;
  onNotificationClicked(callback: (data: Record<string, string>) => void): void;
  onDeepLink(callback: (url: string) => void): void;
  registerSigninDoor?(door: string): Promise<boolean>;
}

interface Window {
  electronAPI?: ElectronAPI;
}

interface ImportMetaEnv {
  /** Environment: 'dev' | 'test' | 'prod' (default: 'dev') */
  readonly VITE_ENV?: string;
  /** Config server URL for development */
  readonly VITE_DEV_CONFIG_URL?: string;
  /** Config server URL for test environment */
  readonly VITE_TEST_CONFIG_URL?: string;
  /** Config server URL for production */
  readonly VITE_PROD_CONFIG_URL?: string;
  /** Backend API URL (Go server) */
  readonly VITE_BACKEND_URL?: string;
  /** Per-launch API token for the backend (dev/test fallback: 'matou-dev') */
  readonly VITE_API_TOKEN?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
