import { post } from "./api.js";
import {
  isManifestData, isManifestPrompt, isManifestSaved, isPresenceData, isValidationResult,
} from "./payloads.js";

export function loadManifest(signal?: AbortSignal) {
  return post("facts", { kind: "data" }, isManifestData, signal);
}

export function loadManifestPrompt(signal?: AbortSignal) {
  return post("facts", { kind: "prompt" }, isManifestPrompt, signal);
}

export function validateManifest(draft: string, signal?: AbortSignal) {
  return post("facts", { kind: "validate", manifest_json: draft }, isValidationResult, signal);
}

export function saveManifest(draft: string, signal?: AbortSignal) {
  return post("facts", { kind: "save", manifest_json: draft }, isManifestSaved, signal);
}

export function loadPresence(kind: "data" | "refresh", signal?: AbortSignal) {
  return post("presence", { kind }, isPresenceData, signal);
}
