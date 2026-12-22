import { expect, test } from "bun:test";
import { checkNgwgCompatibility } from "./compatibility.ts";

test("Ngwg compatibility accepts the supported range forms", () => {
  for (const range of ["*", "0.3.0", "^0.3.0", "~0.3.0", ">=0.3.0 <0.4.0", "<0.2.0 || >=0.3.0"]) {
    expect(checkNgwgCompatibility({ ngwg: range }).compatible).toBe(true);
  }
  expect(checkNgwgCompatibility({ ngwg: "^0.2.0" }).compatible).toBe(false);
  expect(checkNgwgCompatibility({ ngwg: ">=0.4.0" }).compatible).toBe(false);
});

test("missing compatibility declarations are distinguishable from invalid ranges", () => {
  expect(checkNgwgCompatibility(undefined)).toEqual({ declared: false, compatible: true });
  expect(checkNgwgCompatibility({ node: ">=20.0.0" }).declared).toBe(false);
  expect(checkNgwgCompatibility({ ngwg: "next" })).toMatchObject({
    declared: true,
    compatible: false,
    error: expect.stringContaining("unsupported Ngwg version range"),
  });
  expect(checkNgwgCompatibility({ ngwg: 3 })).toMatchObject({ declared: true, compatible: false });
});
