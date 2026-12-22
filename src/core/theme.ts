// Theme discovery & loading. A theme directory looks like:
//
//   theme.yaml        — manifest (name, layouts, plugins, per_page)
//   layout/*          — page layouts (any extension; the engine that renders
//                       them is decided by the deployer claiming page tasks)
//   partial/*         — reusable partials (any extension, same rule)
//   i18n/<lang>.yaml  — optional translation strings per language; file names
//                       are normalized language tags (zh_CN.yaml, en_US.yaml)
//   assets/**         — static files copied verbatim into public/
//
// Layout and partial names are the file names WITHOUT extension — a theme
// may use .html, .pug, .liquid, … freely; the names in theme.yaml `layouts`
// and `{{> partial }}` references never carry an extension.

import * as path from "node:path";
import { spawnSync } from "node:child_process";
import { existsSync, renameSync } from "node:fs";
import { ensureDir, exists, isDir, readBytes, readText, rimraf, walkFiles } from "../util/fs.ts";
import { trace } from "../util/log.ts";
import { loadThemeConfig, mergeThemeConfig, parseYaml, checkNgwgCompatibility } from "../config/index.ts";
import { CORE_VERSION } from "../version.ts";
import { normalizeLanguage } from "./i18n.ts";
import type { ThemeDeclaration, ThemeObject, UserConfig } from "../types.ts";
import type { ComponentLockEntry } from "../config/lock.ts";

// Retain the existing module-level export while the public configuration
// service owns the implementation.
export { mergeThemeConfig } from "../config/index.ts";

export class ThemeError extends Error {}

export interface DefaultTheme {
  /** theme name this fallback answers to (e.g. "pacific") */
  name: string;
  /** local directory of the fallback theme (ensured by the CLI) */
  dir: string;
}

/**
 * Resolve the configured theme to a directory.
 *  - path containing "/" or starting with "." → relative to project root
 *  - bare name → look in $NGWG_THEMES, <root>/.ngwg/themes/<name>, then
 *    ~/.ngwg/themes/<name>, then the caller-provided fallback (the CLI
 *    ensures the official default theme; Core itself knows no default theme
 *    directories).
 */
export async function resolveThemeDir(
  theme: string,
  rootDir: string,
  fallback?: DefaultTheme,
): Promise<string> {
  const candidates: string[] = [];

  if (theme.includes("/") || theme.startsWith(".")) {
    candidates.push(path.resolve(rootDir, theme));
  } else {
    if (process.env.NGWG_THEMES) candidates.push(path.join(process.env.NGWG_THEMES, theme));
    candidates.push(path.join(rootDir, ".ngwg", "themes", theme));
    const home = process.env.HOME;
    if (home) candidates.push(path.join(home, ".ngwg", "themes", theme));
    if (fallback && theme === fallback.name) candidates.push(fallback.dir);
  }

  for (const c of candidates) {
    if (await isDir(c)) return c;
  }
  throw new ThemeError(
    `theme "${theme}" not found. Searched:\n  ` +
      candidates.join("\n  ") +
      `\nSet "theme" in ngwg.yaml to a theme name or a filesystem path, or declare its source under "themes:" (themes.<name>: <url>).`,
  );
}

/** The URL declared for a theme: `themes.<name>: <url>` or `{ url, options }`. */
export function declaredThemeUrl(themes: UserConfig["themes"], name: string): string | undefined {
  const decl = themes?.[name];
  if (typeof decl === "string") return decl.trim() || undefined;
  if (decl && typeof decl === "object") return decl.url.trim() || undefined;
  return undefined;
}

/**
 * True for declarations that point at a local directory and are used
 * DIRECTLY (no store copy, dev checkouts stay live) — bare paths only.
 * `file://` URLs are URLs: like the plugin system's file:// flavour, they
 * are fetched into the store.
 */
export function isLocalThemeUrl(url: string): boolean {
  return url.startsWith("/") || url.startsWith("./") || url.startsWith("../");
}

/**
 * The local directory a theme declaration points at, when it is a bare
 * local path (resolved against the project root). Direct-use declarations
 * take precedence over the store so a stale copy can never shadow the
 * declared source.
 */
export async function declaredThemeLocalDir(
  name: string,
  rootDir: string,
  themes: UserConfig["themes"],
): Promise<string | undefined> {
  const url = declaredThemeUrl(themes, name);
  if (!url || !isLocalThemeUrl(url)) return undefined;
  const p = path.resolve(rootDir, url);
  return (await isDir(p)) ? p : undefined;
}

