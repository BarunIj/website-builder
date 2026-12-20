// @vitest-environment jsdom
import * as React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { ProdControlPlanePage } from "./prod-control-plane";

afterEach(() => {
  cleanup();
});

describe("ProdControlPlanePage interactive CRUD UI", () => {
  it("renders all 5 Batch 1 feature tabs and empty state", () => {
    render(<ProdControlPlanePage initialApiKey="wb_live_ui_test" />);
    expect(screen.getByRole("tab", { name: /R36-F01/ })).toBeTruthy();
    expect(screen.getByRole("tab", { name: /R36-F02/ })).toBeTruthy();
    expect(screen.getByRole("tab", { name: /R36-F03/ })).toBeTruthy();
    expect(screen.getByRole("tab", { name: /R36-F04/ })).toBeTruthy();
    expect(screen.getByRole("tab", { name: /R36-F05/ })).toBeTruthy();
    expect(screen.getByRole("tab", { name: /R36-F06/ })).toBeTruthy();
    expect(screen.getByRole("tab", { name: /R36-F07/ })).toBeTruthy();
    expect(screen.getByRole("tab", { name: /R36-F08/ })).toBeTruthy();
    expect(screen.getByRole("tab", { name: /R36-F09/ })).toBeTruthy();
    expect(screen.getByRole("tab", { name: /R36-F10/ })).toBeTruthy();
    expect(screen.getByText(/No active R36-F01 records yet/i)).toBeTruthy();
  });

  it("executes authenticated Create, Read, Update, and Delete via fetch", async () => {
    let records = [
      {
        id: "rec_1",
        tenantId: "tenant_alpha",
        idempotencyKey: "idem-ui-1",
        status: "compiled",
        version: 1,
        auditChecksum: "abc123",
        updatedAt: Date.now(),
      },
    ];

    const fetchMock = vi.fn(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const method = (init?.method ?? "GET").toUpperCase();
        const headers = (init?.headers ?? {}) as Record<string, string>;
        expect(headers["x-api-key"]).toBe("wb_live_ui_test");

        if (method === "POST") {
          return new Response(
            JSON.stringify({ record: records[0], degraded: false }),
            { status: 201, headers: { "Content-Type": "application/json" } },
          );
        }
        if (method === "GET") {
          return new Response(JSON.stringify({ items: records }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        if (method === "PATCH") {
          records = [{ ...records[0], version: 2 }];
          return new Response(JSON.stringify({ record: records[0] }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        if (method === "DELETE") {
          records = [];
          return new Response(JSON.stringify({ deleted: true }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        return new Response("{}", { status: 404 });
      },
    );

    render(
      <ProdControlPlanePage
        initialApiKey="wb_live_ui_test"
        fetchImpl={fetchMock as unknown as typeof fetch}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: /Create R36-F01/i }));
    await waitFor(() => expect(screen.getByText("rec_1")).toBeTruthy());

    fireEvent.click(screen.getByRole("button", { name: /^Update$/i }));
    await waitFor(() => expect(screen.getByText("v2")).toBeTruthy());

    fireEvent.click(screen.getByRole("button", { name: /^Delete$/i }));
    await waitFor(() =>
      expect(screen.getByText(/No active R36-F01 records yet/i)).toBeTruthy(),
    );
  });

  it("displays fail-closed error alert when API returns 401", async () => {
    const fetchMock = vi.fn(async () => {
      return new Response(
        JSON.stringify({
          error: { message: "Valid API key or Bearer token is required." },
        }),
        { status: 401, headers: { "Content-Type": "application/json" } },
      );
    });

    render(
      <ProdControlPlanePage fetchImpl={fetchMock as unknown as typeof fetch} />,
    );

    fireEvent.click(screen.getByRole("button", { name: /^Refresh$/i }));
    await waitFor(() =>
      expect(screen.getByRole("alert").textContent).toContain("Valid API key"),
    );
  });

  it("invokes Batch 2 domain actions (F07 Process Durable Queue & F10 Test OpenAI Router) with authenticated fetch", async () => {
    const fetchMock = vi.fn(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.endsWith("/queue/process") && init?.method === "POST") {
          return new Response(JSON.stringify({ processed: 2, acked: 2 }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        if (url.endsWith("/v1/chat/completions") && init?.method === "POST") {
          return new Response(
            JSON.stringify({
              object: "chat.completion",
              x_r38_selected_model: "gemini-2.5-flash",
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        return new Response(JSON.stringify({ items: [] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      },
    );

    render(
      <ProdControlPlanePage
        initialApiKey="wb_live_test_key"
        fetchImpl={fetchMock as unknown as typeof fetch}
      />,
    );

    fireEvent.click(screen.getByRole("tab", { name: /R36-F07/ }));
    const queueBtn = await screen.findByText("Process Durable Queue");
    fireEvent.click(queueBtn);
    await waitFor(() =>
      expect(screen.getByTestId("domain-action-result").textContent).toContain(
        '"acked":2',
      ),
    );

    fireEvent.click(screen.getByRole("tab", { name: /R36-F10/ }));
    const routerBtn = await screen.findByText("Test OpenAI Router");
    fireEvent.click(routerBtn);
    await waitFor(() =>
      expect(screen.getByTestId("domain-action-result").textContent).toContain(
        "gemini-2.5-flash",
      ),
    );
  });

  it("invokes Batch 3 domain actions (F13 Poll Workflow Outbox & F14 Hybrid Search) with authenticated fetch", async () => {
    const fetchMock = vi.fn(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.endsWith("/outbox/poll") && init?.method === "POST") {
          return new Response(JSON.stringify({ polled: 1, delivered: 1 }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        if (url.endsWith("/search") && init?.method === "POST") {
          return new Response(
            JSON.stringify({
              contract: "contracts.search.hybrid.http.v1",
              hits: [{ docId: "doc-1", rrfScore: 0.032 }],
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        return new Response(JSON.stringify({ items: [] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      },
    );

    render(
      <ProdControlPlanePage
        initialApiKey="wb_live_test_key"
        fetchImpl={fetchMock as unknown as typeof fetch}
      />,
    );

    fireEvent.click(screen.getByRole("tab", { name: /R36-F13/ }));
    fireEvent.click(await screen.findByText("Poll Workflow Outbox"));
    await waitFor(() =>
      expect(screen.getByTestId("domain-action-result").textContent).toContain(
        '"delivered":1',
      ),
    );

    fireEvent.click(screen.getByRole("tab", { name: /R36-F14/ }));
    fireEvent.click(await screen.findByText("Hybrid Search"));
    await waitFor(() =>
      expect(screen.getByTestId("domain-action-result").textContent).toContain(
        "contracts.search.hybrid.http.v1",
      ),
    );
  });

  it("renders all 5 Batch 4 feature tabs (R36-F16..R36-F20) and executes authenticated create on R36-F20", async () => {
    const fetchMock = vi.fn(async () => {
      return new Response(
        JSON.stringify({
          record: {
            id: "bill_1",
            tenantId: "tenant_alpha",
            idempotencyKey: "idem-ui-1",
            status: "active",
            version: 1,
            auditChecksum: "chk20",
            updatedAt: Date.now(),
          },
          degraded: false,
        }),
        { status: 201, headers: { "Content-Type": "application/json" } },
      );
    });

    render(
      <ProdControlPlanePage
        initialApiKey="wb_live_test_key"
        fetchImpl={fetchMock as unknown as typeof fetch}
      />,
    );

    expect(screen.getByRole("tab", { name: /R36-F16/ })).toBeTruthy();
    expect(screen.getByRole("tab", { name: /R36-F17/ })).toBeTruthy();
    expect(screen.getByRole("tab", { name: /R36-F18/ })).toBeTruthy();
    expect(screen.getByRole("tab", { name: /R36-F19/ })).toBeTruthy();
    expect(screen.getByRole("tab", { name: /R36-F20/ })).toBeTruthy();

    fireEvent.click(screen.getByRole("tab", { name: /R36-F20/ }));
    fireEvent.click(screen.getByRole("button", { name: /Create R36-F20/i }));
    await waitFor(() =>
      expect(screen.getByText(/R36-F20 created \(bill_1\)/)).toBeTruthy(),
    );
  });

  it("renders all 5 Batch 5 feature tabs (R36-F21..R36-F25) and executes authenticated create on R36-F25", async () => {
    const fetchMock = vi.fn(async () => {
      return new Response(
        JSON.stringify({
          record: {
            id: "flag_1",
            tenantId: "tenant_alpha",
            idempotencyKey: "idem-ui-1",
            status: "active",
            version: 1,
            auditChecksum: "sha256-f25",
            updatedAt: 1_700_000_000_000,
          },
        }),
        { status: 201, headers: { "Content-Type": "application/json" } },
      );
    });

    render(
      <ProdControlPlanePage
        initialApiKey="wb_live_ui_b5"
        fetchImpl={fetchMock as unknown as typeof fetch}
      />,
    );

    expect(screen.getByRole("tab", { name: /R36-F21/ })).toBeTruthy();
    expect(screen.getByRole("tab", { name: /R36-F22/ })).toBeTruthy();
    expect(screen.getByRole("tab", { name: /R36-F23/ })).toBeTruthy();
    expect(screen.getByRole("tab", { name: /R36-F24/ })).toBeTruthy();
    expect(screen.getByRole("tab", { name: /R36-F25/ })).toBeTruthy();

    fireEvent.click(screen.getByRole("tab", { name: /R36-F25/ }));
    fireEvent.click(screen.getByRole("button", { name: /Create R36-F25/i }));
    await waitFor(() =>
      expect(screen.getByText(/R36-F25 created \(flag_1\)/)).toBeTruthy(),
    );
  });

  it("renders all 5 Batch 6 feature tabs (R36-F26..R36-F30) and executes authenticated create on R36-F30", async () => {
    const fetchMock = vi.fn(async () => {
      return new Response(
        JSON.stringify({
          record: {
            id: "ocr_1",
            tenantId: "tenant_alpha",
            idempotencyKey: "idem-ui-1",
            status: "queued",
            version: 1,
            auditChecksum: "sha256-f30",
            updatedAt: 1_700_000_000_000,
          },
        }),
        { status: 201, headers: { "Content-Type": "application/json" } },
      );
    });

    render(
      <ProdControlPlanePage
        initialApiKey="wb_live_ui_b6"
        fetchImpl={fetchMock as unknown as typeof fetch}
      />,
    );

    expect(screen.getByRole("tab", { name: /R36-F26/ })).toBeTruthy();
    expect(screen.getByRole("tab", { name: /R36-F27/ })).toBeTruthy();
    expect(screen.getByRole("tab", { name: /R36-F28/ })).toBeTruthy();
    expect(screen.getByRole("tab", { name: /R36-F29/ })).toBeTruthy();
    expect(screen.getByRole("tab", { name: /R36-F30/ })).toBeTruthy();

    fireEvent.click(screen.getByRole("tab", { name: /R36-F30/ }));
    fireEvent.click(screen.getByRole("button", { name: /Create R36-F30/i }));
    await waitFor(() =>
      expect(screen.getByText(/R36-F30 created \(ocr_1\)/)).toBeTruthy(),
    );
  });

  it("renders all 5 Batch 7 feature tabs (R36-F31..R36-F35) and executes authenticated create on R36-F31", async () => {
    const fetchMock = vi.fn(async () => {
      return new Response(
        JSON.stringify({
          record: {
            id: "sov_1",
            tenantId: "tenant_alpha",
            idempotencyKey: "idem-ui-1",
            status: "active",
            version: 1,
            auditChecksum: "sha256-f31",
            updatedAt: 1_700_000_000_000,
          },
        }),
        { status: 201, headers: { "Content-Type": "application/json" } },
      );
    });

    render(
      <ProdControlPlanePage
        initialApiKey="wb_live_ui_b7"
        fetchImpl={fetchMock as unknown as typeof fetch}
      />,
    );

    expect(screen.getByRole("tab", { name: /R36-F31/ })).toBeTruthy();
    expect(screen.getByRole("tab", { name: /R36-F32/ })).toBeTruthy();
    expect(screen.getByRole("tab", { name: /R36-F33/ })).toBeTruthy();
    expect(screen.getByRole("tab", { name: /R36-F34/ })).toBeTruthy();
    expect(screen.getByRole("tab", { name: /R36-F35/ })).toBeTruthy();

    fireEvent.click(screen.getByRole("tab", { name: /R36-F31/ }));
    fireEvent.click(screen.getByRole("button", { name: /Create R36-F31/i }));
    await waitFor(() =>
      expect(screen.getByText(/R36-F31 created \(sov_1\)/)).toBeTruthy(),
    );
  });

  it("renders all 5 Batch 8 feature tabs (R36-F36..R36-F40) and executes authenticated create on R36-F40", async () => {
    const fetchMock = vi.fn(async () => {
      return new Response(
        JSON.stringify({
          record: {
            id: "plat_1",
            tenantId: "tenant_alpha",
            idempotencyKey: "idem-ui-1",
            status: "active",
            version: 1,
            auditChecksum: "sha256-f40",
            updatedAt: 1_700_000_000_000,
          },
        }),
        { status: 201, headers: { "Content-Type": "application/json" } },
      );
    });

    render(
      <ProdControlPlanePage
        initialApiKey="wb_live_ui_b8"
        fetchImpl={fetchMock as unknown as typeof fetch}
      />,
    );

    expect(screen.getByRole("tab", { name: /R36-F36/ })).toBeTruthy();
    expect(screen.getByRole("tab", { name: /R36-F37/ })).toBeTruthy();
    expect(screen.getByRole("tab", { name: /R36-F38/ })).toBeTruthy();
    expect(screen.getByRole("tab", { name: /R36-F39/ })).toBeTruthy();
    expect(screen.getByRole("tab", { name: /R36-F40/ })).toBeTruthy();

    fireEvent.click(screen.getByRole("tab", { name: /R36-F40/ }));
    fireEvent.click(screen.getByRole("button", { name: /Create R36-F40/i }));
    await waitFor(() =>
      expect(screen.getByText(/R36-F40 created \(plat_1\)/)).toBeTruthy(),
    );
  });

  it("renders Batch 9 feature tabs (R36-F41..F45) and creates R36-F41 workspace", async () => {
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      if (!init?.method || init.method === "GET") {
        return new Response(JSON.stringify({ items: [], count: 0 }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response(
        JSON.stringify({
          record: {
            id: "ws_f41_1",
            status: "active",
            version: 1,
            auditChecksum: "sha256-f41",
            updatedAt: 1_700_000_000_000,
          },
        }),
        { status: 201, headers: { "Content-Type": "application/json" } },
      );
    });

    render(
      <ProdControlPlanePage
        initialApiKey="wb_live_ui_b9"
        fetchImpl={fetchMock as unknown as typeof fetch}
      />,
    );

    expect(screen.getByRole("tab", { name: /R36-F41/ })).toBeTruthy();
    expect(screen.getByRole("tab", { name: /R36-F42/ })).toBeTruthy();
    expect(screen.getByRole("tab", { name: /R36-F43/ })).toBeTruthy();
    expect(screen.getByRole("tab", { name: /R36-F44/ })).toBeTruthy();
    expect(screen.getByRole("tab", { name: /R36-F45/ })).toBeTruthy();

    fireEvent.click(screen.getByRole("tab", { name: /R36-F41/ }));
    fireEvent.click(screen.getByRole("button", { name: /Create R36-F41/i }));
    await waitFor(() =>
      expect(screen.getByText(/R36-F41 created \(ws_f41_1\)/)).toBeTruthy(),
    );
  });

  it("renders Batch 10 (R36-F46..F50) tabs and triggers authenticated create", async () => {
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      if (!init?.method || init.method === "GET") {
        return new Response(JSON.stringify({ items: [], count: 0 }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response(
        JSON.stringify({
          record: {
            id: "rm_f46_1",
            status: "active",
            version: 1,
            auditChecksum: "sha256-f46",
            updatedAt: 1_700_000_000_000,
          },
        }),
        { status: 201, headers: { "Content-Type": "application/json" } },
      );
    });

    render(
      <ProdControlPlanePage
        initialApiKey="wb_live_ui_b10"
        fetchImpl={fetchMock as unknown as typeof fetch}
      />,
    );

    expect(screen.getByRole("tab", { name: /R36-F46/ })).toBeTruthy();
    expect(screen.getByRole("tab", { name: /R36-F47/ })).toBeTruthy();
    expect(screen.getByRole("tab", { name: /R36-F48/ })).toBeTruthy();
    expect(screen.getByRole("tab", { name: /R36-F49/ })).toBeTruthy();
    expect(screen.getByRole("tab", { name: /R36-F50/ })).toBeTruthy();

    fireEvent.click(screen.getByRole("tab", { name: /R36-F46/ }));
    fireEvent.click(screen.getByRole("button", { name: /Create R36-F46/i }));
    await waitFor(() =>
      expect(screen.getByText(/R36-F46 created \(rm_f46_1\)/)).toBeTruthy(),
    );
  });

  it("renders Batch 11 (R36-F51..F55) tabs and triggers authenticated create", async () => {
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      if (!init?.method || init.method === "GET") {
        return new Response(JSON.stringify({ items: [], count: 0 }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response(
        JSON.stringify({
          record: {
            id: "dbg_f51_1",
            status: "active",
            version: 1,
            auditChecksum: "sha256-f51",
            updatedAt: 1_700_000_000_000,
          },
        }),
        { status: 201, headers: { "Content-Type": "application/json" } },
      );
    });

    render(
      <ProdControlPlanePage
        initialApiKey="wb_live_ui_b11"
        fetchImpl={fetchMock as unknown as typeof fetch}
      />,
    );

    expect(screen.getByRole("tab", { name: /R36-F51/ })).toBeTruthy();
    expect(screen.getByRole("tab", { name: /R36-F52/ })).toBeTruthy();
    expect(screen.getByRole("tab", { name: /R36-F53/ })).toBeTruthy();
    expect(screen.getByRole("tab", { name: /R36-F54/ })).toBeTruthy();
    expect(screen.getByRole("tab", { name: /R36-F55/ })).toBeTruthy();

    fireEvent.click(screen.getByRole("tab", { name: /R36-F51/ }));
    fireEvent.click(screen.getByRole("button", { name: /Create R36-F51/i }));
    await waitFor(() =>
      expect(screen.getByText(/R36-F51 created \(dbg_f51_1\)/)).toBeTruthy(),
    );
  });

  it("renders Batch 12 feature tabs (R36-F56..F60) and creates R36-F56 brand asset slot", async () => {
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      if (!init?.method || init.method === "GET") {
        return new Response(JSON.stringify({ items: [], count: 0 }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response(
        JSON.stringify({
          record: {
            id: "slot_f56_1",
            status: "active",
            version: 1,
            auditChecksum: "sha256-f56",
            updatedAt: 1_700_000_000_000,
          },
        }),
        { status: 201, headers: { "Content-Type": "application/json" } },
      );
    });

    render(
      <ProdControlPlanePage
        initialApiKey="wb_live_ui_b12"
        fetchImpl={fetchMock as unknown as typeof fetch}
      />,
    );

    expect(screen.getByRole("tab", { name: /R36-F56/ })).toBeTruthy();
    expect(screen.getByRole("tab", { name: /R36-F57/ })).toBeTruthy();
    expect(screen.getByRole("tab", { name: /R36-F58/ })).toBeTruthy();
    expect(screen.getByRole("tab", { name: /R36-F59/ })).toBeTruthy();
    expect(screen.getByRole("tab", { name: /R36-F60/ })).toBeTruthy();

    fireEvent.click(screen.getByRole("tab", { name: /R36-F56/ }));
    fireEvent.click(screen.getByRole("button", { name: /Create R36-F56/i }));
    await waitFor(() =>
      expect(screen.getByText(/R36-F56 created \(slot_f56_1\)/)).toBeTruthy(),
    );
  });

  it("renders Batch 13 (R36-F61..R36-F65) interactive tabs and creates R36-F61 seed generator", async () => {
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      if (!init?.method || init.method === "GET") {
        return new Response(JSON.stringify({ items: [], count: 0 }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response(
        JSON.stringify({
          record: {
            id: "seed_f61_1",
            name: "SaaS Demo Seed",
            status: "active",
            version: 1,
            auditChecksum: "sha256-f61",
            updatedAt: 1_700_000_000_000,
          },
        }),
        { status: 201, headers: { "Content-Type": "application/json" } },
      );
    });

    render(
      <ProdControlPlanePage
        initialApiKey="wb_live_ui_b13"
        fetchImpl={fetchMock as unknown as typeof fetch}
      />,
    );

    expect(screen.getByRole("tab", { name: /R36-F61/ })).toBeTruthy();
    expect(screen.getByRole("tab", { name: /R36-F62/ })).toBeTruthy();
    expect(screen.getByRole("tab", { name: /R36-F63/ })).toBeTruthy();
    expect(screen.getByRole("tab", { name: /R36-F64/ })).toBeTruthy();
    expect(screen.getByRole("tab", { name: /R36-F65/ })).toBeTruthy();

    fireEvent.click(screen.getByRole("tab", { name: /R36-F61/ }));
    fireEvent.click(screen.getByRole("button", { name: /Create R36-F61/i }));
    await waitFor(() =>
      expect(screen.getByText(/R36-F61 created \(seed_f61_1\)/)).toBeTruthy(),
    );
  });

  it("renders Batch 14 (R36-F66..R36-F70) interactive tabs and creates R36-F66 PR sync config", async () => {
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      if (!init?.method || init.method === "GET") {
        return new Response(JSON.stringify({ items: [], count: 0 }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response(
        JSON.stringify({
          record: {
            id: "prsync_f66_1",
            name: "Main PR Sync",
            status: "active",
            version: 1,
            auditChecksum: "sha256-f66",
            updatedAt: 1_700_000_000_000,
          },
        }),
        { status: 201, headers: { "Content-Type": "application/json" } },
      );
    });

    render(
      <ProdControlPlanePage
        initialApiKey="wb_live_ui_b14"
        fetchImpl={fetchMock as unknown as typeof fetch}
      />,
    );

    expect(screen.getByRole("tab", { name: /R36-F66/ })).toBeTruthy();
    expect(screen.getByRole("tab", { name: /R36-F67/ })).toBeTruthy();
    expect(screen.getByRole("tab", { name: /R36-F68/ })).toBeTruthy();
    expect(screen.getByRole("tab", { name: /R36-F69/ })).toBeTruthy();
    expect(screen.getByRole("tab", { name: /R36-F70/ })).toBeTruthy();

    fireEvent.click(screen.getByRole("tab", { name: /R36-F66/ }));
    fireEvent.click(screen.getByRole("button", { name: /Create R36-F66/i }));
    await waitFor(() =>
      expect(screen.getByText(/R36-F66 created \(prsync_f66_1\)/)).toBeTruthy(),
    );
  });

  it("renders Batch 15 (R36-F71..R36-F75) interactive tabs and creates R36-F71 telemetry config", async () => {
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      if (!init?.method || init.method === "GET") {
        return new Response(JSON.stringify({ items: [], count: 0 }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response(
        JSON.stringify({
          record: {
            id: "flags_f71_1",
            name: "Prod Flags & Telemetry",
            status: "active",
            version: 1,
            auditChecksum: "sha256-f71",
            updatedAt: 1_760_000_000_000,
          },
        }),
        { status: 201, headers: { "Content-Type": "application/json" } },
      );
    });

    render(
      <ProdControlPlanePage
        initialApiKey="wb_live_ui_b15"
        fetchImpl={fetchMock as unknown as typeof fetch}
      />,
    );

    expect(screen.getByRole("tab", { name: /R36-F71/ })).toBeTruthy();
    expect(screen.getByRole("tab", { name: /R36-F72/ })).toBeTruthy();
    expect(screen.getByRole("tab", { name: /R36-F73/ })).toBeTruthy();
    expect(screen.getByRole("tab", { name: /R36-F74/ })).toBeTruthy();
    expect(screen.getByRole("tab", { name: /R36-F75/ })).toBeTruthy();

    fireEvent.click(screen.getByRole("tab", { name: /R36-F71/ }));
    fireEvent.click(screen.getByRole("button", { name: /Create R36-F71/i }));
    await waitFor(() =>
      expect(screen.getByText(/R36-F71 created \(flags_f71_1\)/)).toBeTruthy(),
    );
  });

  it("renders Batch 16 (R36-F76..R36-F80) interactive tabs and creates R36-F80 pipeline", async () => {
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      if (!init?.method || init.method === "GET") {
        return new Response(JSON.stringify({ items: [], count: 0 }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response(
        JSON.stringify({
          record: {
            id: "aexec_f80_1",
            name: "Autonomous NL Pipeline",
            status: "active",
            version: 1,
            auditChecksum: "sha256-f80",
            updatedAt: 1_760_000_000_000,
          },
        }),
        { status: 201, headers: { "Content-Type": "application/json" } },
      );
    });

    render(
      <ProdControlPlanePage
        initialApiKey="wb_live_ui_b16"
        fetchImpl={fetchMock as unknown as typeof fetch}
      />,
    );

    expect(screen.getByRole("tab", { name: /R36-F76/ })).toBeTruthy();
    expect(screen.getByRole("tab", { name: /R36-F77/ })).toBeTruthy();
    expect(screen.getByRole("tab", { name: /R36-F78/ })).toBeTruthy();
    expect(screen.getByRole("tab", { name: /R36-F79/ })).toBeTruthy();
    expect(screen.getByRole("tab", { name: /R36-F80/ })).toBeTruthy();

    fireEvent.click(screen.getByRole("tab", { name: /R36-F80/ }));
    fireEvent.click(screen.getByRole("button", { name: /Create R36-F80/i }));
    await waitFor(() =>
      expect(screen.getByText(/R36-F80 created \(aexec_f80_1\)/)).toBeTruthy(),
    );
  });
});
