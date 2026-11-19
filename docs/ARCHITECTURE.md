# 幻想乡生长 RPG —— 技术方案 v2

> [!NOTE]
> v2 针对你提的三个问题做了修订：Agent 友好性、持久化与崩溃恢复、三条增长线的协同。v1 里仍然有效的部分（三层状态、事务提交与试运行观察、多层防御、不变式论证）都保留了，下文只写改动和新增的内容。

---

## Part A：Agent 友好性审查

### A.1 v1 的问题

| v1 设计 | 问题 |
|---|---|
| 自研 ECA 规则 DSL（`{"on":..,"if":..,"do":..}`） | 模型在 RL 训练里没见过这种语法，表达能力有限，出错率高，还得往提示词里塞大量说明 |
| 自研 UI 面板 DSL | 同上。而且模型最擅长写的 UI 恰恰是 React/TSX |
| 单次结构化输出生成一个 Patch | 这不是 agentic trace。模型没法读现场、跑检查、看报错、改，只能一次写对 |
| 手动声明 `dependsOn` 依赖 | 模型经常漏写或写错 |
| 自研生成流水线 | 和模型熟悉的「读文件 → 改文件 → 跑测试 → 提交」工作流对不上 |

### A.2 v2 的原则：把世界做成一个代码仓库，让 Agent 用它最熟悉的方式开发

> **世界就是一个 Git 仓库，内容就是 TypeScript 代码，Agent 就是在这个仓库里干活的软件工程师。**

这几乎完全复用了模型在 SWE 类 RL（SWE-bench、Claude Code、Codex 这类任务）里学到的行为：

| 模型已经会的 | 在本系统里对应 |
|---|---|
| `read_file / write_file / edit_file(old_str,new_str)` | 读写世界仓库里的文件 |
| `bash`：`ls / cat / grep / find / git` | **虚拟 shell**，跑在虚拟文件系统上，只开放白名单命令 |
| `tsc`、`npm test` | `gsk check`（类型检查 + 校验器）、`gsk test`、`gsk playtest` |
| 编译器风格的报错 `file:line:col message` | 所有校验器统一按这个格式输出诊断信息 |
| 在分支上开发，`git commit`，提 PR，过 CI | 每个任务一个分支，合并前必须过闸门 |
| `AGENTS.md` / `CLAUDE.md` 约定 | 仓库根目录放 `AGENTS.md`，写明世界的约定 |
| TodoWrite / 子 Agent（Task） | 总导演负责规划和派活 |
| 写 React 组件 | UI 就是 TSX |
| 截图检查（多模态） | `gsk preview` 用无头渲染出图 |

**全系统只有一种语法：TypeScript + 一个有类型的 SDK（`@gensokyo/sdk`）。** 没有任何自研语言，模型唯一要学的是 SDK 的 API，而这些 API 有 `.d.ts` 类型声明，可以 `cat` 出来看，也可以从类型报错里学。

### A.3 世界仓库的结构

```
world/
  AGENTS.md                    # 世界约定、目录规范、禁忌（Agent 必读）
  sdk/                         # 只读：sdk.d.ts + 示例
  bible/                       # 设定圣经（Markdown）
    canon/reimu.md ...         #   东方原作设定卡
    regions.md                 #   宏观区域图
    arcs.md                    #   当前剧情线和埋下的伏笔
    mechanics.md               #   【自动生成】已有机制目录
  map/
    regions.ts                 # 区域图（类型化）
    chunks/c_3_-2.chunk.ts     # 地图区块
  actors/marisa/
    actor.ts                   # 外观、位置、日程
    persona.md                 # 人设，给运行时 NPC Agent 用
    talk.ts                    # 对话（协程写法）
  items/*.ts
  mechanics/fishing/           # 一个「机制」= 规则 + 契约 + 测试
    contract.ts                #   类型契约：状态、事件、动作
    rules.ts                   #   事件处理逻辑
    rules.test.ts              #   确定性测试
  ui/fishing/FishingPanel.tsx  # 交互界面
  features/fishing.md          # 功能说明 + 验收标准（由总导演编写）
```

