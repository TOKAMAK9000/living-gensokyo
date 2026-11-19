import { spawn } from "node:child_process";

const procs = [
  spawn("npm", ["run", "dev:server"], { stdio: "inherit", shell: true }),
  spawn("npm", ["run", "dev:client"], { stdio: "inherit", shell: true }),
];

const cleanup = () => {
  for (const p of procs) {
    try { p.kill("SIGTERM"); } catch {}
  }
  process.exit(0);
};
process.on("SIGINT", cleanup);
process.on("SIGTERM", cleanup);
