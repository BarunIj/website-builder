import { DyadError, DyadErrorKind } from "@/errors/dyad_error";
import {
  canUseDyadEndpoint,
  DYAD_SERVICES_DISABLED_MESSAGE,
  getStandaloneConfig,
} from "@/shared/standalone_config";

export function requireDyadHostedServices(endpoint?: string): void {
  const enabled = endpoint
    ? canUseDyadEndpoint(endpoint)
    : getStandaloneConfig().dyadServicesEnabled;
  if (!enabled) {
    throw new DyadError(
      DYAD_SERVICES_DISABLED_MESSAGE,
      DyadErrorKind.Precondition,
    );
  }
}
