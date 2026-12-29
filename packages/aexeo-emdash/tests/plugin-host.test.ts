import {
  createPluginRuntimeTestHost,
  type PluginRuntimeTestHost,
} from "@emdash-cms/plugin-test";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  adaptContentItem,
  adaptContentItemWithContext,
  contentItemToEmdashDocument,
  type ContentUrlApi,
  type CustomBlockMappings,
  type EmdashContentItem,
} from "../src/adapter.js";
import { LAYERS_ORDERED } from "../src/types.js";
import { buildAllowedHosts, buildCapabilities, capabilities } from "../src/plugin.js";
import { aexeoPlugin } from "../src/index.js";

let host: PluginRuntimeTestHost | undefined;

afterEach(async () => {
  await host?.dispose();
  host = undefined;
});

/**
 * Minimal single-paragraph Portable Text value. The adapter only recognizes
 * a body when it looks like a real rich-text array (`_type: "block"` with
 * typed spans), so the fixture must supply one — a bare `title` string is
 * deliberately not enough to populate `document.body`.
 */
function body(text: string): Array<Record<string, unknown>> {
  return [
    {
      _type: "block",
      _key: `block-${text}`,
      children: [{ _type: "span", _key: `span-${text}`, text, marks: [] }],
    },
  ];
}

describe("plugin configuration", () => {
  it("passes the opt-in revision capability through JSON host configuration", () => {
    expect(JSON.parse(JSON.stringify(aexeoPlugin({ revisionAudits: true }).options))).toMatchObject({ revisionAudits: true });
    expect(aexeoPlugin().options).not.toHaveProperty("revisionAudits");
    expect(aexeoPlugin({ revisionAudits: true }).capabilities).toContain("content:revisions:read");
    expect(aexeoPlugin().capabilities).not.toContain("content:revisions:read");
  });
  it("exposes and copies evidence sources through the public plugin descriptor", () => {
    const evidenceSources = { study: "source snapshot" };
    const plugin = aexeoPlugin({ contentPreset: { name: "article", evidenceSources } });
    evidenceSources.study = "changed";
    expect(JSON.parse(JSON.stringify(plugin.options)).contentPreset.evidenceSources).toEqual({ study: "source snapshot" });
  });
});

