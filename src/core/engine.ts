// The Ngwg build engine.
//
// The workflow is event-driven: every pipeline step is an event on the
// EventQueue (config:check → config:load → config:validate → theme:load →
// plugins:load → sources:parse → data:process → site:deploy). Trusted plugins
// can splice their own events between steps; the queue serializes everything.
//
// Live-reload reuses the same pipeline at a lower entry point:
//   reset "all"     → full run (step 1)          — config / plugin changes
//   reset "theme"   → re-read theme, then steps 7-9 — theme changes
//   reset "sources" → re-parse changed files (step 6 subset), then steps 7-9
// A newer run invalidates the older one between steps (RunInterrupted).

import * as path from "node:path";
import { realpath } from "node:fs/promises";
import { EventQueue, Steps, ALL_STEPS, isReservedStep, ReservedStepDenied } from "../events/queue.ts";
import { Logger } from "../util/log.ts";
import { exists, extOf, isDir, readBytes, walkFiles } from "../util/fs.ts";
import { Pool, PoolAborted } from "../util/pool.ts";
import {
  loadUserConfig,
  validateUserConfig,
  findConfigFile,
  ConfigError,
  parseYaml,
  mergeThemeConfig,
  projectPluginConfig,
  loadNgwgLock,
  type NgwgLock,
} from "../config/index.ts";
import {
  loadAllPlugins,
  type LoadAllResult,
  type LoadedUnit,
} from "../plugin/loader.ts";
import { deployerClaims, matchExtensions, type DeployerUnitV1, type ParserUnitV1 } from "../plugin/protocol.ts";
import { loadTheme, resolveThemeDir, resolveDeclaredTheme, declaredThemeLocalDir, declaredThemeOptions, ThemeError } from "./theme.ts";
import { normalizeLanguage, resolveThemeTranslations } from "./i18n.ts";
import { CORE_VERSION } from "../version.ts";
import { buildSiteData } from "./data.ts";
import { buildRenderTasks } from "./tasks.ts";
import { safeJoin } from "./theme.ts";
import { beginOutputTransaction } from "./output.ts";
import type { DeployEnv, PluginContext, PluginOptions, RenderTask, SiteData, SourceObject, ThemeObject, UserConfig } from "../types.ts";

export { CORE_VERSION } from "../version.ts";

export class RunInterrupted extends Error {
  constructor() {
    super("run interrupted by a newer change");
  }
}

export type ResetLevel = "all" | "theme" | "sources";

export interface EngineState {
  configFile: string;
  config: UserConfig;
  themeRoot: string;
  theme: ThemeObject;
  plugins: LoadAllResult;
  /** all parsed source objects keyed by absolute path */
  sources: Map<string, SourceObject>;
  data: SiteData;
}

export interface EngineOptions {
  log?: Logger;
  concurrency?: number;
  /** include draft and future-scheduled posts in generated site data */
  includeDrafts?: boolean;
  /**
   * fallback plugin declarations used when neither the user config nor the
   * theme declares a plugin with that key. The CLI hardcodes the official
   * files/feature URLs here; Core itself knows no default URLs.
   */
  defaultPlugins?: Record<string, string>;
  /** fallback for bare theme names (CLI ensures the official default theme) */
  defaultTheme?: { name: string; dir: string };
  /**
   * path of the plugin-management script (ngwg-plugins.fish), owned by the
   * CLI and injected here; used only to auto-install missing remote plugins
   * during a build. Absent → missing remote plugins fail with install
   * instructions instead of being fetched.
   */
  pluginScript?: string;
}

export class Engine {
  readonly log: Logger;
  readonly queue: EventQueue;
  state: EngineState | null = null;
  private runToken = 0;
  private runTail: Promise<void> = Promise.resolve();
  private pluginContexts = new Map<string, PluginContext>();
  helperMap: Record<string, (...args: any[]) => any> = {};
  /** pool of the source-parse step currently in flight (aborted by a newer run) */
  private parsePool: Pool | null = null;
  private opts: EngineOptions;

