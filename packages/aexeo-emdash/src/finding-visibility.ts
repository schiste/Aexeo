import { isCmsObservableFinding } from "./cms-coverage.js";
import { isSiteGraphFinding } from "./plugin.js";
import type { Finding } from "./types.js";

// A failed site check invalidates graph evidence. A preset can legitimately
// reuse a graph rule ID, so both checks must consider the finding's origin.
export function isVisibleFinding(finding: Finding, bodyComplete: boolean, sitewideFailed: boolean): boolean {
  return isCmsObservableFinding(finding, bodyComplete) && !(sitewideFailed && isSiteGraphFinding(finding));
}
