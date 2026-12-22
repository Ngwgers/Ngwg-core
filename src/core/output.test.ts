import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { beginOutputTransaction } from "./output.ts";

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function makeOutput() {
  const root = await mkdtemp(path.join(os.tmpdir(), "ngwg-output-"));
  roots.push(root);
  const publicDir = path.join(root, "public");
  await mkdir(publicDir);
  await writeFile(path.join(publicDir, "index.html"), "old site");
  return { root, publicDir };
}

test("publishing replaces the complete output and drops stale files", async () => {
  const { publicDir } = await makeOutput();
  await writeFile(path.join(publicDir, "stale.txt"), "stale");

  const transaction = await beginOutputTransaction(publicDir);
  await writeFile(path.join(transaction.stagingDir, "index.html"), "new site");
  await transaction.publish();

  expect(await readFile(path.join(publicDir, "index.html"), "utf8")).toBe("new site");
  expect(await Bun.file(path.join(publicDir, "stale.txt")).exists()).toBe(false);
});

test("failed output replacement restores the previous output", async () => {
  const { root, publicDir } = await makeOutput();
  const transaction = await beginOutputTransaction(publicDir);
  await writeFile(path.join(transaction.stagingDir, "index.html"), "new site");
  // Make the staging source disappear so its rename fails after the old
  // public directory has been moved aside.
  await rename(transaction.stagingDir, path.join(root, "displaced-stage"));

  await expect(transaction.publish()).rejects.toThrow();
  await transaction.abort();

  expect(await readFile(path.join(publicDir, "index.html"), "utf8")).toBe("old site");
});

test("an interrupted swap restores its marked backup before starting again", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "ngwg-output-"));
  roots.push(root);
  const publicDir = path.join(root, "public");
  const id = createHash("sha256").update(publicDir).digest("hex").slice(0, 12);
  const backupDir = path.join(root, `.public.ngwg-backup-${id}`);
  const stagingDir = path.join(root, `.public.ngwg-stage-${id}`);
  const markerFile = path.join(root, `.public.ngwg-transaction-${id}`);
  await mkdir(backupDir);
  await mkdir(stagingDir);
  await writeFile(path.join(backupDir, "index.html"), "recovered site");
  await writeFile(path.join(stagingDir, "index.html"), "unfinished site");
  await writeFile(markerFile, `ngwg-output-v1\n${publicDir}\n`);

  const transaction = await beginOutputTransaction(publicDir);

  expect(await readFile(path.join(publicDir, "index.html"), "utf8")).toBe("recovered site");
  await transaction.abort();
});
