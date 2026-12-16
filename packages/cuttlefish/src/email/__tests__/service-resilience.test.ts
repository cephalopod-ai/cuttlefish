import { beforeEach, describe, expect, it, vi } from "vitest";
import { withTempCuttlefishHome } from "../../test-utils/cuttlefish-home.js";

withTempCuttlefishHome("cuttlefish-email-resilience-");

function rawEmail(subject: string, extraHeaders: string[] = []): Buffer {
  return Buffer.from([
    "From: Support <support@example.com>",
    "To: Ops <ops@example.com>",
    `Subject: ${subject}`,
    `Message-ID: <${subject}@example.com>`,
    "Date: Thu, 27 Jun 2026 12:00:00 +0000",
    ...extraHeaders,
    "",
    "body",
    "",
  ].join("\r\n"));
}

const INBOX = {
  id: "ops",
  address: "ops@example.com",
  username: "ops@example.com",
  password: "secret",
  imapHost: "imap.example.com",
};

async function makeService(messages: Array<{ providerMessageId: string; raw: Buffer }>) {
  const reg = await import("../../sessions/registry.js");
  const { FakeEmailMailboxClient } = await import("../client.js");
  const { EmailService } = await import("../service.js");
  reg.initDb();
  const client = new FakeEmailMailboxClient();
  client.setMessages("ops", messages);
  return { client, service: new EmailService({ enabled: true, inboxes: [INBOX] }, { client }) };
}

describe("EmailService message isolation", () => {
  beforeEach(() => {
    vi.doUnmock("mailparser");
    vi.resetModules();
  });

  it("accepts a reply whose References header names exactly one message", async () => {
    const { service } = await makeService([{
      providerMessageId: "1:1",
      raw: rawEmail("reply", ["In-Reply-To: <root@example.com>", "References: <root@example.com>"]),
    }]);

    const result = await service.checkInbox("ops");

    expect(result.checked).toBe(1);
    expect(result.messages[0]).toMatchObject({ subject: "reply", status: "cached" });
    expect(service.listInboxes()[0]?.health?.status).toBe("ok");
  });

  it("threads a one-reference reply with later replies in the same conversation", async () => {
    const { service } = await makeService([
      { providerMessageId: "1:1", raw: rawEmail("first", ["References: <root@example.com>"]) },
      { providerMessageId: "1:2", raw: rawEmail("second", ["References: <root@example.com> <first@example.com>"]) },
    ]);

    const { messages } = await service.checkInbox("ops");

    expect(messages).toHaveLength(2);
    expect(messages[0]?.threadKey).toBe(messages[1]?.threadKey);
  });

  it("keeps every address when a recipient header is repeated", async () => {
    const { service } = await makeService([{
      providerMessageId: "1:1",
      raw: rawEmail("two-to", ["To: Second <second@example.com>"]),
    }]);

    const { messages } = await service.checkInbox("ops");

    expect(messages[0]?.toAddresses).toEqual(["ops@example.com", "second@example.com"]);
  });

  it("records one unparseable message as an error and still processes the rest", async () => {
    vi.doMock("mailparser", async (importOriginal) => {
      const actual = await importOriginal<typeof import("mailparser")>();
      return {
        ...actual,
        simpleParser: async (raw: Buffer) => {
          if (raw.toString("utf-8").includes("Subject: poison")) throw new Error("malformed MIME structure");
          return actual.simpleParser(raw);
        },
      };
    });
    const { service, client } = await makeService([
      { providerMessageId: "1:1", raw: rawEmail("poison") },
      { providerMessageId: "1:2", raw: rawEmail("healthy") },
    ]);

    const result = await service.checkInbox("ops");

    expect(result.checked).toBe(2);
    expect(result.messages.map((message) => message.status)).toEqual(["error", "cached"]);
    expect(result.messages[0]?.error).toContain("malformed MIME structure");
    expect(service.listInboxes()[0]?.health?.status).toBe("degraded");
    // Left unread so the operator can still find it in the mailbox.
    expect(client.seenIds).toEqual(["1:2"]);
  });

  it("clears the error once the same message can be read", async () => {
    let broken = true;
    vi.doMock("mailparser", async (importOriginal) => {
      const actual = await importOriginal<typeof import("mailparser")>();
      return { ...actual, simpleParser: async (raw: Buffer) => {
        if (broken) throw new Error("malformed MIME structure");
        return actual.simpleParser(raw);
      } };
    });
    const { service } = await makeService([{ providerMessageId: "1:1", raw: rawEmail("retry") }]);
    expect((await service.checkInbox("ops")).messages[0]?.status).toBe("error");
    broken = false;
    expect((await service.checkInbox("ops")).messages[0]).toMatchObject({ status: "cached", error: null, subject: "retry" });
  });
});
