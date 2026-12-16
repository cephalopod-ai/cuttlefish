import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parseElapsedSeconds, pidReusedSince } from "../pid.js";
import { staleGatewayPids } from "../../gateway/gateway-info.js";

describe("parseElapsedSeconds", () => {
  it.each([["00:07", 7], ["12:34", 754], ["01:02:03", 3723], ["2-01:02:03", 176523], ["  05:00\n", 300]])("reads %s", (raw, seconds) => {
    expect(parseElapsedSeconds(raw)).toBe(seconds);
  });
  it.each(["", "abc", "1:2:3:4"])("rejects %j", (raw) => {
    expect(parseElapsedSeconds(raw)).toBeNull();
  });
});

describe.skipIf(process.platform === "win32")("pidReusedSince", () => {
  let dir: string;
  let file: string;
  let child: ChildProcess;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "cuttlefish-pid-reuse-"));
    file = path.join(dir, "gateway.json");
    child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  });
  afterEach(() => {
    child.kill("SIGKILL");
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const recordedAt = (ageMs: number) => {
    fs.writeFileSync(file, "{}");
    const at = new Date(Date.now() - ageMs);
    fs.utimesSync(file, at, at);
  };

  it("recognises a process that started long after the file recorded its PID", () => {
    recordedAt(60 * 60 * 1000);
    expect(pidReusedSince(child.pid!, file)).toBe(true);
  });

  it("accepts a process recorded while it was running", () => {
    recordedAt(0);
    expect(pidReusedSince(child.pid!, file)).toBe(false);
  });

  it("never disowns a Cuttlefish process, whatever the timestamps say", () => {
    child.kill("SIGKILL");
    child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)", "cuttlefish-daemon"], { stdio: "ignore" });
    recordedAt(60 * 60 * 1000);
    expect(pidReusedSince(child.pid!, file)).toBe(false);
  });

  it("does not claim reuse when it cannot tell", () => {
    recordedAt(60 * 60 * 1000);
    expect(pidReusedSince(2 ** 30, file)).toBe(false);
    expect(pidReusedSince(child.pid!, path.join(dir, "missing"))).toBe(false);
  });

  it("keeps an unrelated process off the startup reap list", () => {
    recordedAt(60 * 60 * 1000);
    expect(staleGatewayPids({ ptyPids: [child.pid!] }, 1, file)).toEqual([]);
    recordedAt(0);
    expect(staleGatewayPids({ ptyPids: [child.pid!] }, 1, file)).toEqual([child.pid]);
  });
});
