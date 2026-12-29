import { useEffect, useReducer } from "react";

type State<T> =
  | { status: "loading" }
  | { status: "failed"; error: string }
  | { status: "ready"; data: T; notice: string | null }
  | { status: "refreshing"; data: T };

type Result<T> = { data: T; notice: string | null };
type Action<T> =
  | { type: "invalidate" }
  | { type: "retry" }
  | { type: "refresh" }
  | ({ type: "success"; owner?: State<T> } & Result<T>)
  | { type: "failure"; message: string; owner?: State<T> };

class InvalidStateTransitionError extends Error {
  override name = "InvalidStateTransitionError";
}

export function transition<T>(state: State<T>, action: Action<T>): State<T> {
  // A read can settle between invalidation and React running the cleanup.
  if ("owner" in action && action.owner !== state) return state;
  switch (action.type) {
    case "invalidate":
      return { status: "loading" };
    case "retry":
      if (state.status === "loading") return state;
      if (state.status === "failed") return { status: "loading" };
      break;
    case "refresh":
      if (state.status === "refreshing") return state;
      if (state.status === "ready") return { status: "refreshing", data: state.data };
      break;
    case "success":
      if (state.status === "loading" || state.status === "refreshing") {
        return { status: "ready", data: action.data, notice: action.notice };
      }
      break;
    case "failure":
      if (state.status === "loading") return { status: "failed", error: action.message };
      if (state.status === "refreshing") {
        return { status: "ready", data: state.data, notice: "Refresh failed: " + action.message };
      }
      break;
  }
  throw new InvalidStateTransitionError(action.type + " while " + state.status);
}

// Callers supply stable module functions. One effect owns each request and
// invalidates its completion before the next request or unmount.
export function useResource<T>(
  load: (signal: AbortSignal) => Promise<T>,
  update: (signal: AbortSignal) => Promise<Result<T>>,
) {
  const [state, dispatch] = useReducer(transition<T>, { status: "loading" });
  useEffect(() => {
    const status = state.status;
    if (status !== "loading" && status !== "refreshing") return;
    const controller = new AbortController();
    const { signal } = controller;
    async function request() {
      try {
        const result = status === "loading" ? { data: await load(signal), notice: null } : await update(signal);
        if (!signal.aborted) dispatch({ type: "success", ...result, owner: state });
      } catch (error) {
        if (!signal.aborted) dispatch({ type: "failure", owner: state, message: error instanceof Error ? error.message : String(error) });
      }
    }
    void request();
    return () => controller.abort();
  }, [state, load, update]);

  return {
    state,
    invalidate: () => dispatch({ type: "invalidate" }),
    retry: () => dispatch({ type: "retry" }),
    refresh: () => dispatch({ type: "refresh" }),
  };
}
