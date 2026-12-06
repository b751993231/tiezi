// One-off check: the client against a plain, standard WebDAV server
// (WsgiDAV on 127.0.0.1:18099, empty root, anonymous auth).
import { WebDavClient } from '../src/sync/webdav';

const fetchImpl = (url: string, init?: { method?: string; headers?: Record<string, string>; body?: string | Uint8Array }) =>
  fetch(url, init as RequestInit);

const client = new WebDavClient({
  url: 'http://127.0.0.1:18099',
  username: '',
  password: '',
  basePath: 'tiez-sync',
  keys: null,
  fetchImpl: fetchImpl as never,
});

await client.ensureDirectories();
console.log('devices path:', client.paths.devices);
if (client.paths.devices !== 'tiez-sync/devices') {
  console.error('FAIL: plain server should keep the plain folder name');
  process.exit(1);
}

// Second run: folder now exists — must be reused untouched, no re-create errors.
const again = new WebDavClient({
  url: 'http://127.0.0.1:18099',
  username: '',
  password: '',
  basePath: 'tiez-sync',
  keys: null,
  fetchImpl: fetchImpl as never,
});
await again.ensureDirectories();
console.log('plain webdav check ok');
