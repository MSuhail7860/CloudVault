import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { config as loadDotenv } from "dotenv";
import { defineConfig } from "vitest/config";
import {
  readIntegrationEnvironment,
  toChildEnvironment,
} from "./src/integration/integrationEnvironment.js";
import { INTEGRATION_TEST_TIMEOUT_MS } from "./src/integration/integrationTimeout.js";

const backendRoot = dirname(fileURLToPath(import.meta.url));
const environmentFile = resolve(backendRoot, ".env.integration");
const loadedEnvironment = loadDotenv({
  path: environmentFile,
  override: false,
});

if (
  loadedEnvironment.error &&
  (loadedEnvironment.error as NodeJS.ErrnoException).code !== "ENOENT"
) {
  throw new Error("Could not load the integration environment file");
}

const integrationEnvironment = readIntegrationEnvironment();
const childEnvironment = toChildEnvironment(integrationEnvironment);
delete process.env.DATABASE_URL_UNPOOLED;
Object.assign(process.env, childEnvironment);

export default defineConfig({
  test: {
    include: ["src/integration/**/*.test.ts"],
    testTimeout: INTEGRATION_TEST_TIMEOUT_MS,
    hookTimeout: INTEGRATION_TEST_TIMEOUT_MS,
    teardownTimeout: INTEGRATION_TEST_TIMEOUT_MS,
  },
});
