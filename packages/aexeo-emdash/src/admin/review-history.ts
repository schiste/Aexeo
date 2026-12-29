import type { HistoryEvent } from "./payloads.js";

export type HistoryState =
  | { status: "idle" }
  | { status: "loading"; version: number }
  | { status: "available"; events: readonly HistoryEvent[] }
  | { status: "failed"; message: string };

type Action =
  | { type: "clear" }
  | { type: "load"; version: number }
  | { type: "available"; version: number; events: readonly HistoryEvent[] }
  | { type: "failed"; version: number; message: string };

export const initialHistory: HistoryState = { status: "idle" };

export function assertNever(_value: never): never {
  throw new Error("Unexpected review history state or action");
}

export function reviewHistory(state: HistoryState, action: Action): HistoryState {
  switch (action.type) {
    case "clear":
      return initialHistory;
    case "load":
      return { status: "loading", version: action.version };
    case "available":
    case "failed":
      // Changing selection, saving a review or starting a new read supersedes this one.
      if (state.status !== "loading" || state.version !== action.version) return state;
      return action.type === "available"
        ? { status: "available", events: action.events }
        : { status: "failed", message: action.message };
    default:
      return assertNever(action);
  }
}