### A.4 内容代码长什么样（模型非常熟悉的写法）

```ts
// map/chunks/c_3_-2.chunk.ts —— ASCII 图层，省 token，模型画得也准
export default defineChunk({
  region: "misty_lake",
  legend: { ".": "grass", "~": "water.deep", ",": "water.shallow", "T": "tree.oak" },
  ground: [
    "....TT..........",
    "...,,,,,........",
    "..,~~~~~,,......",
    // ... 16 行
  ],
  objects: [ { at: [5, 3], use: fishingSpot({ table: "lake_common" }) } ],
});
```

```ts
// actors/marisa/talk.ts —— 对话写成 async 协程，就是普通代码
export default defineTalk("marisa", async (t) => {
  if (!t.flag("met_marisa")) {
    await t.say("哟，你就是新来的？我是普通的魔法使，雾雨魔理沙DA☆ZE！");
    t.setFlag("met_marisa");
  }
  const c = await t.choose(["借我点东西？", "再见"]);
  if (c === 0) { await t.say("借？那可是“死了以后再还”的借法哦。"); t.give("item:mushroom", 2); }
});
```

```ts
// mechanics/fishing/rules.ts
export default defineMechanic(contract, (m) => {
  m.on("interact", { target: "fishingSpot" }, async (e, ctx) => {
    const fish = ctx.rng.pick(ctx.table(e.target.table));   // 只能用确定性 RNG
    ctx.ui.open("ui:fishing", { fish });                     // 打开交互界面
  });
  m.on("fishing.caught", (e, ctx) => ctx.inventory.add(e.fish, 1));
});
```

```tsx
// ui/fishing/FishingPanel.tsx —— 普通 Preact 组件，只能用白名单组件
export default defineUI("ui:fishing", ({ fish }, { emit, close }) => (
  <Panel anchor="center" title="钓鱼">
    <TensionBar target={fish.difficulty} onSuccess={() => emit("fishing.caught", { fish: fish.id })} />
    <Button hotkey="Esc" onPress={close}>收杆</Button>
  </Panel>
));
```

### A.5 怎么让代码和数据一样安全

如果 AI 写的不再是数据而是代码，v1 的 I1（「不执行不可信代码」）就要重新论证。安全边界从「只允许数据」换成「代码只能在沙箱里跑，且只能通过授权的 API 与外界交互」：

| 用途 | 什么时候执行 | 隔离方式 | 为什么能做到 |
|---|---|---|---|
| 内容（`.chunk.ts`、actor、item） | **构建时**在沙箱里求值一次，产出纯数据 | QuickJS-WASM | 运行时只加载数据，零开销 |
| 规则（mechanics） | 运行时，**由事件驱动**（不是每帧执行） | QuickJS-WASM，跑在 Worker 里，限制内存，用中断回调限制执行时间，只能通过 `ctx` 调用 | 事件驱动的频率很低，QuickJS 的性能完全够用 |
| UI（TSX） | 运行时 | 组件代码跑在 Worker 里，通过 **Remote DOM**（Shopify 开源的方案，Figma 插件也是类似模式）把虚拟树序列化给主线程，主线程只渲染白名单组件 | AI 的代码碰不到真实 DOM，也碰不到内核 |

- **确定性**：沙箱里没有 `Math.random`、`Date`、网络和 I/O，只有 `ctx.rng` 和 `ctx.time`。崩溃恢复靠重放（见 Part B），这一点是重放的前提。
- **依赖自动推导**：直接用 TS 的 `import` 图和对 SDK 符号的引用作为依赖图，不需要 Agent 手写 `dependsOn`。级联回滚因此更可靠。
- **构建链**：esbuild-wasm 转译 → `tsc` 类型检查（跑在 Worker 里）→ 校验器 → 沙箱求值 / 加载。
- 更新后的 **I1'**：AI 的代码只在沙箱里运行，并且只能通过有类型、受限、会被记录的 `ctx` 能力接口产生副作用。

### A.6 Agent 能用的工具（ACI）

参考 SWE-agent 关于「工具接口（ACI）设计」的结论：工具少、名字和模型熟悉的一致、输出简短清楚。

