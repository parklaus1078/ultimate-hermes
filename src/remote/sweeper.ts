// In-process maintenance sweeper: named steps (embeddings in P02; later packages add more) run
// sequentially every HERMES_SWEEP_INTERVAL_SECONDS. A failing step never stops the others and a
// slow sweep is never overlapped by the next tick.
import { loadConfig } from "../config/env.js";

type SweepStep = { name: string; fn: () => Promise<unknown> };

const steps: SweepStep[] = [];

/** Registers (or replaces, by name) a maintenance step. */
export function registerSweepStep(name: string, fn: () => Promise<unknown>): void {
  const existing = steps.findIndex((step) => step.name === name);
  if (existing >= 0) steps[existing] = { name, fn };
  else steps.push({ name, fn });
}

export function registeredSweepSteps(): string[] {
  return steps.map((step) => step.name);
}

/** Removes every registered step (tests). */
export function clearSweepSteps(): void {
  steps.length = 0;
}

/**
 * Error text that is safe to log: allow-listed provider and configuration messages (they carry no
 * archive content or secrets), otherwise only the error name.
 */
export function safeErrorText(error: unknown): string {
  if (!(error instanceof Error)) return "unknown";
  if (/^(Embedding |Missing embedding API key|HERMES_EMBEDDING_)/.test(error.message)) return error.message.slice(0, 300);
  return error.name || "Error";
}

/** Runs every step once, in registration order. Each failure is one JSON warn line. */
export async function runSweepOnce(): Promise<void> {
  for (const step of [...steps]) {
    try {
      await step.fn();
    } catch (error) {
      console.warn(
        JSON.stringify({ event: "sweep_step_failed", step: step.name, error: safeErrorText(error) })
      );
    }
  }
}

/**
 * Starts the periodic sweeper (no-op when the interval is 0). Single-flight: a tick that fires
 * while the previous sweep still runs is skipped. The timer is unref'd. Returns a stop function.
 */
export function startMaintenanceSweeper(intervalSeconds: number = loadConfig().sweepIntervalSeconds): () => void {
  if (!(intervalSeconds > 0)) return () => {};
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      await runSweepOnce();
    } finally {
      running = false;
    }
  };
  const timer = setInterval(() => {
    void tick();
  }, intervalSeconds * 1000);
  timer.unref();
  return () => clearInterval(timer);
}
