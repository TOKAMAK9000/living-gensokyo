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
    return "c_" + hashString(`${parent ?? "root"}:${msg}:${sig}:${Date.now()}`).toString(16).padStart(8, "0");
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

  /** 回滚到指定提交（默认上一个提交或 STABLE），返回新的 HEAD 提交 */
  rollback(targetId?: string, reason = "手动或异常自动回滚"): Commit {
    const cur = this.getCommit(this.head);
    cur.status = "reverted";
    const target = targetId ? this.getCommit(targetId) : (cur.parent ? this.getCommit(cur.parent) : this.getCommit(this.stable));
    const id = this.makeCommitId(cur.id, `revert: ${reason}`, target.files);
    const rev: Commit = {
      id, parent: cur.id,
      message: `revert(${cur.id.slice(0, 8)}): ${reason}`,
      author: "kernel-watchdog",
      timestamp: Date.now(),
      status: "stable",
      files: { ...target.files },
    };
    this.commits.set(id, rev);
    this.head = id;
    this.stable = id;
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
