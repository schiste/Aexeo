import { fragmentPaths, type FragmentPaths } from "./fragment-paths.js";
import type { EmdashDocument, PortableTextBlock, PortableTextSpan, MarkDef } from "./types.js";

/** Ordered fields that the host declares constitute a custom block's content. */
export type CustomBlockField =
  | { kind: "paragraph" | "richText"; field: string; optional?: boolean }
  | { kind: "heading"; field: string; level?: 1 | 2 | 3 | 4 | 5 | 6; optional?: boolean }
  | { kind: "link"; field: string; hrefField: string; optional?: boolean }
  | { kind: "repeat"; field: string; fields: readonly CustomBlockField[]; optional?: boolean };
/** Capabilities that a host can establish for a component's rendered content. */
export type BodyCapability = "text" | "headings" | "paragraphs" | "links";
/** Ordered fields projected within the surrounding Portable Text block. */
export type InlineComponentField =
  | { kind: "text"; field: string; optional?: boolean }
  | { kind: "link"; field: string; hrefField: string; optional?: boolean };
/** The object form asserts coverage only for the listed capabilities. */
export type CustomBlockMapping = readonly CustomBlockField[] | {
  fields: readonly CustomBlockField[];
  capabilities: readonly BodyCapability[];
} | {
  inline: readonly InlineComponentField[];
  capabilities?: readonly BodyCapability[];
};
export type CustomBlockMappings = Record<string, CustomBlockMapping>;

/** A flat data field, or an explicit path rooted in the CMS data or SEO panel. */
export type DescriptionField = string | { source: "data" | "seo"; path: readonly string[] };
/** Explicit metadata destinations and their source fields for one collection. */
export type MetadataFields = Readonly<Record<string, DescriptionField>>;
const RESERVED_METADATA = new Set(["title", "description", "canonical", "lang", "__proto__", "constructor", "prototype"]);
/** Validate runtime configuration before it can make missing data look observed. */
export function validateMetadataFieldsByCollection(value: unknown): void {
  if (value === undefined) return;
  if (!isRecord(value)) throw new Error("metadataFieldsByCollection must be an object");
  for (const [collection, fields] of Object.entries(value)) {
    if (!collection.trim() || !isRecord(fields)) throw new Error("invalid metadata fields collection mapping");
    for (const [key, field] of Object.entries(fields)) {
      if (!key.trim() || key.length > 256 || RESERVED_METADATA.has(key) || !isDescriptionField(field)) {
        throw new Error("invalid or reserved metadata field mapping");
      }
    }
  }
}


/** Reject malformed mappings instead of guessing a renderer's fallback. */
export function isDescriptionField(value: unknown): value is DescriptionField {
  if (typeof value === "string") return value.length > 0;
  if (!isRecord(value) || (value.source !== "data" && value.source !== "seo") ||
      !Array.isArray(value.path) || value.path.length === 0 || value.path.length > 16) return false;
  return Object.keys(value).every((key) => key === "source" || key === "path") &&
    value.path.every((part) => typeof part === "string" && part.length > 0 && part.length <= 256);
}

function descriptionFieldValue(content: EmdashContentItem, field: DescriptionField): { observed: boolean; value?: string | null } {
  const path = typeof field === "string" ? [field] : field.path;
  let value: unknown = typeof field === "string" || field.source === "data" ? content.data : content.seo;
  for (const part of path) {
    if (value === null) return { observed: true, value: null };
    if (!isRecord(value) || !Object.hasOwn(value, part)) return { observed: false };
    value = value[part];
  }
  return value === null || typeof value === "string" ? { observed: true, value } : { observed: false };
}


export interface EmdashContentItem {
  id: string;
  type: string;
  slug: string | null;
  status: string;
  locale: string | null;
  /** Host write timestamp. Orders concurrent saves and Refresh sweeps. */
  updatedAt?: string;
  translationGroup?: string | null;
  data: Record<string, unknown>;
  seo?: {
    title?: string | null;
    description?: string | null;
    canonical?: string | null;
  };
}

/** Bounded component types observed without a host mapping; not telemetry. */
export interface UnmappedComponents {
  entries: Array<{ kind: "block" | "inline"; type: string; occurrences: number }>;
  truncated: boolean;
}

export interface EmdashContentMeta {
  id: string;
  collection: string;
  slug: string | null;
  status: string;
  title: string;
  /** Exact URL returned by EmDash, or null when this entry has no public route. */
  publicUrl: string | null;
  /** The content could not be adapted; route and title are from the previous snapshot. */
  adaptationFailed?: true;
  /** Original paths for unchanged Portable Text blocks in this exact snapshot. */
  bodySourcePaths?: Array<Array<string | number> | null>;
  /** Original text paths for unchanged spans within projected blocks. */
  bodySourceSpanPaths?: Array<Array<Array<string | number> | null> | null>;
  /** Unmapped types seen during this projection, never component contents. */
  unmappedComponents?: UnmappedComponents;
  /** The host's `updatedAt` for the row this entry was adapted from. */
  updatedAt?: string;
}

export interface ContentUrlApi {
  getPublicUrl(collection: string, id: string): Promise<string | null>;
  getTranslations(
    collection: string,
    id: string,
  ): Promise<{
    translationGroup: string;
    translations: Array<{
      id: string;
      locale: string | null;
      slug: string | null;
      status: string;
      updatedAt: string;
    }>;
  }>;
}

export interface AdaptedContent {
  document: EmdashDocument;
  meta: EmdashContentMeta;
}

// Four rows each issue at most two host reads at a time, including alternates.
// Drain both reads on failure before reusing a row's slots on the next item.
const PAGE_WORKERS = 4;
const ALTERNATE_WORKERS = 2;

async function mapConcurrent<T, U>(
  items: readonly T[], limit: number, read: (item: T) => Promise<U>,
): Promise<U[]> {
  const pending = items.entries();
  const results: U[] = [];
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    for (const [index, item] of pending) {
      // oxlint-disable-next-line no-await-in-loop -- A worker must release its read slot before taking another item.
      results[index] = await read(item);
    }
  });
  for (const result of await Promise.allSettled(workers)) {
    if (result.status === "rejected") throw result.reason;
  }
  return results;
}

