import fs from "node:fs";
import crypto from "node:crypto";
import { pidReusedSince } from "../shared/pid.js";
import { safeWriteFile } from "../shared/safe-write.js";

export interface EngineProcessRecord { pid: number; terminal: boolean; identity: string | null }

export interface GatewayInfo {
  port: number;
  host?: string;
  secret: string;
  pid: number;
  token?: string;
  ptyPids?: number[];
  engineProcesses?: EngineProcessRecord[];
}

/**
 * PIDs a previous gateway recorded and may have left running. Pass `infoFile`,
 * the file they were read from, before signalling any of them: it excludes PIDs
 * that now belong to an unrelated process.
 */
export function staleGatewayPids(
  info: Partial<GatewayInfo> | null | undefined,
  currentPid = process.pid,
  infoFile?: string,
): number[] {
  if (!info) return [];
  // New records are reaped separately, only after checking process identity.
  const legacyPtys = !Array.isArray(info.engineProcesses) && Array.isArray(info.ptyPids) ? info.ptyPids : [];
  const candidates = [...legacyPtys, info.pid];
  return candidates.filter((pid): pid is number =>
    typeof pid === "number" && Number.isSafeInteger(pid) && pid > 0 && pid !== currentPid
    && !(infoFile && pidReusedSince(pid, infoFile))
  );
}

export function writeGatewayInfo(file: string, opts: { port: number; host?: string; pid: number; secret?: string; token?: string }): GatewayInfo {
  const previous = readGatewayInfo(file);
  const info: GatewayInfo = {
    port: opts.port,
    host: opts.host ?? previous?.host,
    pid: opts.pid,
    secret: opts.secret ?? previous?.secret ?? crypto.randomBytes(24).toString("hex"),
    token: opts.token ?? previous?.token ?? crypto.randomBytes(24).toString("hex"),
    ptyPids: [],
  };
  // Atomic + fsync + 0o600 (ephemeral runtime info; no audit).
  safeWriteFile(file, JSON.stringify(info, null, 2), { mode: 0o600 });
  return info;
}

export function readGatewayInfo(file: string): GatewayInfo | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf-8")) as GatewayInfo & { apiToken?: string };
    if (!parsed.token && typeof parsed.apiToken === "string") parsed.token = parsed.apiToken;
    delete parsed.apiToken;
    return parsed;
  } catch {
    return null;
  }
}

function isWildcardHost(host: string | undefined): boolean {
  return !host || host === "0.0.0.0" || host === "::";
}

function formatHttpHost(host: string): string {
  return host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
}

export function gatewayBaseUrl(info: Pick<GatewayInfo, "port" | "host">, fallbackHost?: string): string {
  const host = isWildcardHost(info.host)
    ? (isWildcardHost(fallbackHost) ? "127.0.0.1" : fallbackHost!)
    : info.host!;
  return `http://${formatHttpHost(host)}:${info.port}`;
}

export function updateGatewayEngineProcesses(file: string, records: EngineProcessRecord[]): void {
  const info = readGatewayInfo(file);
  if (!info || info.pid !== process.pid) return;
  info.ptyPids = records.filter(record => record.terminal).map(record => record.pid);
  info.engineProcesses = records;
  safeWriteFile(file, JSON.stringify(info, null, 2), { mode: 0o600 });
}