  constructor(public rootDir: string, opts: EngineOptions = {}) {
    this.opts = opts;
    this.log = opts.log ?? new Logger();
    this.queue = new EventQueue();
    this.registerSteps();
  }

  // -------------------------------------------------------------------------
  // Plugin context factory
  // -------------------------------------------------------------------------

  private makeContext = (pluginName: string, trusted: boolean, options?: PluginOptions): PluginContext => {
    const queue = this.queue;
    const engine = this;
    const ctx: PluginContext = {
      coreVersion: CORE_VERSION,
      rootDir: this.rootDir,
      get config() {
        return engine.pluginConfigView();
      },
      get theme() {
        return engine.state?.theme.config ?? engine._pendingTheme?.config;
      },
      get language() {
        const theme = engine.state?.theme ?? engine._pendingTheme;
        const config = engine.state?.config ?? engine.currentConfig;
        return resolveThemeTranslations(
          theme?.i18n ?? {},
          config?.language ?? process.env.NGWG_LANG,
          theme?.config.default_language,
        ).language ?? (normalizeLanguage(config?.language ?? process.env.NGWG_LANG) || normalizeLanguage(theme?.config.default_language) || undefined);
      },
      get translations() {
        const theme = engine.state?.theme ?? engine._pendingTheme;
        const config = engine.state?.config ?? engine.currentConfig;
        return resolveThemeTranslations(
          theme?.i18n ?? {},
          config?.language ?? process.env.NGWG_LANG,
          theme?.config.default_language,
        ).translations;
      },
      trusted,
      log: {
        info: (m) => this.log.child(pluginName).info(m),
        warn: (m) => this.log.child(pluginName).warn(m),
        error: (m) => this.log.child(pluginName).error(m),
        debug: (m) => this.log.child(pluginName).debug(m),
      },
      helpers: this.helperMap,
      yaml: {
        parse: (text: string) => parseYaml(text),
      },
      // canonical relPath for parsers: relative to the configured source
      // directory (posix separators), read from the config current at call time
      relPath: (filePath: string) =>
        path
          .relative(path.resolve(this.rootDir, engine.currentConfig?.source_dir ?? "source"), filePath)
          .replace(/\\/g, "/"),
      // option exposure (ngwg-option-v1); undefined for plugins that do not
      // implement the protocol — user configuration is never handed to them
      options,
      events: {
        on: (name, handler) => queue.on(name, handler, pluginName),
        emit: async (name, payload) => {
          // plugin-local emit: direct dispatch, never enters the workflow
          // queue — and never reaches a canonical pipeline step
          if (isReservedStep(name)) throw new ReservedStepDenied(pluginName, name);
          for (const h of queue.handlersFor(name)) await h(payload, { name, payload, source: pluginName });
        },
        injectAfter: (afterStep, evt) => queue.injectAfter(pluginName, afterStep, evt),
      },
    };
    this.pluginContexts.set(pluginName, ctx);
    return ctx;
  };

  // -------------------------------------------------------------------------
  // Public entry points
  // -------------------------------------------------------------------------

  /** One build pass at the given reset level. Throws on fatal errors. */
  async run(opts: { reset: ResetLevel; changed?: string[] }): Promise<void> {
    const token = ++this.runToken;
    // a newer run supersedes the previous one: stop the parse pool still in
    // flight (RunInterrupted covers the step boundaries, PoolAborted the work
    // inside a step)
    this.parsePool?.abort();
    // One queue drain belongs to one run. Wait for an interrupted run's
    // current worker/handler to settle before starting the replacement.
    const run = this.runTail.then(async () => {
      if (token !== this.runToken) return;
      await this.runWorkflow(opts, token);
    });
    this.runTail = run.catch(() => {});
    return run;
  }