/** Share URL resolutions across the current page only, including in-flight reads. */
export function mapContentPage<T, U>(
  items: readonly T[], api: ContentUrlApi, adapt: (item: T, page: ContentUrlApi) => Promise<U>,
): Promise<U[]> {
  const urls = new Map<string, Promise<string | null>>();
  const page: ContentUrlApi = {
    getTranslations: (collection, id) => api.getTranslations(collection, id),
    getPublicUrl(collection, id) {
      const key = JSON.stringify([collection, id]);
      let url = urls.get(key);
      if (!url) {
        url = api.getPublicUrl(collection, id);
        urls.set(key, url);
      }
      return url;
    },
  };
  return mapConcurrent(items, PAGE_WORKERS, item => adapt(item, page));
}

/**
 * Adapt a stored content row using EmDash's route resolver. The host API
 * accounts for collection URL patterns, locale prefixes, and slash policy;
 * slug-derived paths are not equivalent to the site's actual public URLs.
 */
export async function adaptContentItemWithContext(
  content: EmdashContentItem,
  contentApi: ContentUrlApi,
  defaultLocale?: string,
  blockMappings?: CustomBlockMappings,
  contentFields?: readonly string[],
  descriptionFields?: readonly DescriptionField[],
  metadataFields?: MetadataFields,
  titleFields?: readonly DescriptionField[],
): Promise<AdaptedContent> {
  const [url, translations] = await Promise.allSettled([
    content.status === "published"
      ? Promise.resolve().then(() => contentApi.getPublicUrl(content.type, content.id))
      : null,
    Promise.resolve().then(() => contentApi.getTranslations(content.type, content.id)),
  ]);
  if (url.status === "rejected") throw url.reason;
  const publicUrl = url.value;
  const route =
    publicUrl === null ? deriveRoute(content) : routeFromPublicUrl(publicUrl);
  const adapted = adaptContentItem(content, {
    route,
    publicUrl,
    ...(defaultLocale === undefined ? {} : { defaultLocale }),
    ...(blockMappings === undefined ? {} : { blockMappings }),
    ...(contentFields === undefined ? {} : { contentFields }),
    ...(descriptionFields === undefined ? {} : { descriptionFields }),
    ...(metadataFields === undefined ? {} : { metadataFields }),
    ...(titleFields === undefined ? {} : { titleFields }),
  });

  if (translations.status === "rejected") throw translations.reason;
  const alternates = await mapConcurrent(
    translations.value.translations, ALTERNATE_WORKERS, async (translation) => {
      const lang = translation.locale;
      if (translation.status !== "published" || typeof lang !== "string" || !lang) return null;
      const href =
        translation.id === content.id
          ? publicUrl
          : await contentApi.getPublicUrl(content.type, translation.id);
      if (href === null) return null;
      return { lang, href };
    },
  );
  const uniqueAlternates = new Map<string, { lang: string; href: string }>();
  for (const alternate of alternates) {
    if (alternate !== null) uniqueAlternates.set(alternate.lang, alternate);
  }
  if (uniqueAlternates.size > 0) {
    adapted.document.alternates = [...uniqueAlternates.values()];
  }

  return adapted;
}

/**
 * Synchronous adapter for callers that do not have a host content API.
 * It deliberately uses a stable identity route; callers should use
 * adaptContentItemWithContext whenever EmDash can resolve the public URL.
 */
export function contentItemToEmdashDocument(
  content: EmdashContentItem,
  blockMappings?: CustomBlockMappings,
): EmdashDocument {
  return adaptContentItemInternal(content, { blockMappings }, false).document;
}

export type AdaptContentOptions = {
  route?: string;
  publicUrl?: string | null;
  defaultLocale?: string;
  blockMappings?: CustomBlockMappings | undefined;
  contentFields?: readonly string[];
  descriptionFields?: readonly DescriptionField[];
  titleFields?: readonly DescriptionField[];
  metadataFields?: MetadataFields;
};

export function adaptContentItem(content: EmdashContentItem, options: AdaptContentOptions = {}): AdaptedContent {
  return adaptContentItemInternal(content, options, true);
}

