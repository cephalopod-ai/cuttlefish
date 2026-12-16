import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { EmailAttachmentRecord, EmailConfig, EmailInboxHealth, EmailMessageRecord, PublicEmailInboxConfig } from "../shared/types.js";
import { FILES_DIR } from "../shared/paths.js";
import { logger } from "../shared/logger.js";
import { sanitizeUploadFilename } from "../gateway/files/storage.js";
import { emailMessageId, getEmailMessage, listEmailInboxHealth, listEmailMessages, persistEmailMessageWithState, resolveEmailIngestState, setEmailInboxHealth } from "./store.js";

const UNPROCESSABLE_PREFIX = "message could not be read: ";

/** Default hard cap on a single raw message's size (25 MiB). Overridable per inbox. */
const DEFAULT_MAX_MESSAGE_BYTES = 25 * 1024 * 1024;

/**
 * Whether an email sender is allowed to auto-trigger an agent run. Fail-closed:
 * if the inbox has no `allowFrom`, NO sender auto-ingests (messages are cached
 * for manual review). Entries match a full address, a bare domain, or `@domain`.
 */
export function emailSenderAllowed(allowFrom: string[] | undefined, fromAddress: string | null): boolean {
  if (!allowFrom || allowFrom.length === 0) return false;
  if (!fromAddress) return false;
  const addr = fromAddress.trim().toLowerCase();
  const domain = addr.includes("@") ? addr.slice(addr.lastIndexOf("@") + 1) : "";
  return allowFrom.some((raw) => {
    const entry = raw.trim().toLowerCase();
    if (!entry) return false;
    if (entry.startsWith("@")) return domain.length > 0 && domain === entry.slice(1);
    if (!entry.includes("@")) return domain.length > 0 && domain === entry;
    return addr === entry;
  });
}

/**
 * Whether a message carries trustworthy, aligned authentication that may
 * auto-trigger an agent run (AR-02). Fail-closed: auto-ingest of untrusted
 * external mail requires the trusted receiving MTA's `Authentication-Results`
 * header to report an aligned DMARC *pass*. Everything else is untrusted and
 * leaves the message cached for manual review rather than auto-run:
 *   - a missing header (spoofable `From` with no verification at all);
 *   - a duplicate / array-valued header (dropped to `null` upstream in
 *     `normalize.ts`'s `headerMap`, so an injected second header cannot forge a
 *     pass — it arrives here as `null`);
 *   - `none` / `neutral` / `softfail` / `temperror` / `permerror` results;
 *   - an outright `fail` on any mechanism, even if another reports pass (e.g. a
 *     forwarded/spoofed message with `spf=pass` but `dkim=fail`).
 */
export function emailAuthTrusted(
  authResults: string | null,
  fromAddress: string | null,
  trustedAuthservIds: string[] | undefined,
): boolean {
  if (!authResults || !fromAddress || !trustedAuthservIds?.length) return false;
  const normalized = authResults.toLowerCase();
  if (/\b(?:dmarc|dkim|spf)=(?:fail|softfail|temperror|permerror)\b/.test(normalized)) return false;
  const separator = normalized.indexOf(";");
  const authservId = normalized.slice(0, separator >= 0 ? separator : normalized.length).trim();
  if (!trustedAuthservIds.some((entry) => entry.trim().toLowerCase() === authservId)) return false;
  const fromDomain = fromAddress.trim().toLowerCase().split("@").pop();
  const headerFrom = /\bheader\.from\s*=\s*([^\s;]+)/.exec(normalized)?.[1]?.replace(/^<|>$/g, "");
  return Boolean(fromDomain && headerFrom === fromDomain && /\bdmarc=pass\b/.test(normalized));
}
import type { EmailMailboxClient } from "./client.js";
import { normalizeEmail, MAX_RAW_MESSAGE_BYTES } from "./normalize.js";
import { deleteFile, insertFile } from "../sessions/registry.js";

export interface EmailServiceDeps {
  client: EmailMailboxClient;
  onAutoIngest?: (message: EmailMessageRecord) => Promise<string | null>;
}

