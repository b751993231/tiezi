import { useEffect, useRef, useState } from 'react';
import {
  Alert,
  Pressable,
  ScrollView,
  StyleSheet,
  Switch,
  Text,
  TextInput,
  View,
} from 'react-native';
import * as Clipboard from 'expo-clipboard';
import { E2eKeyring } from '../core/e2e';
import { platformRandom } from '../core/random';
import {
  isResidentServiceRunning,
  residentAvailable,
  startResidentService,
  stopResidentService,
} from '../../modules/tiezi-resident/src/index';
import type { AppController } from '../state/appController';
import { normalizeE2eKey } from '../store/configQr';
import type { Settings } from '../store/settings';

function Field({
  label,
  value,
  onChangeText,
  secure,
  placeholder,
}: {
  label: string;
  value: string;
  onChangeText: (v: string) => void;
  secure?: boolean;
  placeholder?: string;
}) {
  return (
    <View style={styles.field}>
      <Text style={styles.label}>{label}</Text>
      <TextInput
        style={styles.input}
        value={value}
        onChangeText={onChangeText}
        secureTextEntry={secure}
        placeholder={placeholder}
        autoCapitalize="none"
        autoCorrect={false}
      />
    </View>
  );
}

export function SettingsScreen({
  controller,
  onScanConfig,
}: {
  controller: AppController;
  onScanConfig: () => void;
}) {
  const [draft, setDraft] = useState<Settings | null>(null);
  const [keyDraft, setKeyDraft] = useState('');
  const [serviceRunning, setServiceRunning] = useState(false);
  const [savedHint, setSavedHint] = useState(false);
  const [backupPass, setBackupPass] = useState('');
  const [backupPassConfirm, setBackupPassConfirm] = useState('');
  const [restorePass, setRestorePass] = useState('');
  const [showKey, setShowKey] = useState(false);
  /** True once the user types into the form; their edits win over refreshes. */
  const dirtyRef = useRef(false);
  /** The settings object the draft was last synced from (identity-tracked). */
  const syncedSettingsRef = useRef<Settings | null>(null);
  const seenEpochRef = useRef(controller.settingsEpoch);

  // Follow controller.settings (first load, our own saves) until the user
  // starts typing; after that the draft is theirs until they save.
  useEffect(() => {
    const s = controller.settings;
    if (!s || syncedSettingsRef.current === s) return;
    syncedSettingsRef.current = s;
    if (!dirtyRef.current) setDraft({ ...s });
  }, [controller.settings]);

  // A QR scan or backup restore replaces settings wholesale from outside
  // this form: reset the draft to the new settings, edits or not.
  useEffect(() => {
    if (controller.settingsEpoch === seenEpochRef.current) return;
    seenEpochRef.current = controller.settingsEpoch;
    if (controller.settings) {
      syncedSettingsRef.current = controller.settings;
      dirtyRef.current = false;
      setDraft({ ...controller.settings });
    }
  }, [controller.settingsEpoch, controller.settings]);

  const edit = (patch: Partial<Settings>) => {
    dirtyRef.current = true;
    setDraft((prev) => (prev ? { ...prev, ...patch } : prev));
  };

  useEffect(() => {
    void controller.keyBackupInfo();
  }, [controller]);

  useEffect(() => {
    void isResidentServiceRunning().then(setServiceRunning);
  }, []);

  if (!draft) return null;

  const keyring = draft.e2eKey ? E2eKeyring.parse(draft.e2eKey) : null;
  const keyBackup = controller.keyBackup;
  const backupStale = !!keyBackup && !!keyring && keyBackup.fingerprint !== keyring.fingerprint;

  const save = async (next: Settings) => {
    setDraft(next);
    try {
      await controller.updateSettings(next);
    } catch (err) {
      Alert.alert('保存失败', err instanceof Error ? err.message : String(err));
      return;
    }
    dirtyRef.current = false;
    setSavedHint(true);
    setTimeout(() => setSavedHint(false), 2000);
  };

  const createBackup = async () => {
    if (controller.keyBackupBusy) return;
    if (!backupPass) {
      Alert.alert('口令不能为空', '请先设置一个备份口令。');
      return;
    }
    if (backupPass !== backupPassConfirm) {
      Alert.alert('两次口令不一致', '请重新输入备份口令。');
      return;
    }
    try {
      const fingerprint = await controller.createKeyBackup(backupPass);
      setBackupPass('');
      setBackupPassConfirm('');
      Alert.alert('密钥备份已保存', `指纹 ${fingerprint}。以后重装时输这个口令就能找回密钥。`);
    } catch (err) {
      Alert.alert('备份失败', err instanceof Error ? err.message : String(err));
    }
  };

  const restoreBackup = async () => {
    if (controller.keyBackupBusy) return;
    if (!restorePass) {
      Alert.alert('口令不能为空', '请输入创建备份时设置的口令。');
      return;
    }
    try {
      const fingerprint = await controller.restoreKeyBackup(restorePass);
      setRestorePass('');
      // restoreKeyBackup bumps controller.settingsEpoch; the effect above
      // resets the draft to the restored settings and clears the dirty flag.
      Alert.alert('密钥已恢复', `指纹 ${fingerprint}，已存入本机，同步恢复。`);
    } catch (err) {
      Alert.alert('恢复失败', err instanceof Error ? err.message : String(err));
    }
  };

  const copyKeyText = async () => {
    if (!draft.e2eKey) return;
    await Clipboard.setStringAsync(draft.e2eKey);
    Alert.alert('已复制', '请粘贴到可信的地方保存，不要发给任何人。');
  };

  const toggleResident = async (enabled: boolean) => {
    const next = { ...draft, residentEnabled: enabled };
    await save(next);
    if (enabled) {
      const ok = await startResidentService();
      setServiceRunning(ok);
      if (!ok) {
        Alert.alert('常驻服务未启动', residentAvailable ? '系统拒绝了前台服务。' : '当前环境没有原生模块（需正式构建安装）。');
      }
    } else {
      await stopResidentService();
      setServiceRunning(false);
    }
  };

  return (
    <ScrollView style={styles.root} contentContainerStyle={styles.content}>
      <Pressable style={[styles.button, styles.buttonPrimary]} onPress={onScanConfig}>
        <Text style={styles.buttonPrimaryText}>扫码导入电脑配置（推荐）</Text>
      </Pressable>
      <Text style={styles.hint}>
        在电脑端 铁子 设置里打开「手机接入」二维码，一次扫码即可带入同步地址、加密密钥和中转配置。下面也可以手动填写。
      </Text>

      <Text style={styles.section}>WebDAV</Text>
      <Field label="地址" value={draft.webdavUrl} onChangeText={(v) => edit({ webdavUrl: v })} placeholder="https://192.168.6.113:5006" />
      <Field label="账号" value={draft.webdavUsername} onChangeText={(v) => edit({ webdavUsername: v })} />
      <Field label="密码" value={draft.webdavPassword} onChangeText={(v) => edit({ webdavPassword: v })} secure />
      <Field label="同步目录" value={draft.webdavBasePath} onChangeText={(v) => edit({ webdavBasePath: v })} placeholder="tiezi-sync" />

      <Text style={styles.section}>实时中转</Text>
      <Field label="中转地址" value={draft.relayUrl} onChangeText={(v) => edit({ relayUrl: v })} placeholder="ws://192.168.6.2:8765" />
      <Field label="中转令牌" value={draft.relayToken} onChangeText={(v) => edit({ relayToken: v })} secure />

      <Text style={styles.section}>端到端加密</Text>
      {controller.keyRecoveryNeeded && (
        <View style={styles.banner}>
          <Text style={styles.bannerText}>
            云端已有其他设备的数据，但本机还没有密钥，同步已暂停。请先在下方从备份恢复密钥，或扫码 / 粘贴导入密钥，恢复后同步会自动开始。
          </Text>
        </View>
      )}
      {keyring ? (
        <Text style={styles.hint}>
          已启用。密钥指纹 {keyring.fingerprint}（应与电脑端一致）。密钥只存本机安全存储。
        </Text>
      ) : (
        <Text style={styles.hint}>尚未设置密钥：未加密的同步可读，但与开了加密的电脑端不互通。</Text>
      )}
      <Field label="导入密钥" value={keyDraft} onChangeText={setKeyDraft} placeholder="粘贴电脑端的加密密钥" />
      <View style={styles.row}>
        <Pressable
          style={styles.button}
          onPress={() => {
            const normalized = normalizeE2eKey(keyDraft);
            if (!normalized) {
              Alert.alert('密钥格式不对', '应为 43 个字符的 base64url 主密钥。');
              return;
            }
            setKeyDraft('');
            void save({ ...draft, e2eKey: normalized });
          }}
        >
          <Text>导入</Text>
        </Pressable>
        <Pressable
          style={styles.button}
          onPress={() => {
            const ring = E2eKeyring.generate(platformRandom);
            void save({ ...draft, e2eKey: ring.masterText });
            Alert.alert('已生成新密钥', '注意：与电脑端密钥不一致时两边无法互读，请优先用扫码从电脑导入。');
          }}
        >
          <Text>生成新密钥</Text>
        </Pressable>
        {draft.e2eKey ? (
          <Pressable
            style={styles.button}
            onPress={() => void save({ ...draft, e2eKey: null })}
          >
            <Text>清除</Text>
          </Pressable>
        ) : null}
      </View>
      {draft.e2eKey ? (
        <>
          <View style={styles.row}>
            <Pressable style={styles.button} onPress={() => setShowKey((v) => !v)}>
              <Text>{showKey ? '隐藏密钥串' : '显示密钥串'}</Text>
            </Pressable>
            {showKey && (
              <Pressable style={styles.button} onPress={() => void copyKeyText()}>
                <Text>复制密钥串</Text>
              </Pressable>
            )}
          </View>
          {showKey && (
            <>
              <Text selectable style={styles.keyText}>
                {draft.e2eKey}
              </Text>
              <Text style={styles.warnText}>
                警告：谁拿到这串字符，就能解密你的全部同步数据。只保存在可信的地方，不要发给任何人。
              </Text>
            </>
          )}
        </>
      ) : null}

      <Text style={styles.subSection}>密钥备份（口令加密，存 WebDAV）</Text>
      {controller.keyBackupBusy && (
        <Text style={styles.hint}>处理中…（手机上解开备份约需几十秒，请别关页面）</Text>
      )}
      {!draft.webdavUrl ? (
        <Text style={styles.hint}>先填好上面的 WebDAV 地址，密钥备份才有地方存。</Text>
      ) : keyBackup ? (
        <Text style={styles.hint}>
          云端已有备份：指纹 {keyBackup.fingerprint}，创建于{' '}
          {new Date(keyBackup.createdAt).toLocaleString()}。
        </Text>
      ) : (
        <Text style={styles.hint}>云端还没有密钥备份。</Text>
      )}
      {backupStale && (
        <Text style={styles.warnText}>备份里的密钥与本机当前密钥不一致，备份已过期，请更新备份。</Text>
      )}
      {keyring ? (
        <>
          <Field label="备份口令" value={backupPass} onChangeText={setBackupPass} secure placeholder="设置一个只有你知道的口令" />
          <Field label="再次输入口令" value={backupPassConfirm} onChangeText={setBackupPassConfirm} secure />
          <Pressable
            style={[styles.button, controller.keyBackupBusy && styles.buttonDisabled]}
            disabled={controller.keyBackupBusy}
            onPress={() => void createBackup()}
          >
            <Text>创建 / 更新密钥备份</Text>
          </Pressable>
          <Text style={styles.hint}>口令不存任何地方，忘了就解不开备份，请记牢。</Text>
        </>
      ) : (
        <Text style={styles.hint}>本机还没有密钥，先导入或生成密钥后才能创建备份。</Text>
      )}
      <Field label="恢复口令" value={restorePass} onChangeText={setRestorePass} secure placeholder="输入创建备份时的口令" />
      <Pressable
        style={[styles.button, controller.keyBackupBusy && styles.buttonDisabled]}
        disabled={controller.keyBackupBusy}
        onPress={() => void restoreBackup()}
      >
        <Text>从备份恢复密钥</Text>
      </Pressable>

      <Text style={styles.section}>后台常驻</Text>
      <View style={styles.switchRow}>
        <View style={styles.switchText}>
          <Text>常驻实时接收</Text>
          <Text style={styles.hint}>
            开启后前台服务保持中转连接，电脑复制会立刻推送到手机并给出通知，可在通知里一键复制。关闭时只在打开 App 时同步。
            {serviceRunning ? '（服务运行中）' : ''}
          </Text>
        </View>
        <Switch value={draft.residentEnabled} onValueChange={(v) => void toggleResident(v)} />
      </View>

      <Text style={styles.section}>本机</Text>
      <Field label="设备名称" value={draft.deviceName} onChangeText={(v) => edit({ deviceName: v })} />
      <Text style={styles.hint}>设备 ID：{draft.deviceId}</Text>

      <Pressable style={[styles.button, styles.buttonPrimary]} onPress={() => void save(draft)}>
        <Text style={styles.buttonPrimaryText}>保存设置</Text>
      </Pressable>
      {savedHint && <Text style={styles.savedHint}>已保存</Text>}
      <Pressable style={styles.button} onPress={() => void controller.captureClipboardAndSync()}>
        <Text>立即同步</Text>
      </Pressable>
      {controller.lastSyncNotice && (
        <Text style={styles.syncNotice}>{controller.lastSyncNotice.text}</Text>
      )}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1 },
  content: { padding: 12, gap: 10 },
  section: { fontSize: 15, fontWeight: '600', marginTop: 8 },
  field: { gap: 4 },
  label: { fontSize: 13, color: '#475467' },
  input: {
    borderWidth: 1,
    borderColor: '#c8ccd4',
    borderRadius: 8,
    paddingHorizontal: 10,
    paddingVertical: 8,
    fontSize: 15,
  },
  hint: { color: '#667085', fontSize: 13, lineHeight: 19 },
  subSection: { fontSize: 14, fontWeight: '600', marginTop: 10 },
  banner: {
    backgroundColor: '#fef0c7',
    borderWidth: 1,
    borderColor: '#f79009',
    borderRadius: 8,
    padding: 10,
  },
  bannerText: { color: '#93370d', fontSize: 13, lineHeight: 19 },
  warnText: { color: '#b42318', fontSize: 13, lineHeight: 19 },
  keyText: { fontFamily: 'monospace', fontSize: 13, lineHeight: 19 },
  savedHint: { color: '#12805c', fontSize: 13, textAlign: 'center' },
  syncNotice: { color: '#667085', fontSize: 13, textAlign: 'center' },
  buttonDisabled: { opacity: 0.5 },
  button: {
    paddingHorizontal: 14,
    paddingVertical: 9,
    borderRadius: 8,
    borderWidth: 1,
    borderColor: '#c8ccd4',
    alignItems: 'center',
  },
  buttonPrimary: { backgroundColor: '#1f6feb', borderColor: '#1f6feb' },
  buttonPrimaryText: { color: '#fff' },
  row: { flexDirection: 'row', gap: 8 },
  switchRow: { flexDirection: 'row', gap: 10, alignItems: 'flex-start' },
  switchText: { flex: 1, gap: 2 },
});
