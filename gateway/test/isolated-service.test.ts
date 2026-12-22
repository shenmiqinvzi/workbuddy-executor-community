import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { windowsServicePlacement } from '../src/service-cli.js';
import type { Config } from '../src/config.js';

test('isolated Windows service uses selected registration and skips logon startup', () => {
  const root = path.resolve('fixture-gateway');
  const selected = path.resolve('fixture-state', 'persistent-service.json');
  const config = {serviceConfigFile: selected} as Config;
  assert.deepEqual(windowsServicePlacement(root, config, true), {configFile: selected, autostart: false});
  assert.deepEqual(windowsServicePlacement(root, config, false), {configFile: path.join(root, 'data', 'persistent-service.json'), autostart: true});
});
