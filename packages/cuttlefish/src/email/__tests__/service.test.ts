import crypto from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { withTempCuttlefishHome } from "../../test-utils/cuttlefish-home.js";

const testHome = withTempCuttlefishHome("cuttlefish-email-");

const RAW_EMAIL = Buffer.from([
  "From: Support <support@example.com>",
  "To: Ops <ops@example.com>",
  "Subject: Login issue",
  "Message-ID: <msg-1@example.com>",
  "Date: Thu, 27 Jun 2026 12:00:00 +0000",
  "MIME-Version: 1.0",
  'Content-Type: multipart/mixed; boundary="b1"',
  "",
  "--b1",
  'Content-Type: text/plain; charset="utf-8"',
  "",
  "Please investigate the login issue.",
  "",
  "--b1",
  'Content-Type: text/plain; name="details.txt"',
  'Content-Disposition: attachment; filename="details.txt"',
  "Content-Transfer-Encoding: base64",
  "",
  "ZGV0YWlscw==",
  "--b1--",
  "",
].join("\r\n"));

/** RAW_EMAIL with a stamped `Authentication-Results` header (the trusted MTA's). */
function withAuthResults(auth: string): Buffer {
  return Buffer.from(RAW_EMAIL.toString("utf-8").replace(
    "MIME-Version: 1.0",
    `MIME-Version: 1.0\r\nAuthentication-Results: ${auth}`,
  ));
}

function withDuplicateAuthResults(first: string, second: string): Buffer {
  return Buffer.from(RAW_EMAIL.toString("utf-8").replace(
    "MIME-Version: 1.0",
    `MIME-Version: 1.0\r\nAuthentication-Results: ${first}\r\nAuthentication-Results: ${second}`,
  ));
}

/** A message that passes the fail-closed auth gate (AR-02) and may auto-ingest. */
const RAW_EMAIL_AUTHED = withAuthResults(
  "mx.example; spf=pass smtp.mailfrom=support@example.com; dkim=pass header.d=example.com; dmarc=pass header.from=example.com",
);

