import { expect, test } from "bun:test";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Watcher } from "./watcher.ts";

test("directory events are ignored while later file events remain observable", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "ngwg-watcher-"));
  const changes: string[][] = [];
  const watcher = new Watcher({ configFiles: [], themeRoot: null, sourceDir: root, pluginDirs: [] }, (batch) => {
    changes.push(batch.map((change) => change.path));
  }, 20);

  try {
    watcher.start();
    const nested = path.join(root, "new-folder");
    await mkdir(nested);
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(changes).toEqual([]);

    const file = path.join(nested, "post.md");
    await writeFile(file, "---\ntitle: Test\n---\nBody");
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(changes.flat()).toContain(file);
  } finally {
    watcher.stop();
    await rm(root, { recursive: true, force: true });
  }
});

test("excluded subtrees under watched roots do not trigger reloads", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "ngwg-watcher-excluded-"));
  const output = path.join(root, "public");
  const changes: string[][] = [];
  const watcher = new Watcher({ configFiles: [], themeRoot: root, sourceDir: null, pluginDirs: [], excludeDirs: [output] }, (batch) => {
    changes.push(batch.map((change) => change.path));
  }, 20);

  try {
    await mkdir(output);
    watcher.start();
    await writeFile(path.join(output, "index.html"), "built output");
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(changes).toEqual([]);

    const source = path.join(root, "theme.yaml");
    await writeFile(source, "name: test");
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(changes.flat()).toContain(source);
  } finally {
    watcher.stop();
    await rm(root, { recursive: true, force: true });
  }
});
