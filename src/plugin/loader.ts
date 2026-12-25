// Plugin loading & management.
//
// Plugins are declared by URL in ngwg.yaml (user) and theme.yaml (theme).
// URLs may be local paths (./path, ../path, /abs, file://) or remote repos
// (https://..., git@...). Remote plugins are fetched into <root>/.ngwg/plugins
// by the Fish management script (scripts/ngwg-plugins.fish); when a plugin is
// missing, Core invokes that script itself before giving up.
//
// Each plugin directory must contain a manifest `ngwg-plugin.yaml`:
//   name: my-plugin
//   version: 1.0.0
//   entry: src/index.ts
// Core imports the entry with Bun, then runtime-validates the protocols the
// plugin implements (see protocol.ts).

import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { spawnSync } from "node:child_process";
import { exists, readText } from "../util/fs.ts";
import { trace } from "../util/log.ts";
import { mergePluginDeclarations, parseYaml, checkNgwgCompatibility } from "../config/index.ts";
import { CORE_VERSION } from "../version.ts";
import { Logger } from "../util/log.ts";
import {
  validatePluginModule,
  type DeployerUnitV1,
  type HelperUnitV1,
  type ParserUnitV1,
  type PluginLoadResult,
} from "./protocol.ts";
import type { PluginContext, PluginOptions, ThemeConfig, UserConfig } from "../types.ts";
import type { EventQueue } from "../events/queue.ts";
import type { ComponentLockEntry, NgwgLock } from "../config/lock.ts";

export interface PluginManifest {
  name: string;
  version: string;
  entry: string;
  protocols?: string[];
  engines?: { ngwg?: string; [engine: string]: unknown };
}

export interface LoadedPlugin {
  /** key from the config that declared this plugin */
  key: string;
  /** url/path as written in the config */
  url: string;
  /** absolute local directory of the plugin */
  root: string;
  manifest: PluginManifest;
  result: PluginLoadResult;
}

export class PluginLoadError extends Error {
  constructor(message: string) {
    super(message);
  }
}

export function pluginStoreDir(rootDir: string): string {
  return process.env.NGWG_PLUGIN_DIR || path.join(rootDir, ".ngwg", "plugins");
}

/** Resolve a store-managed plugin key without allowing it outside the store. */
function storedPluginDir(rootDir: string, key: string): string {
  const store = path.resolve(pluginStoreDir(rootDir));
  const dir = path.resolve(store, key);
  const relative = path.relative(store, dir);
  if (!relative || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new PluginLoadError(
      `plugin key "${key}" resolves outside the plugin store "${store}". ` +
        "Choose a plugin key whose managed directory stays inside the store, then run `ngwg build`.",
    );
  }
  return dir;
}

function localPathFromUrl(url: string, rootDir: string): string | null {
  if (url.startsWith("file://")) return path.normalize(url.slice("file://".length));
  if (url.startsWith("/") || url.startsWith("./") || url.startsWith("../")) {
    return path.resolve(rootDir, url);
  }
  return null;
}

/** Locate (or fetch) the local directory for a plugin declared by URL. */
export async function resolvePluginDir(
  key: string,
  url: string,
  rootDir: string,
  log: Logger,
  pluginScript?: string,
  locked?: ComponentLockEntry,
): Promise<string> {
  const local = localPathFromUrl(url, rootDir);
  if (local) {
    if (locked) throw new PluginLoadError(`plugin "${key}" is a local path and cannot use its ngwg.lock entry; remove plugins.${key} from ngwg.lock, then rerun ngwg build`);
    if (await exists(local)) {
      trace(`plugin "${key}": resolved to local path ${local}`);
      return local;
    }
    throw new PluginLoadError(
      `plugin "${key}" not found at "${url}" (resolved to ${local}). ` +
        `Check the path in ngwg.yaml, or run \`ngwg plugin install ${key} "${url}"\`.`,
    );
  }

  // Remote URL: managed copy lives in the plugin store.
  const dir = storedPluginDir(rootDir, key);
  if (locked && locked.url !== url) {
    throw new PluginLoadError(`plugin "${key}" source differs from ngwg.lock; run 'ngwg lock' to update the source entry, then rerun ngwg build`);
  }
  if (await exists(path.join(dir, "ngwg-plugin.yaml"))) {
    if (!locked || gitHead(dir) === locked.commit) {
      trace(`plugin "${key}": resolved from plugin store ${dir}`);
      return dir;
    }
  }

  if (!pluginScript) {
    throw new PluginLoadError(
      `plugin "${key}" (${url}) is not installed and no plugin-management script was provided to auto-install it. ` +
        `Run \`ngwg plugin install ${key} "${url}"\` first (the CLI wires its script into the core).`,
    );
  }
  log.warn(`plugin "${key}" (${url}) is not installed yet — fetching via ${pluginScript}`);
  installPlugin(rootDir, key, url, log, pluginScript, locked?.commit);
  if (await exists(path.join(dir, "ngwg-plugin.yaml")) && (!locked || gitHead(dir) === locked.commit)) return dir;
  throw new PluginLoadError(
    `failed to install plugin "${key}" from ${url}. ` +
      `Try manually: fish ${pluginScript} install ${key} "${url}"`,
  );
}

