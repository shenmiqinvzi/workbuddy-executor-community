#!/usr/bin/env node
import path from 'node:path';
const major = Number(process.versions.node.split('.')[0]);
if (major < 24) {
  console.error('Node.js >=24.0.0 is required.'); process.exit(1);
}
// A load failure and a rejected option are different problems and get different advice: an unknown
// option must report the real usage, a missing build must name the build, and a missing package must
// name the package instead of blaming npm ci for all three.
const missingPackage = error => {
  const text = error && typeof error.message === 'string' ? error.message : '';
  const match = /Cannot find package '([^']+)'/.exec(text);
  return match ? match[1] : null;
};
// Explicit local-only output. A hash of today's files cannot identify an
// already running process, so keep these paths out of default health reports.
async function installedVersions() {
  const { runtimeVersion } = await import('../dist/runtime-version.js');
  const { inspectSkillCopies, defaultSources, hashFile } = await import('./sync-skill.mjs');
  const root = path.resolve(import.meta.dirname, '..');
  const skills = await inspectSkillCopies(await defaultSources());
  const entries = {};
  for (const name of ['server.js', 'deepseek-server.js']) {
    const entry = path.join(root, 'dist', name);
    entries[name] = { path: entry, ...await hashFile(entry) };
  }
  const assembly = path.join(root, 'desktop', 'app', 'WorkBuddy.Workbench.dll');
  const { packageVersion, release, codeHash } = runtimeVersion;
  return {
    readOnly: true, source: 'disk', node: { path: process.execPath, version: process.version },
    gateway: { root, packageVersion, release, codeHash, entries },
    desktop: { path: assembly, ...await hashFile(assembly) },
    skills: Object.fromEntries(['codex', 'dsh'].map(key => {
      const copy = skills.copies[key];
      return [path.basename(copy.directory), { directory: copy.directory, inSync: copy.inSync,
        drift: copy.drift, entry: copy.entries['SKILL.md'] }];
    })),
    compareWith: ['workbuddy_health.runtime', 'deepseek_health.runtime', 'node scripts/open-workbench.mjs --status'],
  };
}
try {
  if (process.argv.length === 3 && process.argv[2] === '--versions') {
    console.log(JSON.stringify(await installedVersions(), null, 2));
  } else {
    const { runDoctor } = await import('../dist/doctor.js');
    const code = await runDoctor(process.argv.slice(2));
    if (typeof code === 'number') process.exitCode = code;
  }
} catch (error) {
  const code = error && error.code;
  const pkg = missingPackage(error);
  if (pkg) {
    console.error(`Gateway dependency '${pkg}' is missing. Run node scripts/bootstrap.mjs --install-root . --apply (or npm ci --omit=dev) in the gateway directory, then retry.`);
  } else if (code === 'ERR_MODULE_NOT_FOUND' || code === 'ERR_UNSUPPORTED_DIR_IMPORT') {
    console.error('The gateway build is missing (dist/doctor.js). Run npm run build after installing dependencies, then retry.');
  } else if (error && typeof error.message === 'string' && error.message.length) {
    console.error(`Diagnosis could not run: ${error.name || 'Error'}. Check the gateway build and local configuration; diagnosis never prints credentials.`);
  } else {
    console.error('Diagnosis could not run. Check the gateway build and local configuration; diagnosis never prints credentials.');
  }
  process.exitCode = 1;
}
