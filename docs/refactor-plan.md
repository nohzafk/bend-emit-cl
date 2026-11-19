# `bend-emit-cl` 架构整改与优化演进方案

> **定位**：`Proved in Bend 2. Run natively in the SBCL image.`
>
> **目标**：把 `bend-emit-cl` 从“8,629 行单文件、依赖 8 重字符串/S-Expr 后置补丁的发射器”，分三阶段演进为**以统一 Typed IR 为中枢、充分释放 SBCL 原生后端能力、并为 `host-app`（78 个核心同镜像运行）深度优化的正式中端优化编译器**。
>
> **代码基线**：`main` @ `8fdb94f`（`src/emit-cl.ts` 8,629 行）。
>
> **读者**：项目维护者与后续接手执行整改任务的编码 Agent。本文档给出架构方向、问题定性、改造方案与验收标准，**不是要求一次性重写的巨型任务**——每个子任务（`T1.x` / `T2.x` / `T3.x`）均应独立开分支、独立验证、独立合入。

---

## 执行 Agent 必读：工程铁律与红线

开始任何子任务前，必须先通读并遵守以下边界（承接 `docs/memory-ideas.md`、`docs/simd-fold-experiment.md`、`docs/ir-records-rfc.md` 的已验证结论）：

1. **语义零漂移（最高优先级）**：不得破坏 Bend 2 的非严格/按需语义、线性类型（`is Type` / `Array`）安全性、IEEE-754 `F32` 语义及 `Nat` $2^{48}-1$ 立即数上限报错语义。任何优化合并前必须通过 `./test.sh`（含全部差分用例与模板变体）。
2. **先度量再优化**：性能向任务必须遵循 `docs/memory-ideas.md` 的原则——先按对象种类统计分配字节数、实测时间与 SBCL `compiler-note`，再用基准（`bench/run.sh`、`host-app/tools/regex-go`、`host-app/tools/hash-bench`）验证实际收益。禁止“凭感觉改写”。
3. **单一权威原则（Single Cut）**：在阶段三迁移 IR 时，严禁维护“文本”与“IR 树”两套平行权威。整个 Pass 链只允许存在**一个切点**：切点之前读写 IR，切点之后读写 Lisp 文本；每迁完一个 Pass 就把切点往后挪一步，直到切点到达最终打印器。
4. **明确的非目标（Non-Goals）**：
   - 不自造 C / LLVM / 机器码后端——机器级优化与代码生成坚定交给 SBCL；
   - 不把 SIMD 或全类型扁平内存布局（Goose 全模型）当作架构主线（已在 `docs/simd-fold-experiment.md` 与 `docs/memory-ideas.md` 证伪）；
   - 不做推倒重来式大重写——任何提交都必须保持已有全部测试与 `host-app` 78 个核心绿灯。

---

## 第 0 章：现状诊断与问题地图（基线 `8fdb94f`）

### 0.1 当前真实编译管线

`8fdb94f` 相比早期版本已经积累了极高价值的优化资产（`beager`/`THUNKFREE`、`pairCl` 积类型多值拆包与透传、`reuseCl`、`rebuildCl`、去闭包化 `unwindCl`、`buildCl`/`fwdCl`、三阶段 `peelCl` 跨调用游标、稠密 `U32` 查表、`ieee-floats`、`--arena`、`--debug`、`--report`、`--iface` SHA-256 指纹校验）。

但从编译器架构看，它目前仍处于**“直译文本发射器 + 8 重字符串后置 Pass 叠床架屋”**的形态（见 `src/emit-cl.ts:8089`）：

```text
HTerm (Checked Book)
  │
  ▼  [多轮不动点重发射循环 src/emit-cl.ts:8050-8075]
  │  cl_def() 直接拼接 Lisp 文本 -> sx_parse() 读回 Sx -> sx_strict() / THUNKFREE -> 整文件重发文本
  ▼
rawDefTexts: string[]
  │
  ├─▶ fwdCl()        [sx_parse -> 改写 -> 拼字符串]
  ├─▶ peelCl()       [字符串/正则/sx_parse -> 拼字符串]
  ├─▶ rebuildCl()    [sx_parse + rebuildCtors() 边表 -> 拼字符串]
  ├─▶ unwindCl()     [sx_parse -> 拼字符串]
  ├─▶ pairCl()       [sx_parse + PAIR_PARTS 边表 + 反解析 ftype -> 拼字符串]
  ├─▶ reuseCl()      [sx_parse + ReuseType 边表 -> 拼字符串]
  ├─▶ buildCl()      [sx_parse -> 拼字符串]
  └─▶ loopTypesCl()  [正则反解析 ftype -> 注入 declare]
  │
  ▼
SBCL (compile-file -> .fasl)
```

这套结构在功能快速探索期效率很高，但现在文件已达 **8,629 行**，带有十余个模块级可变全局状态与边表（`FL`、`LAZY`、`LAZYSYM`、`THUNKFREE`、`THUNKED`、`PAIR_PARTS`、`REUSED`、`INLINE_COST`、`EXP_COST`、`SYMTAB`、`ANALYSIS`、`DEFPARAMS`、`IFACE_DIR` 等），开始出现明显的**后端契约泄漏、跨 Pass 退化与维护天花板**。

### 0.2 经代码与 SBCL 实测验证的核心问题总表

