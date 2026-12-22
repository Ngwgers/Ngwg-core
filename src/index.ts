// Ngwg-core public API.
//
//   import { build, startDevServer } from "ngwg-core";
//
//   await build("/path/to/site");              // one-shot build (steps 1-9)
//   await startDevServer({ rootDir, port });   // dev daemon with live-reload
//

export * from "./types.ts";
export { EventQueue, Steps, EventInjectionDenied, ReservedStepDenied } from "./events/queue.ts";
export {
  PARSER_PROTOCOL,
  DEPLOYER_PROTOCOL,
  HELPER_PROTOCOL,
  OPTION_PROTOCOL,
  KNOWN_PROTOCOLS,
  FILE_TYPES,
  TASK_TYPES,
  matchExtensions,
  validatePluginModule,
} from "./plugin/protocol.ts";
export type {
  ParserUnitV1,
  DeployerUnitV1,
  HelperUnitV1,
  OptionUnitV1,
  TaskTypeV1,
  PluginModule,
  ProtocolUnit,
} from "./plugin/protocol.ts";
export { loadAllPlugins, readManifest, resolvePluginDir, pluginStoreDir, PluginLoadError, type LoadedUnit } from "./plugin/loader.ts";
export { Engine, CORE_VERSION, RunInterrupted, type EngineOptions } from "./core/engine.ts";
export {
  checkNgwgCompatibility,
  parseYaml,
  loadUserConfig,
  loadThemeConfig,
  validateUserConfig,
  findConfigFile,
  mergePluginDeclarations,
  mergeThemeConfig,
  projectPluginConfig,
  loadNgwgLock,
  ConfigError,
  LockFileError,
  type NgwgCompatibilityResult,
  type ComponentLockEntry,
  type NgwgLock,
  type ResolvedPluginDeclaration,
} from "./config/index.ts";
// theme management (store layout + declared-source resolution)
// used by the CLI's update/install commands through this public surface only
export {
  resolveThemeDir,
  loadTheme,
  ThemeError,
  themeStoreDir,
  declaredThemeUrl,
  declaredThemeLocalDir,
  declaredThemeOptions,
  isLocalThemeUrl,
  resolveDeclaredTheme,
  cloneIntoStore,
  normalizeThemeRepoUrl,
} from "./core/theme.ts";
export { buildSiteData, parseDate } from "./core/data.ts";
export { buildRenderTasks, slugify } from "./core/tasks.ts";
export { startDevServer } from "./dev/server.ts";
export { Watcher, planReload } from "./dev/watcher.ts";
export { Logger, setLogLevel, getLogLevel, trace, type LogLevel } from "./util/log.ts";
export { Pool, PoolAborted } from "./util/pool.ts";

import { Engine, type EngineOptions } from "./core/engine.ts";
import { Logger } from "./util/log.ts";

// Run one full build (pipeline steps 1-9) for the site rooted at rootDir.
export async function build(
  rootDir: string,
  opts: EngineOptions & { log?: Logger } = {},
): Promise<Engine> {
  const engine = new Engine(rootDir, opts);
  await engine.run({ reset: "all" });
  return engine;
}
