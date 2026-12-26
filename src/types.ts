// Ngwg-core — shared domain types.
// These types describe the data that flows through the build pipeline:
// source files -> SourceObject -> SiteData -> RenderTask -> public/ output.

/** 
 * Single file inside the user's source directory.
 * 
 * converted by parser plugin.
 *  */
export interface SourceObject {
  /** absolute path of the source file */
  path: string;
  /** path relative to the source directory */
  relPath: string;
  /** site URL this object is published at, e.g. "/posts/hello/" ("" for assets) */
  url: string;
  /** posts live in source/_posts (or frontmatter date), everything else is a page */
  kind: "post" | "page" | "asset";
  /** frontmatter / metadata produced by the parser */
  meta: Record<string, any>;
  /** raw text body (markdown source) when applicable */
  body?: string;
  /** rendered HTML body when the parser produces one */
  html?: string;
  /**
   * rendered HTML of the part before the `<!-- more -->` marker 
   * (the excerpt/foreword) shown on listing pages.
   * Absent when the post has no marker (themes fall back to an auto-generated plain excerpt).
   */
  excerptHtml?: string;
  /** binary payload for asset files that are copied verbatim */
  raw?: Uint8Array;
  /** lowercase extension including the dot, e.g. ".md" */
  ext: string;
}

export interface ThemeObject {
  config: ThemeConfig;
  /** absolute path of the theme root */
  root: string;
  /** layout templates, name -> template source (from layout/*.html) */
  layouts: Record<string, string>;
  /** layout name -> lowercase source extension (".ejs"); "" when the file has none */
  layoutExts: Record<string, string>;
  /** partial templates (from partial/*.html) */
  partials: Record<string, string>;
  /** partial name -> lowercase source extension (".ejs"); "" when the file has none */
  partialExts: Record<string, string>;
  /**
   * theme i18n translations (from i18n/<lang>.yaml)
   * 
   * keyed by the normalized language tag (lang_REGION, e.g. "zh_CN").
   * 
   * Values are the YAML documents as parsed (nested maps of strings). Empty when the theme ships none.
   */
  i18n: Record<string, Record<string, any>>;
  /** static assets shipped with the theme (from assets/**) */
  assets: { relPath: string; content: Uint8Array }[];
}

export interface ArchiveGroup {
  name: string;
  url: string;
  posts: SourceObject[];
}

/** Everything produced by the data-processing step (pipeline step 7). */
export interface SiteData {
  title: string;
  description: string;
  baseurl: string;
  /**
   * all posts, pinned first (`pinned: true`) then date descending
   * (frontmatter `hidden: true` excluded)
   */
  posts: SourceObject[];
  /**
   * hidden posts (`hidden: true`): still deployed and reachable at their URL
   * via their own page task, but absent from every listing (index, tags,
   * categories, archives) and from RSS/sitemap
   */
  hiddenPosts: SourceObject[];
  /** all non-post pages */
  pages: SourceObject[];
  /** tag name -> posts */
  tags: Record<string, SourceObject[]>;
  /** category name -> posts */
  categories: Record<string, SourceObject[]>;
  /** archive groups (by year by default) */
  archives: ArchiveGroup[];
  /** extra data contributed by helper plugins via buildData() */
  extra: Record<string, any>;
}

export interface RenderTask {
  /** absolute path of the output file inside public/ */
  outPath: string;
  /** render a named theme layout with `context` */
  template?: string;
  /**
   * lowercase extension of the layout source this task was built from
   * (e.g. ".ejs"); "" when the theme file carries no extension. Deployers
   * declaring `templateExtensions` are matched against it.
   */
  templateExt?: string;
  context?: Record<string, any>;
  /** or copy binary content verbatim (theme/source assets) */
  copy?: { content: Uint8Array };
}

/** A plugin supplied task uses a URL relative to the public root. */
export interface PluginRenderTask extends Omit<RenderTask, "outPath"> {
  url: string;
}

