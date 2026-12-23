import { expect, test } from "bun:test";
import { deployTarget } from "./target";

test("a deploy with no configured host or URL stops with the name of what is missing", () => {
  const url = "https://app.example.test";
  expect(() => deployTarget({ OMP_DEPLOY_URL: url })).toThrow(
    "OMP_DEPLOY_HOST is not set",
  );
  expect(() =>
    deployTarget({ OMP_DEPLOY_HOST: "  ", OMP_DEPLOY_URL: url }),
  ).toThrow("OMP_DEPLOY_HOST is not set");
  expect(() => deployTarget({ OMP_DEPLOY_HOST: "box" })).toThrow(
    "OMP_DEPLOY_URL is not set",
  );
});

test("the public URL loses a trailing slash, so no request goes to //sw.js", () => {
  expect(
    deployTarget({
      OMP_DEPLOY_HOST: " box ",
      OMP_DEPLOY_URL: "https://app.example.test/",
    }),
  ).toEqual({ host: "box", publicUrl: "https://app.example.test" });
});
