import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Alert,
  FlatList,
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import * as DocumentPicker from 'expo-document-picker';
import * as FileSystem from 'expo-file-system/legacy';
import * as ImagePicker from 'expo-image-picker';
import * as SecureStore from 'expo-secure-store';
import { b64Decode } from '../core/bytes';
import { platformRandom } from '../core/random';
import {
  LanClient,
  decodeSocketFrame,
  encodeSocketFrame,
  type TransferMessage,
} from '../lan/client';
import {
  chooseExportDir,
  deleteReceivedFile,
  exportReceivedFile,
  formatFileSize,
  formatReceivedTime,
  loadExportDir,
  loadReceivedFiles,
  openReceivedFile,
  saveReceivedFile,
  type ReceivedFile,
} from '../lan/receivedFiles';
import { lanSocketUrl, parsePairingUrl, type LanConnection } from '../lan/pairing';
import type { AppController } from '../state/appController';

const PAIRING_KEY = 'tiez.lan_pairing_url';

async function readChunk(uri: string, offset: number, length: number): Promise<Uint8Array> {
  const base64 = await FileSystem.readAsStringAsync(uri, {
    encoding: FileSystem.EncodingType.Base64,
    position: offset,
    length,
  });
  return b64Decode(base64) ?? new Uint8Array(0);
}

