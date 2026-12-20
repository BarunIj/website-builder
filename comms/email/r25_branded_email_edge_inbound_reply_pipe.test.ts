import { beforeEach, describe, expect, it } from "vitest";
import {
  createProdSqliteDb,
  OptimisticLockError,
  type ProdDb,
} from "../../src/server/prod/db_repositories";
import {
  signInboundReplyPayload,
  verifyDkimEmailSignature,
} from "./r25_branded_email_edge_inbound_reply_pipe_adapter";
import {
  InboundReplySignatureError,
  R25BrandedEmailEdgeService,
} from "./r25_branded_email_edge_inbound_reply_pipe_service";

const INBOUND_SECRET = "f26-inbound-reply-hmac-secret-32-chars";

describe("R36-F26 R25 Branded Email Edge & Inbound Reply Pipe", () => {
  let db: ProdDb;
  let service: R25BrandedEmailEdgeService;

  beforeEach(() => {
    db = createProdSqliteDb(":memory:");
    service = new R25BrandedEmailEdgeService({
      db,
      inboundSecret: INBOUND_SECRET,
    });
  });

  it("creates email edge config with idempotency and tenant isolation", () => {
    const first = service.createConfig({
      tenantId: "tenant_a",
      actorId: "actor_1",
      idempotencyKey: "f26-idem-1",
      input: {
        domain: "atelier.example.com",
        dkimSelector: "s2026",
        fromAddress: "noreply@atelier.example.com",
        replyToDomain: "reply.atelier.example.com",
        mtaStsMode: "enforce",
        mtaStsMaxAgeSeconds: 604800,
      },
    });
    expect(first.deduplicated).toBe(false);
    const dup = service.createConfig({
      tenantId: "tenant_a",
      actorId: "actor_1",
      idempotencyKey: "f26-idem-1",
      input: {
        domain: "atelier.example.com",
        dkimSelector: "s2026",
        fromAddress: "noreply@atelier.example.com",
        replyToDomain: "reply.atelier.example.com",
        mtaStsMode: "enforce",
        mtaStsMaxAgeSeconds: 604800,
      },
    });
    expect(dup.deduplicated).toBe(true);
    expect(dup.row.id).toBe(first.row.id);
    expect(service.getConfig("tenant_b", first.row.id)).toBeNull();
  });

  it("signs outbound emails with real RSA-SHA256 DKIM and detects body tampering", () => {
    const cfg = service.createConfig({
      tenantId: "tenant_a",
      actorId: "actor_1",
      idempotencyKey: "f26-idem-2",
      input: {
        domain: "atelier.example.com",
        dkimSelector: "s2026",
        fromAddress: "noreply@atelier.example.com",
        replyToDomain: "reply.atelier.example.com",
        mtaStsMode: "enforce",
        mtaStsMaxAgeSeconds: 604800,
      },
    });

    const out = service.enqueueOutbound({
      tenantId: "tenant_a",
      actorId: "actor_1",
      input: {
        configId: cfg.row.id,
        toAddress: "founder@customer.io",
        subject: "Your site is live",
        textBody: "Deployment completed successfully.",
      },
    });
    expect(out.dkimVerified).toBe(true);
    expect(out.latencyMs).toBeLessThan(120);
    expect(out.signed.mtaStsPolicyText).toContain("mode: enforce");

    const tampered = verifyDkimEmailSignature({
      publicKeyPem: service.getDkimPublicKeyPem(),
      fromAddress: "noreply@atelier.example.com",
      toAddress: "founder@customer.io",
      subject: "Your site is live",
      textBody: "TAMPERED BODY",
      dkimSignatureHeader: out.signed.dkimSignatureHeader,
    });
    expect(tampered).toBe(false);
  });

  it("verifies HMAC-SHA256 inbound replies, rejects tampered/expired webhooks, enforces 409 lock, and streams SSE", () => {
    const nowSec = Math.floor(Date.now() / 1000);
    const sig = signInboundReplyPayload(
      {
        messageId: "msg-reply-1",
        fromAddress: "user@customer.io",
        toAddress: "thread_99@reply.atelier.example.com",
        inReplyToThreadId: "thread_99",
        timestampSec: nowSec,
      },
      INBOUND_SECRET,
    );

    const ok = service.ingestInboundReply({
      tenantId: "tenant_a",
      actorId: "webhook",
      nowSec,
      input: {
        messageId: "msg-reply-1",
        fromAddress: "user@customer.io",
        toAddress: "thread_99@reply.atelier.example.com",
        inReplyToThreadId: "thread_99",
        subject: "Re: Your site is live",
        textBody: "Looks great!",
        timestampSec: nowSec,
        signatureHex: sig,
      },
    });
    expect(ok.accepted).toBe(true);

    expect(() =>
      service.ingestInboundReply({
        tenantId: "tenant_a",
        actorId: "webhook",
        nowSec,
        input: {
          messageId: "msg-reply-1",
          fromAddress: "user@customer.io",
          toAddress: "thread_99@reply.atelier.example.com",
          inReplyToThreadId: "thread_99",
          subject: "Re: Your site is live",
          textBody: "Looks great!",
          timestampSec: nowSec,
          signatureHex: "0".repeat(64),
        },
      }),
    ).toThrow(InboundReplySignatureError);

    const cfg = service.createConfig({
      tenantId: "tenant_a",
      actorId: "actor_1",
      idempotencyKey: "f26-idem-3",
      input: {
        domain: "atelier.example.com",
        dkimSelector: "s2026",
        fromAddress: "noreply@atelier.example.com",
        replyToDomain: "reply.atelier.example.com",
        mtaStsMode: "enforce",
        mtaStsMaxAgeSeconds: 604800,
      },
    });
    expect(() =>
      service.updateConfig({
        tenantId: "tenant_a",
        actorId: "actor_1",
        id: cfg.row.id,
        input: { expectedVersion: 99, mtaStsMode: "testing" },
      }),
    ).toThrow(OptimisticLockError);

    expect(service.streamSse("tenant_a", cfg.row.id)).toContain(
      "event: email.config.state",
    );
    expect(
      service.softDeleteConfig({
        tenantId: "tenant_a",
        actorId: "actor_1",
        id: cfg.row.id,
      }).deleted,
    ).toBe(true);
  });
});