/** Environment handed to a deployer plugin once per deploy run. */
export interface DeployEnv {
  rootDir: string;
  publicDir: string;
  theme: ThemeObject;
  /** helper functions exposed by ngwg-helper-v1 plugins */
  helpers: Record<string, (...args: any[]) => any>;
  site: SiteData;
  /** maximum number of concurrent asynchronous tasks available to a deployer */
  concurrency: number;
  /**
   * deployment language, normalized to lang_REGION ("zh_CN") — taken from
   * `language` in ngwg.yaml or the $NGWG_LANG environment variable;
   * undefined when the user set neither (the deployer then falls back to the
   * theme's default_language)
   */
  language?: string;
}

// ---------------------------------------------------------------------------
// User & theme configuration (parsed from YAML)
// ---------------------------------------------------------------------------

export interface UserConfig {
  title: string;
  description?: string;
  baseurl?: string;
  /** site origin for absolute URLs (RSS, sitemap, canonical), e.g. "https://example.com" */
  url?: string;
  /**
   * theme name (resolved from bundled themes) or a filesystem path — or a
   * map with exactly one such key whose value overrides the theme's own
   * config, so users can tweak a theme without editing it:
   *
   *   theme:
   *     pacific:
   *       per_page: 5
   *       layouts:
   *         post: post
   */
  theme: string | Record<string, Record<string, any>>;
  /**
   * theme sources: name → repo URL (or { url, options }). Remote themes must
   * be installed into `<root>/.ngwg/themes/<name>` by the CLI before use;
   * `options` are deep-merged onto theme config whenever that theme is selected.
   */
  themes?: Record<string, string | ThemeDeclaration>;
  source_dir?: string;
  public_dir?: string;
  /** plugin key -> URL/path — or a declaration object with options/security */
  plugins?: Record<string, string | PluginDeclaration>;
  /**
   * per-plugin settings visible to all plugins (`plugin.<name>.<key>`); the
   * allowCustomEvent trust switch lives in `plugins.<key>.security` instead —
   * a allowCustomEvent here is a validation error. Keep secrets out of this
   * section (it is readable by every plugin via ctx.config).
   */
  plugin?: Record<string, Record<string, any>>;
  /**
   * deployment language for i18n-aware themes ("zh-CN", "zh_CN.UTF-8" and
   * friends are all accepted and normalized to lang_REGION). Overrides
   * nothing else; $NGWG_LANG is used when this is absent.
   */
  language?: string;
  /** dev server port */
  dev_port?: number;
  /**
   * dev server throttling in KB/s (a 10 KB file takes ~1s at 10) to test
   * weak-network reachability; 0 or negative disables it (default)
   */
  dev_speed?: number;
  /** shared maximum number of concurrent parse and deploy tasks (default 8) */
  concurrency?: number;
}

/**
 * A theme declaration in `themes.<name>`: where to fetch the theme from and
 * optional config overrides applied when the theme is selected.
 */
export interface ThemeDeclaration {
  url: string;
  options?: Record<string, any>;
}

/**
 * A plugin declaration with options: `plugins.<name>` in ngwg.yaml may be a
 * plain URL string or an object of this shape.
 */
export interface PluginDeclaration {
  /**
   * where to fetch/load the plugin from (same semantics as the string form).
   * Optional at runtime for plugins with an injected default source
   * (files/feature): a url-less declaration falls back to that source.
   */
  url?: string;
  /**
   * options for the plugin. Top-level keys are public candidates (shareable
   * with other opted-in plugins, as far as the plugin declares them public);
   * `private.<key>` holds secrets (API keys, …) that only the plugin itself
   * can read. Exposure is gated by the plugin implementing ngwg-option-v1.
   */
  option?: Record<string, any>;
  /**
   * security switches for this plugin (keyed by declaration key). The only
   * switch today is `allowCustomEvent: true`, which lets the plugin inject
   * custom events into the main workflow (the injectAfter trust gate).
   */
  security?: { allowCustomEvent?: boolean };
}

