import type { AdaptedContent } from "./adapter.js";
import type { Finding } from "./types.js";

/** Bind projected positions only to unchanged source blocks or spans. */
export function withCmsSourceLocation(finding: Finding, source: AdaptedContent | undefined): Finding {
  if (finding.aexeo_cms_location !== undefined) {
    finding = { ...finding };
    delete finding.aexeo_cms_location;
  }
  const location = finding.aexeo_source_location;
  if (finding.aexeo_origin !== "content_preset" || !location || !source) return finding;
  const blockPath = source.meta.bodySourcePaths?.[location.block_index];
  const spanPath = source.meta.bodySourceSpanPaths?.[location.block_index]?.[location.span_index];
  const path = blockPath ? [...blockPath, "children", location.span_index, "text"] : spanPath;
  const text = source.document.body?.[location.block_index]?.children[location.span_index]?.text;
  const offset = location.utf16_offset;
  if (!path || typeof text !== "string" || !Number.isSafeInteger(offset) || offset < 0 || offset > text.length ||
      (offset > 0 && offset < text.length && /[\uD800-\uDBFF]/.test(text.charAt(offset - 1)) && /[\uDC00-\uDFFF]/.test(text.charAt(offset)))) return finding;
  return { ...finding, aexeo_cms_location: { path, utf16_offset: offset } };
}
