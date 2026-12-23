import { describe, expect, test } from "bun:test";
import * as path from "node:path";
import { safeJoin } from "./theme.ts";

describe("theme output paths", () => {
  test("safeJoin keeps nested files under publicDir", () => {
    expect(safeJoin("/site/public", "assets/style.css")).toBe(path.resolve("/site/public/assets/style.css"));
  });

  test("safeJoin rejects parent traversal", () => {
    expect(() => safeJoin("/site/public", "../secret.txt")).toThrow(/outside public dir/);
    expect(() => safeJoin("/site/public", "nested/../../secret.txt")).toThrow(/outside public dir/);
  });
});