export interface EmailCheckResult {
  inboxId: string;
  checked: number;
  messages: EmailMessageRecord[];
}

async function persistAttachment(messageId: string, attachment: {
  id: string;
  filename: string;
  contentType: string;
  size: number;
  content: Buffer;
  contentId?: string | null;
}): Promise<EmailAttachmentRecord> {
  const artifactId = crypto.randomUUID();
  // Sanitize attachment names before persisting because inbound MIME filenames are untrusted.
  const filename = sanitizeUploadFilename(attachment.filename);
  const dir = path.join(FILES_DIR, artifactId);
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const filePath = path.join(dir, filename);
    fs.writeFileSync(filePath, attachment.content, { mode: 0o600 });
    insertFile({
      id: artifactId,
      filename,
      size: attachment.size,
      mimetype: attachment.contentType,
      path: filePath,
      sha256: crypto.createHash("sha256").update(attachment.content).digest("hex"),
      artifactKind: "downloaded",
      sourcePath: `email:${messageId}:${attachment.id}`,
    });
    return {
      id: attachment.id,
      filename,
      contentType: attachment.contentType,
      size: attachment.size,
      artifactId,
      contentId: attachment.contentId ?? null,
    };
  } catch (err) {
    deleteFile(artifactId);
    fs.rmSync(dir, { recursive: true, force: true });
    throw err;
  }
}

function cleanupPersistedAttachment(attachment: EmailAttachmentRecord): void {
  if (!attachment.artifactId) return;
  deleteFile(attachment.artifactId);
  fs.rmSync(path.join(FILES_DIR, attachment.artifactId), { recursive: true, force: true });
}

async function persistAttachments(messageId: string, attachments: Parameters<typeof persistAttachment>[1][]): Promise<EmailAttachmentRecord[]> {
  const persisted: EmailAttachmentRecord[] = [];
  try {
    for (const attachment of attachments) persisted.push(await persistAttachment(messageId, attachment));
    return persisted;
  } catch (err) {
    for (const attachment of persisted) cleanupPersistedAttachment(attachment);
    throw err;
  }
}

export class EmailService {
  private config: EmailConfig;
  private readonly client: EmailMailboxClient;
  private readonly onAutoIngest?: (message: EmailMessageRecord) => Promise<string | null>;
  private timer: ReturnType<typeof setInterval> | null = null;
  private readonly inFlight = new Set<string>();

  constructor(config: EmailConfig | undefined, deps: EmailServiceDeps) {
    this.config = config ?? {};
    this.client = deps.client;
    this.onAutoIngest = deps.onAutoIngest;
  }

  setConfig(config: EmailConfig | undefined): void {
    this.config = config ?? {};
  }