function gitHead(dir: string): string | undefined {
  const res = spawnSync("git", ["-C", dir, "rev-parse", "HEAD"], { encoding: "utf8" });
  return res.status === 0 ? res.stdout.trim().toLowerCase() : undefined;
}

function installPlugin(rootDir: string, key: string, url: string, log: Logger, script: string, commit?: string): void {
  const args = [script, "install", key, url, rootDir];
  if (commit) args.push(commit);
  const res = spawnSync("fish", args, {
    cwd: rootDir,
    encoding: "utf8",
  });
  if (res.status !== 0) {
    log.error(`plugin install failed for "${key}":\n${res.stderr || res.stdout}`);
  } else {
    log.info(res.stdout.trim());
  }
}

export async function readManifest(pluginRoot: string): Promise<PluginManifest> {
  const manifestPath = path.join(pluginRoot, "ngwg-plugin.yaml");
  if (!(await exists(manifestPath))) {
    throw new PluginLoadError(`plugin at ${pluginRoot} has no ngwg-plugin.yaml manifest`);
  }
  let raw: any;
  try {
    raw = parseYaml(await readText(manifestPath));
  } catch (e) {
    throw new PluginLoadError(`invalid manifest at ${manifestPath}: ${(e as Error).message}`);
  }
  for (const field of ["name", "version", "entry"] as const) {
    if (typeof raw?.[field] !== "string" || !raw[field]) {
      throw new PluginLoadError(`manifest ${manifestPath} is missing required field "${field}"`);
    }
  }
  return { name: raw.name, version: raw.version, entry: raw.entry, protocols: raw.protocols, engines: raw.engines };
}

/** Import a plugin entry and validate which protocols it implements. */
export async function importPlugin(pluginRoot: string, manifest: PluginManifest, log: Logger): Promise<PluginLoadResult> {
  const entry = path.resolve(pluginRoot, manifest.entry);
  trace(`plugin "${manifest.name}": import entry ${entry}`);
  if (!(await exists(entry))) {
    return {
      ok: false,
      protocols: [],
      errors: [`entry "${manifest.entry}" not found in plugin ${manifest.name}`],
      parsers: [],
      deployers: [],
      helpers: [],
    };
  }
  // plugins may declare npm dependencies ("必要时预编译"): install them
  // automatically when node_modules is missing (local/store plugins alike)
  const pkgJson = path.join(pluginRoot, "package.json");
  const nodeModules = path.join(pluginRoot, "node_modules");
  if ((await exists(pkgJson)) && !(await exists(nodeModules))) {
    const raw = await readText(pkgJson);
    if (raw.includes('"dependencies"')) {
      log.info(`plugin "${manifest.name}" has npm dependencies — running bun install`);
      const res = spawnSync("bun", ["install"], { cwd: pluginRoot, encoding: "utf8" });
      if (res.status !== 0) {
        return {
          ok: false,
          protocols: [],
          errors: [`bun install failed in ${pluginRoot}: ${res.stderr || res.stdout}`],
          parsers: [],
          deployers: [],
          helpers: [],
        };
      }
    }
  }
  let mod: any;
  try {
    // cache-buster keeps dev-reload honest when plugin files change
    mod = await import(pathToFileURL(entry).href + "?t=" + Date.now());
  } catch (e) {
    return {
      ok: false,
      protocols: [],
      errors: [`import failed: ${(e as Error).message}`],
      parsers: [],
      deployers: [],
      helpers: [],
    };
  }
  const exported = mod?.default ?? mod;
  const result = validatePluginModule(exported, manifest.name);

  // manifest-declared protocols are a contract; warn when the code disagrees
  if (manifest.protocols && result.ok) {
    for (const p of manifest.protocols) {
      if (!result.protocols.includes(p)) {
        log.warn(`plugin ${manifest.name} declares protocol ${p} in its manifest but does not implement it`);
      }
    }
  }
  return result;
}

