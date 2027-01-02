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