  private async runWorkflow(opts: { reset: ResetLevel; changed?: string[] }, token: number): Promise<void> {
    this.queue.clearPending();

    const steps: string[] =
      opts.reset === "all"
        ? [Steps.START, ...ALL_STEPS.filter((s) => s !== Steps.START && s !== Steps.END), Steps.END]
        : opts.reset === "theme"
          ? [Steps.THEME_LOAD, Steps.SOURCES_PARSE, Steps.DATA_PROCESS, Steps.SITE_DEPLOY]
          : [Steps.SOURCES_PARSE, Steps.DATA_PROCESS, Steps.SITE_DEPLOY];

    this.interruptToken = token;
    try {
      for (const step of steps) {
        if (token !== this.runToken) throw new RunInterrupted();
        await this.queue.emit(step, { reset: opts.reset, changed: opts.changed ?? [] });
      }
    } catch (e) {
      if (e instanceof RunInterrupted || e instanceof PoolAborted) return; // superseded, not an error
      throw e;
    } finally {
      if (token === this.runToken) this.queue.clearPending();
    }
  }

  private interruptToken = 0;

  private assertCurrent(token: number) {
    if (token !== this.interruptToken) throw new RunInterrupted();
  }

  // -------------------------------------------------------------------------
  // Pipeline steps, registered as queue handlers
  // -------------------------------------------------------------------------