describe("EmailService", () => {
  beforeEach(() => {
    vi.resetModules();
  });

  it("dedupes repeated polls and persists attachments through the file registry", async () => {
    const reg = await import("../../sessions/registry.js");
    const { FakeEmailMailboxClient } = await import("../client.js");
    const { EmailService } = await import("../service.js");

    reg.initDb();
    const client = new FakeEmailMailboxClient();
    client.setMessages("ops", [{ providerMessageId: "uid-1", raw: RAW_EMAIL_AUTHED }]);
    const onAutoIngest = vi.fn(async () => "session-email-1");

    const service = new EmailService({
      enabled: true,
      inboxes: [{
        id: "ops",
        address: "ops@example.com",
        username: "ops@example.com",
        password: "secret",
        imapHost: "imap.example.com",
        autoIngest: true,
        allowFrom: ["support@example.com"],
        trustedAuthservIds: ["mx.example"],
      }],
    }, { client, onAutoIngest });

    const first = await service.checkInbox("ops");
    const second = await service.checkInbox("ops");

    expect(first.checked).toBe(1);
    expect(second.checked).toBe(0);
    expect(onAutoIngest).toHaveBeenCalledTimes(1);

    const messages = service.listMessages("ops", 10);
    expect(messages).toHaveLength(1);
    expect(messages[0].status).toBe("ingested");
    expect(messages[0].attachments).toHaveLength(1);
    expect(messages[0].attachments[0].artifactId).toBeTruthy();
    expect(reg.getFile(messages[0].attachments[0].artifactId!)).toBeTruthy();
    expect(reg.listFiles()).toHaveLength(1);
  });

  it("keeps message and ingest-state status consistent on ingest failure and reports degraded health", async () => {
    const reg = await import("../../sessions/registry.js");
    const store = await import("../store.js");
    const { FakeEmailMailboxClient } = await import("../client.js");
    const { EmailService } = await import("../service.js");

    reg.initDb();
    const client = new FakeEmailMailboxClient();
    client.setMessages("ops", [{ providerMessageId: "uid-err", raw: RAW_EMAIL_AUTHED }]);
    const onAutoIngest = vi.fn(async () => {
      throw new Error("engine unavailable");
    });

    const service = new EmailService({
      enabled: true,
      inboxes: [{
        id: "ops",
        address: "ops@example.com",
        username: "ops@example.com",
        password: "secret",
        imapHost: "imap.example.com",
        autoIngest: true,
        allowFrom: ["support@example.com"],
        trustedAuthservIds: ["mx.example"],
      }],
    }, { client, onAutoIngest });

    const first = await service.checkInbox("ops");
    expect(first.messages[0].status).toBe("error");

    // Both status tables agree (no error -> cached downgrade, no divergence).
    const message = service.listMessages("ops", 10)[0];
    expect(message.status).toBe("error");
    expect(store.getEmailIngestState("ops", "uid-err")?.status).toBe("error");

    // A reachable inbox with a failed ingest is degraded, not healthy.
    expect(service.listInboxes().find((i) => i.id === "ops")?.health?.status).toBe("degraded");

    // Re-poll retries the failed ingest (still not "ingested") without downgrading.
    const second = await service.checkInbox("ops");
    expect(second.messages[0].status).toBe("error");
    expect(onAutoIngest).toHaveBeenCalledTimes(2);
    expect(service.listMessages("ops", 10)[0].status).toBe("error");
    expect(store.getEmailIngestState("ops", "uid-err")?.status).toBe("error");
    expect(client.seenIds).toEqual([]);
  });

  it("rolls back earlier attachment artifacts when a later attachment fails", async () => {
    const reg = await import("../../sessions/registry.js");
    const { FakeEmailMailboxClient } = await import("../client.js");
    const { EmailService } = await import("../service.js");
    reg.initDb();

    const rawWithTwoAttachments = Buffer.from(RAW_EMAIL.toString("utf-8").replace(
      "--b1--",
      [
        "--b1",
        'Content-Type: text/plain; name="second.txt"',
        'Content-Disposition: attachment; filename="second.txt"',
        "Content-Transfer-Encoding: base64",
        "",
        "c2Vjb25k",
        "--b1--",
      ].join("\r\n"),
    ));
    const duplicateId = "00000000-0000-4000-8000-000000000001";
    vi.spyOn(crypto, "randomUUID").mockReturnValue(duplicateId);
    const client = new FakeEmailMailboxClient();
    client.setMessages("ops", [{ providerMessageId: "uid-two-attachments", raw: rawWithTwoAttachments }]);
    const service = new EmailService({
      enabled: true,
      inboxes: [{ id: "ops", address: "ops@example.com", username: "ops@example.com", password: "secret", imapHost: "imap.example.com" }],
    }, { client });

    const result = await service.checkInbox("ops");

    expect(result.checked).toBe(0);
    expect(reg.getFile(duplicateId)).toBeUndefined();
    expect(reg.listFiles()).toEqual([]);
  });

  it("does not auto-ingest unless the inbox explicitly opts in (fail-closed)", async () => {
    const reg = await import("../../sessions/registry.js");
    const { FakeEmailMailboxClient } = await import("../client.js");
    const { EmailService } = await import("../service.js");
    reg.initDb();

    const client = new FakeEmailMailboxClient();
    client.setMessages("ops", [{ providerMessageId: "uid-fc", raw: RAW_EMAIL }]);
    const onAutoIngest = vi.fn(async () => "session-x");

    // autoIngest omitted -> must NOT drive an agent run.
    const service = new EmailService({
      enabled: true,
      inboxes: [{ id: "ops", address: "ops@example.com", username: "ops@example.com", password: "secret", imapHost: "imap.example.com" }],
    }, { client, onAutoIngest });

    const result = await service.checkInbox("ops");
    expect(onAutoIngest).not.toHaveBeenCalled();
    expect(result.messages[0].status).toBe("cached");
  });

  it("skips auto-ingest when Authentication-Results reports SPF failure", async () => {
    const reg = await import("../../sessions/registry.js");
    const { FakeEmailMailboxClient } = await import("../client.js");
    const { EmailService } = await import("../service.js");
    reg.initDb();

    const client = new FakeEmailMailboxClient();
    client.setMessages("ops", [{
      providerMessageId: "uid-auth",
      raw: Buffer.from(RAW_EMAIL.toString("utf-8").replace(
        "MIME-Version: 1.0",
        "MIME-Version: 1.0\r\nAuthentication-Results: mx.example; spf=fail smtp.mailfrom=support@example.com",
      )),
    }]);
    const onAutoIngest = vi.fn(async () => "session-x");

    const service = new EmailService({
      enabled: true,
      inboxes: [{
        id: "ops",
        address: "ops@example.com",
        username: "ops@example.com",
        password: "secret",
        imapHost: "imap.example.com",
        autoIngest: true,
        allowFrom: ["support@example.com"],
        trustedAuthservIds: ["mx.example"],
      }],
    }, { client, onAutoIngest });

    const result = await service.checkInbox("ops");
    expect(onAutoIngest).not.toHaveBeenCalled();
    expect(result.messages[0].status).toBe("cached");
    expect(result.messages[0].authResults).toContain("spf=fail");
  });

  it("records an oversized message as an error without parsing or ingesting it", async () => {
    const reg = await import("../../sessions/registry.js");
    const { FakeEmailMailboxClient } = await import("../client.js");
    const { EmailService } = await import("../service.js");
    reg.initDb();

    const client = new FakeEmailMailboxClient();
    client.setMessages("ops", [{ providerMessageId: "uid-big", raw: RAW_EMAIL }]);
    const onAutoIngest = vi.fn(async () => "session-x");

    const service = new EmailService({
      enabled: true,
      inboxes: [{ id: "ops", address: "ops@example.com", username: "ops@example.com", password: "secret", imapHost: "imap.example.com", autoIngest: true, maxMessageBytes: 10 }],
    }, { client, onAutoIngest });

    const result = await service.checkInbox("ops");
    expect(onAutoIngest).not.toHaveBeenCalled();
    expect(result.messages[0].status).toBe("error");
    expect(result.messages[0].error).toMatch(/exceeds size limit/);
    expect(service.listInboxes().find((i) => i.id === "ops")?.health?.status).toBe("degraded");
  });

  it("does not re-ingest a message already handled under its legacy bare-UID key", async () => {
    const reg = await import("../../sessions/registry.js");
    const store = await import("../store.js");
    const { FakeEmailMailboxClient } = await import("../client.js");
    const { EmailService } = await import("../service.js");
    reg.initDb();

    // Simulate a row written before the UIDVALIDITY-namespaced identity: keyed by bare UID.
    store.upsertEmailIngestState({ inboxId: "ops", providerMessageId: "42", emailMessageId: "email-legacy", status: "ingested", sessionId: "s-legacy" });

    const client = new FakeEmailMailboxClient();
    client.setMessages("ops", [{ providerMessageId: "1000:42", raw: RAW_EMAIL }]);
    const onAutoIngest = vi.fn(async () => "session-x");

    const service = new EmailService({
      enabled: true,
      inboxes: [{ id: "ops", address: "ops@example.com", username: "ops@example.com", password: "secret", imapHost: "imap.example.com", autoIngest: true }],
    }, { client, onAutoIngest });

    const result = await service.checkInbox("ops");
    expect(onAutoIngest).not.toHaveBeenCalled();
    expect(result.messages[0].status).toBe("ingested");
  });

  it("never re-dispatches a message stuck in the dispatching claim (at-most-once)", async () => {
    const reg = await import("../../sessions/registry.js");
    const store = await import("../store.js");
    const { FakeEmailMailboxClient } = await import("../client.js");
    const { EmailService } = await import("../service.js");
    reg.initDb();

    // A durable claim left behind by a crash mid-dispatch.
    store.upsertEmailIngestState({ inboxId: "ops", providerMessageId: "1000:50", emailMessageId: "email-stuck", status: "dispatching", sessionId: "s-stuck" });

    const client = new FakeEmailMailboxClient();
    client.setMessages("ops", [{ providerMessageId: "1000:50", raw: RAW_EMAIL }]);
    const onAutoIngest = vi.fn(async () => "session-x");

    const service = new EmailService({
      enabled: true,
      inboxes: [{ id: "ops", address: "ops@example.com", username: "ops@example.com", password: "secret", imapHost: "imap.example.com", autoIngest: true }],
    }, { client, onAutoIngest });

    const result = await service.checkInbox("ops");
    expect(onAutoIngest).not.toHaveBeenCalled();
    expect(result.messages[0].status).toBe("dispatching");
    expect(service.listInboxes().find((i) => i.id === "ops")?.health?.status).toBe("degraded");
  });

  it("continues polling healthy inboxes when one inbox fails", async () => {
    const reg = await import("../../sessions/registry.js");
    const { FakeEmailMailboxClient } = await import("../client.js");
    const { EmailService } = await import("../service.js");

    reg.initDb();
    const client = new FakeEmailMailboxClient();
    client.failInbox("broken");
    client.setMessages("healthy", [{ providerMessageId: "uid-2", raw: RAW_EMAIL }]);

    const service = new EmailService({
      enabled: true,
      inboxes: [
        {
          id: "broken",
          address: "broken@example.com",
          username: "broken@example.com",
          password: "secret",
          imapHost: "imap.example.com",
          autoIngest: false,
        },
        {
          id: "healthy",
          address: "healthy@example.com",
          username: "healthy@example.com",
          password: "secret",
          imapHost: "imap.example.com",
          autoIngest: false,
        },
      ],
    }, { client });

    const results = await service.checkAll();

    expect(results).toHaveLength(2);
    expect(results.find((result) => result.inboxId === "broken")?.checked).toBe(0);
    expect(results.find((result) => result.inboxId === "healthy")?.checked).toBe(1);

    const inboxes = service.listInboxes();
    expect(inboxes.find((inbox) => inbox.id === "broken")?.health?.status).toBe("error");
    expect(inboxes.find((inbox) => inbox.id === "healthy")?.health?.status).toBe("ok");
  });

  it.each([
    ["a missing Authentication-Results header", RAW_EMAIL],
    ["spf=softfail", withAuthResults("mx.example; spf=softfail smtp.mailfrom=support@example.com")],
    ["spf=neutral", withAuthResults("mx.example; spf=neutral smtp.mailfrom=support@example.com")],
    ["dmarc=fail (even with spf=pass)", withAuthResults("mx.example; spf=pass smtp.mailfrom=support@example.com; dmarc=fail")],
    ["dkim=temperror", withAuthResults("mx.example; dkim=temperror header.d=example.com")],
  ])("fails closed and does not auto-ingest with %s (AR-02)", async (_label, raw) => {
    const reg = await import("../../sessions/registry.js");
    const { FakeEmailMailboxClient } = await import("../client.js");
    const { EmailService } = await import("../service.js");
    reg.initDb();

    const client = new FakeEmailMailboxClient();
    client.setMessages("ops", [{ providerMessageId: "uid-unauth", raw }]);
    const onAutoIngest = vi.fn(async () => "session-x");

    const service = new EmailService({
      enabled: true,
      inboxes: [{
        id: "ops",
        address: "ops@example.com",
        username: "ops@example.com",
        password: "secret",
        imapHost: "imap.example.com",
        autoIngest: true,
        allowFrom: ["support@example.com"],
        trustedAuthservIds: ["mx.example"],
      }],
    }, { client, onAutoIngest });

    const result = await service.checkInbox("ops");
    expect(onAutoIngest).not.toHaveBeenCalled();
    expect(result.messages[0].status).toBe("cached");
  });

  it("auto-ingests only when authentication passes (AR-02)", async () => {
    const reg = await import("../../sessions/registry.js");
    const { FakeEmailMailboxClient } = await import("../client.js");
    const { EmailService } = await import("../service.js");
    reg.initDb();

    const client = new FakeEmailMailboxClient();
    client.setMessages("ops", [{
      providerMessageId: "uid-dkim",
      raw: withAuthResults("mx.example; dmarc=pass header.from=example.com"),
    }]);
    const onAutoIngest = vi.fn(async () => "session-ok");

    const service = new EmailService({
      enabled: true,
      inboxes: [{
        id: "ops",
        address: "ops@example.com",
        username: "ops@example.com",
        password: "secret",
        imapHost: "imap.example.com",
        autoIngest: true,
        allowFrom: ["support@example.com"],
        trustedAuthservIds: ["mx.example"],
      }],
    }, { client, onAutoIngest });

    const result = await service.checkInbox("ops");
    expect(onAutoIngest).toHaveBeenCalledTimes(1);
    expect(result.messages[0].status).toBe("ingested");
  });

  it("rejects forged authserv ids and unaligned DMARC passes", async () => {
    const { emailAuthTrusted } = await import("../service.js");

    expect(emailAuthTrusted(
      "mx.attacker.invalid; dmarc=pass header.from=example.com",
      "support@example.com",
      ["mx.example"],
    )).toBe(false);
    expect(emailAuthTrusted(
      "mx.example; dmarc=pass header.from=evil.invalid",
      "support@example.com",
      ["mx.example"],
    )).toBe(false);
    expect(emailAuthTrusted(
      "mx.example; dmarc=pass header.from=example.com",
      "support@example.com",
      ["mx.example"],
    )).toBe(true);
  });

  it("rejects ambiguous duplicate Authentication-Results headers", async () => {
    const reg = await import("../../sessions/registry.js");
    const { FakeEmailMailboxClient } = await import("../client.js");
    const { EmailService } = await import("../service.js");
    reg.initDb();

    const client = new FakeEmailMailboxClient();
    client.setMessages("ops", [{
      providerMessageId: "uid-duplicate-auth",
      raw: withDuplicateAuthResults(
        "mx.example; dmarc=pass header.from=example.com",
        "mx.attacker.invalid; dmarc=pass header.from=example.com",
      ),
    }]);
    const onAutoIngest = vi.fn(async () => "session-should-not-run");
    const service = new EmailService({
      enabled: true,
      inboxes: [{
        id: "ops",
        address: "ops@example.com",
        username: "ops@example.com",
        password: "secret",
        imapHost: "imap.example.com",
        autoIngest: true,
        allowFrom: ["support@example.com"],
        trustedAuthservIds: ["mx.example"],
      }],
    }, { client, onAutoIngest });

    const result = await service.checkInbox("ops");
    expect(onAutoIngest).not.toHaveBeenCalled();
    expect(result.messages[0].authResults).toBeNull();
    expect(result.messages[0].status).toBe("cached");
  });

  it("never returns the IMAP password in the inbox listing DTO (AR-10)", async () => {
    const { EmailService } = await import("../service.js");
    const service = new EmailService({
      enabled: true,
      inboxes: [{
        id: "ops",
        address: "ops@example.com",
        username: "ops@example.com",
        password: "super-secret",
        imapHost: "imap.example.com",
      }],
    }, { client: new (await import("../client.js")).FakeEmailMailboxClient() });

    const inboxes = service.listInboxes();
    expect(inboxes).toHaveLength(1);
    expect(inboxes[0]).not.toHaveProperty("password");
    expect(JSON.stringify(inboxes)).not.toContain("super-secret");
    // Non-secret fields still surface for the dashboard.
    expect(inboxes[0].address).toBe("ops@example.com");
  });
});

