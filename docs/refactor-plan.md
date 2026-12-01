# bend-emit-cl 重构计划

- **目标**：用带类型的 IR 表示和优化函数体，由打印器生成 Common Lisp，由 SBCL 生成机器码。
- **服务对象**：host-app 的镜像。基线用 `--iface` 逐模块构建；现用一次 `--image` 构建，仍载入同一个 SBCL 镜像。
- **代码基线**：`main` @ `0e3ba61`。代码与 `8fdb94f` 相同，`src/emit-cl.ts` 有 8,629 行，本文的行号都指这个版本。
- **读者**：维护者，以及执行任务的编码 agent。
- **状态**：带类型的 IR、按定义打印和整镜像发射已完成。待处理的优化见第 7 节和 [IR pass 待办](ir-pass-backlog.md)。结果、学到的事和留下的事见 [重构总结](refactor-summary.md)。

本文每条关于影响的说法都标了来源：

- **已核对**：读过代码，位置属实。
- **已测**：有数字，也写了测法。
- **推断**：没有测量。按它排优先级之前，先把它变成已测。
- **未核对**：别的文档这样说，还没有人复核。

---

## 1. 规则

1. **语义不变。** 不改变 Bend 2 的按需求值、线性类型（`is Type`、`Array`）的安全性、`F32` 的 IEEE-754 行为、`Nat` 超过 `2^48-1` 时的报错。按需求值包括“一个实参只在用到它的路径上求值”：提前求值会改变代价，也会改变 `Nat` 上限报错出现的时机。
2. **先量后改。** 每个任务开始前和结束后各跑一次记分牌（阶段 0），在合入说明里给出差值。没有记分牌数字的优化不合入。
3. **IR 与打印的边界。** Pass 读写 IR，打印器一次生成每个 def 的 Lisp。
4. **判行为，不判输出文本。** 一步改动的判据是：生成的代码算出同样的结果，并且不变慢。具体四项：emitter 的测试（`bun test ./test`，含对 Bend 自己运行结果的一致性测试 `test/conformance.ts`）；host-app 的 `check.sh`；记分牌上分配量不升、时间在噪声内、各 lane 答案一致；每个 pass 在 IR 上有自己的测试，其中写明它必须改写哪些 def。`tools/gen-same.ts` 留作工具：它列出哪些 def 的输出变了，供阅读，不作判据。A1 和 IR 的第 1 到 4 步是纯搬运，当时按“输出不变”判；从 IR 第 5 步起不再要求。
5. **一个任务一个分支。** 在 `.worktrees/<分支名>` 里做，独立验证，独立合入。并发和就地改写类的改动在合入前过一次独立评审。
6. **非目标。**
   - 不写 C、LLVM 或机器码后端。
   - 不把 SIMD 或全类型扁平内存布局当主线（`simd-fold-experiment.md`、`memory-ideas.md` 已有结论）。
   - 不做推倒重来的重写：每次提交之后，全部测试和 host-app 的镜像都要通过。

---

## 2. 现状

### 2.1 管线

```text
HTerm (Checked Book)
  │  值阶段：严格性、记录重建，积和游标孪生，内联决定
  ▼
机器阶段：循环、反向字符串缓冲区、就地填写
  │  按 def 顺序打印函数头、声明和函数体
  ▼
Lisp 文件
```

变量、调用、记录类型和字段读取都在 IR 树上。`loopsCl` 和 `reuseCells` 改写 def 的函数体；打印器按 def 顺序调用 `showDef`，每个复用孪生紧跟对应的制造者。Pass 不接收或返回 def 的 Lisp 文本。

### 2.2 镜像里实际有什么

**已测。** 测法：对 host-app 的 `harness/gen/` 里的 `.lisp` 用 `grep` 计数。生成它的是 emitter `8fdb94f`、host-app `465807df`、bend 2.0.40。基线记分牌的 `static.tsv`（第 4.1 节）给出同样的数；只有字节不同，它不计 `;; bend:` 出处行，合计 9,473,681。