| 优先级 | 编号 | 问题现象与实测证据 | 精确位置（基线 `8fdb94f`） | 对 `host-app` 的直接影响 |
|---|---|---|---|---|
| **P0** | **B1** | **高危并发数据竞争**：`bforce` 与 `bstr-flatten` 在发布缓存后非原子清空 `bthunk-fn` / `bstr-cat-left,right`；且 `bstr-store` 保留 `bstr-cat`、`host_out` 不压平嵌套字段，导致未压平 Rope 逃逸到宿主 Lisp | `src/emit-cl.ts:2977-2995` (`bforce`)、`3240-3291` (`bstr-flatten`)、`3375-3380` (`bstr-store`) | `host-app` 在 `cl-scope` 多线程中共享 Bend 记录时存在随机崩溃风险（详见 `host-app/docs/handoff-bend-runtime-concurrency.md`） |
| **P0** | **B2** | **`--iface` 模式一刀切禁用 `THUNKFREE` (`eager`)**：`thunkFree()` 第一条判断就是 `!IFACE_DIR`，哪怕是模块内部未导出、外部不可能调用的私有循环 helper（如 `dfas`/`dfab`/`skip.str`）也被迫退回 lazy + `bforce` | `src/emit-cl.ts:282-284`、`8082-8086` | **`host-app` 78 个核心全部用 `--iface` 构建！** 意味着 `73ccf75` 的去 thunk 收益在真实生产构建里 **100% 归零** |
| **P0** | **B3** | **SBCL 类型契约 5 处残余漏风**（已在 `8fdb94f` 实测 `sb-ext:compiler-note` 复现）：<br>① `List` 的 `(car $0)` 缺 `(the <elemType> ...)`（`$SUM_LIST_GO` 退化为 `GENERIC-+` full call + `>-INTEGER-FIXNUM`）；<br>② `(bforce k)` 缺 `(the <clType> ...)`（`$TAIL_ACC` 退化为 `GENERIC-+` full call）；<br>③ `defstruct` 的 `hasValidInit` 跳过所有用户 ADT/`tuple`/`simple-vector`/`function` 槽位 `:type`；<br>④ `bstr-store` 中 `(* 4 (the fixnum (- len pos)))` 触发 `ASH-LEFT-C/FIXNUM=>S128`；<br>⑤ `nat-chk` 声明宽泛 `integer` 且 `nat-in`（$2^{53}$）与 `bend-nat`（$2^{48}-1$）边界不一致 | `src/emit-cl.ts:194`, `2049`, `2095`, `2125-2145`, `2958-2968`, `3375-3380`, `8169-8180` | 导致列表遍历、未去 thunk 的热循环、嵌套记录字段读取、字符串存储路径静默回退到 SBCL 泛型分发 |
| **P1** | **B4** | **互尾递归 SCC 使用 `$pc` 状态机且每个成员复制整份 SCC**：代码量 $O(k^2)$ 膨胀，丢弃 `ftype`，并被 `loopTypesCl`、`peelCl`、`buildCl` 全部跳过 | `src/emit-cl.ts:2605-2641`, `4289` | 解析器/状态机类 core（如 `wire/*`、`regex`）的互尾递归函数体膨胀且失去 SBCL 类型特化 |
| **P1** | **B5** | **`pairCl` 拆包循环不变记录导致寄存器溢出**：`docs/ir-records-rfc.md` §8 已实测 `dfab` 中不变记录 `am` 拆包后参数 22→25，导致 `regex` 多个 `scanb` 用例反而慢 7–9% | `src/emit-cl.ts:6415` (`pairCl`)，`docs/ir-records-rfc.md:403-419` | 直接拖慢 `host-app` 的正则扫描热循环 |
| **P1** | **B6** | **非折叠多分支整数/字符匹配退化为线性 `cond`**：`087e723` 仅处理“结果全为常量且稠密”的 `U32` 查表；带分支体代码的状态机/字符分类仍生成线性 `cond` 链，未利用 SBCL 的 `cl:case` 跳表/二分优化 | `src/emit-cl.ts:2148-2175` | 影响 `wire/*-stream`、JSON/SSE、TOML、正则状态分派热路径 |
| **P1** | **B7** | **列表构建缺 TRMC + `unwindCl` 覆盖盲区**：`cons` 递归仍需先分配 `$k` 堆帧再逆序展开；且 `unwindCl` 不识别被 `emit_hold` 提入 `let*` 的自调用（如 `sum_non_tail`） | `src/emit-cl.ts:4950` (`unwindCl`)、`docs/memory-ideas.md:133` | 列表变换、深层非尾递归核心的分配与栈开销 |
| **P1** | **B8** | **`sx_strict` 将 `let` 别名绑定误判为严格使用**：`a = x; if cond then a else 0` 发出 `(let* ((_a_0 _x_0)) ...)`，`sx_strict` 看到右侧 `_x_0` 即判严格 | `src/emit-cl.ts:3765-3768` | 与 `host-app/docs/cores.md:17` 记录的 `turn/cover` 惰性差异直接相关 |
| **P1** | **B9** | **`--iface` 跨模块优化壁垒**：跨包边界上小函数无法内联、`pairCl` 无法跨包传值、`peelCl` 无法跨包传游标 | `src/emit-cl.ts:483-530`, `8290-8330` | `host-app` 78 个 core 分包加载，跨 core 边界（含 `bend.base`、公共 codec/adapt）存在不必要装箱 |
| **P2** | **B10** | **架构天花板（S1 未收口）**：8,629 行单文件 + 10+ 全局可变状态 + 8 重字符串 `sx_parse` 往返，导致 Pass 之间无法共享类型/所有权/求值模式，且每增一新优化都要重复写 S-Expr 作用域追踪 | `src/emit-cl.ts` 全文，`docs/compiler-improvements.md` S1，`docs/ir-records-rfc.md` | 长期可维护性、不可重入、难以引入跨 Pass 联合优化（如高阶函数特化） |

---

## 第 1 章：阶段一（P0）——安全兜底与补齐 SBCL 后端类型契约

**阶段目标**：在不改动整体 Pass 架构的前提下，以最小侵入成本**彻底解决高危并发隐患、解锁 `host-app` `--iface` 构建下的 `THUNKFREE`、消灭实测 SBCL 泛型算术回退，并建立自动化 `compiler-note` 门禁**。

### T1.1 `CL_RUNTIME` 线程安全发布（修复 `bforce` 与 `bstr-flatten` 并发数据竞争）

