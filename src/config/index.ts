// Public configuration and compatibility service. Core internals and CLI
// integrations use this module as the stable entry for parsing, validating,
// projecting and merging configuration data.

export {
  ConfigError,
  findConfigFile,
  loadThemeConfig,
  loadUserConfig,
  mergePluginDeclarations,
  mergeThemeConfig,
  projectPluginConfig,
  validateUserConfig,
  type ResolvedPluginDeclaration,
} from "./loader.ts";
export { parseYaml } from "./yaml.ts";
export { checkNgwgCompatibility, type NgwgCompatibilityResult } from "./compatibility.ts";
export { loadNgwgLock, LockFileError, type ComponentLockEntry, type NgwgLock } from "./lock.ts";