function adaptContentItemInternal(
  content: EmdashContentItem,
  options: AdaptContentOptions & { [fragmentPaths]?: FragmentPaths | undefined },
  includeSourcePaths: boolean,
): AdaptedContent {
  const route = options.route ?? deriveRoute(content);
  let sourceTitle: unknown = content.seo?.title ?? content.data["title"];
  let titleObserved = typeof sourceTitle === "string";
  if (options.titleFields !== undefined) {
    sourceTitle = undefined;
    titleObserved = Array.isArray(options.titleFields) && options.titleFields.length > 0 && options.titleFields.every(isDescriptionField);
    if (titleObserved) {
      for (const field of options.titleFields) {
        const projected = descriptionFieldValue(content, field);
        if (!projected.observed) { titleObserved = false; break; }
        if (typeof projected.value === "string" && projected.value.length > 0) {
          sourceTitle = projected.value;
          break;
        }
      }
    }
  }
  const title = titleObserved && sourceTitle === undefined ? "" : stringOrEmpty(sourceTitle ?? content.slug ?? content.id);
  const document: EmdashDocument = { route, title, description_source_observed: false };
  // Slug and ID are useful display labels, but they are not observed titles.
  const observedMetadata = titleObserved ? ["title"] : [];
  // Only host-declared fields are projected. Missing or malformed sources are
  // explicitly unavailable, not evidence that a value is absent.
  if (isRecord(options.metadataFields)) {
    const metadata: Record<string, string> = Object.create(null) as Record<string, string>;
    const unavailable: string[] = [];
    for (const [key, field] of Object.entries(options.metadataFields)) {
      if (!key || RESERVED_METADATA.has(key)) continue;
      if (!isDescriptionField(field)) { unavailable.push(key); continue; }
      const projected = descriptionFieldValue(content, field);
      if (!projected.observed) unavailable.push(key);
      else {
        observedMetadata.push(key);
        if (typeof projected.value === "string") metadata[key] = projected.value;
      }
    }
    if (Object.keys(metadata).length) document.meta = metadata;
    if (unavailable.length) document.unavailable_metadata_fields = unavailable;
  }
  const fields = options.descriptionFields;
  if (fields === undefined) {
    const description = content.seo?.description ?? content.data["description"];
    if (typeof description === "string" && description.length > 0) document.description = description;
  } else if (fields.length > 0 && fields.every(isDescriptionField)) {
    // Follow renderer fallback order: an absent earlier field makes a later
    // value uncertain, while a populated earlier field makes later fields irrelevant.
    let observed = true;
    for (const field of fields) {
      const projected = descriptionFieldValue(content, field);
      if (!projected.observed) {
        observed = false;
        break;
      }
      const value = projected.value;
      if (typeof value === "string" && value.length > 0) {
        document.description = value;
        break;
      }
    }
    if (observed) document.description_source_observed = true;
  }
  const canonical = content.seo?.canonical;
  if (typeof canonical === "string" && canonical.length > 0) {
    document.canonical = canonical;
  }
  const locale = content.locale || options.defaultLocale;
  if (typeof locale === "string" && locale.length > 0) {
    document.lang = locale;
  }
  if (document.description_source_observed === true) observedMetadata.push("description");
  if (document.canonical !== undefined) observedMetadata.push("canonical");
  if (document.lang !== undefined) observedMetadata.push("lang");
  document.observed_metadata_fields = observedMetadata;
  const unmappedComponents: UnmappedComponents = { entries: [], truncated: false };
  const body = options.contentFields === undefined
    ? extractPortableText(content.data, options.blockMappings, unmappedComponents)
    : extractSelectedContent(content.data, options.contentFields, options.blockMappings, unmappedComponents);
  if (body !== null) {
    document.body = body.blocks;
    const capabilities = body.capabilities ?? BODY_CAPABILITIES;
    const linksComplete = body.blocks.every(hasUnambiguousLinkMarks);
    if (body.capabilities !== undefined || !linksComplete) {
      document.body_capabilities = capabilities.filter((capability) => capability !== "links" || linksComplete);
    }
  }

  const shared = options[fragmentPaths];
  if (shared && shared.index === undefined && body?.blocks.length) {
    try {
      shared.index = sourcePathsByIdentity(content.data, "snapshot") ?? null;
    } catch {
      // A host accessor can throw in a subtree the field walk would skip.
      shared.index = null;
    }
  }
  const index = shared?.index ?? undefined;
  const bodySourcePaths = body === null || !includeSourcePaths ? undefined : portableTextSourcePaths(content.data, body.blocks, index);
  const bodySourceSpanPaths = body === null || !includeSourcePaths ? undefined : portableTextSourceSpanPaths(content.data, body.blocks, bodySourcePaths, index);
  return {
    document,
    meta: {
      id: content.id,
      collection: content.type,
      slug: content.slug,
      status: content.status,
      title,
      publicUrl: options.publicUrl ?? null,
      ...(unmappedComponents.entries.length || unmappedComponents.truncated ? { unmappedComponents } : {}),
      ...(bodySourcePaths === undefined ? {} : { bodySourcePaths }),
      ...(bodySourceSpanPaths === undefined ? {} : { bodySourceSpanPaths }),
      ...(content.updatedAt === undefined ? {} : { updatedAt: content.updatedAt }),
    },
  };
}

function deriveRoute(content: EmdashContentItem): string {
  // Drafts and published entries without a routable URL still need distinct
  // storage keys. IDs avoid collisions between locales and custom URL patterns.
  return `/${encodeURIComponent(content.type)}/${encodeURIComponent(content.id)}`;
}

function routeFromPublicUrl(publicUrl: string): string {
  try {
    return new URL(publicUrl).pathname || "/";
  } catch (cause) {
    throw new Error(`EmDash returned an invalid public URL: ${publicUrl}`, {
      cause,
    });
  }
}

function stringOrEmpty(value: unknown): string {
  return typeof value === "string" ? value : "";
}

const SOURCE_PATH_LIMIT = 50_000;
const SOURCE_PATH_DEPTH = 64;
type SourcePath = Array<string | number>;

type SourceIndex = WeakMap<object, SourcePath>;

/** A full, alias-free walk within both budgets also proves that every
 * field-specific walk fits. Otherwise fall back to independent passes:
 * stopping at an original block can hide an alias or an oversized subtree. */