/** The options declared for a theme (undefined for the plain-URL form). */
export function declaredThemeOptions(themes: UserConfig["themes"], name: string): Record<string, any> | undefined {
  const decl = themes?.[name];
  return decl && typeof decl === "object" ? decl.options : undefined;
}

/** Expand a `user/repo` shorthand into a full GitHub URL. */
export function normalizeThemeRepoUrl(url: string): string {
  return /^[\w.-]+\/[\w.-]+$/.test(url) ? `https://github.com/${url}` : url;
}

/** Project theme store: <root>/.ngwg/themes/<name>. */
export function themeStoreDir(rootDir: string, name: string): string {
  return path.join(rootDir, ".ngwg", "themes", name);
}

/**
 * git clone --depth 1 into a temp dir, validate, then move into place — a
 * failed fetch never leaves a broken or half-installed store copy behind
 * (an existing invalid copy at dest is replaced; a valid one is kept).
 */
export async function cloneIntoStore(
  url: string,
  dest: string,
  validate: (dir: string) => boolean,
  failHint: string,
  commit?: string,
): Promise<void> {
  const tmp = `${dest}.download`;
  await rimraf(tmp);
  await ensureDir(path.dirname(dest));
  let res;
  if (commit) {
    await ensureDir(tmp);
    const init = spawnSync("git", ["init", tmp], { stdio: "pipe" });
    const fetch = init.status === 0
      ? spawnSync("git", ["-C", tmp, "fetch", "--depth", "1", normalizeThemeRepoUrl(url), commit], { stdio: "pipe" })
      : init;
    res = fetch.status === 0
      ? spawnSync("git", ["-C", tmp, "checkout", "--detach", "FETCH_HEAD"], { stdio: "pipe" })
      : fetch;
  } else {
    res = spawnSync("git", ["clone", "--depth", "1", normalizeThemeRepoUrl(url), tmp], { stdio: "pipe" });
  }
  if (res.status !== 0 || !validate(tmp)) {
    await rimraf(tmp);
    throw new ThemeError(
      `could not fetch theme from ${normalizeThemeRepoUrl(url)} into ${dest}:\n${res.stderr?.toString() || ""}${failHint}`,
    );
  }
  if (existsSync(dest)) await rimraf(dest);
  renameSync(tmp, dest);
}

/**
 * Resolve a declared theme source: a local path is used directly (live, no
 * store copy); a remote URL is cloned into the project store
 * (<root>/.ngwg/themes/<name>). Throws a ThemeError when the name has no
 * `themes.<name>` declaration — the caller is expected to have tried
 * resolveThemeDir first.
 */
export async function resolveDeclaredTheme(
  name: string,
  rootDir: string,
  config: UserConfig,
  log?: { info(msg: string): void },
  locked?: ComponentLockEntry,
): Promise<string> {
  const declaredUrl = declaredThemeUrl(config.themes, name);
  // A bare theme name can be pinned from the Git origin of its managed copy.
  // In that case the lock entry is the source declaration for this build.
  const url = declaredUrl ?? locked?.url;
  if (!url) throw new ThemeError(
    `theme "${name}" not found and no source declared for it — add themes.${name}: <repo-url> in ngwg.yaml`,
  );
  const local = await declaredThemeLocalDir(name, rootDir, config.themes);
  if (locked && local) {
    throw new ThemeError(`theme "${name}" is a local path and cannot use the ngwg.lock entry; remove themes.${name} from ngwg.lock, then rerun ngwg build`);
  }
  if (local) return local;
  if (isLocalThemeUrl(url)) {
    throw new ThemeError(
      `theme "${name}" is declared at "${url}" (themes.${name}) but that directory does not exist. ` +
        `Fix the path in ngwg.yaml.`,
    );
  }
  const store = themeStoreDir(rootDir, name);
  if (locked && declaredUrl && locked.url !== declaredUrl) {
    throw new ThemeError(`theme "${name}" source differs from ngwg.lock; run 'ngwg lock' to update the source entry, then rerun ngwg build`);
  }
  if (locked && existsSync(path.join(store, "theme.yaml"))) {
    const current = spawnSync("git", ["-C", store, "rev-parse", "HEAD"], { encoding: "utf8" });
    if (current.status === 0 && current.stdout.trim().toLowerCase() === locked.commit) return store;
  }
  await cloneIntoStore(
    url,
    store,
    (dir) => existsSync(path.join(dir, "theme.yaml")),
    `The fetched repository is not a Ngwg theme (missing theme.yaml). Check themes.${name}.url in ngwg.yaml.`,
    locked?.commit,
  );
  log?.info(`theme: installed "${name}" → ${store}`);
  return store;
}