| 项 | 数值 |
|---|---:|
| 文件（`ORDER`：runtime、base、库模块、各 core） | 83 |
| Lisp 总字节 | 11,137,365 |
| 其中 `hub/…/tables.lisp` 一个文件 | 6,158,964 |
| `defun` | 37,617 |
| `(bforce …)` 调用点 | 6,565 |
| `(make-bthunk …)` 创建点 | 872 |
| `ecase $pc`（互尾递归状态机） | 12，全部在 `base.lisp` |
| 跨包调用点 | 1,136 |
| 其中调用 `bend.base` | 963 |

`bend.base` 里被调用最多的小函数（`$char_is_eq` 278 处、`$nat_is_eq` 178 处、`$bool_not` 119 处）已经 `declaim inline`，`base.lisp` 先于各 core 载入，所以 SBCL 能跨文件内联它们。**已核对。**

### 2.3 基线问题与测量

| 编号 | 问题 | 位置 | 状态 |
|---|---|---|---|
| B1 | `bstr-flatten` 和 `bforce` 写完缓存后，不加保护地把 `left`/`right`、`fn` 置为 `nil`。两个线程同时读同一个值时，后到的线程会读到 `nil`。 | `emit-cl.ts:2977-2995`、`3240-3291` | 代码**已核对**。rope 能在记录字段里到达宿主：**已核对**（host-app `harness/toml.lisp:42,46,66`）。thunk 能否到达被共享的值：**未核对**。没有崩溃记录。 |
| B2 | `--iface` 下 `thunkFree()` 恒为假，去 thunk 全部关闭。 | `emit-cl.ts:283` | **已核对**。host-app 的 `build.sh:82` 用 `--iface`。**已测**：eager 在整个镜像里应用 0 次，11,464 个参数全部因 `--iface` 被拒（其中 7,193 个在 `tables`）；这是候选的上界，pass 没有做分析就停了。regex 整程序发射（无 `--iface`）比镜像里的 regex 快 1.9–2.8 倍，分配是 26–45%，`bforce` 是 116 处对 1,208 处；这个差距里混了三件事（去 thunk、Base 同文件、只发射用到的定义），没有分开。能单独收回多少：**未测**。 |
| B3 | 5 处类型没有传到 SBCL：`List` 的 `car`、`bforce` 的结果、`defstruct` 槽位、`bstr-store` 的移位、`nat-chk`。 | `emit-cl.ts:194`、`2049`、`2095`、`2125-2145`、`2958-2968`、`3375-3380`、`8169-8180` | **已测**（基线的 `notes-speed3.raw.tsv`，全局 `speed 3` 下 10,108 条 note）。`bforce` 的结果：最多，例如 `(< (bforce c) 325)` 一处出 3 条 note，`tables` 有 978 个这样的函数，共 2,934 条；这些参数正是 B2 里没能去掉的 thunk，所以这一条和 B2 同根。移位：`ASH-LEFT-C` 的 note 1,550 条，在 699 个函数里，`runtime` 的 `bstr-store` 是其中之一；其余各处是否都来自它，没有逐条查。`nat-chk`：`>-INTEGER-FIXNUM` 的 note 85 条，在 70 个函数里。`List` 的 `car`：复现，例如 `regex` 的 `$pts_ascii` 里 `(< (car xs) 128)` 出 3 条。`defstruct` 槽位：**未单独核对**。 |
| B4 | 互尾递归的每个成员各复制一份 `$pc` 状态机，并丢掉 `ftype`。 | `emit-cl.ts:2600-2641` | 代码**已核对**。镜像里只有 `base.lisp` 的 12 处（**已测**），对各 core 没有影响。 |
| B5 | `pairCl` 把循环里不变的记录也拆开；`regex` 的 3 行 `scanb` 慢了 7–9%。 | `emit-cl.ts:6415`，`ir-records-rfc.md` §8 | 变慢**已测**。原因是 `am` 被拆开：**推断**（RFC 原文是“likely cause, not measured”）。 |
| B6 | 分支体不是常量的整数/字符匹配发成线性 `cond`。 | `emit-cl.ts:2148-2175` | 代码**未核对**，影响**未测**。 |
| B7 | `cons` 递归没有 TRMC；`unwindCl` 不认 `let*` 里的自调用。 | `emit-cl.ts:4950` | **未核对**。 |
| B8 | `sx_strict` 把 `let` 的别名绑定当成严格使用。 | `emit-cl.ts:3768` | **已核对**。与 `turn/cover` 的差异有没有关系：**未核对**。 |
| B9 | 跨模块调用不能内联、不能传拆开的值、不能传游标。 | `emit-cl.ts:483-530`、`8290-8330` | 对 `bend.base` 的小函数不成立（见 2.2）。剩下非 base 的调用点约 173 处（**已测**），影响小。 |
| B10 | 函数体分析需要共享绑定和类型信息。 | 值阶段和机器阶段的 IR | Pass 直接读写 IR；打印器负责生成 Lisp。 |
| B11 | 带 `--runtime-package` 的 core 不发优化策略行。SBCL 的 `compile-file` 和 `load` 都重新绑定策略，`runtime.lisp` 的 declaim 出了文件就失效，所以这些 core 按默认策略（`speed 1`）编译。 | `emit-cl.ts:636-649`、`8302` | **已测**：83 个模块里 81 个如此；生产的 fasl 合计 33,172,902 字节，与默认策略下编出的相等，全局 `speed 3` 下是 27,924,865。note 是 84 条对 10,108 条。**运行速度测了一类负载**：regex 上全局 `speed 3` 比现状快 8–9%，单个模式最多 25%，分配量相同（T0.4，host-app 的 `tools/image-bench`）；hash 快 27–29%；toml 和 wire 的差别在噪声之内。独立发射的基准（`tools/regex-go`）有策略行，所以基准和生产不是同一种代码。 |