function sourcePathsByIdentity(
  data: Record<string, unknown>, kind: "block" | "span" | "snapshot", targets?: WeakSet<object>,
): SourceIndex | undefined {
  const paths = new WeakMap<object, SourcePath>();
  const seen = new WeakSet<object>();
  const stack: Array<{ value: object; path: SourcePath; portableChild: boolean }> = [
    { value: data, path: ["data"], portableChild: false },
  ];
  let mapped = false;
  let count = 0;
  let inspected = 0;
  for (;;) {
    const current = stack.pop();
    if (current === undefined) break;
    if (++count > SOURCE_PATH_LIMIT || current.path.length > SOURCE_PATH_DEPTH || seen.has(current.value)) return undefined;
    seen.add(current.value);
    let indexedBlock = false;
    if (kind === "snapshot") {
      const prototype: unknown = Object.getPrototypeOf(current.value);
      if (Array.isArray(current.value)) {
        if (prototype !== Array.prototype) return undefined;
      } else {
        if (prototype !== Object.prototype && prototype !== null) return undefined;
        // Only index plain data. Skip speculative reads of CMS accessors.
        const type: unknown = Object.getOwnPropertyDescriptor(current.value, "_type")?.value;
        if (type === "block" && Array.isArray(Object.getOwnPropertyDescriptor(current.value, "children")?.value)) {
          indexedBlock = true;
          paths.set(current.value, current.path);
        } else if (current.portableChild && type === "span" && typeof Object.getOwnPropertyDescriptor(current.value, "text")?.value === "string") {
          paths.set(current.value, [...current.path, "text"]);
        }
      }
    } else if (targets?.has(current.value)) {
      if (kind === "block") {
        paths.set(current.value, current.path);
        mapped = true;
        continue;
      }
      if (current.portableChild && isPortableTextSpan(current.value)) {
        paths.set(current.value, [...current.path, "text"]);
        mapped = true;
      }
    }
    if (Array.isArray(current.value)) {
      for (let i = 0; i < current.value.length; i++) {
        if (++inspected > SOURCE_PATH_LIMIT) return undefined;
        if (kind === "snapshot" && !isDataProperty(current.value, i)) return undefined;
        const value: unknown = current.value[i];
        if (typeof value === "object" && value !== null) stack.push({ value, path: [...current.path, i], portableChild: current.portableChild });
      }
    } else if (isRecord(current.value)) {
      for (const key in current.value) {
        if (!Object.hasOwn(current.value, key)) continue;
        if (++inspected > SOURCE_PATH_LIMIT) return undefined;
        if (kind === "snapshot" && !isDataProperty(current.value, key)) return undefined;
        const value = current.value[key];
        if (typeof value === "object" && value !== null) {
          const portableChild = key === "children" && (indexedBlock ||
            (kind === "span" && isPortableTextBlockCandidate(current.value)));
          stack.push({ value, path: [...current.path, key], portableChild });
        }
      }
    }
  }
  return kind === "snapshot" || mapped ? paths : undefined;
}

function isDataProperty(value: object, key: PropertyKey): boolean {
  const descriptor = Object.getOwnPropertyDescriptor(value, key);
  return descriptor !== undefined && "value" in descriptor;
}

/** Synthesized components intentionally have no source path. */
function portableTextSourcePaths(
  data: Record<string, unknown>, blocks: readonly PortableTextBlock[], index?: SourceIndex,
): Array<SourcePath | null> | undefined {
  if (blocks.length === 0) return undefined;
  const paths = index ?? sourcePathsByIdentity(data, "block", new WeakSet(blocks));
  if (!paths || (index && !blocks.some(block => paths.has(block)))) return undefined;
  return blocks.map(block => paths.get(block) ?? null);
}

type ExtractedBody = { blocks: PortableTextBlock[]; capabilities?: BodyCapability[] };
const BODY_CAPABILITIES: readonly BodyCapability[] = ["text", "headings", "paragraphs", "links"];

function recordUnmapped(coverage: UnmappedComponents, type: unknown, kind: "block" | "inline"): void {
  // Host data can be arbitrary. Limit report size and do not echo free text.
  if (typeof type !== "string" || !/^[A-Za-z_][A-Za-z0-9_-]{0,63}$/.test(type)) {
    coverage.truncated = true;
    return;
  }
  const existing = coverage.entries.find((entry) => entry.kind === kind && entry.type === type);
  if (existing) { existing.occurrences++; return; }
  if (coverage.entries.length >= 32) { coverage.truncated = true; return; }
  coverage.entries.push({ kind, type, occurrences: 1 });
}
const PORTABLE_DECORATIONS = new Set(["strong", "em", "code", "underline", "strike-through"]);

// The bridge understands link marks and these decorations. A used custom or
// unresolved mark may represent a link in the host renderer; duplicate keys
// or decoration collisions also make its destination ambiguous.
// Legacy host spans can omit marks, as accepted by isWireSafeSpan.
function hasUnambiguousLinkMarks(block: { markDefs?: MarkDef[]; children: { marks?: string[] }[] }): boolean {
  const definitions = new Map<string, string | null>();
  for (const def of block.markDefs ?? []) {
    definitions.set(def._key, definitions.has(def._key) ? null : def._type);
  }
  for (const span of block.children) {
    for (const mark of span.marks ?? []) {
      const definition = definitions.get(mark);
      if (PORTABLE_DECORATIONS.has(mark)) {
        if (definitions.has(mark)) return false;
      } else if (definition !== "link") return false;
    }
  }
  return true;
}
function intersectCapabilities(current: readonly BodyCapability[], other?: readonly BodyCapability[]): BodyCapability[] {
  return other === undefined ? [...current] : current.filter((capability) => other.includes(capability));
}
function bodyWithCapabilities(blocks: PortableTextBlock[], capabilities: BodyCapability[]): ExtractedBody {
  return capabilities.length === BODY_CAPABILITIES.length ? { blocks } : { blocks, capabilities };
}

/** Locate unchanged span objects inside projected blocks. Ambiguous aliases,
 * cycles and oversized inputs fail closed; generated spans have no CMS path. */
function portableTextSourceSpanPaths(
  data: Record<string, unknown>,
  blocks: readonly PortableTextBlock[],
  blockPaths?: Array<Array<string | number> | null>,
  index?: SourceIndex,
): Array<Array<Array<string | number> | null> | null> | undefined {
  const targets = index ? undefined : new WeakSet<object>();
  let mapped = false;
  let targetCount = 0;
  for (const [i, block] of blocks.entries()) {
    if (blockPaths?.[i]) continue;
    for (const child of block.children) {
      if (++targetCount > SOURCE_PATH_LIMIT) return undefined;
      if (index?.has(child)) mapped = true;
      targets?.add(child);
    }
  }
  if (targetCount === 0 || (index && !mapped)) return undefined;
  const paths = index ?? sourcePathsByIdentity(data, "span", targets);
  if (!paths) return undefined;
  return blocks.map((block, index) => {
    if (blockPaths?.[index]) return null;
    return block.children.map(child => paths.get(child) ?? null);
  });
}

