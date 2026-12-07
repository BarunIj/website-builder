import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createFromTemplate } from "./createFromTemplate";
import { localTemplatesData } from "@/shared/templates";

const mocks = vi.hoisted(() => ({
  gitClone: vi.fn(),
  getTemplateOrThrow: vi.fn(),
  getAppPath: vi.fn(),
  app: { isPackaged: false },
}));

vi.mock("electron", () => ({
  app: Object.assign(mocks.app, { getAppPath: mocks.getAppPath }),
}));
vi.mock("@/main/settings", () => ({
  readSettings: () => ({ selectedTemplateId: "react" }),
}));
vi.mock("../utils/git_utils", () => ({ gitClone: mocks.gitClone }));
vi.mock("../utils/template_utils", () => ({
  getTemplateOrThrow: mocks.getTemplateOrThrow,
}));

let temp: string | undefined;
afterEach(async () => {
  if (temp) await fs.rm(temp, { recursive: true, force: true });
  vi.clearAllMocks();
});

describe.each(["development", "packaged"])(
  "vendored templates (%s)",
  (mode) => {
    it.each([
      ["next", "nextjs-template"],
      ["react-vite-nitro", "react-vite-nitro"],
      ["portal-mini-store", "portal-mini-store-template"],
    ])(
      "copies %s from vendor/%s without a catalog or GitHub clone",
      async (id, directory) => {
        mocks.app.isPackaged = mode === "packaged";
        mocks.getAppPath.mockReturnValue(process.cwd());
        temp = await fs.mkdtemp(
          path.join(os.tmpdir(), "website-builder-template-"),
        );
        const target = path.join(temp, "new-app");
        const expectedPath = `vendor/${directory}`;
        expect(
          localTemplatesData.find((template) => template.id === id),
        ).toMatchObject({
          localPath: expectedPath,
        });
        await createFromTemplate({ fullAppPath: target, templateId: id });
        const packageJson = await fs.readFile(
          path.join(expectedPath, "package.json"),
          "utf8",
        );
        expect(
          await fs.readFile(path.join(target, "package.json"), "utf8"),
        ).toBe(packageJson);
        expect(
          await fs.readFile(path.join(target, ".gitignore"), "utf8"),
        ).toBeTruthy();
        await expect(fs.stat(path.join(target, ".git"))).rejects.toMatchObject({
          code: "ENOENT",
        });
        expect(mocks.gitClone).not.toHaveBeenCalled();
        expect(mocks.getTemplateOrThrow).not.toHaveBeenCalled();
        expect(mocks.getAppPath.mock.calls.length).toBe(
          mode === "packaged" ? 1 : 0,
        );
      },
    );
  },
);
