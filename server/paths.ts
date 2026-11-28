/**
 * 集中管理应用根目录与运行期用户数据目录（支持源码开发与便携打包双模式）。
 *
 * - GSK_APP_ROOT：只读资源根目录（dist/、seed/）；开发模式默认 process.cwd()
 * - GSK_DATA_DIR：可写数据根目录（.env、.cache/）；
 *   若未显式指定且处于打包模式（GSK_PACKAGED=1），默认写入操作系统标准用户数据目录，
 *   避免随游戏目录覆盖升级丢失配置或因 Program Files 权限不足失败。
 */

import os from "node:os";
import path from "node:path";

const APP_FOLDER_NAME = "LivingGensokyo";

export function getAppRoot(): string {
  const override = process.env.GSK_APP_ROOT?.trim();
  return override ? path.resolve(override) : process.cwd();
}

export function getDataDir(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  homedir: string = os.homedir(),
): string {
  const override = env.GSK_DATA_DIR?.trim();
  if (override) return path.resolve(override);

  if (env.GSK_PACKAGED === "1") {
    if (platform === "darwin") {
      return path.join(homedir, "Library", "Application Support", APP_FOLDER_NAME);
    }
    if (platform === "win32") {
      const appData = env.APPDATA?.trim() || path.join(homedir, "AppData", "Roaming");
      return path.join(appData, APP_FOLDER_NAME);
    }
    const xdgData = env.XDG_DATA_HOME?.trim() || path.join(homedir, ".local", "share");
    return path.join(xdgData, APP_FOLDER_NAME);
  }

  return process.cwd();
}

export function getEnvFilePath(): string {
  return path.join(getDataDir(), ".env");
}

export function getCacheDir(): string {
  return path.join(getDataDir(), ".cache");
}

export function getSavesDir(): string {
  return path.join(getDataDir(), "saves");
}

export function getSeedDir(): string {
  return path.join(getAppRoot(), "seed");
}

export function getDistDir(): string {
  return path.join(getAppRoot(), "dist");
}
