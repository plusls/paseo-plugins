import assert from "node:assert/strict";
import { homedir } from "node:os";
import { resolve } from "node:path";
import test from "node:test";
import { resolvePaseoHome } from "./.build/server/paseo-home.js";

test("resolvePaseoHome 与 Paseo 的规则一致", () => {
  assert.equal(resolvePaseoHome({}), resolve(homedir(), ".paseo"));
  assert.equal(resolvePaseoHome({ PASEO_HOME: "~" }), resolve(homedir()));
  assert.equal(resolvePaseoHome({ PASEO_HOME: "~/custom" }), resolve(homedir(), "custom"));
  assert.equal(resolvePaseoHome({ PASEO_HOME: "/tmp/paseo-test" }), "/tmp/paseo-test");
  assert.equal(resolvePaseoHome({ PASEO_HOME: "relative/path" }), resolve("relative/path"));
});
