// Platform adapters injected into AppController: the system clipboard and
// the resident-mode notification (with its one-tap "复制" action).
import * as Clipboard from 'expo-clipboard';
import * as Notifications from 'expo-notifications';
import type { ClipboardAdapter, NotifierAdapter } from '../state/appController';

export const clipboardAdapter: ClipboardAdapter = {
  async getText() {
    const text = await Clipboard.getStringAsync();
    return text ? text : null;
  },
  async getImageDataUrl() {
    try {
      const image = await Clipboard.getImageAsync({ format: 'png' });
      if (image && typeof image.data === 'string' && image.data) {
        // Depending on platform/version Expo returns either a bare
        // base64 payload or a full data URL. Prepending the prefix to
        // the latter doubled it ("data:...;base64,data:...;base64,..."),
        // a string no image decoder on either end accepts.
        return image.data.startsWith('data:')
          ? image.data
          : `data:image/png;base64,${image.data}`;
      }
    } catch {
      // No image on the clipboard (or the platform refused).
    }
    return null;
  },
  async setText(text: string) {
    await Clipboard.setStringAsync(text);
  },
  async setImageDataUrl(dataUrl: string) {
    // Strip every leading data-URL prefix, not just one: items stored
    // by the double-prefix build would otherwise hand Expo a payload
    // that still starts with "data:" and is not valid base64.
    let base64 = dataUrl;
    while (base64.startsWith('data:')) {
      const comma = base64.indexOf(',');
      if (comma < 0) break;
      base64 = base64.slice(comma + 1);
    }
    await Clipboard.setImageAsync(base64);
  },
};

export const NOTIFICATION_CATEGORY = 'tiez-clipboard';
export const NOTIFICATION_COPY_ACTION = 'copy';

export async function initNotifications(): Promise<void> {
  Notifications.setNotificationHandler({
    handleNotification: async () => ({
      shouldShowBanner: true,
      shouldShowList: true,
      shouldPlaySound: false,
      shouldSetBadge: false,
    }),
  });
  await Notifications.setNotificationCategoryAsync(NOTIFICATION_CATEGORY, [
    {
      identifier: NOTIFICATION_COPY_ACTION,
      buttonTitle: '复制',
      options: { opensAppToForeground: true },
    },
  ]);
  await Notifications.requestPermissionsAsync();
}

export const notifierAdapter: NotifierAdapter = {
  async clipboardArrived(preview: string, itemKey: string) {
    await Notifications.scheduleNotificationAsync({
      content: {
        title: '收到电脑的剪贴板',
        body: preview,
        categoryIdentifier: NOTIFICATION_CATEGORY,
        data: { itemKey },
      },
      trigger: null,
    });
  },
};
