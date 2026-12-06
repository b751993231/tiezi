// App settings. Non-secret fields live in AsyncStorage; the WebDAV
// password, the relay token and the E2E master key live in SecureStore
// (Keychain / Keystore) and nowhere else.
import AsyncStorage from '@react-native-async-storage/async-storage';
import * as SecureStore from 'expo-secure-store';
import { randomBytes } from '../core/random';

export type Settings = {
  webdavUrl: string;
  webdavUsername: string;
  webdavPassword: string;
  webdavBasePath: string;
  relayUrl: string;
  relayToken: string;
  e2eKey: string | null;
  residentEnabled: boolean;
  deviceId: string;
  deviceName: string;
  /** Sync key of the newest peer item already auto-written to the clipboard. */
  lastAppliedSyncKey: string;
  /** That item's timestamp when it was applied (see sync/autoApply). */
  lastAppliedAt: number;
};

const PLAIN_KEY = 'tiez.settings.v1';
const SECRET_WEBDAV_PASSWORD = 'tiez.webdav_password';
const SECRET_RELAY_TOKEN = 'tiez.relay_token';
const SECRET_E2E_KEY = 'tiez.e2e_key';

type PlainSettings = Omit<Settings, 'webdavPassword' | 'relayToken' | 'e2eKey'>;

export const DEFAULT_SETTINGS: Settings = {
  webdavUrl: '',
  webdavUsername: '',
  webdavPassword: '',
  webdavBasePath: 'tiezi-sync',
  relayUrl: '',
  relayToken: '',
  e2eKey: null,
  residentEnabled: false,
  deviceId: '',
  deviceName: '手机',
  lastAppliedSyncKey: '',
  lastAppliedAt: 0,
};

function randomToken(length: number): string {
  const bytes = randomBytes(length);
  let out = '';
  for (const b of bytes) out += b.toString(36).padStart(2, '0');
  return out.slice(0, length);
}

/** Stable per-install device id, e.g. mobile-k3x9p2-8f4d2c1a. */
export function generateDeviceId(): string {
  return `mobile-${randomToken(6)}-${randomToken(8)}`;
}

export async function loadSettings(): Promise<Settings> {
  const [plainRaw, password, token, e2eKey] = await Promise.all([
    AsyncStorage.getItem(PLAIN_KEY),
    SecureStore.getItemAsync(SECRET_WEBDAV_PASSWORD),
    SecureStore.getItemAsync(SECRET_RELAY_TOKEN),
    SecureStore.getItemAsync(SECRET_E2E_KEY),
  ]);
  let plain: Partial<PlainSettings> = {};
  if (plainRaw) {
    try {
      plain = JSON.parse(plainRaw) as Partial<PlainSettings>;
    } catch {
      plain = {};
    }
  }
  const settings: Settings = {
    ...DEFAULT_SETTINGS,
    ...plain,
    webdavPassword: password ?? '',
    relayToken: token ?? '',
    e2eKey: e2eKey ?? null,
  };
  if (!settings.deviceId) {
    settings.deviceId = generateDeviceId();
    await saveSettings(settings);
  }
  return settings;
}

export async function saveSettings(settings: Settings): Promise<void> {
  const plain: PlainSettings = {
    webdavUrl: settings.webdavUrl,
    webdavUsername: settings.webdavUsername,
    webdavBasePath: settings.webdavBasePath,
    relayUrl: settings.relayUrl,
    residentEnabled: settings.residentEnabled,
    deviceId: settings.deviceId,
    deviceName: settings.deviceName,
    lastAppliedSyncKey: settings.lastAppliedSyncKey,
    lastAppliedAt: settings.lastAppliedAt,
  };
  await AsyncStorage.setItem(PLAIN_KEY, JSON.stringify(plain));
  await Promise.all([
    settings.webdavPassword
      ? SecureStore.setItemAsync(SECRET_WEBDAV_PASSWORD, settings.webdavPassword)
      : SecureStore.deleteItemAsync(SECRET_WEBDAV_PASSWORD),
    settings.relayToken
      ? SecureStore.setItemAsync(SECRET_RELAY_TOKEN, settings.relayToken)
      : SecureStore.deleteItemAsync(SECRET_RELAY_TOKEN),
    settings.e2eKey
      ? SecureStore.setItemAsync(SECRET_E2E_KEY, settings.e2eKey)
      : SecureStore.deleteItemAsync(SECRET_E2E_KEY),
  ]);
}

/** AsyncStorage-backed KVStore for the sync engine (non-secret state). */
export const asyncStorageKv = {
  async get(key: string): Promise<string | null> {
    return AsyncStorage.getItem(`tiez.kv.${key}`);
  },
  async set(key: string, value: string): Promise<void> {
    await AsyncStorage.setItem(`tiez.kv.${key}`, value);
  },
  async remove(key: string): Promise<void> {
    await AsyncStorage.removeItem(`tiez.kv.${key}`);
  },
};
