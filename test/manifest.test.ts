import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import manifest from "../src/manifest.js";

it("the manifest names the version of the package", () => {
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  expect(manifest.version).toBe(pkg.version);
});