/**
 * Option exposure for plugins implementing ngwg-option-v1. Absent on the
 * context when the plugin does not implement the protocol — configuration
 * is then never handed to the plugin.
 */
export interface PluginOptions {
  /** the plugin's own options: `option.*` plus its `option.private.*` flattened in */
  self: Record<string, any>;
  /**
   * other plugins' public options keyed by their manifest name — only
   * populated when the reading plugin declared `readShared: true`
   */
  shared: Record<string, Record<string, any>>;
}

export interface ThemeConfig {
  name: string;
  version?: string;
  /** Optional Ngwg Core compatibility range (e.g. ">=0.3.0 <0.4.0"). */
  engines?: { ngwg?: string; [engine: string]: unknown };
  description?: string;
  /** layout name overrides: page kind -> layout file base name */
  layouts?: Record<string, string>;
  /** plugins a theme requires to work; name -> URL */
  plugins?: {
    required?: Record<string, string>;
    /** nice-to-have plugins; never fetched automatically */
    optional?: Record<string, string>;
    /** plugin directories shipped inside the theme; declaration order is load order */
    embedded?: Record<string, string | { path: string; policy?: "required" | "preferred" | "disabled" }>;
  };
  /** posts per page on index listing (default 10) */
  per_page?: number;
  /**
   * language used when the user set neither `language` nor $NGWG_LANG —
   * must match an i18n/<lang>.yaml file name of this theme
   */
  default_language?: string;
  /** User preference order for theme-supported optional plugins. */
  preferred_plugins?: string[];
}

// ---------------------------------------------------------------------------
// Plugin protocol types — see src/plugin/protocol.ts for runtime validation.
// ---------------------------------------------------------------------------

export interface PluginContext {
  coreVersion: string;
  /** project root (the directory containing ngwg.yaml) */
  rootDir: string;
  /**
   * projected user config: every `plugins.<key>.option` surface is stripped
   * (options flow only through ctx.options, gated by ngwg-option-v1) so a
   * plugin can never read another plugin's options — including option.private
   * secrets — here. The `plugin.<name>` settings section remains visible;
   * keep secrets out of it. Everything else (title, baseurl, theme, …) is
   * the full user config.
   */
  config: UserConfig;
  /** Merged theme configuration (theme.yaml, declaration options, and selector overrides). */
  theme: ThemeConfig | undefined;
  /** Final normalized build language, including the theme default fallback. */
  language: string | undefined;
  /** Translation table selected for the final build language. */
  translations: Record<string, any>;
  trusted: boolean;
  log: {
    info: (msg: string) => void;
    warn: (msg: string) => void;
    error: (msg: string) => void;
    debug: (msg: string) => void;
  };
  /** read-only view over every helper registered by helper plugins */
  helpers: Record<string, (...args: any[]) => any>;
  /** YAML utilities provided by Core (Bun's built-in YAML parser) */
  yaml: {
    parse(text: string): any;
  };
  /**
   * path relative to the configured source directory (posix separators) —
   * the canonical way a parser derives SourceObject.relPath from the
   * absolute filePath it receives
   */
  relPath(filePath: string): string;
  /**
   * options exposure (ngwg-option-v1). Only present when the plugin module
   * implements the protocol; otherwise configuration is never handed over.
   */
  options?: PluginOptions;
  events: {
    /** listen to a workflow event (built-in steps or injected custom events) */
    on(name: string, handler: (payload: any) => void | Promise<void>): void;
    /**
     * emit a plugin-local event; runs registered handlers. Canonical
     * pipeline step names are rejected — only the pipeline emits those.
     */
    emit(name: string, payload?: any): Promise<void>;
    /**
     * inject a custom event into the main workflow after a built-in step.
     * Throws unless the plugin is trusted via
     * `plugins.<key>.security.allowCustomEvent: true`, and rejects event
     * names reserved by the pipeline.
     */
    injectAfter(afterStep: string, evt: { name: string; payload?: any }): Promise<void>;
  };
}