  private registerSteps() {
    const q = this.queue;

    q.on(Steps.START, async () => {
      this.log.info(`ngwg core v${CORE_VERSION} — build starting at ${this.rootDir}`);
    });

    q.on(Steps.CONFIG_CHECK, async () => {
      const file = await findConfigFile(this.rootDir).catch((e) => {
        throw new ConfigError((e as Error).message);
      });
      this.state = null;
      this._pendingConfigFile = file;
    });

    q.on(Steps.CONFIG_LOAD, async () => {
      const config = await loadUserConfig(this.rootDir);
      this.currentLock = await loadNgwgLock(this.rootDir);
      this.currentConfig = config;
      this._pendingConfigFile = await findConfigFile(this.rootDir);
    });

    q.on(Steps.CONFIG_VALIDATE, async () => {
      // keys with an injected default source (files/feature) may omit the URL
      const fallbackKeys = new Set(Object.keys(this.opts.defaultPlugins ?? {}));
      const errors = validateUserConfig(this.currentConfig!, this._pendingConfigFile!, fallbackKeys);
      if (this.opts.concurrency !== undefined && (!Number.isSafeInteger(this.opts.concurrency) || this.opts.concurrency < 1)) {
        errors.push(`${this._pendingConfigFile!}: EngineOptions.concurrency must be a positive integer task limit`);
      }
      if (errors.length > 0) {
        throw new ConfigError("invalid configuration:\n  " + errors.join("\n  "));
      }
    });

    q.on(Steps.THEME_LOAD, async () => {
      this.assertCurrent(this.interruptToken);
      const config = this.currentConfig!;
      // theme may be "pacific", a path, or { pacific: { overrides } }
      let selector: string;
      let themeOverrides: Record<string, any> | undefined;
      if (typeof config.theme === "string") {
        selector = config.theme;
      } else {
        const keys = Object.keys(config.theme);
        if (keys.length !== 1) {
          throw new ConfigError(`"theme" map supports exactly one theme key, got: ${keys.join(", ")}`);
        }
        selector = keys[0];
        themeOverrides = config.theme[keys[0]];
        this.log.debug(`theme overrides applied for "${selector}": ${Object.keys(themeOverrides).join(", ")}`);
      }
      // Resolve local theme declarations directly. Remote themes must already
      // be installed in the CLI-managed store before Core starts the build.
      let themeRoot: string;
      const localDecl = await declaredThemeLocalDir(selector, this.rootDir, config.themes);
      const lockedTheme = this.currentLock?.themes[selector];
      if (lockedTheme) {
        themeRoot = await resolveDeclaredTheme(selector, this.rootDir, config, this.log, lockedTheme);
      } else if (localDecl) {
        themeRoot = localDecl;
      } else {
        try {
          themeRoot = await resolveThemeDir(selector, this.rootDir, this.opts.defaultTheme);
        } catch (e) {
          if (!(e instanceof ThemeError)) throw e;
          themeRoot = await resolveDeclaredTheme(selector, this.rootDir, config, this.log);
        }
      }
      // declaration options form the base; the user's theme.<name> overrides
      // section wins on top of them
      const declOptions = declaredThemeOptions(config.themes, selector);
      if (declOptions) {
        themeOverrides = themeOverrides ? mergeThemeConfig(declOptions, themeOverrides) : declOptions;
      }
      // pass the declared selector so theme errors show what the user wrote
      const theme = await loadTheme(themeRoot, themeOverrides, selector, this.log);
      if (lockedTheme && theme.config.version !== lockedTheme.version) {
        throw new ThemeError(`theme "${selector}" version does not match ngwg.lock (${theme.config.version ?? "unknown"} != ${lockedTheme.version}); regenerate ngwg.lock, then rerun ngwg build`);
      }
      this.log.info(`theme: ${theme.config.name} (${themeRoot})`);
      this._pendingThemeRoot = themeRoot;
      this._pendingTheme = theme;
    });

    q.on(Steps.PLUGINS_LOAD, async () => {
      this.assertCurrent(this.interruptToken);
      const config = this.currentConfig!;
      // theme config is already inside the loaded theme object
      const themeConfig = this._pendingTheme!.config;
      // a full reload replaces every plugin: drop the handlers/trust/pending
      // events the previous generation registered (Core step handlers stay)
      this.queue.resetPlugins();
      this.pluginContexts.clear();
      this.helperMap = {};
      const result = await loadAllPlugins({
        rootDir: this.rootDir,
        themeRoot: this._pendingThemeRoot!,
        config,
        themeConfig,
        log: this.log,
        queue: this.queue,
        makeContext: this.makeContext,
        defaultPlugins: this.opts.defaultPlugins,
        pluginScript: this.opts.pluginScript,
        lock: this.currentLock,
      });
      // keep the helperMap object identity stable: plugin contexts captured
      // it at creation time, so merge instead of reassigning
      Object.assign(this.helperMap, result.helperMap);
      // keep plugin load results for the new state; keep sources if partial
      this._pendingPlugins = result;
    });

    q.on(Steps.SOURCES_PARSE, async (payload) => {
      this.assertCurrent(this.interruptToken);
      const { reset, changed } = payload as { reset: string; changed: string[] };
      const config: UserConfig =
        reset === "all" ? this.currentConfig! : this.state!.config;
      const sourceDir = path.resolve(this.rootDir, config.source_dir ?? "source");

      if (reset === "all") {
        const sources = await this.parseAllSources(config, sourceDir, this._pendingPlugins!.parsers);
        this.state = {
          configFile: this._pendingConfigFile!,
          config,
          themeRoot: this._pendingThemeRoot!,
          theme: this._pendingTheme!,
          plugins: this._pendingPlugins!,
          sources,
          data: {} as SiteData,
        };
      } else if (reset === "theme") {
        this.state!.theme = this._pendingTheme!;
        this.state!.themeRoot = this._pendingThemeRoot!;
        // plugin set declared by the new theme.yaml is NOT reloaded on a theme
        // reset; a plugin change triggers a full run instead.
        this.refreshHelperMap();
      } else {
        // "sources": re-parse just the changed files (step 6, scoped)
        await this.reparseSources(sourceDir, this.state!.plugins.parsers, changed);
      }
      this.log.info(`sources: ${this.state!.sources.size} file(s) collected`);
    });

    q.on(Steps.DATA_PROCESS, async () => {
      this.assertCurrent(this.interruptToken);
      const st = this.state!;
      st.data = await buildSiteData(st.config, st.sources, st.plugins.helpers, this.pluginContexts, {
        includeDrafts: this.opts.includeDrafts,
      });
      this.log.info(
        `data: ${st.data.posts.length} post(s), ${Object.keys(st.data.tags).length} tag(s), ` +
          `${Object.keys(st.data.categories).length} category(ies)`,
      );
    });

    q.on(Steps.SITE_DEPLOY, async () => {
      this.assertCurrent(this.interruptToken);
      await this.deploy();
    });

    q.on(Steps.END, async () => {
      this.log.ok(`build finished → ${path.join(this.rootDir, this.state!.config.public_dir ?? "public")}`);
    });
  }

