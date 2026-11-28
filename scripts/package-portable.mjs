/**
 * 构建开箱即用的桌面便携包（内置精简 Node 运行时 + 后端 + 前端 dist + seed）。
 * 双击启动脚本即在本地起服并用默认浏览器打开游戏。
 */
import fs from "node:fs";
import path from "node:path";
import { execFileSync, execSync } from "node:child_process";

const DEFAULT_NODE_VERSION = "22.14.0";
const rootDir = process.cwd();
const args = process.argv.slice(2);
const flagVal = (prefix) => args.find((a) => a.startsWith(prefix))?.slice(prefix.length);
const hasFlag = (name) => args.includes(name);

const nodeVersion = flagVal("--node-version=") || DEFAULT_NODE_VERSION;
const useSystemNode = hasFlag("--use-system-node");
const skipBuild = hasFlag("--skip-build");
const skipZip = hasFlag("--skip-zip");

function resolvePlatformSpec() {
  if (process.platform === "win32" && process.arch === "x64") {
    return {
      tag: "win-x64",
      downloadPath: "win-x64/node.exe",
      cacheFileName: `node-v${nodeVersion}-win-x64.exe`,
      archiveKind: "raw",
      nodeBin: "node.exe",
    };
  }
  if (process.platform === "darwin" && process.arch === "arm64") {
    const archiveName = `node-v${nodeVersion}-darwin-arm64.tar.gz`;
    return { tag: "mac-arm64", downloadPath: archiveName, cacheFileName: archiveName, archiveKind: "tar.gz", nodeBin: "node" };
  }
  if (process.platform === "darwin" && process.arch === "x64") {
    const archiveName = `node-v${nodeVersion}-darwin-x64.tar.gz`;
    return { tag: "mac-x64", downloadPath: archiveName, cacheFileName: archiveName, archiveKind: "tar.gz", nodeBin: "node" };
  }
  if (process.platform === "linux" && process.arch === "x64") {
    const archiveName = `node-v${nodeVersion}-linux-x64.tar.xz`;
    return { tag: "linux-x64", downloadPath: archiveName, cacheFileName: archiveName, archiveKind: "tar.xz", nodeBin: "node" };
  }
  throw new Error(`Unsupported platform for portable packaging: ${process.platform}-${process.arch}`);
}

function run(cmd, cwd = rootDir) {
  console.log(`[package] $ ${cmd}`);
  execSync(cmd, { cwd, stdio: "inherit" });
}

function copyFilteredDir(src, dest, skipExt = new Set([".map"])) {
  fs.mkdirSync(dest, { recursive: true });
  for (const ent of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, ent.name);
    const d = path.join(dest, ent.name);
    if (ent.isDirectory()) {
      copyFilteredDir(s, d, skipExt);
    } else if (ent.isFile()) {
      if (skipExt.has(path.extname(ent.name).toLowerCase())) continue;
      fs.copyFileSync(s, d);
    }
  }
}

async function ensureNodeBinary(spec, runtimeDir) {
  fs.mkdirSync(runtimeDir, { recursive: true });
  const targetBin = path.join(runtimeDir, spec.nodeBin);
  if (useSystemNode) {
    fs.copyFileSync(process.execPath, targetBin);
    if (process.platform !== "win32") fs.chmodSync(targetBin, 0o755);
    return;
  }

  const cacheDir = path.join(rootDir, ".cache", "node-dist");
  fs.mkdirSync(cacheDir, { recursive: true });
  const cachePath = path.join(cacheDir, spec.cacheFileName);
  if (!fs.existsSync(cachePath)) {
    const url = `https://nodejs.org/dist/v${nodeVersion}/${spec.downloadPath}`;
    console.log(`[package] downloading ${url}`);
    const res = await fetch(url);
    if (!res.ok) throw new Error(`Failed to download Node ${url}: HTTP ${res.status}`);
    const buf = Buffer.from(await res.arrayBuffer());
    fs.writeFileSync(cachePath, buf);
  }

  if (spec.archiveKind === "raw") {
    fs.copyFileSync(cachePath, targetBin);
    if (process.platform !== "win32") fs.chmodSync(targetBin, 0o755);
    return;
  }

  const extractTmp = path.join(cacheDir, `extract-${spec.tag}`);
  fs.rmSync(extractTmp, { recursive: true, force: true });
  fs.mkdirSync(extractTmp, { recursive: true });
  const folderName = spec.cacheFileName.replace(/\.(zip|tar\.gz|tar\.xz)$/, "");

  execFileSync("tar", ["-xf", cachePath, "-C", extractTmp], { stdio: "inherit" });
  fs.copyFileSync(path.join(extractTmp, folderName, "bin", "node"), targetBin);
  fs.chmodSync(targetBin, 0o755);
  fs.rmSync(extractTmp, { recursive: true, force: true });
}