---

## 3. 顺序

| 阶段 | 内容 | 任务 |
|---|---|---|
| 0 | 记分牌和基线 | T0.1–T0.5 |
| 1 | 不依赖架构的修复 | T1.1–T1.5 |
| 2 | 架构：拆分、IR、打印 | A1–A4 |
| 3 | 写在 IR 上的优化 | O1–O8 |

理由：

- 阶段 0 先行，因为第 2.3 节里多数“影响”还是推断。
- 阶段 1 的修复都是局部改动，不会被 IR 迁移推翻。
- TRMC、互尾递归、跨模块 ABI 和高阶函数特化在现有 IR 上实现。
- 例外：O1 和 O2 很小，不依赖 IR，记分牌给出理由后可以提前。

---

## 4. 阶段 0：记分牌

**已完成。** 记分牌对一个 emitter 检出给出一组表。之后每个任务用它报差值。

- **T0.1 静态计数**：`bench/score/static.ts <生成目录>`。每个模块一行：字节（不计 `;; bend:` 出处行）、`defun` 数、`bforce` 处数、`make-bthunk` 处数、`ecase $pc` 处数、跨包调用处数（总数、其中到 base 的）。
- **T0.2 SBCL 计数**：`bench/score/notes.sh <生成目录> [--policy speed3] [--raw <文件>]`。按 `ORDER` 编译并载入每个文件。每个模块一行：编译秒数、fasl 字节、`compiler-note` 条数。原始表每条 note 一行（模块、所在函数、note 文本）。
- **T0.3 pass 计数**：`bench/score/passes.ts <报告目录> [--by-module | --reasons]`。报告目录由 host-app 的 `emit-all.ts --emitter <检出> --report <目录>` 写出。
- **T0.4 动态基准**：host-app 的 `tools/image-bench/bench.sh`。按生产的方式构建（按 `ORDER` 逐文件编译），在载入的模块上跑 regex、toml、hash、wire 四类负载，走宿主调用的入口。三条 lane：`file`（文件自己声明的策略，即生产现状）、`speed3`（构建前全局 `proclaim`）、`whole`（regex 整程序发射，只跑 regex 负载）。
- **T0.5 基线和差值**：host-app 的 `tools/score/run.sh <输出目录> [--emitter <检出>]` 用指定的 emitter 把镜像发射到临时目录，写出上面四类表和 `meta.txt`（各版本和机器）。`bench/score/diff.ts <a> <b>` 比较两份记分牌，只列出变了的值。基线在 host-app 的 `tools/score/baseline`，emitter 是 `3df719e`（`src` 与 `0e3ba61` 相同）。

