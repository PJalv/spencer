import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, chmodSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Updater, compareVersions, parseVersion, type FetchLike } from "../src/updater.ts";

test("compareVersions orders releases, ignores build metadata, and ranks prereleases lower", () => {
  assert.ok(compareVersions("0.3.5", "0.3.4+abc1234") > 0);
  assert.ok(compareVersions("v0.10.0", "0.9.9") > 0);
  assert.equal(compareVersions("v0.3.4", "0.3.4+abc"), 0);
  assert.ok(compareVersions("0.4.0-rc.1", "0.4.0") < 0);
  assert.equal(compareVersions("dev", "0.3.4"), 0);
  assert.equal(parseVersion("nope"), undefined);
});

/** A fake GitHub: releases JSON plus files served from memory. */
function fakeGitHub(releases: unknown[], files: Record<string, Buffer | string>): FetchLike & { calls: string[] } {
  const calls: string[] = [];
  const f = (async (url: string) => {
    calls.push(url);
    const body = url.endsWith("/releases") ? JSON.stringify(releases) : files[url];
    if (body === undefined) return { ok: false, status: 404, json: async () => ({}), text: async () => "", arrayBuffer: async () => new ArrayBuffer(0) };
    const buf = Buffer.from(body);
    return { ok: true, status: 200, json: async () => JSON.parse(buf.toString()), text: async () => buf.toString(), arrayBuffer: async () => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.length) };
  }) as FetchLike & { calls: string[] };
  f.calls = calls;
  return f;
}

const rel = (tag: string, body: string, assets: string[] = []) => ({
  tag_name: tag,
  name: tag,
  body,
  html_url: `https://github.com/PJalv/spencer/releases/tag/${tag}`,
  published_at: "2026-12-04T00:00:00Z",
  assets: assets.map((name) => ({ name, browser_download_url: `https://dl.test/${tag}/${name}` })),
});

test("check: lists every newer release, newest first, and skips drafts and prereleases", async () => {
  const gh = fakeGitHub(
    [rel("v0.3.3", "old"), rel("v0.3.5", "five"), { ...rel("v0.4.0", "draft"), draft: true }, { ...rel("v0.3.6-rc.1", "rc"), prerelease: true }, rel("v0.3.4", "four")],
    {},
  );
  const u = new Updater({ current: "0.3.3+abc", fetch: gh, feedUrl: "https://api.test/releases", install: "nix" });
  const s = await u.check();
  assert.equal(s.available, true);
  assert.equal(s.latest, "0.3.5");
  assert.deepEqual(s.notes.map((n) => [n.version, n.body]), [["0.3.5", "five"], ["0.3.4", "four"]]);
  assert.equal(s.canApply, false);
  assert.match(s.how ?? "", /Nix/);
  await assert.rejects(u.apply(), /Nix/);

  const upToDate = await new Updater({ current: "0.3.5", fetch: gh, feedUrl: "https://api.test/releases", install: "source" }).check();
  assert.equal(upToDate.available, false);
  assert.deepEqual(upToDate.notes, []);
});

test("check failure is reported, not thrown", async () => {
  const f: FetchLike = async () => ({ ok: false, status: 403, json: async () => ({}), text: async () => "", arrayBuffer: async () => new ArrayBuffer(0) });
  const s = await new Updater({ current: "0.3.4", fetch: f, feedUrl: "https://api.test/releases", install: "source" }).check();
  assert.equal(s.phase, "error");
  assert.match(s.error ?? "", /HTTP 403/);
});

function makeRelease(dir: string, version: string, arch = "x64"): { tgz: Buffer; sums: string } {
  const bin = `spencer-linux-${arch}`;
  const src = mkdtempSync(join(dir, "src-"));
  writeFileSync(join(src, bin), `#!/bin/sh\necho "spencer ${version} (node test)"\n`);
  chmodSync(join(src, bin), 0o755);
  execFileSync("tar", ["-czf", join(src, `${bin}.tar.gz`), "-C", src, bin]);
  const tgz = readFileSync(join(src, `${bin}.tar.gz`));
  const sums = `${createHash("sha256").update(tgz).digest("hex")}  ${bin}.tar.gz\n`;
  return { tgz, sums };
}

