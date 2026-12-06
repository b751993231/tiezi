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
        return `data:image/png;base64,${image.data}`;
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
    const base64 = dataUrl.replace(/^data:[^,]*,/, '');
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