用法：一个任务改完 emitter 后，在它的检出上跑 `run.sh`，再用 `bench/score/diff.ts` 和基线比。`meta.txt` 里只有 emitter 一行不同时，比较才成立。

### 4.1 基线（emitter `3df719e`，host-app `465807df`，bend 2.0.40，SBCL 2.6.10，Apple M3 Max）

| 表 | 合计 |
|---|---|
| 静态 | 83 个模块，9,473,681 字节，37,617 个 `defun`，6,565 处 `bforce`，872 处 `make-bthunk` |
| note，文件自己的策略 | 84 条；编译 18.1 秒；fasl 33,176,886 字节 |
| note，`speed 3` | 10,108 条；编译 21.6 秒；fasl 27,928,849 字节 |
| pass | 应用 1,617，拒绝 13,660；其中 eager 应用 0，拒绝 11,464 |

| 负载 | `file` ms | `speed3` ms | `whole` ms | `file` MB | `whole` MB |
|---|---:|---:|---:|---:|---:|
| regex，20,000 条短用例 | 922.38 | 850.10 | 486.58 | 4,326 | 1,957 |
| regex，5,000 条中等用例 | 628.70 | 574.17 | 223.71 | 3,930 | 1,032 |
| toml，300 个模型，99,367 字符 | 13.77 | 12.97 | - | 143.7 | - |
| hash，4,194,301 字节 | 43.96 | 31.09 | - | 25.2 | - |
| hash，20,000 次 256 字节 | 59.66 | 43.59 | - | 48.0 | - |
| wire，9,212 个事件 | 0.67 | 0.65 | - | 1.8 | - |

- **重复性**：同一个 emitter 从两个检出各跑一次，静态、note、pass 三类表逐项相同；基准的单行时间最多差 12%（hash 的一行），其余各行在 5% 以内。小于这个幅度的时间差不算数。
- **toml 每读一个字符分配 1,446 字节**，每秒读 7 MB。这是镜像里按输入量算最贵的一条路径，上一版计划没有提到它。
- **wire 每个事件 73 纳秒**。host-app 自己的 core 不是时间所在；时间在库模块（regex、eztoml、hash）里。

---

## 5. 阶段 1：不依赖架构的修复

### T1.1 运行时的并发安全

拆成两半。

**T1.1a rope（`bstr-flatten`）。** 必做。要保证的性质：

1. 读线程不会把 `nil` 子节点当作字符串用。
2. `flat` 对其它线程可见时，它的内容已经写完（ARM64 是弱内存序）。
3. 压平之后，子树仍然能被 GC 回收。
4. 单线程的 `bench/text/bench.sh` 不变慢。

已做：旧 runtime 在 12 个线程、3,000 轮下报 `TYPE-ERROR` 并读出错串；`test/concurrency.test.ts` 是它的夹具。独立评审提出的两处已改（`bstr-head` 先走左子节点再看 `flat`）。

做法：用 `sb-ext:compare-and-swap` 发布 `flat`，胜出的线程才清 `left`/`right`；读线程把 `left`、`right` 读进局部变量，任一为 `nil` 就重读 `flat`。同时把 `bstr->string` 确认为 `bend.runtime` 的导出符号。

**T1.1b thunk（`bforce`）。** 先回答两个事实，再决定做不做：

1. thunk 只在 `lazy_arg`（`emit-cl.ts:1854`）创建，作为惰性参数的实参。它能否进入记录字段、列表或闭包，并经公共函数的返回值到达宿主？
2. thunk 的函数体里能否出现 就地填写 pass 生成的写入？不能的话，两个线程重复求值同一个 thunk 无害，只需保证性质 1 和 2；能的话，必须保证至多求值一次。

已做。两个事实的答案：

