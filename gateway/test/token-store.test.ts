import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { TokenStore } from "../src/token-store.js";

test("TokenStore reads undefined when missing and round-trips tokens without leaving temp files", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wb-token-store-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const file = path.join(dir, "tokens.json");
  const store = new TokenStore(file);
  assert.equal(await store.read(), undefined);

  const sample = { accessToken: "synthetic-access", refreshToken: "synthetic-refresh", expiresAt: 123456 };
  await store.write(sample);
  assert.deepEqual(await store.read(), sample);

  const leftover = fs.readdirSync(dir).filter((name) => name.endsWith(".tmp"));
  assert.deepEqual(leftover, []);

  if (process.platform === "win32") {
    const acl = execFileSync("icacls", [file], { encoding: "utf8", windowsHide: true });
    assert.doesNotMatch(acl, /Everyone:/i);
    assert.doesNotMatch(acl, /BUILTIN\\Users:/i);
  }
});
