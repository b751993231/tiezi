import { useRef } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { CameraView, useCameraPermissions } from 'expo-camera';

export function ScannerScreen({
  title,
  onScanned,
  onCancel,
}: {
  title: string;
  onScanned: (data: string) => void;
  onCancel: () => void;
}) {
  const [permission, requestPermission] = useCameraPermissions();
  const handledRef = useRef(false);

  if (!permission) return <View style={styles.root} />;
  if (!permission.granted) {
    return (
      <View style={[styles.root, styles.center]}>
        <Text style={styles.hint}>需要相机权限才能扫码。</Text>
        <Pressable style={[styles.button, styles.buttonPrimary]} onPress={() => void requestPermission()}>
          <Text style={styles.buttonPrimaryText}>授权相机</Text>
        </Pressable>
        <Pressable style={styles.button} onPress={onCancel}>
          <Text>取消</Text>
        </Pressable>
      </View>
    );
  }

  return (
    <View style={styles.root}>
      <CameraView
        style={StyleSheet.absoluteFill}
        facing="back"
        barcodeScannerSettings={{ barcodeTypes: ['qr'] }}
        onBarcodeScanned={({ data }) => {
          if (handledRef.current) return;
          handledRef.current = true;
          onScanned(data);
        }}
      />
      <View style={styles.overlay}>
        <Text style={styles.title}>{title}</Text>
        <Pressable style={styles.button} onPress={onCancel}>
          <Text>取消</Text>
        </Pressable>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: '#000' },
  center: { alignItems: 'center', justifyContent: 'center', gap: 12, backgroundColor: '#fff' },
  hint: { color: '#667085' },
  overlay: {
    position: 'absolute',
    left: 0,
    right: 0,
    bottom: 0,
    padding: 20,
    gap: 12,
    alignItems: 'center',
  },
  title: { color: '#fff', fontSize: 16, fontWeight: '600' },
  button: {
    paddingHorizontal: 16,
    paddingVertical: 10,
    borderRadius: 8,
    backgroundColor: '#fff',
    alignItems: 'center',
  },
  buttonPrimary: { backgroundColor: '#1f6feb' },
  buttonPrimaryText: { color: '#fff' },
});