| 工具 | 说明 |
|---|---|
| `read_file` / `write_file` / `edit_file` | 和主流 Agent 工具的签名一致 |
| `bash` | 虚拟 shell，白名单命令：`ls cat grep find head tail git gsk` |
| `gsk check [path]` | 类型检查 + schema + 语义校验 + 跨线一致性校验，输出 `file:line` 诊断 |
| `gsk test` | 跑 `*.test.ts`，这些测试在无头内核里确定性执行 |
| `gsk playtest <scenario>` | 无头模拟：脚本机器人（或测试 Agent）走一遍流程，输出事件日志 |
| `gsk preview <chunk\|ui>` | 无头渲染出 PNG，给多模态模型做自查 |
| `todo_write` | 维护任务清单 |
| `task(agent, brief)` | **只有总导演能用**：派子 Agent |
| `submit` | 提交分支，申请合并（进入闸门） |


---

## Part B：持久化、崩溃恢复、退出后继续

### B.1 v1 的漏洞

| 场景 | v1 的问题 |
|---|---|
| 玩家直接关掉标签页或进程被杀 | 「只保存已转正的状态」意味着最后几分钟的进度会丢 |
| 浏览器清理存储空间 | IndexedDB 可能被系统回收 |
| 新内容导致**崩溃循环**（每次启动都崩） | 没有处理 |
| 退出时 Agent 还在生成内容 | 任务和结果丢失，状态不明 |
| 补丁还在观察期时退出 | 读档后它算什么状态？没定义 |
| 引擎或 SDK 升级 | 旧存档里 AI 写的代码可能跑不起来 |
| 同时开了两个标签页 | 两边一起写，存档冲突 |
| NPC 实时对话（LLM 输出不确定） | 没法重放 |

### B.2 存储设计

- **Web 端**：**SQLite-WASM + OPFS**（SQLite 官方方案，WAL 模式），启动时调用 `navigator.storage.persist()` 申请持久化存储。**桌面端（Tauri）**：原生 SQLite。两端用同一套表结构。
- 每个存档槽是一个 SQLite 库：

| 表 | 内容 |
|---|---|
| `objects` | 按内容哈希寻址的 blob（源码、编译产物、素材）。哈希本身就是校验和，读取时自动验证 |
| `commits` | 世界仓库的提交：parent、tree、作者 Agent、状态（`probation / stable / reverted`）、引擎版本和 SDK 版本 |
| `refs` | `HEAD`（当前游玩的版本）、`STABLE`（最近一个已转正的版本）、各个 feature 分支 |
| `checkpoints` | 游戏状态快照，每个快照都记录它对应的世界提交 |
| `journal` | **预写日志（WAL）**：从上一个快照以来的玩家输入，以及所有外部不确定输入（LLM 回复、Agent 合并事件） |
| `agent_tasks` | 持久化的 Agent 任务队列：状态、幂等键、基于哪个提交、分支 |
| `quarantine` | 被回滚的提交和原因 |
| `boot` | 启动哨兵 |

### B.3 三个关键机制

**① 快照 + 日志重放（事件溯源）**
- 玩家的每个输入和每次外部结果都**追加写入 `journal`**，每 200ms 或遇到关键事件（拿到道具、对话结束、合并内容）时 flush 一次。
- 每 30 秒，或者切换区域、合并内容、触发 `pagehide/visibilitychange` 时写一个快照，并截断旧日志。
- **恢复 = 读最近的快照 + 确定性重放日志**。模拟用固定时间步，沙箱是确定的，RNG 带种子，外部输入有记录，所以重放结果一定一致。
- **LLM 的输出是外部输入**：NPC 实时说的话会作为结果写进日志，重放时直接读日志，不会重新调用模型。
- 如果重放中途出错或结果不一致，就退回只用快照，最多丢 30 秒。
- 结果：**随时直接退出，最多丢约 200ms 的进度**，不需要「保存」按钮（当然也会提供手动存档槽）。