1. 能。thunk 存在于惰性参数的变量、帧循环保存的变量和捕获了它的闭包里；字段和返回值是求过值的，但闭包是一等值，可以经返回值、字段或列表到达宿主。一个闭包至多调用一次（Bend 的闭包是仿射的），所以路径不是“一个闭包被两个线程调用”，而是：可复用（`+`）的惰性参数被多个闭包各自捕获，宿主在不同线程上各调用其中一个，每个只调一次。这是按语言判的，不看某个镜像里有没有这样的程序。
2. 能。校验器只拒绝 thunk 里直接出现的就地填写；thunk 的函数体可以调用一个填写自己参数的 def，也可以调用 `Array.set`，两者都就地改写函数体捕获的仿射值。所以必须恰好求值一次。第一版答的是“不能”，做成了“可能各算一次，先完成的赢”，评审用程序否定了它：`test/fixtures/thunk_share.bend` 里 8 个闭包共享一个这样的惰性参数，8 个线程各调一个，那一版 2,400 次调用里 2,368 次答错（Bend 的答案都是 1）。

做法：值槽初始是 `+unforced+`（一个别处拿不到的对象），读到别的就是结果，快路径读一个槽。函数槽依次是函数、正在求值的线程、空：线程用 CAS 把函数槽换成自己来认领，认领到的求值并用 CAS 发布结果，其余线程让出处理器等值槽。求值中途退出（函数体报错）时函数槽换成一个报错的函数，之后每次读都报错，没有线程空等。函数体读到自己的 thunk 时报错而不是等自己。`done` 槽删除。

不会互相等：thunk 的函数体只能引用它创建之前就有的值，仿射的值也不会被就地改写成指向更新的东西，所以两个 thunk 不会互相在对方的函数体里。这一条是论证，没有证明。

结果（`test/fixtures/thunk-race.lisp`、`thunk-share.lisp`）：

- 最初的运行时在 12 个线程、2,000 轮、每轮 16 个 thunk 下报 138 次“NIL 不是函数”、读到 26 个错值、10,306 个 thunk 给了不同线程不同的对象；现在三项都是 0，每个函数体恰好运行一次。
- 函数体报错的 3,200 个 thunk：41,600 次读全部报错，函数体各运行一次。
- 共享惰性参数的闭包（就地填写的格子、就地写的数组各一例）：8 个线程 300 轮，全部答 1。
- 五处变异里四处（不认领、退出时不换成报错函数、发布不用 CAS、不查自读）各自让测试失败或超时；第五处“先清函数槽再发布”仍然正确，测试不区分。
- host-app 镜像的基准交替对比（对改动前）：中位数 1.00，范围 0.95–1.07；toml 解析两次测量都慢 3%–5%，其余在噪声内。分配略降（thunk 少一个槽），fasl 小 0.3%，编译 note 不变，逐 def 的计数全同。
- 标记用过 thunk 自身（不必读全局变量），有一条 regex `is_match` 稳定慢 12%，换成全局对象后消失；原因没有查。

验收：新增 `test/concurrency.test.ts`，8–16 个线程对共享的深层 rope（以及 T1.1b 做了的话，共享的 thunk）反复读，结果逐字节一致，没有错误。之后按 host-app 的 `docs/handoff-bend-runtime-concurrency.md` 完成宿主一侧。

### T1.2 `--iface` 下恢复去 thunk

基线的问题：`thunkFree()` 在 `--iface` 下恒为假，因为别的模块可能调用任何 def 并传入 thunk。

上一版的做法（对外入口先 `bforce` 再调严格主体）违反规则 1：它把可能用不到的实参提前求值了。

核对的事实：Bend 模块没有可见性信息。镜像的 iface 里有 17,886 个函数，被别的模块引用的只有 116 个（14 个模块）。

做法（已完成，emitter `e802845`）：

1. 每个 `.iface.json`（schema 2）在 `uses` 下列出本模块引用的其它模块的 def。
2. 构建把每个模块发射两遍。第一遍不带表，把各接口的 `uses` 合并成导出表；第二遍带 `--exports <file>`。
3. 带表时只有表里的 def 保持惰性签名，其余照常运行 THUNKFREE 分析。
4. 表外的 def 在接口里标 `closed`。引用 closed def 的发射被拒绝并指名要重发的模块，所以过期的表不会把 thunk 传给按值读的参数。