describe("EmDash content adaptation", () => {
  it("does not claim slug or ID fallback is an observed title", () => {
    const item: EmdashContentItem = { id: "id", type: "posts", slug: "slug", status: "draft", locale: "en", data: {} };
    const fallback = adaptContentItem(item).document;
    expect(fallback.title).toBe("slug");
    expect(fallback.observed_metadata_fields).not.toContain("title");
    const idFallback = adaptContentItem({ ...item, slug: "" }).document;
    expect(idFallback.observed_metadata_fields).not.toContain("title");
    const malformed = adaptContentItem({ ...item, data: { title: 42 } }).document;
    expect(malformed.observed_metadata_fields).not.toContain("title");
    const seo = adaptContentItem({ ...item, seo: { title: "SEO title" } }).document;
    expect(seo.observed_metadata_fields).toContain("title");
    const actual = adaptContentItem({ ...item, data: { title: "Actual" } }).document;
    expect(actual.title).toBe("Actual");
    expect(actual.observed_metadata_fields).toContain("title");
    const blank = adaptContentItem({ ...item, data: { title: "" } }).document;
    expect(blank.title).toBe("");
    expect(blank.observed_metadata_fields).toContain("title");
  });
  it("preserves body capabilities when only source keys are malformed", () => {
    const item: EmdashContentItem = { id: "a", type: "posts", slug: "a", status: "draft", locale: "en", data: { content: [{
      _type: "block", _key: 42, style: "normal", children: [{ _type: "span", _key: false, text: "Readable prose", marks: ["ref"] }],
      markDefs: [{ _key: "ref", _type: "link", href: "/source" }],
    }] } };
    const adapted = adaptContentItem(item);
    expect(adapted.document.body?.[0]?.children[0]?.text).toBe("Readable prose");
    expect(adapted.document.body_capabilities).toBeUndefined();
    expect(adapted.document.body?.[0]?._key).toBeUndefined();
    expect(adapted.document.body?.[0]?.children[0]?._key).toBeUndefined();
    expect(adapted.meta.bodySourcePaths).toBeUndefined();
    expect(adapted.meta.bodySourceSpanPaths).toBeUndefined();
    expect((item.data.content as Array<Record<string, unknown>>)[0]?._key).toBe(42);
  });
  it("preserves prose capabilities when only link annotations are malformed", () => {
    const item: EmdashContentItem = { id: "a", type: "posts", slug: "a", status: "draft", locale: "en", data: {} };
    for (const block of [
      { _type: "block", style: "normal", children: [{ _type: "span", text: "Readable prose", marks: ["ref"] }], markDefs: [{ _key: "ref", _type: "link", href: 12 }] },
      { _type: "block", style: "normal", children: [{ _type: "span", text: "Readable prose", marks: null }], markDefs: [] },
      { _type: "block", style: "normal", children: [{ _type: "span", text: "Readable prose", marks: [] }], markDefs: null },
    ]) {
      const doc = contentItemToEmdashDocument({ ...item, data: { content: [block] } });
      expect(doc.body?.[0]?.children[0]?.text).toBe("Readable prose");
      expect(doc.body_capabilities).toEqual(["text", "headings", "paragraphs"]);
    }
  });
  it("withholds only link coverage for ambiguous or unsupported used annotations", () => {
    const item: EmdashContentItem = { id: "a", type: "posts", slug: "a", status: "draft", locale: "en", data: {} };
    const project = (marks: string[], markDefs: Array<Record<string, unknown>>) => contentItemToEmdashDocument({ ...item, data: {
      content: [{ _type: "block", children: [{ _type: "span", text: "Readable prose", marks }], markDefs }],
    } });
    for (const document of [
      project(["ref"], [{ _key: "ref", _type: "internalLink", target: "/article" }]),
      project(["missing"], []),
      project(["strong"], [{ _key: "strong", _type: "link", href: "/ambiguous" }]),
      project(["ref"], [{ _key: "ref", _type: "link", href: "/first" }, { _key: "ref", _type: "link", href: "/second" }]),
    ]) {
      expect(document.body?.[0]?.children[0]?.text).toBe("Readable prose");
      expect(document.body_capabilities).toEqual(["text", "headings", "paragraphs"]);
    }
    expect(project(["strong", "ref"], [{ _key: "ref", _type: "link", href: "/known" }]).body_capabilities).toBeUndefined();
    expect(project([], [{ _key: "unused", _type: "internalLink", target: "/unused" }]).body_capabilities).toBeUndefined();
  });
  it("records source paths for unchanged blocks across fields and nested custom content", () => {
    const before = body("Before");
    const after = body("After");
    const item: EmdashContentItem = { id: "a", type: "posts", slug: "a", status: "draft", locale: "en", data: {
      intro: before, sections: [{ _type: "panel", _key: "p", rich: after, title: "Generated" }],
    } };
    const mapped = adaptContentItem(item, { contentFields: ["intro", "sections"], blockMappings: { panel: [{ kind: "heading", field: "title" }, { kind: "richText", field: "rich" }] } });
    expect(mapped.meta.bodySourcePaths).toEqual([["data", "intro", 0], null, ["data", "sections", 0, "rich", 0]]);
    const shared = body("Shared")[0];
    const ambiguous = adaptContentItem({ ...item, data: { intro: [shared], sections: [shared] } }, { contentFields: ["intro", "sections"] });
    expect(ambiguous.meta.bodySourcePaths).toBeUndefined();
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    expect(adaptContentItem({ ...item, data: { intro: before, cyclic } }, { contentFields: ["intro"] }).meta.bodySourcePaths).toBeUndefined();
    expect(adaptContentItem({ ...item, data: { intro: before, oversized: new Array(50_001).fill(null) } }, { contentFields: ["intro"] }).meta.bodySourcePaths).toBeUndefined();
  });
  it("applies the same bounded traversal to original blocks and preserved inline spans", () => {
    const item: EmdashContentItem = { id: "a", type: "posts", slug: "a", status: "draft", locale: "en", data: {} };
    const content = [...body("First"), { _type: "block", children: [
      { _type: "span", text: "Next", marks: [] }, { _type: "badge", label: "Badge" },
    ] }];
    const paths = (extra: unknown) => adaptContentItem({ ...item, data: { content, extra } },
      { contentFields: ["content"], blockMappings: { badge: { inline: [] } } }).meta;
    let nested: object = {};
    for (let i = 0; i < 62; i++) nested = { nested };
    const atLimit = paths(nested);
    expect(atLimit.bodySourcePaths).toEqual([["data", "content", 0], null]);
    expect(atLimit.bodySourceSpanPaths).toEqual([null, [["data", "content", 1, "children", 0, "text"]]]);
    for (const extra of [{ nested }, new Array(50_001).fill(null)]) {
      const oversized = paths(extra);
      expect(oversized.bodySourcePaths).toBeUndefined();
      expect(oversized.bodySourceSpanPaths).toBeUndefined();
    }
  });
  it("does not traverse unrelated data to calculate discarded source paths", () => {
    const visited = vi.fn(() => "unrelated");
    const item: EmdashContentItem = { id: "a", type: "posts", slug: "a", status: "draft", locale: "en", data: {
      body: body("Text"), extra: { get nested() { return visited(); } },
    } };
    const direct = contentItemToEmdashDocument(item);
    expect(visited).not.toHaveBeenCalled();
    const adapted = adaptContentItem(item);
    expect(adapted.document).toEqual(direct);
    expect(adapted.meta.bodySourcePaths).toEqual([["data", "body", 0]]);
    expect(visited).toHaveBeenCalledOnce();
  });
  it("distinguishes an absent body from an explicitly empty one without hiding another rich text field", () => {
    const item: EmdashContentItem = { id: "a", type: "posts", slug: "a", status: "draft", locale: "en", data: {} };
    expect(contentItemToEmdashDocument(item).body).toBeUndefined();
    expect(contentItemToEmdashDocument({ ...item, data: { body: "plain text" } }).body_capabilities).toEqual(["text"]);
    expect(contentItemToEmdashDocument({ ...item, data: { body: [] } }).body).toEqual([]);
    const whitespace = contentItemToEmdashDocument({ ...item, data: { body: "  " } });
    expect(whitespace.body?.[0]?.children[0]?.text).toBe("  ");
    expect(whitespace.body_capabilities).toEqual(["text"]);
    expect(contentItemToEmdashDocument({ ...item, data: { body: [], content: body("actual text") } }).body?.[0]?.children[0]?.text).toBe("actual text");
    const multiField = contentItemToEmdashDocument({ ...item, data: { introduction: body("intro"), sections: [{ _type: "faq", _key: "f", _version: 1 }] } });
    expect(multiField.body_capabilities).toEqual([]);
    const selected = adaptContentItem({ ...item, data: { introduction: body("intro"), sections: body("section") } }, { contentFields: ["introduction", "sections"] }).document;
    expect(selected.body_capabilities).toBeUndefined();
    expect(selected.body?.map((block) => block.children[0]?.text)).toEqual(["intro", "section"]);
    expect(adaptContentItem(item, { contentFields: ["missing"] }).document.body).toBeUndefined();
    expect(adaptContentItem({ ...item, data: { introduction: body("intro"), sections: 42 } }, { contentFields: ["introduction", "sections"] }).document.body_capabilities).toEqual([]);
  });

  it("preserves whitespace in observed plain-text fields", () => {
    const item: EmdashContentItem = { id: "a", type: "posts", slug: "a", status: "draft", locale: "en", data: { body: "  Start\nEnd  " } };
    const direct = contentItemToEmdashDocument(item);
    expect(direct.body?.[0]?.children[0]?.text).toBe("  Start\nEnd  ");
    expect(direct.body_capabilities).toEqual(["text"]);
    const selected = adaptContentItem({ ...item, data: { intro: "  Start\nEnd  " } }, { contentFields: ["intro"] }).document;
    expect(selected.body?.[0]?.children[0]?.text).toBe("  Start\nEnd  ");
    expect(selected.body_capabilities).toEqual(["text"]);
    const whitespace = adaptContentItem({ ...item, data: { intro: "  " } }, { contentFields: ["intro"] }).document;
    expect(whitespace.body?.[0]?.children[0]?.text).toBe("  ");
    expect(whitespace.body_capabilities).toEqual(["text"]);
  });

  it("withholds automatic coverage when another conventional body field is unrecognized", () => {
    const item: EmdashContentItem = { id: "a", type: "posts", slug: "a", status: "draft", locale: "en", data: {} };
    for (const field of ["body", "content", "blocks"]) {
      const document = contentItemToEmdashDocument({ ...item, data: { introduction: body("Preserved"), [field]: { opaque: "other content" } } });
      expect(document.body?.map((entry) => entry.children[0]?.text)).toEqual(["Preserved"]);
      expect(document.body_capabilities).toEqual([]);
    }
    const mixed = contentItemToEmdashDocument({ ...item, data: { body: { opaque: true }, content: body("Preserved") } });
    expect(mixed.body?.[0]?.children[0]?.text).toBe("Preserved");
    expect(mixed.body_capabilities).toEqual([]);
    for (const empty of [null, [], "", "  "]) {
      expect(contentItemToEmdashDocument({ ...item, data: { body: empty, content: body("Preserved") } }).body_capabilities).toBeUndefined();
    }
    expect(adaptContentItem({ ...item, data: { body: { opaque: true }, content: body("Preserved") } }, { contentFields: ["content"] }).document.body_capabilities).toBeUndefined();
  });

  it("marks absent selected fields incomplete while preserving observed empty fields", () => {
    const item: EmdashContentItem = { id: "a", type: "posts", slug: "a", status: "published", locale: "en", data: { introduction: body("Before"), conclusion: body("After") } };
    const options = { contentFields: ["introduction", "sections", "conclusion"] };
    const missing = adaptContentItem(item, options).document;
    expect(missing.body?.map((entry) => entry.children[0]?.text)).toEqual(["Before", "After"]);
    expect(missing.body_capabilities).toEqual([]);
    const empty = adaptContentItem({ ...item, data: { ...item.data, sections: null } }, options).document;
    expect(empty.body_capabilities).toBeUndefined();
    expect(empty.body?.map((entry) => entry.children[0]?.text)).toEqual(["Before", "After"]);
    expect(adaptContentItem({ ...item, data: { sections: null } }, { contentFields: ["sections"] }).document.body).toEqual([]);
    expect(adaptContentItem({ ...item, data: {} }, { contentFields: ["sections"] }).document.body).toBeUndefined();
  });

  it("projects only explicitly mapped metadata and preserves unavailable fields", () => {
    const item: EmdashContentItem = { id: "a", type: "posts", slug: "a", status: "draft", locale: "en",
      data: { review: { date: "2024-02-28" }, empty: null, ignored: "private" } };
    const fields = { last_reviewed: { source: "data", path: ["review", "date"] }, absent: "empty", missing: "not_loaded", title: "ignored" } as const;
    const result = adaptContentItem(item, { metadataFields: fields }).document;
    expect(result.meta).toEqual({ last_reviewed: "2024-02-28" });
    expect(result.unavailable_metadata_fields).toEqual(["missing"]);
    expect(result.title).toBe("a");
    expect(JSON.stringify(result)).not.toContain("private");
    expect(JSON.parse(JSON.stringify(aexeoPlugin({ metadataFieldsByCollection: { posts: fields } }).options)).metadataFieldsByCollection.posts).toEqual(fields);
    const invalid = adaptContentItem(item, { metadataFields: { date: { source: "data", path: [] } } }).document;
    expect(invalid.unavailable_metadata_fields).toEqual(["date"]);
  });

  it("projects host-declared title fallbacks without treating unknown data as missing", () => {
    const item: EmdashContentItem = { id: "a", type: "terms", slug: "label", status: "draft", locale: "en", data: { seo_title: "", term: "Glossary term" } };
    const options = { titleFields: ["seo_title", "term"] };
    expect(adaptContentItem(item, options).document).toMatchObject({ title: "Glossary term", observed_metadata_fields: ["title", "lang"] });
    expect(adaptContentItem({ ...item, data: { seo_title: "SEO title" } }, options).document.title).toBe("SEO title");
    const unknown = adaptContentItem({ ...item, data: { term: "Glossary term" } }, options).document;
    expect(unknown.title).toBe("label");
    expect(unknown.observed_metadata_fields).not.toContain("title");
    const absent = adaptContentItem({ ...item, data: { seo_title: null, term: "" } }, options).document;
    expect(absent.title).toBe("");
    expect(absent.observed_metadata_fields).toContain("title");
    expect(JSON.parse(JSON.stringify(aexeoPlugin({ titleFieldsByCollection: { terms: options.titleFields } }).options)).titleFieldsByCollection.terms).toEqual(options.titleFields);
  });

  it("projects explicit ordered description fields and distinguishes unknown mappings", () => {
    const item: EmdashContentItem = { id: "a", type: "posts", slug: "a", status: "draft", locale: "en", data: { seo_description: "SEO copy", excerpt: "Excerpt" } };
    const options = { descriptionFields: ["seo_description", "excerpt"] };
    expect(adaptContentItem(item, options).document).toMatchObject({ description: "SEO copy", description_source_observed: true });
    expect(adaptContentItem({ ...item, data: { seo_description: "", excerpt: "Excerpt" } }, options).document).toMatchObject({ description: "Excerpt", description_source_observed: true });
    const absent = adaptContentItem({ ...item, data: { seo_description: null, excerpt: null } }, options).document;
    expect(absent.description).toBeUndefined();
    expect(absent.description_source_observed).toBe(true);
    const unobserved = adaptContentItem({ ...item, data: { excerpt: "Fallback" } }, options).document;
    expect(unobserved.description).toBeUndefined();
    expect(unobserved.description_source_observed).toBe(false);
    expect(adaptContentItem({ ...item, data: { seo_description: "Selected" } }, options).document).toMatchObject({ description: "Selected", description_source_observed: true });
    expect(adaptContentItem({ ...item, data: { seo_description: null } }, options).document.description_source_observed).toBe(false);
    expect(adaptContentItem({ ...item, data: { seo_description: undefined, excerpt: "Fallback" } }, options).document.description_source_observed).toBe(false);
    expect(adaptContentItem(item).document.description_source_observed).toBe(false);
    expect(adaptContentItem({ ...item, data: { seo_description: 42 } }, options).document.description_source_observed).toBe(false);
    expect(JSON.parse(JSON.stringify(aexeoPlugin({ descriptionFieldsByCollection: { posts: options.descriptionFields } }).options)).descriptionFieldsByCollection.posts).toEqual(options.descriptionFields);
  });

  it("projects explicit nested data and SEO paths without assuming unavailable fields", () => {
    const item: EmdashContentItem = { id: "a", type: "posts", slug: "a", status: "draft", locale: "en", seo: { description: "Native SEO" }, data: { page_data: { seo: { description: "Nested" } }, excerpt: "Fallback" } };
    const options = { descriptionFields: [{ source: "data", path: ["page_data", "seo", "description"] }, { source: "seo", path: ["description"] }, "excerpt"] as const };
    expect(adaptContentItem(item, options).document).toMatchObject({ description: "Nested", description_source_observed: true });
    expect(adaptContentItem({ ...item, data: { page_data: null, excerpt: "Fallback" } }, options).document).toMatchObject({ description: "Native SEO", description_source_observed: true });
    expect(adaptContentItem({ ...item, seo: { description: null }, data: { page_data: { seo: { description: "" } }, excerpt: "Fallback" } }, options).document).toMatchObject({ description: "Fallback", description_source_observed: true });
    expect(adaptContentItem({ ...item, data: { excerpt: "Fallback" } }, options).document).toMatchObject({ description_source_observed: false });
    expect(adaptContentItem({ ...item, data: { page_data: { seo: { description: 3 } }, excerpt: "Fallback" } }, options).document).toMatchObject({ description_source_observed: false });
    const inherited = Object.create({ description: "Inherited" }) as Record<string, unknown>;
    expect(adaptContentItem({ ...item, data: { page_data: { seo: inherited } } }, options).document.description_source_observed).toBe(false);
    expect(JSON.parse(JSON.stringify(aexeoPlugin({ descriptionFieldsByCollection: { posts: options.descriptionFields } }).options)).descriptionFieldsByCollection.posts).toEqual(options.descriptionFields);
  });

  it("maps unchanged spans through inline projection and rejects ambiguous aliases", () => {
    const before = { _type: "span", text: "Before ", marks: [] };
    const after = { _type: "span", text: "after", marks: [] };
    const item: EmdashContentItem = { id: "a", type: "posts", slug: "a", status: "published", locale: "en", data: {
      content: [{ _type: "block", children: [before, { _type: "badge", label: "Badge" }, after] }],
    } };
    const mapped = adaptContentItem(item, { blockMappings: { badge: { inline: [{ kind: "text", field: "label" }] } } });
    expect(mapped.meta.bodySourcePaths).toBeUndefined();
    expect(mapped.meta.bodySourceSpanPaths).toEqual([[
      ["data", "content", 0, "children", 0, "text"], null, ["data", "content", 0, "children", 2, "text"],
    ]]);
    const ignored = adaptContentItem(item, { blockMappings: { badge: { inline: [] } } });
    expect(ignored.meta.bodySourceSpanPaths).toEqual([[
      ["data", "content", 0, "children", 0, "text"], ["data", "content", 0, "children", 2, "text"],
    ]]);
    const ambiguous = adaptContentItem({ ...item, data: { ...item.data, alias: after } }, { blockMappings: { badge: { inline: [] } } });
    expect(ambiguous.meta.bodySourceSpanPaths).toBeUndefined();
    const cycle: Record<string, unknown> = {}; cycle.self = cycle;
    expect(adaptContentItem({ ...item, data: { ...item.data, cycle } }, { blockMappings: { badge: { inline: [] } } }).meta.bodySourceSpanPaths).toBeUndefined();
  });

  it("preserves mixed Portable Text and marks unmapped components unverified", () => {
    const item: EmdashContentItem = { id: "a", type: "posts", slug: "a", status: "published", locale: "en", data: {
      content: [...body("Before"), { _type: "askYourAi", _key: "ai", prompt: "Question" }, ...body("After")],
    } };
    const unknown = contentItemToEmdashDocument(item);
    expect(unknown.body_capabilities).toEqual([]);
    expect(unknown.body?.map((block) => block.children[0]?.text)).toEqual(["Before", "Question", "After"]);
    const ignored = contentItemToEmdashDocument(item, { askYourAi: [] });
    expect(ignored.body_capabilities).toBeUndefined();
    expect(ignored.body?.map((block) => block.children[0]?.text)).toEqual(["Before", "After"]);
    const mapped = contentItemToEmdashDocument(item, { askYourAi: [{ kind: "paragraph", field: "prompt" }] });
    expect(mapped.body_capabilities).toBeUndefined();
    expect(mapped.body?.map((block) => block.children[0]?.text)).toEqual(["Before", "Question", "After"]);
  });

  it("requires custom block mappings to be own properties", () => {
    const item: EmdashContentItem = { id: "a", type: "posts", slug: "a", status: "published", locale: "en", data: {
      content: [...body("Before"), { _type: "card", _key: "c", text: "Visible" }, ...body("After")],
    } };
    const inherited = Object.create({ card: [] }) as CustomBlockMappings;
    const unknown = contentItemToEmdashDocument(item, inherited);
    expect(unknown.body_capabilities).toEqual([]);
    expect(unknown.body?.map((block) => block.children[0]?.text)).toEqual(["Before", "Visible", "After"]);
    const own = Object.assign(inherited, { card: [] });
    expect(contentItemToEmdashDocument(item, own).body_capabilities).toBeUndefined();
    expect(contentItemToEmdashDocument(item, own).body?.map((block) => block.children[0]?.text)).toEqual(["Before", "After"]);
    const special = { ...item, data: { content: [...body("Before"), { _type: "__proto__", _key: "p", text: "Visible" }] } };
    const jsonMapping = JSON.parse('{"__proto__":[]}') as CustomBlockMappings;
    expect(contentItemToEmdashDocument(special, jsonMapping).body_capabilities).toBeUndefined();
    expect(contentItemToEmdashDocument(special, jsonMapping).body?.map((block) => block.children[0]?.text)).toEqual(["Before"]);
  });

  it("intersects declared component capabilities across mixed and nested content", () => {
    const item: EmdashContentItem = { id: "a", type: "posts", slug: "a", status: "published", locale: "en", data: {
      content: [...body("Before"), { _type: "card", _key: "c", text: "Card" }, { _type: "badge", _key: "b", text: "Badge" }, ...body("After")],
    } };
    const mappings = {
      card: { fields: [{ kind: "paragraph" as const, field: "text" }], capabilities: ["text" as const, "paragraphs" as const] },
      badge: { fields: [{ kind: "paragraph" as const, field: "text" }], capabilities: ["text" as const, "headings" as const] },
    };
    const doc = contentItemToEmdashDocument(item, mappings);
    expect(doc.body?.map((block) => block.children[0]?.text)).toEqual(["Before", "Card", "Badge", "After"]);
    expect(doc.body_capabilities).toEqual(["text"]);
    const nested = { ...item, data: { blocks: [{ _type: "section", _key: "s", body: item.data.content }] } };
    const nestedDoc = contentItemToEmdashDocument(nested, { ...mappings, section: [{ kind: "richText", field: "body" }] });
    expect(nestedDoc.body_capabilities).toEqual(["text"]);
    const missing = contentItemToEmdashDocument(item, { ...mappings, card: { fields: [{ kind: "paragraph", field: "absent" }], capabilities: ["text"] } });
    expect(missing.body_capabilities).toEqual([]);
    const invalid = contentItemToEmdashDocument(item, { ...mappings, card: { fields: [], capabilities: ["text", "text"] } });
    expect(invalid.body_capabilities).toEqual([]);
    const ignoredPartially = contentItemToEmdashDocument(item, { ...mappings, card: { fields: [], capabilities: ["headings"] } });
    expect(ignoredPartially.body_capabilities).toEqual(["headings"]);
    expect(JSON.parse(JSON.stringify(aexeoPlugin({ blockMappings: mappings }).options)).blockMappings).toEqual(mappings);
  });

  it("keeps text around unknown inline components without claiming complete coverage", () => {
    const partial = { _type: "block", _key: "p", children: [
      { _type: "span", text: "Before ", marks: [] },
      { _type: "inlineWidget", text: "untrusted" },
      { _type: "inlineWidget", payload: "opaque" },
      { _type: "span", text: "after", marks: [] },
    ] };
    const item: EmdashContentItem = { id: "a", type: "posts", slug: "a", status: "published", locale: "en", data: { content: [partial] } };
    const document = contentItemToEmdashDocument(item);
    expect(document.body?.[0]?.children.map((child) => child.text)).toEqual(["Before ", "after"]);
    expect(document.body_capabilities).toEqual([]);
    expect(partial.children).toHaveLength(4);
    const nested = { ...item, data: { blocks: [{ _type: "section", _key: "s", body: [partial] }] } };
    const nestedDocument = contentItemToEmdashDocument(nested, { section: [{ kind: "richText", field: "body" }] });
    expect(nestedDocument.body?.[0]?.children.map((child) => child.text)).toEqual(["Before ", "after"]);
    expect(nestedDocument.body_capabilities).toEqual([]);
  });

  it("maps inline text and links without changing surrounding block structure", () => {
    const item: EmdashContentItem = { id: "a", type: "posts", slug: "a", status: "published", locale: "en", data: { content: [
      { _type: "block", style: "h2", markDefs: [{ _key: "aexeo-inline-0", _type: "link", href: "/original" }, { _key: "aexeo-inline-1", _type: "link", href: "/existing" }], children: [
        { _type: "span", text: "Before ", marks: ["aexeo-inline-1"] },
        { _type: "badge", label: "Badge", linkText: "docs", href: "/docs" },
        { _type: "span", text: " after", marks: [] },
      ] },
    ] } };
    const mappings = { badge: { inline: [{ kind: "text" as const, field: "label" }, { kind: "link" as const, field: "linkText", hrefField: "href" }] } };
    const doc = contentItemToEmdashDocument(item, mappings);
    expect(doc.body_capabilities).toBeUndefined();
    expect(doc.body?.[0]?.style).toBe("h2");
    expect(doc.body?.[0]?.children.map((span) => span.text)).toEqual(["Before ", "Badge", "docs", " after"]);
    expect(doc.body?.[0]?.children[2]?.marks).toEqual(["aexeo-inline-2"]);
    expect(doc.body?.[0]?.markDefs?.[2]).toEqual({ _key: "aexeo-inline-2", _type: "link", href: "/docs" });
    expect(JSON.parse(JSON.stringify(aexeoPlugin({ blockMappings: mappings }).options)).blockMappings).toEqual(mappings);
    const partial = contentItemToEmdashDocument(item, { badge: { ...mappings.badge, capabilities: ["text"] } });
    expect(partial.body_capabilities).toEqual(["text"]);
    const ignored = contentItemToEmdashDocument(item, { badge: { inline: [] } });
    expect(ignored.body_capabilities).toBeUndefined();
    expect(ignored.body?.[0]?.children.map((span) => span.text)).toEqual(["Before ", " after"]);
    const invalid = contentItemToEmdashDocument(item, { badge: { inline: [{ kind: "link", field: "linkText", hrefField: "missing" }] } });
    expect(invalid.body_capabilities).toEqual([]);
    expect(invalid.body?.[0]?.children.map((span) => span.text)).toEqual(["Before ", " after"]);
  });

  it("preserves prose and withholds coverage for malformed Portable Text metadata", () => {
    const item: EmdashContentItem = { id: "a", type: "posts", slug: "a", status: "published", locale: "en", data: { content: [
      { _type: "block", _key: 42, style: "unsupported", listItem: "task", level: -1,
        markDefs: [{ _key: "bad", _type: "link", href: 12 }, null], children: [
          { _type: "span", text: "Before ", marks: ["ok", 3] },
          { _type: "span", text: "after", _key: false, marks: null },
        ] },
    ] } };
    const doc = contentItemToEmdashDocument(item);
    expect(doc.body?.[0]?.children.map((span) => span.text)).toEqual(["Before ", "after"]);
    expect(doc.body_capabilities).toEqual([]);
    expect(doc.body?.[0]).toMatchObject({ markDefs: [], children: [{ _type: "span", text: "Before " }, { _type: "span", text: "after" }] });
    expect(doc.body?.[0]?.style).toBeUndefined();
    expect(doc.body?.[0]?.listItem).toBeUndefined();
    expect(doc.body?.[0]?.level).toBeUndefined();
    expect(doc.body?.[0]?.children[0]?.marks).toBeUndefined();
    expect((item.data.content as Array<Record<string, unknown>>)[0]?.style).toBe("unsupported");
  });

  it("retains valid mixed content around malformed items without claiming coverage", () => {
    const item: EmdashContentItem = { id: "a", type: "posts", slug: "a", status: "published", locale: "en", data: {
      content: [...body("Before"), null, { _type: "block", children: "broken" }, { prompt: "untyped" }, ...body("After")],
    } };
    const document = contentItemToEmdashDocument(item);
    expect(document.body?.map((block) => block.children[0]?.text)).toEqual(["Before", "After"]);
    expect(document.body_capabilities).toEqual([]);
  });

  it("retains later selected fields after an unrecognized body field", () => {
    const item: EmdashContentItem = { id: "a", type: "posts", slug: "a", status: "published", locale: "en", data: {
      introduction: body("Before"), custom: { unsupported: true }, conclusion: body("After"),
    } };
    const document = adaptContentItem(item, { contentFields: ["introduction", "custom", "conclusion"] }).document;
    expect(document.body?.map((block) => block.children[0]?.text)).toEqual(["Before", "After"]);
    expect(document.body_capabilities).toEqual([]);
  });

  it("preserves nested mixed rich text and propagates incomplete coverage", () => {
    const nested = [...body("Before"), { _type: "notice", _key: "notice", text: "Middle" }, ...body("After")];
    const item: EmdashContentItem = { id: "a", type: "posts", slug: "a", status: "published", locale: "en", data: {
      blocks: [{ _type: "section", _key: "section", body: nested }],
    } };
    const mapping = { section: [{ kind: "richText" as const, field: "body" }] };
    const partial = contentItemToEmdashDocument(item, mapping);
    expect(partial.body?.map((block) => block.children[0]?.text)).toEqual(["Before", "Middle", "After"]);
    expect(partial.body?.[0]).toEqual(nested[0]);
    expect(partial.body?.[2]).toEqual(nested[2]);
    expect(partial.body_capabilities).toEqual([]);
    const complete = contentItemToEmdashDocument(item, { ...mapping, notice: [{ kind: "paragraph", field: "text" }] });
    expect(complete.body?.map((block) => block.children[0]?.text)).toEqual(["Before", "Middle", "After"]);
    expect(complete.body_capabilities).toBeUndefined();
    const ignored = contentItemToEmdashDocument(item, { ...mapping, notice: [] });
    expect(ignored.body?.map((block) => block.children[0]?.text)).toEqual(["Before", "After"]);
    expect(ignored.body_capabilities).toBeUndefined();
  });

  it("projects component-only arrays in body and nested rich text", () => {
    const components = [{ _type: "notice", _key: "n", text: "Notice" }, { _type: "callout", _key: "c", text: "Callout" }];
    const item: EmdashContentItem = { id: "a", type: "posts", slug: "a", status: "published", locale: "en", data: { content: components } };
    const mappings = { notice: [{ kind: "heading" as const, field: "text" }], callout: [{ kind: "paragraph" as const, field: "text" }] };
    const direct = contentItemToEmdashDocument(item, mappings);
    expect(direct.body?.map((block) => block.children[0]?.text)).toEqual(["Notice", "Callout"]);
    expect(direct.body?.[0]?.style).toBe("h2");
    expect(direct.body_capabilities).toBeUndefined();
    const nestedItem = { ...item, data: { blocks: [{ _type: "section", _key: "s", body: components }] } };
    const section = [{ kind: "richText" as const, field: "body" }];
    const nested = contentItemToEmdashDocument(nestedItem, { ...mappings, section });
    expect(nested.body?.map((block) => block.children[0]?.text)).toEqual(["Notice", "Callout"]);
    expect(nested.body_capabilities).toBeUndefined();
    const partial = contentItemToEmdashDocument(nestedItem, { notice: mappings.notice, section });
    expect(partial.body?.map((block) => block.children[0]?.text)).toEqual(["Notice", "Callout"]);
    expect(partial.body?.[0]?.style).toBe("h2");
    expect(partial.body_capabilities).toEqual([]);
  });

  it("bounds fallback extraction for deep, cyclic and oversized unknown components", () => {
    const cycle: Record<string, unknown> = { _type: "unknown", _key: "u", text: "Visible" };
    cycle.self = cycle;
    const item: EmdashContentItem = { id: "a", type: "posts", slug: "a", status: "published", locale: "en", data: { content: [cycle] } };
    const cyclic = contentItemToEmdashDocument(item);
    expect(cyclic.body?.[0]?.children[0]?.text).toBe("Visible");
    expect(cyclic.body_capabilities).toEqual([]);
    let deep: unknown = { text: "Too deep" };
    for (let index = 0; index < 10_000; index++) deep = { child: deep };
    const oversized = { _type: "unknown", _key: "u", text: "x".repeat(1_048_600), deep };
    const bounded = contentItemToEmdashDocument({ ...item, data: { content: [oversized] } });
    expect(bounded.body?.[0]?.children[0]?.text.length).toBe(1_048_576);
    expect(bounded.body_capabilities).toEqual([]);
    const unicode = contentItemToEmdashDocument({ ...item, data: { content: [{ _type: "unknown", _key: "u", text: "x".repeat(1_048_575) + "😀" }] } });
    expect(unicode.body?.[0]?.children[0]?.text.length).toBe(1_048_575);
    expect(unicode.body_capabilities).toEqual([]);
    const deepOnly = contentItemToEmdashDocument({ ...item, data: { content: [{ _type: "unknown", _key: "u", deep }] } });
    expect(deepOnly.body_capabilities).toEqual([]);
    const wide = contentItemToEmdashDocument({ ...item, data: { content: [{ _type: "unknown", _key: "u", children: Array.from({ length: 50_100 }, () => "word") }] } });
    expect(wide.body?.[0]?.children[0]?.text.split(" ").length).toBeLessThan(50_100);
    expect(wide.body_capabilities).toEqual([]);
  });

  it("bounds recursively mapped rich text and marks deep content incomplete", () => {
    let nested: unknown[] = body("Leaf");
    for (let index = 0; index < 12; index++) {
      nested = [...body(`Level ${index}`), { _type: "section", _key: `s${index}`, body: nested }];
    }
    const item: EmdashContentItem = { id: "a", type: "posts", slug: "a", status: "published", locale: "en", data: { content: nested } };
    const document = contentItemToEmdashDocument(item, { section: [{ kind: "richText", field: "body" }] });
    expect(document.body_capabilities).toEqual([]);
    expect(document.body?.length).toBeGreaterThan(0);
    expect(document.body?.length).toBeLessThan(13);
  });

  it("declares only the current capabilities and configured sidecar host", () => {
    expect(buildCapabilities(null)).toEqual(["content:read"]);
    expect(buildAllowedHosts(null)).toEqual([]);
    expect(buildCapabilities("evaluator.test")).toEqual([
      "content:read",
      "network:request",
    ]);
    expect(buildAllowedHosts("evaluator.test")).toEqual(["evaluator.test"]);
    // Configuring a sidecar must not widen the legacy default permissions.
    expect(capabilities).toEqual(["content:read"]);
  });

  it("preserves the five-pillar display order used by existing hosts", () => {
    expect(LAYERS_ORDERED).toEqual([
      "retrievability",
      "citability",
      "absorbability",
      "entity_legitimacy",
      "accessibility",
    ]);
  });

  it("maps declared custom block fields and rejects partial mappings", () => {
    const item: EmdashContentItem = { id: "a", type: "pages", slug: "a", status: "draft", locale: "en", data: { blocks: [{ _type: "hero", _key: "h", _version: 1, heading: "Title", body: "Body", label: "Read", href: "https://example.org" }] } };
    const mappings = { hero: [{ kind: "heading" as const, field: "heading" }, { kind: "paragraph" as const, field: "body" }, { kind: "link" as const, field: "label", hrefField: "href" }] };
    const document = contentItemToEmdashDocument(item, mappings);
    expect(document.body_capabilities).toBeUndefined();
    expect(document.body?.map((block) => block.children[0]?.text)).toEqual(["Title", "Body", "Read"]);
    expect(document.body?.[0]?.style).toBe("h2");
    expect(document.body?.[2]?.markDefs?.[0]?.href).toBe("https://example.org");
    expect(contentItemToEmdashDocument({ ...item, data: { blocks: [...(item.data.blocks as object[]), { _type: "unknown", _key: "u", _version: 1 }] } }, mappings).body_capabilities).toEqual([]);
    expect(contentItemToEmdashDocument(item, { hero: [{ kind: "paragraph", field: "missing" }] }).body_capabilities).toEqual([]);
    const faq = { ...item, data: { blocks: [{ _type: "faq", _key: "f", _version: 1, heading: "Questions", faqs: [{ question: "Why?", answer: "Because." }] }] } };
    const faqMapping = { faq: [{ kind: "heading" as const, field: "heading" }, { kind: "paragraph" as const, field: "subtitle", optional: true }, { kind: "repeat" as const, field: "faqs", fields: [{ kind: "heading" as const, field: "question", level: 3 as const }, { kind: "paragraph" as const, field: "answer" }] }] };
    const mappedFaq = contentItemToEmdashDocument(faq, faqMapping);
    expect(mappedFaq.body?.map((block) => block.children[0]?.text)).toEqual(["Questions", "Why?", "Because."]);
    expect(mappedFaq.body?.[1]?.style).toBe("h3");
    const badFaq = { ...faq, data: { blocks: [{ _type: "faq", _key: "f", _version: 1, heading: "Questions", faqs: ["bad"] }] } };
    expect(contentItemToEmdashDocument(badFaq, faqMapping).body_capabilities).toEqual([]);
    expect(contentItemToEmdashDocument({ ...item, data: { blocks: [{ _type: "hero", _key: "h", _version: 1, href: "/missing-label" }] } }, { hero: [{ kind: "link", field: "label", hrefField: "href", optional: true }] }).body_capabilities).toEqual([]);
    const rich = { ...item, data: { blocks: [{ _type: "hero", _key: "h", _version: 1, body: body("Nested") }] } };
    expect(contentItemToEmdashDocument(rich, { hero: [{ kind: "richText", field: "body" }] }).body?.[0]?.children[0]?.text).toBe("Nested");
    expect(JSON.parse(JSON.stringify(aexeoPlugin({ blockMappings: mappings }).options)).blockMappings).toEqual(mappings);
  });

  it("does not certify malformed optional declarations in custom block fields", () => {
    const item: EmdashContentItem = { id: "a", type: "pages", slug: "a", status: "draft", locale: "en", data: { blocks: [
      ...body("Known prose"),
      { _type: "hero", _key: "h", _version: 1, title: "Visible title", rows: [{ title: "Nested title" }] },
    ] } };
    for (const optional of ["false", "true", 0, 1, null, []]) {
      for (const field of [
        { kind: "paragraph", field: "missing", optional },
        { kind: "paragraph", field: "title", optional },
        { kind: "repeat", field: "rows", fields: [{ kind: "paragraph", field: "missing", optional }] },
      ]) {
        const mapping = { hero: [field] } as unknown as CustomBlockMappings;
        const document = contentItemToEmdashDocument(item, mapping);
        expect(document.body_capabilities, JSON.stringify(field)).toEqual([]);
        expect(document.body?.[0]?.children[0]?.text).toBe("Known prose");
      }
    }
    const optional = { hero: [{ kind: "paragraph" as const, field: "missing", optional: true }] };
    expect(contentItemToEmdashDocument(item, optional).body_capabilities).toBeUndefined();
    const required = { hero: [{ kind: "paragraph" as const, field: "missing", optional: false }] };
    expect(contentItemToEmdashDocument(item, required).body_capabilities).toEqual([]);
  });

  it("keeps typed block text and resolves exact URLs and translation alternates", async () => {
    const urls = new Map([
      ["article-en", "https://www.aexeo.test/journal/hello/"],
      ["article-fr", "https://www.aexeo.test/fr/journal/bonjour/"],
    ]);
    const contentApi: ContentUrlApi = {
      getPublicUrl: vi.fn(async (_collection, id) => urls.get(id) ?? null),
      getTranslations: vi.fn(async () => ({
        translationGroup: "article-group",
        translations: [
          {
            id: "article-en",
            locale: "en",
            slug: "hello",
            status: "published",
            updatedAt: "2026-09-27T00:00:00.000Z",
          },
          {
            id: "article-fr",
            locale: "fr",
            slug: "bonjour",
            status: "published",
            updatedAt: "2026-09-27T00:00:00.000Z",
          },
        ],
      })),
    };
    const item: EmdashContentItem = {
      id: "article-en",
      type: "posts",
      slug: "hello",
      status: "published",
      locale: "en",
      data: {
        title: "Hello",
        blocks: [
          {
            _type: "hero",
            _version: 1,
            _key: "hero-1",
            heading: "A structured heading",
            body: "Useful article body text.",
            href: "https://links.example.test/skip-this-url",
          },
        ],
      },
    };

    const adapted = await adaptContentItemWithContext(item, contentApi, "en");
    const bodyText =
      adapted.document.body?.flatMap((block) =>
        block.children.map((child) => child.text),
      ) ?? [];

    expect(adapted.document.route).toBe("/journal/hello/");
    expect(adapted.document.body).toHaveLength(1);
    expect(adapted.document.body_capabilities).toEqual([]);
    expect(bodyText.join(" ")).toContain("A structured heading");
    expect(bodyText.join(" ")).toContain("Useful article body text.");
    expect(bodyText.join(" ")).not.toContain("skip-this-url");
    expect(adapted.meta.publicUrl).toBe(
      "https://www.aexeo.test/journal/hello/",
    );
    expect(adapted.document.alternates).toEqual([
      { lang: "en", href: "https://www.aexeo.test/journal/hello/" },
      { lang: "fr", href: "https://www.aexeo.test/fr/journal/bonjour/" },
    ]);
  });

  it("uses a stable identity route for drafts and entries without public URLs", async () => {
    const contentApi: ContentUrlApi = {
      getPublicUrl: vi.fn(async () => null),
      getTranslations: vi.fn(async () => ({
        translationGroup: "draft-group",
        translations: [],
      })),
    };
    const item: EmdashContentItem = {
      id: "draft-123",
      type: "posts",
      slug: "draft-slug",
      status: "draft",
      locale: null,
      data: { title: "Draft" },
    };

    const adapted = await adaptContentItemWithContext(item, contentApi, "en");

    expect(adapted.document.route).toBe("/posts/draft-123");
    expect(adapted.document.lang).toBe("en");
    expect(adapted.meta.publicUrl).toBeNull();
    expect(contentApi.getPublicUrl).not.toHaveBeenCalled();
  });
});