  private currentConfig: UserConfig | null = null;
  private currentLock: NgwgLock | undefined;
  private configView: { src: UserConfig; view: UserConfig } | null = null;

  /**
   * UserConfig as seen by plugins: every plugin declaration's `option` surface
   * is stripped. ngwg-option-v1 (ctx.options) is the only channel through
   * which plugin options flow — without this projection any plugin could read
   * other plugins' options, including option.private secrets, off ctx.config.
   * The `plugin.<name>` per-plugin settings section stays visible (plugins
   * like ext-seo read their own entry there); it must not hold secrets.
   */
  private pluginConfigView(): UserConfig {
    const cfg = this.currentConfig;
    if (!cfg) return cfg!;
    if (this.configView?.src === cfg) return this.configView.view;
    const view = projectPluginConfig(cfg);
    this.configView = { src: cfg, view };
    return view;
  }
  private _pendingConfigFile: string | null = null;
  private _pendingThemeRoot: string | null = null;
  private _pendingTheme: ThemeObject | null = null;
  private _pendingPlugins: LoadAllResult | null = null;
  /** source file abs path -> paths of the objects parsing it produced */
  private derivedByOwner = new Map<string, string[]>();

  private refreshHelperMap() {
    this.helperMap = {};
    for (const h of this.state!.plugins.helpers) {
      Object.assign(this.helperMap, h.unit.helpers);
    }
    for (const ctx of this.pluginContexts.values()) {
      ctx.helpers = this.helperMap;
    }
  }

  // -------------------------------------------------------------------------
  // Source parsing (step 6)
  // -------------------------------------------------------------------------

  /**
   * Resolve the parser unit that handles a file extension: the first unit
   * (in plugin load order) whose declared extensions/types cover it wins.
   */
  private findParser(
    parsers: LoadedUnit<ParserUnitV1>[],
    ext: string,
  ): LoadedUnit<ParserUnitV1> | null {
    for (const p of parsers) {
      if (matchExtensions(p.unit.extensions, p.unit.types).has(ext)) return p;
    }
    return null;
  }

  private async parseAllSources(
    config: UserConfig,
    sourceDir: string,
    parsers: LoadedUnit<ParserUnitV1>[],
  ): Promise<Map<string, SourceObject>> {
    const token = this.runToken;
    const sources = new Map<string, SourceObject>();
    this.derivedByOwner.clear();
    if (!(await isDir(sourceDir))) {
      this.log.warn(`source directory ${sourceDir} does not exist — site will contain no content`);
      return sources;
    }
    const files = await walkFiles(sourceDir);
    // parsers may emit objects for files other than the one they parsed
    // (derived objects, e.g. images referenced by a markdown file); stage
    // them so a parser's output deterministically wins over the plain-asset
    // copy of the same file, whichever pool worker finished first
    const staged = new Map<string, SourceObject>();
    const walked = new Map<string, SourceObject>();
    const pool = new Pool(this.taskConcurrency());
    this.parsePool = pool;
    try {
      await pool.run(files, async (rel) => {
        const abs = path.join(sourceDir, rel);
        const ext = extOf(rel);
        const entry = this.findParser(parsers, ext);
        if (entry) {
          const result = await entry.unit.parseFile(this.pluginContexts.get(entry.plugin) ?? this.systemContext(), abs, await readBytes(abs));
          const objs = (Array.isArray(result) ? result : [result]).filter((o): o is SourceObject => o != null);
          if (token !== this.runToken) throw new RunInterrupted();
          for (const obj of objs) staged.set(obj.path, obj);
          this.derivedByOwner.set(abs, objs.map((o) => o.path));
          this.log.debug(`parse ${rel} via ${entry.unit.name} (${objs.length} object(s))`);
        } else {
          this.log.debug(`asset ${rel} (no parser for ${ext || "raw file"})`);
          walked.set(abs, this.assetObject(sourceDir, abs, rel));
        }
      });
    } finally {
      if (this.parsePool === pool) this.parsePool = null;
    }
    sources.clear();
    for (const [p, obj] of walked) sources.set(p, obj);
    for (const [p, obj] of staged) sources.set(p, obj);
    return sources;
  }

