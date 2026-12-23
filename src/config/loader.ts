// ngwg.yaml discovery, parsing and schema validation.

import * as path from "node:path";
import { exists, readText } from "../util/fs.ts";
import { trace } from "../util/log.ts";
import { parseYaml } from "./yaml.ts";
import type { PluginDeclaration, ThemeConfig, UserConfig } from "../types.ts";
import { createUserConfigSchema } from "./schema.ts";
import { validateSchema } from "../util/schema.ts";

export const CONFIG_FILENAMES = ["ngwg.yaml", "ngwg.yml"];

export class ConfigError extends Error {}

export async function findConfigFile(rootDir: string): Promise<string> {
  for (const name of CONFIG_FILENAMES) {
    const p = path.join(rootDir, name);
    if (await exists(p)) {
      trace(`config: found ${p}`);
      return p;
    }
  }
  throw new ConfigError(
    `no configuration file found in ${rootDir} (expected one of: ${CONFIG_FILENAMES.join(", ")}). ` +
      `Run \`ngwg init\` to create one.`,
  );
}

export async function loadUserConfig(rootDir: string): Promise<UserConfig> {
  const file = await findConfigFile(rootDir);
  trace(`config: load ${file}`);
  let text: string;

  try {
    text = await readText(file);
  } catch (e) {
    throw new ConfigError(`cannot read ${file}: ${(e as Error).message}`);
  }

  let doc: any;

  try {
    doc = parseYaml(text);
  } catch (e) {
    throw new ConfigError(`failed to parse ${file}: ${(e as Error).message}`);
  }

  if (typeof doc !== "object" || doc === null || Array.isArray(doc)) {
    throw new ConfigError(`${file}: top level must be a YAML map`);
  }

  return doc as UserConfig;
}

/** Step 4: read the theme's theme.yaml. */
export async function loadThemeConfig(themeRoot: string): Promise<ThemeConfig> {
  const file = path.join(themeRoot, "theme.yaml");

  if (!(await exists(file))) {
    throw new ConfigError(`theme at ${themeRoot} has no theme.yaml`);
  }

  let doc: any;

  try {
    doc = parseYaml(await readText(file));
  } catch (e) {
    throw new ConfigError(`failed to parse ${file}: ${(e as Error).message}`);
  }

  if (typeof doc !== "object" || doc === null) {
    throw new ConfigError(`${file}: top level must be a YAML map`);
  }

  return doc as ThemeConfig;
}

/**
 * Step 3: schema validation. Required fields are enforced; unknown top-level
 * fields are tolerated (plugins may read extra options from config.plugin).
 *
 * `fallbackPluginKeys` lists plugin keys for which the caller can inject a
 * default source (the CLI passes the official files/feature keys here):
 * declarations for those keys may omit the URL — the plugin loader falls
 * back to the injected source.
 */
export function validateUserConfig(
  config: UserConfig,
  configFile: string,
  fallbackPluginKeys?: ReadonlySet<string>,
): string[] {
  const schema = createUserConfigSchema({ fallbackPluginKeys });
  return validateSchema(schema, config).map((issue) => `${configFile}: ${issue.message}`);
}

/**
 * The configuration view exposed to plugins. Plugin declaration options and
 * security settings are removed so ngwg-option-v1 remains the only option
 * channel; legacy `plugin.<name>` settings keep their documented visibility.
 */
export function projectPluginConfig(config: UserConfig): UserConfig {
  const view = { ...config } as Record<string, any>;
  if (view.plugins && typeof view.plugins === "object") {
    const plugins: Record<string, any> = {};
    for (const [key, value] of Object.entries(view.plugins)) {
      plugins[key] = typeof value === "string" ? value : { url: (value as any)?.url };
    }
    view.plugins = plugins;
  }
  return view as UserConfig;
}

/** Deep-merge theme declaration options and user `theme.<name>` overrides. */
export function mergeThemeConfig(base: ThemeConfig, overrides: Record<string, any>): ThemeConfig {
  const out: Record<string, any> = { ...base };
  for (const [key, value] of Object.entries(overrides)) {
    const current = out[key];
    out[key] =
      value && typeof value === "object" && !Array.isArray(value) && current && typeof current === "object" && !Array.isArray(current)
        ? mergeThemeConfig(current as ThemeConfig, value as Record<string, any>)
        : value;
  }
  return out as ThemeConfig;
}

export interface ResolvedPluginDeclaration {
  url: string;
  option?: Record<string, any>;
}

/**
 * Merge plugin sources by the public precedence rule: user declarations,
 * theme-required declarations, then caller-provided defaults. URL-less user
 * declarations may inherit a matching required or optional theme source.
 * User options are preserved for the option protocol.
 */
export function mergePluginDeclarations(
  config: UserConfig,
  themeConfig?: ThemeConfig,
  defaultPlugins: Record<string, string> = {},
): Record<string, ResolvedPluginDeclaration> {
  const asDeclaration = (value: string | PluginDeclaration | null | undefined) => {
    const raw = typeof value === "string" ? value : value?.url;
    return {
      url: typeof raw === "string" && raw.trim() ? raw.trim() : undefined,
      option: typeof value === "object" && value !== null ? value.option : undefined,
    };
  };

  const declarations: Record<string, ResolvedPluginDeclaration> = {};
  for (const [key, value] of Object.entries(config.plugins ?? {})) {
    const declaration = asDeclaration(value);
    if (declaration.url) {
      declarations[key] = { url: declaration.url, option: declaration.option };
      continue;
    }
    const fallback =
      themeConfig?.plugins?.optional?.[key] ?? defaultPlugins[key] ?? themeConfig?.plugins?.required?.[key];
    if (!fallback) {
      throw new ConfigError(
        `plugin "${key}" has no source URL. Declare plugins.${key}.url, or use a theme-provided source in ngwg.yaml.`,
      );
    }
    declarations[key] = { url: fallback, option: declaration.option };
  }
  for (const [key, url] of Object.entries(themeConfig?.plugins?.required ?? {})) {
    if (typeof url !== "string") throw new ConfigError(`theme config: plugin "${key}" needs a URL string`);
    if (!declarations[key]) declarations[key] = { url };
  }
  for (const [key, url] of Object.entries(defaultPlugins)) {
    if (!declarations[key]) declarations[key] = { url };
  }
  return declarations;
}

