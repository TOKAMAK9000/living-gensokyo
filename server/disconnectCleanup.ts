/**
 * 前端断开连接宽限期与收尾清理控制器。
 *
 * 目的：
 * - 避免浏览器 F5 快速刷新时误杀正在进行的 Agent 任务（默认宽限 3500ms，可通过 GSK_DISCONNECT_ABORT_MS 配置）；
 * - 若所有 SSE 前端连接断开并超过宽限期仍未重连，立即触发优雅收尾（中止在途 LLM 调用、回滚未提交草稿、保留最新干净版本）。
 */

export const CLIENT_DISCONNECT_ABORT_MS = 3500;

export function resolveDisconnectAbortMs(rawEnv = process.env.GSK_DISCONNECT_ABORT_MS): number {
  if (rawEnv === undefined || rawEnv === "") return CLIENT_DISCONNECT_ABORT_MS;
  const parsed = Number(rawEnv);
  if (Number.isFinite(parsed) && parsed >= 0) {
    return Math.floor(parsed);
  }
  return CLIENT_DISCONNECT_ABORT_MS;
}

export interface DisconnectCleanupController {
  /** 有新前端连接接入时调用：立即取消待执行的断开清理定时器 */
  onClientConnect(): void;
  /** 有前端连接关闭时调用：当活跃连接数降至 0 时启动宽限期定时器 */
  onClientDisconnect(): void;
  /** 当前是否处于等待断开清理的宽限期中 */
  isPending(): boolean;
  /** 主动取消未触发的定时器（如测试或进程退出清理） */
  dispose(): void;
}

export function createDisconnectCleanupController(opts: {
  getClientCount: () => number;
  graceMs?: number;
  onCleanup: () => Promise<void> | void;
  onArmed?: (graceMs: number) => void;
  onCancelled?: () => void;
}): DisconnectCleanupController {
  const graceMs =
    typeof opts.graceMs === "number" && Number.isFinite(opts.graceMs) && opts.graceMs >= 0
      ? Math.floor(opts.graceMs)
      : resolveDisconnectAbortMs();
  let timer: ReturnType<typeof setTimeout> | null = null;

  return {
    onClientConnect() {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
        opts.onCancelled?.();
      }
    },
    onClientDisconnect() {
      if (opts.getClientCount() > 0) return;
      if (timer !== null) return;
      opts.onArmed?.(graceMs);
      timer = setTimeout(() => {
        timer = null;
        if (opts.getClientCount() > 0) return;
        void Promise.resolve(opts.onCleanup()).catch(() => {});
      }, graceMs);
    },
    isPending() {
      return timer !== null;
    },
    dispose() {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
    },
  };
}
