// HTTP route handler for the /facts admin page.
//
// Four operations multiplexed onto one POST endpoint via a "kind" field
// in the JSON body:
//
//   { kind: "data" }                       — read current manifest from KV
//   { kind: "prompt" }                     — generate the LLM authoring prompt
//   { kind: "validate", manifest_json }    — validate a pasted manifest
//   { kind: "save",     manifest_json }    — validate then persist on success
//
// Multiplexing onto one route keeps emdash's plugin route surface small
// (each top-level handler costs a route declaration in the descriptor).
// A four-route fan-out would also work but adds churn for marginal benefit.

import { PluginRouteError } from "emdash";

import { isObject, parseJson } from "./json.js";
import { parseFactValidationResult, passesManifestShape } from "./facts-schema.js";
import type { SandboxCtx } from "./plugin.js";
import { readAllDocuments, readStoredFacts } from "./plugin.js";
import { saveManifest } from "./manifest-state.js";
import {
  generateFactsPrompt,
  validateFactsManifest,
} from "./wasm-init.js";

interface RouteContext extends SandboxCtx {
  input?: unknown;
}

// Route handler contract: return RAW data; emdash's route registry
// wraps the return value as `{ data: <result> }` once at the wire
// boundary. Returning `{ data: ... }` here would double-wrap, and
// the React caller's single-unwrap (`body.data`) would surface
// `{ data: ... }` to the consumer where the actual payload was
// expected — that's the bug that shipped 0.8.0/0.8.1 and crashed
// the Facts component with a `draft.trim()` on undefined.
//
// Errors must be signalled via `throw PluginRouteError.<kind>(...)`,
// not by returning `{ error: ... }`. The registry only treats thrown
// PluginRouteErrors as failures; a returned `{ error: ... }` flows
// through the success path and silently masquerades as data.
export async function handleFactsRoute(ctx: RouteContext): Promise<unknown> {
  const body = isObject(ctx.input) ? ctx.input : {};
  switch (body.kind) {
    case "data":
      return await handleData(ctx);
    case "prompt":
      return await handlePrompt(ctx);
    case "validate":
    case "save": {
      if (typeof body.manifest_json !== "string" || body.manifest_json.length === 0) {
        throw PluginRouteError.badRequest("manifest_json field is required");
      }
      let parsed: unknown;
      try {
        parsed = parseJson(body.manifest_json);
      } catch (cause) {
        throw withCause(PluginRouteError.badRequest("manifest_json is not json. Check the syntax and try again."), cause);
      }
      return body.kind === "validate"
        ? await handleValidate(ctx, body.manifest_json)
        : await handleSave(ctx, body.manifest_json, parsed);
    }
    default:
      throw PluginRouteError.badRequest(
        `unknown facts route kind: ${String(body.kind)}`,
      );
  }
}

// PluginRouteError serializes details to clients. Retain the cause only on
// the server error, using the same non-enumerable property as ErrorOptions.
function withCause(error: PluginRouteError, cause: unknown): PluginRouteError {
  return Object.defineProperty(error, "cause", { value: cause, writable: true, configurable: true });
}

async function requireOperation<T>(operation: () => Promise<T>, message: string): Promise<T> {
  try {
    return await operation();
  } catch (cause) {
    throw withCause(PluginRouteError.internal(message), cause);
  }
}

async function handleData(ctx: SandboxCtx): Promise<unknown> {
  const manifest = await requireOperation(() => readStoredFacts(ctx.kv), "Stored manifest is unavailable.");
  return {
    manifest,
    // The presence flag lets the React component branch on
    // "show authoring CTA" vs "show 'manifest stored' state" without
    // having to introspect the manifest shape.
    present: manifest !== null,
  };
}

async function handlePrompt(ctx: SandboxCtx): Promise<unknown> {
  const documents = await requireOperation(() => readAllDocuments(ctx.kv), "Indexed documents are unavailable.");
  if (documents.length === 0) {
    throw PluginRouteError.badRequest(
      "no documents indexed yet — click Refresh on the Findings page first, then come back to author the manifest",
    );
  }
  const prompt = await requireOperation(() => generateFactsPrompt(JSON.stringify(documents)), "Manifest prompt is unavailable.");
  return { prompt };
}

async function handleValidate(ctx: SandboxCtx, manifest: string) {
  const documents = await requireOperation(() => readAllDocuments(ctx.kv), "Indexed documents are unavailable.");
  try {
    const raw = await validateFactsManifest(manifest, JSON.stringify(documents));
    return parseFactValidationResult(raw);
  } catch (cause) {
    throw withCause(PluginRouteError.badRequest("Invalid manifest validation response. Check the manifest and try again."), cause);
  }
}

async function handleSave(ctx: SandboxCtx, manifest: string, parsed: unknown): Promise<unknown> {
  // Always validate the exact string being saved, even after a successful preview.
  const { validation } = await handleValidate(ctx, manifest);
  if (!passesManifestShape(validation)) {
    throw PluginRouteError.badRequest(
      `manifest does not pass shape validation: ${validation.errors.slice(0, 3).join("; ")}`,
    );
  }
  if (!isObject(parsed)) throw PluginRouteError.badRequest("manifest must be an object");
  await requireOperation(() => saveManifest(ctx.kv, parsed), "Manifest storage is unavailable. Reload to check the saved version.");
  return { saved: true };
}