describe("sandbox afterSave", () => {
  it("uses EmDash URL and translation APIs and evaluates the saved document", async () => {
    host = await createPluginRuntimeTestHost({
      site: {
        name: "Aexeo integration test",
        url: "https://www.aexeo.test",
        locale: "en",
        trailingSlash: "always",
      },
      i18n: { defaultLocale: "en", locales: ["en", "fr"] },
    });
    await host.fixtures.collection({
      slug: "posts",
      label: "Posts",
      urlPattern: "/journal/{slug}",
      routable: true,
      fields: [
        { slug: "title", label: "Title", type: "string" },
        { slug: "body", label: "Body", type: "portableText" },
      ],
    });
    const english = await host.fixtures.content("posts", {
      id: "article-en",
      slug: "hello",
      status: "published",
      locale: "en",
      data: { title: "Hello", body: body("Hello") },
    });
    await host.fixtures.content("posts", {
      id: "article-fr",
      slug: "bonjour",
      status: "published",
      locale: "fr",
      translationOf: english.id,
      data: { title: "Bonjour", body: body("Bonjour") },
    });
    await host.fixtures.plugin.kv(
      "config:evaluator_url",
      "https://evaluator.test",
    );
    await host.fixtures.plugin.kv("config:eval_token", "test-token");
    await host.http.respond(
      "https://evaluator.test/evaluate",
      new Response(JSON.stringify({ findings: [], assessments: {}, capabilities: ["observed_metadata_fields_v1"] }), { status: 200 }),
    );

    const update = await host.actions.content.update("posts", english.id, {
      data: { title: "Hello updated", body: body("Hello updated") },
    });
    expect(update.success).toBe(true);

    const expectedPublicUrl = await host.inspect.content.publicUrl(
      "posts",
      english.id,
    );
    const expectedFrenchUrl = await host.inspect.content.publicUrl(
      "posts",
      "article-fr",
    );
    expect(expectedPublicUrl).toBe(
      "https://www.aexeo.test/journal/hello/",
    );
    if (expectedPublicUrl === null) {
      throw new Error("The EmDash test site did not resolve the public URL");
    }
    const documentKey = `document:${new URL(expectedPublicUrl).pathname}`;
    // Saves dispatch hooks asynchronously; Vitest’s default one-second wait
    // can expire before EmDash’s five-second hook budget under load.
    const hookWait = { timeout: 10_000, interval: 50 };
    await vi.waitFor(async () => {
      expect(await host?.inspect.kv.get(documentKey)).not.toBeNull();
      expect(host?.http.requests()).toHaveLength(1);
    }, hookWait);
    const stored = await host.inspect.kv.get<{
      document: {
        route: string;
        body?: Array<{ children: Array<{ text: string }> }>;
        alternates?: Array<{ lang: string; href: string }>;
      };
      meta: { publicUrl: string | null };
    }>(documentKey);
    expect(stored?.document.route).toBe("/journal/hello/");
    expect(stored?.meta.publicUrl).toBe(expectedPublicUrl);
    expect(stored?.document.alternates).toContainEqual({
      lang: "fr",
      href: expectedFrenchUrl,
    });
    expect(
      stored?.document.body?.flatMap((block) =>
        block.children.map((child) => child.text),
      ).join(" "),
    ).toContain("Hello updated");

    const requests = host.http.requests();
    expect(requests[0]?.url).toBe("https://evaluator.test/evaluate");
    const requestBody = JSON.parse(
      new TextDecoder().decode(requests[0]!.body),
    ) as {
      documents: Array<{
        route: string;
        body?: Array<{ children: Array<{ text: string }> }>;
      }>;
    };
    expect(requestBody.documents[0]?.route).toBe("/journal/hello/");
    expect(
      requestBody.documents[0]?.body?.flatMap((block) =>
        block.children.map((child) => child.text),
      ).join(" "),
    ).toContain("Hello updated");
    // The findings entry is written after the document entry, so it is not
    // guaranteed to exist by the time the waits above pass. Poll for it
    // rather than asserting immediately, which made this assertion race the
    // hook's own writes and fail intermittently.
    await vi.waitFor(async () => {
      // `host` is module-scoped `let`, so the narrowing from the assignment
      // at the top of this test is lost inside a callback body. Re-narrow
      // locally rather than using `?.` here, which would turn a real
      // assertion into an `expect(undefined).resolves` that passes vacuously.
      const testHost = host;
      if (testHost === undefined) {
        throw new Error("The EmDash test host was disposed mid-test");
      }
      await expect(testHost.inspect.kv.get(`findings:/journal/hello/`)).resolves.toMatchObject({
        route: "/journal/hello/",
        findings: [],
      });
    }, hookWait);

    // Route migration. `persistDocument` re-keys a document whenever the
    // same content id appears under a new route, and deletes the stale
    // `document:` and `findings:` entries for the route it left behind.
    //
    // The stale entry is seeded directly rather than produced by editing the
    // entry's slug: @emdash-cms/plugin-test@0.2.4 accepts `slug` on
    // `actions.content.update`, reports `success: true`, and then silently
    // discards it, so the host cannot drive a real route change. Seeding the
    // previous route exercises exactly the same branch (the match keys off
    // `meta.id` + `meta.collection`, not off how the route changed).
    await host.fixtures.plugin.kv("document:/journal/previous/", {
      document: { route: "/journal/previous/" },
      meta: { id: english.id, collection: "posts", publicUrl: null },
    });
    await host.fixtures.plugin.kv("findings:/journal/previous/", {
      route: "/journal/previous/",
      findings: [],
    });
    expect(await host.inspect.kv.get("document:/journal/previous/")).not.toBeNull();

    // A distinctive finding proves that this second hook has completed its
    // final write before the test host and its database are disposed.
    const movedFinding = {
      rule_id: "moved", path: "/journal/hello/", message: "Moved",
      line: 1, column: 1, severity: "warning", suggestion: null, scope: "page",
    };
    await host.http.respond(
      "https://evaluator.test/evaluate",
      new Response(JSON.stringify({ findings: [movedFinding], assessments: {}, capabilities: ["observed_metadata_fields_v1"] }), { status: 200 }),
    );
    const moved = await host.actions.content.update("posts", english.id, {
      data: { title: "Hello moved", body: body("Hello moved") },
    });
    expect(moved.success).toBe(true);

    await vi.waitFor(async () => {
      expect(await host?.inspect.kv.get("document:/journal/previous/")).toBeNull();
      expect(
        await host?.inspect.kv.get("findings:/journal/previous/"),
      ).toBeNull();
      expect(await host?.inspect.kv.get(documentKey)).not.toBeNull();
      expect(host?.http.requests()).toHaveLength(2);
      expect(await host?.inspect.kv.get("findings:/journal/hello/")).toMatchObject({
        route: "/journal/hello/",
        findings: [movedFinding],
      });
    }, hookWait);
    // The entry keeps serving its own current route; only the orphaned
    // keys for the route it left behind are removed.
    await expect(
      host.inspect.kv.get(documentKey),
    ).resolves.toMatchObject({
      document: { route: "/journal/hello/" },
      meta: { publicUrl: expectedPublicUrl },
    });
  });
});
