import { test } from "node:test";
import assert from "node:assert/strict";
import { compactionBanner, contextMeter, fmtTokens } from "../public/context-meter.js";

test("context meter: token counts read short", () => {
  assert.equal(fmtTokens(0), "0");
  assert.equal(fmtTokens(950), "950");
  assert.equal(fmtTokens(1234), "1.2k");
  assert.equal(fmtTokens(530_000), "530k");
  assert.equal(fmtTokens(1_000_000), "1M");
  assert.equal(fmtTokens(1_500_000), "1.5M");
});

test("context meter: level follows the compaction point, and the title says the model and when it compacts", () => {
  assert.equal(contextMeter(null), null);
  const ctx = { tokens: 530_000, window: 1_000_000, compactAt: 983_616, model: "github-copilot/gpt-6-luna" };
  const ok = contextMeter(ctx);
  assert.equal(ok.level, "ok");
  assert.equal(ok.pct, 53);
  assert.equal(ok.label, "530k / 1M");
  assert.match(ok.title, /about 530k of 1M tokens \(53%\)/);
  assert.match(ok.title, /gpt-6-luna/);
  assert.match(ok.title, /at about 984k tokens/);
  assert.equal(contextMeter({ ...ctx, tokens: 800_000 }).level, "warn");
  // A 720k history on a 128k model: past the compaction point.
  const full = contextMeter({ tokens: 720_000, window: 128_000, compactAt: 111_616, model: "x/y" });
  assert.equal(full.level, "full");
  assert.equal(full.pct, 100);
});

test("context meter: compaction banner shows progress in parts, retries and failures", () => {
  assert.equal(compactionBanner(null), null);
  assert.equal(compactionBanner({ active: true, trigger: "threshold", parts: { done: 2, total: 8 } }).text, "Summarizing the earlier conversation to make room… Part 3 of 8.");
  assert.match(compactionBanner({ active: true, trigger: "manual", retryAt: 31_000, retryError: "503" }, 1_000).text, /^Summarizing the earlier conversation… Retrying in 30s after: 503\.$/);
  const failed = compactionBanner({ active: false, failure: "too large" });
  assert.equal(failed.tone, "bad");
  assert.equal(failed.retry, true);
  assert.match(failed.text, /failed: too large/);
});
