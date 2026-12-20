import {
  sha256Checksum,
  validateDagKahn,
} from "../../src/server/prod/runtime_primitives";
import type { LocalFirstCodegenCreateInput } from "./local_first_full_stack_ai_app_codegen_schema";

export interface CodegenCompilationArtifact {
  executionOrder: string[];
  generatedFiles: Array<{ path: string; contentHash: string }>;
  deterministicFallback: boolean;
  pipelineDigest: string;
}

export interface LocalFirstCodegenAdapter {
  compile(input: LocalFirstCodegenCreateInput): CodegenCompilationArtifact;
}

export class DefaultLocalFirstCodegenAdapter
  implements LocalFirstCodegenAdapter
{
  compile(input: LocalFirstCodegenCreateInput): CodegenCompilationArtifact {
    const dag = validateDagKahn(input.tasks);
    if (!dag.valid) {
      throw new Error(
        `DAG_CYCLE_OR_MISSING_DEPENDENCY: ${dag.cycleNodes.join(", ")}`,
      );
    }
    if (input.simulateDegraded) {
      throw new Error(
        "OWN13_PROVIDER_UNAVAILABLE: Dyad local codegen pool degraded",
      );
    }

    const byId = new Map(input.tasks.map((t) => [t.id, t]));
    const generatedFiles = dag.order.map((taskId) => {
      const task = byId.get(taskId)!;
      return {
        path: task.targetPath,
        contentHash: sha256Checksum({
          appName: input.appName,
          framework: input.framework,
          taskId,
          targetPath: task.targetPath,
          promptDigest: sha256Checksum(input.prompt),
        }),
      };
    });

    return {
      executionOrder: dag.order,
      generatedFiles,
      deterministicFallback: false,
      pipelineDigest: sha256Checksum({
        order: dag.order,
        generatedFiles,
        tokens: input.designTokensVersion,
      }),
    };
  }
}
