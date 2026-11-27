/**
 * Builds a WorldRepo-compatible RepoSnapshot from an existing Agent-generated campaign
 * working tree under `.cache/worlds/campaigns/<id>/<agent-dir>` and restores it via /api/repo/restore.
 */
import fs from "node:fs";
import path from "node:path";

function walkFiles(rootDir, curDir = rootDir, out = {}) {
  for (const entry of fs.readdirSync(curDir, { withFileTypes: true })) {
    if (entry.name.startsWith(".")) continue;
    const full = path.join(curDir, entry.name);
    if (entry.isDirectory()) {
      walkFiles(rootDir, full, out);
    } else if (entry.isFile()) {
      const rel = path.relative(rootDir, full).replace(/\\/g, "/");
      out[rel] = fs.readFileSync(full, "utf8");
    }
  }
  return out;
}

export async function setAgentsPaused(paused, backendUrl = "http://127.0.0.1:8787") {
  const res = await fetch(`${backendUrl}/api/admin/agents`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ paused }),
  });
  if (!res.ok) throw new Error(`/api/admin/agents failed: HTTP ${res.status}`);
  return res.json();
}

export async function restoreCampaignFromDir(
  campaignWorkDir,
  { backendUrl = "http://127.0.0.1:8787", character = "reimu", pauseAgents = true, extraFiles = {} } = {},
) {
  const files = { ...walkFiles(campaignWorkDir), ...extraFiles };
  const head = `c_playtest_${Date.now().toString(16)}`;
  const snapshot = {
    head,
    stable: head,
    commits: {
      [head]: {
        id: head,
        parent: null,
        message: `playtest-restore(${path.basename(path.dirname(campaignWorkDir))})`,
        author: "playtester",
        timestamp: Date.now(),
        status: "stable",
        files,
      },
    },
  };
  const res = await fetch(`${backendUrl}/api/repo/restore`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ snapshot, character, pauseAgents }),
  });
  if (!res.ok) throw new Error(`/api/repo/restore failed: HTTP ${res.status}`);
  return res.json();
}
