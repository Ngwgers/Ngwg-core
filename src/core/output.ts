import { createHash } from "node:crypto";
import { lstat, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import * as path from "node:path";
import { exists, rimraf } from "../util/fs.ts";

export interface OutputTransaction {
  stagingDir: string;
  publish(): Promise<void>;
  abort(): Promise<void>;
}

function siblings(publicDir: string) {
  const parent = path.dirname(publicDir);
  const base = path.basename(publicDir);
  const id = createHash("sha256").update(publicDir).digest("hex").slice(0, 12);
  return {
    parent,
    stagingDir: path.join(parent, `.${base}.ngwg-stage-${id}`),
    backupDir: path.join(parent, `.${base}.ngwg-backup-${id}`),
    markerFile: path.join(parent, `.${base}.ngwg-transaction-${id}`),
  };
}

export function outputTransactionArtifacts(publicDir: string): string[] {
  const paths = siblings(path.resolve(publicDir));
  return [path.resolve(publicDir), paths.stagingDir, paths.backupDir, paths.markerFile];
}

async function pathExists(file: string): Promise<boolean> {
  try {
    await lstat(file);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

async function recover(publicDir: string, paths: ReturnType<typeof siblings>): Promise<void> {
  const { stagingDir, backupDir, markerFile } = paths;
  const markerExists = await pathExists(markerFile);
  const stageExists = await pathExists(stagingDir);
  const backupExists = await pathExists(backupDir);
  if (!markerExists) {
    if (stageExists || backupExists) {
      throw new Error(`unowned Ngwg output transaction files beside ${publicDir}; inspect and remove them before rerunning ngwg build`);
    }
    return;
  }

  let marker = "";
  try {
    marker = await readFile(markerFile, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EISDIR") throw error;
  }
  const expected = `ngwg-output-v1\n${publicDir}\n`;
  const targetExists = await pathExists(publicDir);
  if (marker !== expected) {
    if (targetExists && !stageExists && !backupExists) {
      await rm(markerFile, { force: true });
      return;
    }
    throw new Error(`invalid Ngwg output transaction marker beside ${publicDir}; inspect it before rerunning ngwg build`);
  }

  if (!targetExists && backupExists) await rename(backupDir, publicDir);
  else if (backupExists) await rimraf(backupDir);
  if (stageExists) await rimraf(stagingDir);
  await rm(markerFile, { force: true });
}

/** Create a same-filesystem staging directory and recover any interrupted swap. */
export async function beginOutputTransaction(publicDir: string): Promise<OutputTransaction> {
  publicDir = path.resolve(publicDir);
  const paths = siblings(publicDir);
  await mkdir(paths.parent, { recursive: true });
  await recover(publicDir, paths);
  await writeFile(paths.markerFile, `ngwg-output-v1\n${publicDir}\n`, { flag: "wx" });
  try {
    await mkdir(paths.stagingDir);
  } catch (error) {
    await rm(paths.markerFile, { force: true });
    throw error;
  }

  let closed = false;
  let preserveRecovery = false;
  return {
    stagingDir: paths.stagingDir,
    async publish() {
      if (closed) throw new Error("output transaction is already closed");
      let movedOldOutput = false;
      try {
        if (await pathExists(publicDir)) {
          await rename(publicDir, paths.backupDir);
          movedOldOutput = true;
        }
        await rename(paths.stagingDir, publicDir);
        closed = true;
      } catch (error) {
        if (movedOldOutput && !(await pathExists(publicDir)) && await pathExists(paths.backupDir)) {
          try {
            await rename(paths.backupDir, publicDir);
          } catch (restoreError) {
            preserveRecovery = true;
            throw new AggregateError(
              [error, restoreError],
              `publishing ${publicDir} failed and its previous output could not be restored; the marked backup was kept for recovery`,
            );
          }
        }
        throw error;
      }
      if (movedOldOutput) await rimraf(paths.backupDir);
      await rm(paths.markerFile, { force: true });
    },
    async abort() {
      if (closed || preserveRecovery) return;
      await rimraf(paths.stagingDir);
      await rm(paths.markerFile, { force: true });
      closed = true;
    },
  };
}