- **问题**：
  - `bforce`（`src/emit-cl.ts:2983-2995`）和 `bstr-flatten`（`src/emit-cl.ts:3240-3291`）在写完缓存槽位后，非原子地把 `bthunk-fn` 或 `bstr-cat-left`/`right` 置为 `nil`。在 Apple Silicon（ARM64 弱内存序）的多线程 SBCL 镜像（`host-app` 的 `cl-scope` / `sb-thread`）中，并发读线程会遭遇：
    1. 越过空检查后读到被另一线程清空的 `nil`，直接触发 `NIL is not of type FUNCTION` 或 `TYPE-ERROR`；
    2. 在弱内存序下读到 `done = t` / `flat /= nil`，但目标对象内部写入尚未对当前核可见。
- **方案（无锁 + 完整内存序 + 保留 GC 释放）**：
  1. **`bstr-flatten` 无锁安全发布**：
     - 压平完成后，**先**使用 `#+sbcl (sb-ext:compare-and-swap (bstr-cat-flat s) nil out)`（全内存屏障，确保 `out` 字符内容在 `flat` 对外可见前完全刷出）发布；
     - 仅当 CAS 胜出（返回 `nil`）后，再将 `(bstr-cat-left s)`、`(bstr-cat-right s)` 置 `nil` 允许 GC 回收子树；若 CAS 失败，返回已存在的 `(bstr-cat-flat s)`。
     - **关键读路径保护**：在遍历 `x` 的子节点时，先读 `f = (bstr-cat-flat x)`；若为 `nil`，再把 `(bstr-cat-left x)` 与 `(bstr-cat-right x)` 读入局部变量 `l`、`r`。**若 `(or (null l) (null r))`**，说明另一线程刚完成 CAS 发布并清空了子节点——此时立即重读 `(bstr-cat-flat x)`（带 `#+sbcl (sb-thread:barrier (:read))`，必要时 `sb-thread:thread-yield` 自旋直到非 `nil`）并按叶子处理！只要 `l`、`r` 均非 `nil`，局部变量即持有强引用，另一线程随后清空槽位也完全安全。
  2. **`bthunk` 并发安全求值**：
     - 需注意：**若 thunk 闭包内含 `reuseCl` 就地更新或昂贵计算，不能允许两个线程同时执行同一个 `fn`**（与纯无副作用的 `bstr-flatten` 不同）。
     - 推荐采用**三态单槽位 CAS**（保留极速快路径，单线程零锁开销）：
       - 定义哨兵 `+bthunk-unbound+`（`gensym`）和 `+bthunk-computing+`（`gensym`）；将 `bthunk` 精简为 `(fn nil)` 和 `(state +bthunk-unbound+)`（或保留 `val` + `state`）：
       - **快路径**：读 `state`（`val`）；只要不是 `+bthunk-unbound+` 且不是 `+bthunk-computing+`，在 `#+sbcl (sb-thread:barrier (:read))` 后直接返回 `val`（单次指针比较，甚至比原来读 `done` + 读 `val` 更快！）；
       - **竞争慢路径**：用 `(sb-ext:compare-and-swap (bthunk-val x) +bthunk-unbound+ +bthunk-computing+)` 抢占唯一执行权：
         - 胜出线程调用 `fn`（包 `unwind-protect`：若异常则回滚状态为 `+bthunk-unbound+` 避免死锁！），成功后先写发布结果（带 `barrier (:write)` 或 CAS `+bthunk-computing+ -> res`），再清 `(setf (bthunk-fn x) nil)`；
         - 未胜出线程若看到 `+bthunk-computing+`，循环 `sb-thread:thread-yield` 等待至状态离开 `+bthunk-computing+` 后读取最终值返回。
  3. **同时确认导出**：`runtimeFile()` 已自动导出 `bend.runtime` 全部定义符号，确保 `bstr->string` 为 `bend.runtime` 正式导出符号，消除外部通过 `::` 访问内部符号的脆弱性。
- **验收标准**：
  - 新增 `test/concurrency.test.ts`：在 SBCL 下开 8–16 条 `sb-thread:make-thread`，对共享的深层嵌套 `bstr-cat`（$\ge 64$ 字符、10+ 层树形拼接）及共享 `bthunk` 连续执行 2,000+ 轮并发 `bstr->string` / `bforce` 压力测试，0 崩溃、0 `TYPE-ERROR`、结果逐字节一致；
  - 确认在单线程基准 `bench/run.sh` 上无性能退化（且 `bthunk` 结构体从 3 槽减至 2 槽，内存更省）。

### T1.2 解锁 `--iface` 模式下的 `THUNKFREE`（`host-app` 78-core 头号性能红利）

- **问题**：`src/emit-cl.ts:282-284` 写死了 `!IFACE_DIR`，导致 `host-app` 的全部 78 个核心在构建时完全失去 `THUNKFREE`（包括模块内部根本不被跨模块调用的私有循环如 `regex` 的 `dfas`/`dfab`/`skip.str`）。
- **方案（两步渐进）**：
  1. **第一步（立刻解锁模块内全部私有 def）**：
     - 在 `--iface` 模式下，外部模块只能调用本模块**写进 `.iface.json` 的公开/导出符号**（准确说：被其他模块可能引用的顶层定义）。对于局部辅助函数（例如 Bend 中非导出/仅被本模块内调用的 `.go` 辅助函数、局部递归核心，或者区分**外部入口**与**内部工作函数**）：
     - 更通用、彻底的做法是 **外部调用方契约（Strict Interface / Dual-Entry）**：
       - 在模块内仍完整运行 `THUNKFREE` 不动点分析；
       - 若某函数 `k` 的参数 `i` 在本模块内部所有调用点均为 thunk-free，且 `k` 会写入 `.iface.json`：
         - **方案 A（推荐，最简洁）**：在 `.iface.json` 中增加 `thunkFree?: boolean[]`（或直接把已证明对本模块内部 thunk-free 且不属于公开惰性契约的参数分为两类）：对跨模块调用方，如果上游 `.iface.json` 声明某函数某参数为 `lazy` 但本模块内部需要全速执行，则对外保留兼容入口 `$fn`（接受 thunk，入口 `bforce` 后尾调内部严格核），或由 `.iface.json` 记录 `strictSym`（值入口，跨模块调用方在实参 `cheapSx`/已是值时直接调 `strictSym`，传 thunk 时调 `$fn`）！
         - 即使先不做跨模块 `strictSym`，**仅将“对外入口 wrapper `$fn`（入口 `bforce`） + 内部主体 `$fn$work`（全 `THUNKFREE` 定型）”拆开**，或者对确定无跨模块调用者的内部函数开放 `THUNKFREE`，就能立刻让 `host-app` 的 `regex`、`wire/*-stream`、`hash` 等核心拿回全部 `THUNKFREE` 收益！
     - 同步更新 `.iface.json` 的 schema 版本号（`8fdb94f` 已有完整的过期接口拒绝机制，天然保护增量安全）。
