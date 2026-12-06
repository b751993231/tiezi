// JS side of the resident-mode native module. The native half only keeps
// the process alive (foreground service) and provides the quick-settings
// tile; all sync and relay logic stays in JS.
import { requireNativeModule } from 'expo-modules-core';

type TieziResidentNative = {
  startResidentService(): Promise<boolean>;
  stopResidentService(): Promise<boolean>;
  isResidentServiceRunning(): Promise<boolean>;
  /** Intent extra left by the quick-settings tile ("send_clipboard"). */
  getLaunchAction(): Promise<string | null>;
};

let native: TieziResidentNative | null = null;
try {
  native = requireNativeModule<TieziResidentNative>('TieziResident');
} catch {
  native = null;
}

/** True when the native module is linked (false in Expo Go / web). */
export const residentAvailable = native !== null;

export async function startResidentService(): Promise<boolean> {
  if (!native) return false;
  return native.startResidentService();
}

export async function stopResidentService(): Promise<boolean> {
  if (!native) return false;
  return native.stopResidentService();
}

export async function isResidentServiceRunning(): Promise<boolean> {
  if (!native) return false;
  return native.isResidentServiceRunning();
}

export async function getLaunchAction(): Promise<string | null> {
  if (!native) return null;
  return native.getLaunchAction();
}
