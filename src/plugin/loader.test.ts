import { afterEach, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import * as os from "node:os";
import * as path from "node:path";
import { resolvePluginDir } from "./loader.ts";
import { Logger } from "../util/log.ts";

const roots: string[] = [];
async function tempRoot(): Promise<string> {
  const root = await mkdtemp(path.join(os.tmpdir(), "ngwg-plugin-lock-"));
  roots.push(root);
  return root;
}
function git(cwd: string, ...args: string[]): string {
  const result = spawnSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.test", ...args], { cwd, encoding: "utf8" });
  if (result.status !== 0) throw new Error(result.stderr);
  return result.stdout.trim();
}

afterEach(async () => {
  await Promise.all(roots.map((root) => rm(root, { recursive: true, force: true })));
  roots.length = 0;
});

test("uses the locked commit when an installed plugin store has moved", async () => {
  const root = await tempRoot();
  const source = path.join(root, "source");
  const store = path.join(root, ".ngwg", "plugins", "probe");
  await mkdir(source, { recursive: true });
  await writeFile(path.join(source, "ngwg-plugin.yaml"), "name: probe\nversion: 1.0.0\nentry: index.ts\n");
  await writeFile(path.join(source, "index.ts"), "export default {};\n");
  git(source, "init");
  git(source, "add", ".");
  git(source, "commit", "-m", "first");
  const first = git(source, "rev-parse", "HEAD");
  await writeFile(path.join(source, "index.ts"), "export default { changed: true };\n");
  git(source, "add", "index.ts");
  git(source, "commit", "-m", "second");

  git(root, "clone", source, store);
  const installer = path.join(root, "installer.fish");
  await writeFile(installer, [
    "#!/usr/bin/env fish",
    `git -C \"$argv[4]/.ngwg/plugins/$argv[2]\" fetch --depth 1 \"${source}\" \"$argv[5]\"`,
    `git -C \"$argv[4]/.ngwg/plugins/$argv[2]\" checkout --detach FETCH_HEAD`,
  ].join("\n"));
  await chmod(installer, 0o755);

  const resolved = await resolvePluginDir("probe", "https://example.test/probe.git", root, new Logger("test", "silent"), installer, {
    url: "https://example.test/probe.git",
    commit: first,
    version: "1.0.0",
  });
  expect(resolved).toBe(store);
  expect(git(store, "rev-parse", "HEAD")).toBe(first);
  expect(await readFile(path.join(store, "index.ts"), "utf8")).toBe("export default {};\n");
});