/** A selection asserts that the listed fields constitute the rendered body, in order. */
function extractSelectedContent(data: Record<string, unknown>, fields: readonly string[], mappings: CustomBlockMappings | undefined, coverage: UnmappedComponents): ExtractedBody | null {
  if (fields.length === 0 || new Set(fields).size !== fields.length || fields.some((field) => typeof field !== "string" || field.length === 0)) return null;
  const all = ["text", "headings", "paragraphs", "links"] as const;
  let capabilities: readonly (typeof all)[number][] = all;
  const blocks: PortableTextBlock[] = [];
  let observed = false;
  for (const field of fields) {
    const value = data[field];
    if (value === undefined) {
      // A selected field not present in this record has not been observed.
      capabilities = [];
      continue;
    }
    observed = true;
    // A present null explicitly represents an empty field.
    if (value === null) continue;
    const part = extractFirstPortableText({ content: value }, mappings, coverage);
    if (part === null) {
      // An unrecognized field cannot establish coverage, but later selected
      // fields may still contain useful prose and must not be discarded.
      capabilities = [];
      continue;
    }
    blocks.push(...part.blocks);
    capabilities = capabilities.filter((capability) => part.capabilities === undefined || part.capabilities.includes(capability));
  }
  if (!observed) return null;
  return capabilities.length === all.length ? { blocks } : { blocks, capabilities: [...capabilities] };
}

function extractPortableText(
  data: Record<string, unknown>,
  mappings: CustomBlockMappings | undefined,
  coverage: UnmappedComponents,
): ExtractedBody | null {
  const result = extractFirstPortableText(data, mappings, coverage);
  if (result === null) return null;
  const candidates = Object.entries(data).filter(([field, value]) =>
    isPortableTextArray(value) || isMixedPortableTextArray(value) || isEmdashBlocksArray(value, field) ||
    ((field === "body" || field === "content") && typeof value === "string" && value.trim().length > 0),
  );
  // Conventional body fields may contain a host-specific structure that this
  // adapter cannot recognize. Its absence from candidates does not establish
  // that it is irrelevant to the rendered body. Explicit field selection is the
  // host's way to declare which fields constitute the body.
  const unrecognizedBody = ["body", "content", "blocks"].some((field) => {
    const value = data[field];
    if (value == null || (Array.isArray(value) && value.length === 0) ||
        (typeof value === "string" && value.trim().length === 0)) return false;
    return !candidates.some(([candidate]) => candidate === field);
  });
  // Automatically selecting one field does not prove the others are rendered
  // or irrelevant. Never present that projection as the complete document.
  return candidates.length > 1 || unrecognizedBody ? { blocks: result.blocks, capabilities: [] } : result;
}

function extractFirstPortableText(
  data: Record<string, unknown>,
  mappings: CustomBlockMappings | undefined,
  coverage: UnmappedComponents,
): ExtractedBody | null {
  // Prefer established rich-text fields. EmDash's typed `blocks` field is a
  // separate composition format: its _type/_version/_key envelope does not
  // contain Portable Text's `children`, so passing it through loses the text.
  let foundEmptyBody = false;
  let whitespaceBody: { value: string; slug: string } | undefined;
  for (const slug of ["body", "content"]) {
    const value = data[slug];
    // Keep a whitespace-only value if no richer field is available.
    if (typeof value === "string" && value.length > 0 && value.trim().length === 0) {
      whitespaceBody ??= { value, slug };
    }
    if ((Array.isArray(value) && value.length === 0) || (typeof value === "string" && value.trim().length === 0)) foundEmptyBody = true;
    if (isPortableTextArray(value)) return { blocks: value };
    if (isMixedPortableTextArray(value)) return mapMixedPortableText(value, mappings, coverage);
    if (isEmdashBlocksArray(value, slug)) return mapMixedPortableText(value, mappings, coverage);
    if (typeof value === "string" && value.trim().length > 0) {
      return { blocks: [portableTextBlock(value, `${slug}-text`)], capabilities: ["text"] };
    }
  }

  const blocks = data["blocks"];
  if (Array.isArray(blocks) && blocks.length === 0) foundEmptyBody = true;
  if (isPortableTextArray(blocks)) return { blocks };
  if (isMixedPortableTextArray(blocks)) return mapMixedPortableText(blocks, mappings, coverage);
  if (isEmdashBlocksArray(blocks, "blocks")) return mapMixedPortableText(blocks, mappings, coverage);

  for (const [field, value] of Object.entries(data)) {
    if (field === "body" || field === "content" || field === "blocks") continue;
    if (isPortableTextArray(value)) return { blocks: value };
    if (isMixedPortableTextArray(value)) return mapMixedPortableText(value, mappings, coverage);
    if (isEmdashBlocksArray(value, field)) return mapMixedPortableText(value, mappings, coverage);
  }
  if (whitespaceBody) {
    return { blocks: [portableTextBlock(whitespaceBody.value, `${whitespaceBody.slug}-text`)], capabilities: ["text"] };
  }
  return foundEmptyBody ? { blocks: [] } : null;
}

function isPortableTextBlock(value: unknown): value is PortableTextBlock {
  return isPortableTextBlockCandidate(value) && isWireSafeBlock(value);
}

function isPortableTextArray(value: unknown): value is PortableTextBlock[] {
  return Array.isArray(value) && value.length > 0 && value.every(isPortableTextBlock);
}

function isPortableTextSpan(value: unknown): boolean {
  return isRecord(value) && value["_type"] === "span" && typeof value["text"] === "string";
}

function isPortableTextBlockCandidate(value: unknown): value is Record<string, unknown> {
  return isRecord(value) && value["_type"] === "block" && Array.isArray(value["children"]);
}

// Mirror the fields consumed by the Rust bridge. An accepted block must not
// fail deserialization or hide an unreadable link behind complete coverage.
function isWireSafeSpan(value: unknown): boolean {
  return isPortableTextSpan(value) && isRecord(value) &&
    (value["_key"] == null || typeof value["_key"] === "string") &&
    (value["marks"] === undefined || (Array.isArray(value["marks"]) && value["marks"].every((mark) => typeof mark === "string")));
}

function isWireSafeMarkDef(value: unknown): boolean {
  return isRecord(value) && typeof value["_key"] === "string" && typeof value["_type"] === "string" &&
    (value["_type"] !== "link" || typeof value["href"] === "string");
}

