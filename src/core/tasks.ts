// Step 8 preparation: turn SiteData + Theme into a flat list of RenderTasks.
// The deployer plugin is responsible for turning these tasks into files under
// public/ — Core owns the *what* (pages, urls, layout mapping), the deployer
// owns the *how* (template engine, writing).

import * as path from "node:path";
import type { RenderTask, SiteData, SourceObject, ThemeObject } from "../types.ts";
import { safeJoin, themeLayoutExt, themeLayoutMap } from "./theme.ts";

export function slugify(s: string): string {
  return (
    s
      .trim()
      .toLowerCase()
      .replace(/[^\p{L}\p{N}]+/gu, "-")
      .replace(/^-+|-+$/g, "") || "untitled"
  );
}

function outPath(publicDir: string, url: string): string {
  return safeJoin(publicDir, path.join(url.replace(/^\//, ""), "index.html"));
}

/**
 * Root render context for a page task.
 *
 * `theme` is the merged theme config (theme.yaml + declaration options + the
 * user's `theme.<name>` overrides) — themes read their own settings from it
 * (`theme.profile.name`, `theme.banner.title`, …) without Core knowing any of
 * those keys. `config` is kept as an alias of the site data for older themes.
 */
export function pageContext(
  site: SiteData,
  page: any,
  helpers: Record<string, any>,
  themeConfig: Record<string, any> = {},
): Record<string, any> {
  return { site, page, h: helpers, config: site, theme: themeConfig };
}

export function buildRenderTasks(
  site: SiteData,
  theme: ThemeObject,
  sourceAssets: SourceObject[],
  publicDir: string,
  helpers: Record<string, any>,
): RenderTask[] {
  const tasks: RenderTask[] = [];
  const claimed = new Set<string>();
  const generated = new Set<string>();
  const addTask = (task: RenderTask) => {
    // explicit posts/pages win over generated pages (index pagination,
    // archive/tag/category listings) when they target the same URL
    if (claimed.has(task.outPath)) return;
    claimed.add(task.outPath);
    tasks.push(task);
  };
  const layouts = themeLayoutMap(theme);
  const perPage = Math.max(1, theme.config.per_page ?? 10);

  // page task: carries the layout's source extension so deployers can be
  // dispatched by suffix (an .ejs layout → the EJS deployer, …)
  const pageTask = (url: string, templateName: string, context: Record<string, any>): RenderTask => ({
    outPath: outPath(publicDir, url),
    template: templateName,
    templateExt: themeLayoutExt(theme, templateName),
    context: { ...context, page: { ...context.page, url } },
  });

  // posts — including hidden ones: a hidden post keeps its own page (it must
  // stay reachable at its URL) but appears in no listing built from site.posts
  for (const post of [...site.posts, ...(site.hiddenPosts ?? [])]) {
    addTask(pageTask(post.url, post.meta.layout ?? layouts.post, pageContext(site, post, helpers, theme.config as Record<string, any>)));
  }

  // regular pages
  for (const page of site.pages) {
    addTask(pageTask(page.url, page.meta.layout ?? layouts.page, pageContext(site, page, helpers, theme.config as Record<string, any>)));
  }

  // 404 — themes opt in by shipping the layout (default name "404"); the file
  // is written as public/404.html, not a directory, so hosts that look for
  // /404.html find it. It is deliberately not part of site.pages: sitemaps and
  // feeds must not advertise the error page.
  if (theme.layouts[layouts.notFound]) {
    addTask({
      outPath: safeJoin(publicDir, "404.html"),
      template: layouts.notFound,
      templateExt: themeLayoutExt(theme, layouts.notFound),
      context: pageContext(
        site,
        { url: "/404.html", kind: "page", meta: { title: "404", noindex: true } },
        helpers,
        theme.config as Record<string, any>,
      ),
    });
  }

  // index with pagination: /, /page/2/, ... (page 1 yields to an explicit
  // source page that claimed "/")
  const pageCount = Math.max(1, Math.ceil(site.posts.length / perPage));
  for (let n = 1; n <= pageCount; n++) {
    const slice = site.posts.slice((n - 1) * perPage, n * perPage);
    const pageNum = n;
    // next = older posts, prev = newer posts
    const prev = n > 1 ? (n - 1 === 1 ? "/" : `/page/${n - 1}/`) : null;
    const next = n < pageCount ? `/page/${n + 1}/` : null;
    addTask(
      pageTask(
        n === 1 ? "/" : `/page/${n}/`,
        layouts.index,
        pageContext(
          { ...site, posts: slice },
          { posts: slice, pagination: { current: pageNum, total: pageCount, prev, next } },
          helpers,
          theme.config as Record<string, any>,
        ),
      ),
    );
  }

  // archives: /archives/ (group URLs were already computed by buildSiteData)
  const groups = site.archives;
  addTask(pageTask("/archives/", layouts.archive, pageContext({ ...site, archives: groups }, { archives: groups }, helpers, theme.config as Record<string, any>)));

  // tag pages: /tags/<slug>/ (raw UTF-8 slug — matches template hrefs)
  for (const [tag, posts] of Object.entries(site.tags)) {
    const task = pageTask(`/tags/${slugify(tag)}/`, layouts.tag, pageContext(site, { tag, posts }, helpers, theme.config as Record<string, any>));
    if (generated.has(task.outPath)) {
      throw new Error(
        `tag slug collision: "${tag}" maps to an output already claimed by another tag. Rename one tag in source frontmatter, then rerun \`ngwg build\`.`,
      );
    }
    generated.add(task.outPath);
    addTask(task);
  }

  // category pages: /categories/<slug>/
  for (const [cat, posts] of Object.entries(site.categories)) {
    const task = pageTask(`/categories/${slugify(cat)}/`, layouts.category, pageContext(site, { category: cat, posts }, helpers, theme.config as Record<string, any>));
    if (generated.has(task.outPath)) {
      throw new Error(
        `category slug collision: "${cat}" maps to an output already claimed by another category. Rename one category in source frontmatter, then rerun \`ngwg build\`.`,
      );
    }
    generated.add(task.outPath);
    addTask(task);
  }

  // theme assets
  for (const asset of theme.assets) {
    tasks.push({
      outPath: safeJoin(publicDir, asset.relPath),
      copy: { content: asset.content },
    });
  }

  // source assets (any non-parsed file, e.g. images, robots.txt, extra css).
  // Objects with a url (e.g. images a parser extracted into a unified
  // location) deploy there; plain assets mirror the source tree.
  const derivedAssetContent = new Map<string, Uint8Array>();
  for (const asset of sourceAssets) {
    const output = safeJoin(publicDir, asset.url || asset.relPath);
    const content = asset.raw ?? new Uint8Array();
    const previous = derivedAssetContent.get(output);
    if (previous && previous.length === content.length && previous.every((byte, index) => byte === content[index])) {
      continue;
    }
    if (asset.url && !previous) derivedAssetContent.set(output, content);
    tasks.push({
      outPath: output,
      copy: { content },
    });
  }

  const outputs = new Set<string>();
  for (const task of tasks) {
    if (outputs.has(task.outPath)) {
      throw new Error(
        `output path collision: "${path.relative(publicDir, task.outPath)}" is claimed by multiple render tasks. ` +
          `Check theme assets and source files for the conflicting path, rename one, then rerun \`ngwg build\`.`,
      );
    }
    outputs.add(task.outPath);
  }

  return tasks;
}
