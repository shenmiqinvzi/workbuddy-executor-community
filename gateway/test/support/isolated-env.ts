import path from "node:path";
import { loadConfig, type Config } from "../../src/config.js";

/**
 * Build a clean environment for child-process or in-process tests so local
 * registrations under `gateway/data/persistent-service.json` or ambient
 * `WORKBUDDY_*` / `WORKBENCH_*` variables never leak into assertions.
 */
export function buildIsolatedEnv(
  rootDir: string,
  overrides: Record<string, string> = {},
  base: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const clean: NodeJS.ProcessEnv = { ...base };
  for (const key of Object.keys(clean)) {
    if (/^(WORKBUDDY|WORKBENCH)_/i.test(key)) {
      delete clean[key];
    }
  }
  return {
    ...clean,
    WORKBUDDY_SERVICE_CONFIG: path.join(rootDir, "no-service.json"),
    WORKBUDDY_DSH_ENABLED: "0",
    NO_PROXY: "127.0.0.1,localhost",
    ...overrides,
  };
}


/** Apply only the fixture's environment changes and restore them after the test. */
export function applyIsolatedEnv(
  t: { after(fn: () => void): void },
  rootDir: string,
  overrides: Record<string, string> = {},
): void {
  const isolated = buildIsolatedEnv(rootDir, overrides);
  const saved = new Map<string, string | undefined>();
  for (const key of new Set([...Object.keys(process.env), ...Object.keys(isolated)])) {
    if (process.env[key] === isolated[key]) continue;
    saved.set(key, process.env[key]);
  }
  t.after(() => {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  for (const key of saved.keys()) {
    const value = isolated[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

/** Config objects never read the registration until a consumer uses this path. */
export function loadIsolatedConfig(rootDir: string): Config {
  return { ...loadConfig(), serviceConfigFile: path.join(rootDir, "no-service.json") };
}
