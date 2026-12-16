import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const baileys = vi.hoisted(() => ({ sockets: [] as Array<{ emit(e: string, p: unknown): void; end: ReturnType<typeof vi.fn> }>, auth: vi.fn(), version: vi.fn() }));

vi.mock("@whiskeysockets/baileys", () => ({
  default: () => {
    const listeners = new Map<string, (payload: unknown) => void>();
    const socket = {
      ev: { on: (event: string, listener: (payload: unknown) => void) => { listeners.set(event, listener); } },
      emit: (event: string, payload: unknown) => listeners.get(event)?.(payload),
      end: vi.fn(),
    };
    baileys.sockets.push(socket);
    return socket;
  },
  Browsers: { macOS: () => [] },
  DisconnectReason: { loggedOut: 401 },
  fetchLatestWaWebVersion: baileys.version,
  useMultiFileAuthState: baileys.auth,
  downloadMediaMessage: vi.fn(),
}));

import { WhatsAppConnector } from "../index.js";

describe("WhatsAppConnector connection lifecycle", () => {
  let authDir: string;
  beforeEach(() => {
    vi.useFakeTimers();
    baileys.sockets.length = 0;
    baileys.auth.mockReset().mockResolvedValue({ state: {}, saveCreds: vi.fn() });
    baileys.version.mockReset().mockResolvedValue({ version: [1, 2, 3] });
    authDir = fs.mkdtempSync(path.join(os.tmpdir(), "cuttlefish-wa-"));
  });
  afterEach(() => {
    vi.useRealTimers();
    fs.rmSync(authDir, { recursive: true, force: true });
  });

  it("keeps retrying when a reconnect attempt itself fails", async () => {
    const connector = new WhatsAppConnector({ authDir });
    await connector.start();
    baileys.sockets[0]!.emit("connection.update", { connection: "open" });
    baileys.auth.mockRejectedValueOnce(new Error("auth state busy"));
    baileys.sockets[0]!.emit("connection.update", { connection: "close" });

    await vi.advanceTimersByTimeAsync(5_000);
    expect(baileys.sockets).toHaveLength(1);
    expect(connector.getHealth()).toMatchObject({ status: "error", detail: "auth state busy" });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(baileys.sockets).toHaveLength(2);
    await connector.stop();
  });

  it("does not report a dropped connection as running", async () => {
    const connector = new WhatsAppConnector({ authDir });
    await connector.start();
    baileys.sockets[0]!.emit("connection.update", { connection: "open" });
    expect(connector.getHealth().status).toBe("running");
    baileys.sockets[0]!.emit("connection.update", { connection: "close" });
    expect(connector.getHealth().status).not.toBe("running");
    await connector.stop();
  });

  it("opens no socket when stopped while a connection is being prepared", async () => {
    let ready!: (value: unknown) => void;
    baileys.version.mockReturnValueOnce(new Promise((resolve) => { ready = resolve; }));
    const connector = new WhatsAppConnector({ authDir });
    const starting = connector.start();
    await connector.stop();
    ready({ version: [1, 2, 3] });
    await starting;
    expect(baileys.sockets).toHaveLength(0);
    expect(connector.getHealth().status).toBe("stopped");
  });
});