- **验收标准**：
  - 新增 `test/iface.test.ts` 用例：在 `--iface` 模式下编译含私有循环辅助函数的模块，`--report eager` 必须显示私有循环参数 `applied` 而非 `declined: with --iface ...`；
  - 在 `host-app` 上用 `--iface` 重建 `bend-kit/regex`，对比 `tools/regex-go` 耗时，确认恢复到 standalone 模式的同档水平。

### T1.3 彻底堵住 SBCL 静态类型契约的 5 处漏风

针对 `8fdb94f` 上实测到的 SBCL `compiler-note`，逐项补齐：

1. **`List` 解构 `(car ...)` 补齐 `(the <elemType> ...)`**（`src/emit-cl.ts:194`, `2125-2145`）：
   - 在 `cl_match` 处理 `List` 的 `Con` 构造器时，从 `adt.x` 提取元素类型 `elemTy`（去除 `Qua` 参数，取最后一个类型参数，与 `describe()` 中 `src/emit-cl.ts:8432` 一致），计算 `clTy = clTypeOf(elemTy, false)`；
   - 当 `clTy !== "t"` 时，发射 `(the ${clTy} (car ${s}))`（对 `(cdr ${s})` 则发射 `(the list (cdr ${s}))`）。
   - **效果**：`$SUM_LIST_GO` 立刻从 `GENERIC-+` full call 变为 2 条无装箱 fixnum 指令。
2. **`(bforce ...)` 补齐 `(the <clType> ...)`**（`src/emit-cl.ts:2049`, `2095`）：
   - 无论是在 `cl_func` 绑定参数还是在 `cl_match` 强制 scrutinee，我们手头都有精确的 Bend 类型 `A`（参数类型或 `ty_all(ty).A`）；
   - 当 `clTy = clTypeOf(A, false)` 不为 `"t"` 时，发射 `(the ${clTy} (bforce ${k}))`；
   - 注意同步检查 `sx_strict`、`pairCl`、`peelCl` 中识别 `(bforce x)` 的匹配逻辑（确保穿透 `(the ... (bforce x))`，或在 `sx_strict` 已有 `case "the": return sx_strict(xs[1], p)` 的基础上核实其他 Pass）。
3. **`defstruct` BOA 构造器槽位全部启用 `:type`**（`src/emit-cl.ts:8164-8185`）：
   - 现有 `hasValidInit` 跳过所有用户 ADT、`tuple`、`simple-vector`、`function`，导致读取这些字段时 SBCL 类型退化为 `t`；
   - 由于 `defstruct` 使用的是全必填位置参数的 BOA 构造器 `(:constructor make-foo (s1 s2 ...))`，默认 initform 永远不会在合法构造时求值；将非标量槽位写为 `(${s.name} (error "uninitialized") :type ${s.ty} ...)`（或仅当类型已定义在当前 `defstruct` 之前时加 `:type`——注意**相互递归 ADT 的前向引用**：若 `A` 的槽位类型为后面才定义的 `B`，需先在 `structLines` 之前或合适顺序注意 SBCL 对前向类型名的警告；因此对未前向声明的自/互递归用户 ADT，可先对已定义类型、`tuple`、`simple-vector`、`function`、`bend-cmp`、`bend-word` 放开 `:type`，或先发射 `(deftype ...)` / 拓扑排序结构体定义）。
4. **修复 `bstr-store` 的 `ASH-LEFT-C/FIXNUM=>S128` 退化**（`src/emit-cl.ts:3375-3380`）：
   - 实测 `8fdb94f` 下 `(* 4 (the fixnum (- (bstr-slice-len s) (bstr-slice-pos s))))` 触发了 128-bit 移位；
   - 改为 `(< (the fixnum (ash (the (integer 0 #.array-dimension-limit) (- (bstr-slice-len s) (bstr-slice-pos s))) 2)) ...)` 或 `(declare (type (integer 0 #.array-dimension-limit) ...))`，即可编译为单条 `LSL`/`SHL` 指令。
5. **收紧 `nat-chk` 与统一 `nat-in` 边界**（`src/emit-cl.ts:2958-2968`）：
   - `nat-chk` 内部返回分支补 `(the bend-nat n)`，并检查 `nat_add` / `nat_double` 等已知非负输入路径让 SBCL 保留下界 `0`；
   - 审视 `nat-in`（当前允许 $0 \dots 2^{53}$）与公开 wrapper `ftype` 中 `bend-nat`（`(unsigned-byte 48)`）的冲突：明确统一契约（若外部允许传到 $2^{53}$ 由 `nat-in` 校验，则公开 wrapper 的 `Nat` 参数 `ftype` 应为 `integer` 并由 `nat-in` 拦截或直接将 `nat-in` 上限收紧到 $2^{48}-1$ 与 `bend-nat` 对齐，需与 `test/conformance.ts` 及 `host-app` 宿主约定核对一致）。

