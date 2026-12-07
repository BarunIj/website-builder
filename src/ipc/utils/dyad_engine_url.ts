import { requireDyadHostedServices } from "./dyad_hosted_services";
import { canUseDyadEndpoint } from "@/shared/standalone_config";

function configuredEngineUrl() {
  return process.env.DYAD_ENGINE_URL ?? "https://engine.dyad.sh/v1";
}

export function isDyadEngineAvailable(): boolean {
  return canUseDyadEndpoint(configuredEngineUrl());
}

export function getDyadEngineBaseUrl(): string {
  const url = configuredEngineUrl();
  requireDyadHostedServices(url);
  return url;
}
