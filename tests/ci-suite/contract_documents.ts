import { z } from "zod";

// Only compare the flat JSON request shape we can prove. Unsupported constructs
// are rejected so a resolver or matcher cannot disappear from the comparison.
const method = z.enum([
  "GET",
  "HEAD",
  "OPTIONS",
  "POST",
  "PUT",
  "PATCH",
  "DELETE",
]);
const flatField = z
  .strictObject({
    description: z.string().optional(),
    type: z.enum(["string", "number", "integer", "boolean", "object", "array"]),
  })
  .refine(
    (value) => !["array", "object"].includes(value.type),
    "Nested contracts require a flattened manifest",
  );
const jsonSchema = z.strictObject({
  type: z.literal("object"),
  required: z.array(z.string()).optional(),
  properties: z.record(z.string(), flatField),
  description: z.string().optional(),
});
const operation = z.object({
  $ref: z.never().optional(),
  parameters: z.array(z.never()).optional(),
  requestBody: z
    .object({
      required: z.boolean().optional(),
      content: z.strictObject({
        "application/json": z.object({ schema: jsonSchema }),
      }),
    })
    .optional(),
});
export const openApiRequests = z
  .object({
    openapi: z.string().regex(/^3\.[01]\.\d+$/),
    paths: z.record(z.string(), z.record(z.string(), operation)),
  })
  .transform((doc, ctx) => {
    const output = [];
    for (const [path, ops] of Object.entries(doc.paths)) {
      for (const [key, op] of Object.entries(ops)) {
        const verb = method.safeParse(key.toUpperCase());
        if (!verb.success) {
          ctx.addIssue({ code: "custom", message: "Unsupported path item" });
          return z.NEVER;
        }
        const shape = op.requestBody?.content["application/json"].schema;
        output.push({
          method: verb.data,
          path,
          ...(op.requestBody?.required ? { bodyRequired: true } : {}),
          requiredFields: shape?.required ?? [],
          fieldTypes: Object.fromEntries(
            Object.entries(shape?.properties ?? {}).map(([key, value]) => [
              key,
              value.type,
            ]),
          ),
        });
      }
    }
    return output;
  });

const primitive = z.union([z.string(), z.number().finite(), z.boolean()]);
export const pactRequests = z
  .object({
    consumer: z.object({ name: z.string().trim().min(1) }),
    provider: z.object({ name: z.string().trim().min(1) }),
    interactions: z
      .array(
        z.object({
          request: z.object({
            method: method,
            path: z.string(),
            body: z.record(z.string(), primitive).optional(),
            matchingRules: z.never().optional(),
            generators: z.never().optional(),
          }),
        }),
      )
      .max(512),
  })
  .transform((doc) =>
    doc.interactions.map(({ request }) => {
      const fields = Object.entries(request.body ?? {});
      return {
        method: request.method,
        path: request.path,
        requiredFields: fields.map(([key]) => key),
        fieldTypes: Object.fromEntries(
          fields.map(([key, value]) => [
            key,
            typeof value === "string"
              ? ("string" as const)
              : typeof value === "number"
                ? ("number" as const)
                : ("boolean" as const),
          ]),
        ),
      };
    }),
  );
