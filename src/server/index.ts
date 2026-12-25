import { loadConfig } from "../config/env.js";
import { assertSchemaReady } from "../db/client.js";
import { registerBlobExtractionSweepStep } from "../remote/blobs.js";
import { embeddingBridge } from "../remote/embeddingBridge.js";
import { registerEmbeddingSweepStep } from "../remote/embeddingPipeline.js";
import { registerProjectEntitySweepStep } from "../remote/entities.js";
import { startMaintenanceSweeper } from "../remote/sweeper.js";
import { createApp } from "./app.js";

const config = loadConfig();
await assertSchemaReady();

let stopSweeper: () => void = () => {};

const server = createApp().listen(config.port, config.host, () => {
  console.log(`Life Archive server listening on http://${config.host}:${config.port}`);
  // The embedding step runs only with an explicit, enabled HERMES_EMBEDDING_PROVIDER.
  registerEmbeddingSweepStep(config);
  // Project entity links for events written without them (Python plugin, imports): always on.
  registerProjectEntitySweepStep();
  // Text extraction of uploaded blobs (pending rows, two per tick): only with a blob store.
  registerBlobExtractionSweepStep(config);
  if (config.sweepIntervalSeconds > 0) stopSweeper = startMaintenanceSweeper(config.sweepIntervalSeconds);
});

if (config.embeddingProvider === "worker") {
  embeddingBridge.attach(server, {
    tokenSha256: config.embeddingWorkerTokenSha256!,
    model: config.embeddingModel,
    dimensions: config.embeddingDimensions
  });
}

function shutdown() {
  stopSweeper();
  embeddingBridge.close();
  server.close(() => process.exit(0));
}

process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
