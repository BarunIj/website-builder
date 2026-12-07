import type { getStandaloneConfig } from "@/shared/standalone_config";

type StandaloneConfig = ReturnType<typeof getStandaloneConfig>;

declare global {
  interface Window {
    websiteBuilderConfig?: StandaloneConfig;
  }
}

const defaults: StandaloneConfig = {
  dyadServicesEnabled: false,
  releaseChecksEnabled: false,
  postHogProjectKey: null,
};

export function getRendererStandaloneConfig(): StandaloneConfig {
  return typeof window === "undefined"
    ? defaults
    : (window.websiteBuilderConfig ?? defaults);
}
