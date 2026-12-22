#!/usr/bin/env node
const major = Number(process.versions.node.split('.')[0]);
if (major < 24) {
  console.error('Node.js >=24.0.0 is required.'); process.exit(1);
}
try { await (await import('../dist/setup.js')).runSetup(); }
catch (error) { console.error(error?.message ?? 'Setup failed. Run npm ci and npm run build first.'); process.exitCode = 1; }
