/**
 * 世界仓库（WorldRepo）：
 * - 按内容哈希（FNV-1a + 长度）寻址的不可变对象库 + 提交树（Tree）+ 分支引用（HEAD / STABLE / work/*）
 * - 支持 forkBranch（子 Agent 在独立分支上读写文件）、diff、commit、revert
 * - 可整体序列化为 JSON 快照，保存在服务端内存以及客户端 IndexedDB/localStorage 中
 */

import { hashString } from "../shared/rng";

export interface Commit {
  id: string;
  parent: string | null;
  /** 若该提交由回滚产生，记录回滚所指向的逻辑目标提交 id（用于防止连续回滚反复横跳） */
  revertedTo?: string;
  message: string;
  author: string;
  timestamp: number;
  status: "probation" | "stable" | "reverted";
  /** 路径 -> 文件内容 */
  files: Record<string, string>;
}

export interface RepoSnapshot {
  commits: Record<string, Commit>;
  head: string;
  stable: string;
}

function normPath(p: string): string {
  return p.replace(/^\/+|\/+$/g, "").replace(/\/+/g, "/");
}

export class WorldRepo {
  private commits = new Map<string, Commit>();
  private commitNonce = 0;
  public head: string;
  public stable: string;

  constructor(initialFiles: Record<string, string>, message = "init: 创世种子") {
    const clean: Record<string, string> = {};
    for (const [k, v] of Object.entries(initialFiles)) clean[normPath(k)] = v;
    const id = this.makeCommitId(null, message, clean);
    const c: Commit = { id, parent: null, message, author: "system", timestamp: Date.now(), status: "stable", files: clean };
    this.commits.set(id, c);
    this.head = id;
    this.stable = id;
  }

  private makeCommitId(parent: string | null, msg: string, files: Record<string, string>): string {
    const keys = Object.keys(files).sort();
    const sig = keys.map((k) => `${k}:${hashString(files[k]).toString(16)}`).join("|");
    let id = "c_" + hashString(`${parent ?? "root"}:${msg}:${sig}:${Date.now()}:${++this.commitNonce}`).toString(16).padStart(8, "0");
    while (this.commits.has(id)) {
      id = "c_" + hashString(`${id}:${++this.commitNonce}`).toString(16).padStart(8, "0");
    }
    return id;
  }

  getCommit(id = this.head): Commit {
    const c = this.commits.get(id);
    if (!c) throw new Error(`未知提交 ${id}`);
    return c;
  }

  readFile(path: string, ref = this.head): string | undefined {
    return this.getCommit(ref).files[normPath(path)];
  }

  listFiles(dir = "", ref = this.head): string[] {
    const prefix = normPath(dir);
    return Object.keys(this.getCommit(ref).files)
      .filter((k) => !prefix || k === prefix || k.startsWith(prefix + "/"))
      .sort();
  }

  /** 创建一个供 Agent 在上面自由读写的工作树（Copy-on-write 副本） */
  checkoutWorkingTree(baseRef = this.head): WorkingTree {
    const base = this.getCommit(baseRef);
    return new WorkingTree(base.id, { ...base.files });
  }

  /** 将工作树合并成一次原子提交（只合并该工作树改动过的文件，支持并行子 Agent 合并到最新 HEAD） */
  commitWorkingTree(wt: WorkingTree, message: string, author: string, status: "probation" | "stable" = "probation"): Commit {
    const cur = this.getCommit(this.head);
    const nextFiles: Record<string, string> = { ...cur.files };
    for (const p of wt.touched) {
      if (p in wt.files) nextFiles[p] = wt.files[p];
      else delete nextFiles[p];
    }
    const id = this.makeCommitId(cur.id, message, nextFiles);
    const commit: Commit = {
      id, parent: cur.id, message, author,
      timestamp: Date.now(), status, files: nextFiles,
    };
    this.commits.set(id, commit);
    this.head = id;
    if (status === "stable") this.stable = id;
    return commit;
  }

  /** 观察期通过，把当前 HEAD 提升为 STABLE */
  promoteHeadToStable(): void {
    const c = this.getCommit(this.head);
    c.status = "stable";
    this.stable = c.id;
  }

  /** 沿着 revertedTo 链解析提交实际对应的逻辑提交（带环检测保护） */
  resolveEffectiveCommit(c: Commit): Commit {
    let cur = c;
    const seen = new Set<string>([cur.id]);
    while (cur.revertedTo) {
      if (seen.has(cur.revertedTo)) break;
      const next = this.commits.get(cur.revertedTo);
      if (!next) break;
      seen.add(next.id);
      cur = next;
    }
    return cur;
  }

  /** 从逻辑提交向前查找最近的非 reverted 祖先提交 */
  private findPreviousNonRevertedAncestor(startFrom: Commit): Commit | null {
    const seen = new Set<string>([startFrom.id]);
    let ptrId: string | null = startFrom.parent;
    while (ptrId) {
      if (seen.has(ptrId)) break;
      seen.add(ptrId);
      const cand = this.commits.get(ptrId);
      if (!cand) break;
      const eff = this.resolveEffectiveCommit(cand);
      if (eff.status !== "reverted") {
        return eff;
      }
      ptrId = eff.parent;
    }
    return null;
  }

