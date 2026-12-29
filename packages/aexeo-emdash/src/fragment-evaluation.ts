import { fragmentPaths, type FragmentPaths } from "./fragment-paths.js";
import { isObject } from "./json.js";
import { projectPresetFindings } from "./gate-projection.js";
import { adaptContentItem, type CustomBlockMappings, type EmdashContentItem } from "./adapter.js";
import type { ContentPresetOptions } from "./content-evaluator.js";
import type { ContentReport } from "./content.js";
import { selectFragmentPreset } from "./fragment-selection.js";
import { fragmentListStructureAttested } from "./list-structure-attestation.js";
import { withCmsSourceLocation } from "./cms-source-location.js";
import type { EmdashDocument, Finding } from "./types.js";

/** Independent field results, not part of the whole-document assessment. */
export type FragmentAssessment =
  | { field: string; preset: string; status: "not_checked"; reason: "fragment_source_unavailable" | "fragment_field_unavailable" | "fragment_evaluation_failed" | "fragment_preset_invalid" | "fragment_configuration_invalid" }
  | { field: string; preset: string; status: "evaluated"; report: ContentReport; findings: Finding[] };

/** Project each configured field independently. */
export async function evaluateFragments(
  document: EmdashDocument, collection: string, item: EmdashContentItem | undefined,
  preset: ContentPresetOptions, evaluate: (document: EmdashDocument, name: string, sources?: Record<string, string>, field?: string) => Promise<ContentReport>,
  blockMappings?: CustomBlockMappings,
): Promise<FragmentAssessment[]> {
  const configured = preset.fragmentFieldsByCollection;
  if (!configured || !Object.hasOwn(configured, collection) || (preset.collections && !preset.collections.includes(collection))) return [];
  const fields = configured[collection];
  if (!isObject(fields)) return [{ field: "*", preset: "", status: "not_checked", reason: "fragment_configuration_invalid" }];
  const source = item?.type === collection && isObject(item.data) ? item : undefined;
  const assessments: FragmentAssessment[] = [];
  const names = Object.keys(fields);
  // withContentPreset owns a private structured clone for this evaluation.
  // Never reuse the index across captures, even for the same item and route.
  const paths: FragmentPaths | undefined = names.length > 1 ? {} : undefined;
  for (const [position, field] of names.entries()) {
    const name = selectFragmentPreset(preset, collection, field);
    if (!name) {
      assessments.push({ field, preset: "", status: "not_checked", reason: "fragment_preset_invalid" });
      continue;
    }
    if (!source) {
      assessments.push({ field, preset: name, status: "not_checked", reason: "fragment_source_unavailable" });
      continue;
    }
    if (!Object.hasOwn(source.data, field)) {
      assessments.push({ field, preset: name, status: "not_checked", reason: "fragment_field_unavailable" });
      continue;
    }
    try {
      const options = { route: document.route, contentFields: [field], blockMappings, [fragmentPaths]: paths };
      const adapted = adaptContentItem(source, options);
      // Original blocks and spans can be returned by reference. Keep an
      // evaluator's writes out of the snapshot used by subsequent fields.
      if (paths?.index && position + 1 < names.length && adapted.document.body) {
        try {
          adapted.document.body = structuredClone(adapted.document.body);
        } catch {
          // A non-cloneable host extension invalidates reuse. The ordinary
          // fragment evaluator can still process the original projection.
          paths.index = null;
        }
      }
      if (fragmentListStructureAttested(preset.fragmentListStructureCompleteByCollection, collection, field)) {
        adapted.document.list_structure_complete = true;
      }
      // A fragment is not an observed rendered page or a page metadata source.
      adapted.document.observed_metadata_fields = [];
      delete adapted.document.description_source_observed;
      // oxlint-disable-next-line no-await-in-loop -- Preserve private fragment provider order and one in-flight evaluation per document.
      const report = await evaluate(adapted.document, name, preset.sources, field);
      const findings = projectPresetFindings(report).map(finding => withCmsSourceLocation(finding, adapted));
      assessments.push({ field, preset: name, status: "evaluated", report, findings });
    } catch {
      // Preserve the main document result; exception details may contain content.
      assessments.push({ field, preset: name, status: "not_checked", reason: "fragment_evaluation_failed" });
    }
  }
  return assessments;
}