**② HEAD / STABLE 双指针 + 观察期跨会话延续**
- 还在观察期的提交照样保存，状态记为 `probation`，HEAD 指向它，STABLE 仍然指向上一个已转正的提交。
- 读档后，观察期**接着计时**；通过了就把 STABLE 前移，失败就回滚到 STABLE，并按 v1 的补偿规则处理玩家资产。

**③ 启动哨兵（参考 Android A/B 分区回滚和 Chrome 的崩溃循环检测）**
- 启动时写入 `boot = {head, attempt++}`；稳定运行 N 秒后再写入 `healthy`。
- 如果下次启动发现上次没到 `healthy`，并且 `attempt ≥ 2`，就判定是 HEAD 上的新内容导致了崩溃，于是进入**安全模式**：从 STABLE 启动，把 HEAD 和 STABLE 之间的提交隔离起来，再逐个二分重新挂载，找出真正的罪魁。
- 内核本身是手写代码，不受影响，所以安全模式一定能进去。

### B.4 其他场景

| 场景 | 处理方式 |
|---|---|
| 提交到一半时崩溃 | 更新 ref 和写快照在同一个 SQLite 事务里，所以要么全部生效，要么全部没生效 |
| 退出时 Agent 还在工作 | 客户端是唯一权威。服务端把任务状态持久化，完成的结果放进「收件箱」；下次启动时客户端拉取，**重新校验**，然后变基到当前 HEAD，有冲突就丢弃并重新排队。任务按幂等键去重 |
| 服务端崩溃 | 进行中的任务丢失，客户端发现超时后重新派发。因为 Agent 都在分支上工作，所以不会污染世界 |
| 引擎或 SDK 升级 | 提交上记录了 SDK 版本；引擎在 N 个大版本内保留兼容层；挂载失败的旧模块按回滚流程禁用并补偿，**不会崩**；也可以让 Agent 跑一个「迁移任务」把旧模块修好 |
| 存储损坏 | 启动时跑 `PRAGMA quick_check`，blob 读取时校验哈希，自动轮换保留最近 3 份存档备份 |
| 同时开多个标签页 | Web Locks API 保证只有一个写入者，其他标签页只读并显示提示 |
| 备份 / 换电脑 | 存档就是一个 `.gsk` 文件（SQLite 库），可以导出导入，以后也能接云同步 |

### B.5 新增的不变式

- **I8（不丢进度）**：任何时刻退出，丢失的进度不超过 flush 间隔加上一个快照周期（重放失败时的退路）。
- **I9（不陷入崩溃循环）**：连续两次启动都没到 `healthy`，就一定会从 STABLE 启动。由于 STABLE 上的每个提交都通过过观察期，而内核是可信的，所以这次启动能成功。
- **I10（读档就是重放）**：读档时重新跑一遍校验，加上确定性重放，结果和退出时的状态一致；不一致就退回快照。


---

## Part C：三线协同增长的 Agent 系统

### C.1 参考的前沿设计

| 来源 | 借鉴了什么 |
|---|---|
| Anthropic 多 Agent 研究系统（orchestrator-worker） | 主 Agent 负责规划和综合结果，子 Agent 并行干活，每个子 Agent 拿到的是**带明确边界的任务说明** |
| Anthropic《Building Effective Agents》 | 编排者-工作者模式、评估者-优化者循环、能用确定性闸门的地方就别靠模型判断 |
| Claude Code / Codex | 子 Agent 上下文隔离、按目录划分写权限、分支 + CI + 评审 |
| SWE-agent | 工具接口（ACI）设计：工具少、输出短、报错可以直接拿来修 |
| **Voyager** | **技能库**：机制以代码形式不断积累、可复用；自动课程（根据现状决定下一步学什么）；自我验证 |
| Generative Agents | NPC 的记忆流、反思和日程，用在运行时的 NPC Agent 上 |
| 黑板架构 | 世界仓库和设定圣经就是所有 Agent 共享的黑板 |

### C.2 三条增长线怎么对应到系统里

| 增长线 | 产物所在目录 | 依赖关系 |
|---|---|---|
| 内容增长 | `map/ actors/ items/` | **使用**已有的机制（把机制实例化到世界里） |
| 规则增长 | `mechanics/` | **提供**能力（契约），并且会沉淀成技能库 |
| 交互增长 | `ui/` + 按键绑定 | **绑定**到机制的契约上 |