const DEFAULT_LAYOUTS: Record<string, string> = {
  index: "index",
  post: "post",
  page: "page",
  archive: "archive",
  tag: "tag",
  category: "category",
  // optional: emitted as /404.html when the theme ships this layout
  notFound: "404",
};

export async function loadTheme(
  themeRoot: string,
  overrides?: Record<string, any>,
  declared?: string,
  log?: { info(msg: string): void; warn?(msg: string): void },
): Promise<ThemeObject> {
  const themeManifest = await loadThemeConfig(themeRoot);
  const compatibility = checkNgwgCompatibility(themeManifest.engines);
  if (!compatibility.declared) {
    log?.warn?.(
      `theme "${themeManifest.name ?? declared ?? themeRoot}" does not declare engines.ngwg in theme.yaml; ` +
        `compatibility cannot be checked during the transition. Add engines.ngwg: ">=${CORE_VERSION} <0.4.0" and rerun ngwg build.`,
    );
  } else if (!compatibility.compatible) {
    throw new ThemeError(
      `theme "${themeManifest.name ?? declared ?? themeRoot}" is incompatible with Ngwg Core ${CORE_VERSION}: ${compatibility.error ?? `requires ${compatibility.range}`}. ` +
        `Update the theme's engines.ngwg range or use a compatible theme version, then rerun ngwg build.`,
    );
  }
  const config = mergeThemeConfig(themeManifest, overrides ?? {});
  if (!config.name) throw new ThemeError(`theme.yaml at ${themeRoot} is missing required field "name"`);
  // errors mention both names: the theme's own name may differ from what the
  // user declared in ngwg.yaml (a name or a path) — searching for the
  // declared spelling must not dead-end
  const label = `"${config.name}"` + (declared && declared !== config.name ? ` (declared as "${declared}")` : "");

  // themes may declare npm dependencies ("直接使用 npm 包", e.g. icon sets for
  // EJS templates): install them when node_modules is missing — local
  // checkouts and store copies alike. Mirrors the plugin loader; the CLI also
  // installs them right after fetching a theme into the store.
  const pkgJson = path.join(themeRoot, "package.json");
  const nodeModules = path.join(themeRoot, "node_modules");
  if ((await exists(pkgJson)) && !(await exists(nodeModules))) {
    const raw = await readText(pkgJson);
    if (raw.includes('"dependencies"')) {
      log?.info(`theme ${label} has npm dependencies — running bun install`);
      const res = spawnSync("bun", ["install"], { cwd: themeRoot, encoding: "utf8" });
      if (res.status !== 0) {
        throw new ThemeError(
          `bun install failed in ${themeRoot} (theme ${label} declares npm dependencies in package.json):\n` +
            `${res.stderr || res.stdout || ""}` +
            `Fix the theme's package.json, or install its dependencies by hand: cd "${themeRoot}" && bun install`,
        );
      }
    }
  }

  const collectTemplates = async (dir: string, kind: string): Promise<{ sources: Record<string, string>; exts: Record<string, string> }> => {
    const sources: Record<string, string> = {};
    const exts: Record<string, string> = {};
    const files: Record<string, string> = {};
    if (!(await isDir(dir))) return { sources, exts };
    for (const rel of await walkFiles(dir)) {
      const parsed = path.parse(rel);
      const name = parsed.name;
      if (sources[name] !== undefined) {
        throw new ThemeError(
          `theme ${label} has two ${kind} templates named "${name}" (${files[name]} and ${rel}) — template names are file names without extension; keep one file per name`,
        );
      }
      trace(`theme: load ${kind} "${name}" (${rel})`);
      sources[name] = await readText(path.join(dir, rel));
      exts[name] = parsed.ext.toLowerCase();
      files[name] = rel;
    }
    return { sources, exts };
  };

  const layoutTemplates = await collectTemplates(path.join(themeRoot, "layout"), "layout");
  const layouts = layoutTemplates.sources;
  if (Object.keys(layouts).length === 0) {
    throw new ThemeError(`theme ${label} has no layout/ templates`);
  }

  const partialTemplates = await collectTemplates(path.join(themeRoot, "partial"), "partial");
  const partials = partialTemplates.sources;

  // i18n translation files: i18n/<lang>.yaml — the file name is the language
  // tag (normalized to lang_REGION); the document is the string table handed
  // to the deployer. i18n is optional: themes without translations just get
  // an empty map.
  const i18n: ThemeObject["i18n"] = {};
  const i18nDir = path.join(themeRoot, "i18n");
  if (await isDir(i18nDir)) {
    for (const rel of await walkFiles(i18nDir)) {
      const ext = path.extname(rel);
      if (ext !== ".yaml" && ext !== ".yml") continue;
      const lang = normalizeLanguage(path.basename(rel, ext));
      if (!lang) {
        throw new ThemeError(
          `theme ${label} has an i18n file with an invalid language name: i18n/${rel} — ` +
            `name it <lang>_<REGION>.yaml (e.g. zh_CN.yaml, en_US.yaml)`,
        );
      }
      if (i18n[lang] !== undefined) {
        throw new ThemeError(
          `theme ${label} has two i18n files for language "${lang}" — keep one file per language`,
        );
      }
      let doc: any;
      try {
        doc = parseYaml(await readText(path.join(i18nDir, rel)));
      } catch (e) {
        throw new ThemeError(`failed to parse theme ${label} i18n/${rel}: ${(e as Error).message}`);
      }
      if (typeof doc !== "object" || doc === null || Array.isArray(doc)) {
        throw new ThemeError(`theme ${label} i18n/${rel}: top level must be a YAML map of translation strings`);
      }
      trace(`theme: load i18n "${lang}" (${rel})`);
      i18n[lang] = doc;
    }
  }

  const assets: ThemeObject["assets"] = [];
  const assetsDir = path.join(themeRoot, "assets");
  if (await isDir(assetsDir)) {
    for (const rel of await walkFiles(assetsDir)) {
      // keep the assets/ prefix so URLs match /assets/...
      trace(`theme: load asset "assets/${rel}"`);
      assets.push({ relPath: `assets/${rel}`, content: await readBytes(path.join(assetsDir, rel)) });
    }
  }

  // merge layout overrides onto defaults
  const layoutMap = { ...DEFAULT_LAYOUTS, ...(config.layouts ?? {}) };
  for (const [kind, name] of Object.entries(layoutMap)) {
    if (!layouts[name]) {
      // index is mandatory; others may fall back to "page" then "index"
      if (kind === "index") {
        throw new ThemeError(`theme ${label} is missing required layout "${name}" (for ${kind})`);
      }
      if (!layouts[layoutMap.page] && !layouts.index) {
        throw new ThemeError(`theme ${label} has no usable layout for ${kind}`);
      }
    }
  }

  return { config, root: themeRoot, layouts, layoutExts: layoutTemplates.exts, partials, partialExts: partialTemplates.exts, i18n, assets };
}