### T1.4 建立 SBCL `compiler-note` 性能回归门禁

- **定位**：这是把“SBCL 作为原生后端”落到工程纪律上的最关键基础设施。
- **方案**：
  - 在 `test/` 新增 `test/sbcl-notes.test.ts`（接入 `./test.sh`）：
  - 对一组精选热路径 fixture（`basic.bend` 的 `sum_list_go`、`higher_order.bend` 的 `odd_even_go`、`strings.bend` 的 `count_a_go` / `split_first`、`lazy.bend` 的 `tail_acc`、`records.bend` / `pairs.bend` 的热循环），在不屏蔽 `sb-ext:compiler-note` 的情况下调用 SBCL `compile-file`，捕获每个 `$` 函数的编译笔记；
  - 断言核心热函数中**不得出现** `forced to do full call`、`GENERIC-+`、`GENERIC--`、`>-INTEGER-FIXNUM`、`ASH-LEFT-C/FIXNUM=>S128` 等已知退化模式（允许显式白名单注释极少数已知合法场景，如 `nat_mul` 确实可能超过 63-bit fixnum）。
- **价值**：此后阶段二、阶段三的任何改动，只要意外弄丢了 SBCL 的局部类型，门禁会第一时间报警。

### T1.5 修复 `sx_strict` 对 `let` 别名的误判并排查 `host-app` 的 `turn/cover`

- **问题**：`src/emit-cl.ts:3765-3768` 中，`let*` 只要某绑定右侧出现 `p` 就判 `p` 严格，即使绑定只是别名复制 `(_a_0 _x_0)` 且 `_a_0` 只在部分分支使用。
- **方案**：
  - 在 `sx_strict` 处理 `let`/`let*` 时，若某绑定形如 `(v p)`（纯变量别名），不立即返回 `true`，而是将 `v` 加入跟踪集合 `{p, v}` 继续分析后续绑定与体；
  - 随后对 `host-app` 的 `turn/cover`（见 `host-app/docs/cores.md:17` 记载的 `known to differ where bend is lazy`）单独运行 `test/conformance.ts` 定位具体差异函数，用 `--repro` 缩减出最小复现并纳入 `bend-emit-cl` 的回归 fixture。

---

## 第 2 章：阶段二（P1）——吃透 SBCL 后端能力 + 攻克 `host-app` 78-core 真实热点

### 2.1 `host-app` 78-core 真实负载画像

根据对 `the host application` 的调研，你的第一大生产负载并不是密集浮点矩阵运算，而是**78 个在单个 SBCL 镜像中共存、跨模块互调的纯核心**，其核心计算形态高度集中在五类：

1. **流式文本/线协议状态机**：`wire/openai-chat-stream`、`wire/openai-chat`、`wire/anthropic-messages-stream`、`wire/openai-responses-stream`、`eztoml`（字符扫描、多分支状态分派、字符串切片与构造、记录/列表组装）。
2. **正则引擎**：`bend-kit/regex`（`tools/regex-go` 重点追踪的 `dfas`/`dfab`/`lits.find`/`skip.str`——高参数数循环、DFA 状态表查找、字符串/字节游标）。
3. **哈希与位运算记录**：`bend-kit/hash`（`W64`/`V4`/`V64`/`S4` 积类型，已在 `ir-records-rfc.md` §8 通过 `pairCl` 做到 0 字节分配）。
4. **控制与图/队列状态机**：`turn/loop`、`turn/vet`、`turn/grant`、`turn/fold`、`turn/cover`、`server/asks`、`server/fanout`、`cordis/plan`（ADT 模式匹配、列表构造/过滤、互尾递归、多核跨包调用）。
5. **同镜像规模与启动成本**：78 个 `.lisp` / `.fasl` + `base.lisp` + `runtime.lisp` 全部通过 `--iface` 编译和加载，**代码膨胀率、编译时间与跨包调用边界开销**直接影响开发与启动体验。

以下 `T2.1`–`T2.6` 全部精确对应上述 5 类热点与 SBCL 后端特性。

### T2.1 互尾递归 SCC 从 `$pc` 重复状态机重构为单共享 `cl:labels`

- **问题**（`src/emit-cl.ts:2605-2641`, `4289`）：
  - 当前对大小为 $k$ 的互尾递归 SCC，每个函数都复制一份完整的 $k$ 分支 `ecase $pc` 状态机，代码量 $O(k^2)$；
  - 丢弃了 `ftype` 声明，且被 `loopTypesCl`、`peelCl`、`buildCl` 全部跳过。
- **方案（充分利用 SBCL 原生局部函数 TCO）**：
  - SBCL 在 `(speed 3) (debug 0)` 下对 `cl:labels` 内的局部尾调用有完整、可靠的 TCO（编译为直接 `JMP`，无 `$pc` 分发开销！）。
  - 对于互尾递归 SCC $\{f_0, f_1, \dots, f_{k-1}\}$：
    - 只生成**一个**共享工作函数 `$scc_<id> ($entry &rest ...)`——或者更佳：生成**一个共享顶层闭包/分派载体**或**将入口打包为单函数内 `labels`**（入口用 `ecase $entry` 一次性跳入对应的 `labels` 局部函数 `$f_i`，此后全部相互尾调都在 `labels` 内部直跳，不再经过 `$pc`！）；
    - **最大红利**：每个 `labels` 局部函数 `$f_i` 拥有**各自独立的参数列表与 `(declare (type ...))`**，不再混用 untyped `$0, $1...`！SBCL 可以对每个状态函数的参数做完整的类型推导与寄存器分配；
    - 各个原始函数 `$f_i` 退化为一行 `(declaim (inline $f_i))` 入口 stub，代码体积从 $O(k^2)$ 降为 $O(k)$！
  - 注意：`--debug` 模式下（`debug 2`）SBCL 可能保留 `labels` 帧以利回溯，需确认深层互尾递归在普通模式（`debug 0`）下 0 栈增长，并在 `test/emit-cl.test.ts` 补 10 万步互尾递归测试。
