// Run against the built public entry, including the actual Node loader and glue.
import assert from "node:assert/strict";
import { projectContentInput, projectLinkDestinations } from "../dist/content.js";

const Instance = WebAssembly.Instance;
const failure = new Error("temporary instance failure");
let attempts = 0;
const documents = Array.from({ length: 10 }, (_, i) => ({ route: "/page-" + i, title: "Page " + i, body: [] }));
const burst = () => documents.map((document, i) => i % 2 === 0
  ? projectLinkDestinations(document).then(value => value?.document.route)
  : projectContentInput(document).then(value => value.id));

try {
  WebAssembly.Instance = class extends Instance {
    constructor(module, imports) {
      // Count the bridge's explicit imports object. Newer Node versions
      // additionally create a null-prototype object during ESM probing.
      if (Object.getPrototypeOf(imports) === Object.prototype && ++attempts === 1) throw failure;
      super(module, imports);
    }
  };
  const failed = await Promise.allSettled(burst());
  assert.equal(attempts, 1);
  for (const result of failed) {
    assert.equal(result.status, "rejected");
    assert.equal(result.reason, failure);
  }
  for (const results of await Promise.all([Promise.all(burst()), Promise.all(burst())])) {
    assert.deepEqual(results, documents.map(document => document.route));
  }
  assert.equal((await projectContentInput(documents[0])).id, documents[0].route);
  assert.equal(attempts, 2);
} finally {
  WebAssembly.Instance = Instance;
}
console.log("WASM initialization coalesces cold calls, retries once and keeps projections separate");
