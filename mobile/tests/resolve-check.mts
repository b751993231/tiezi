// One-off check: base-path resolution against an fnOS-shaped stub root.
// Root shows only "tiez-sync @vol3" (read-only) and "tiez-sync @vol4".
import { createWebDavStub } from './webdav-stub.mjs';
import { WebDavClient } from '../src/sync/webdav';

const stub = createWebDavStub();
stub.dirs.add('/tiez-sync @vol3');
stub.dirs.add('/tiez-sync @vol4');

// Wrap fetch: make @vol3 reject writes, like the real fnOS share did.
const fetchImpl = async (url: string, init: { method?: string } = {}) => {
  const method = (init.method ?? 'GET').toUpperCase();
  if ((method === 'PUT' || method === 'MKCOL' || method === 'DELETE') && decodeURIComponent(url).includes('@vol3')) {
    return {
      ok: false,
      status: 403,
      headers: { get: () => null },
      text: async () => 'Forbidden',
      json: async () => null,
      arrayBuffer: async () => new ArrayBuffer(0),
    };
  }
  return stub.fetchImpl(url, init);
};

const client = new WebDavClient({
  url: 'http://nas:5005',
  username: 'tiezi',
  password: 'x',
  basePath: 'tiez-sync',
  keys: null,
  fetchImpl: fetchImpl as never,
});

await client.ensureDirectories();
console.log('resolved devices path:', client.paths.devices);
if (client.paths.devices !== 'tiez-sync @vol4/devices') {
  console.error('FAIL: expected resolution to tiez-sync @vol4');
  process.exit(1);
}
if (!stub.dirs.has('/tiez-sync @vol4/devices') || !stub.dirs.has('/tiez-sync @vol4/ops')) {
  console.error('FAIL: subfolders not created under @vol4');
  process.exit(1);
}
console.log('resolve check ok');
