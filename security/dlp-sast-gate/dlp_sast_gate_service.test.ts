import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  OptimisticLockError,
  type ProdDb,
  createProdSqliteDb,
} from "../../src/server/prod/db_repositories";
import { DlpSastGateNotFoundError } from "./dlp_sast_gate_contracts";
import { DlpSastGateService } from "./dlp_sast_gate_service";

describe("DlpSastGateService (R36-F72)", () => {
  let db: ProdDb;
  let clockMs: number;
  let service: DlpSastGateService;

  beforeEach(() => {
    db = createProdSqliteDb(":memory:");
    clockMs = 1_760_000_000_000;
    service = new DlpSastGateService(db, () => clockMs);
  });

  afterEach(() => {
    db.$client.close();
  });

  it("supports full CRUD lifecycle and idempotent creation", () => {
    const first = service.createGate(
      "tenant-a",
      "actor-1",
      { name: "Primary OWASP Gate" },
      "idem-gate-1",
    );
    expect(first.replayed).toBe(false);
    expect(first.record.version).toBe(1);
    expect(first.record.payload.blockOnCritical).toBe(true);
    expect(first.record.payload.dlpRules).toEqual([
      "secrets",
      "pii",
      "private_keys",
    ]);

    const replay = service.createGate(
      "tenant-a",
      "actor-1",
      { name: "Primary OWASP Gate" },
      "idem-gate-1",
    );
    expect(replay.replayed).toBe(true);
    expect(replay.record.id).toBe(first.record.id);

    const fetched = service.getGate("tenant-a", first.record.id);
    expect(fetched?.name).toBe("Primary OWASP Gate");

    const list = service.listGates("tenant-a");
    expect(list).toHaveLength(1);

    clockMs += 1000;
    const updated = service.updateGate("tenant-a", "actor-1", first.record.id, {
      name: "Updated OWASP Gate",
      status: "paused",
      expectedVersion: 1,
    });
    expect(updated.version).toBe(2);
    expect(updated.status).toBe("paused");
    expect(updated.name).toBe("Updated OWASP Gate");

    const deleted = service.deleteGate("tenant-a", "actor-1", first.record.id);
    expect(deleted).toBe(true);
    expect(service.getGate("tenant-a", first.record.id)).toBeNull();
  });

  it("enforces optimistic locking on concurrent updates", () => {
    const { record } = service.createGate("tenant-a", "actor-1", {
      name: "Lock Test Gate",
    });

    service.updateGate("tenant-a", "actor-1", record.id, {
      name: "V2",
      expectedVersion: 1,
    });

    expect(() =>
      service.updateGate("tenant-a", "actor-1", record.id, {
        name: "Stale Write",
        expectedVersion: 1,
      }),
    ).toThrow(OptimisticLockError);
  });

  it("isolates gates and scans strictly by tenant", () => {
    const { record } = service.createGate("tenant-a", "actor-a", {
      name: "Tenant A Gate",
    });

    service.runScan("tenant-a", "actor-a", record.id, {
      sourceFiles: [{ path: "src/ok.ts", content: "export const x = 1;" }],
    });

    expect(service.getGate("tenant-b", record.id)).toBeNull();
    expect(service.listGates("tenant-b")).toHaveLength(0);
    expect(service.listScans("tenant-b", record.id)).toHaveLength(0);
    expect(service.deleteGate("tenant-b", "actor-b", record.id)).toBe(false);
    expect(() =>
      service.runScan("tenant-b", "actor-b", record.id, { sourceFiles: [] }),
    ).toThrow(DlpSastGateNotFoundError);
  });

  it("blocks prompts containing AWS keys, private keys, or SSNs", () => {
    const { record } = service.createGate("tenant-a", "actor-1", {
      name: "DLP Prompt Gate",
    });

    const result = service.runScan("tenant-a", "actor-1", record.id, {
      promptText:
        "Deploy using AKIAIOSFODNN7EXAMPLE and -----BEGIN PRIVATE KEY----- for user alice@corp.example with SSN 123-45-6789",
    });

    expect(result.blocked).toBe(true);
    expect(result.scanStage).toBe("prompt-dlp");
    expect(result.criticalCount).toBe(3);
    expect(result.highCount).toBe(1);
    expect(result.findings.some((f) => f.category === "secrets")).toBe(true);
    expect(result.findings.some((f) => f.category === "private_keys")).toBe(
      true,
    );
    expect(result.findings.some((f) => f.category === "pii")).toBe(true);
  });

  it("detects and blocks XSS, SQLi, and SSRF vulnerabilities in generated code", () => {
    const { record } = service.createGate("tenant-a", "actor-1", {
      name: "OWASP Code Gate",
    });

    const result = service.runScan("tenant-a", "actor-1", record.id, {
      sourceFiles: [
        {
          path: "src/components/View.tsx",
          content:
            "export const View = ({ html }: { html: string }) => <div dangerouslySetInnerHTML={{ __html: html }} />;\nconst run = (code: string) => eval(code);\nel.innerHTML = html;",
        },
        {
          path: "src/db/query.ts",
          content:
            "export const q = (id: string) => `SELECT * FROM users WHERE id = ${id}`;\nexport const q2 = (n: string) => 'DELETE FROM items WHERE name = ' + n;",
        },
        {
          path: "src/api/proxy.ts",
          content:
            "export const p = (req: { url: string }) => fetch(req.url);\nexport const meta = () => fetch('http://169.254.169.254/latest/meta-data/');",
        },
      ],
    });

    expect(result.blocked).toBe(true);
    expect(result.scanStage).toBe("code-sast");
    expect(result.findings.filter((f) => f.category === "xss")).toHaveLength(3);
    expect(result.findings.filter((f) => f.category === "sqli")).toHaveLength(
      2,
    );
    expect(result.findings.filter((f) => f.category === "ssrf")).toHaveLength(
      2,
    );
    expect(result.unwaivedCriticalCount).toBe(7);
  });

  it("supports auto-explain and waiver to unblock false positives", () => {
    const { record } = service.createGate("tenant-a", "actor-1", {
      name: "Waiver Gate",
      allowAutoExplainWaiver: true,
    });

    const payload = {
      sourceFiles: [
        {
          path: "src/preview.tsx",
          content:
            "export const Preview = ({ safeHtml }: { safeHtml: string }) => <div dangerouslySetInnerHTML={{ __html: safeHtml }} />;",
        },
      ],
    };

    const initial = service.runScan("tenant-a", "actor-1", record.id, payload);
    expect(initial.blocked).toBe(true);
    expect(initial.findings).toHaveLength(1);
    const finding = initial.findings[0];
    expect(finding.autoExplanation.length).toBeGreaterThan(20);
    expect(finding.remediation.length).toBeGreaterThan(20);

    clockMs += 500;
    const waived = service.runScan("tenant-a", "actor-1", record.id, {
      ...payload,
      waiveFindingIds: [finding.id],
      waiverReason: "Sanitized upstream via DOMPurify strict profile",
    });

    expect(waived.blocked).toBe(false);
    expect(waived.criticalCount).toBe(1);
    expect(waived.waivedCount).toBe(1);
    expect(waived.unwaivedCriticalCount).toBe(0);
    expect(waived.findings[0].waived).toBe(true);
    expect(waived.findings[0].waiverReason).toBe(
      "Sanitized upstream via DOMPurify strict profile",
    );
  });

  it("passes clean code with zero critical findings and records immutable scan ledger", () => {
    const { record } = service.createGate("tenant-a", "actor-1", {
      name: "Clean Gate",
    });

    const clean = service.runScan("tenant-a", "actor-1", record.id, {
      promptText: "Create a responsive landing page with a pricing table.",
      sourceFiles: [
        {
          path: "src/App.tsx",
          content:
            "export function App() { return <main><h1>Hello</h1></main>; }",
        },
      ],
    });

    expect(clean.blocked).toBe(false);
    expect(clean.failClosed).toBe(false);
    expect(clean.criticalCount).toBe(0);
    expect(clean.highCount).toBe(0);
    expect(clean.waivedCount).toBe(0);
    expect(clean.scanStage).toBe("prompt+code");

    clockMs += 500;
    const outage = service.runScan("tenant-a", "actor-1", record.id, {
      simulateEngineOutage: true,
      sourceFiles: [
        {
          path: "src/App.tsx",
          content: "export const ok = true;",
        },
      ],
    });
    expect(outage.blocked).toBe(true);
    expect(outage.failClosed).toBe(true);

    const ledger = service.listScans("tenant-a", record.id);
    expect(ledger).toHaveLength(2);
    expect(ledger[0].scanStage).toBe("outage-fail-closed");
    expect(ledger[0].blocked).toBe(1);
    expect(ledger[1].scanStage).toBe("prompt+code");
    expect(ledger[1].blocked).toBe(0);
    expect(ledger[1].scanSha256).toBe(clean.scanSha256);
  });
});