代价：一个模块的输出取决于谁引用它；新增一个跨模块引用，被引用的模块要重发。构建时间翻倍（两遍）。被导出的 116 个 def 仍然惰性；“两个版本”的做法没有做，留给 A2 的发射形状。

结果（记分牌，对 4.1 的基线）：

| 指标 | 基线 | 之后 |
|---|---:|---:|
| eager 应用 / 拒绝 | 0 / 11,464 | 10,579 / 885 |
| `bforce` 处数 | 6,565 | 1,013 |
| thunk 创建点 | 872 | 704 |
| `speed 3` 下的 note | 10,108 | 3,821 |
| fasl 字节（`file`） | 33,176,886 | 31,759,057 |
| regex 20,000 条短用例，`file` ms / MB | 922 / 4,326 | 676 / 2,936 |
| regex 5,000 条中等用例，`file` ms / MB | 629 / 3,930 | 386 / 2,461 |
| hash 4 MB，`file` / `speed3` ms | 44.0 / 31.1 | 32.2 / 17.5 |
| toml，`file` ms | 13.8 | 14.7（噪声内） |

整程序发射的 regex 仍是 488 / 224 ms，剩下的差距来自同文件 Base 和摇树。各 lane 答案一致，host-app 的 `check.sh` 全过。toml 的分配不变（143.7 → 141.6 MB），它的问题不在 thunk。

### T1.3 把类型传到 SBCL

逐条先在 T0.2 的原始表里复现，再改：

1. **已完成。** `Field` 读取 `car` 或 `cdr` 时，打印器用 `the` 写出 `readTy` 提供的结果类型。
2. **已完成。** `Force` 使用自身变量的类型。
3. `defstruct` 的非标量槽位加 `:type`。注意两点：互递归 ADT 的前向引用；`safety 1` 下每次构造多出来的类型检查要测，不能直接算作收益。
4. `bstr-store` 里 `(* 4 (- len pos))` 的范围声明，避免 128 位移位。
5. `nat-chk` 的返回类型收紧为 `bend-nat`；统一 `nat-in`（上限 `2^53`）和公共 wrapper 的 `bend-nat`（上限 `2^48-1`）。后一条改变宿主契约，改之前要问。

已完成的两条（emitter `0f77d80`、`9a595aa`）：

- 第 4 条：`bstr-store` 的 `4*n < l` 写成 `n < ceiling(l/4)`。同一提交把 `str-in` 的 `coerce` 移到不内联的 `str-in-copy`：它原来被内联进每个调用点，816 条 note 来自它。
- 强制求值：`clTy` 从 `Force` 的变量取类型。类型为 `t` 时只写 `bforce`；否则用 `the` 标明结果类型。

| 指标 | T1.2 之后 | 第 4 条 | 第 2 条 |
|---|---:|---:|---:|
| `speed 3` 下的 note | 3,821 | 1,443 | 1,093 |
| 带类型的 `(bforce p)` / 全部 | 0 / 1,013 | 0 / 1,013 | 858 / 1,013 |
| regex 20,000 条短用例，`file` / `speed3` ms | 675 / 629 | 675 / 629 | 605 / 562 |

note 数和时间的对应很弱：第 4 条去掉 2,378 条，时间不变。其余负载在两步之后都在噪声之内。

待处理项见 IR pass 待办表。表中的 1,093 条是本组测量的计数，主要来自对和列表的字段读取（其中 regex 模块 516 条），其次是元素类型未知的数组（74 条）和 turn/foldtime 需要 128 位运算的乘法（64 条）。

### T1.4 note 门禁

用 T0.2 的计数做一个测试，接入 `./test.sh`：一组热路径 fixture 的指定函数里不得出现给定的 note（如 `forced to do GENERIC-+`）。名单从 T1.3 修掉的条目开始。

### T1.5 `sx_strict` 的别名

