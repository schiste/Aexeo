// @vitest-environment jsdom
import { act } from "react";
import { expect, it, vi } from "vitest";
import { EntityLegitimacy } from "../src/admin/EntityLegitimacy.js";
import { isObject, parseJson } from "../src/json.js";
import { mount } from "./admin-dom.js";

function reply(data: unknown) {
  return Response.json({ data });
}

function findings(message: string) {
  return reply({
    totals: { routes: 0, findings: 1, warnings: 1, errors: 0, documentsIndexed: 0 },
    layerBreakdown: [], routes: [], findings: [],
    sitewideFindings: [{
      rule_id: "FACTS001", severity: "warning", suggestion: null, path: "", line: 0, column: 0,
      scope: "sitewide", message, layers: { primary: "entity_legitimacy", secondaries: [] },
    }],
  });
}

function presence(entityName: string) {
  return reply({ state: "empty", entityName, results: [], generatedAt: null, ageMinutes: null });
}

async function click(label: string) {
  const button = Array.from(document.querySelectorAll("button")).find(el => el.textContent === label);
  if (!button || button.disabled) throw new Error(`Unavailable button: ${label}. ${document.body.textContent}`);
  await act(async () => button.click());
}

it.each(["success", "late presence", "edit during readback", "readback failure", "save failure"])(
  "keeps the manifest editor while updating dependent reads after save (%s)", async scenario => {
    let saved = false;
    let settle: () => void = () => undefined;
    let pending: AbortSignal | null | undefined;
    const requests: string[] = [];
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      const route = url.split("/").at(-1);
      const body = parseJson(String(init.body));
      const kind = isObject(body) && typeof body.kind === "string" ? body.kind : null;
      const request = kind ? `${route}:${kind}` : route;
      requests.push(String(request));
      switch (request) {
        case "data":
          if (saved && scenario === "readback failure") return new Response(null, { status: 503 });
          return findings(saved ? "Updated finding" : "Original finding");
        case "presence:data":
          if (!saved && scenario === "late presence") {
            pending = init.signal;
            return new Promise<Response>(resolve => { settle = () => resolve(presence("Original business")); });
          }
          return presence(saved ? "Updated business" : "Original business");
        case "facts:data":
          if (saved && scenario === "readback failure") return new Response(null, { status: 503 });
          if (saved && scenario === "edit during readback") {
            return new Promise<Response>(resolve => {
              settle = () => resolve(reply({ present: true, manifest: { version: 1, name: "After" } }));
            });
          }
          return reply({ present: true, manifest: { version: 1, name: saved ? "After" : "Before" } });
        case "facts:validate":
          return reply({
            validation: {
              valid: true, errors: [], warnings: [], organization_present: true,
              product_count: 0, preferred_term_count: 0, forbidden_term_count: 0,
            },
            assessment: {
              score: 100, score_ceiling: 100, pages_analyzed: 0, pages_with_schema: 0,
              structured_truth_source: "manifest", mismatches: [],
            },
          });
        case "facts:save":
          if (scenario === "save failure") return new Response(null, { status: 400 });
          saved = true;
          return reply({ saved });
        default: throw new Error("Unexpected request");
      }
    });
    const root = await mount(<EntityLegitimacy />);
    const field = root.querySelector("textarea");
    expect(field?.value).toContain("Before");
    expect(root.textContent).toContain("Original finding");
    await click("Validate");
    await click("Save");
    expect(root.querySelector("textarea")).toBe(field);
    expect(requests).not.toContain("presence:refresh");
    expect(requests).not.toContain("refresh");
    if (scenario === "save failure") {
      expect(root.textContent).toContain("Save failed");
      expect(root.textContent).toContain("Original finding");
      expect(requests.filter(r => r === "presence:data")).toHaveLength(1);
      return;
    }
    if (scenario === "edit during readback") {
      if (!field) throw new Error("Missing editor");
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(field, "next draft");
        field.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await act(async () => settle());
    }
    if (scenario === "late presence") {
      expect(pending?.aborted).toBe(true);
      await act(async () => settle());
    }
    expect(root.textContent).not.toContain("Original finding");
    expect(root.textContent).not.toContain("Original business");
    expect(root.textContent).toContain("Updated business");
    for (const route of ["facts:data", "data", "presence:data"]) {
      expect(requests.filter(r => r === route)).toHaveLength(2);
    }
    if (scenario === "readback failure") {
      expect(root.textContent).toContain("Failed to load manifest state");
      expect(field?.value).toContain("Before");
    } else {
      expect(root.textContent).toContain("Updated finding");
      expect(field?.value).toContain(scenario === "edit during readback" ? "next draft" : "After");
    }
  },
);
