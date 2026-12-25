// Pipeline step 7 — data processing. Turns a bag of SourceObjects into a
// structured SiteData: sorted posts, tag/category indexes, archive groups and
// prev/next links. Helper plugins can contribute extra data via buildData().

import type { HelperUnitV1 } from "../plugin/protocol.ts";
import type { LoadedUnit } from "../plugin/loader.ts";
import type { PluginContext, SiteData, SourceObject, UserConfig } from "../types.ts";
import { slugify } from "./tasks.ts";

export function parseDate(v: any): Date | null {
  if (v instanceof Date) return v;
  if (typeof v === "number") return new Date(v);
  if (typeof v === "string" && v.trim()) {
    const d = new Date(v);
    if (!isNaN(d.getTime())) return d;
  }
  return null;
}

export function postDate(post: SourceObject): Date {
  return parseDate(post.meta.date) ?? post.meta._fileDate ?? new Date(0);
}

function toStringArray(v: any): string[] {
  if (v === undefined || v === null) return [];
  if (Array.isArray(v)) return v.map(String).filter((s) => s.trim());
  return String(v)
    .split(/[,，]/)
    .map((s) => s.trim())
    .filter(Boolean);
}

export async function buildSiteData(
  config: UserConfig,
  sources: Map<string, SourceObject>,
  helperPlugins: LoadedUnit<HelperUnitV1>[],
  contexts: Map<string, PluginContext>,
  options: { includeDrafts?: boolean } = {},
): Promise<SiteData> {
  const all = [...sources.values()];
  // pinned posts (`pinned: true`) lead every listing; within a group the
  // usual newest-first date order applies. Prev/next follow this same order,
  // matching the Astro Firefly reference.
  const allPosts = all
    .filter((s) => s.kind === "post")
    .sort((a, b) => {
      const ap = a.meta.pinned === true ? 1 : 0;
      const bp = b.meta.pinned === true ? 1 : 0;
      if (ap !== bp) return bp - ap;
      return postDate(b).getTime() - postDate(a).getTime();
    });
  const includeDrafts = options.includeDrafts === true;
  const publishablePosts = allPosts.filter((post) => {
    if (includeDrafts) return true;
    if (post.meta.draft === true) return false;
    if (post.meta.publish_at === undefined || post.meta.publish_at === null || post.meta.publish_at === "") return true;
    const publishAt = new Date(post.meta.publish_at).getTime();
    return Number.isFinite(publishAt) && publishAt <= Date.now();
  });
  // hidden posts (frontmatter `hidden: true`) stay deployed and reachable at
  // their URL, but every listing (index, tags, categories, archives, RSS,
  // sitemap) is built from the visible list only — their tags/categories are
  // neither created nor counted
  const posts = publishablePosts.filter((p) => !p.meta.hidden);
  const hiddenPosts = publishablePosts.filter((p) => p.meta.hidden);

  // prev (newer) / next (older) links; posts are sorted newest-first.
  // Computed over the visible list so hidden posts never appear as neighbors.
  posts.forEach((post, i) => {
    post.meta._prev = i > 0 ? posts[i - 1] : null;
    post.meta._next = i < posts.length - 1 ? posts[i + 1] : null;
  });

  const pages = all.filter((s) => {
    if (s.kind !== "page" || includeDrafts) return s.kind === "page";
    if (s.meta.draft === true) return false;
    if (s.meta.publish_at === undefined || s.meta.publish_at === null || s.meta.publish_at === "") return true;
    const publishAt = new Date(s.meta.publish_at).getTime();
    return Number.isFinite(publishAt) && publishAt <= Date.now();
  });

  const tags: Record<string, SourceObject[]> = Object.create(null);
  const categories: Record<string, SourceObject[]> = Object.create(null);
  for (const post of posts) {
    for (const tag of toStringArray(post.meta.tags)) {
      (tags[tag] ??= []).push(post);
    }
    for (const cat of toStringArray(post.meta.categories ?? post.meta.category)) {
      (categories[cat] ??= []).push(post);
    }
  }

  // archive groups by year
  const byYear = new Map<number, SourceObject[]>();
  for (const post of posts) {
    const year = postDate(post).getFullYear();
    (byYear.get(year) ?? byYear.set(year, []).get(year)!).push(post);
  }
  const archives = [...byYear.entries()]
    .sort((a, b) => b[0] - a[0])
    .map(([year, groupPosts]) => ({
      name: String(year),
      url: `/archives/#${slugify(String(year))}`,
      posts: groupPosts,
    }));

  const data: SiteData = {
    title: config.title,
    description: config.description ?? "",
    baseurl: config.baseurl ?? "/",
    posts,
    hiddenPosts,
    pages,
    tags,
    categories,
    archives,
    extra: {},
  };

  for (const helper of helperPlugins) {
    if (!helper.unit.beginBuild) continue;
    const ctx = contexts.get(helper.plugin);
    try {
      await helper.unit.beginBuild(ctx!);
    } catch (e) {
      throw new Error(`helper plugin "${helper.unit.name}" beginBuild() failed: ${(e as Error).message}`);
    }
  }

  for (const helper of helperPlugins) {
    if (!helper.unit.buildData) continue;
    const ctx = contexts.get(helper.plugin);
    try {
      const extra = await helper.unit.buildData(ctx!, data, posts);
      if (extra && typeof extra === "object") {
        const { deployTasks, ...publicData } = extra;
        if (deployTasks !== undefined) {
          if (!Array.isArray(deployTasks)) throw new Error("deployTasks must be an array");
          (data.extra.deployTasks ??= []).push(...deployTasks);
        }
        Object.assign(data.extra, publicData);
      }
    } catch (e) {
      throw new Error(`helper plugin "${helper.unit.name}" buildData() failed: ${(e as Error).message}`);
    }
  }

  return data;
}
