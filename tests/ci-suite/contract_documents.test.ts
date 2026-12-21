import { describe, expect, it } from "vitest";
import {
  detectSchemaDrift,
  generateIdorProbeMatrix,
} from "./automated_contract_load_regression_ci_suite_adapter";
import { SchemaDriftCheckSchema } from "./automated_contract_load_regression_ci_suite_schema";
const schema = {
  type: "object",
  required: ["project"],
  properties: { project: { type: "string" } },
};
function api(shape: unknown) {
  return {
    openapi: "3.1.0",
    paths: {
      "/builds": {
        post: {
          requestBody: { content: { "application/json": { schema: shape } } },
        },
      },
    },
  };
}
function pact(body: unknown) {
  return {
    consumer: { name: "studio" },
    provider: { name: "builder" },
    interactions: [{ request: { method: "POST", path: "/builds", body } }],
  };
}
describe("flat JSON HTTP request contracts", () => {
  it("compares OpenAPI 3 and Pact requests and flags type drift", () => {
    const pair = SchemaDriftCheckSchema.parse({
      baselineContract: api(schema),
      candidateContract: pact({ project: 42, visible: true }),
    });
    const diff = detectSchemaDrift(
      pair.baselineContract,
      pair.candidateContract,
    );
    expect(diff.breakingChanges.map((c) => c.kind)).toEqual([
      "type_change",
      "new_required_field",
    ]);
    expect(JSON.stringify(pair)).not.toContain("42");
  });
  it("accepts compatible requests and reports removed endpoints", () => {
    const pair = SchemaDriftCheckSchema.parse({
      baselineContract: pact({ project: "one" }),
      candidateContract: api(schema),
    });
    expect(
      detectSchemaDrift(pair.baselineContract, pair.candidateContract)
        .compatible,
    ).toBe(true);
    expect(detectSchemaDrift(pair.baselineContract, []).compatible).toBe(false);
  });
  it("detects a mandatory OpenAPI body even with unchanged fields", () => {
    const candidate = api(schema);
    Object.assign(candidate.paths["/builds"].post.requestBody, {
      required: true,
    });
    const pair = SchemaDriftCheckSchema.parse({
      baselineContract: api(schema),
      candidateContract: candidate,
    });
    expect(
      detectSchemaDrift(
        pair.baselineContract,
        pair.candidateContract,
      ).breakingChanges.map((change) => change.kind),
    ).toEqual(["new_required_body"]);
    expect(
      detectSchemaDrift(pair.candidateContract, pair.baselineContract)
        .compatible,
    ).toBe(true);
  });
  it("rejects unsupported matching, references, nested values and empty baselines", () => {
    for (const baselineContract of [
      [],
      api({ $ref: "#/unknown" }),
      api({
        ...schema,
        properties: {
          project: { type: "string" },
          " project": { type: "number" },
        },
      }),
      {
        ...pact({}),
        interactions: [
          { request: { method: "GET", path: "/projects", matchingRules: {} } },
        ],
      },
      pact({ project: { id: 1 } }),
      api({ ...schema, oneOf: [] }),
      { ...api(schema), openapi: "2.0" },
    ])
      expect(
        SchemaDriftCheckSchema.safeParse({
          baselineContract,
          candidateContract: [],
        }).success,
      ).toBe(false);
    expect(() =>
      generateIdorProbeMatrix({
        tenantIds: Array.from({ length: 65 }, (_, i) => String(i)),
        observeStatus: () => 200,
      }),
    ).toThrow(RangeError);
  });
});
