import { useEffect, useRef } from "react";

type Slot = { current: AbortController | null };

export function cancelRequest(slot: Slot) {
  const previous = slot.current;
  slot.current = null;
  previous?.abort();
}

export function useRequestSlot() {
  const slot = useRef<AbortController | null>(null);
  useEffect(() => () => cancelRequest(slot), []);
  return slot;
}

// Claim synchronously, including the interval before React renders disabled controls.
export async function runExclusive(slot: Slot, command: (signal: AbortSignal) => Promise<void>) {
  if (slot.current) return;
  const controller = new AbortController();
  slot.current = controller;
  try {
    await command(controller.signal);
  } finally {
    if (slot.current === controller) slot.current = null;
  }
}

// Only reads may replace an active request. A transport may complete despite cancellation.
export function readLatest<T>(
  slot: Slot,
  read: (signal: AbortSignal) => Promise<T>,
  accept: (result: T) => void,
  fail: (error: unknown) => void,
) {
  cancelRequest(slot);
  return runExclusive(slot, async signal => {
    let result: T;
    try {
      result = await read(signal);
    } catch (error) {
      if (!signal.aborted) fail(error);
      return;
    }
    if (!signal.aborted) accept(result);
  });
}
