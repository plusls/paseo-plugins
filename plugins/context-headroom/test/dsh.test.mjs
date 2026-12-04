import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { readDshProfile, resolveDshThreshold } from "./.build/server/dsh.js";

const NATIVE_PROVIDER = "deepseek-harness-native";
const DEEPSEEK_MODEL = "deepseek-official/deepseek-flash";

async function withProfile(text, run) {
  const home = await mkdtemp(join(tmpdir(), "context-headroom-test-"));
  const previous = process.env.DSH_HOME;
  const previousProfile = process.env.DSH_PASEO_PROFILE;
  process.env.DSH_HOME = home;
  delete process.env.DSH_PASEO_PROFILE;
  const dir = join(home, "profiles", "paseo");
  await mkdir(dir, { recursive: true });
  if (text !== null) {
    await writeFile(join(dir, "cordis.patch.yml"), text);
  }
  try {
    await run(home);
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previous;
    if (previousProfile === undefined) delete process.env.DSH_PASEO_PROFILE;
    else process.env.DSH_PASEO_PROFILE = previousProfile;
    await rm(home, { recursive: true, force: true });
  }
}

test("empty patch uses DSH defaults and the DeepSeek adapter default", async () => {
  await withProfile("[]\n", async () => {
    const profile = await readDshProfile(NATIVE_PROVIDER, DEEPSEEK_MODEL);
    assert.ok(profile);
    assert.equal(profile.ratio, 0.8);
    assert.equal(profile.ratioSource, "default");
    assert.equal(profile.headroomTokens, 65_536);
    assert.equal(profile.model?.outputTokens, 256_000);
    assert.equal(profile.model?.outputSource, "adapter-default");

    const resolved = resolveDshThreshold(profile, 1_000_000, "paseo");
    assert.ok("threshold" in resolved);
    assert.equal(resolved.threshold.value, 678_464);
    assert.equal(resolved.threshold.outputSource, "adapter-default");
  });
});

test("reads ratio, headroom and model window from the profile", async () => {
  const patch = [
    "- id: llm-deepseek",
    "  name: '@deepseek-ai/dsh-llm-deepseek-api-key'",
    "  config:",
    "    models:",
    "      - id: deepseek-flash",
    "        contextWindow: 500000",
    "- id: compaction-basic",
    "  config:",
    "    thresholdRatio: 0.5",
    "    headroomTokens: 1000",
    "",
  ].join("\n");
  await withProfile(patch, async () => {
    const profile = await readDshProfile(NATIVE_PROVIDER, DEEPSEEK_MODEL);
    assert.ok(profile);
    assert.equal(profile.ratio, 0.5);
    assert.equal(profile.ratioSource, "settings");
    assert.equal(profile.headroomTokens, 1000);
    assert.equal(profile.model?.contextWindow, 500_000);

    const resolved = resolveDshThreshold(profile, 500_000, "profile");
    assert.ok("threshold" in resolved);
    assert.equal(resolved.threshold.value, 243_000);
    assert.equal(resolved.threshold.contextWindowSource, "profile");
  });
});

test("an exact model policy overrides the global compaction budget", async () => {
  const patch = [
    "- id: compaction-basic",
    "  config:",
    "    thresholdRatio: 0.5",
    "    headroomTokens: 1000",
    "    modelPolicies:",
    "      - provider: deepseek-official",
    "        model: deepseek-flash",
    "        thresholdRatio: 0.25",
    "        headroomTokens: 2000",
    "",
  ].join("\n");
  await withProfile(patch, async () => {
    const profile = await readDshProfile(NATIVE_PROVIDER, DEEPSEEK_MODEL);
    assert.ok(profile);
    assert.equal(profile.ratio, 0.25);
    assert.equal(profile.headroomTokens, 2000);
    assert.equal(profile.policy?.provider, "deepseek-official");

    const resolved = resolveDshThreshold(profile, 500_000, "paseo");
    assert.ok("threshold" in resolved);
    assert.equal(resolved.threshold.value, 125_000);
    assert.equal(resolved.threshold.modelPolicy, "deepseek-official/deepseek-flash");
  });
});

test("auto: false and disabled compaction fail instead of guessing", async () => {
  await withProfile("- id: compaction-basic\n  config:\n    auto: false\n", async () => {
    const profile = await readDshProfile(NATIVE_PROVIDER, DEEPSEEK_MODEL);
    assert.ok(profile);
    const resolved = resolveDshThreshold(profile, 1_000_000, "paseo");
    assert.deepEqual(resolved, { error: "DSH 自动压缩已禁用（compaction-basic.auto=false）" });
  });

  await withProfile("- id: compaction-basic\n  disabled: true\n", async () => {
    const profile = await readDshProfile(NATIVE_PROVIDER, DEEPSEEK_MODEL);
    assert.ok(profile);
    const resolved = resolveDshThreshold(profile, 1_000_000, "paseo");
    assert.ok("error" in resolved);
    assert.match(resolved.error, new RegExp(`已在 .*profiles/paseo/cordis.patch.yml 禁用`));
  });
});

test("invalid YAML values surface as errors", async () => {
  await withProfile("- id: compaction-basic\n  config:\n    thresholdRatio: 2\n", async () => {
    await assert.rejects(
      readDshProfile(NATIVE_PROVIDER, DEEPSEEK_MODEL),
      /thresholdRatio 必须是 0 到 1 之间的数字/,
    );
  });

  await withProfile("- id: compaction-basic\n  config:\n    thresholdRatio: !!js 0.5\n", async () => {
    await assert.rejects(readDshProfile(NATIVE_PROVIDER, DEEPSEEK_MODEL), /不支持 !!js 表达式/);
  });
});

test("the ACP profile maps to acp and falls back to the DeepSeek adapter default", async () => {
  const home = await mkdtemp(join(tmpdir(), "context-headroom-acp-"));
  const previous = process.env.DSH_HOME;
  process.env.DSH_HOME = home;
  const dir = join(home, "profiles", "acp");
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "cordis.patch.yml"), "[]\n");
  try {
    const profile = await readDshProfile("dsh", DEEPSEEK_MODEL);
    assert.ok(profile);
    assert.equal(profile.profile, "acp");
    assert.equal(profile.model?.outputTokens, 256_000);
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previous;
    await rm(home, { recursive: true, force: true });
  }
});
