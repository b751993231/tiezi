// Received LAN-transfer files: persisted records + on-disk storage in the
// app's document directory. Files the PC sends stay listed, openable and
// exportable after the transfer instead of vanishing into the cache dir
// behind a one-shot share sheet.
import AsyncStorage from '@react-native-async-storage/async-storage';
import * as FileSystem from 'expo-file-system/legacy';
import * as IntentLauncher from 'expo-intent-launcher';
import * as Sharing from 'expo-sharing';
import { b64Encode } from '../core/bytes';

export type ReceivedFile = {
  /** Transfer message id on the desktop server. */
  messageId: number;
  name: string;
  size: number;
  msgType: string;
  senderName: string;
  /** When the download to this device finished (ms epoch). */
  receivedAt: number;
  /** file:// URI inside the app document directory. */
  localUri: string;
  mimeType: string;
};

const RECORDS_KEY = 'tiez.lan_received_files.v1';
const EXPORT_DIR_KEY = 'tiez.lan_export_dir.v1';
export const RECEIVED_DIR = `${FileSystem.documentDirectory ?? ''}lan-received/`;

/** Strip any directory part and characters Android/Windows filesystems reject. */
export function sanitizeFileName(raw: string): string {
  const base = raw.split(/[\\/]/).pop() ?? '';
  const cleaned = base
    .replace(/[<>:\"|?*\u0000-\u001f]/g, '_')
    .replace(/^\.+/, '')
    .trim();
  return cleaned || 'file';
}

const MIME_BY_EXT: Record<string, string> = {
  txt: 'text/plain',
  md: 'text/plain',
  pdf: 'application/pdf',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  bmp: 'image/bmp',
  svg: 'image/svg+xml',
  mp4: 'video/mp4',
  mov: 'video/quicktime',
  mkv: 'video/x-matroska',
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
  m4a: 'audio/mp4',
  zip: 'application/zip',
  rar: 'application/vnd.rar',
  '7z': 'application/x-7z-compressed',
  gz: 'application/gzip',
  doc: 'application/msword',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xls: 'application/vnd.ms-excel',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  ppt: 'application/vnd.ms-powerpoint',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  json: 'application/json',
  apk: 'application/vnd.android.package-archive',
};

export function mimeTypeOf(name: string, msgType: string): string {
  const ext = name.split('.').pop()?.toLowerCase() ?? '';
  if (MIME_BY_EXT[ext]) return MIME_BY_EXT[ext];
  if (msgType === 'image') return 'image/*';
  if (msgType === 'video') return 'video/*';
  return 'application/octet-stream';
}

export function formatFileSize(size: number): string {
  if (!Number.isFinite(size) || size < 0) return '未知大小';
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
  if (size < 1024 * 1024 * 1024) return `${(size / (1024 * 1024)).toFixed(1)} MB`;
  return `${(size / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

export function formatReceivedTime(epochMs: number): string {
  const d = new Date(epochMs);
  const now = new Date();
  const sameDay =
    d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate();
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  if (sameDay) return `今天 ${hh}:${mm}`;
  return `${d.getMonth() + 1}月${d.getDate()}日 ${hh}:${mm}`;
}

async function persistRecords(records: ReceivedFile[]): Promise<void> {
  await AsyncStorage.setItem(RECORDS_KEY, JSON.stringify(records));
}

async function readRecords(): Promise<ReceivedFile[]> {
  const raw = await AsyncStorage.getItem(RECORDS_KEY);
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as ReceivedFile[];
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

/** All received files whose bytes are still on disk, newest first. */
export async function loadReceivedFiles(): Promise<ReceivedFile[]> {
  const records = await readRecords();
  const alive: ReceivedFile[] = [];
  for (const record of records) {
    const info = await FileSystem.getInfoAsync(record.localUri);
    if (info.exists) alive.push(record);
  }
  if (alive.length !== records.length) await persistRecords(alive);
  return alive;
}

async function uniqueTargetPath(name: string): Promise<string> {
  const info = await FileSystem.getInfoAsync(RECEIVED_DIR);
  if (!info.exists) {
    await FileSystem.makeDirectoryAsync(RECEIVED_DIR, { intermediates: true });
  }
  const dot = name.lastIndexOf('.');
  const stem = dot > 0 ? name.slice(0, dot) : name;
  const ext = dot > 0 ? name.slice(dot) : '';
  let candidate = `${RECEIVED_DIR}${name}`;
  for (let n = 1; ; n++) {
    const existing = await FileSystem.getInfoAsync(candidate);
    if (!existing.exists) return candidate;
    candidate = `${RECEIVED_DIR}${stem} (${n})${ext}`;
  }
}

/** Write downloaded bytes into the received store and record them. */
export async function saveReceivedFile(input: {
  messageId: number;
  name: string;
  msgType: string;
  senderName: string;
  bytes: Uint8Array;
}): Promise<ReceivedFile> {
  const name = sanitizeFileName(input.name);
  const localUri = await uniqueTargetPath(name);
  await FileSystem.writeAsStringAsync(localUri, b64Encode(input.bytes), {
    encoding: FileSystem.EncodingType.Base64,
  });
  const record: ReceivedFile = {
    messageId: input.messageId,
    name: localUri.split('/').pop() ?? name,
    size: input.bytes.length,
    msgType: input.msgType,
    senderName: input.senderName,
    receivedAt: Date.now(),
    localUri,
    mimeType: mimeTypeOf(name, input.msgType),
  };
  const records = await readRecords();
  await persistRecords([record, ...records.filter((r) => r.messageId !== record.messageId)]);
  return record;
}

export async function deleteReceivedFile(record: ReceivedFile): Promise<void> {
  await FileSystem.deleteAsync(record.localUri, { idempotent: true });
  const records = await readRecords();
  await persistRecords(records.filter((r) => r.localUri !== record.localUri));
}

/**
 * Open a received file with the system's viewer (ACTION_VIEW on a
 * content:// URI). Falls back to the share sheet when no viewer accepts
 * the intent.
 */
export async function openReceivedFile(record: ReceivedFile): Promise<void> {
  try {
    const contentUri = await FileSystem.getContentUriAsync(record.localUri);
    // 1 = FLAG_GRANT_READ_URI_PERMISSION for the receiving app.
    await IntentLauncher.startActivityAsync('android.intent.action.VIEW', {
      data: contentUri,
      type: record.mimeType,
      flags: 1,
    });
    return;
  } catch {
    // No viewer / intent refused: fall through to the share sheet.
  }
  if (await Sharing.isAvailableAsync()) {
    await Sharing.shareAsync(record.localUri, {
      mimeType: record.mimeType,
      dialogTitle: `打开 ${record.name}`,
    });
    return;
  }
  throw new Error('没有可用的应用打开这个文件');
}

// ---- Save-to-visible-folder (Storage Access Framework) -------------------

/** The SAF directory URI the user picked for exports, if any. */
export async function loadExportDir(): Promise<string | null> {
  return AsyncStorage.getItem(EXPORT_DIR_KEY);
}

/** Ask the user for a folder once; the grant is kept for later exports. */
export async function chooseExportDir(): Promise<string | null> {
  const result = await FileSystem.StorageAccessFramework.requestDirectoryPermissionsAsync();
  if (!result.granted) return null;
  await AsyncStorage.setItem(EXPORT_DIR_KEY, result.directoryUri);
  return result.directoryUri;
}

/** Copy one received file into the SAF folder the user picked. */
export async function exportReceivedFile(record: ReceivedFile, dirUri: string): Promise<void> {
  const target = await FileSystem.StorageAccessFramework.createFileAsync(
    dirUri,
    record.name,
    record.mimeType,
  );
  const base64 = await FileSystem.readAsStringAsync(record.localUri, {
    encoding: FileSystem.EncodingType.Base64,
  });
  await FileSystem.StorageAccessFramework.writeAsStringAsync(target, base64, {
    encoding: FileSystem.EncodingType.Base64,
  });
}
