#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * P24: one reproducible count of what actually ships. The lock file is the only
 * input: `npm ci --omit=dev` installs the production closure of the root
 * dependencies, so the inventory is that closure, not every entry the lock file
 * happens to contain.
 *
 * Two numbers were being quoted for the same package (91 and 94). Both were
 * "the lock file" in someone's head; only one of them is the shipping set. This
 * script reports all three counts so the difference is a stated rule instead of
 * a remembered number:
 *
 *   production  the runtime closure of dependencies (+ optionalDependencies)
 *   devOnly     entries reachable only through devDependencies
 *   all         every package entry in the lock file
 *
 * Usage:
 *   node scripts/third-party-inventory.mjs            # print the recomputed inventory
 *   node scripts/third-party-inventory.mjs --check     # compare with the committed file, exit 1 on drift
 *   node scripts/third-party-inventory.mjs --write     # rewrite the committed file
 */

export const INVENTORY_PATH = "docs/forward/WB41_THIRD_PARTY_INVENTORY.json";
const COPYLEFT = /^(A|L|)GPL|MPL|CDDL|EPL|OSL|SSPL|CPL/i;

function walk(lock, roots) {
  const entries = lock.packages ?? {};
  const seen = new Set();
  const visit = name => {
    const key = `node_modules/${name}`;
    const entry = entries[key];
    if (!entry || seen.has(key)) return;
    seen.add(key);
    for (const dependency of Object.keys(entry.dependencies ?? {})) visit(dependency);
    for (const dependency of Object.keys(entry.optionalDependencies ?? {})) visit(dependency);
  };
  for (const root of roots) visit(root);
  return [...seen].sort();
}

function describe(lock, key) {
  const entry = lock.packages[key];
  const name = key.slice(key.lastIndexOf("node_modules/") + "node_modules/".length);
  return { package: name, version: entry.version ?? "0.0.0", license: entry.license ?? "UNKNOWN" };
}

export function inventoryFrom(lock, options = {}) {
  const root = lock.packages?.[""] ?? {};
  const productionKeys = walk(lock, Object.keys(root.dependencies ?? {}));
  const productionPlusOptional = walk(lock, [...Object.keys(root.dependencies ?? {}), ...Object.keys(root.optionalDependencies ?? {})]);
  const devKeys = walk(lock, Object.keys(root.devDependencies ?? {}));
  const devOnlyKeys = devKeys.filter(key => !productionPlusOptional.includes(key));
  const allKeys = Object.keys(lock.packages ?? {}).filter(key => key !== "").sort();
  const packages = productionPlusOptional.map(key => describe(lock, key));
  const licenses = {};
  for (const entry of packages) licenses[entry.license] = (licenses[entry.license] ?? 0) + 1;
  return {
    generatedAt: options.now ?? new Date().toISOString(),
    source: "gateway/package-lock.json",
    lockfileVersion: lock.lockfileVersion,
    scope: "runtime (npm ci --omit=dev): the production closure of dependencies and optionalDependencies",
    countingRule: {
      production: productionPlusOptional.length,
      declaredDependencies: Object.keys(root.dependencies ?? {}).length,
      optionalDependencies: Object.keys(root.optionalDependencies ?? {}).length,
      devOnly: devOnlyKeys.length,
      allLockEntries: allKeys.length,
      note: "Quoted package counts differ only because of the set chosen: production closure ships, dev-only entries do not, and allLockEntries counts every node_modules entry including copies hoisted for dev tooling.",
    },
    count: packages.length,
    licenses,
    packages,
  };
}

function compare(committed, fresh) {
  const problems = [];
  if (committed.count !== fresh.count) problems.push(`count ${committed.count} != ${fresh.count}`);
  if (JSON.stringify(committed.licenses) !== JSON.stringify(fresh.licenses)) problems.push("license histogram changed");
  const before = (committed.packages ?? []).map(p => `${p.package}@${p.version} ${p.license}`).join("\n");
  const after = fresh.packages.map(p => `${p.package}@${p.version} ${p.license}`).join("\n");
  if (before !== after) problems.push("package list changed");
  for (const entry of fresh.packages) {
    if (entry.license === "UNKNOWN") problems.push(`no declared license: ${entry.package}`);
    if (COPYLEFT.test(entry.license)) problems.push(`copyleft license: ${entry.package} (${entry.license})`);
  }
  return problems;
}

function main(argv) {
  const gateway = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const repo = path.resolve(gateway, "..");
  const lock = JSON.parse(fs.readFileSync(path.join(gateway, "package-lock.json"), "utf8"));
  const fresh = inventoryFrom(lock);
  const target = path.join(repo, INVENTORY_PATH);
  if (argv.includes("--write")) {
    fs.writeFileSync(target, `${JSON.stringify(fresh, null, 2)}\n`);
    console.log(`wrote ${INVENTORY_PATH}: ${fresh.count} packages, ${JSON.stringify(fresh.licenses)}`);
    return 0;
  }
  if (argv.includes("--check")) {
    const committed = JSON.parse(fs.readFileSync(target, "utf8"));
    const problems = compare(committed, fresh);
    console.log(problems.length ? `inventory drift:\n- ${problems.join("\n- ")}` : `inventory ok: ${fresh.count} packages, ${JSON.stringify(fresh.licenses)}`);
    return problems.length ? 1 : 0;
  }
  console.log(JSON.stringify({ ...fresh, packages: `${fresh.count} entries` }, null, 2));
  return 0;
}

if (process.argv[1] && import.meta.url === new URL(`file:///${process.argv[1].replaceAll("\\", "/")}`).href) {
  process.exit(main(process.argv.slice(2)));
}