三条线的依赖方向是：规则提供契约，交互绑定契约，内容使用契约。**契约（`contract.ts`）是三条线的公共接口**，也是让它们没法各做各的那个结构性锚点。

### C.3 主从结构

```mermaid
flowchart TD
  SIG["信号<br/>玩家遥测 / 前沿需求 / 伏笔到期 / 剧情节奏"] --> DIR
  DIR["总导演 Director（主，最强模型）<br/>维护设定圣经 + 待办清单<br/>把增长拆成 Feature"] -->|"task"| ARCH
  ARCH["机制设计师 Rulesmith<br/>先写 contract.ts"] --> PAR
  subgraph PAR["基于同一份契约并行开发"]
    R["Rulesmith<br/>rules.ts + 测试"]
    B["Builder / Writer<br/>地图、角色、对话"]
    U["Interface 设计师<br/>TSX + 按键"]
  end
  PAR --> QA["QA 测试员<br/>playtest + preview 截图评审"]
  QA -- "打回" --> PAR
  QA --> GATE["确定性闸门<br/>gsk check 全绿 + 跨线校验"]
  GATE --> MERGE["合并到 HEAD → 进入观察期"]
  MERGE --> DIR
  FAST["快速通道：前沿区块<br/>Builder 单轮生成 → 兜底生成器"] --> GATE
  NPC["运行时 NPC Agent（快速模型）<br/>只能调用机制暴露的工具"] -.-> MERGE
```

| 角色 | 模型档位 | 写权限 | 职责 |
|---|---|---|---|
| **Director（主）** | 最强 | `bible/ features/` | 读信号，决定接下来长什么；写 Feature 说明和验收标准；派活；处理冲突；维护剧情线和伏笔 |
| Rulesmith | 强 | `mechanics/` | 先出契约，再写规则和测试；尽量复用技能库里的已有机制 |
| Builder / Writer | 中 | `map/ actors/ items/` | 地形、建筑、角色、对话，必须符合原作设定 |
| Interface | 中 | `ui/` | 交互界面、按键、首次出现时的引导 |
| QA | 中，多模态 | 只读，可以写 `*.test.ts` | 端到端试玩，看截图评审，打回时给出具体问题 |
| 运行时 NPC Agent | 快 | 不能写，只能调用 `ctx` 工具 | 和玩家实时对话；只能通过机制暴露的工具改世界（`give`、`startQuest`……） |

> [!IMPORTANT]
> 权限按目录强制隔离（和 Claude Code 的权限模型类似）。**合并权不属于任何 Agent**，只属于确定性闸门。Director 能编排，但不能绕过 `gsk check`。

### C.4 防止三条线各做各的：六个机制

1. **增长的最小单位是 Feature（一个纵向切片），不是某一层的补丁。** 比如「雾之湖钓鱼」= 钓鱼机制 + 湖边区块和钓点 + 若鹭姬 + 钓鱼界面和按键。它们在**同一个分支上，一次合并**，三条线一起原子生效、一起回滚。
2. **先写契约，再并行开发。** `contract.ts` 先合进分支，三条线都按它写代码，`tsc` 会强制它们对得上，任何一方偏离都直接报类型错误。
3. **跨线一致性校验是硬闸门**（写在 `gsk check` 里）：
   - 不允许孤儿机制：新机制必须至少有一个内容实例，并且有交互入口（或者明确声明 `headless`）；
   - 不允许悬空 UI：每个界面都要绑定到一个已有的契约事件或状态；
   - 不允许够不着的内容：新内容引用的机制必须能被玩家触发（这一点由 playtest 证明）；
   - 不允许打架的按键：按键绑定在全局唯一。
