export const APP_DISPLAY_NAME = "Website Builder";
export const APP_PACKAGE_NAME = "website-builder";
export const GITHUB_REPOSITORY = "BarunIj/website-builder";
export const REPOSITORY_URL = `https://github.com/${GITHUB_REPOSITORY}`;

export const DYAD_SERVICES_DISABLED_MESSAGE =
  "Dyad hosted services are disabled. Set WEBSITE_BUILDER_ENABLE_DYAD_SERVICES=true to use them.";

export function getStandaloneConfig(env = process.env) {
  return {
    dyadServicesEnabled: env.WEBSITE_BUILDER_ENABLE_DYAD_SERVICES === "true",
    releaseChecksEnabled: env.WEBSITE_BUILDER_ENABLE_RELEASE_CHECKS === "true",
    postHogProjectKey:
      env.WEBSITE_BUILDER_ENABLE_TELEMETRY === "true"
        ? env.WEBSITE_BUILDER_POSTHOG_PROJECT_KEY?.trim() || null
        : null,
  };
}

export function isDyadHostedUrl(url: string): boolean {
  try {
    const host = new URL(url).hostname.replace(/\.$/, "");
    return host === "dyad.sh" || host.endsWith(".dyad.sh");
  } catch {
    return false;
  }
}

// Explicitly configured local, self-hosted, and test endpoints stay usable
// without giving the original hosted service access to the user's data.
export function canUseDyadEndpoint(url: string): boolean {
  return !isDyadHostedUrl(url) || getStandaloneConfig().dyadServicesEnabled;
}