function isWireSafeBlock(block: Record<string, unknown>): boolean {
  const level = block["level"];
  return (block["_key"] == null || typeof block["_key"] === "string") &&
    (block["style"] === undefined || (typeof block["style"] === "string" && ["normal", "h1", "h2", "h3", "h4", "h5", "h6", "blockquote"].includes(block["style"]))) &&
    (block["listItem"] == null || block["listItem"] === "bullet" || block["listItem"] === "number") &&
    (level == null || (typeof level === "number" && Number.isInteger(level) && level >= 0 && level <= 0xffffffff)) &&
    (block["markDefs"] === undefined || (Array.isArray(block["markDefs"]) && block["markDefs"].every(isWireSafeMarkDef))) &&
    (block["children"] as unknown[]).every(isWireSafeSpan);
}

// Validate the explicitly selected revision body against the exact projected blocks.
export function revisionListCoverage(data: Record<string, unknown>, fields: readonly string[] | undefined, document: EmdashDocument) {
  const field = fields?.[0];
  if (field === undefined || fields?.length !== 1) return { reason: "single_body_field_required" } as const;
  const value = data[field];
  if (!Array.isArray(value)) return { reason: "native_portable_text_required", path: [field] } as const;
  if (value.length > 100_000) return { reason: "block_limit_exceeded", path: [field] } as const;
  const projectedBlocks: readonly unknown[] | undefined = document.body;
  let previousDepth = 0;
  for (const [index, block] of value.entries()) {
    const path = [field, index];
    if (!isPortableTextBlockCandidate(block)) return { reason: "unsupported_block", path } as const;
    if (!isWireSafeBlock(block) || projectedBlocks?.[index] !== block) return { reason: "block_projection_incomplete", path } as const;
    if (block["listItem"] == null) {
      previousDepth = 0;
      continue;
    }
    const depth = (block["level"] as number | null | undefined) ?? 1;
    if (depth < 1 || depth > 100 || depth > previousDepth + 1 ||
        (block["style"] !== undefined && block["style"] !== "normal")) {
      return { reason: "invalid_list_structure", path } as const;
    }
    previousDepth = depth;
  }
  if (projectedBlocks?.length !== value.length) return { reason: "block_projection_incomplete", path: [field] } as const;
  return { reason: "native_projection_complete" } as const;
}

function normalizePortableBlock(block: Record<string, unknown>): { block: Record<string, unknown>; incomplete: boolean; linksIncomplete: boolean } {
  const normalized = { ...block };
  let incomplete = false;
  let linksIncomplete = false;
  if (normalized["_key"] != null && typeof normalized["_key"] !== "string") { delete normalized["_key"]; }
  if (normalized["style"] !== undefined && (typeof normalized["style"] !== "string" || !["normal", "h1", "h2", "h3", "h4", "h5", "h6", "blockquote"].includes(normalized["style"]))) { delete normalized["style"]; incomplete = true; }
  if (normalized["listItem"] != null && normalized["listItem"] !== "bullet" && normalized["listItem"] !== "number") { delete normalized["listItem"]; incomplete = true; }
  const level = normalized["level"];
  if (level != null && (typeof level !== "number" || !Number.isInteger(level) || level < 0 || level > 0xffffffff)) { delete normalized["level"]; incomplete = true; }
  if (normalized["markDefs"] !== undefined) {
    if (!Array.isArray(normalized["markDefs"])) { delete normalized["markDefs"]; linksIncomplete = true; }
    else {
      const defs = normalized["markDefs"].filter(isWireSafeMarkDef);
      if (defs.length !== normalized["markDefs"].length) { normalized["markDefs"] = defs; linksIncomplete = true; }
    }
  }
  normalized["children"] = (block["children"] as unknown[]).map((child) => {
    if (!isPortableTextSpan(child) || !isRecord(child) || isWireSafeSpan(child)) return child;
    const span = { ...child };
    if (span["_key"] != null && typeof span["_key"] !== "string") { delete span["_key"]; }
    if (span["marks"] !== undefined && (!Array.isArray(span["marks"]) || !span["marks"].every((mark) => typeof mark === "string"))) { delete span["marks"]; linksIncomplete = true; }
    return span;
  });
  return { block: normalized, incomplete, linksIncomplete };
}

/** Portable Text can interleave ordinary text blocks with custom components. */
function isMixedPortableTextArray(value: unknown): value is unknown[] {
  // One valid block identifies the format. Other items can be malformed or
  // unknown; preserve the valid neighbors without asserting full coverage.
  return Array.isArray(value) && value.some(isPortableTextBlockCandidate);
}

function mapMixedPortableText(blocks: unknown[], mappings: CustomBlockMappings | undefined, coverage: UnmappedComponents, depth = 0): ExtractedBody {
  if (depth > 8) { coverage.truncated = true; return { blocks: [], capabilities: [] }; }
  const result: PortableTextBlock[] = [];
  let capabilities = [...BODY_CAPABILITIES];
  for (const block of blocks) {
    if (isPortableTextBlock(block)) {
      result.push(block);
      continue;
    }
    if (isPortableTextBlockCandidate(block)) {
      const normalized = normalizePortableBlock(block);
      const projected = projectInlineBlock(normalized.block, mappings, coverage);
      result.push(projected.block);
      capabilities = normalized.incomplete ? [] : intersectCapabilities(capabilities, projected.capabilities);
      if (normalized.linksIncomplete) capabilities = capabilities.filter((capability) => capability !== "links");
      continue;
    }
    if (!isRecord(block) || typeof block["_type"] !== "string" || block["_type"] === "block") {
      capabilities = [];
      continue;
    }
    const mapped = mapCustomBlocks([block], mappings, coverage, depth + 1);
    result.push(...mapped.blocks);
    capabilities = intersectCapabilities(capabilities, mapped.capabilities);
  }
  return bodyWithCapabilities(result, capabilities);
}

