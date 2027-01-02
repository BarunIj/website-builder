import { expect, it } from "vitest";
import { contract, openFixture } from "./http";
import { createF16Module } from "../../src/server/prod/routes/f16_route";
import ts from "typescript";
import { parse } from "protobufjs";
const input = {
  contractVersion: "v1.0.0",
  serviceName: "projects",
  targetLanguages: ["typescript", "grpc_proto3"],
  freezeContract: true,
  endpoints: [
    {
      operationId: "listProjects",
      method: "GET",
      path: "/api/v1/projects",
      summary: "List projects",
      responseFields: { id: "string" },
      requiredScopes: ["read:projects"],
    },
  ],
  grantedScopes: ["read:projects"],
};
contract(createF16Module, input, { ...input, serviceName: "another" });
it("validates contract scope and identifiers before persisting compilable artifacts", async () => {
  const f = await openFixture(createF16Module, ":memory:");
  try {
    expect(
      (
        await f.call("POST", "", {
          ...input,
          grantedScopes: ["write:projects"],
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await f.call("POST", "", {
          ...input,
          endpoints: [{ ...input.endpoints[0], path: "/api/v1/../private" }],
        })
      ).status,
    ).toBe(400);
    expect(f.usage()).toHaveLength(0);
    const { record } = await (await f.call("POST", "", input)).json();
    const { artifacts, openApiSpec } = record.payload;
    expect(
      openApiSpec.paths["/api/v1/projects"].get["x-required-scopes"],
    ).toEqual(["read:projects"]);
    expect(
      ts.transpileModule(artifacts.typescript, {
        reportDiagnostics: true,
        compilerOptions: { target: ts.ScriptTarget.ES2022 },
      }).diagnostics,
    ).toEqual([]);
    expect(
      parse(artifacts.grpc_proto3)
        .root.resolveAll()
        .lookupService("projects.v1_0_0.ProjectsService").methods.ListProjects,
    ).toBeDefined();
  } finally {
    f.close();
  }
});

import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { once } from "node:events";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DrizzleApiKeyRepository } from "../../src/server/prod/db_repositories";
import { sha256Hex } from "../../src/server/auth/prod_auth_guard";

it("rejects expired grants and incompatible releases before generating a contract", async () => {
  const f = await openFixture(createF16Module, ":memory:");
  try {
    const token = randomUUID();
    await new DrizzleApiKeyRepository(f.db).createKey({
      keyId: randomUUID(),
      keyHash: sha256Hex(token),
      tenantId: "one",
      actorId: "alice",
      roles: ["owner"],
      expiresAt: Date.now() - 1000,
    });
    expect((await f.call("POST", "", input, token)).status).toBe(401);
    for (const contractVersion of ["v2.0.0", "v1.1.0", "v1.0.01"]) {
      expect(
        (await f.call("POST", "", { ...input, contractVersion })).status,
      ).toBe(400);
    }
    expect(f.usage()).toHaveLength(0);
    expect(
      (await f.call("POST", "", { ...input, contractVersion: "v1.0.1" }))
        .status,
    ).toBe(201);
    expect(f.usage()).toHaveLength(1);
  } finally {
    f.close();
  }
});

it("executes the emitted client against a loopback API with the contract method, path and key", async () => {
  const f = await openFixture(createF16Module, ":memory:");
  const tmp = mkdtempSync(join(tmpdir(), "f16-sdk-"));
  const token = randomUUID();
  const server = createServer((req, res) => {
    if (
      req.method !== "GET" ||
      req.url !== "/api/v1/projects" ||
      req.headers["x-api-key"] !== token
    ) {
      res.writeHead(403).end();
      return;
    }
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ id: "project-42" }));
  });
  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string")
      throw new Error("No loopback listener");
    const { record } = await (await f.call("POST", "", input)).json();
    const source = record.payload.artifacts.typescript;
    const { outputText } = ts.transpileModule(source, {
      compilerOptions: {
        module: ts.ModuleKind.ESNext,
        target: ts.ScriptTarget.ES2022,
      },
    });
    writeFileSync(join(tmp, "client.mjs"), outputText);
    writeFileSync(
      join(tmp, "run.mjs"),
      'import { ProjectsClient } from "./client.mjs"; const client=new ProjectsClient(process.argv[2],process.env.TEST_KEY); console.log(JSON.stringify(await client.listProjects()));',
    );
    const { stdout } = await promisify(execFile)(
      process.execPath,
      [join(tmp, "run.mjs"), "http://127.0.0.1:" + address.port],
      { env: { TEST_KEY: token }, timeout: 5000 },
    );
    expect(JSON.parse(stdout)).toEqual({ id: "project-42" });
  } finally {
    server.close();
    server.closeAllConnections();
    f.close();
    rmSync(tmp, { recursive: true, force: true });
  }
}, 10000);
