import { afterEach, describe, expect, it, vi } from "vitest";
import { getStandaloneConfig, isDyadHostedUrl } from "./standalone_config";
import {
  getBuiltinLanguageModelCatalog,
  getCodexClientVersion,
} from "@/ipc/shared/remote_language_model_catalog";
import { getRemoteDesktopConfig } from "@/ipc/shared/remote_desktop_config";
import { getRemoteMcpCatalog } from "@/ipc/shared/remote_mcp_catalog";
import { getAllTemplates } from "@/ipc/utils/template_utils";
import { getDyadEngineBaseUrl } from "@/ipc/utils/dyad_engine_url";
import fetchService from "@/ipc/utils/native_fetch";
import { isPostHogSourcemapUploadEnabled } from "@/lib/posthog_sourcemaps";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("standalone defaults", () => {
  it("requires explicit opt-in and an explicit telemetry project key", () => {
    expect(getStandaloneConfig({})).toEqual({
      dyadServicesEnabled: false,
      releaseChecksEnabled: false,
      postHogProjectKey: null,
    });
    expect(
      getStandaloneConfig({
        WEBSITE_BUILDER_POSTHOG_PROJECT_KEY: "local-project",
      }).postHogProjectKey,
    ).toBeNull();
    expect(
      getStandaloneConfig({ WEBSITE_BUILDER_ENABLE_TELEMETRY: "true" })
        .postHogProjectKey,
    ).toBeNull();
    expect(
      getStandaloneConfig({
        WEBSITE_BUILDER_ENABLE_TELEMETRY: "true",
        WEBSITE_BUILDER_POSTHOG_PROJECT_KEY: "local-project",
      }).postHogProjectKey,
    ).toBe("local-project");
    expect(
      isPostHogSourcemapUploadEnabled({ POSTHOG_UPLOAD_SOURCEMAPS: "true" }),
    ).toBe(false);
    expect(
      isPostHogSourcemapUploadEnabled({
        WEBSITE_BUILDER_ENABLE_TELEMETRY: "true",
        POSTHOG_UPLOAD_SOURCEMAPS: "true",
      }),
    ).toBe(true);
  });

  it("serves local catalogs and refuses the upstream gateway without fetching", async () => {
    for (const name of [
      "WEBSITE_BUILDER_ENABLE_DYAD_SERVICES",
      "DYAD_LANGUAGE_MODEL_CATALOG_URL",
      "DYAD_MCP_CATALOG_URL",
      "DYAD_DESKTOP_CONFIG_URL",
      "DYAD_ENGINE_URL",
      "E2E_TEST_BUILD",
    ]) {
      vi.stubEnv(name, undefined);
    }
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    expect(getCodexClientVersion()).toBeTruthy();
    expect(await getBuiltinLanguageModelCatalog()).toMatchObject({
      source: "fallback",
    });
    expect(await getRemoteDesktopConfig()).toBeNull();
    expect(await getRemoteMcpCatalog()).toEqual([]);
    expect((await getAllTemplates()).map(({ id }) => id)).toEqual([
      "react",
      "next",
      "react-vite-nitro",
      "portal-mini-store",
    ]);
    expect(() => getDyadEngineBaseUrl()).toThrow(
      /hosted services are disabled/,
    );
    await expect(
      fetchService("https://academy.dyad.sh/account"),
    ).rejects.toThrow(/hosted services are disabled/);
    expect(fetch).not.toHaveBeenCalled();
    vi.stubEnv("DYAD_ENGINE_URL", "http://127.0.0.1:11434/v1");
    expect(getDyadEngineBaseUrl()).toBe("http://127.0.0.1:11434/v1");
  });

  it("matches Dyad hosts by DNS suffix", () => {
    expect(isDyadHostedUrl("https://dyad.sh/")).toBe(true);
    expect(isDyadHostedUrl("https://API.DYAD.SH./v1")).toBe(true);
    expect(isDyadHostedUrl("https://dyad.sh.example.com/")).toBe(false);
    expect(isDyadHostedUrl("https://example.com/?host=dyad.sh")).toBe(false);
  });
});
