import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearSweepSteps, registerSweepStep, registeredSweepSteps, runSweepOnce, startMaintenanceSweeper } from "../../src/remote/sweeper.js";

describe.sequential("maintenance sweeper", () => {
  beforeEach(() => {
    process.env.HERMES_EMBEDDING_PROVIDER = "disabled";
    delete process.env.OPENAI_API_KEY;
    delete process.env.HERMES_EMBEDDING_API_KEY;
    clearSweepSteps();
  });

  afterEach(() => {
    clearSweepSteps();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("runs steps in order and a throwing step does not stop the others", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const order: string[] = [];
    registerSweepStep("first", async () => {
      order.push("first");
      throw new TypeError("boom with private text");
    });
    registerSweepStep("second", async () => {
      order.push("second");
    });
    await runSweepOnce();
    expect(order).toEqual(["first", "second"]);
    expect(JSON.parse(String(warn.mock.calls[0]![0]))).toEqual({ event: "sweep_step_failed", step: "first", error: "TypeError" });
    expect(String(warn.mock.calls[0]![0])).not.toContain("private");
  });

  it("logs allow-listed configuration messages so the cause is visible", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    registerSweepStep("embeddings", async () => {
      throw new Error("HERMES_EMBEDDING_DIMENSIONS must be 1536 for the life archive.");
    });
    await runSweepOnce();
    expect(JSON.parse(String(warn.mock.calls[0]![0]))).toEqual({
      event: "sweep_step_failed",
      step: "embeddings",
      error: "HERMES_EMBEDDING_DIMENSIONS must be 1536 for the life archive."
    });
  });

  it("replaces a step registered twice under the same name", () => {
    registerSweepStep("embeddings", async () => 1);
    registerSweepStep("embeddings", async () => 2);
    expect(registeredSweepSteps()).toEqual(["embeddings"]);
  });

  it("is single-flight: a tick during a running sweep is skipped", async () => {
    vi.useFakeTimers();
    let release: () => void = () => {};
    const step = vi.fn(() => new Promise<void>((resolve) => (release = resolve)));
    registerSweepStep("slow", step);
    const stop = startMaintenanceSweeper(1);
    await vi.advanceTimersByTimeAsync(1_000);
    await vi.advanceTimersByTimeAsync(1_000);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(step).toHaveBeenCalledTimes(1);
    release();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(step).toHaveBeenCalledTimes(2);
    stop();
    release();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(step).toHaveBeenCalledTimes(2);
  });

  it("does nothing when the interval is 0", async () => {
    vi.useFakeTimers();
    const step = vi.fn(async () => {});
    registerSweepStep("never", step);
    const stop = startMaintenanceSweeper(0);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(step).not.toHaveBeenCalled();
    stop();
  });
});
