import { expect, it } from "vitest";
import { compileSuppressions } from "../src/suppressions.js";
import type { Finding } from "../src/types.js";

const finding: Finding = {
  path: "/", severity: "error", rule_id: "one", scope: "page", message: "one", suggestion: null, column: 1, line: 1,
};

it.each([
  ["/a/*", "/a/", true], ["/a/*", "/a/x/y", false], ["/a/**", "/a/x/y", true],
  ["/a/**", "/a/\n", false], ["/a/*", "/a/\n", true], ["***?", "x/y", true],
  ["?", "/", false], ["?", "😀", false], ["??", "😀", true],
  ["/a[.+]?$", "/a[.+]x$", true], ["/abc", "/abcd", false], ["", "", true],
  ["*a".repeat(90) + "x", "a".repeat(200), false],
] as const)("matches %s on %s", (routePattern, route, hidden) => {
  const filter = compileSuppressions([{ routePattern, ruleIds: ["one"] }]);
  expect(filter.apply({ route }, [finding])).toHaveLength(hidden ? 0 : 1);
});

it("checks shared selectors once per bucket and preserves order and missing context", () => {
  let reads = 0;
  const context = { get route() { reads++; return "/blog/topic"; }, collection: "posts", status: "draft" };
  const filter = compileSuppressions([
    { routePattern: "/blog/**", statuses: ["draft"], ruleIds: ["one"] },
    { collections: ["posts"], ruleIds: ["two"] },
  ]);
  const rows = Array.from({ length: 1_000 }, (_, i) => ({ ...finding, rule_id: i % 2 ? "two" : "one" }));
  const keep = { ...finding, rule_id: "three" };
  expect(filter.apply(context, [...rows, keep, keep])).toEqual([keep, keep]);
  expect(reads).toBe(1);
  expect(filter.apply({ route: "*" }, rows)).toEqual(rows);
});
