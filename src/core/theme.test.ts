import { describe, expect, test } from "bun:test";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { spawnSync } from "node:child_process";
import * as os from "node:os";
import * as path from "node:path";
import { cloneIntoStore, safeJoin } from "./theme.ts";

describe("theme output paths", () => {
  test("safeJoin keeps nested files under publicDir", () => {
    expect(safeJoin("/site/public", "assets/style.css")).toBe(path.resolve("/site/public/assets/style.css"));
  });

  test("safeJoin rejects parent traversal", () => {
    expect(() => safeJoin("/site/public", "../secret.txt")).toThrow(/outside public dir/);
    expect(() => safeJoin("/site/public", "nested/../../secret.txt")).toThrow(/outside public dir/);
  });
});

describe("locked theme installs", () => {
  test("checks out the requested commit instead of the repository head", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "ngwg-theme-lock-"));
    try {
      const source = path.join(root, "source");
      await mkdir(source);
      await writeFile(path.join(source, "theme.yaml"), "name: locked\nversion: 1.0.0\n");
      const git = (args: string[]) => {
        const result = spawnSync("git", args, { cwd: source, encoding: "utf8" });
        if (result.status !== 0) throw new Error(result.stderr);
        return result.stdout.trim();
      };
      git(["init"]);
      git(["config", "user.name", "Test"]);
      git(["config", "user.email", "test@example.test"]);
      git(["add", "theme.yaml"]);
      git(["commit", "-m", "v1"]);
      const first = git(["rev-parse", "HEAD"]);
      await writeFile(path.join(source, "theme.yaml"), "name: locked\nversion: 2.0.0\n");
      git(["add", "theme.yaml"]);
      git(["commit", "-m", "v2"]);

      const destination = path.join(root, "store", "theme");
      await cloneIntoStore(source, destination, (dir) => existsSync(path.join(dir, "theme.yaml")), "missing theme manifest", first);
      expect(await readFile(path.join(destination, "theme.yaml"), "utf8")).toContain("version: 1.0.0");
      const actual = spawnSync("git", ["-C", destination, "rev-parse", "HEAD"], { encoding: "utf8" });
      expect(actual.stdout.trim()).toBe(first);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