/** An inline declaration asserts that its fields represent the host renderer.
 * Failure leaves known spans intact and withholds body coverage. */
function projectInlineBlock(block: Record<string, unknown>, mappings: CustomBlockMappings | undefined, coverage: UnmappedComponents): { block: PortableTextBlock; capabilities: BodyCapability[] } {
  const children: PortableTextSpan[] = [];
  const defs = Array.isArray(block["markDefs"]) ? [...block["markDefs"]] : [];
  const keys = new Set(defs.flatMap((def) => isRecord(def) && typeof def["_key"] === "string" ? [def["_key"]] : []));
  let sequence = 0;
  let capabilities = block["markDefs"] === undefined || Array.isArray(block["markDefs"]) ? [...BODY_CAPABILITIES] : [];
  for (const child of block["children"] as unknown[]) {
    if (isRecord(child) && Array.isArray(child["marks"])) {
      for (const mark of child["marks"]) if (typeof mark === "string") keys.add(mark);
    }
  }
  for (const child of block["children"] as unknown[]) {
    if (isPortableTextSpan(child)) {
      children.push(child as PortableTextSpan);
      continue;
    }
    const type = isRecord(child) ? child["_type"] : undefined;
    const mapping: unknown = typeof type === "string" && mappings && Object.hasOwn(mappings, type) ? mappings[type] : undefined;
    if (!isRecord(child) || !isRecord(mapping) || !Array.isArray(mapping["inline"])) {
      if (mapping === undefined && type !== "span") recordUnmapped(coverage, type, "inline");
      capabilities = [];
      continue;
    }
    const declared = mapping["capabilities"];
    if (declared !== undefined && (!Array.isArray(declared) || declared.some((value) => typeof value !== "string" || !BODY_CAPABILITIES.includes(value as BodyCapability)) || new Set(declared).size !== declared.length)) {
      capabilities = [];
      continue;
    }
    const newChildren: PortableTextSpan[] = [];
    const newDefs: MarkDef[] = [];
    let valid = true;
    for (const field of mapping["inline"] as unknown[]) {
      if (!isRecord(field) || (field["kind"] !== "text" && field["kind"] !== "link") || typeof field["field"] !== "string" || !field["field"] || (field["optional"] !== undefined && typeof field["optional"] !== "boolean") || (field["kind"] === "link" && (typeof field["hrefField"] !== "string" || !field["hrefField"]))) { valid = false; break; }
      const value = child[field["field"]];
      const href = field["kind"] === "link" && typeof field["hrefField"] === "string" && field["hrefField"] ? child[field["hrefField"]] : undefined;
      if ((value == null || value === "") && field["optional"] === true && (field["kind"] !== "link" || href == null || href === "")) continue;
      if (typeof value !== "string" || (field["kind"] === "link" && (typeof href !== "string" || !href))) { valid = false; break; }
      if (field["kind"] === "text") newChildren.push({ _type: "span", text: value, marks: [] });
      else {
        let key: string;
        do { key = `aexeo-inline-${sequence++}`; } while (keys.has(key));
        keys.add(key);
        newDefs.push({ _key: key, _type: "link", href });
        newChildren.push({ _type: "span", text: value, marks: [key] });
      }
    }
    if (!valid) { capabilities = []; continue; }
    children.push(...newChildren);
    defs.push(...newDefs);
    if (Array.isArray(declared)) capabilities = intersectCapabilities(capabilities, declared as BodyCapability[]);
  }
  return { block: { ...block, children, markDefs: defs } as PortableTextBlock, capabilities };
}

function isEmdashBlocksArray(
  value: unknown,
  field: string,
): value is Array<Record<string, unknown>> {
  if (!Array.isArray(value) || value.length === 0) return false;
  return value.every(
    (item) =>
      isRecord(item) &&
      typeof item["_type"] === "string" &&
      typeof item["_key"] === "string" &&
      (typeof item["_version"] === "number" || field === "blocks" || field === "body" || field === "content"),
  );
}

// Validate one host mapping at a time. Nested fields are checked when the
// corresponding rows are visited, subject to the same recursion limit.
type MappingField = Exclude<CustomBlockField, { kind: "repeat" }>
  | { kind: "repeat"; field: string; fields: readonly unknown[]; optional?: boolean };

function isMappingField(entry: unknown): entry is MappingField {
  if (!isRecord(entry) || typeof entry.field !== "string" || !entry.field ||
    (entry.optional !== undefined && typeof entry.optional !== "boolean")) return false;
  if (entry.kind === "heading") return entry.level === undefined ||
    (typeof entry.level === "number" && Number.isInteger(entry.level) && entry.level >= 1 && entry.level <= 6);
  if (entry.kind === "link") return typeof entry.hrefField === "string" && entry.hrefField.length > 0;
  if (entry.kind === "repeat") return Array.isArray(entry.fields) && entry.fields.length > 0;
  return entry.kind === "paragraph" || entry.kind === "richText";
}

/** A mapping is a host assertion that its ordered fields cover the rendered body.
 * Unknown block types or malformed values fall back to unverified content. */
