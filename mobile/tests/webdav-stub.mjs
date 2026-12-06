// In-memory WebDAV stub for the integration test: just enough of the
// protocol (PUT/GET/PROPFIND/MKCOL/DELETE) over a Map, spoken through the
// same fetch-shaped interface the app injects into WebDavClient.
export function createWebDavStub() {
  const files = new Map(); // path -> Uint8Array
  const dirs = new Set(['/']);

  const normalize = (url) => {
    const parsed = new URL(url);
    let path = decodeURIComponent(parsed.pathname);
    if (path.length > 1 && path.endsWith('/')) path = path.slice(0, -1);
    return path;
  };
  const parentOf = (path) => {
    const at = path.lastIndexOf('/');
    return at <= 0 ? '/' : path.slice(0, at);
  };
  const respond = (status, body, headers = {}) => ({
    ok: status >= 200 && status < 300,
    status,
    headers: {
      get: (name) => headers[name.toLowerCase()] ?? null,
    },
    text: async () => (body ? new TextDecoder().decode(body) : ''),
    json: async () => JSON.parse(body ? new TextDecoder().decode(body) : 'null'),
    arrayBuffer: async () =>
      body ? body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength) : new ArrayBuffer(0),
  });

  const fetchImpl = async (url, init = {}) => {
    const method = (init.method ?? 'GET').toUpperCase();
    const path = normalize(url);
    if (method === 'MKCOL') {
      if (dirs.has(path) || files.has(path)) return respond(405);
      dirs.add(path);
      return respond(201);
    }
    if (method === 'PUT') {
      if (!dirs.has(parentOf(path))) return respond(409);
      const body = init.body;
      const bytes =
        typeof body === 'string'
          ? new TextEncoder().encode(body)
          : body instanceof Uint8Array
            ? body
            : new Uint8Array(await new Response(body).arrayBuffer());
      const existed = files.has(path);
      files.set(path, bytes);
      return respond(existed ? 200 : 201);
    }
    if (method === 'GET') {
      const body = files.get(path);
      return body ? respond(200, body) : respond(404);
    }
    if (method === 'DELETE') {
      if (!files.delete(path)) return respond(404);
      return respond(204);
    }
    if (method === 'PROPFIND') {
      if (!dirs.has(path) && !files.has(path)) return respond(404);
      const prefix = path === '/' ? '/' : `${path}/`;
      const hrefs = new Set([path]);
      for (const dir of dirs) if (dir !== path && parentOf(dir) === path) hrefs.add(dir);
      for (const file of files.keys()) if (parentOf(file) === path) hrefs.add(file);
      const body = [...hrefs]
        .map((href) => `<D:response><D:href>${encodeURI(href === path && dirs.has(href) ? `${href}/` : href)}</D:href></D:response>`)
        .join('');
      void prefix;
      return respond(
        207,
        new TextEncoder().encode(
          `<?xml version="1.0" encoding="utf-8"?><D:multistatus xmlns:D="DAV:">${body}</D:multistatus>`,
        ),
      );
    }
    return respond(405);
  };

  return { fetchImpl, files, dirs };
}
