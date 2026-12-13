import { EventEmitter } from "node:events";
import type express from "express";
import { describe, expect, it, vi } from "vitest";
import { attachUploadSlot, holdUploadSlot } from "../../src/server/uploadSlot.js";

function fakeRes(): express.Response {
  const emitter = new EventEmitter();
  return Object.assign(emitter, { locals: {} }) as unknown as express.Response;
}

describe("upload single-flight slot", () => {
  it("a client disconnect while the handler works does not free the slot; the handler's finally does", () => {
    const res = fakeRes();
    const release = vi.fn();
    attachUploadSlot(res, release);
    const done = holdUploadSlot(res);
    res.emit("close");
    expect(release).not.toHaveBeenCalled();
    done();
    expect(release).toHaveBeenCalledTimes(1);
  });

  it("a disconnect before any handler ran frees the slot", () => {
    const res = fakeRes();
    const release = vi.fn();
    attachUploadSlot(res, release);
    res.emit("close");
    expect(release).toHaveBeenCalledTimes(1);
  });

  it("is a no-op on routes without a slot", () => {
    expect(() => holdUploadSlot(fakeRes())()).not.toThrow();
  });
});
