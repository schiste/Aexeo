import { isObject } from "./json.js";

// Some hosts only expose text(). Start cancellation without making the
// caller wait for the remote stream to close or replacing its original error.
export async function cancelUnusedBody(response: object): Promise<void> {
  try {
    if (!("body" in response) || ("bodyUsed" in response && response.bodyUsed)) return;
    const body = response.body;
    if (isObject(body) && typeof body.cancel === "function") await body.cancel();
  } catch {
    // A locked or already failed stream can reject cancellation.
    return;
  }
}
