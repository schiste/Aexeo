// A namespace object is the finest shared identity exposed by the host. This
// orders commits in one isolate. Separate clients still need snapshot checks.
// Never nest acquisition or wait for an evaluator while holding the queue.
const tails = new WeakMap<object, Promise<void>>();

export async function withKvWrite<T>(kv: object, operation: () => Promise<T>): Promise<T> {
  const prior = tails.get(kv);
  let release: (() => void) | undefined;
  const promise = new Promise<void>((resolve) => { release = resolve; });
  tails.set(kv, promise);
  try {
    if (prior) await prior;
    return await operation();
  } finally {
    if (tails.get(kv) === promise) tails.delete(kv);
    release?.();
  }
}
