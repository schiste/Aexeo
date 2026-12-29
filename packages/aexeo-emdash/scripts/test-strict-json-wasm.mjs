// Exercise the generated bindings directly. JSON.stringify in the public JS
// wrappers would erase duplicate keys before they reach the Rust decoder.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import * as bridge from "../wasm/aexeo_emdash_bridge_bg.js";

const bytes = await readFile(new URL("../wasm/aexeo_emdash_bridge_bg.wasm", import.meta.url));
const { instance } = await WebAssembly.instantiate(bytes, { "./aexeo_emdash_bridge_bg.js": bridge });
bridge.__wbg_set_wasm(instance.exports);
instance.exports.__wbindgen_start();

const document = { route: "/post", title: "Post", body: [], cms_extension: { vendor: true } };
const json = JSON.stringify(document);
const projection = JSON.parse(bridge.projectLinkDestinations(json));
assert.deepEqual(projection.document, document);
assert.equal(bridge.projectLinkDestinations(JSON.stringify({ ...document, body_capabilities: [] })), "null");

for (const invoke of [
  () => bridge.evaluateDocuments('[{"route":"/post","title":"Post","meta":{"tag":"a","tag":"b"}}]'),
  () => bridge.evaluateDocuments("[]", '{"profile":"a","profile":"b"}'),
  () => bridge.validateFactsManifest('{"site":"a","site":"b"}', "[]"),
  () => bridge.projectContentInput('{"route":"/post","title":"Post","meta":{"tag":"a","tag":"b"}}'),
  () => bridge.projectContentInput(json, '{"source":"x","source":"y"}'),
  () => bridge.evaluateContentCollection('{"documents":[],"complete":false,"complete":true}', "article"),
  () => bridge.evaluateContent(json, "article", '{"extra":"x","extra":"y"}'),
  () => bridge.evaluateContent(json, "article", null, '{"source":"x","source":"y"}'),
  () => bridge.evaluateContent(json, "article", null, null, '[{"input":{"id":"a","id":"b"}}]'),
  () => bridge.evaluateContent(json, "article", null, null, null, '{"document":{"id":"a","id":"b"}}'),
]) {
  assert.throws(invoke, /duplicate JSON field/);
}

for (const body_capabilities of [null, "text", [false], ["text", "unknown"]]) {
  const malformed = { ...document, body_capabilities };
  assert.throws(() => bridge.projectContentAdapter(JSON.stringify(malformed)), /body_capabilities/);
  assert.throws(() => bridge.evaluateContentCollection(JSON.stringify([malformed]), "article"), /body_capabilities/);
}
for (const list_structure_complete of [null, "false", 1]) {
  const malformed = { ...document, list_structure_complete };
  assert.throws(() => bridge.projectContentInput(JSON.stringify(malformed)), /list_structure_complete/);
}
