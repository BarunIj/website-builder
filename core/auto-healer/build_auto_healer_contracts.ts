import { z } from "zod";

export const DiagnosticSourceSchema = z.enum(["tsc", "oxlint", "vite_hmr"]);
export type DiagnosticSource = z.infer<typeof DiagnosticSourceSchema>;

export const AutoHealerStatusSchema = z.enum(["active", "paused", "archived"]);
export type AutoHealerStatus = z.infer<typeof AutoHealerStatusSchema>;

export const CreateAutoHealerSchema = z.object({
  name: z.string().trim().min(1).max(120),
  maxAttempts: z.number().int().min(1).max(3).default(3),
  rollbackOnLoop: z.boolean().default(true),
  watchSources: z
    .array(DiagnosticSourceSchema)
    .min(1)
    .default(["tsc", "oxlint", "vite_hmr"]),
  targetAutoFixRatePct: z.number().int().min(50).max(100).default(92),
});
export type CreateAutoHealerInput = z.input<typeof CreateAutoHealerSchema>;
export type ParsedCreateAutoHealerInput = z.output<
  typeof CreateAutoHealerSchema
>;

export const UpdateAutoHealerSchema = z.object({
  expectedVersion: z.number().int().min(1),
  name: z.string().trim().min(1).max(120).optional(),
  maxAttempts: z.number().int().min(1).max(3).optional(),
  rollbackOnLoop: z.boolean().optional(),
  watchSources: z.array(DiagnosticSourceSchema).min(1).optional(),
  targetAutoFixRatePct: z.number().int().min(50).max(100).optional(),
  status: AutoHealerStatusSchema.optional(),
});
export type UpdateAutoHealerInput = z.input<typeof UpdateAutoHealerSchema>;
export type ParsedUpdateAutoHealerInput = z.output<
  typeof UpdateAutoHealerSchema
>;

export const DiagnosticItemSchema = z.object({
  filePath: z.string().min(1),
  line: z.number().int().min(1),
  code: z.string().min(1),
  message: z.string().min(1),
  fixable: z.boolean().default(true),
});
export type DiagnosticItem = z.output<typeof DiagnosticItemSchema>;

export const RunAutoHealSchema = z.object({
  diagnosticSource: DiagnosticSourceSchema,
  attemptNumber: z.number().int().min(1).max(10).default(1),
  checkpointSha: z.string().min(6).max(128).default("ckpt_head"),
  diagnostics: z.array(DiagnosticItemSchema).min(1),
});
export type RunAutoHealInput = z.input<typeof RunAutoHealSchema>;
export type ParsedRunAutoHealInput = z.output<typeof RunAutoHealSchema>;

export interface AutoHealerPayload {
  name: string;
  maxAttempts: number;
  rollbackOnLoop: boolean;
  watchSources: DiagnosticSource[];
  targetAutoFixRatePct: number;
  status: AutoHealerStatus;
}

export interface SurgicalPatchSuggestion {
  filePath: string;
  line: number;
  code: string;
  strategy:
    | "relative_import_rewrite"
    | "remove_unused_import"
    | "named_export_fix"
    | "lint_autofix"
    | "type_guard_narrowing";
  summary: string;
  patchDiff: string;
}

export interface AutoHealRunResult {
  runId: string;
  healerId: string;
  diagnosticSource: DiagnosticSource;
  attemptNumber: number;
  errorsDetected: number;
  errorsFixed: number;
  unfixableCount: number;
  autoFixRatePct: number;
  meetsTargetRate: boolean;
  rolledBack: boolean;
  rollbackTarget: string | null;
  latencyMs: number;
  healSha256: string;
  patches: SurgicalPatchSuggestion[];
  createdAtMs: number;
}
