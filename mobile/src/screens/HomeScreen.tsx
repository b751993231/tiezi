import { useMemo, useState } from 'react';
import {
  Alert,
  FlatList,
  Image,
  Modal,
  Pressable,
  RefreshControl,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import type { AppController } from '../state/appController';
import type { CloudItem } from '../sync/types';

function formatTime(ms: number): string {
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getMonth() + 1}/${d.getDate()} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function typeLabel(item: CloudItem): string {
  if (item.content_type === 'image') return '图片';
  if (item.content_type === 'file') return '文件';
  if (item.html_content) return '富文本';
  return '文本';
}

export function HomeScreen({ controller }: { controller: AppController }) {
  const [query, setQuery] = useState('');
  const [tagFilter, setTagFilter] = useState<string | null>(null);
  const [pinnedOnly, setPinnedOnly] = useState(false);
  const [tagEditItem, setTagEditItem] = useState<CloudItem | null>(null);
  const [tagDraft, setTagDraft] = useState('');

  const allTags = useMemo(() => {
    const set = new Set<string>();
    for (const item of controller.items) for (const tag of item.tags) set.add(tag);
    return [...set].sort();
  }, [controller.items]);

  const visible = useMemo(() => {
    const q = query.trim().toLowerCase();
    return controller.items.filter((item) => {
      if (item.deleted_at > 0) return false;
      if (pinnedOnly && !item.is_pinned) return false;
      if (tagFilter && !item.tags.includes(tagFilter)) return false;
      if (q) {
        const haystack = `${item.preview}\n${item.content}\n${item.tags.join(' ')}`.toLowerCase();
        if (!haystack.includes(q)) return false;
      }
      return true;
    });
  }, [controller.items, query, tagFilter, pinnedOnly]);

  const confirmDelete = (item: CloudItem) => {
    Alert.alert('删除这条记录？', '删除会同步到所有设备。', [
      { text: '取消', style: 'cancel' },
      { text: '删除', style: 'destructive', onPress: () => void controller.removeItem(item) },
    ]);
  };

  return (
    <View style={styles.root}>
      <TextInput
        style={styles.search}
        placeholder="搜索剪贴板历史"
        value={query}
        onChangeText={setQuery}
      />
      <View style={styles.chips}>
        <Pressable
          style={[styles.chip, pinnedOnly && styles.chipActive]}
          onPress={() => setPinnedOnly((v) => !v)}
        >
          <Text style={styles.chipText}>收藏</Text>
        </Pressable>
        {allTags.map((tag) => (
          <Pressable
            key={tag}
            style={[styles.chip, tagFilter === tag && styles.chipActive]}
            onPress={() => setTagFilter(tagFilter === tag ? null : tag)}
          >
            <Text style={styles.chipText}>{tag}</Text>
          </Pressable>
        ))}
      </View>
      {controller.lastSyncNotice ? (
        <Text style={styles.notice}>
          {controller.lastSyncNotice.text} · {formatTime(controller.lastSyncNotice.at)}
        </Text>
      ) : controller.lastSyncError ? (
        <Text style={styles.error}>同步失败：{controller.lastSyncError}</Text>
      ) : null}
      <FlatList
        data={visible}
        keyExtractor={(item) => `${item.content_type}:${item.content_hash}`}
        refreshControl={
          <RefreshControl
            refreshing={controller.syncing}
            onRefresh={() => void controller.captureClipboardAndSync()}
          />
        }
        ListEmptyComponent={
          <Text style={styles.empty}>
            {controller.settings?.webdavUrl
              ? '暂无记录。复制点东西，或在电脑上复制，都会出现在这里。'
              : '还没有配置同步。去「设置」扫电脑端的配置二维码。'}
          </Text>
        }
        renderItem={({ item }) => (
          <Pressable style={styles.row} onPress={() => void controller.copyItem(item)}>
            {item.content_type === 'image' && item.content ? (
              <Image source={{ uri: item.content }} style={styles.thumb} />
            ) : (
              <View style={styles.badge}>
                <Text style={styles.badgeText}>{typeLabel(item)}</Text>
              </View>
            )}
            <View style={styles.rowMain}>
              <Text style={styles.preview} numberOfLines={3}>
                {item.content_type === 'image' ? item.preview || '图片' : item.preview || item.content}
              </Text>
              <Text style={styles.meta}>
                {item.source_app} · {formatTime(item.sort_at ?? item.timestamp)}
                {item.tags.length ? ` · ${item.tags.map((t) => `#${t}`).join(' ')}` : ''}
              </Text>
            </View>
            <View style={styles.actions}>
              <Pressable
                style={styles.action}
                onPress={() => void controller.togglePin(item)}
                hitSlop={8}
              >
                <Text style={styles.actionText}>{item.is_pinned ? '★' : '☆'}</Text>
              </Pressable>
              <Pressable
                style={styles.action}
                onPress={() => {
                  setTagEditItem(item);
                  setTagDraft(item.tags.join(', '));
                }}
                hitSlop={8}
              >
                <Text style={styles.actionText}>标签</Text>
              </Pressable>
              <Pressable style={styles.action} onPress={() => confirmDelete(item)} hitSlop={8}>
                <Text style={styles.actionText}>删除</Text>
              </Pressable>
            </View>
          </Pressable>
        )}
      />
      <Modal visible={tagEditItem !== null} transparent animationType="fade">
        <View style={styles.modalBackdrop}>
          <View style={styles.modalCard}>
            <Text style={styles.modalTitle}>编辑标签（逗号分隔）</Text>
            <TextInput style={styles.search} value={tagDraft} onChangeText={setTagDraft} autoFocus />
            <View style={styles.modalButtons}>
              <Pressable
                style={styles.button}
                onPress={() => setTagEditItem(null)}
              >
                <Text>取消</Text>
              </Pressable>
              <Pressable
                style={[styles.button, styles.buttonPrimary]}
                onPress={() => {
                  const tags = tagDraft
                    .split(/[,，]/)
                    .map((t) => t.trim())
                    .filter(Boolean);
                  if (tagEditItem) void controller.setTags(tagEditItem, [...new Set(tags)]);
                  setTagEditItem(null);
                }}
              >
                <Text style={styles.buttonPrimaryText}>保存</Text>
              </Pressable>
            </View>
          </View>
        </View>
      </Modal>
    </View>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, padding: 12, gap: 8 },
  search: {
    borderWidth: 1,
    borderColor: '#c8ccd4',
    borderRadius: 8,
    paddingHorizontal: 10,
    paddingVertical: 8,
    fontSize: 15,
  },
  chips: { flexDirection: 'row', flexWrap: 'wrap', gap: 6 },
  chip: { borderWidth: 1, borderColor: '#c8ccd4', borderRadius: 999, paddingHorizontal: 10, paddingVertical: 4 },
  chipActive: { backgroundColor: '#1f6feb', borderColor: '#1f6feb' },
  chipText: { fontSize: 13 },
  error: { color: '#b42318', fontSize: 13 },
  notice: { color: '#667085', fontSize: 13 },
  empty: { textAlign: 'center', color: '#667085', marginTop: 48, paddingHorizontal: 24, lineHeight: 22 },
  row: {
    flexDirection: 'row',
    gap: 10,
    paddingVertical: 10,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: '#d0d5dd',
    alignItems: 'flex-start',
  },
  thumb: { width: 52, height: 52, borderRadius: 6, backgroundColor: '#eaecf0' },
  badge: { backgroundColor: '#eaecf0', borderRadius: 6, paddingHorizontal: 6, paddingVertical: 4 },
  badgeText: { fontSize: 11, color: '#475467' },
  rowMain: { flex: 1, gap: 2 },
  preview: { fontSize: 14, lineHeight: 19 },
  meta: { fontSize: 12, color: '#667085' },
  actions: { flexDirection: 'row', gap: 10, alignItems: 'center' },
  action: { paddingVertical: 2 },
  actionText: { fontSize: 13, color: '#1f6feb' },
  modalBackdrop: {
    flex: 1,
    backgroundColor: 'rgba(0,0,0,0.4)',
    justifyContent: 'center',
    padding: 24,
  },
  modalCard: { backgroundColor: '#fff', borderRadius: 12, padding: 16, gap: 12 },
  modalTitle: { fontSize: 15, fontWeight: '600' },
  modalButtons: { flexDirection: 'row', justifyContent: 'flex-end', gap: 10 },
  button: { paddingHorizontal: 14, paddingVertical: 8, borderRadius: 8, borderWidth: 1, borderColor: '#c8ccd4' },
  buttonPrimary: { backgroundColor: '#1f6feb', borderColor: '#1f6feb' },
  buttonPrimaryText: { color: '#fff' },
});
