// App-wide orchestration: settings -> sync engine + relay client, clipboard
// capture on open, item actions. Platform pieces (system clipboard,
// notifications) are injected so the logic stays testable and the UI thin.
//
// Item mutations (pin / tags / delete / use-count) all work the same way:
// write the item into this device's local store with a fresh timestamp via
// upsertLocalItem — the next push ships it as a delta and the merge rule
// (newest timestamp wins) propagates it to every device.
import { E2eKeyring } from '../core/e2e';
import { syncContentHash } from '../core/hash';
import { NoticeGate, encodeNotice, webdavScope } from '../core/notices';
import { platformRandom } from '../core/random';
import { RelayClient, type RelaySocket } from '../relay/client';
import { ClipboardInbox, buildClipboardPayload } from '../relay/inbox';
import { SyncEngine, spaceKeyFor, syncKeyOf } from '../sync/engine';
import { lastAppliedMarkFor, pickAutoApplyCandidate, type LastAppliedMark } from '../sync/autoApply';
import { normalizeItem, type CloudItem, type SyncHead } from '../sync/types';
import { WebDavClient, normalizeBasePath } from '../sync/webdav';
import { asyncStorageKv, loadSettings, saveSettings, type Settings } from '../store/settings';
import { SyncGate } from './syncGate';
import { openReceivedFile, saveReceivedFile } from '../lan/receivedFiles';
import { applyConfigQr, type ConfigQrPayload } from '../store/configQr';
import {
  KEY_BACKUP_FILE,
  parseKeyBackupInfo,
  unwrapKeyBackup,
  wrapKeyBackup,
  type KeyBackupInfo,
} from '../store/keyBackup';

export type ClipboardAdapter = {
  getText(): Promise<string | null>;
  /** Current clipboard image as a data URL, or null. */
  getImageDataUrl(): Promise<string | null>;
  setText(text: string): Promise<void>;
  setImageDataUrl(dataUrl: string): Promise<void>;
};

export type NotifierAdapter = {
  /** Resident mode: show a notification whose action copies this content. */
  clipboardArrived(preview: string, itemKey: string): Promise<void>;
};

type Listener = () => void;