  start(): void {
    this.stop();
    if (this.config.enabled !== true || !this.config.inboxes?.length) return;
    const intervalMs = Math.max(15, this.config.pollIntervalSeconds ?? 60) * 1000;
    this.timer = setInterval(() => {
      void this.checkAll().catch((err) => logger.error(`Email poll loop failed: ${err instanceof Error ? err.message : String(err)}`));
    }, intervalMs);
    this.timer.unref?.();
    void this.checkAll().catch((err) => logger.error(`Email startup poll failed: ${err instanceof Error ? err.message : String(err)}`));
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  listInboxes(): Array<PublicEmailInboxConfig & { health?: EmailInboxHealth }> {
    const healthByInbox = new Map(listEmailInboxHealth().map((entry) => [entry.inboxId, entry]));
    // Strip the IMAP password before it can reach any API response (AR-10).
    return (this.config.inboxes ?? []).map(({ password: _password, ...inbox }) => ({
      ...inbox,
      health: healthByInbox.get(inbox.id),
    }));
  }

  listMessages(inboxId: string, limit = 20): EmailMessageRecord[] {
    return listEmailMessages(inboxId, limit);
  }

  getMessage(messageId: string): EmailMessageRecord | undefined {
    return getEmailMessage(messageId);
  }

  /** Store a message that could not be read as a visible error. A record already
   *  cached from an earlier poll keeps its content and ingest state. */
  private recordUnprocessable(
    inboxId: string,
    providerMessageId: string,
    reason: string,
    existing?: EmailMessageRecord,
  ): EmailMessageRecord {
    if (existing) return { ...existing, status: "error", error: reason };
    const id = emailMessageId(inboxId, providerMessageId);
    return persistEmailMessageWithState({
      id,
      inboxId,
      providerMessageId,
      messageIdHeader: null,
      threadKey: id,
      fromAddress: null,
      toAddresses: [],
      ccAddresses: [],
      subject: null,
      receivedAt: null,
      textBody: "",
      htmlBody: null,
      headers: {},
      authResults: null,
      attachments: [],
      status: "error",
      sessionId: null,
      error: reason,
    }, { status: "error", sessionId: null, error: reason });
  }

  async checkAll(): Promise<EmailCheckResult[]> {
    const results: EmailCheckResult[] = [];
    for (const inbox of this.config.inboxes ?? []) {
      results.push(await this.checkInbox(inbox.id));
    }
    return results;
  }

  async checkInbox(inboxId: string): Promise<EmailCheckResult> {
    const inbox = (this.config.inboxes ?? []).find((entry) => entry.id === inboxId);
    if (!inbox) throw new Error(`Unknown inbox ${inboxId}`);
    if (this.inFlight.has(inbox.id)) {
      return { inboxId: inbox.id, checked: 0, messages: this.listMessages(inbox.id, inbox.maxMessagesPerPoll ?? 10) };
    }
    this.inFlight.add(inbox.id);
    const checkedAt = new Date().toISOString();
    try {
      const fetched = await this.client.fetchUnread(inbox);
      const maxBytes = Math.min(inbox.maxMessageBytes ?? DEFAULT_MAX_MESSAGE_BYTES, MAX_RAW_MESSAGE_BYTES);
      const results: EmailMessageRecord[] = [];
      for (const message of fetched) {
        // Resource bound: never parse/persist an oversized raw message — mailparser
        // would load the whole buffer into memory. Record it as a visible error.
        if (message.raw.length > maxBytes) {
          const reason = `message exceeds size limit (${message.raw.length} > ${maxBytes} bytes)`;
          results.push(this.recordUnprocessable(inbox.id, message.providerMessageId, reason));
          await this.client.markSeen(inbox, message.providerMessageId).catch(() => {});
          continue;
        }

        // Dedup with a fallback to the legacy bare-UID key so the deploy that
        // introduced the UIDVALIDITY-namespaced identity does not re-ingest the backlog.
        const existing = resolveEmailIngestState(inbox.id, message.providerMessageId);
        const existingMessage = existing?.emailMessageId ? getEmailMessage(existing.emailMessageId) : undefined;
        let normalized: Awaited<ReturnType<typeof normalizeEmail>>;
        try {
          normalized = await normalizeEmail(inbox, message.providerMessageId, message.raw);
        } catch (err) {
          // One message that cannot be read must not stop the poll: it stays
          // unread, so it would fail every later poll and hold back all mail.
          // Storage failures below still do, because they affect every message.
          const reason = `${UNPROCESSABLE_PREFIX}${err instanceof Error ? err.message : String(err)}`;
          logger.warn(`[email] Inbox "${inbox.id}": ${reason}`);
          results.push(this.recordUnprocessable(inbox.id, message.providerMessageId, reason, existingMessage));
          continue;
        }
        const persistedAttachments: EmailAttachmentRecord[] = existingMessage?.attachments?.length
          ? existingMessage.attachments
          : await persistAttachments(normalized.record.id, normalized.attachments);
        // Preserve the prior lifecycle status (never downgrade error -> cached) and
        // write the message + its ingest/dedup state atomically so the two tables
        // cannot diverge.
        // An earlier read failure is not a lifecycle status: this read succeeded.
        const unreadBefore = existing?.error?.startsWith(UNPROCESSABLE_PREFIX) === true;
        const baseStatus = (unreadBefore ? undefined : existing?.status) ?? normalized.record.status;
        const baseError = unreadBefore ? null : existing?.error ?? null;
        const persisted = persistEmailMessageWithState({
          ...normalized.record,
          attachments: persistedAttachments,
          status: baseStatus,
          sessionId: existing?.sessionId ?? null,
          error: baseError,
        }, { status: baseStatus, sessionId: existing?.sessionId ?? null, error: baseError });
        // Fail-closed: auto-ingest of untrusted external mail requires explicit opt-in.
        // `dispatching` and `ingested` are already-claimed states that must never be
        // re-dispatched (at-most-once across a crash/replay).
        const alreadyHandled = existing?.status === "ingested" || existing?.status === "dispatching"
          || (existing?.status === "error" && !!existing.sessionId);
        const senderAllowed = emailSenderAllowed(inbox.allowFrom, persisted.fromAddress);
        if (inbox.autoIngest === true && (!inbox.allowFrom || inbox.allowFrom.length === 0)) {
          logger.warn(`[email] Inbox "${inbox.id}" has autoIngest enabled but no allowFrom — all mail cached, none auto-ingested`);
        }
        // Fail-closed authentication gate: an allowlisted sender is necessary but
        // not sufficient — the message must also carry trustworthy aligned
        // authentication, or a forged `From` could auto-start an agent (AR-02).
        const authTrusted = emailAuthTrusted(persisted.authResults, persisted.fromAddress, inbox.trustedAuthservIds);
        if (inbox.autoIngest === true && !alreadyHandled && senderAllowed && !authTrusted) {
          logger.warn(`[email] Skipping auto-ingest for inbox "${inbox.id}" because a configured trusted authserv-id did not report an aligned DMARC pass`);
        }
        if (inbox.autoIngest === true && !alreadyHandled && senderAllowed && authTrusted && this.onAutoIngest) {
          // Durable claim written BEFORE dispatch so a replay after a mid-dispatch
          // crash sees `dispatching` and does not re-run the agent.
          persistEmailMessageWithState(
            { ...persisted, status: "dispatching", error: null },
            { status: "dispatching", sessionId: persisted.sessionId, error: null },
          );
          try {
            const sessionId = await Promise.resolve().then(() => this.onAutoIngest!(persisted));
            const linked = getEmailMessage(persisted.id);
            // The durable queue may have committed acceptance and even recorded
            // a fast failure before the async callback returned.
            results.push(linked?.sessionId && linked.sessionId === sessionId && linked.status !== "dispatching"
              ? linked : persistEmailMessageWithState(
              { ...persisted, status: "ingested", sessionId, error: null },
              { status: "ingested", sessionId, error: null },
            ));
            await this.client.markSeen(inbox, message.providerMessageId).catch(() => {});
          } catch (err) {
            const error = err instanceof Error ? err.message : String(err);
            results.push(persistEmailMessageWithState(
              { ...persisted, status: "error", sessionId: null, error },
              { status: "error", sessionId: null, error },
            ));
          }
          // Successful dispatches are marked seen. Synchronous failures remain
          // unread so the real IMAP query and the test fake both retry them.
        } else {
          results.push(persisted);
          // Mark cached/already-handled messages seen so unread count stays accurate.
          await this.client.markSeen(inbox, message.providerMessageId).catch(() => {});
        }
      }
      // Reachable but not fully processing — a failed ingest or a claim stuck mid-
      // dispatch (crash) — is degraded, not healthy.
      const degraded = results.some((entry) => entry.status === "error" || entry.status === "dispatching");
      setEmailInboxHealth({
        inboxId: inbox.id,
        status: degraded ? "degraded" : "ok",
        detail: degraded ? "one or more messages failed to ingest or are stuck dispatching" : null,
        lastCheckedAt: checkedAt,
        lastSuccessAt: checkedAt,
        lastErrorAt: degraded ? checkedAt : null,
      });
      return { inboxId: inbox.id, checked: fetched.length, messages: results };
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      setEmailInboxHealth({
        inboxId: inbox.id,
        status: "error",
        detail,
        lastCheckedAt: checkedAt,
        lastSuccessAt: null,
        lastErrorAt: checkedAt,
      });
      return { inboxId: inbox.id, checked: 0, messages: [] };
    } finally {
      this.inFlight.delete(inbox.id);
    }
  }
}