export function themeLayoutMap(theme: ThemeObject): Record<string, string> {
  const configured = { ...DEFAULT_LAYOUTS, ...(theme.config.layouts ?? {}) };
  const layouts = theme.layouts;
  const resolved: Record<string, string> = {};
  for (const kind of Object.keys(configured)) {
    const name = configured[kind];
    // optional layouts (404) opt in by shipping the exact file
    if (layouts[name]) {
      resolved[kind] = name;
      continue;
    }
    if (kind === "notFound") {
      resolved[kind] = name;
      continue;
    }
    // every other missing layout falls back to the configured page layout,
    // then to index — matching what the page deployer does at render time
    if (layouts[configured.page]) resolved[kind] = configured.page;
    else resolved[kind] = configured.index;
  }
  return resolved;
}

/**
 * The source extension of the layout a page task renders with. Task building
 * already resolves layout fallbacks (see themeLayoutMap), but an explicit
 * `layout:` frontmatter may still name a missing template; mirror the page
 * deployer's fallback (page → index) so suffix-based dispatch picks the
 * engine that will actually render the resolved layout.
 */
export function themeLayoutExt(theme: ThemeObject, name: string): string | undefined {
  const exts = theme.layoutExts ?? {};
  if (name in exts) return exts[name];
  const configured = themeLayoutMap(theme);
  for (const fallback of [configured.page, configured.index]) {
    if (fallback in exts) return exts[fallback];
  }
  return undefined;
}

/** Check an output file is inside publicDir (guards against path traversal). */
export function safeJoin(publicDir: string, relPath: string): string {
  const root = path.resolve(publicDir);
  const abs = path.resolve(root, relPath.replace(/^[/\\]+/, ""));
  if (abs !== root && !abs.startsWith(root + path.sep)) {
    throw new ThemeError(`refusing to write outside public dir: ${relPath}`);
  }
  return abs;
}
