import * as path from "node:path";
import { exists, readText } from "../util/fs.ts";
import { parseYaml } from "./yaml.ts";

export interface ComponentLockEntry {
  url: string;
  commit: string;
  version: string;
}

export interface NgwgLock {
  lockVersion: 1;
  coreVersion?: string;
  plugins: Record<string, ComponentLockEntry>;
  themes: Record<string, ComponentLockEntry>;
}

export class LockFileError extends Error {}

/** Load and validate the optional project lock file. */
export async function loadNgwgLock(rootDir: string): Promise<NgwgLock | undefined> {
  const file = path.join(rootDir, "ngwg.lock");
  if (!(await exists(file))) return undefined;
  let raw: any;
  try {
    raw = parseYaml(await readText(file));
  } catch (error) {
    throw new LockFileError(`cannot parse ${file}: ${(error as Error).message}; fix ngwg.lock, then rerun ngwg build`);
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw) || raw.lockVersion !== 1) {
    throw new LockFileError(`${file} must be a mapping with lockVersion: 1; regenerate it with 'ngwg lock', then rerun ngwg build`);
  }
  const normalizeTable = (kind: "plugins" | "themes"): Record<string, ComponentLockEntry> => {
    const table = raw[kind] ?? {};
    if (!table || typeof table !== "object" || Array.isArray(table)) {
      throw new LockFileError(`${file}: ${kind} must be a mapping; regenerate it with 'ngwg lock'`);
    }
    const result: Record<string, ComponentLockEntry> = Object.create(null);
    for (const [name, entry] of Object.entries(table)) {
      const value = entry as any;
      if (
        !value || typeof value !== "object" ||
        typeof value.url !== "string" || !value.url.trim() ||
        typeof value.commit !== "string" || !/^(?:[a-f\d]{40}|[a-f\d]{64})$/i.test(value.commit) ||
        typeof value.version !== "string" || !value.version.trim()
      ) {
        throw new LockFileError(`${file}: ${kind}.${name} needs url, a full Git commit, and version; regenerate it with 'ngwg lock'`);
      }
      result[name] = { url: value.url, commit: value.commit.toLowerCase(), version: value.version };
    }
    return result;
  };
  return {
    lockVersion: 1,
    coreVersion: typeof raw.coreVersion === "string" ? raw.coreVersion : undefined,
    plugins: normalizeTable("plugins"),
    themes: normalizeTable("themes"),
  };
}
