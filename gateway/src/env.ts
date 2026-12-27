import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/** Absolute path of this installation, independent of the caller's cwd. */
export const PROJECT_ROOT = fileURLToPath(new URL("../", import.meta.url));

/** Read the installation's simple .env assignments without changing the process. */
export function readDotEnv(file: string): Record<string, string> {
  const values: Record<string, string> = Object.create(null);
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    return values;
  }
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const separator = line.indexOf("=");
    if (separator <= 0) continue;
    const name = line.slice(0, separator).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) continue;
    let value = line.slice(separator + 1).trim();
    if (value.length >= 2 && ((value.startsWith("'") && value.endsWith("'")) || (value.startsWith('"') && value.endsWith('"')))) {
      value = value.slice(1, -1);
    }
    if (values[name] === undefined) values[name] = value;
  }
  return values;
}

/** Values already in the host environment take precedence over .env defaults. */
export function loadDotEnv(file: string = path.join(PROJECT_ROOT, ".env")): void {
  for (const [name, value] of Object.entries(readDotEnv(file))) {
    if (process.env[name] === undefined) process.env[name] = value;
  }
}
