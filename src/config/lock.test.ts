import { afterEach, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { loadNgwgLock } from "./lock.ts";

const roots: string[] = [];
async function tempRoot(): Promise<string> {
  const root = await mkdtemp(path.join(os.tmpdir(), "ngwg-lock-"));
  roots.push(root);
  return root;
}

afterEach(async () => {
  await Promise.all(roots.map((root) => rm(root, { recursive: true, force: true })));
  roots.length = 0;
});

test("loads valid lock entries and lowercases commit hashes", async () => {
  const root = await tempRoot();
  await writeFile(path.join(root, "ngwg.lock"), JSON.stringify({
    lockVersion: 1,
    coreVersion: "0.3.0",
    plugins: { files: { url: "https://example.test/files", commit: "A".repeat(40), version: "1.2.3" } },
    themes: {},
  }));
  const lock = await loadNgwgLock(root);
  expect(lock?.plugins.files.commit).toBe("a".repeat(40));
  expect(lock?.coreVersion).toBe("0.3.0");
});

test("rejects malformed lock entries before resolution", async () => {
  const root = await tempRoot();
  await writeFile(path.join(root, "ngwg.lock"), JSON.stringify({
    lockVersion: 1,
    plugins: { files: { url: "https://example.test/files", commit: "short", version: "1.2.3" } },
    themes: {},
  }));
  await expect(loadNgwgLock(root)).rejects.toThrow(/full Git commit/);
});