`let`/`let*` 的绑定形如 `(v p)` 时，不直接判 `p` 严格，而是把 `v` 一起跟踪。然后查 `turn/cover` 的差异（host-app `docs/cores.md`），用 `--repro` 缩出最小例子，加进 fixture。

### T1.6 每个 core 自带编译策略（B11）

当时的修复：带 `--runtime-package` 的 core 在 `in-package` 之后发一行 `(declaim (optimize (speed 3) (safety 1) (debug 0)))`。对 T1.3 之后的镜像，`file` lane（生产的构建方式）：

| 负载 | 之前 ms | 之后 ms | 倍数 |
|---|---:|---:|---:|
| regex，20,000 条短用例 | 605 | 565 | 0.93 |
| regex，5,000 条中等用例 | 367 | 343 | 0.93 |
| hash，4,194,301 字节 | 32.5 | 17.6 | 0.54 |
| hash，20,000 次 256 字节 | 43.0 | 23.8 | 0.55 |

- fasl 合计 26,565,240 字节（基线 33,172,902）。
- 全镜像在默认的 1 GB 堆里编得完（22 秒），host-app 的构建不用改。
- 代价：SBCL 在构建时多印约 1,100 条 note。
- `file` 和 `speed3` 两条 lane 从此是同一种构建。

镜像的 704 个 thunk 体内没有就地写入；在这组输出中，重复求值不重复写入记录。

---

## 6. 阶段 2：架构

### A1 机械拆分和 `CompileContext`

**已做**（`main@1091a3d`）。`src/emit-cl.ts` 从 8,712 行降到 922 行，只留入口、出处表和命令行；43 个模块级变量收进 `src/context.ts` 的对象 `C`。镜像 83 个模块的输出逐字节一致。

源文件布局：

```text
src/
├── emit-cl.ts, context.ts, report.ts, backtrace.ts
├── frontend/   terms、reach、file、describe
├── ir/         types、node、validate、dump
├── lower/      to-values（HTerm→甲）、to-machine（甲→乙）、heads、dup-check、emit、match、arena、intrinsics
├── pass/       IR pass：values、rebuild、normal、sig、twin、products、cursor、strict、strict-ops、inline、loops、reuse
├── opt/
│   ├── forward-string.ts  Lisp 缓冲区运行时和导出符号
│   ├── frames.ts          Lisp 形式的排版及识别辅助函数
│   └── strictness.ts      Lisp 形式的解析和严格性判断
├── codegen/    print、print-def、print-frames、form、naming
└── runtime/    runtime
```

### A2 IR 的 RFC

[IR RFC](ir-rfc.md) 说明表示和各阶段的边界：

1. **两个阶段。** 值阶段描述擦除后的 Bend；尾调用可用 `Jump`，但没有 `Loop` 或显式 thunk。严格性、便宜程度和内联开销在值阶段计算。机器阶段表示强制求值、延迟计算、循环和就地写入；校验器按阶段检查节点。
2. **类型。** 自己的一小组 `Ty`，下降时从 Bend 类型算一次，保留元素类型和分量类型；CL 类型在打印时算出。
3. **绑定。** 引用指向变量对象。机器下降分配 Lisp 局部变量名，打印器读取变量的名字提示。
4. **模块归属（IR 初期的方案）。** 单元的模块表用一个空键占位。发射入口选择输出文件的 Lisp 包，外部调用的符号由接口确定。

决定者：Randall。落地步骤在 RFC 第 6 节，A3 是它的第 1、2 步，A4 是第 3 到 5 步；判据见规则 4。pass 怎样分族和排序在 [pass-pipeline-rfc.md](pass-pipeline-rfc.md)，每一步的状态在它的 3.6 节。

**发射形状已做。** [发射形状 RFC](emit-shape-rfc.md) 第 8 节记录 W3 和 W4：host-app 用一次 `--image` 构建；同一个 `Unit` 分析所有模块，打印时按模块分包、出文件。逐模块单独发射及其接口已删除，独立 core 发射保留。

### A3 模块头和类型表（`Unit`）