- **验收标准**：
  - 10 万次互尾递归 $O(1)$ 栈深通过；
  - `sb-ext:compiler-note` 确认互尾递归内的 `Nat`/`U32` 算术不再退化为 `GENERIC-+/-`；
  - 对比 `host-app` 78 个 core 生成的 `.lisp` / `.fasl` 总大小与 SBCL 编译耗时。

### T2.2 `pairCl` 循环不变记录保护 + `--iface` 跨模块 ABI 演进

1. **修复 `ir-records-rfc.md` §8 记录的循环不变记录回归**（`docs/ir-records-rfc.md:403-419`）：
   - 当一个记录参数在循环的每一轮回边中都是**原样回传自身（loop-invariant）**（如 `regex` `dfab` 里的 4 字段记录 `am`），将其拆包不会节省任何堆分配（它只在进入循环前构造过一次），反而把循环寄存器从 22 个膨胀到 25 个导致 ARM64 栈溢出，造成 `scanb` 慢 7–9%。
   - **改动**：在 `pairCl` 的循环参数筛选规则中，检测“回边始终赋予原参数自身且循环内仅读不重构”的记录参数，默认保持整体不拆包（并在 `--report pairs` 中说明 `declined: loop-invariant record kept whole`）。
   - **验证**：在 `host-app/tools/regex-go` 上验证 4 条回归行全部回正，且 `tools/hash-bench` 维持 0 MB 分配。
2. **打通 `--iface` 跨模块热边界（针对 `host-app` 78 个 core）**：
   - 在 `.iface.json` 扩展可选 ABI 描述：
     - 跨模块 `thunkFree` / 严格入口（与 `T1.2` 联动）；
     - 极小纯函数（如 `bend.base` 中的小辅助函数）支持在 `.iface.json` 声明 `inlineable` 或允许跨包内联；
     - 为热点跨模块调用（如 `wire/*` ↔ `route/adapt`、核心 ↔ `bend.base`）支持暴露 `pairCl` 值孪生体和 `peelCl` 游标孪生体符号，减少跨 core 边界的结构体/切片装箱。

### T2.3 非折叠多分支整数/字符匹配下沉为 `cl:case`

- **问题**（`src/emit-cl.ts:2148-2175`）：`087e723` 已将结果全为常量的稠密 `U32` 匹配优化为 `aref` 查表，但流式协议解析器（JSON/SSE/TOML/正则）中大量存在“按 `U32`/`Char`/`Nat` 字面量分发到**不同逻辑分支**”的模式匹配，当前全部生成线性 `cond` 链。
- **方案**：
  - 在 `cl_match` 中，当 `rows !== null` 且所有非默认分支都是精确等值判断（`bits >= 32` 且无绑定字段，或 `Nat` 精确常量匹配后接默认分支）且分支数 $\ge 4$ 时，发射 `(case ${s} (v0 arm0) (v1 arm1) ... (otherwise defaultArm))`（对于 `Nat` 匹配若默认分支绑定 `(- s n)` 仍可在 `otherwise` 中计算）；
  - SBCL 编译器会自动将 `cl:case` 编译为 $O(1)$ 跳转表（稠密键）或 $O(\log N)$ 二分查找树（稀疏键）。
- **验收标准**：通过 `test/fixtures/lits.bend` 与全量差分测试，并用反汇编/微基准验证字符分类与状态机分发提速。

### T2.4 列表构建 TRMC（Tail Recursion Modulo Cons）与完善 `unwindCl`

- **背景**：`docs/memory-ideas.md:133` 已将 TRMC 标为 `measuring`；`unwindCl`（`src/emit-cl.ts:4950`）虽已将堆帧去闭包化，但对 `h <> f(rest)` 仍需在堆上先造一整条帧链表再逆序回绕分配结果链表（2 倍分配 + 2 趟遍历）。
- **方案**：
  1. **TRMC Pass（专为 `cons` 构建型自递归）**：
     - 识别返回路径为 `(cons head ($self ...))`（或经 `let*` 绑定 `head` 后 `cons`）且基础分支返回任意列表的自递归函数（典型如 `map`、`filter`、`take`、`append`、`zip`）；
     - 编译为标准 CL 哨兵循环：`(let* ((%head (cons nil nil)) (%tail %head)) ... (let ((%cell (cons head nil))) (setf (cdr %tail) %cell %tail %cell) (psetq ...) (go :loop)) ... (return (progn (setf (cdr %tail) base) (cdr %head))))`；
     - 仅在 `is Data` / 合法 `List` 构造路径启用，保持完全线程安全（`%head` 在返回前完全私有，不逃逸给任何外部线程）。
  2. **补齐 `unwindCl` 对 `let*`-bound 自调用的覆盖**：
     - 针对 `let*` 绑定中出现的必求值自调用（如 `test/fixtures/higher_order.bend` 的 `sum_non_tail`，因 `emit_hold` 把 `($sum_non_tail _p_0)` 提进了 `let*`），允许 `unwindCl` 识别单步 `let*` 绑定中的自调用并扩展 `sx_call_head`（纳入 `nat-chk`、`logand`、`logior`、`logxor`、`f32-round`、`bstr-con`、`bstr-append` 等纯原语）。
- **验收标准**：
  - `test/fixtures/higher_order.bend` 的 `sum_non_tail(100000)` 在默认 2MB SBCL 控制栈下不爆栈；
  - 列表 `map`/`filter` 分配字节数减半（相比 `unwindCl` 堆帧），全部 `frames` 模板变体通过。

### T2.5 协同攻克 `docs/regex-open.md` 遗留热点与热点专项调优

