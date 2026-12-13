import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import { logger } from "../shared/logger.js";
import { ORCH_DB, ORCH_RECOVERY_DIR } from "../shared/paths.js";
import { writeRecoveryManifest } from "./store-recovery.js";
import { DEFAULT_LEASE_DURATION_MS, type TelemetryEvent } from "./types.js";
import { setMeta } from "./store-utils.js";

export const SCHEMA_VERSION = 7;
export const NEXT_SEQ_META_KEY = "scheduler_next_seq";
export const QUEUE_PAUSE_META_KEY = "queue_pause";
export const SCHEMA_VERSION_META_KEY = "schema_version";
export const BOOT_GENERATION_META_KEY = "boot_generation";

export interface StoreOpenOptions {
  recoverCorrupt?: boolean;
  now?: () => Date;
}

export interface OpenedStoreDatabase {
  db: Database.Database;
  /**
   * Monotonic counter that increments every time the orchestration DB is
   * opened (i.e. every daemon boot). Used alongside wall-clock cutoffs to
   * detect stale in-flight state left behind by a prior process, without
   * relying solely on a clock that may skew or jump (NTP adjustments,
   * manual changes).
   */
  bootGeneration: number;
  recoveryEvent?: TelemetryEvent;
}

const CREATE_SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS leases (
  lease_id TEXT PRIMARY KEY,
  worker_id TEXT NOT NULL,
  task_id TEXT NOT NULL,
  coordinator_id TEXT NOT NULL,
  role TEXT NOT NULL,
  state TEXT NOT NULL,
  started_at TEXT NOT NULL,
  lease_expires_at TEXT NOT NULL,
  lease_duration_ms INTEGER NOT NULL DEFAULT ${DEFAULT_LEASE_DURATION_MS},
  heartbeat_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_orch_leases_state ON leases (state);
CREATE INDEX IF NOT EXISTS idx_orch_leases_worker_state ON leases (worker_id, state);
CREATE INDEX IF NOT EXISTS idx_orch_leases_task ON leases (task_id);

CREATE TABLE IF NOT EXISTS allocations (
  allocation_id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL,
  coordinator_id TEXT NOT NULL,
  state TEXT NOT NULL,
  optional_roles_skipped_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_orch_allocations_task ON allocations (task_id);

CREATE TABLE IF NOT EXISTS allocation_leases (
  allocation_id TEXT NOT NULL,
  lease_id TEXT NOT NULL,
  PRIMARY KEY (allocation_id, lease_id),
  FOREIGN KEY (allocation_id) REFERENCES allocations(allocation_id) ON DELETE CASCADE,
  FOREIGN KEY (lease_id) REFERENCES leases(lease_id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS queue_items (
  task_id TEXT NOT NULL,
  coordinator_id TEXT NOT NULL,
  state TEXT NOT NULL,
  missing_roles_json TEXT NOT NULL,
  priority TEXT NOT NULL,
  blocked_since TEXT NOT NULL,
  last_blocked_at TEXT NOT NULL,
  blocked_attempts INTEGER NOT NULL DEFAULT 1,
  resume_on_json TEXT NOT NULL,
  request_json TEXT NOT NULL,
  PRIMARY KEY (task_id, coordinator_id)
);
CREATE INDEX IF NOT EXISTS idx_orch_queue_priority ON queue_items (priority, blocked_since, task_id);

CREATE TABLE IF NOT EXISTS telemetry_events (
  event_id TEXT PRIMARY KEY,
  type TEXT NOT NULL,
  task_id TEXT,
  worker_id TEXT,
  provider TEXT,
  family TEXT,
  role TEXT,
  timestamp TEXT NOT NULL,
  detail_json TEXT
);
CREATE INDEX IF NOT EXISTS idx_orch_telemetry_time ON telemetry_events (timestamp, event_id);

CREATE TABLE IF NOT EXISTS live_run_continuations (
  task_id TEXT NOT NULL,
  coordinator_id TEXT NOT NULL,
  mode TEXT NOT NULL,
  state TEXT NOT NULL,
  task_json TEXT NOT NULL,
  enqueued_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  retry_count INTEGER NOT NULL DEFAULT 0,
  last_dispatched_at TEXT,
  allocation_id TEXT,
  last_error TEXT,
  PRIMARY KEY (task_id, coordinator_id)
);
CREATE INDEX IF NOT EXISTS idx_orch_live_run_state ON live_run_continuations (state, updated_at, task_id, coordinator_id);

CREATE TABLE IF NOT EXISTS task_pauses (
  task_id TEXT NOT NULL,
  coordinator_id TEXT NOT NULL,
  paused_at TEXT NOT NULL,
  pause_reason TEXT,
  manager_name TEXT,
  PRIMARY KEY (task_id, coordinator_id)
);

CREATE TABLE IF NOT EXISTS orchestration_holds (
  hold_id TEXT PRIMARY KEY,
  manager_name TEXT NOT NULL,
  state TEXT NOT NULL,
  roles_json TEXT NOT NULL,
  worker_ids_json TEXT NOT NULL,
  task_id TEXT,
  coordinator_id TEXT,
  reason TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_orch_holds_state_expiry ON orchestration_holds (state, expires_at);

CREATE TABLE IF NOT EXISTS artifact_records (
  artifact_id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL,
  coordinator_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  lane TEXT,
  path TEXT NOT NULL,
  bytes INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  note TEXT
);
CREATE INDEX IF NOT EXISTS idx_orch_artifacts_task_kind ON artifact_records (task_id, kind, lane);
CREATE INDEX IF NOT EXISTS idx_orch_artifacts_run_kind ON artifact_records (task_id, coordinator_id, kind, lane);

CREATE TABLE IF NOT EXISTS patch_apply_attempts (
  attempt_id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL,
  winner_lane TEXT NOT NULL,
  state TEXT NOT NULL,
  base_cwd TEXT NOT NULL,
  patch_path TEXT,
  error TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_orch_patch_apply_task ON patch_apply_attempts (task_id, created_at);

-- Evidence-gated run contracts (schema v6). See orchestration/contracts/ for
-- the layer that owns these tables; store-schema.ts only owns their shape.
CREATE TABLE IF NOT EXISTS run_contracts (
  contract_id TEXT PRIMARY KEY,
  revision INTEGER NOT NULL DEFAULT 1,
  run_id TEXT,
  task_id TEXT NOT NULL,
  coordinator_id TEXT NOT NULL,
  mode TEXT NOT NULL,
  schema_version TEXT NOT NULL,
  contract_json TEXT NOT NULL,
  contract_sha256 TEXT NOT NULL,
  task_sha256 TEXT NOT NULL,
  source_snapshot_json TEXT,
  source_snapshot_sha256 TEXT,
  compiled_graph_json TEXT NOT NULL,
  compiled_graph_sha256 TEXT NOT NULL,
  completion_policy TEXT NOT NULL,
  source_drift_policy TEXT NOT NULL,
  phase TEXT NOT NULL,
  outcome TEXT,
  active_stage_id TEXT,
  generation INTEGER NOT NULL DEFAULT 0,
  supersedes_contract_id TEXT,
  projection_pending INTEGER NOT NULL DEFAULT 0,
  projection_attempts INTEGER NOT NULL DEFAULT 0,
  projection_last_error TEXT,
  boot_generation INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  terminal_at TEXT,
  retention_expires_at TEXT,
  FOREIGN KEY (supersedes_contract_id) REFERENCES run_contracts(contract_id) ON DELETE SET NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_run_contracts_task_rev ON run_contracts (task_id, coordinator_id, revision);
CREATE INDEX IF NOT EXISTS idx_run_contracts_phase ON run_contracts (phase, updated_at);
CREATE INDEX IF NOT EXISTS idx_run_contracts_projection_pending ON run_contracts (projection_pending, updated_at);
CREATE INDEX IF NOT EXISTS idx_run_contracts_run ON run_contracts (run_id);
CREATE INDEX IF NOT EXISTS idx_run_contracts_admission ON run_contracts (created_at);
CREATE INDEX IF NOT EXISTS idx_run_contracts_eligibility ON run_contracts (task_sha256, revision);

-- Separate from task_json so losing a contract reference cannot downgrade a job.
CREATE TABLE IF NOT EXISTS live_contract_bindings (
  task_id TEXT NOT NULL, coordinator_id TEXT NOT NULL,
  contract_id TEXT NOT NULL REFERENCES run_contracts(contract_id),
  payload_sha256 TEXT NOT NULL,
  PRIMARY KEY(task_id, coordinator_id)
);

CREATE TABLE IF NOT EXISTS run_stages (
  stage_id TEXT PRIMARY KEY,
  contract_id TEXT NOT NULL,
  stage_key TEXT NOT NULL,
  kind TEXT NOT NULL,
  ordinal INTEGER NOT NULL,
  definition_json TEXT NOT NULL,
  definition_sha256 TEXT NOT NULL,
  state TEXT NOT NULL,
  generation INTEGER NOT NULL DEFAULT 0,
  required INTEGER NOT NULL DEFAULT 1,
  role_id TEXT,
  mutates_workspace INTEGER NOT NULL DEFAULT 0,
  allocation_timeout_ms INTEGER,
  attempt_count INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL DEFAULT 1,
  started_at TEXT,
  finished_at TEXT,
  last_error_code TEXT,
  last_error_summary TEXT,
  FOREIGN KEY (contract_id) REFERENCES run_contracts(contract_id) ON DELETE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_run_stages_contract_key ON run_stages (contract_id, stage_key);
CREATE INDEX IF NOT EXISTS idx_run_stages_state ON run_stages (contract_id, state);

CREATE TABLE IF NOT EXISTS run_attempts (
  attempt_id TEXT PRIMARY KEY,
  stage_id TEXT NOT NULL,
  attempt_number INTEGER NOT NULL,
  boot_generation INTEGER NOT NULL,
  claim_token_hash TEXT NOT NULL,
  allocation_id TEXT,
  lease_id TEXT,
  session_id TEXT,
  worker_id TEXT,
  state TEXT NOT NULL,
  failure_kind TEXT,
  input_manifest_sha256 TEXT,
  output_manifest_sha256 TEXT,
  policy_receipt_evidence_id TEXT,
  process_terminated_verified_at TEXT,
  last_heartbeat_at TEXT,
  started_at TEXT,
  finished_at TEXT,
  last_error_summary TEXT,
  FOREIGN KEY (stage_id) REFERENCES run_stages(stage_id) ON DELETE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_run_attempts_stage_num ON run_attempts (stage_id, attempt_number);
CREATE INDEX IF NOT EXISTS idx_run_attempts_state ON run_attempts (state, last_heartbeat_at);

CREATE TABLE IF NOT EXISTS run_evidence (
  evidence_id TEXT PRIMARY KEY,
  contract_id TEXT NOT NULL,
  stage_id TEXT,
  attempt_id TEXT,
  kind TEXT NOT NULL,
  origin TEXT NOT NULL,
  schema_version TEXT NOT NULL,
  artifact_id TEXT,
  locator TEXT,
  content_sha256 TEXT NOT NULL,
  bytes INTEGER NOT NULL DEFAULT 0,
  metadata_json TEXT NOT NULL DEFAULT '{}',
  superseded_by_revision INTEGER,
  superseded_at TEXT,
  retention_expires_at TEXT,
  created_at TEXT NOT NULL,
  FOREIGN KEY (contract_id) REFERENCES run_contracts(contract_id) ON DELETE CASCADE,
  FOREIGN KEY (stage_id) REFERENCES run_stages(stage_id) ON DELETE CASCADE,
  FOREIGN KEY (attempt_id) REFERENCES run_attempts(attempt_id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_run_evidence_contract ON run_evidence (contract_id, kind, created_at);
CREATE INDEX IF NOT EXISTS idx_run_evidence_stage ON run_evidence (stage_id, kind);
CREATE INDEX IF NOT EXISTS idx_run_evidence_current ON run_evidence (contract_id, superseded_by_revision);

CREATE TABLE IF NOT EXISTS run_gate_decisions (
  decision_id TEXT PRIMARY KEY,
  contract_id TEXT NOT NULL,
  stage_id TEXT,
  gate_key TEXT NOT NULL,
  gate_type TEXT NOT NULL,
  state TEXT NOT NULL,
  decision TEXT,
  actor_kind TEXT,
  actor_id TEXT,
  contract_revision INTEGER NOT NULL,
  stage_generation INTEGER,
  input_manifest_sha256 TEXT,
  evidence_manifest_sha256 TEXT NOT NULL,
  notes TEXT,
  created_at TEXT NOT NULL,
  resolved_at TEXT,
  FOREIGN KEY (contract_id) REFERENCES run_contracts(contract_id) ON DELETE CASCADE,
  FOREIGN KEY (stage_id) REFERENCES run_stages(stage_id) ON DELETE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_run_gate_decisions_active ON run_gate_decisions (contract_id, gate_key, stage_generation);
CREATE INDEX IF NOT EXISTS idx_run_gate_decisions_state ON run_gate_decisions (state, created_at);
`;

export function openStoreDatabase(dbPath: string, opts: StoreOpenOptions = {}): OpenedStoreDatabase {
  try {
    const opened = openDatabase(dbPath);
    return { db: opened.db, bootGeneration: opened.bootGeneration };
  } catch (err) {
    if (!isSqliteCorruptionError(err)) {
      throw err;
    }
    if (opts.recoverCorrupt === false || dbPath === ":memory:" || !fs.existsSync(dbPath)) {
      throw err;
    }
    const now = opts.now ?? (() => new Date());
    const quarantine = moveCorruptDatabase(dbPath, now);
    const recoveredAt = now().toISOString();
    const message = "orchestration state could not be trusted; in-flight leases and queue require operator review";
    const recoveryManifestPath = writeRecoveryManifest(resolveRecoveryDir(dbPath), {
      recoveredAt,
      originalDbPath: dbPath,
      corruptDbPath: quarantine.corruptDbPath,
      corruptWalPath: quarantine.corruptWalPath,
      corruptShmPath: quarantine.corruptShmPath,
      message,
      operatorGuidance: "Inspect the quarantined database files manually if recovery is needed. Cuttlefish started with an empty orchestration database and did not requeue work automatically.",
    });
    logger.warn(`orchestration store: moved corrupt DB to ${quarantine.corruptDbPath}; starting empty and surfacing recovery telemetry`);
    const reopened = openDatabase(dbPath);
    return {
      db: reopened.db,
      bootGeneration: reopened.bootGeneration,
      recoveryEvent: {
        eventId: "evt_store_corrupt_recovered_1",
        type: "store_corrupt_recovered",
        timestamp: recoveredAt,
        detail: {
          corruptPath: quarantine.corruptDbPath,
          recoveryManifestPath,
          message,
        },
      },
    };
  }
}

// SEC-CFDB-001: the orchestration DB (and its WAL/SHM sidecars) must not be
// world/group readable. Applied on every open (not just first creation) so
// an existing install with looser default-OS-perm files gets tightened up
// over time without a migration. Sidecars are created lazily by SQLite once
// WAL mode is enabled, so a missing file here is expected, not an error.
function chmodDbFiles(dbPath: string): void {
  if (process.platform === "win32") return;
  for (const file of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) {
    try {
      fs.chmodSync(file, 0o600);
    } catch {
      // best-effort; sidecar may not exist yet
    }
  }
}

function isSqliteCorruptionError(err: unknown): boolean {
  const code = typeof err === "object" && err && "code" in err ? String((err as { code?: unknown }).code) : "";
  if (code === "SQLITE_CORRUPT" || code === "SQLITE_NOTADB") return true;
  const message = err instanceof Error ? err.message.toLowerCase() : String(err).toLowerCase();
  return message.includes("database disk image is malformed")
    || message.includes("file is not a database")
    || message.includes("not a database");
}

function openDatabase(dbPath: string): { db: Database.Database; bootGeneration: number } {
  if (dbPath !== ":memory:") {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  }
  const db = new Database(dbPath, { timeout: 5000 });
  try {
    db.pragma("journal_mode = WAL");
    db.pragma("synchronous = NORMAL");
    db.pragma("foreign_keys = ON");
    db.exec(CREATE_SCHEMA);
    ensureLeaseDurationColumn(db);
    ensureAllocationUpdatedAtColumn(db);
    ensureQueueDiagnosticsColumns(db);
    ensureArtifactCoordinatorColumn(db);
    ensureContinuationRunIdColumn(db);
    ensureContinuationBootGenerationColumn(db);
    assertSchemaVersionNotNewer(db);
    setMeta(db, SCHEMA_VERSION_META_KEY, String(SCHEMA_VERSION));
    const bootGeneration = advanceBootGeneration(db);
    if (dbPath !== ":memory:") chmodDbFiles(dbPath);
    return { db, bootGeneration };
  } catch (err) {
    db.close();
    throw err;
  }
}

function getMetaValue(db: Database.Database, key: string): string | undefined {
  const row = db.prepare("SELECT value FROM meta WHERE key = ?").get(key) as { value: string } | undefined;
  return row?.value;
}

/**
 * TMP-CUT-015: the running binary stamps its SCHEMA_VERSION on every open,
 * but never checked what was already stamped there. A DB last written by a
 * *newer* binary (schema_version greater than this binary's SCHEMA_VERSION)
 * may contain schema shapes this binary's migrations don't know about;
 * silently continuing risks misreading or corrupting that state. A DB
 * stamped with a *lower* version is the normal upgrade case, already
 * handled by the additive `ensure*Column` migrations above, so it is
 * intentionally not guarded here.
 */
export function assertSchemaVersionNotNewer(db: Database.Database): void {
  const stamped = getMetaValue(db, SCHEMA_VERSION_META_KEY);
  if (stamped === undefined) return;
  const stampedVersion = Number(stamped);
  if (!Number.isFinite(stampedVersion)) return;
  if (stampedVersion > SCHEMA_VERSION) {
    throw new Error(
      `orchestration DB schema_version (${stampedVersion}) is newer than this binary's SCHEMA_VERSION (${SCHEMA_VERSION}); ` +
        "refusing to open with an older binary to avoid misreading or corrupting a newer schema. Upgrade cuttlefish before opening this database.",
    );
  }
}

/**
 * TMP-CUT-013: increments a durable counter every time this DB is opened
 * (i.e. every daemon boot). Continuation records are stamped with the boot
 * generation active when they were created so stale-continuation recovery
 * at boot can cross-check against it, as a signal independent of wall-clock
 * time (which can skew or jump).
 *
 * CONC-005: two processes opening the same DB file around the same time
 * (e.g. a daemon restart racing a still-shutting-down prior instance) could
 * both read the same stamped value before either wrote back the increment,
 * producing a duplicate boot generation instead of a monotonically
 * increasing one. `BEGIN IMMEDIATE` acquires the write lock before the read,
 * so the second opener blocks until the first commits and then reads its
 * already-incremented value — mirroring the `transactionImmediate` pattern
 * used elsewhere in the store for the same class of cross-process
 * read-modify-write race (see store.ts). Inlined here (rather than imported)
 * because store.ts imports this module, and importing back would be
 * circular.
 */
function advanceBootGeneration(db: Database.Database): number {
  db.exec("BEGIN IMMEDIATE");
  try {
    const stamped = getMetaValue(db, BOOT_GENERATION_META_KEY);
    const previous = stamped !== undefined ? Number(stamped) : 0;
    const next = Number.isFinite(previous) && previous > 0 ? previous + 1 : 1;
    setMeta(db, BOOT_GENERATION_META_KEY, String(next));
    db.exec("COMMIT");
    return next;
  } catch (err) {
    if (db.inTransaction) db.exec("ROLLBACK");
    throw err;
  }
}

function ensureArtifactCoordinatorColumn(db: Database.Database): void {
  const columns = db.pragma("table_info(artifact_records)") as Array<{ name: string }>;
  if (columns.some((column) => column.name === "coordinator_id")) return;
  db.prepare("ALTER TABLE artifact_records ADD COLUMN coordinator_id TEXT").run();
  db.prepare("CREATE INDEX IF NOT EXISTS idx_orch_artifacts_run_kind ON artifact_records (task_id, coordinator_id, kind, lane)").run();
}

function ensureLeaseDurationColumn(db: Database.Database): void {
  const columns = db.pragma("table_info(leases)") as Array<{ name: string }>;
  if (columns.some((column) => column.name === "lease_duration_ms")) return;
  db.prepare(`ALTER TABLE leases ADD COLUMN lease_duration_ms INTEGER NOT NULL DEFAULT ${DEFAULT_LEASE_DURATION_MS}`).run();
}

function ensureAllocationUpdatedAtColumn(db: Database.Database): void {
  const columns = db.pragma("table_info(allocations)") as Array<{ name: string }>;
  if (columns.some((column) => column.name === "updated_at")) return;
  db.prepare("ALTER TABLE allocations ADD COLUMN updated_at TEXT").run();
  db.prepare("UPDATE allocations SET updated_at = created_at WHERE updated_at IS NULL").run();
}

interface QuarantinedDatabasePaths {
  corruptDbPath: string;
  corruptWalPath?: string;
  corruptShmPath?: string;
}

function moveCorruptDatabase(dbPath: string, now: () => Date): QuarantinedDatabasePaths {
  const basePath = nextCorruptPath(dbPath, now);
  return {
    corruptDbPath: renameIfExists(dbPath, basePath) ?? basePath,
    corruptWalPath: renameIfExists(`${dbPath}-wal`, `${basePath}-wal`),
    corruptShmPath: renameIfExists(`${dbPath}-shm`, `${basePath}-shm`),
  };
}

function nextCorruptPath(dbPath: string, now: () => Date): string {
  const stamp = now().toISOString().replace(/[^0-9A-Za-z]+/g, "-").replace(/-$/, "");
  let candidate = `${dbPath}.corrupt.${stamp}`;
  let index = 1;
  while (fs.existsSync(candidate)) {
    candidate = `${dbPath}.corrupt.${stamp}.${index++}`;
  }
  return candidate;
}

function renameIfExists(source: string, target: string): string | undefined {
  if (!fs.existsSync(source)) return undefined;
  fs.renameSync(source, target);
  return target;
}

function resolveRecoveryDir(dbPath: string): string {
  return dbPath === ORCH_DB ? ORCH_RECOVERY_DIR : path.join(path.dirname(dbPath), "orchestration-recovery");
}

function ensureContinuationRunIdColumn(db: Database.Database): void {
  const columns = db.pragma("table_info(live_run_continuations)") as Array<{ name: string }>;
  if (columns.some((column) => column.name === "run_id")) return;
  db.prepare("ALTER TABLE live_run_continuations ADD COLUMN run_id TEXT").run();
}

function ensureContinuationBootGenerationColumn(db: Database.Database): void {
  const columns = db.pragma("table_info(live_run_continuations)") as Array<{ name: string }>;
  if (columns.some((column) => column.name === "boot_generation")) return;
  db.prepare("ALTER TABLE live_run_continuations ADD COLUMN boot_generation INTEGER").run();
}

function ensureQueueDiagnosticsColumns(db: Database.Database): void {
  const columns = db.pragma("table_info(queue_items)") as Array<{ name: string }>;
  if (!columns.some((column) => column.name === "last_blocked_at")) {
    db.prepare("ALTER TABLE queue_items ADD COLUMN last_blocked_at TEXT").run();
    db.prepare("UPDATE queue_items SET last_blocked_at = blocked_since WHERE last_blocked_at IS NULL").run();
  }
  if (!columns.some((column) => column.name === "blocked_attempts")) {
    db.prepare("ALTER TABLE queue_items ADD COLUMN blocked_attempts INTEGER NOT NULL DEFAULT 1").run();
  }
}