  private async reparseSources(sourceDir: string, parsers: LoadedUnit<ParserUnitV1>[], changed: string[]) {
    if (!this.state) return;
    const token = this.runToken;
    // reverse index: derived object path -> the source files that produced it
    const ownersOf = new Map<string, string[]>();
    for (const [owner, keys] of this.derivedByOwner) {
      for (const key of keys) {
        const list = ownersOf.get(key) ?? [];
        list.push(owner);
        ownersOf.set(key, list);
      }
    }

    // owners (e.g. markdown files) whose derived objects must be rebuilt:
    // either the owner itself changed, or a file one of its objects derived
    // from changed (editing a referenced image re-parses the referencing post)
    const reparse = new Set<string>();
    for (const file of changed) {
      if (path.dirname(file) === this.rootDir || file === this.state.configFile) continue;
      const inSource = file.startsWith(sourceDir + path.sep);
      const inPlugins = file.includes(`${path.sep}.ngwg${path.sep}plugins${path.sep}`);
      if (!inSource && !inPlugins) continue;
      for (const owner of ownersOf.get(file) ?? []) reparse.add(owner);
      if (this.findParser(parsers, extOf(file))) {
        reparse.add(file);
        continue;
      }
      if (ownersOf.has(file)) continue; // handled by re-parsing its owner(s)
      if (!(await exists(file))) {
        this.state.sources.delete(file);
        continue;
      }
      const rel = path.relative(sourceDir, file);
      this.state.sources.set(file, this.assetObject(sourceDir, file, rel));
    }

    // Remove old outputs before any worker writes replacements. A shared
    // object stays alive while an unchanged owner still references it.
    for (const owner of reparse) {
      for (const key of this.derivedByOwner.get(owner) ?? []) {
        if (!(ownersOf.get(key) ?? []).some((other) => !reparse.has(other))) {
          this.state.sources.delete(key);
        }
      }
      this.derivedByOwner.delete(owner);
      this.state.sources.delete(owner);
    }

    const pool = new Pool(this.taskConcurrency());
    this.parsePool = pool;
    try {
      await pool.run([...reparse], async (owner) => {
        if (!(await exists(owner))) return;
        const entry = this.findParser(parsers, extOf(owner));
        if (!entry) return;
        const result = await entry.unit.parseFile(this.pluginContexts.get(entry.plugin) ?? this.systemContext(), owner, await readBytes(owner));
        const objs = (Array.isArray(result) ? result : [result]).filter((o): o is SourceObject => o != null);
        if (token !== this.runToken) throw new RunInterrupted();
        for (const obj of objs) this.state!.sources.set(obj.path, obj);
        this.derivedByOwner.set(owner, objs.map((o) => o.path));
      });
    } finally {
      if (this.parsePool === pool) this.parsePool = null;
    }
  }

  private systemContext(): PluginContext {
    let ctx = this.pluginContexts.get("__core__");
    if (!ctx) ctx = this.makeContext("__core__", false);
    return ctx;
  }

  private taskConcurrency(): number {
    const concurrency = this.opts.concurrency ?? this.currentConfig?.concurrency ?? this.state?.config.concurrency ?? 8;
    if (!Number.isSafeInteger(concurrency) || concurrency < 1) {
      throw new ConfigError('"concurrency" must be a positive integer task limit');
    }
    return concurrency;
  }

  private assetObject(sourceDir: string, abs: string, rel: string): SourceObject {
    return {
      path: abs,
      relPath: rel,
      url: "",
      kind: "asset",
      meta: {},
      raw: undefined, // filled lazily by deploy task building
      ext: extOf(rel),
    };
  }

  // -------------------------------------------------------------------------
  // Deploy (step 8)
  // -------------------------------------------------------------------------

