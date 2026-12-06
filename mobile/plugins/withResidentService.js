// The resident foreground service and quick-settings tile are declared in
// the tiezi-resident module's own AndroidManifest, which Expo autolinking
// merges automatically. This plugin only guarantees the app-level
// permissions survive prebuild even if the module manifest changes.
const { withAndroidManifest } = require('expo/config-plugins');

const PERMISSIONS = [
  'android.permission.FOREGROUND_SERVICE',
  'android.permission.FOREGROUND_SERVICE_DATA_SYNC',
  'android.permission.POST_NOTIFICATIONS',
  'android.permission.WAKE_LOCK',
];

module.exports = function withResidentService(config) {
  return withAndroidManifest(config, (cfg) => {
    const manifest = cfg.modResults.manifest;
    const existing = new Set(
      (manifest['uses-permission'] ?? []).map((entry) => entry.$['android:name']),
    );
    manifest['uses-permission'] = manifest['uses-permission'] ?? [];
    for (const name of PERMISSIONS) {
      if (!existing.has(name)) {
        manifest['uses-permission'].push({ $: { 'android:name': name } });
      }
    }
    return cfg;
  });
};
