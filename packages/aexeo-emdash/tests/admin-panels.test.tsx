import * as React from "react";
import { expect, it, vi } from "vitest";
import { AdminBoundary } from "../src/admin/AdminBoundary.js";
import { EntityLegitimacy } from "../src/admin/EntityLegitimacy.js";
import { EntityPresence } from "../src/admin/EntityPresence.js";
import { Facts } from "../src/admin/Facts.js";
import { Findings } from "../src/admin/Findings.js";
import { RevisionReviews } from "../src/admin/RevisionReviews.js";

vi.mock("../src/admin/use-resource.js", () => ({
  useResource: () => ({
    state: {
      status: "ready", notice: null,
      data: { routes: [], findings: [], sitewideFindings: [], totals: { documentsIndexed: 0 } },
    },
  }),
}));

function protectedPanels(node: React.ReactNode): unknown[] {
  return React.Children.toArray(node).flatMap(child => {
    if (!React.isValidElement<{ children?: React.ReactNode; extraSlot?: React.ReactNode }>(child)) return [];
    const { children, extraSlot } = child.props;
    if (child.type === AdminBoundary && React.isValidElement(children)) return [children.type];
    return [...protectedPanels(children), ...protectedPanels(extraSlot)];
  });
}

it("isolates independent panels without replacing their parent pages on retry", () => {
  expect(protectedPanels(EntityLegitimacy())).toEqual([Facts, EntityPresence]);
  expect(protectedPanels(Findings())).toEqual([RevisionReviews]);
});