function mapCustomBlocks(
  blocks: Array<Record<string, unknown>>,
  mappings: CustomBlockMappings | undefined,
  coverage: UnmappedComponents,
  depth = 0,
): ExtractedBody {
  if (depth > 8) { coverage.truncated = true; return { blocks: [], capabilities: [] }; }
  const unavailable = () => ({ blocks: blocksToPortableText(blocks), capabilities: [] as [] });
  const result: PortableTextBlock[] = [];
  let capabilities = [...BODY_CAPABILITIES];
  const mapFields = (record: Record<string, unknown>, fields: readonly unknown[], depth: number): boolean => {
    if (depth > 8) { coverage.truncated = true; return false; }
    if (fields.length === 0) return false;
    for (const entry of fields) {
      if (!isMappingField(entry)) return false;
      const value = record[entry.field];
      if ((value === undefined || value === null || value === "") && entry.optional === true) {
        // Optional links must not silently discard a destination without its label.
        if (entry.kind === "link" && record[entry.hrefField] != null && record[entry.hrefField] !== "") return false;
        continue;
      }
      if (entry.kind === "richText") {
        if (!Array.isArray(value)) return false;
        if (value.length === 0 || isPortableTextArray(value)) {
          result.push(...value);
        } else if (isMixedPortableTextArray(value) || isEmdashBlocksArray(value, "blocks")) {
          const nested = mapMixedPortableText(value, mappings, coverage, depth + 1);
          result.push(...nested.blocks);
          capabilities = intersectCapabilities(capabilities, nested.capabilities);
        } else {
          return false;
        }
      } else if (entry.kind === "repeat") {
        if (!Array.isArray(value)) return false;
        for (const item of value) {
          if (!isRecord(item) || !mapFields(item, entry.fields, depth + 1)) return false;
        }
      } else if (entry.kind === "link") {
        const href = record[entry.hrefField];
        if (typeof value !== "string" || typeof href !== "string" || !href) return false;
        result.push({
          _type: "block",
          children: [{ _type: "span", text: value, marks: ["link"] }],
          markDefs: [{ _key: "link", _type: "link", href }],
        });
      } else {
        if (typeof value !== "string") return false;
        result.push({ ...portableTextBlock(value, ""), style: entry.kind === "heading" ? `h${entry.level ?? 2}` : "normal" });
      }
    }
    return true;
  };
  for (const block of blocks) {
    const type = String(block["_type"]);
    const mapping: unknown = mappings && Object.hasOwn(mappings, type) ? mappings[type] : undefined;
    let fields: readonly unknown[];
    if (Array.isArray(mapping)) {
      fields = mapping;
    } else if (isRecord(mapping) && Array.isArray(mapping["fields"]) && Array.isArray(mapping["capabilities"])) {
      const declared: unknown[] = mapping["capabilities"];
      if (declared.some((capability) => typeof capability !== "string" || !BODY_CAPABILITIES.includes(capability as BodyCapability)) ||
          new Set(declared).size !== declared.length) return unavailable();
      fields = mapping["fields"];
      capabilities = intersectCapabilities(capabilities, declared as BodyCapability[]);
    } else {
      if (mapping === undefined) recordUnmapped(coverage, type, "block");
      return unavailable();
    }
    // An empty legacy mapping declares the component irrelevant to the body.
    if (fields.length === 0) continue;
    if (!mapFields(block, fields, depth)) return unavailable();
  }
  return bodyWithCapabilities(result, capabilities);
}

function blocksToPortableText(
  blocks: Array<Record<string, unknown>>,
): PortableTextBlock[] {
  const paragraphs: PortableTextBlock[] = [];
  for (const block of blocks) {
    const segments: string[] = [];
    collectText(block, "", segments);
    const text = segments.map((segment) => segment.trim()).filter(Boolean).join(" ");
    if (text.length > 0) {
      paragraphs.push(portableTextBlock(text, stringOrEmpty(block["_key"])));
    }
  }
  return paragraphs;
}

// Fallback text is only a partial, unverified projection. Bound each unknown
// component so malformed or deeply nested host data cannot monopolize a save.
const FALLBACK_MAX_DEPTH = 64;
const FALLBACK_MAX_NODES = 50_000;
const FALLBACK_MAX_CHARS = 1_048_576;

function collectText(value: unknown, key: string, out: string[]): void {
  const active = new WeakSet<object>();
  let nodes = 0;
  let remaining = FALLBACK_MAX_CHARS;
  const visit = (current: unknown, field: string, depth: number): void => {
    if (depth > FALLBACK_MAX_DEPTH || nodes >= FALLBACK_MAX_NODES || remaining <= 0) return;
    nodes++;
    if (typeof current === "string") {
      if (!isStructuralField(field)) {
        const separator = out.length > 0 ? 1 : 0;
        const limit = Math.max(0, remaining - separator);
        let text = current.slice(0, limit);
        // Do not create an invalid lone surrogate when the budget cuts an emoji.
        if (limit < current.length && /[\uD800-\uDBFF]/.test(text.at(-1) ?? "") &&
            /[\uDC00-\uDFFF]/.test(current[limit] ?? "")) text = text.slice(0, -1);
        text = text.trim();
        if (text.length > 0) {
          out.push(text);
          remaining -= text.length + separator;
        }
      }
      return;
    }
    if (!Array.isArray(current) && !isRecord(current)) return;
    if (active.has(current)) return;
    active.add(current);
    if (Array.isArray(current)) {
      for (const item of current) {
        if (nodes >= FALLBACK_MAX_NODES || remaining <= 0) break;
        visit(item, field, depth + 1);
      }
    } else {
      for (const childKey in current) {
        if (nodes >= FALLBACK_MAX_NODES || remaining <= 0) break;
        if (Object.hasOwn(current, childKey) && !isStructuralField(childKey)) {
          visit(current[childKey], childKey, depth + 1);
        }
      }
    }
    active.delete(current);
  };
  visit(value, key, 0);
}

const STRUCTURAL_FIELDS = new Set([
  "_key",
  "_ref",
  "_type",
  "_version",
  "asset",
  "align",
  "alignment",
  "autoplay",
  "color",
  "controls",
  "focalpoint",
  "height",
  "href",
  "id",
  "layout",
  "level",
  "loop",
  "markdefs",
  "marks",
  "mime_type",
  "mimetype",
  "position",
  "rel",
  "size",
  "src",
  "style",
  "target",
  "theme",
  "tone",
  "url",
  "variant",
  "width",
]);

function isStructuralField(key: string): boolean {
  const normalized = key.toLowerCase();
  return normalized.startsWith("_") || STRUCTURAL_FIELDS.has(normalized);
}

function portableTextBlock(text: string, key: string): PortableTextBlock {
  return {
    _type: "block",
    ...(key.length === 0 ? {} : { _key: key }),
    children: [
      {
        _type: "span",
        ...(key.length === 0 ? {} : { _key: `${key}-text` }),
        text,
        marks: [],
      },
    ],
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
