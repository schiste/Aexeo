import { emitTelemetry } from "./telemetry.js";

// Some host integrations supply only a subset of the logging methods.
type Logger = Partial<Record<"info" | "warn" | "error", (message: string, data?: unknown) => void>>;

export function hostLog(log: Logger | undefined, level: keyof Logger, ...args: [message: string, data?: unknown]): void {
  emitTelemetry((values) => log?.[level]?.(...values), args);
}