export interface LoadAllOptions {
  rootDir: string;
  themeRoot?: string;
  config: UserConfig;
  themeConfig?: ThemeConfig;
  log: Logger;
  queue: EventQueue;
  /**
   * creates the per-plugin context (engine wires events/config in). The
   * options value is provided only for plugins implementing ngwg-option-v1.
   */
  makeContext: (pluginName: string, trusted: boolean, options?: PluginOptions) => PluginContext;
  /**
   * fallback declarations injected by the caller (the CLI hardcodes the
   * official files/feature URLs there). Used only when neither the user
   * config nor the theme declares a plugin with that key — Core itself
   * ships no bundled plugins and knows no default URLs.
   */
  defaultPlugins?: Record<string, string>;
  /**
   * path of the plugin-management script (ngwg-plugins.fish), owned by the
   * CLI and injected via EngineOptions; used only to auto-install missing
   * remote plugins during a build
   */
  pluginScript?: string;
  lock?: NgwgLock;
}

/** A protocol unit together with the manifest name of the module providing it. */
export interface LoadedUnit<T> {
  /** manifest name of the plugin module that declared the unit */
  plugin: string;
  unit: T;
}

export interface LoadAllResult {
  loaded: LoadedPlugin[];
  parsers: LoadedUnit<ParserUnitV1>[];
  deployers: LoadedUnit<DeployerUnitV1>[];
  helpers: LoadedUnit<HelperUnitV1>[];
  /** merged helper namespace exposed to themes as `h` */
  helperMap: Record<string, (...args: any[]) => any>;
}

/**
 * Load every declared plugin (user config + theme config), falling back to
 * caller-provided defaults for keys nobody declared (the CLI passes the
 * official files/feature URLs there). Any load failure aborts the build:
 * we log a warning and throw so the CLI exits non-zero.
 *
 * Loading happens in two passes: pass 1 resolves/imports every module and
 * computes each plugin's option surface (ngwg-option-v1), pass 2 creates the
 * contexts — with complete `ctx.options.shared` — runs onLoad and registers
 * units in declaration order.
 */
