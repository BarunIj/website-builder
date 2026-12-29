import { z } from "zod";

export const ConnectorProviderSchema = z.enum([
  "postgres",
  "resend",
  "crm",
  "openapi",
]);

export const WizardStatusSchema = z.enum(["active", "paused", "archived"]);

export const HttpMethodSchema = z.enum(["GET", "POST", "PUT", "DELETE"]);

export const ConnectorOperationSchema = z.object({
  name: z
    .string()
    .trim()
    .min(1)
    .max(80)
    .regex(
      /^[a-zA-Z_][a-zA-Z0-9_]*$/,
      "Operation name must be a valid identifier",
    ),
  method: HttpMethodSchema,
  path: z.string().trim().min(1).max(240),
});

export const CreateWizardSchema = z.object({
  name: z.string().trim().min(1).max(120),
  defaultProvider: ConnectorProviderSchema.default("openapi"),
  autoWrapServerProxyOnCors: z.boolean().default(true),
  hookSloMs: z.number().int().min(1).max(60_000).default(60_000),
});

export const UpdateWizardSchema = z.object({
  name: z.string().trim().min(1).max(120).optional(),
  status: WizardStatusSchema.optional(),
  autoWrapServerProxyOnCors: z.boolean().optional(),
  expectedVersion: z.number().int().min(1),
});

export const GenerateConnectorSchema = z.object({
  wizardId: z.string().trim().min(1).max(128),
  provider: ConnectorProviderSchema,
  baseUrl: z.string().url(),
  operations: z.array(ConnectorOperationSchema).min(1).max(100),
  corsBlocked: z.boolean().default(false),
  scopedDevToken: z.string().min(1).max(512).optional(),
});

export type ConnectorProvider = z.infer<typeof ConnectorProviderSchema>;
export type WizardStatus = z.infer<typeof WizardStatusSchema>;
export type HttpMethod = z.infer<typeof HttpMethodSchema>;
export type ConnectorOperation = z.infer<typeof ConnectorOperationSchema>;
export type CreateWizardInput = z.infer<typeof CreateWizardSchema>;
export type UpdateWizardInput = z.infer<typeof UpdateWizardSchema>;
export type GenerateConnectorInput = z.infer<typeof GenerateConnectorSchema>;

export interface WizardPayload {
  name: string;
  defaultProvider: ConnectorProvider;
  autoWrapServerProxyOnCors: boolean;
  hookSloMs: number;
}