**已做。** `Unit` 持有类型表、构造器表、类型实例和 def 表（参数、返回类型、求值模式、所在循环）。边表 `PAIR_PARTS`、`RECORD_KINDS`、`FORCE_TYPES` 已删。IR 的转储用 `BEND_EMIT_IR_DUMP=<文件>`。

### A4 函数体 IR 与打印

1. **已完成。** 函数体从 `HTerm` 下降至值阶段和机器阶段，再打印为 Lisp。
2. **已完成。** 严格性、内联、记录重建、积和游标在值阶段处理。循环、堆帧、两种字符串缓冲循环和记录复用在机器阶段处理。
3. **已完成。** `showDef` 为含 `Jump` 的单臂循环声明类型不是 `t` 的入口参数；节点打印器根据 `Force` 自身变量的类型标注 `bforce` 的结果。

校验器每次发射都跑，甲和乙的函数体都查：变量先绑定后使用、实参个数、多值的个数、类型相容。就地填写的目标必须是与构造器同类型的线性变量，且写入不能在闭包或 thunk 内。

---

## 7. 阶段 3：写在 IR 上的优化

每一项开始前，要有记分牌给出的理由。顺序由数字决定。

| 编号 | 内容 | 现在知道的 |
|---|---|---|
| O1 | 分支体不是常量的整数/字符匹配发成 `cl:case` | 在模式匹配的下降里，不依赖 IR，可提前。影响未测。 |
| O2 | 积的 pass 不拆循环里不变的记录 | 先测 `am` 是不是原因。 |
| O3 | `cons` 递归的 TRMC | `memory-ideas.md` 标为 measuring。绑在 `let*` 里的自调用，循环 pass 已经认。 |
| O4 | 互尾递归不再用 `$pc` 状态机 | 镜像里只有 12 处。先做一个实验：SBCL 的 block compilation（`start-block`/`end-block`）能否代替 `labels` 方案。代价是编译时间，以及块内函数不能单独重定义。 |
| O5 | 跨模块 ABI：导入方直接调用值版本、拆开的值、游标 | 非 base 的跨包调用约 173 处，优先级低。 |
| O6 | `regex-open.md` 的遗留热点：`lits.find`、`Bytes` skip | 在 T1.2 之后重测。 |
| O7 | 内部函数 `(safety 0)` | 前提：`--debug`（`safety 3`）跑通全部测试和镜像。实测增益明显才做成选项。 |
| O8 | 已知高阶函数的特化（`List.map`、`List.fold` 等） | 只有 IR 上才好做。 |

---

## 8. 合入前的检查

1. `bun tools/typecheck.ts`。
2. `./test.sh`。
3. `./variants.sh --count 25`。
4. `conformance.ts --debug`（`safety 3` 下没有错误的类型声明）。
5. 改了 `CL_RUNTIME`：`test/concurrency.test.ts`。
6. 用这个提交重建 host-app 的镜像，零警告载入，跑 host-app 的 `./check.sh`。
7. 记分牌的前后差值，写进合入说明。
8. 优化条件有增改：同步 `--report` 的文案和 `docs/techniques.md`。

求值时序的改动已完成：发射器默认按值求值，计划中提到的求值方式开关已不存在。

---

## 附：与上一版（`0e3ba61`）的编号对照

| 上一版 | 本版 | 变化 |
|---|---|---|
| — | T0.1–T0.5 | 新增 |
| T1.1 | T1.1a、T1.1b | 拆开；thunk 一半先核对事实 |
| T1.2 | T1.2 | 入口不再 `bforce`，改为两个版本 |
| T1.3–T1.5 | T1.3–T1.5 | 先复现再改 |
| T2.1 | O4 | 降级：镜像里只有 `base.lisp` 用到 |
| T2.2 | O2、O5 | 拆开 |
| T2.3 | O1 | — |
| T2.4 | O3 | — |
| T2.5 | O6 | — |
| T2.6 | O7 | — |
| T3.1 | A1 | 提前到阶段 2 |
| — | A2 | 新增：IR 的 RFC |
| T3.2 | A3 | — |
| T3.3 | A4 | — |
| T3.4 | O8 | — |
