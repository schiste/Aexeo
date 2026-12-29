import { describe, expect, it, vi } from "vitest";
import { pages } from "../src/admin.js";
import { AdminBoundary } from "../src/admin/AdminBoundary.js";

describe("admin render failures", () => {
  it("isolates every public page without invoking the page during registration", () => {
    expect(Object.keys(pages)).toEqual([
      "/retrievability", "/citability", "/absorbability", "/entity-legitimacy",
      "/accessibility", "/findings", "/facts",
    ]);
    for (const Page of Object.values(pages)) {
      expect(Page().type).toBe(AdminBoundary);
    }
  });

  it("shows a retry and reports only the safe area identifier", () => {
    const report = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const panel = new AdminBoundary({ area: "page", children: "private draft" });
      expect(panel.render()).toBe("private draft");
      const error = new Error("private diagnostic");
      panel.state = AdminBoundary.getDerivedStateFromError(error);
      panel.componentDidCatch(error);
      expect(report.mock.calls).toEqual([["aexeo.admin_render_failed", { area: "page" }]]);
      const fallback = JSON.stringify(panel.render());
      expect(fallback).toContain('"role":"alert"');
      expect(fallback).toContain("Retry");
      expect(fallback).not.toContain("private");
      const reset = vi.spyOn(panel, "setState").mockImplementation(() => undefined);
      panel.retry();
      expect(reset).toHaveBeenCalledWith({ failed: false });
    } finally {
      report.mockRestore();
    }
  });
});