function writeLaunchers(bundleDir) {
  if (process.platform === "win32") {
    const batLines = [
      "@echo off",
      "chcp 65001 >nul",
      "title 東方幻想郷生長譚 ～ Living Gensokyo",
      "set GSK_PACKAGED=1",
      "set GSK_OPEN_BROWSER=1",
      "set GSK_AUTO_PORT=1",
      "set GSK_APP_ROOT=%~dp0app",
      "\"%~dp0app\\runtime\\node.exe\" \"%~dp0app\\dist-server\\index.mjs\"",
      "if errorlevel 1 (",
      "  echo.",
      "  echo 游戏运行异常退出，请把上方错误信息截图发给作者。",
      "  pause",
      ")",
    ];
    fs.writeFileSync(path.join(bundleDir, "开始游戏.bat"), batLines.join("\r\n") + "\r\n", "utf8");
  } else {
    const scriptName = process.platform === "darwin" ? "开始游戏.command" : "start.sh";
    const sh = [
      "#!/usr/bin/env bash",
      "set -euo pipefail",
      "DIR=\"$(cd \"$(dirname \"$0\")\" && pwd)\"",
      "export GSK_PACKAGED=1",
      "export GSK_OPEN_BROWSER=1",
      "export GSK_AUTO_PORT=1",
      "export GSK_APP_ROOT=\"$DIR/app\"",
      "exec \"$DIR/app/runtime/node\" \"$DIR/app/dist-server/index.mjs\"",
      "",
    ].join("\n");
    const target = path.join(bundleDir, scriptName);
    fs.writeFileSync(target, sh, "utf8");
    fs.chmodSync(target, 0o755);
  }

  const guide = [
    "東方幻想郷生長譚 ～ Living Gensokyo 使用说明",
    "==========================================",
    "",
    "1. 请先完整解压整个压缩包，不要在压缩包预览窗口里直接双击运行。",
    "2. 启动方式：",
    "   - Windows：双击「开始游戏.bat」",
    "     若弹出 Windows 已保护你的电脑，点「更多信息」->「仍要运行」。",
    "   - macOS：首次请按住 Control 键点击「开始游戏.command」-> 点「打开」（或在弹窗确认打开）。",
    "3. 游戏启动后会自动用系统默认浏览器打开界面，黑色/终端窗口请保持打开（关闭即退出游戏）。",
    "4. 首次游玩请在标题页选择模型平台（默认推荐 DeepSeek，国内直连无需代理），",
    "   点「去获取 Key」注册充值并复制以 sk- 开头的密钥，粘贴后点「测试连接」->「开始游戏」。",
    "5. 密钥仅保存在你自己的电脑本地配置目录中，游戏存档保存在浏览器本地：",
    "   - Windows：%APPDATA%\\LivingGensokyo",
    "   - macOS：~/Library/Application Support/LivingGensokyo",
    "",
  ].join(process.platform === "win32" ? "\r\n" : "\n");
  fs.writeFileSync(path.join(bundleDir, "使用说明.txt"), guide, "utf8");
}

function createZipArchive(stagingParent, zipPath) {
  fs.rmSync(zipPath, { force: true });
  if (process.platform === "win32") {
    const src = path.join(stagingParent, "Living-Gensokyo");
    const esc = (p) => p.replace(/'/g, "''");
    const psCmd = [
      "Add-Type -AssemblyName System.IO.Compression.FileSystem",
      `[System.IO.Compression.ZipFile]::CreateFromDirectory('${esc(src)}', '${esc(zipPath)}', [System.IO.Compression.CompressionLevel]::Optimal, $true, [System.Text.Encoding]::UTF8)`,
    ].join("; ");
    try {
      execFileSync("pwsh", ["-NoProfile", "-Command", psCmd], { stdio: "inherit" });
    } catch (err) {
      if (err && typeof err === "object" && "code" in err && err.code === "ENOENT") {
        execFileSync("powershell", ["-NoProfile", "-Command", psCmd], { stdio: "inherit" });
      } else {
        throw err;
      }
    }
  } else {
    execFileSync("zip", ["-r", "-q", zipPath, "Living-Gensokyo"], { cwd: stagingParent, stdio: "inherit" });
  }
}

async function main() {
  if (!skipBuild) {
    run("npm run build");
    run("npm run build:server");
  }
  const spec = resolvePlatformSpec();
  const stagingParent = path.join(rootDir, "release", `staging-${spec.tag}`);
  const bundleDir = path.join(stagingParent, "Living-Gensokyo");
  const appDir = path.join(bundleDir, "app");

  fs.rmSync(stagingParent, { recursive: true, force: true });
  fs.mkdirSync(appDir, { recursive: true });

  copyFilteredDir(path.join(rootDir, "dist"), path.join(appDir, "dist"));
  fs.mkdirSync(path.join(appDir, "dist-server"), { recursive: true });
  fs.copyFileSync(path.join(rootDir, "dist-server", "index.mjs"), path.join(appDir, "dist-server", "index.mjs"));
  copyFilteredDir(path.join(rootDir, "seed"), path.join(appDir, "seed"), new Set());
  const rootPkg = JSON.parse(fs.readFileSync(path.join(rootDir, "package.json"), "utf8"));
  const prodPkg = {
    name: rootPkg.name,
    version: rootPkg.version,
    private: true,
    type: rootPkg.type ?? "module",
    dependencies: rootPkg.dependencies ?? {},
  };
  fs.writeFileSync(path.join(appDir, "package.json"), JSON.stringify(prodPkg, null, 2) + "\n", "utf8");

  run("npm install --omit=dev --no-audit --no-fund", appDir);
  await ensureNodeBinary(spec, path.join(appDir, "runtime"));
  writeLaunchers(bundleDir);

  if (!skipZip) {
    const zipPath = path.join(rootDir, "release", `living-gensokyo-${spec.tag}.zip`);
    createZipArchive(stagingParent, zipPath);
    const mb = (fs.statSync(zipPath).size / (1024 * 1024)).toFixed(1);
    console.log(`[package] created ${zipPath} (${mb} MB)`);
  }
}

main().catch((err) => {
  console.error("[package] failed:", err);
  process.exit(1);
});
