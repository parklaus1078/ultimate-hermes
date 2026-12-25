// Per-process upload single-flight slot. The guard middleware takes the slot; the route handler
// holds it while it stores and persists the blob, so a client that disconnects mid-ingest does
// not free the slot for a parallel upload. 'finish' releases it; 'close' only when no handler
// is working (e.g. the body upload was aborted before the handler ran).
import type express from "express";

type UploadSlot = { busy: boolean; release: () => void };

const SLOT_KEY = "uploadSlot";

/** Attaches the taken slot to the response and wires the release events. */
export function attachUploadSlot(res: express.Response, release: () => void): void {
  const slot: UploadSlot = { busy: false, release };
  res.locals[SLOT_KEY] = slot;
  res.once("finish", release);
  res.once("close", () => {
    if (!slot.busy) release();
  });
}

/**
 * Marks the slot busy for the handler's work. Returns the function to call in a finally block;
 * it releases the slot (idempotent with 'finish'). A no-op without a slot (non-upload routes).
 */
export function holdUploadSlot(res: express.Response): () => void {
  const slot = res.locals[SLOT_KEY] as UploadSlot | undefined;
  if (!slot) return () => {};
  slot.busy = true;
  return () => {
    slot.busy = false;
    slot.release();
  };
}