test("apply: verifies the checksum and the new binary's version, swaps the file atomically, then restarts", async () => {
  const dir = mkdtempSync(join(tmpdir(), "spencer-upd-"));
  try {
    const exe = join(dir, "spencer");
    writeFileSync(exe, "#!/bin/sh\necho 'spencer 0.3.4 (old)'\n");
    chmodSync(exe, 0o755);
    const { tgz, sums } = makeRelease(dir, "0.3.5");
    const gh = fakeGitHub([rel("v0.3.5", "new stuff", ["SHA256SUMS", "spencer-linux-x64.tar.gz"])], {
      "https://dl.test/v0.3.5/SHA256SUMS": sums,
      "https://dl.test/v0.3.5/spencer-linux-x64.tar.gz": tgz,
    });
    let restarted = 0;
    const phases: string[] = [];
    const u = new Updater({
      current: "0.3.4+abc",
      fetch: gh,
      feedUrl: "https://api.test/releases",
      install: "binary",
      platform: "linux",
      arch: "x64",
      execPath: exe,
      restart: () => restarted++,
      onChange: (s) => phases.push(s.phase),
    });
    assert.equal(u.status().canApply, true);
    const s = await u.apply();
    assert.equal(s.phase, "restarting");
    assert.equal(s.current, "0.3.5");
    assert.equal(s.available, false);
    assert.match(execFileSync(exe, { encoding: "utf8" }), /spencer 0\.3\.5/);
    assert.deepEqual(readdirSync(dir).filter((n) => n.startsWith(".spencer-update-")), [], "temp dir cleaned up");
    assert.ok(phases.includes("downloading") && phases.includes("installing"));
    await new Promise((r) => setTimeout(r, 400));
    assert.equal(restarted, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("apply: a bad checksum or a binary reporting the wrong version leaves the old file in place", async () => {
  const dir = mkdtempSync(join(tmpdir(), "spencer-upd-"));
  try {
    const exe = join(dir, "spencer");
    const old = "#!/bin/sh\necho 'spencer 0.3.4 (old)'\n";
    writeFileSync(exe, old);
    chmodSync(exe, 0o755);
    const assets = ["SHA256SUMS", "spencer-linux-x64.tar.gz"];
    const opts = { current: "0.3.4", feedUrl: "https://api.test/releases", install: "binary" as const, platform: "linux", arch: "x64", execPath: exe };

    const good = makeRelease(dir, "0.3.5");
    const tampered = fakeGitHub([rel("v0.3.5", "", assets)], {
      "https://dl.test/v0.3.5/SHA256SUMS": good.sums,
      "https://dl.test/v0.3.5/spencer-linux-x64.tar.gz": Buffer.concat([good.tgz, Buffer.from("x")]),
    });
    const u1 = new Updater({ ...opts, fetch: tampered });
    await assert.rejects(u1.apply(), /checksum mismatch/);
    assert.equal(u1.status().phase, "error");
    assert.equal(readFileSync(exe, "utf8"), old);

    const wrong = makeRelease(dir, "0.3.9");
    const mislabeled = fakeGitHub([rel("v0.3.5", "", assets)], {
      "https://dl.test/v0.3.5/SHA256SUMS": wrong.sums,
      "https://dl.test/v0.3.5/spencer-linux-x64.tar.gz": wrong.tgz,
    });
    await assert.rejects(new Updater({ ...opts, fetch: mislabeled }).apply(), /reports 0\.3\.9, expected 0\.3\.5/);
    assert.equal(readFileSync(exe, "utf8"), old);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("auto: installs on its own once a check finds a release, but waits while the owner is busy", async () => {
  const dir = mkdtempSync(join(tmpdir(), "spencer-upd-"));
  try {
    const exe = join(dir, "spencer");
    writeFileSync(exe, "#!/bin/sh\necho 'spencer 0.3.4'\n");
    chmodSync(exe, 0o755);
    const { tgz, sums } = makeRelease(dir, "0.3.5");
    const gh = fakeGitHub([rel("v0.3.5", "", ["SHA256SUMS", "spencer-linux-x64.tar.gz"])], {
      "https://dl.test/v0.3.5/SHA256SUMS": sums,
      "https://dl.test/v0.3.5/spencer-linux-x64.tar.gz": tgz,
    });
    let busy = true;
    const u = new Updater({ current: "0.3.4", fetch: gh, feedUrl: "https://api.test/releases", install: "binary", platform: "linux", arch: "x64", execPath: exe, auto: true, busy: () => busy });
    await u.check();
    assert.equal(gh.calls.filter((c) => c.includes("dl.test")).length, 0, "nothing downloaded while busy");
    busy = false;
    u.setAuto(true);
    for (let i = 0; i < 50 && u.status().current !== "0.3.5"; i++) await new Promise((r) => setTimeout(r, 20));
    assert.equal(u.status().current, "0.3.5");
    u.stop();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
