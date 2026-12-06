import { useCallback, useEffect, useRef, useState } from 'react';
import { AppState, Pressable, StyleSheet, Text, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { StatusBar } from 'expo-status-bar';
import * as Notifications from 'expo-notifications';
import { AppController } from './src/state/appController';
import { HomeScreen } from './src/screens/HomeScreen';
import { SettingsScreen } from './src/screens/SettingsScreen';
import { TransferScreen } from './src/screens/TransferScreen';
import { ScannerScreen } from './src/screens/ScannerScreen';
import {
  NOTIFICATION_COPY_ACTION,
  clipboardAdapter,
  initNotifications,
  notifierAdapter,
} from './src/ui/adapters';
import { parseConfigQr } from './src/store/configQr';
import { getLaunchAction, startResidentService } from './modules/tiezi-resident/src/index';

type Tab = 'home' | 'transfer' | 'settings';
type ScanTarget = 'config' | 'lan' | null;

export default function App() {
  const controllerRef = useRef<AppController | null>(null);
  if (!controllerRef.current) {
    controllerRef.current = new AppController(clipboardAdapter, notifierAdapter);
  }
  const controller = controllerRef.current;
  const [, setTick] = useState(0);
  const [ready, setReady] = useState(false);
  const [tab, setTab] = useState<Tab>('home');
  const [scanTarget, setScanTarget] = useState<ScanTarget>(null);
  const [scannedPairing, setScannedPairing] = useState<string | null>(null);

  useEffect(() => controller.subscribe(() => setTick((t) => t + 1)), [controller]);

  useEffect(() => {
    void (async () => {
      await initNotifications().catch(() => undefined);
      await controller.init();
      setReady(true);
      // Resident mode: make sure the keep-alive service is actually up.
      if (controller.settings?.residentEnabled) {
        await startResidentService().catch(() => false);
      }
      // Open = sync: capture the phone's clipboard, pull, push.
      await controller.captureClipboardAndSync();
      // Quick-settings tile asked us to send the current clipboard.
      const action = await getLaunchAction().catch(() => null);
      if (action === 'send_clipboard') {
        await controller.sendCurrentClipboard();
      }
    })();
  }, [controller]);

  // Returning to the foreground re-syncs (clipboard reads are only allowed
  // while the app is in front anyway).
  useEffect(() => {
    const sub = AppState.addEventListener('change', (state) => {
      if (state === 'active') void controller.captureClipboardAndSync();
    });
    return () => sub.remove();
  }, [controller]);

  // Notification "复制" action (resident mode).
  useEffect(() => {
    const sub = Notifications.addNotificationResponseReceivedListener((response) => {
      if (response.actionIdentifier === NOTIFICATION_COPY_ACTION) {
        const key = response.notification.request.content.data?.itemKey;
        if (typeof key === 'string') void controller.copyPending(key);
      }
    });
    return () => sub.remove();
  }, [controller]);

  const handleScanned = useCallback(
    (data: string) => {
      const target = scanTarget;
      setScanTarget(null);
      if (target === 'config') {
        const payload = parseConfigQr(data);
        if (payload) {
          void controller.applyScannedConfig(payload);
        } else {
          // A config scan that isn't a config QR may still be a LAN pairing.
          setScannedPairing(data);
          setTab('transfer');
        }
      } else if (target === 'lan') {
        setScannedPairing(data);
        setTab('transfer');
      }
    },
    [controller, scanTarget],
  );

  if (!ready) {
    return (
      <SafeAreaView style={[styles.root, styles.center]}>
        <Text>加载中…</Text>
        <StatusBar style="auto" />
      </SafeAreaView>
    );
  }

  if (scanTarget) {
    return (
      <ScannerScreen
        title={scanTarget === 'config' ? '扫描电脑端的配置二维码' : '扫描电脑端的互传二维码'}
        onScanned={handleScanned}
        onCancel={() => setScanTarget(null)}
      />
    );
  }

  return (
    <SafeAreaView style={styles.root}>
      <StatusBar style="auto" />
      <View style={styles.header}>
        <Text style={styles.headerTitle}>铁子</Text>
        <Text style={styles.headerStatus}>
          {controller.syncing
            ? '同步中…'
            : controller.relayConnected
              ? '中转已连接'
              : '仅打开时同步'}
        </Text>
      </View>
      <View style={styles.body}>
        {tab === 'home' && <HomeScreen controller={controller} />}
        {tab === 'transfer' && (
          <TransferScreen
            controller={controller}
            onScanPairing={() => setScanTarget('lan')}
            scannedPairing={scannedPairing}
          />
        )}
        {tab === 'settings' && (
          <SettingsScreen controller={controller} onScanConfig={() => setScanTarget('config')} />
        )}
      </View>
      <View style={styles.tabBar}>
        {(
          [
            ['home', '剪贴板'],
            ['transfer', '互传'],
            ['settings', '设置'],
          ] as [Tab, string][]
        ).map(([key, label]) => (
          <Pressable key={key} style={styles.tab} onPress={() => setTab(key)}>
            <Text style={[styles.tabText, tab === key && styles.tabTextActive]}>{label}</Text>
          </Pressable>
        ))}
      </View>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: '#fff' },
  center: { alignItems: 'center', justifyContent: 'center' },
  header: {
    paddingHorizontal: 12,
    paddingVertical: 10,
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'baseline',
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: '#d0d5dd',
  },
  headerTitle: { fontSize: 17, fontWeight: '700' },
  headerStatus: { fontSize: 12, color: '#667085' },
  body: { flex: 1 },
  tabBar: {
    flexDirection: 'row',
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: '#d0d5dd',
  },
  tab: { flex: 1, alignItems: 'center', paddingVertical: 12 },
  tabText: { fontSize: 14, color: '#667085' },
  tabTextActive: { color: '#1f6feb', fontWeight: '600' },
});
