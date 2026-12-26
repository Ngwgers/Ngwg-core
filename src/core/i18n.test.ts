import { expect, test } from "bun:test";
import { resolveThemeTranslations } from "./i18n.ts";

const translations = {
  en_US: { types: { page: "Page", post: "Post" }, label: "English" },
  zh_CN: { types: { page: "页面", post: "文章" }, label: "中文" },
};

test("theme translations resolve bare and regional language tags like the deployer", () => {
  expect(resolveThemeTranslations(translations, "zh", "en_US")).toEqual({
    language: "zh_CN",
    translations: { types: { page: "页面", post: "文章" }, label: "中文" },
  });
  expect(resolveThemeTranslations(translations, "zh-TW", "en_US").language).toBe("zh_CN");
  expect(resolveThemeTranslations(translations, "fr_FR", "en_US")).toEqual({
    language: "en_US",
    translations: { types: { page: "Page", post: "Post" }, label: "English" },
  });
});
