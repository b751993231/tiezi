import { describe, expect, it } from "vitest";
import {
  buildFullConfigQrPayload,
  buildRelayConfigQrPayload,
  buildWebdavConfigQrPayload,
  isFullConfigQrReady,
  isRelayConfigQrReady,
  isWebdavConfigQrReady,
} from "./configQr";

describe("Settings configQr utility", () => {
  it("builds valid relay QR payload", () => {
    const payload = buildRelayConfigQrPayload({
      url: " wss://nas.example.com:8765 ",
      token: "secret-token",
    });

    expect(payload.v).toBe(1);
    expect(payload.type).toBe("tiezi-relay");
    expect(payload.relay.url).toBe("wss://nas.example.com:8765");
    expect(payload.relay.token).toBe("secret-token");
    expect(payload.e2eKey).toBeUndefined();
    expect(isRelayConfigQrReady(payload)).toBe(true);
  });

  it("includes e2eKey in relay payload when specified", () => {
    const payload = buildRelayConfigQrPayload({
      url: "ws://192.168.1.10:8765",
      token: "secret-token",
      e2eKey: " e2e-secret-key-123 ",
    });

    expect(payload.e2eKey).toBe("e2e-secret-key-123");
  });

  it("correctly determines if relay QR payload is ready", () => {
    const noUrl = buildRelayConfigQrPayload({ url: "", token: "secret-token" });
    expect(isRelayConfigQrReady(noUrl)).toBe(false);
    const noToken = buildRelayConfigQrPayload({ url: "wss://nas.example.com:8765", token: "" });
    expect(isRelayConfigQrReady(noToken)).toBe(false);
  });

  it("builds valid WebDAV QR payload", () => {
    const payload = buildWebdavConfigQrPayload({
      url: "https://dav.jianguoyun.com/dav/",
      username: "user@example.com",
      password: "app-password",
      basePath: "",
      e2eKey: "my-dav-key",
    });

    expect(payload.v).toBe(1);
    expect(payload.type).toBe("tiezi-webdav");
    expect(payload.webdav.url).toBe("https://dav.jianguoyun.com/dav/");
    expect(payload.webdav.basePath).toBe("tiezi-sync");
    expect(payload.e2eKey).toBe("my-dav-key");
    expect(isWebdavConfigQrReady(payload)).toBe(true);
  });

  it("rejects incomplete WebDAV QR payloads", () => {
    const emptyPayload = buildWebdavConfigQrPayload({
      url: "  ",
      username: "",
      password: "",
      basePath: "",
    });
    expect(isWebdavConfigQrReady(emptyPayload)).toBe(false);
  });

  it("builds a full payload carrying webdav, relay and the e2e key", () => {
    const payload = buildFullConfigQrPayload({
      webdav: {
        url: " http://192.168.6.113:5005 ",
        username: " tiezi ",
        password: "secret",
        basePath: "",
      },
      relay: { url: " ws://192.168.6.2:8765 ", token: " relay-token " },
      e2eKey: " e2e-secret-key-123 ",
    });

    expect(payload.v).toBe(1);
    expect(payload.type).toBe("tiezi-config");
    expect(payload.webdav.url).toBe("http://192.168.6.113:5005");
    expect(payload.webdav.username).toBe("tiezi");
    expect(payload.webdav.password).toBe("secret");
    expect(payload.webdav.basePath).toBe("tiezi-sync");
    expect(payload.relay.url).toBe("ws://192.168.6.2:8765");
    expect(payload.relay.token).toBe("relay-token");
    expect(payload.e2eKey).toBe("e2e-secret-key-123");
    expect(isFullConfigQrReady(payload)).toBe(true);
  });

  it("full payload is not ready without a webdav url", () => {
    const payload = buildFullConfigQrPayload({
      webdav: { url: "", username: "tiezi", password: "secret", basePath: "tiezi-sync" },
      relay: { url: "ws://192.168.6.2:8765", token: "relay-token" },
    });
    expect(payload.e2eKey).toBeUndefined();
    expect(isFullConfigQrReady(payload)).toBe(false);
  });
});