export function TransferScreen({
  controller,
  onScanPairing,
  scannedPairing,
}: {
  controller: AppController;
  onScanPairing: () => void;
  scannedPairing: string | null;
}) {
  const [connection, setConnection] = useState<LanConnection | null>(null);
  const [pasteValue, setPasteValue] = useState('');
  const [messages, setMessages] = useState<TransferMessage[]>([]);
  const [draft, setDraft] = useState('');
  const [status, setStatus] = useState('未连接');
  const [busy, setBusy] = useState(false);
  const [received, setReceived] = useState<ReceivedFile[]>([]);
  const [exportDir, setExportDir] = useState<string | null>(null);
  const clientRef = useRef<LanClient | null>(null);
  const socketRef = useRef<WebSocket | null>(null);
  const lastIdRef = useRef(0);

  const connect = useCallback(async (conn: LanConnection) => {
    setConnection(conn);
    const client = new LanClient({
      connection: conn,
      fetchImpl: (url, init) => fetch(url, init as RequestInit),
      random: platformRandom,
    });
    clientRef.current = client;
    setStatus('连接中…');
    try {
      const history = await client.poll(0);
      setMessages(history);
      lastIdRef.current = history.reduce((max, m) => Math.max(max, m.id), 0);
      setStatus('已连接');
    } catch (error) {
      setStatus(`连接失败：${error instanceof Error ? error.message : String(error)}`);
    }
    // Live channel: sealed binary frames when a session key is present.
    socketRef.current?.close();
    const socket = new WebSocket(lanSocketUrl(conn));
    socket.binaryType = 'arraybuffer';
    socketRef.current = socket;
    socket.onmessage = (event) => {
      try {
        const data = decodeSocketFrame(conn, event.data) as Record<string, unknown>;
        if (!data || typeof data !== 'object') return;
        if (data.type === 'ping' || data.type === 'identity') return;
        if (data.type === 'clear_history') {
          setMessages([]);
          lastIdRef.current = 0;
          return;
        }
        if (data.type === 'devices_update') return;
        const message = data as unknown as TransferMessage;
        if (typeof message.id === 'number') {
          lastIdRef.current = Math.max(lastIdRef.current, message.id);
          setMessages((prev) => (prev.some((m) => m.id === message.id) ? prev : [...prev, message]));
        }
      } catch {
        // Undecodable frame: ignore; polling below still reconciles.
      }
    };
  }, []);

  // Received files persist on disk + in AsyncStorage: load them (and the
  // chosen export folder) once, independent of the connection state.
  useEffect(() => {
    void loadReceivedFiles()
      .then(setReceived)
      .catch(() => undefined);
    void loadExportDir()
      .then(setExportDir)
      .catch(() => undefined);
  }, []);

  const receivedById = useMemo(
    () => new Map(received.map((r) => [r.messageId, r])),
    [received],
  );

  // Restore a saved pairing on mount; accept a fresh scan when it arrives.
  useEffect(() => {
    void SecureStore.getItemAsync(PAIRING_KEY).then((saved) => {
      if (saved) {
        try {
          void connect(parsePairingUrl(saved));
        } catch {
          // Stale pairing; user can rescan.
        }
      }
    });
  }, [connect]);

  useEffect(() => {
    if (!scannedPairing) return;
    void SecureStore.setItemAsync(PAIRING_KEY, scannedPairing);
    try {
      void connect(parsePairingUrl(scannedPairing));
    } catch (error) {
      Alert.alert('配对失败', error instanceof Error ? error.message : String(error));
    }
  }, [scannedPairing, connect]);

  // Poll fallback: reconciles anything the socket missed.
  useEffect(() => {
    if (!connection) return;
    const timer = setInterval(() => {
      void clientRef.current
        ?.poll(lastIdRef.current)
        .then((fresh) => {
          if (!fresh.length) return;
          lastIdRef.current = fresh.reduce((max, m) => Math.max(max, m.id), lastIdRef.current);
          setMessages((prev) => {
            const known = new Set(prev.map((m) => m.id));
            return [...prev, ...fresh.filter((m) => !known.has(m.id))];
          });
        })
        .catch(() => undefined);
    }, 4000);
    return () => clearInterval(timer);
  }, [connection]);

  const deviceId = controller.settings?.deviceId ?? 'mobile';
  const deviceName = controller.settings?.deviceName ?? '手机';

  const sendText = async () => {
    const content = draft.trim();
    if (!content || !clientRef.current) return;
    setBusy(true);
    try {
      await clientRef.current.sendText({ content, sender_id: deviceId, sender_name: deviceName });
      setDraft('');
      socketRef.current?.send(
        encodeSocketFrame(
          connection!,
          { type: 'identity', device_id: deviceId, device_name: deviceName },
          platformRandom,
        ) as string,
      );
    } catch (error) {
      Alert.alert('发送失败', error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  };

  const uploadAsset = async (uri: string, name: string, size: number, contentType?: string) => {
    if (!clientRef.current) return;
    setBusy(true);
    try {
      await clientRef.current.uploadFile({
        fileName: name,
        totalSize: size,
        contentType,
        senderId: deviceId,
        senderName: deviceName,
        readChunk: (offset, length) => readChunk(uri, offset, length),
      });
      const fresh = await clientRef.current.poll(lastIdRef.current);
      if (fresh.length) {
        lastIdRef.current = fresh.reduce((max, m) => Math.max(max, m.id), lastIdRef.current);
        setMessages((prev) => [...prev, ...fresh]);
      }
    } catch (error) {
      Alert.alert('上传失败', error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  };

  const pickImage = async () => {
    const result = await ImagePicker.launchImageLibraryAsync({ mediaTypes: ['images'], quality: 1 });
    if (result.canceled || !result.assets?.length) return;
    const asset = result.assets[0];
    const info = await FileSystem.getInfoAsync(asset.uri);
    const size = info.exists ? info.size : (asset.fileSize ?? 0);
    await uploadAsset(asset.uri, asset.fileName ?? `image-${Date.now()}.png`, size, asset.mimeType);
  };

  const pickFile = async () => {
    const result = await DocumentPicker.getDocumentAsync({ copyToCacheDirectory: true });
    if (result.canceled || !result.assets?.length) return;
    const asset = result.assets[0];
    await uploadAsset(asset.uri, asset.name, asset.size ?? 0, asset.mimeType);
  };

  const openRecord = useCallback(async (record: ReceivedFile) => {
    try {
      await openReceivedFile(record);
    } catch (error) {
      Alert.alert('打开失败', error instanceof Error ? error.message : String(error));
    }
  }, []);

  const downloadMessage = async (message: TransferMessage) => {
    const existing = receivedById.get(message.id);
    if (existing) {
      await openRecord(existing);
      return;
    }
    if (!clientRef.current) return;
    setBusy(true);
    try {
      const bytes = await clientRef.current.downloadFileBytes(message.content);
      const record = await saveReceivedFile({
        messageId: message.id,
        name: LanClient.fileNameOf(message.content),
        msgType: message.msg_type,
        senderName: message.sender_name,
        bytes,
      });
      setReceived((prev) => [record, ...prev.filter((r) => r.messageId !== record.messageId)]);
      // Best-effort second copy into the user-visible folder, when chosen.
      let exported = false;
      if (exportDir) {
        try {
          await exportReceivedFile(record, exportDir);
          exported = true;
        } catch {
          exported = false;
        }
      }
      Alert.alert(
        '已保存',
        exported
          ? `「${record.name}」已存入收到的文件，并另存到你选的目录。`
          : `「${record.name}」已存入收到的文件，随时可以打开。`,
        [
          { text: '打开', onPress: () => void openRecord(record) },
          { text: '好', style: 'cancel' },
        ],
      );
    } catch (error) {
      Alert.alert('下载失败', error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  };

  const pickExportDir = async () => {
    try {
      const dir = await chooseExportDir();
      if (dir) {
        setExportDir(dir);
        Alert.alert('已设置', '以后下载的文件会自动另存一份到这个目录；已保存的文件可点「另存」。');
      }
    } catch (error) {
      Alert.alert('设置失败', error instanceof Error ? error.message : String(error));
    }
  };

  const exportRecord = async (record: ReceivedFile) => {
    try {
      let dir = exportDir;
      if (!dir) {
        dir = await chooseExportDir();
        if (!dir) return;
        setExportDir(dir);
      }
      await exportReceivedFile(record, dir);
      Alert.alert('已另存', `「${record.name}」已存到你选的目录。`);
    } catch (error) {
      Alert.alert('另存失败', error instanceof Error ? error.message : String(error));
    }
  };

  const removeRecord = (record: ReceivedFile) => {
    Alert.alert('删除文件', `要删除「${record.name}」吗？`, [
      { text: '取消', style: 'cancel' },
      {
        text: '删除',
        style: 'destructive',
        onPress: () => {
          void deleteReceivedFile(record)
            .then(() => setReceived((prev) => prev.filter((r) => r.localUri !== record.localUri)))
            .catch((error) =>
              Alert.alert('删除失败', error instanceof Error ? error.message : String(error)),
            );
        },
      },
    ]);
  };

  const receivedSection = (
    <ReceivedFilesSection
      records={received}
      exportDir={exportDir}
      onOpen={(record) => void openRecord(record)}
      onExport={(record) => void exportRecord(record)}
      onDelete={removeRecord}
      onChooseDir={() => void pickExportDir()}
    />
  );

  if (!connection) {
    return (
      <View style={styles.root}>
        <Text style={styles.title}>局域网互传</Text>
        <Text style={styles.hint}>
          在电脑端打开 铁子 的「局域网互传」，扫它显示的二维码即可配对。配对后同一 Wi-Fi 下可互发文本、图片和文件。
        </Text>
        <Pressable style={[styles.button, styles.buttonPrimary]} onPress={onScanPairing}>
          <Text style={styles.buttonPrimaryText}>扫码连接电脑</Text>
        </Pressable>
        <TextInput
          style={styles.input}
          placeholder="或粘贴电脑给出的连接地址"
          value={pasteValue}
          onChangeText={setPasteValue}
        />
        <Pressable
          style={styles.button}
          onPress={() => {
            void SecureStore.setItemAsync(PAIRING_KEY, pasteValue);
            try {
              void connect(parsePairingUrl(pasteValue));
            } catch (error) {
              Alert.alert('配对失败', error instanceof Error ? error.message : String(error));
            }
          }}
        >
          <Text>连接</Text>
        </Pressable>
        {receivedSection}
      </View>
    );
  }

  return (
    <View style={styles.root}>
      <View style={styles.statusRow}>
        <Text style={styles.status}>{status}</Text>
        <Pressable
          onPress={() => {
            socketRef.current?.close();
            void SecureStore.deleteItemAsync(PAIRING_KEY);
            setConnection(null);
            setMessages([]);
          }}
        >
          <Text style={styles.link}>断开</Text>
        </Pressable>
      </View>
      <FlatList
        data={messages}
        keyExtractor={(m) => String(m.id)}
        style={styles.list}
        ListEmptyComponent={<Text style={styles.hint}>暂无互传记录。</Text>}
        renderItem={({ item }) =>
          item.msg_type === 'text' ? (
            <View style={[styles.bubble, item.direction === 'out' ? styles.bubbleOut : styles.bubbleIn]}>
              <Text>{item.content}</Text>
              <Text style={styles.bubbleMeta}>{item.sender_name}</Text>
            </View>
          ) : (
            <Pressable
              style={[styles.bubble, item.direction === 'out' ? styles.bubbleOut : styles.bubbleIn]}
              onPress={() => void downloadMessage(item)}
            >
              <Text>
                {item.msg_type === 'image' ? '图片' : '文件'}：{LanClient.fileNameOf(item.content)}
              </Text>
              <Text style={styles.bubbleMeta}>
                {receivedById.has(item.id) ? '已保存 · 点按打开' : '点按下载'} · {item.sender_name}
              </Text>
            </Pressable>
          )
        }
      />
      {receivedSection}
      <View style={styles.composer}>
        <TextInput
          style={[styles.input, styles.composerInput]}
          placeholder="发文本到电脑"
          value={draft}
          onChangeText={setDraft}
        />
        <Pressable style={[styles.button, styles.buttonPrimary]} onPress={() => void sendText()} disabled={busy}>
          <Text style={styles.buttonPrimaryText}>发送</Text>
        </Pressable>
      </View>
      <View style={styles.composer}>
        <Pressable style={styles.button} onPress={() => void pickImage()} disabled={busy}>
          <Text>发图片</Text>
        </Pressable>
        <Pressable style={styles.button} onPress={() => void pickFile()} disabled={busy}>
          <Text>添加文件</Text>
        </Pressable>
      </View>
    </View>
  );
}

function ReceivedFilesSection({
  records,
  exportDir,
  onOpen,
  onExport,
  onDelete,
  onChooseDir,
}: {
  records: ReceivedFile[];
  exportDir: string | null;
  onOpen: (record: ReceivedFile) => void;
  onExport: (record: ReceivedFile) => void;
  onDelete: (record: ReceivedFile) => void;
  onChooseDir: () => void;
}) {
  return (
    <View style={styles.receivedBox}>
      <View style={styles.statusRow}>
        <Text style={styles.sectionTitle}>收到的文件</Text>
        <Pressable onPress={onChooseDir}>
          <Text style={styles.link}>{exportDir ? '另存目录已设置 · 更换' : '设置另存目录'}</Text>
        </Pressable>
      </View>
      {records.length === 0 ? (
        <Text style={styles.hint}>还没有保存的文件。点按上方的文件消息，下载后会一直留在这里。</Text>
      ) : (
        <FlatList
          data={records}
          keyExtractor={(r) => r.localUri}
          style={styles.receivedList}
          nestedScrollEnabled
          renderItem={({ item }) => (
            <Pressable style={styles.receivedRow} onPress={() => onOpen(item)}>
              <Text numberOfLines={1} style={styles.receivedName}>
                {item.name}
              </Text>
              <Text style={styles.bubbleMeta}>
                {formatFileSize(item.size)} · {formatReceivedTime(item.receivedAt)} · 来自{' '}
                {item.senderName}
              </Text>
              <View style={styles.receivedActions}>
                <Pressable hitSlop={6} onPress={() => onOpen(item)}>
                  <Text style={styles.link}>打开</Text>
                </Pressable>
                <Pressable hitSlop={6} onPress={() => onExport(item)}>
                  <Text style={styles.link}>另存到下载目录</Text>
                </Pressable>
                <Pressable hitSlop={6} onPress={() => onDelete(item)}>
                  <Text style={styles.link}>删除</Text>
                </Pressable>
              </View>
            </Pressable>
          )}
        />
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, padding: 12, gap: 10 },
  title: { fontSize: 17, fontWeight: '600' },
  hint: { color: '#667085', lineHeight: 21 },
  input: {
    borderWidth: 1,
    borderColor: '#c8ccd4',
    borderRadius: 8,
    paddingHorizontal: 10,
    paddingVertical: 8,
    fontSize: 15,
  },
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
  statusRow: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' },
  status: { color: '#475467', fontSize: 13 },
  link: { color: '#1f6feb', fontSize: 13 },
  list: { flex: 1 },
  bubble: { borderRadius: 10, padding: 10, marginVertical: 4, maxWidth: '85%', gap: 2 },
  bubbleIn: { backgroundColor: '#eaecf0', alignSelf: 'flex-start' },
  bubbleOut: { backgroundColor: '#dbeafe', alignSelf: 'flex-end' },
  bubbleMeta: { fontSize: 11, color: '#667085' },
  composer: { flexDirection: 'row', gap: 8, alignItems: 'center' },
  composerInput: { flex: 1 },
  receivedBox: {
    borderTopWidth: 1,
    borderTopColor: '#e4e7ec',
    paddingTop: 8,
    gap: 6,
  },
  sectionTitle: { fontSize: 15, fontWeight: '600' },
  receivedList: { maxHeight: 190 },
  receivedRow: {
    borderWidth: 1,
    borderColor: '#e4e7ec',
    borderRadius: 10,
    padding: 10,
    marginVertical: 3,
    gap: 2,
  },
  receivedName: { fontSize: 14, fontWeight: '500' },
  receivedActions: { flexDirection: 'row', gap: 16, marginTop: 4 },
});