4. **单一编排者加共享黑板。** 只有 Director 维护计划和设定圣经，Worker 完成后要回报摘要，由 Director 综合、更新 `bible/arcs.md` 和自动生成的 `mechanics.md`。下一轮的所有 Agent 都从同一块黑板开始。
5. **伏笔把三条线串成时间上的链条。** 内容里可以埋伏笔（比如魔理沙提到「下周有花见祭」），伏笔会登记到 `arcs.md`。Director 会把到期的伏笔变成新的 Feature，而这个 Feature 往往需要新规则（祭典摊位）和新交互（摊位小游戏）。内容增长由此**推动**规则增长和交互增长。
6. **Voyager 式的技能库让规则越积越多。** 机制以带测试的模块形式沉淀下来，之后的 Feature 优先 `import` 组合它们（钓鱼加商店等于卖鱼）。规则增长因此是**复利**的，也会自然地喂给内容线（新的 NPC 可以直接用已有的机制）。

### C.5 按延迟分级：Agent 回路太慢怎么办？

| 档位 | 延迟要求 | 怎么做 |
|---|---|---|
| **热**：前沿区块 | 秒级 | 不跑完整的 Agent 回路。区域意图由 Director 提前规划好，Builder **单轮** `write_file` 一个区块，harness 自动跑 `gsk check`，失败给一次修复机会，再失败就用兜底生成器。同时提前预取 1~2 圈 |
| **温**：NPC 对话 | 1~3 秒 | 运行时 NPC Agent 用快速模型，人设和记忆来自 `persona.md` 和记忆流，只能调用工具改世界 |
| **冷**：Feature 开发 | 几分钟 | 后台跑完整的主从回路，做完之后在合适的时机**揭示**（比如「湖边出现了一个钓竿」），玩家不会感觉在等 |

### C.6 一段完整的 Agent trace 示例

```text
[Director] 信号：玩家在雾之湖边逗留了 3 次；arcs.md 里有伏笔「琪露诺挑战」
  todo_write: F-012 雾之湖钓鱼（规则 + 内容 + 交互）
  write_file features/fishing.md   # 验收：能钓到 ≥3 种鱼；有界面；鱼能卖给香霖
  task(rulesmith, "F-012：先出 contract.ts，复用 lib/shop")
[Rulesmith] bash: cat bible/mechanics.md; grep -r "defineMechanic" mechanics/shop
  write_file mechanics/fishing/contract.ts → bash: gsk check  ✔
[Director] task(builder, "F-012：湖边区块 + 钓点 + 若鹭姬")  ∥  task(interface, "F-012：FishingPanel")
[Builder]  edit_file map/chunks/c_3_-2.chunk.ts ... → gsk check
           ✘ c_3_-2.chunk.ts:14:3 objects[0]: 钓点必须在水域边缘一格之内
           edit_file ... → gsk check ✔ ; gsk preview c_3_-2 → (看图) ✔
[Interface] write_file ui/fishing/FishingPanel.tsx → gsk check
           ✘ FishingPanel.tsx:6 emit("fishing.catch"): 契约里没有这个事件，你是不是想写 "fishing.caught"？
           edit_file ... ✔
[QA] gsk playtest fishing_e2e → 钓到 3 种鱼 ✔，卖给香霖 ✔ ; preview ui:fishing ✔
[Gate] 跨线校验 ✔ → 合并到 HEAD（观察期）
[Director] 更新 arcs.md：伏笔「琪露诺挑战」可以接上钓鱼大赛
```

注意 trace 里每一步都是模型熟悉的动作：读文件、写文件、跑检查、看报错、改、提交。唯一新东西是 SDK 的 API 和 `gsk` 子命令，而它们都有类型声明和 `--help`。


---

## Part D：修订后的整体论证与计划

### D.1 v1 → v2 改了什么

| 方面 | v1 | v2 |
|---|---|---|
| AI 写什么 | 自研 JSON DSL | **TypeScript + 有类型的 SDK**，内容在构建时求值成数据 |
| 生成方式 | 单次结构化输出 | **Agent 在仓库里干活**：读、写、跑检查、修、提交 |
| 补丁 | 自定义 Patch 对象 | **Git 提交 / 分支**（内容寻址的对象库） |
| 依赖 | 手动 `dependsOn` | 从 `import` 图自动推导 |
| UI | 自研 UI DSL | TSX + Remote DOM + 白名单组件 |
| 规则沙箱 | DSL 解释器 | QuickJS-WASM 跑在 Worker 里（事件驱动，有时间和内存上限） |
| 存储 | IndexedDB | SQLite-WASM + OPFS（WAL 模式）/ 原生 SQLite |
| 恢复 | 只保存已转正的状态 | 快照 + 确定性日志重放 + HEAD/STABLE 双指针 + 启动哨兵 |
| Agent 组织 | 一条流水线 | Director 主从结构，以 Feature 为单位，契约先行，跨线校验 |