在完成 `T1.2`（`--iface` 解锁 `THUNKFREE`）与 `T2.2`（`am` 循环不变记录不拆包）之后，重新按 `docs/regex-open.md` 跑一轮完整测量，并推进两项未决热点：
1. **剖析 `lits.find`**（`docs/regex-open.md` §2）：测量其每字符 ns 与分配字节，核查是否被 `peelCl` 剥离、是否存在未消除的类型退化或冗余切片；
2. **核查 `Bytes` skip 路径（3.6 ns/byte vs String 2.0 ns/char）**（`docs/regex-open.md:89`）：对比两者的 SBCL 反汇编与 `compiler-note`，定位 `Array` 字节读取或位掩码上的额外指令；
3. **评估 `Array<U32>` / `Array<F32>` 按元素类型特化**（可选，需先在 `bend-kit/regex` 的 DFA 表或 `bend-kit/hash` 上测字节与时间收益，再决定是否落地，避免盲目增加运行时复杂度）。

### T2.6 评估内部受信 `(safety 0)` 策略（仅在 `--debug` 全量门禁稳定后）

- **原理**：公共入口 wrapper 必须长期保持 `(safety 1)` + `host_in` 作为宿主边界防线；而所有内部 `$` 函数已经过 Bend 2 依赖类型系统静态证明。
- **审慎推进方案**：
  - **前置条件**：必须先用 `--debug`（`safety 3`）跑通全部 `test.sh` + `variants.sh` + `host-app` 78 个核心，证明编译器发出的每一条 `ftype`、`declare`、`the` 100% 严格正确（无任何隐藏错标）；
  - 然后通过基准实测对比内部 `$` 函数使用 `(safety 0)` vs `(safety 1)` 在 `json`/`md`/`csv`/`regex`/`hash` 上的真实加速比——**只有实测带来显著增益（例如 >10%）才将其作为独立编译选项（如 `--trust-types`）或默认内部策略引入**，并保留 `--debug` 的 `safety 3` 校验路径。

---

## 第 3 章：阶段三（P2）——真正的编译器架构：权威 Typed IR 与模块化拆分

阶段一与阶段二能迅速兑现绝大部分性能与正确性红利；但要让 `bend-emit-cl` 长期可持续演进（不再被 8,629 行单文件和 8 重字符串 Pass 拖垮），**阶段三必须完成架构升维**。本阶段直接承接并落地 `docs/compiler-improvements.md`（S1）与 `docs/ir-records-rfc.md`。

### 3.1 目标模块拓扑（消灭 8,629 行单文件与全局可变状态）

第一步（**纯机械拆分，保证生成 `.lisp` 逐字节完全不变**）先引入不可共享的 `CompileContext`（替代 `FL`、`LAZY`、`THUNKFREE`、`PAIR_PARTS`、`SYMTAB`、`INLINE_COST` 等全部模块级全局变量，使 `emitCl` / `describe` 彻底可重入），并拆分为清晰目录：

```text
src/
├── cli.ts                    # CLI 参数解析与报告输出
├── api.ts                    # 对外库 API: emitCl(), describe(), configure()
├── context.ts                # CompileContext（取代全部模块级全局变量，支持并发/可重入）
├── frontend/
│   ├── bend-bridge.ts        # Bend.book_load / book_valid / HTerm 辅助 / 擦除 / 校验
│   ├── reachability.ts       # 可达性分析、依赖图、拓扑排序、Tarjan SCC
│   └── describe.ts           # describe() 类型树提取
├── ir/
│   ├── types.ts              # CoreIR 类型系统（CLType, ProductInfo, EvalMode, Ownership, Origin）
│   ├── nodes.ts              # Typed ANF 节点定义 + 不可变/纯度标记 + 遍历/改写辅助
│   ├── unit.ts               # UnitIR（:types, :defs, :exports, :ifaces）+ S-Expr 调试打印器
│   └── verify.ts             # IR 结构不变量校验器（类型一致、绑定唯一、arity 匹配、所有权合法）
├── lower/
│   ├── hterm-to-ir.ts        # HTerm -> CoreIR（直接保留类型、所有权、源码 Origin）
│   └── match.ts              # 模式匹配编译（含 Nat 剥离、U32 稠密查表与 cl:case 分派）
├── opt/
│   ├── pipeline.ts           # Pass 编排与统一 --report 诊断采集
│   ├── strictness.ts         # 严格性 + THUNKFREE + beager + Bool.pick（直接在 IR 上收敛）
│   ├── cse.ts                # 基于 Purity/Ownership 标记的纯表达式 CSE
│   ├── inline-spec.ts        # 内联预算 + 已知闭包 β-归约 / 高阶特化（如 List.map/fold）
│   ├── cursor-peel.ts        # 统一字符串优化（peelCl + fwdCl + buildCl）
│   ├── product-unbox.ts      # 积类型多值拆包与透传（pairCl）+ 循环不变记录保护
│   ├── record-opt.ts         # reuseCl（is Type 就地复用）+ rebuildCl
│   └── recursion.ts          # Tarjan SCC -> labels + TRMC + 去闭包化堆帧（unwindCl）
├── codegen/
│   ├── cl-emit.ts            # 极薄的 CoreIR -> Common Lisp 打印器（机械发射 declare/the/labels/case）
│   ├── hygiene.ts            # symtab、CL_LOCKED_SYMBOLS、包定义、公共 wrapper
│   └── source-map.ts         # ;; bend: 注释与 .map.json 生成
├── runtime/
│   └── cl-runtime.ts         # CL_RUNTIME 模板与 runtimeFile()（含无锁并发发布）
├── link/
│   └── iface.ts              # .iface.json 读写与 SHA-256 指纹校验
└── backtrace.ts              # 已有回溯翻译工具
```

### 3.2 两层渐进式 `CoreIR` 设计（直接衔接 `docs/ir-records-rfc.md`）

