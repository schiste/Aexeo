import * as React from "react";
import { expect, it, vi } from "vitest";
import { PillarView } from "../src/admin/PillarView.js";

vi.mock("../src/admin/use-resource.js", () => ({
  useResource: () => ({
    state: {
      status: "ready", notice: null,
      data: {
        routes: [],
        layerBreakdown: ["retrievability", "citability", "absorbability", "entity_legitimacy"]
          .map(layer => ({ layer, total: 0, errors: 0, warnings: 0 })),
        findings: [
          { route: "/a", severity: "error", layers: { primary: "accessibility", secondaries: [] } },
          { route: "/b", severity: "warning", layers: { primary: "citability", secondaries: ["accessibility"] } },
          { route: "/legacy", severity: "error" },
        ],
        sitewideFindings: [
          { severity: "warning", layers: { primary: "accessibility", secondaries: [] } },
        ],
      },
    },
  }),
}));

function renderedText(node: React.ReactNode): string {
  return React.Children.toArray(node).map(child =>
    React.isValidElement<{ children?: React.ReactNode }>(child) ? renderedText(child.props.children) : String(child),
  ).join("");
}

it("counts primary route and sitewide accessibility findings when the wire only has four buckets", () => {
  const text = renderedText(PillarView({ layer: "accessibility" }));
  expect(text).toContain("2 findings — 1 errors, 1 warnings.");
  expect(text).not.toContain("No findings on this layer.");
});
