// Browser shims may expose a process object without an environment.
function evaluatorHost(runtime: { env?: Record<string, string | undefined> }): string | undefined {
  return runtime.env?.AEXEO_EVALUATOR_HOST;
}

// Read at descriptor creation or isolate startup. The Node process global is
// absent in a Worker Loader isolate and the public host is optional there.
export function readEvaluatorHost(explicit?: string): string | null {
  const host = (explicit ?? (typeof process === "undefined"
    ? undefined
    : evaluatorHost(process)))?.trim();
  if (!host) return null;

  // Allow the host's documented wildcard syntax, without accepting a URL
  // or user information in the descriptor's public outbound allowlist.
  const name = host.startsWith("*.") ? host.slice(2) : host;
  if (!name || /[\s\\/?#@*%]/.test(name)) throw new Error("Invalid evaluator host");
  try {
    new URL("https://" + name);
  } catch {
    // A native URL error may include the original input.
    throw new Error("Invalid evaluator host");
  }
  return host;
}