保留不变的：三层状态模型、分帧挂载、试运行观察、补偿式回滚、多层防御，以及不变式 I2~I7。

### D.2 稳定性论证（增量部分）

- **I1'**：AI 写的代码只在 QuickJS / Worker 里运行，副作用只能通过 `ctx`，没有 DOM、网络和 I/O。所以内核能不能崩，只取决于可信代码，与 AI 输出无关。
- **I2'**：合并只有一个入口，就是确定性闸门（`gsk check` + 跨线校验 + 测试）。Agent 的判断只决定「提交什么」，不决定「能不能合并」。
- **I8 / I9 / I10**：见 Part B。
- **把 Agent 当成会犯错的开发者来管**：分支隔离、权限隔离、CI 闸门、观察期，加上回滚。这套管法在真实软件工程里已经被验证过能约束人类开发者，而 Agent 学到的恰恰也是这套流程。

### D.3 扩展性论证（增量部分）

- **新增一种玩法 = 一个 Feature 分支**，内核和 SDK 都不用动。能力不够时只需要往 SDK 里加 API，`.d.ts` 一更新，所有 Agent 自动就能看到。
- **技能库带来复利**：机制越多，新 Feature 越像是在组合已有机制，生成成本和出错率都会下降。
- **换模型不影响系统**：所有角色用的都是通用的 SWE 工具集，不依赖某个模型对私有格式的偏好。
- **Agent 能参与系统自身的演进**：SDK 升级后的迁移、旧模块修复、平衡性调整，都可以交给 Agent 作为普通任务来做。

### D.4 技术栈增量

`esbuild-wasm` · `typescript`（跑在 Worker 里做类型检查）· `quickjs-emscripten` · `@remote-dom/*` · `sqlite-wasm` + OPFS · `isomorphic-git`（或自研内容寻址存储，对外暴露 git 语义）· 虚拟 shell（白名单命令）· 无头内核（Node 和浏览器 Worker 共用，供 `gsk test/playtest/preview` 使用）。

### D.5 里程碑（修订）

| 阶段 | 目标 |
|---|---|
| M0 | 内核 + 一格开局 + 兜底生成器驱动的生长 + SQLite 存储 + 日志重放 + 启动哨兵 |
| M1 | 世界仓库 + `gsk check/test/preview` + 沙箱 + 事务、观察期、回滚 + 混沌测试（I1'~I10） |
| M2 | 快速通道：Builder 单轮生成区块 + 设定圣经 |
| M3 | Director + Rulesmith + Interface + QA 的完整 Feature 回路，跑通第一个纵向切片「钓鱼」 |
| M4 | 运行时 NPC Agent（记忆流 + 工具调用）+ 伏笔系统 |
| M5 | 技能库沉淀、Agent 自主迁移和修复、Tauri 打包 |

### D.6 风险

| 风险 | 缓解办法 |
|---|---|
| 冷档 Feature 生成的成本和耗时 | 模型分档、内容缓存、Director 控制频率（比如每 10~15 分钟游戏时间出一个 Feature） |
| QuickJS 性能 | 规则只允许事件驱动；每帧执行的逻辑必须用 SDK 提供的原生组件 |
| SDK API 设计不好会被 Agent 反复写错 | 用 `gsk check` 的报错统计反过来指导 SDK 改进（ACI 迭代） |
| 剧情长期一致性 | Director 独占设定圣经，定期做「反思和压缩」 |

### D.7 仍然需要你拍板（沿用 v1 的问题）

平台（Web 优先？）、LLM 厂商和预算、美术素材来源、项目性质（非商业 / 单机）。
