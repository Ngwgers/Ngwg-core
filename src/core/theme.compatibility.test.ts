import { afterEach, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { loadTheme } from "./theme.ts";

let themeRoot: string | undefined;

afterEach(async () => {
  if (themeRoot) await rm(themeRoot, { recursive: true, force: true });
  themeRoot = undefined;
});

test("theme Core compatibility is checked before loading template files", async () => {
  themeRoot = await mkdtemp(path.join(os.tmpdir(), "ngwg-theme-compat-"));
  await writeFile(
    path.join(themeRoot, "theme.yaml"),
    "name: future-theme\nengines:\n  ngwg: \">=0.4.0 <0.5.0\"\n",
  );

  // No layout directory is present. An incompatibility error proves Core
  // rejects the manifest before it attempts to load the theme templates.
  await expect(loadTheme(themeRoot)).rejects.toThrow(/incompatible with Ngwg Core/);
});
