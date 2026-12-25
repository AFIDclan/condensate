import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import condensate from "../dist/vite.js";

test("serves the app's connection only to pages on this PC", () => {
  const dir = mkdtempSync(join(tmpdir(), "condensate-js-"));
  process.env.APPDATA = process.env.XDG_CONFIG_HOME = dir;
  let handler;
  condensate().configureServer({ middlewares: { use: (path, f) => (assert.equal(path, "/__condensate"), (handler = f)) } });
  const ask = (headers, remoteAddress = "127.0.0.1") => {
    const res = { statusCode: 200, setHeader() {}, end(b) { this.body = JSON.parse(b); } };
    handler({ headers: { host: "localhost:5173", ...headers }, socket: { remoteAddress } }, res);
    return [res.statusCode, res.body];
  };
  if (process.platform !== "darwin") {
    assert.deepEqual(ask({}), [200, null], "the app isn't there");
    mkdirSync(join(dir, "com.condensate.app"));
    writeFileSync(join(dir, "com.condensate.app", "game-api.json"), '{"api":"ws://127.0.0.1:5/","token":"x"}');
    assert.deepEqual(ask({ "sec-fetch-site": "same-origin" }), [200, { api: "ws://127.0.0.1:5/", token: "x" }]);
  }
  assert.equal(ask({ "sec-fetch-site": "cross-site" })[0], 403, "another website");
  assert.equal(ask({ host: "evil.example" })[0], 403, "DNS rebinding");
  assert.equal(ask({}, "192.168.1.7")[0], 403, "another computer");
});
