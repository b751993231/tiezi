export type TiezRelayQrPayload = {
  v: 1;
  type: "tiezi-relay";
  relay: {
    url: string;
    token: string;
  };
  /** End-to-end key, when encryption is on (docs/E2E-ENCRYPTION.md). */
  e2eKey?: string;
};

export type TiezWebdavQrPayload = {
  v: 1;
  type: "tiezi-webdav";
  webdav: {
    url: string;
    username: string;
    password: string;
    basePath: string;
  };
  e2eKey?: string;
};

export const buildRelayConfigQrPayload = (input: {
  url: string;
  token: string;
  e2eKey?: string;
}): TiezRelayQrPayload => ({
  v: 1,
  type: "tiezi-relay",
  relay: {
    url: input.url.trim(),
    token: input.token,
  },
  ...(input.e2eKey?.trim() ? { e2eKey: input.e2eKey.trim() } : {}),
});

export const buildWebdavConfigQrPayload = (input: {
  url: string;
  username: string;
  password: string;
  basePath: string;
  e2eKey?: string;
}): TiezWebdavQrPayload => ({
  v: 1,
  type: "tiezi-webdav",
  webdav: {
    url: input.url.trim(),
    username: input.username.trim(),
    password: input.password,
    basePath: input.basePath.trim() || "tiezi-sync",
  },
  ...(input.e2eKey?.trim() ? { e2eKey: input.e2eKey.trim() } : {}),
});

/** One code carrying everything the phone needs: WebDAV, relay and the E2E key. */
export type TieziFullConfigQrPayload = {
  v: 1;
  type: "tiezi-config";
  webdav: {
    url: string;
    username: string;
    password: string;
    basePath: string;
  };
  relay: {
    url: string;
    token: string;
  };
  /** End-to-end key, when encryption is on (docs/E2E-ENCRYPTION.md). */
  e2eKey?: string;
};

export const buildFullConfigQrPayload = (input: {
  webdav: { url: string; username: string; password: string; basePath: string };
  relay: { url: string; token: string };
  e2eKey?: string;
}): TieziFullConfigQrPayload => ({
  v: 1,
  type: "tiezi-config",
  webdav: {
    url: input.webdav.url.trim(),
    username: input.webdav.username.trim(),
    password: input.webdav.password,
    basePath: input.webdav.basePath.trim() || "tiezi-sync",
  },
  relay: {
    url: input.relay.url.trim(),
    token: input.relay.token.trim(),
  },
  ...(input.e2eKey?.trim() ? { e2eKey: input.e2eKey.trim() } : {}),
});

export const isFullConfigQrReady = (payload: TieziFullConfigQrPayload) =>
  payload.webdav.url.length > 0;

export const isRelayConfigQrReady = (payload: TiezRelayQrPayload) =>
  payload.relay.url.length > 0 && payload.relay.token.length > 0;

export const isWebdavConfigQrReady = (payload: TiezWebdavQrPayload) =>
  payload.webdav.url.length > 0;