遵循 `docs/ir-records-rfc.md` 的核心判断：**不搞过重的 LLVM/SSA 框架，采用带类型、带所有权、可打印为 S-Expr 的轻量 Typed ANF**，分两层落地：

- **Layer 1：`UnitIR` 模块头与类型表（先消灭所有边表）**
  - `UnitIR` 统一持有 `types: Map<TypeId, AdtDesc>`（`kind: "data" | "type"`、构造器、槽位名与 `CLType`）、`defs: DefIR[]`（含 `origin`、`params: ParamIR[]`、`ret: CLType`、`evalMode: "strict" | "lazy" | "thunk-free"`、`inlinePolicy`、`sccGroup`）、`externs`（来自 `.iface.json`）。
  - 立刻替代 `PAIR_PARTS`、`rebuildCtors()`、`ReuseType`、`LAZY`、`THUNKFREE`、`DEFPARAMS`、`SYMTAB` 等零散边表。
- **Layer 2：函数体 Typed ANF（消灭 8 次 `sx_parse` 字符串往返）**
  - 约 14 种核心节点，**每个绑定和表达式都显式携带 `ty: CLType` 与 `purity: "pure" | "alloc-linear" | "mut"`**：
    - 原子与绑定：`Var(id, ty)`, `Lit(val, ty)`, `Let(binds, body)`
    - 控制流：`If(cond, then, else)`, `CaseInt(scrut, branches, default)`, `CaseTag(scrut, arms, default)`, `MatchTable(scrut, table, default)`
    - 调用与闭包：`Call(callee, args, ty)`, `Apply(fn, arg, ty)`, `Lam(params, body, ty)`, `Prim(op, args, ty)`
    - 构造与投影：`Make(ctor, fields, ty)`, `Field(ctor, slot, obj, ty)`, `Values(exprs)` / `MvBind(vars, expr, body)`
    - 惰性与循环：`Thunk(body, ty)`, `Force(expr, ty)`, `Labels(fns, entry)` / `TailJump(target, args)`
  - 配备 **`ir/verify.ts`**：在 `--debug` 或测试模式下，每个优化 Pass 跑完立即检查 IR 不变量（变量先定义后使用、调用实参个数匹配、`is Type` 线性值未被非法复制、多值上下文匹配）。这比靠肉眼查生成 Lisp 报错高效一个数量级！

### 3.3 单一切点（Single Cut）逐 Pass 迁移路线

按以下顺序推进，**每一步完成后都必须跑通 `./test.sh` + `./variants.sh` + `host-app` 72/78-core 回归**：

1. **T3.1 物理拆分 + `CompileContext`**：零语义变更，生成 `.lisp` 与 `8fdb94f`（或阶段二终点）**逐字节一致**。
2. **T3.2 落地 Layer 1（`UnitIR` + `:types` + `--dump-ir` S-Expr 打印）**：`pairCl`、`reuseCl`、`rebuildCl` 改从 `UnitIR` 读取类型与构造器元数据，删掉重复边表。
3. **T3.3 落地 Layer 2（`hterm-to-ir.ts` + `cl-emit.ts`）与单一切点**：
   - 先把 `cl_def` 的直接字符串拼接替换为“生成 `CoreIR` + `cl-emit.ts` 打印”；验证关闭全部后置 Pass 时输出等价。
   - 然后把切点自前向后依次越过各 Pass：
     1. **`strictness` & `cse`** 迁入 IR（彻底消除多轮整文件字符串重发！）
     2. **`recursion`（`labels` / TRMC / `unwindCl`）** 迁入 IR（自然支持 ANF `Let` 绑定自调用）
     3. **`cursor-peel`（`peelCl` / `fwdCl` / `buildCl`）** 迁入 IR（支持多字符串游标、彻底告别正则与缩进敏感！）
     4. **`product-unbox`（`pairCl`）与 `record-opt`（`reuseCl` / `rebuildCl`）** 迁入 IR
     5. 此时 `loopTypesCl` 彻底消失——类型声明直接由 `cl-emit.ts` 根据 IR 节点类型机械生成！
4. **T3.4 解锁 IR 专属高阶优化**：
   - 全部 Pass 统一在 `CoreIR` 后，顺理成章增加 **已知高阶函数特化 / β-归约**（例如将 `List.map((x) => ..., xs)`、`List.fold` 或局部组合子内联并消除高阶闭包分配——这是 SBCL 自身无法对递归高阶函数完成的优化）。

---

## 第 4 章：全局验收门禁与执行检查表

每个阶段/子任务合入前，执行 Agent 必须按以下标准自检并附上实测数据：

1. **正确性门禁（必须 100% 通过）**：
   - `bun tools/typecheck.ts`（0 项目类型错误）
   - `./test.sh`（全部单测、SBCL 零警告/零风格警告编译、全部 fixture 差分比对与固定模板变体）
   - `./variants.sh --count 25`（高覆盖模板变体差分，确认无新引入的优化组合冲突）
   - `conformance.ts --debug`（验证在 `safety 3` 运行时类型全检模式下无任何错误类型声明）
   - 若改动涉及 `CL_RUNTIME`：运行 `test/concurrency.test.ts` 多线程压测
2. **`host-app` 真实世界验收（P0/P1 核心指标）**：
   - 使用新 `bend-emit-cl` 重建 `the host application/harness/gen/build.sh`，验证全部 78 个核心 0 警告编译加载进同一 SBCL 镜像，运行 `./check.sh`；
   - 对比 `bench/run.sh`（JSON / Markdown / CSV）、`host-app/tools/regex-go`、`host-app/tools/hash-bench` 的**耗时与分配字节数**；
   - 运行 `test/sbcl-notes.test.ts`，确认核心热循环零泛型回退笔记。
3. **文档与可观测性同步**：
   - 任何新增/调整的优化条件，必须同步更新 `--report` 诊断文案（遵守 `docs/compiler-improvements.md` S3）与 `docs/techniques.md`。
