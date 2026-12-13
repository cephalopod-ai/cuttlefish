import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { it, expect } from "vitest";
import { assertSupportedCheck, checkPatch } from "../checks.js";
import type { ValidationStepV1 } from "../schema.js";

const check: ValidationStepV1 = { id: "answer", argv: ["wasm-i32", "answer.wasm", "answer", "42"],
  timeoutMs: 1000, environment: "minimal", network: "require_denied" };

it("refuses interpreter, path escape, inherited environment and alternate exit codes", () => {
  for (const override of [{ argv: ["sh", "-c", "true"] }, { cwdRelative: ".." }, { expectedExitCodes: [1] },
    { argv: ["sha256", "../x", "0".repeat(64)] }, { environment: "inherit_safe" as const }]) {
    expect(() => assertSupportedCheck({ ...check, ...override })).toThrow("Unsupported");
  }
});

it("rejects a floating-point export returning the expected integer value", async () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "cf-signature-"));
  const git = (...args: string[]) => execFileSync("git", args, { cwd });
  try {
    git("init", "-q");
    const bytes = Buffer.from("0061736d010000000105016000017d03020100070a0106616e7377657200000a0901070043000028420b", "hex");
    const instance = new WebAssembly.Instance(new WebAssembly.Module(bytes));
    expect((instance.exports.answer as () => number)()).toBe(42);
    fs.writeFileSync(path.join(cwd, "answer.wasm"), bytes);
    git("add", "answer.wasm");
    const tree = git("write-tree").toString().trim();
    expect(await checkPatch(cwd, tree, Buffer.alloc(0), [check], new AbortController().signal))
      .toMatchObject([{ status: "failed", diagnostic: "invalid or unsupported module/export" }]);
  } finally { fs.rmSync(cwd, { recursive: true, force: true }); }
});

it.each(["Timeout", "Cancelled"])("terminates a looping module on %s and never credits a pass", async why => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "cf-cancel-"));
  const git = (...args: string[]) => execFileSync("git", args, { cwd });
  try {
    git("init", "-q");
    fs.writeFileSync(path.join(cwd, "answer.wasm"),
      Buffer.from("0061736d010000000105016000017f03020100070a0106616e7377657200000a0b01090003400c000b41000b", "hex"));
    git("add", "answer.wasm");
    const tree = git("write-tree").toString().trim();
    const stop = new AbortController();
    const pending = checkPatch(cwd, tree, Buffer.alloc(0), [check], stop.signal);
    if (why === "Cancelled") setTimeout(() => stop.abort(), 50);
    expect(await pending).toMatchObject([{ status: "incomplete", exit: null, signal: "SIGKILL",
      diagnostic: expect.stringContaining(why) }]);
  } finally { fs.rmSync(cwd, { recursive: true, force: true }); }
}, 10000);