it("ties provider acceptance to one queue intent and leaves a waiting thread untouched", async () => {
  const reg = await import("../../sessions/registry.js");
  const { acceptScreenedEmail } = await import("../queue.js");
  const { getEmailMessage } = await import("../store.js");
  const sessionKey = "email:support:thread";
  const session = reg.createSession({ source: "email", sourceRef: sessionKey, engine: "claude", sessionKey, prompt: "initial" });
  const message: import("../../shared/types.js").EmailMessageRecord = {
    id: "mail-1", inboxId: "support", providerMessageId: "first", threadKey: "thread", textBody: "body",
    messageIdHeader: null, fromAddress: null, toAddresses: [], ccAddresses: [], subject: null, receivedAt: null,
    htmlBody: null, headers: {}, authResults: null, attachments: [], status: "cached", sessionId: null, error: null,
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
  };
  const first = acceptScreenedEmail(message, session.id, "screened", ["attachment"]);
  expect(acceptScreenedEmail(message, session.id, "screened", ["attachment"])).toBe(first);
  expect(getEmailMessage(message.id)).toMatchObject({ status: "ingested", sessionId: session.id });
  expect(reg.getQueueItem(first)).toMatchObject({ status: "pending", dispatchAuthority: { mail: { attachmentIds: ["attachment"] } } });
  reg.updateSession(session.id, { status: "waiting", lastError: "human decision" });
  const next = { ...message, id: "mail-2", providerMessageId: "second" };
  expect(() => acceptScreenedEmail(next, session.id, "next", [])).toThrow(/paused/);
  expect(reg.getSession(session.id)).toMatchObject({ status: "waiting", lastError: "human decision" });
  expect(reg.listPendingQueueItems(sessionKey)).toHaveLength(1);
  reg.updateSession(session.id, { status: "idle", lastError: null });
  const { dispatchPendingWebQueueHeadForSessionKey } = await import("../../gateway/api/session-dispatch.js");
  const { SessionQueue } = await import("../../sessions/queue.js");
  const queue = new SessionQueue();
  const ctx = { getConfig: () => ({}), sessionManager: { getEngine: () => undefined, getQueue: () => queue } } as any;
  await dispatchPendingWebQueueHeadForSessionKey(ctx, sessionKey);
  expect(getEmailMessage(message.id)).toMatchObject({ status: "error", sessionId: session.id, error: expect.stringContaining("not available") });
});
