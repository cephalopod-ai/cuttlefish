import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { withTempCuttlefishHome } from "../../test-utils/cuttlefish-home.js";

const testHome = withTempCuttlefishHome("cuttlefish-hook-bypass-");
const RELAY = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../assets/hook-relay.mjs");
const SECRET = "s".repeat(48);

let server: http.Server;
let port = 0;
const deliver = vi.fn();

async function listen(handler: http.RequestListener): Promise<void> {
  server = http.createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  port = (server.address() as AddressInfo).port;
  fs.writeFileSync(path.join(testHome.home(), "gateway.json"), JSON.stringify({ port, secret: SECRET }));
}

/** Run the shipped relay exactly as a Claude Code hook would. */
function relay(hook: Record<string, unknown>): Promise<{ code: number | null; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [RELAY, "s1"], {
      env: { ...process.env, CUTTLEFISH_HOME: testHome.home() },
      stdio: ["pipe", "ignore", "pipe"],
    });
    let stderr = "";
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stderr }));
    child.stdin.end(JSON.stringify(hook));
  });
}

describe("PreToolUse policy for large tool calls", () => {
  beforeEach(async () => {
    deliver.mockReset();
    const { handleApiRequest } = await import("../api.js");
    const context = {
      getConfig: () => ({ gateway: {}, engines: { default: "claude", claude: {} } }),
      emit: vi.fn(), connectors: new Map(), hookSecret: SECRET, hookRegistry: { deliver },
    } as never;
    await listen((req, res) => { void handleApiRequest(req, res, context); });
  });
  afterEach(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });

  it("blocks an oversized write to the control plane", async () => {
    const result = await relay({
      hook_event_name: "PreToolUse", tool_name: "Write",
      tool_input: { file_path: path.join(testHome.home(), "config.yaml"), content: "x".repeat(200_000) },
    });
    expect(result.code).toBe(2);
    expect(result.stderr).toContain("control plane");
  });

  it("blocks a destructive command padded past the old body limit", async () => {
    const result = await relay({
      hook_event_name: "PreToolUse", tool_name: "Bash",
      tool_input: { command: `rm -rf / # ${"x".repeat(200_000)}` },
    });
    expect(result.code).toBe(2);
  });

  it("still allows a large ordinary write", async () => {
    const result = await relay({
      hook_event_name: "PreToolUse", tool_name: "Write",
      tool_input: { file_path: path.join(testHome.home(), "..", "notes.md"), content: "x".repeat(200_000) },
    });
    expect(result.code).toBe(0);
    expect(deliver).toHaveBeenCalledOnce();
  });

  it("delivers the Stop hook of a turn with a very long answer", async () => {
    const answer = "é".repeat(100_000);
    await relay({ hook_event_name: "Stop", last_assistant_message: answer });
    expect(deliver).toHaveBeenCalledWith("s1", expect.objectContaining({ last_assistant_message: answer }));
  });

  it("refuses a large body without the hook secret before reading it", async () => {
    const response = await fetch(`http://127.0.0.1:${port}/api/internal/hook`, {
      method: "POST", headers: { "x-cuttlefish-hook-secret": "wrong" }, body: "x".repeat(1_000),
    });
    expect(response.status).toBe(403);
  });
});

describe("hook relay when the gateway refuses the body size", () => {
  beforeEach(() => listen((req, res) => { req.resume(); req.on("end", () => { res.writeHead(413); res.end("{}"); }); }));
  afterEach(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });

  it("blocks the unchecked tool call", async () => {
    const result = await relay({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: "true" } });
    expect(result.code).toBe(2);
    expect(result.stderr).toMatch(/too large/i);
  });

  it("does not interrupt Claude for other hooks", async () => {
    expect((await relay({ hook_event_name: "PostToolUse", tool_name: "Bash" })).code).toBe(0);
  });
});

describe("control-plane path matching", () => {
  it("covers notebook edits, which name their target notebook_path", async () => {
    const { isControlPlaneWriteBlocked } = await import("../hook-endpoint.js");
    const target = path.join(testHome.home(), "skills", "x", "run.ipynb");
    expect(isControlPlaneWriteBlocked("NotebookEdit", { notebook_path: target })).toBe(true);
  });

  it("is not bypassed by letter case on a case-insensitive filesystem", async () => {
    const config = path.join(testHome.home(), "config.yaml");
    fs.writeFileSync(config, "gateway: {}\n");
    const respelled = path.join(testHome.home(), "CONFIG.yaml");
    if (!fs.existsSync(respelled)) return; // case-sensitive filesystem: a different file
    const { isControlPlaneWriteBlocked, isControlPlaneSecretReadBlocked, bashReferencesControlPlane } = await import("../hook-endpoint.js");
    expect(isControlPlaneWriteBlocked("Write", { file_path: respelled })).toBe(true);
    expect(isControlPlaneSecretReadBlocked("Read", { file_path: respelled })).toBe(true);
    expect(bashReferencesControlPlane(`cat ${respelled}`)).toBe(true);
  });
});