  /**
   * 回滚到指定提交或上一个非回滚祖先提交，返回新的 HEAD 提交。
   * - 默认（未传 targetId）：严格沿非 reverted 逻辑祖先单调回退，永不把已回滚的坏提交再拉回来；
   *   若已到达创世根提交，则安全 no-op 返回当前 HEAD。
   * - 显式指定 targetId：若目标是祖先则将中间提交标记为 reverted，并设置 revertedTo；
   *   仅当目标提交本身为 stable 时才把新提交标记为 stable 并更新 this.stable，
   *   绝不将 reverted 或 probation 提交错误标记为 stable。
   */
  rollback(targetId?: string, reason = "手动或异常自动回滚"): Commit {
    const cur = this.getCommit(this.head);
    const logicalCur = this.resolveEffectiveCommit(cur);

    if (!targetId) {
      const target = this.findPreviousNonRevertedAncestor(logicalCur);
      if (!target) {
        return cur;
      }
      cur.status = "reverted";
      logicalCur.status = "reverted";
      const isTargetStable = target.status === "stable";
      const id = this.makeCommitId(cur.id, `revert: ${reason}`, target.files);
      const rev: Commit = {
        id,
        parent: cur.id,
        revertedTo: target.id,
        message: `revert(${cur.id.slice(0, 8)}): ${reason}`,
        author: "kernel-watchdog",
        timestamp: Date.now(),
        status: isTargetStable ? "stable" : "probation",
        files: { ...target.files },
      };
      this.commits.set(id, rev);
      this.head = id;
      if (isTargetStable) this.stable = id;
      return rev;
    }

    const target = this.getCommit(targetId);
    const logicalTarget = this.resolveEffectiveCommit(target);

    // 收集目标提交及其所有祖先（含 parent 与 revertedTo），绝不将目标或其祖先（如创世 C0）错误标为 reverted
    const targetAncestors = new Set<string>();
    const ancQueue: Commit[] = [target, logicalTarget];
    while (ancQueue.length > 0) {
      const node = ancQueue.pop()!;
      if (targetAncestors.has(node.id)) continue;
      targetAncestors.add(node.id);
      if (node.parent) {
        const p = this.commits.get(node.parent);
        if (p && !targetAncestors.has(p.id)) ancQueue.push(p);
      }
      if (node.revertedTo) {
        const r = this.commits.get(node.revertedTo);
        if (r && !targetAncestors.has(r.id)) ancQueue.push(r);
      }
    }

    // 若目标位于当前物理提交链的祖先位置，将中间提交（不含目标及其祖先）标记为 reverted
    const between: Commit[] = [];
    const seen = new Set<string>();
    let walk: Commit | undefined = cur;
    let foundAncestor = false;
    while (walk && !seen.has(walk.id)) {
      if (walk.id === target.id || walk.id === logicalTarget.id) {
        foundAncestor = true;
        break;
      }
      seen.add(walk.id);
      between.push(walk);
      walk = walk.parent ? this.commits.get(walk.parent) : undefined;
    }
    if (foundAncestor) {
      for (const item of between) {
        if (!targetAncestors.has(item.id)) item.status = "reverted";
        const eff = this.resolveEffectiveCommit(item);
        if (!targetAncestors.has(eff.id)) {
          eff.status = "reverted";
        }
      }
    } else {
      if (!targetAncestors.has(cur.id)) cur.status = "reverted";
      if (!targetAncestors.has(logicalCur.id)) {
        logicalCur.status = "reverted";
      }
    }

    const isTargetStable = target.status === "stable" && logicalTarget.status === "stable";
    const id = this.makeCommitId(cur.id, `revert: ${reason}`, target.files);
    const rev: Commit = {
      id,
      parent: cur.id,
      revertedTo: logicalTarget.id,
      message: `revert(${cur.id.slice(0, 8)}): ${reason}`,
      author: "kernel-watchdog",
      timestamp: Date.now(),
      status: isTargetStable ? "stable" : "probation",
      files: { ...target.files },
    };
    this.commits.set(id, rev);
    this.head = id;
    if (isTargetStable) this.stable = id;
    return rev;
  }

  log(limit = 20): Omit<Commit, "files">[] {
    const out: Omit<Commit, "files">[] = [];
    let cur: Commit | undefined = this.getCommit(this.head);
    while (cur && out.length < limit) {
      const { files: _f, ...meta } = cur;
      out.push(meta);
      cur = cur.parent ? this.commits.get(cur.parent) : undefined;
    }
    return out;
  }

  snapshot(): RepoSnapshot {
    return {
      commits: Object.fromEntries(this.commits.entries()),
      head: this.head,
      stable: this.stable,
    };
  }

  static fromSnapshot(snap: RepoSnapshot): WorldRepo {
    const repo = new WorldRepo({});
    repo.commits.clear();
    for (const [id, c] of Object.entries(snap.commits)) repo.commits.set(id, c);
    repo.head = snap.head;
    repo.stable = snap.stable;
    return repo;
  }
}

export class WorkingTree {
  public readonly touched = new Set<string>();
  constructor(
    public readonly baseCommitId: string,
    public readonly files: Record<string, string>,
  ) {}

  read(path: string): string | undefined {
    return this.files[normPath(path)];
  }
  write(path: string, content: string): void {
    const p = normPath(path);
    this.files[p] = content;
    this.touched.add(p);
  }
  delete(path: string): void {
    const p = normPath(path);
    delete this.files[p];
    this.touched.add(p);
  }
  list(dir = ""): string[] {
    const prefix = normPath(dir);
    return Object.keys(this.files)
      .filter((k) => !prefix || k === prefix || k.startsWith(prefix + "/"))
      .sort();
  }
}
