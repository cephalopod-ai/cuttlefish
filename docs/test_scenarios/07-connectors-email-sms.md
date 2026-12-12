# 07 — Connectors: Slack, WhatsApp, Twilio SMS, Email Inboxes

Connectors turn outside messages into Cuttlefish sessions. They are the
hardest surface to cover with unit tests because the interesting behavior
is the *round trip* — inbound message → session → reply — plus allowlists,
reload semantics, and idempotency under retries.

**Environment gate:** every scenario here requires sandbox credentials
(a throwaway Slack workspace, Twilio test credentials, a disposable IMAP
inbox). If a given connector's sandbox is unavailable, record its scenarios
as **Not executed — environment unavailable**; do not run against anyone's
production workspace or real phone numbers. Never commit credentials; they
live only in the disposable home / local `.env` per the docs.

---

### CN-01 — Slack round trip (happy path)
- Goal: a Slack message becomes a session and the answer comes back to Slack.
- Category: happy path
- Preconditions: Slack connector configured against a sandbox workspace; gateway running.
- Steps:
  1. From Slack, send the bot/channel a small task.
  2. In the dashboard, find the session the message created; watch it run.
  3. Confirm the reply arrives in Slack, in the right channel/thread.
- Expected: one inbound message → one session → one reply; the session is visibly connector-originated and attributed; the dashboard operator can follow the whole exchange.
- Variations: send a second message in the same Slack thread — does it continue the same session (continuity) or open a new one, and is that consistent?; send an empty-ish message ("."), an emoji-only message, and a very long message.

### CN-02 — WhatsApp round trip
- Goal: same as CN-01 for the WhatsApp connector.
- Category: happy path
- Preconditions: WhatsApp connector configured with sandbox/test numbers.
- Steps: mirror CN-01: inbound message → session in dashboard → reply on WhatsApp.
- Expected: as CN-01; media/unsupported message types (an image, a voice note) fail politely or are handled, never crashing the connector.

### CN-03 — Twilio SMS: allowlist, session continuity, replay
- Goal: exercise the documented SMS contract: allowlisted senders create or continue a sender-scoped session and get the completed response back by SMS.
- Category: happy path / boundary / recovery
- Preconditions: Twilio test credentials configured per `docs/TWILIO_SMS.md`; an allowlisted test number and a non-allowlisted test number.
- Steps:
  1. SMS a small task from the **allowlisted** number; confirm a session is created and the reply arrives by SMS.
  2. SMS again from the same number; confirm it *continues* the sender-scoped session.
  3. SMS from the **non-allowlisted** number; confirm it is rejected/ignored and no session is created.
  4. Using Twilio's webhook replay/retry (or resending the same `MessageSid` via the console), confirm the replay guard: no duplicate session turn within the 24h window.
- Expected: exactly the documented behavior — signed webhooks only, allowlist enforced, empty TwiML immediately with the real reply async, replays deduplicated.
- Observe: connector telemetry/logs should describe outcomes without exposing phone numbers or message text (a documented property — check what the operator-visible logs actually show).

### CN-04 — Email inbox ingest and COO auto-ingest
- Goal: configured IMAP inboxes are polled and new mail can auto-ingest into COO-owned sessions (listed feature). Email is inbound-only — no reply is expected.
- Category: happy path / files
- Preconditions: a disposable IMAP inbox configured in `/settings` (up to 3 are supported).
- Steps:
  1. Configure the inbox in `/settings`; save; confirm the settings persist across a daemon restart.
  2. Send the inbox a test email with a small attachment.
  3. Wait past the polling interval; find the normalized message and attachment in the dashboard; if auto-ingest is enabled, find the COO session it created.
- Expected: the message appears with intact subject/body/attachment; auto-ingest creates a traceable COO-owned session; nothing attempts to *send* mail.
- Variations: add a second and third inbox; attempt a fourth (boundary — should be blocked at 3); configure an inbox with a wrong password — expect a visible polling error state, not silence; send an email with an empty body and one with a large-but-safe attachment.

### CN-05 — Connector config reload semantics
- Goal: the documented reload contract: reload tears down active connector routes and rebuilds from current config; a revoked connector cannot come back via a stale reload.
- Category: settings / recovery
- Preconditions: at least one connector live (any of CN-01..04).
- Steps:
  1. With the connector working, trigger `POST /api/connectors/reload` (or the settings-save path that causes it); confirm the connector still works after.
  2. Remove/disable the connector in config; reload; confirm inbound messages are now rejected and no reply is sent.
  3. Restore the config; reload; confirm the connector returns.
- Expected: reload is clean (no window where the connector half-works, no duplicate handlers causing double replies); revocation sticks until config genuinely restores it.
- Variations: send an inbound message *during* the reload window — it should be dropped or queued deliberately, not crash the gateway.

### CN-06 — Quoted text and follow-up survive a connector round trip
- Goal: send a quoted note and continue the conversation from the sandbox connector.
- Category: ordinary input / session continuity.
- Preconditions: a working connector sandbox with simulated delivery.
- Steps:
  1. Send a note containing a quotation, such as “The label says ‘blue box #4’.”
  2. View the inbound note and reply in the dashboard.
  3. Send “What color was the box?” through the same test conversation.
- Expected: text and punctuation survive delivery; the follow-up stays in the same conversation.
- Observe: missing or duplicated messages, formatting changes, or a follow-up in the wrong session.