  private async deploy() {
    const st = this.state!;
    const configuredPublicDir = st.config.public_dir ?? "public";
    const rootDir = path.resolve(this.rootDir);
    const publicDir = path.resolve(rootDir, configuredPublicDir);
    const rootReal = await realpath(rootDir);
    const relativePublicDir = path.relative(rootDir, publicDir);
    if (
      relativePublicDir === "" ||
      relativePublicDir === ".." ||
      relativePublicDir.startsWith(`..${path.sep}`) ||
      path.isAbsolute(relativePublicDir)
    ) {
      throw new ConfigError(
        `public_dir "${configuredPublicDir}" resolves to "${publicDir}", outside the project root or the project root itself. ` +
          `Set public_dir in ngwg.yaml to a dedicated subdirectory such as "public", then rerun \`ngwg build\`.`,
      );
    }

    // Lexical containment is not sufficient when a parent directory is a
    // symlink. Resolve the output path, or its nearest existing ancestor, so
    // rimraf cannot follow a project-local symlink into an external directory.
    let existingAncestor = publicDir;
    while (true) {
      try {
        const realAncestor = await realpath(existingAncestor);
        const relativeAncestor = path.relative(rootReal, realAncestor);
        if (
          relativeAncestor === ".." ||
          relativeAncestor.startsWith(`..${path.sep}`) ||
          path.isAbsolute(relativeAncestor)
        ) {
          throw new ConfigError(
            `public_dir "${configuredPublicDir}" resolves through a symlink outside the project root. ` +
              `Set public_dir in ngwg.yaml to a dedicated directory without external symlink parents, then rerun \`ngwg build\`.`,
          );
        }
        break;
      } catch (error) {
        if (error instanceof ConfigError) throw error;
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        const parent = path.dirname(existingAncestor);
        if (parent === existingAncestor) throw error;
        existingAncestor = parent;
      }
    }

    // fill asset bytes (kept out of parse step so watch reloads stay cheap)
    for (const obj of st.sources.values()) {
      if (obj.kind === "asset" && !obj.raw) {
        obj.raw = await readBytes(obj.path);
      }
    }

    const transaction = await beginOutputTransaction(publicDir);
    try {
      const tasks = buildRenderTasks(
        st.data,
        st.theme,
        [...st.sources.values()].filter((s) => s.kind === "asset"),
        transaction.stagingDir,
        this.helperMap,
      );
      const pluginTasks = (st.data.extra?.deployTasks ?? []) as Array<Record<string, any>>;
      for (const supplied of pluginTasks) {
        if (!supplied || typeof supplied.url !== "string" || !supplied.url.trim() || supplied.url.includes("\\")) {
          throw new Error("plugin deploy task requires a non-empty URL using forward slashes");
        }
        if (supplied.copy && supplied.template) throw new Error(`plugin deploy task "${supplied.url}" cannot contain both template and copy payloads`);
        const outPath = safeJoin(transaction.stagingDir, supplied.url);
        tasks.push({ outPath, template: supplied.template, templateExt: supplied.templateExt, context: supplied.context, copy: supplied.copy });
      }
      // deployment language: user config wins over the $NGWG_LANG environment
      // variable; absent both, the deployer falls back to the theme's own
      // default_language. Normalized to lang_REGION ("zh_CN").
      const rawLanguage = st.config.language ?? process.env.NGWG_LANG;
      const language = normalizeLanguage(rawLanguage) || undefined;
      if (language) this.log.info(`language: ${language}`);
      const env: DeployEnv = {
        rootDir: this.rootDir,
        publicDir: transaction.stagingDir,
        theme: st.theme,
        helpers: this.helperMap,
        site: st.data,
        language,
        concurrency: this.taskConcurrency(),
      };

      // Preparation reserves outputs without adding routes or recursively
      // dispatching variants. All declarations precede the first write.
      const deployers = st.plugins.deployers;
      const withIndex = deployers.map((d, i) => ({ d, i }));
      const order = [...withIndex.filter((e) => !e.d.unit.fallback), ...withIndex.filter((e) => e.d.unit.fallback)];
      const initialClaims: RenderTask[][] = deployers.map(() => []);
      for (const task of tasks) {
        const kind: "page" | "asset" = task.copy ? "asset" : "page";
        const ext = path.extname(task.outPath).toLowerCase();
        const idx = order.find(({ d }) => deployerClaims(d.unit, kind, ext, task.templateExt));
        if (idx !== undefined) initialClaims[idx.i].push(task);
      }
      const additionalOutputs: string[] = [];
      for (let i = 0; i < deployers.length; i++) {
        const unit = deployers[i].unit;
        if (!unit.prepareOutputs) continue;
        const ctx = this.pluginContexts.get(deployers[i].plugin) ?? this.systemContext();
        const extra = await unit.prepareOutputs(ctx, env, initialClaims[i]);
        if (!Array.isArray(extra)) throw new Error(`deployer "${unit.name}" prepareOutputs must return an array`);
        for (const url of extra) {
          if (typeof url !== "string" || !url.trim() || url.includes("\\")) {
            throw new Error(`deployer "${unit.name}" declared an invalid output URL`);
          }
          additionalOutputs.push(safeJoin(transaction.stagingDir, url));
        }
      }
      const taskPaths = new Set<string>();
      for (const output of [...tasks.map((task) => task.outPath), ...additionalOutputs].sort()) {
        let parent = output;
        while (parent !== transaction.stagingDir && parent !== path.dirname(parent)) {
          if (taskPaths.has(parent)) throw new Error(`output path collision: ${path.relative(transaction.stagingDir, output)} is claimed by multiple render tasks`);
          parent = path.dirname(parent);
        }
        taskPaths.add(output);
      }

      // Partition tasks among deployer units in claim order (user config →
      // theme required → must-load fallback, flattened per-plugin unit order):
      // regular units match by declared types/extensions, and page tasks may be
      // further narrowed by the layout's source suffix (templateExtensions);
      // fallback units get whatever nobody claimed, after every regular unit had
      // its chance.
      const claimed: RenderTask[][] = deployers.map(() => []);
      const orphans: RenderTask[] = [];
      for (const task of tasks) {
        const kind: "page" | "asset" = task.copy ? "asset" : "page";
        const ext = path.extname(task.outPath).toLowerCase();
        const idx = order.find(({ d }) => deployerClaims(d.unit, kind, ext, task.templateExt));
        if (idx === undefined) orphans.push(task);
        else claimed[idx.i].push(task);
      }
      if (orphans.length > 0) {
        const sample = orphans[0];
        const covered = deployers
          .map((d) => `${d.unit.name} (${[...(d.unit.types ?? []), ...(d.unit.extensions ?? []), ...(d.unit.templateExtensions ?? [])].join(", ")})`)
          .join("; ");
        const msg =
          `${orphans.length} render task(s) match no deployer, e.g. "${path.relative(transaction.stagingDir, sample.outPath)}" ` +
          `(kind: ${sample.copy ? "asset" : "page"}). Deployers loaded: ${covered || "none"}. ` +
          `Install a plugin providing ngwg-deployer-v1 that covers them, or extend the match of an existing deployer.`;
        this.log.error(msg);
        throw new Error(msg);
      }

      for (let i = 0; i < deployers.length; i++) {
        const d = deployers[i];
        const ctx = this.pluginContexts.get(d.plugin) ?? this.systemContext();
        this.log.debug(`deploy ${claimed[i].length} task(s) via deployer "${d.unit.name}"`);
        await d.unit.deploy(ctx, env, claimed[i]);
      }

      // helper plugins may generate extra artifacts into public/ (sitemap,
      // rss, …) once the pages are in place — protocol subset, fully optional
      for (const helper of st.plugins.helpers) {
        if (!helper.unit.afterDeploy) continue;
        this.log.debug(`afterDeploy via helper "${helper.unit.name}"`);
        const hctx = this.pluginContexts.get(helper.plugin) ?? this.systemContext();
        await helper.unit.afterDeploy(hctx, env);
      }
      await transaction.publish();
      this.log.info(`deployed ${tasks.length} file(s) → ${publicDir}`);
    } catch (error) {
      await transaction.abort();
      throw error;
    }
  }
}