function uuidFromRandom(random: (n: number) => Uint8Array): string {
  const bytes = random(16);
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export class AppController {
  settings: Settings | null = null;
  items: CloudItem[] = [];
  syncing = false;
  lastSyncError: string | null = null;
  relayConnected = false;
  /**
   * Reinstall guard: the cloud folder already holds other devices' data
   * but this install has no E2E key. The sync engine stays off (this
   * device never registers or uploads) until a key arrives via backup
   * restore, QR scan or paste.
   */
  keyRecoveryNeeded = false;
  /** Public metadata of the cloud key backup, once fetched. */
  keyBackup: KeyBackupInfo | null = null;
  /** True while a key backup is created/restored (PBKDF2 takes a while). */
  keyBackupBusy = false;
  /** Outcome of the most recent sync run, shown as a status line in the UI. */
  lastSyncNotice: { at: number; text: string } | null = null;
  /**
   * Bumped when settings are replaced wholesale from outside the settings
   * form (QR scan, backup restore); the form resets itself when it moves.
   */
  settingsEpoch = 0;

  private engine: SyncEngine | null = null;
  private syncGate = new SyncGate();
  private relay: RelayClient | null = null;
  private inbox: ClipboardInbox | null = null;
  private noticeGate = new NoticeGate();
  private listeners = new Set<Listener>();
  /** Content of clipboard pushes received while resident, keyed for the copy action. */
  private pendingCopies = new Map<string, CloudItem>();

  constructor(
    private readonly clipboard: ClipboardAdapter,
    private readonly notifier: NotifierAdapter | null,
  ) {}

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(): void {
    for (const listener of this.listeners) listener();
  }

  async init(): Promise<void> {
    this.settings = await loadSettings();
    if (!this.settings.e2eKey && this.settings.webdavUrl) {
      this.keyRecoveryNeeded = await this.cloudHasDevices();
    }
    if (!this.keyRecoveryNeeded) {
      this.rebuildEngine();
      this.refreshItems();
      this.syncRelay();
    }
    this.emit();
    if (this.settings.webdavUrl) void this.keyBackupInfo();
  }

  /** True when head.json already lists at least one registered device. */
  private async cloudHasDevices(): Promise<boolean> {
    try {
      const client = this.davClient(null);
      const head = await client.getJson<SyncHead>(client.paths.head);
      return !!head && Object.keys(head.devices ?? {}).length > 0;
    } catch {
      // Unreachable or unreadable cloud: treat as a first device and let
      // the normal flow (and its own error reporting) take over.
      return false;
    }
  }

  private keyring(): E2eKeyring | null {
    if (!this.settings?.e2eKey) return null;
    return E2eKeyring.parse(this.settings.e2eKey);
  }

  private davClient(keys: E2eKeyring | null): WebDavClient {
    const s = this.settings!;
    return new WebDavClient({
      url: s.webdavUrl,
      username: s.webdavUsername,
      password: s.webdavPassword,
      basePath: s.webdavBasePath || 'tiezi-sync',
      keys,
      fetchImpl: (url, init) => fetch(url, init as RequestInit),
    });
  }

  private rebuildEngine(): void {
    const s = this.settings!;
    if (!s.webdavUrl || this.keyRecoveryNeeded) {
      this.engine = null;
      return;
    }
    const client = this.davClient(this.keyring());
    const engine = new SyncEngine({
      client,
      kv: asyncStorageKv,
      deviceId: s.deviceId,
      spaceKey: spaceKeyFor(s.webdavUrl, s.webdavUsername, s.webdavBasePath || 'tiezi-sync'),
      random: platformRandom,
    });
    engine.onUploaded = () => this.notifyPeers();
    engine.onBackgroundUpdate = () => this.refreshItems();
    this.engine = engine;
  }

  private refreshItems(): void {
    void this.engine?.mergedItems().then((items) => {
      this.items = items;
      this.emit();
    });
  }

  get syncEngine(): SyncEngine | null {
    return this.engine;
  }

  private postSyncNotice(text: string): void {
    this.lastSyncNotice = { at: Date.now(), text };
    this.emit();
  }

  /** Full sync: pull remote changes, then push local ones. */
  async syncNow(): Promise<void> {
    // Every run leaves a visible outcome — including the runs that cannot
    // start, which used to no-op silently and looked like a dead button.
    if (this.keyRecoveryNeeded) {
      this.postSyncNotice('同步已暂停：请先恢复密钥');
      return;
    }
    if (!this.engine) {
      this.postSyncNotice('尚未配置同步');
      return;
    }
    // Requests that arrive while a sync is already running go through
    // the gate, which queues one more pass instead of dropping them:
    // the running pass started before the change that prompted the
    // request (a fresh capture is upserted only after the opening pass,
    // then asks for its upload pass) and cannot pick that change up.
    const engine = this.engine;
    this.syncing = true;
    try {
      await this.syncGate.run(async () => {
        this.lastSyncError = null;
        this.emit();
        try {
          await engine.sync();
          this.refreshItems();
          await this.autoApplyLatestSyncedItem();
          this.postSyncNotice('同步完成');
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          this.lastSyncError = message;
          this.postSyncNotice(`同步失败：${message}`);
        }
      });
    } finally {
      this.syncing = this.syncGate.isRunning;
      this.emit();
    }
  }

  /**
   * After a sync, put the newest peer item on the system clipboard so it
   * can be pasted into another app immediately — the behaviour the relay
   * path already has for live frames, extended to WebDAV sync. Runs only
   * from syncNow, which only runs in the foreground, where Android lets
   * an app write the clipboard. Best effort: a failure here never fails
   * the sync itself, and the applied mark is persisted only after the
   * write landed (a failed write is retried by a later sync).
   */
  private async autoApplyLatestSyncedItem(): Promise<void> {
    const engine = this.engine;
    const settings = this.settings;
    if (!engine || !settings) return;
    try {
      const [merged, local] = await Promise.all([engine.mergedItems(), engine.loadLocalItems()]);
      const localKeys = new Set<string>();
      for (const item of local) {
        const syncKey = syncKeyOf(item);
        if (syncKey) localKeys.add(syncKey);
      }
      const last: LastAppliedMark | null = settings.lastAppliedSyncKey
        ? { syncKey: settings.lastAppliedSyncKey, at: settings.lastAppliedAt }
        : null;
      const candidate = pickAutoApplyCandidate(merged, localKeys, last);
      if (!candidate) return;
      // Same write as copyItem: hydrate blob payloads first.
      const resolved = await engine.hydrateItem(candidate);
      if (resolved.content_type === 'image') {
        await this.clipboard.setImageDataUrl(resolved.content);
      } else {
        await this.clipboard.setText(resolved.content);
      }
      const mark = lastAppliedMarkFor(candidate);
      if (mark) await this.persistLastApplied(mark);
    } catch {
      // Clipboard write / blob fetch failed: leave the mark untouched.
    }
  }

  private async persistLastApplied(mark: LastAppliedMark): Promise<void> {
    if (!this.settings) return;
    this.settings = { ...this.settings, lastAppliedSyncKey: mark.syncKey, lastAppliedAt: mark.at };
    await saveSettings(this.settings);
  }

  /**
   * On app open: sync, and capture the phone's current clipboard into
   * history alongside it (not one after the other). Text and image are
   * both captured; Android only lets a foreground app read the
   * clipboard, which is exactly this moment.
   */
  async captureClipboardAndSync(): Promise<void> {
    // The sync starts immediately and the clipboard read runs alongside
    // it, not in front of it: what the user opened the app for is the
    // peer's newest content, and making the download queue behind a
    // local clipboard read (which Android can stall) only added dead
    // time. The capture's store WRITE still waits for the sync to
    // finish — the engine rewrites the local store while publishing,
    // and an upsert landing mid-sync would be overwritten.
    const syncDone = this.syncNow();
    let captured: CloudItem | null = null;
    if (this.engine) {
      try {
        const image = await this.clipboard.getImageDataUrl().catch(() => null);
        const text = image ? null : await this.clipboard.getText().catch(() => null);
        captured = image
          ? normalizeItem({ content_type: 'image', content: image, source_app: 'Android 剪贴板' })
          : text
            ? normalizeItem({ content_type: 'text', content: text, source_app: 'Android 剪贴板' })
            : null;
      } catch {
        // Clipboard capture is best-effort; sync still runs.
      }
    }
    await syncDone;
    let freshText: string | null = null;
    if (captured && this.engine) {
      try {
        // Skip the upsert when this exact content is already in the
        // local store: re-capturing it would re-stamp it with the
        // current time on every app open, parking a stale local item
        // on top of the merged history forever and blocking every
        // peer item the sync brings in.
        const key = syncKeyOf(captured);
        const local = await this.engine.loadLocalItems();
        if (captured.content_type === 'text') freshText = captured.content;
        if (!key || !local.some((entry) => syncKeyOf(entry) === key)) {
          await this.engine.upsertLocalItem(captured);
          // Upload the fresh capture promptly instead of leaving it
          // for whenever the next sync happens to run.
          await this.syncNow();
        }
      } catch {
        // Best-effort, same as the capture itself.
      }
    }
    // A fresh text capture also goes out over the relay right away:
    // waiting for the desktop's next WebDAV poll instead is what made
    // phone -> desktop copies take minutes.
    if (freshText && this.relay) {
      try {
        const payload = buildClipboardPayload(freshText, this.keyring(), platformRandom, Date.now());
        await this.relay.send('clipboard', payload);
      } catch {
        // Relay unreachable: the WebDAV copy is already on its way.
      }
    }
  }

  // ---- item actions -------------------------------------------------------

  async copyItem(item: CloudItem): Promise<void> {
    if (item.content_type === 'file' && this.engine) {
      // File records carry the file bytes in a blob: download into the
      // received-files list and open it, instead of copying the
      // desktop path as text.
      const bytes = await this.engine.downloadContentBlob(item);
      if (!bytes) {
        this.postSyncNotice('这个文件还没同步到手机（电脑端需更新到新版）');
        return;
      }
      const name = item.preview || item.content.split(/[\\/]/).pop() || 'file';
      const record = await saveReceivedFile({
        messageId: item.timestamp,
        name,
        msgType: 'file',
        senderName: item.source_app || '电脑',
        bytes,
      });
      this.postSyncNotice(`已下载到接收文件：${record.name}`);
      await openReceivedFile(record).catch(() => {});
      return;
    }
    const resolved = this.engine ? await this.engine.hydrateItem(item) : item;
    if (resolved.content_type === 'image') {
      await this.clipboard.setImageDataUrl(resolved.content);
    } else {
      await this.clipboard.setText(resolved.content);
    }
    void this.engine?.upsertLocalItem({
      ...item,
      use_count: item.use_count + 1,
      last_used_at: Date.now(),
      sort_at: Date.now(),
    });
  }

  async togglePin(item: CloudItem): Promise<void> {
    if (!this.engine) return;
    const items = await this.engine.mergedItems();
    const maxOrder = items.reduce((max, entry) => Math.max(max, entry.pinned_order), 0);
    await this.engine.upsertLocalItem({
      ...item,
      is_pinned: !item.is_pinned,
      pinned_order: !item.is_pinned ? maxOrder + 1 : 0,
      timestamp: Date.now(),
    });
    this.refreshItems();
  }

  async setTags(item: CloudItem, tags: string[]): Promise<void> {
    if (!this.engine) return;
    await this.engine.upsertLocalItem({
      ...item,
      tags,
      tags_updated_at: Date.now(),
      timestamp: Date.now(),
    });
    this.refreshItems();
  }

  async removeItem(item: CloudItem): Promise<void> {
    if (!this.engine) return;
    const now = Date.now();
    await this.engine.upsertLocalItem({ ...item, deleted_at: now, timestamp: now });
    this.refreshItems();
  }

  /** Send the phone's current clipboard text to paired desktops via the relay. */
  async sendCurrentClipboard(): Promise<boolean> {
    const text = await this.clipboard.getText().catch(() => null);
    if (!text || !this.relay) return false;
    const payload = buildClipboardPayload(text, this.keyring(), platformRandom, Date.now());
    return this.relay.send('clipboard', payload);
  }

  // ---- relay --------------------------------------------------------------

  private syncRelay(): void {
    const s = this.settings!;
    this.relay?.stop();
    this.relay = null;
    this.relayConnected = false;
    if (this.keyRecoveryNeeded) return;
    if (!s.relayUrl || !s.relayToken) return;
    this.inbox = new ClipboardInbox(this.keyring());
    this.relay = new RelayClient({
      url: s.relayUrl,
      token: s.relayToken,
      deviceId: s.deviceId,
      createSocket: (url) => new WebSocket(url) as unknown as RelaySocket,
      onClipboard: (data) => void this.handleClipboardFrame(data),
      onNotice: (data) => this.handleNotice(data),
      onStatusChange: (connected) => {
        this.relayConnected = connected;
        this.emit();
      },
      onConnected: () => void this.syncNow(),
    });
    this.relay.start();
  }

  private async handleClipboardFrame(raw: string): Promise<void> {
    if (!this.inbox) return;
    const message = this.inbox.accept(raw, Date.now());
    if (!message) return;
    const text = message.content;
    await this.clipboard.setText(text);
    const item = normalizeItem({
      content_type: 'text',
      content: text,
      source_app: '电脑推送',
    });
    if (this.engine) {
      await this.engine.upsertLocalItem(item);
      this.refreshItems();
    }
    if (this.settings?.residentEnabled && this.notifier) {
      const key = `${item.content_type}:${syncContentHash('text', text)}`;
      this.pendingCopies.set(key, item);
      await this.notifier.clipboardArrived(item.preview || text.slice(0, 60), key);
    }
  }

  /** Copy action from a resident-mode notification. */
  async copyPending(key: string): Promise<void> {
    const item = this.pendingCopies.get(key);
    if (item) await this.copyItem(item);
  }

  private currentScope(): string | null {
    const s = this.settings!;
    if (!s.webdavUrl) return null;
    return webdavScope(s.webdavUrl, s.webdavUsername, s.webdavBasePath || 'tiezi-sync');
  }

  private handleNotice(raw: string): void {
    const scope = this.currentScope();
    if (!scope) return;
    if (this.noticeGate.accept(raw, scope, this.settings!.deviceId)) {
      void this.syncNow();
    }
  }

  private notifyPeers(): void {
    const s = this.settings!;
    const scope = this.currentScope();
    if (!this.relay || !scope) return;
    this.relay.send('notice', encodeNotice(scope, s.deviceId, uuidFromRandom(platformRandom)));
  }

  // ---- settings -----------------------------------------------------------

  async updateSettings(next: Settings): Promise<void> {
    const wasRecovery = this.keyRecoveryNeeded;
    // The auto-apply mark only ever moves forward. A settings form works
    // from a snapshot of the settings, so saving the form must not roll
    // the mark back — that would re-apply an already-applied item once.
    if (this.settings && this.settings.lastAppliedAt > next.lastAppliedAt) {
      next = {
        ...next,
        lastAppliedSyncKey: this.settings.lastAppliedSyncKey,
        lastAppliedAt: this.settings.lastAppliedAt,
      };
    }
    this.settings = next;
    // A key arriving by any route (paste, generate, QR, backup restore)
    // ends the reinstall pause; the engine built below starts syncing.
    if (next.e2eKey) this.keyRecoveryNeeded = false;
    await saveSettings(next);
    this.rebuildEngine();
    this.refreshItems();
    this.syncRelay();
    this.emit();
    if (wasRecovery && !this.keyRecoveryNeeded) void this.syncNow();
  }

  async applyScannedConfig(payload: ConfigQrPayload): Promise<void> {
    if (!this.settings) return;
    await this.updateSettings(applyConfigQr(this.settings, payload));
    this.settingsEpoch += 1;
    this.emit();
    await this.syncNow();
  }

  // ---- key backup (passphrase-wrapped, on WebDAV) ------------------------

  private keyBackupPath(): string {
    const s = this.settings!;
    return `${normalizeBasePath(s.webdavBasePath || 'tiezi-sync')}/${KEY_BACKUP_FILE}`;
  }

  /** Fetch the cloud key backup's public metadata into `keyBackup`. */
  async keyBackupInfo(): Promise<KeyBackupInfo | null> {
    if (!this.settings?.webdavUrl) return null;
    try {
      const text = await this.davClient(null).getText(this.keyBackupPath());
      this.keyBackup = text ? parseKeyBackupInfo(text) : null;
    } catch {
      this.keyBackup = null;
    }
    this.emit();
    return this.keyBackup;
  }

  /** Wrap this device's current key under the passphrase and upload it. */
  async createKeyBackup(passphrase: string): Promise<string> {
    const ring = this.keyring();
    if (!ring) throw new Error('本机还没有密钥，无法创建备份');
    this.keyBackupBusy = true;
    this.emit();
    try {
      const text = await wrapKeyBackup(ring.masterText, passphrase, platformRandom);
      await this.davClient(null).putText(this.keyBackupPath(), text);
      await this.keyBackupInfo();
      return ring.fingerprint;
    } finally {
      this.keyBackupBusy = false;
      this.emit();
    }
  }

  /**
   * Restore the key from the cloud backup: unwrap, adopt it as this
   * device's key (ending any reinstall pause) and sync.
   */
  async restoreKeyBackup(passphrase: string): Promise<string> {
    this.keyBackupBusy = true;
    this.emit();
    try {
      const text = await this.davClient(null).getText(this.keyBackupPath());
      if (!text) throw new Error('云端还没有密钥备份');
      const masterText = await unwrapKeyBackup(text, passphrase);
      await this.updateSettings({ ...this.settings!, e2eKey: masterText });
      this.settingsEpoch += 1;
      this.emit();
      await this.syncNow();
      return E2eKeyring.parse(masterText)!.fingerprint;
    } finally {
      this.keyBackupBusy = false;
      this.emit();
    }
  }
}
