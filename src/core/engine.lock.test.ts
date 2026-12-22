import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import * as os from "node:os";
import * as path from "node:path";
import { Engine } from "./engine.ts";
import { Logger } from "../util/log.ts";

function git(cwd: string, ...args: string[]): string {
  const result = spawnSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.test", ...args], {
    cwd,
    encoding: "utf8",
  });
  if (result.status !== 0) throw new Error(result.stderr);
  return result.stdout.trim();
}

test("build reads ngwg.lock without rewriting it and checks component versions", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "ngwg-engine-lock-"));
  const pluginDirOverride = process.env.NGWG_PLUGIN_DIR;
  try {
    delete process.env.NGWG_PLUGIN_DIR;
    const themeDir = path.join(root, ".ngwg", "themes", "locked");
    const pluginDir = path.join(root, ".ngwg", "plugins", "probe");
    const sourceDir = path.join(root, "source");
    await mkdir(path.join(themeDir, "layout"), { recursive: true });
    await mkdir(pluginDir, { recursive: true });
    await mkdir(sourceDir, { recursive: true });
    await writeFile(path.join(themeDir, "theme.yaml"), "name: locked\nversion: 1.0.0\n");
    await writeFile(path.join(themeDir, "layout", "index.html"), "<html></html>\n");
    git(themeDir, "init");
    git(themeDir, "add", ".");
    git(themeDir, "commit", "-m", "theme");
    const themeCommit = git(themeDir, "rev-parse", "HEAD");

    await writeFile(path.join(pluginDir, "ngwg-plugin.yaml"), "name: probe\nversion: 1.0.0\nentry: index.ts\n");
    await writeFile(path.join(pluginDir, "index.ts"), "export default { deployers: [{ name: 'probe-deployer', version: '1.0.0', types: ['page', 'asset'], deploy() {} }] };\n");
    git(pluginDir, "init");
    git(pluginDir, "add", ".");
    git(pluginDir, "commit", "-m", "plugin");
    const pluginCommit = git(pluginDir, "rev-parse", "HEAD");

    await writeFile(path.join(root, "ngwg.yaml"), [
      "title: Lock fixture",
      "theme: locked",
      "themes:",
      "  locked: https://example.test/theme.git",
      "plugins:",
      "  probe: https://example.test/probe.git",
      "source_dir: source",
      "public_dir: public",
      "",
    ].join("\n"));
    const lockText = `${JSON.stringify({
      lockVersion: 1,
      coreVersion: "0.3.0",
      plugins: { probe: { url: "https://example.test/probe.git", commit: pluginCommit, version: "1.0.0" } },
      themes: { locked: { url: "https://example.test/theme.git", commit: themeCommit, version: "1.0.0" } },
    }, null, 2)}\n`;
    const lockPath = path.join(root, "ngwg.lock");
    await writeFile(lockPath, lockText);

    const engine = new Engine(root, { log: new Logger("test", "silent") });
    await engine.run({ reset: "all" });
    expect(await readFile(lockPath, "utf8")).toBe(lockText);
    expect(engine.state?.theme.config.name).toBe("locked");
    expect(engine.state?.plugins.loaded[0]?.manifest.version).toBe("1.0.0");

    const mismatchedLock = JSON.parse(lockText);
    mismatchedLock.plugins.probe.version = "2.0.0";
    await writeFile(lockPath, `${JSON.stringify(mismatchedLock, null, 2)}\n`);
    const failingEngine = new Engine(root, { log: new Logger("test", "silent") });
    await expect(failingEngine.run({ reset: "all" })).rejects.toThrow(/version does not match ngwg\.lock/);
  } finally {
    if (pluginDirOverride === undefined) delete process.env.NGWG_PLUGIN_DIR;
    else process.env.NGWG_PLUGIN_DIR = pluginDirOverride;
    await rm(root, { recursive: true, force: true });
  }
});
