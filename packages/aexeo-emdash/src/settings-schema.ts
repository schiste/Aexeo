import { validateMetadataFieldsByCollection, type CustomBlockMappings, type MetadataFields } from "./adapter.js";
import { isObject } from "./json.js";

function isField(entry: unknown, inline: boolean, depth = 0): boolean {
  if (depth > 8 || !isObject(entry) || typeof entry.field !== "string" || !entry.field
    || (entry.optional !== undefined && typeof entry.optional !== "boolean")) return false;
  if (entry.kind === "link") return typeof entry.hrefField === "string" && entry.hrefField.length > 0;
  if (inline) return entry.kind === "text";
  if (entry.kind === "heading") return entry.level === undefined
    || (typeof entry.level === "number" && Number.isInteger(entry.level) && entry.level >= 1 && entry.level <= 6);
  if (entry.kind === "repeat") return Array.isArray(entry.fields) && entry.fields.length > 0
    && entry.fields.every(field => isField(field, false, depth + 1));
  return entry.kind === "paragraph" || entry.kind === "richText";
}

function capabilities(value: unknown): boolean {
  return Array.isArray(value) && new Set(value).size === value.length
    && value.every(name => name === "text" || name === "headings" || name === "paragraphs" || name === "links");
}

export function isBlockMappings(value: unknown): value is CustomBlockMappings {
  return isObject(value) && Object.values(value).every(mapping => {
    // An empty legacy mapping marks a component irrelevant to the body.
    if (Array.isArray(mapping)) return mapping.every(field => isField(field, false));
    if (!isObject(mapping)) return false;
    if (Array.isArray(mapping.inline)) return mapping.inline.every(field => isField(field, true))
      && (mapping.capabilities === undefined || capabilities(mapping.capabilities));
    return Array.isArray(mapping.fields) && mapping.fields.every(field => isField(field, false))
      && capabilities(mapping.capabilities);
  });
}

export function isFieldSelection<T>(value: unknown, validField: (input: unknown) => input is T): value is Record<string, readonly T[]> {
  return isObject(value) && Object.values(value).every(fields =>
    Array.isArray(fields) && fields.length > 0 && fields.every(validField));
}

export function assertMetadataFields(value: unknown): asserts value is Record<string, MetadataFields> {
  if (value === undefined) throw new Error("Missing metadata fields");
  validateMetadataFieldsByCollection(value);
}
