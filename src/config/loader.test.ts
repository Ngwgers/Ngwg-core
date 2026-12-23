import { describe, expect, test } from "bun:test";
import { mergePluginDeclarations, validateUserConfig } from "./loader.ts";
import type { UserConfig } from "../types.ts";

describe("theme optional plugin sources", () => {
  test("an explicitly enabled optional plugin inherits its theme source", () => {
    const config = {
      title: "test",
      theme: "sample",
      plugins: { seo: {} },
    } as UserConfig;
    const theme = { plugins: { optional: { seo: "https://example.test/seo.git" } } };

    expect(validateUserConfig(config, "ngwg.yaml")).toEqual([]);
    expect(mergePluginDeclarations(config, theme)).toEqual({
      seo: { url: "https://example.test/seo.git", option: undefined },
    });
  });

  test("a URL-less declaration without a theme or default source fails during resolution", () => {
    const config = { title: "test", theme: "sample", plugins: { seo: {} } } as UserConfig;
    expect(() => mergePluginDeclarations(config)).toThrow(/plugins\.seo\.url/);
  });
});