export async function loadAllPlugins(opts: LoadAllOptions): Promise<LoadAllResult> {
  const { rootDir, config, themeConfig, log, queue } = opts;
  let declarations = mergePluginDeclarations(config, themeConfig, opts.defaultPlugins);
  const embedded = themeConfig?.plugins?.embedded ?? {};
  const themeSelector = typeof config.theme === "string" ? config.theme : Object.keys(config.theme ?? {})[0];
  const themeTrusted = typeof config.theme === "object" && (config.theme as any)?.[themeSelector]?.trusted === true;
  const preferred = Array.isArray(themeConfig?.preferred_plugins) ? themeConfig.preferred_plugins : [];
  if (new Set(preferred).size !== preferred.length) {
    throw new PluginLoadError(`theme.${themeSelector}.preferred_plugins must not contain duplicate plugin names`);
  }
  const embeddedEntries = Object.entries(embedded).map(([key, value]) => {
    const entry = typeof value === "string" ? { path: value, policy: "required" as const } : value;
    if (!entry || typeof entry.path !== "string" || !entry.path.trim()) {
      throw new PluginLoadError(`theme embedded plugin "${key}" must declare a non-empty path`);
    }
    const policy = entry.policy ?? "required";
    if (!["required", "preferred", "disabled"].includes(policy)) {
      throw new PluginLoadError(`theme embedded plugin "${key}" has invalid policy "${policy}"`);
    }
    return { key, path: entry.path, policy };
  });
  for (const key of preferred) {
    const entry = embeddedEntries.find((item) => item.key === key);
    if (!entry || entry.policy !== "preferred") {
      throw new PluginLoadError(`theme.${themeSelector}.preferred_plugins contains unsupported plugin "${key}"`);
    }
  }
  const enabledEmbedded = [
    ...embeddedEntries.filter(({ policy }) => policy === "required"),
    ...preferred.map((key) => embeddedEntries.find((item) => item.key === key)!),
  ];
  if (embeddedEntries.length > 0 && !themeTrusted) {
    throw new PluginLoadError(
      `theme "${themeSelector ?? themeConfig?.name}" contains embedded plugins and requires ` +
        `theme.${themeSelector ?? themeConfig?.name}.trusted: true in ngwg.yaml`,
    );
  }
  const embeddedKeys = new Set(embeddedEntries.map(({ key }) => key));
  for (const key of embeddedKeys) {
    if (config.plugins?.[key] !== undefined) {
      throw new PluginLoadError(`plugin "${key}" is owned by the selected theme; configure theme.${themeSelector}.preferred_plugins instead`);
    }
  }
  const ordered: Record<string, { url: string; option?: Record<string, any> }> = {};
  const themeRoot = path.resolve(opts.themeRoot ?? rootDir);
  for (const { key, path: relative } of enabledEmbedded) {
    if (path.isAbsolute(relative)) throw new PluginLoadError(`theme embedded plugin "${key}" path must be relative to the theme root`);
    const pluginRoot = path.resolve(themeRoot, relative);
    const rel = path.relative(themeRoot, pluginRoot);
    if (!rel || rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
      throw new PluginLoadError(`theme embedded plugin "${key}" path escapes the theme root`);
    }
    ordered[key] = { url: pluginRoot };
  }
  for (const [key, declaration] of Object.entries(declarations)) {
    if (!embeddedKeys.has(key)) ordered[key] = declaration;
  }
  declarations = ordered;

  // optional theme plugins: never fetched, only hinted — and only when the
  // user (or theme required section) did not already declare them
  const optional = themeConfig?.plugins?.optional ?? {};
  for (const [k, url] of Object.entries(optional)) {
    if (declarations[k]) continue;
    const dir = localPathFromUrl(url, rootDir) ?? storedPluginDir(rootDir, k);
    if (!(await exists(dir))) {
      log.info(`theme optional plugin "${k}" is available at ${url} — enable it with \`plugins: { ${k}: {} }\``);
    }
  }

  const loaded: LoadedPlugin[] = [];
  const parsers: LoadedUnit<ParserUnitV1>[] = [];
  const deployers: LoadedUnit<DeployerUnitV1>[] = [];
  const helpers: LoadedUnit<HelperUnitV1>[] = [];
  const helperMap: Record<string, (...args: any[]) => any> = {};

  // --- pass 1: resolve, import, compute option surfaces ---------------------
  const optionSurfaces = new Map<string, { self: Record<string, any>; published: Record<string, any>; readShared: boolean }>();
  const pending: { key: string; url: string; pluginRoot: string; manifest: PluginManifest; result: PluginLoadResult }[] = [];

  for (const [key, decl] of Object.entries(declarations)) {
    const locked = opts.lock?.plugins[key];
    let pluginRoot: string;
    try {
      pluginRoot = await resolvePluginDir(key, decl.url, rootDir, log, opts.pluginScript, locked);
    } catch (e) {
      log.error(`plugin "${key}" could not be resolved: ${(e as Error).message}`);
      throw e;
    }

    let manifest: PluginManifest;
    try {
      manifest = await readManifest(pluginRoot);
    } catch (e) {
      log.error(`plugin "${key}" failed to load: ${(e as Error).message}`);
      throw e;
    }

    const compatibility = checkNgwgCompatibility(manifest.engines);
    if (!compatibility.declared) {
      log.warn(
        `plugin "${manifest.name}" does not declare engines.ngwg in ngwg-plugin.yaml; ` +
          `compatibility cannot be checked during the transition. Add engines.ngwg: ">=${CORE_VERSION} <0.4.0" and rerun ngwg build.`,
      );
    } else if (!compatibility.compatible) {
      throw new PluginLoadError(
        `plugin "${manifest.name}" is incompatible with Ngwg Core ${CORE_VERSION}: ${compatibility.error ?? `requires ${compatibility.range}`}. ` +
          `Update the plugin's engines.ngwg range or use a compatible plugin version, then rerun ngwg build.`,
      );
    }
    if (locked && manifest.version !== locked.version) {
      throw new PluginLoadError(`plugin "${key}" version does not match ngwg.lock (${manifest.version} != ${locked.version}); regenerate ngwg.lock, then rerun ngwg build`);
    }

    const duplicate = pending.find((p) => p.manifest.name === manifest.name);
    if (duplicate) {
      throw new PluginLoadError(
        `plugins "${duplicate.key}" and "${key}" declare the same manifest name "${manifest.name}". ` +
          `Plugin names must be unique to isolate options and event permissions. ` +
          `Remove the duplicate declaration in ngwg.yaml or rename the plugin in ngwg-plugin.yaml, then run ngwg build.`,
      );
    }

    const result = await importPlugin(pluginRoot, manifest, log);
    if (!result.ok) {
      const msg = `plugin "${key}" (${manifest.name} v${manifest.version}) failed to load:\n  ` + result.errors.join("\n  ");
      log.error(msg);
      throw new PluginLoadError(msg);
    }
    pending.push({ key, url: decl.url, pluginRoot, manifest, result });

    // ngwg-option-v1: without an options unit the plugin gets NO options at
    // all — user configuration is never handed to it
    const optionUnit = result.options[0];
    if (!optionUnit) continue;

    const declaredPublic = new Set(optionUnit.public ?? []);
    const declaredPrivate = new Set(optionUnit.private ?? []);
    const legacyValue = config.plugin?.[manifest.name];
    const legacy = legacyValue && typeof legacyValue === "object" && !Array.isArray(legacyValue)
      ? legacyValue
      : {};
    const self: Record<string, any> = { ...legacy };
    const published: Record<string, any> = {};
    if (Object.keys(legacy).length > 0) {
      log.warn(
        `plugin "${manifest.name}" reads legacy plugin.${manifest.name} settings; move them to plugins.${key}.option. ` +
          `Values in plugins.${key}.option take precedence; keep secrets out of plugin.${manifest.name}, then rerun ngwg build.`,
      );
    }
    for (const [k, v] of Object.entries(decl.option ?? {})) {
      if (k === "private") {
        // private options only ever reach the plugin itself
        Object.assign(self, v);
        continue;
      }
      if (declaredPrivate.has(k)) {
        log.warn(
          `plugin "${key}" declared option "${k}" as private — place it under plugins.${key}.option.private.${k}; the top-level value is ignored`,
        );
        continue;
      }
      self[k] = v;
      if (declaredPublic.has(k)) published[k] = v;
    }
    for (const k of declaredPublic) {
      if (decl.option?.private && k in decl.option.private) {
        log.warn(`plugin "${key}" option "${k}" is declared public but placed under option.private — it stays private`);
      }
    }
    optionSurfaces.set(manifest.name, { self, published, readShared: optionUnit.readShared === true });
  }

  // --- pass 2: contexts (with complete shared options), onLoad, registration
  for (const { key, url, pluginRoot, manifest, result } of pending) {
    // trust gate for custom event injection: plugins.<key>.security.allowCustomEvent,
    // keyed by the plugin's declaration key in ngwg.yaml (not the manifest name,
    // which the plugin itself controls)
    const trusted = enabledEmbedded.some((item) => item.key === key) || (config.plugins?.[key] as any)?.security?.allowCustomEvent === true;
    if (trusted) queue.trustPlugin(manifest.name);

    const surface = optionSurfaces.get(manifest.name);
    const optionsValue = surface
      ? {
          self: surface.self,
          // only plugins that actually publish something appear in shared
          shared: surface.readShared
            ? Object.fromEntries(
                [...optionSurfaces]
                  .filter(([n, s]) => n !== manifest.name && Object.keys(s.published).length > 0)
                  .map(([n, s]) => [n, s.published]),
              )
            : {},
        }
      : undefined;
    const ctx = opts.makeContext(manifest.name, trusted, optionsValue);

    try {
      await result.module?.onLoad?.(ctx);
    } catch (e) {
      const msg = `plugin "${key}" onLoad() failed: ${(e as Error).message}`;
      log.error(msg);
      throw new PluginLoadError(msg);
    }

    for (const unit of result.parsers) parsers.push({ plugin: manifest.name, unit });
    for (const unit of result.deployers) deployers.push({ plugin: manifest.name, unit });
    for (const unit of result.helpers) {
      helpers.push({ plugin: manifest.name, unit });
      for (const [hname, fn] of Object.entries(unit.helpers)) {
        if (helperMap[hname]) log.warn(`helper "${hname}" from plugin ${unit.name} shadows an existing helper`);
        helperMap[hname] = fn;
      }
    }

    loaded.push({ key, url, root: pluginRoot, manifest, result });
    log.debug(`loaded plugin ${manifest.name} v${manifest.version} [${result.protocols.join(", ")}] from ${pluginRoot}`);
  }

  log.info(`plugins loaded: ${loaded.map((p) => p.manifest.name).join(", ")} ` +
    `(parsers: ${parsers.length}, deployers: ${deployers.length}, helpers: ${helpers.length})`);

  if (deployers.length === 0) {
    const msg = "no deployer plugin loaded — nothing can write the site. Install a plugin providing ngwg-deployer-v1 (the bundled Ngwg-files provides one).";
    log.error(msg);
    throw new PluginLoadError(msg);
  }

  return { loaded, parsers, deployers, helpers, helperMap };
}
