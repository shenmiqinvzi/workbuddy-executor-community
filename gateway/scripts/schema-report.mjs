#!/usr/bin/env node
// Schema report: what would this build add to the database, asked without writing.
//
// The connection this script uses is read-only, so running it can never migrate
// anything. It answers three separate things: what is already there, what this
// build would add, and whether the file belongs to a newer build that this one
// must refuse instead of rolling back.
const [major, minor] = process.versions.node.split('.').map(Number);
if (major < 22 || (major === 22 && minor < 13)) {
  console.error('Node.js >=22.13.0 is required.'); process.exit(1);
}
const ORIGIN = 'scripts/schema-report.mjs';
try {
  const args = process.argv.slice(2);
  const json = args.includes('--json');
  if (args.some(argument => argument !== '--json')) throw new Error('Usage: node scripts/schema-report.mjs [--json]');

  const { loadDotEnv } = await import('../dist/env.js');
  loadDotEnv();
  const { loadConfig } = await import('../dist/config.js');
  const { inspectSchema } = await import('../dist/schema-report.js');

  let config, configError;
  try {
    config = loadConfig();
  } catch (error) {
    configError = error.message;
  }
  const file = process.env.WORKBUDDY_DB_FILE || config?.dbFile;
  if (!file) throw new Error(configError ?? 'No database is configured; set WORKBUDDY_DB_FILE or a config file.');

  const report = inspectSchema(file);
  if (json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(`database: ${report.file}`);
    console.log(`readable: ${report.readable ? 'yes' : 'no'}`);
    console.log(`automation schema: ${report.storedAutomationVersion ?? 'not created'} (this build reads ${report.expectedAutomationVersion})`);
    console.log(`would add: ${report.pending.length === 0 ? 'nothing' : report.pending.join(', ')}`);
    if (report.refuse) console.log(`refused: ${report.refuse}`);
    console.log(report.note);
  }
  if (report.refuse) process.exitCode = 2;
} catch (error) {
  const message = error && typeof error === 'object' && 'message' in error ? String(error.message) : String(error);
  console.error(JSON.stringify({ ok: false, origin: ORIGIN, error: message }));
  process.exitCode = 1;
}
