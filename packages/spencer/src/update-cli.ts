/** `spencer update [--check]`: check for a newer release and, for the single-file binary, install it. */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Updater } from "./updater.ts";

function runningDaemon(dataDir: string): { port: number; token: string } | undefined {
  try {
    const { pid, port } = JSON.parse(readFileSync(join(dataDir, "daemon.json"), "utf8")) as { pid?: number; port?: number };
    if (!pid || !port) return undefined;
    process.kill(pid, 0); // throws if it is gone
    return { port, token: readFileSync(join(dataDir, "api-token"), "utf8").trim() };
  } catch {
    return undefined;
  }
}

export async function updateCommand(dataDir: string, checkOnly: boolean, out: (s: string) => void): Promise<number> {
  const u = new Updater();
  const s = await u.check();
  if (s.phase === "error") return out(`Could not check for updates: ${s.error}\n`), 1;
  if (!s.available) return out(`Spencer ${s.current} is up to date.\n`), 0;
  out(`Spencer ${s.latest} is available (you have ${s.current}).\n`);
  for (const n of s.notes) out(`\n${n.name}${n.url ? `  ${n.url}` : ""}\n${n.body.trim() ? n.body.trim() + "\n" : ""}`);
  if (checkOnly) return 0;
  if (!s.canApply) return out(`\n${s.how}\n`), 1;
  out(`\nDownloading and verifying Spencer ${s.latest}…\n`);
  try {
    await u.apply();
  } catch (e) {
    return out(`Update failed: ${(e as Error).message}\n`), 1;
  }
  out(`Installed Spencer ${s.latest} at ${process.execPath}.\n`);
  const d = runningDaemon(dataDir);
  if (!d) return out("Start it with: spencer\n"), 0;
  try {
    const res = await fetch(`http://127.0.0.1:${d.port}/api/update/restart`, { method: "POST", headers: { "X-Spencer-Token": d.token }, signal: AbortSignal.timeout(5000) });
    if (res.ok) return out("Restarted the running Spencer into the new version.\n"), 0;
  } catch {
    /* fall through */
  }
  out("Restart Spencer to use the new version (systemctl --user restart spencer, or stop and run spencer again).\n");
  return 0;
}
