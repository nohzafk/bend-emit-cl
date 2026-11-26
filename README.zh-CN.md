# bend-emit-cl

[English](./README.md) | 简体中文

> **Proved core. Native speed. Live code.**\
> Bend 2 + Common Lisp, one runtime.
>
> **经证明的核心。原生速度。活代码。**\
> Bend 2 + Common Lisp，同一运行时。

`bend-emit-cl` 是面向 SBCL 的 [Bend 2](https://github.com/HigherOrderCO/Bend) 优化编译器：Bend 2 负责依赖类型、证明与终止性检查，`bend-emit-cl` 作为中端优化器负责证明擦除、分析优化与静态类型降级，SBCL 将其编译为本地机器码并在活镜像中原生运行。

## 交互演示（Demos）

仓库内自带两个实时可视化演示，同时展示“经证明的核心、零分配原生热循环、通过 SLY 实时编写 Lisp 宏 DSL、出错时带栈驻留（park）修完原地续跑”：

- **[Falling sand](./demos/falling-sand/README.md)** — 512 × 512 落沙物理世界，底层核心是 Bend 2 证明过质量守恒的 2×2 Margolus 块更新函数 `step_block`，由 SBCL 在原生 SDL3 窗口中以 120 FPS、每帧 0 字节分配运行；通过 Lisp 宏实时编写画笔与着色器，代码出错时落沙冻结在半空（活栈驻留），修复后原地继续下落。
- **[Particle galaxy](./demos/galaxy/README.md)** — 5 万至 20 万颗发光 3D 粒子，核心 `step` 函数在 Bend 2 中证明了对任意外力（含 `NaN` 与无穷大）的边界约束与速度上限，SBCL 以非装箱单精度浮点每帧 0 字节分配步进并由同一进程经 WebSocket 推送至浏览器渲染；实时编写的力场出错时星系带栈冻结，修复后无损恢复。

---

## 定位与架构

与 Bend Native 将 Bend 2 编译到 C 语言（由 Clang/LLVM 生成原生二进制）类似，`bend-emit-cl` 建立了一条面向 Common Lisp / SBCL 的原生编译管线：

```text
.bend 源码 + PROOF.bend
  │
  ▼  [前端：vendor/bend (v2.0.40)]
类型检查、依赖证明验证、终止性检查、Quant=0 擦除 → Checked HTerm Book
  │
  ▼  [中端优化器：bend-emit-cl]
可达性裁剪 → 小辅助函数在调用处展开 → 尾循环/堆帧 → 积类型多值拆包 → 记录就地复用
→ 字符串游标剥离/缓冲构建 → 稠密查表 → 静态类型声明与包隔离 → .lisp
  │
  ▼  [原生后端与活镜像运行时：SBCL]
类型传播、去装箱、寄存器分配、原生 x86-64/ARM64 机器码 (.fasl) + 分代 GC + 活镜像热加载
```

### 为什么目标选 SBCL（而非只做 C 后端）

- **经证明的纯核心 + 活镜像外壳**：编译到 C 产出的是封闭二进制；编译到 SBCL 产出的是活在 Common Lisp 镜像里的原生模块。你可以把关键状态机、协议编解码、权限裁决、正则引擎等核心逻辑写在 Bend 2 里做形式化证明，同时把调度、I/O、REPL、条件重启（conditions & restarts）、故障现场驻留（park）与热修复交给 SBCL 活镜像——例如 [host-app](https://github.com/example/host-app) 在单个 SBCL 镜像内原生承载了 70+ 个经证明的 Bend 核心。
- **复用成熟原生运行时，零外部 C 运行时依赖**：无需像 C 后端那样手写引用计数、Slab 分配器与闭包分发表，直接利用 SBCL 的 Python 原生编译器、分代拷贝 GC、原生闭包与 `cons` 列表；产物是自包含的 Common Lisp 包，不依赖任何第三方 Lisp 库。
- **针对纯函数式与符号/文本负载的深度优化**：在状态机、解析器、字符串/树/链表处理等场景下，借助字符串切片/Rope/游标剥离、积类型多返回值去装箱（`cl:values`）与线性记录就地复用，性能可比肩甚至超越原生 C 路径，且保持极快的迭代与镜像加载周期。

---

## 核心特性

- **直接编译经类型检查的 `HTerm` AST**：直接调用锁定版本的 `Bend.book_load` 与 `Bend.book_valid`（无独立解析器、无 JS 反编译）；依赖类型、证明项与 `Quant = None` 参数在源头干净擦除，每个节点都保留精确静态类型上下文。
- **静态类型声明与原生表示**：生成独立 `(defpackage ...)` 与 SBCL 优化策略 `(speed 3) (safety 1) (debug 0)`，将 `Nat` / `U32` / `F32` / `Char` / `Bool` / `List` / `Array` / 用户 ADT 映射为非装箱数值、原生 `cons`、只读 `defstruct` 与单态常量，并在宿主边界通过 `host_in` / `host_out` 完成一次性校验与规范化。
- **按值求值，控制流到不了的不算**：表达式在控制流到达它时求值，与 Bend 编译后的程序一致，每个参数都是值，都按自己的类型声明；`Bool.pick`、`Bool.and`、`Bool.or` 是条件式；小的辅助 def 的函数体在调用处展开，实参放到函数体读它的那一处（`src/pass/sink.ts`），于是 Bend 里用“对 `Bool` 做 `match` 的辅助函数”写的选择只算走到的那一侧。
- **零拷贝字符串与多阶段字符串优化**：统一 `(simple-array character (*))`、`bstr-slice` $O(1)$ 切片游标与 `bstr-cat`（$\ge 64$ 字符）Rope 拼接；配合 `buildCl`（尾循环缓冲构建）、`fwdCl`（前向写入循环）与三阶段 `peelCl`（跨函数调用携带 `(base, idx, end)` 游标），将字节/字符扫描热循环降为无分配 fixnum 索引循环。
- **积类型去装箱与线性记录就地复用**：
  - `pairCl` 将 `Sigma` 对与单构造器 `is Data` 记录（含嵌套积类型与跨函数透传）拆解为 SBCL 多返回值（`cl:values`）与多参数，消除热路径上的结构体堆分配；
  - `reuseCl` 对 `is Type` 线性记录在安全路径上执行就地槽位覆写，避免重复分配；
  - `rebuildCl` 自动消除“拆开后原样重建”的冗余构造。
- **栈安全控制流（Tarjan SCC 尾循环 + 去闭包化堆帧）**：自尾递归与互尾递归 SCC 编译为 $O(1)$ 栈深的 `cl:prog`/`cl:psetq`/`cl:go` 状态机；非尾自递归由 `unwindCl` 转为显式堆帧循环（仅保存洞口读取的值，而非分配闭包）；结果为 `List` 的 def 若每处这样的调用前面只是一个列表单元（`x <> f(t)`），则成为向前链接单元的循环，不保留帧。
- **稠密 `U32` 查表与 IEEE-754 `F32` 语义**：稠密常量 `U32` 模式匹配自动下沉为常量数组 `aref` 查找表；通过 `ieee-floats` 宏与 NaN 安全的 `f32-*` 比较函数对齐 Bend 的 IEEE-754 行为（`NaN`/`inf` 而非触发 SBCL 默认浮点异常）。
- **可诊断优化报告、调试构建与源码映射**：支持 `--report` 逐候选报告各优化 Pass 命中或拒绝的具体原因；支持 `--debug` 与 `src/backtrace.ts` + `<stem>.map.json`，可将 SBCL 运行时回溯直接翻译回原始 Bend 函数与源码行号。
- **SBCL 工程硬化与包卫生**：自动避让全部 ANSI `CL` 锁定符号与运行时符号（`bend-*`、`*-p-slot`、`*-type`），内置内联展开预算（按 IR 函数体的权重：24，展开后 96）与超大函数优化降级，支持 `--arena` 在 SBCL Arena 中执行符合条件的公开入口。

---

## 多核心共存于同一镜像（Many cores in one image）

默认情况下，每个输出 `.lisp` 都是自包含的单文件（内含运行时、Base 数据类型与全部导入模块）。当需要在**同一个 SBCL 镜像中加载数十个 Bend 核心**并让它们共享类型与数值身份时，用 `--image <manifest> <outdir>` 一次发射整个镜像：

- **输出**：每个模块一个文件、一个 Lisp 包；另有 Base 的文件、共享的 `runtime.lisp`，以及 `NAMES.json`（各模块的文件、包名和公开函数、构造器、类型的符号；`modules[].source` 对 Base 为 `"Base"`，库内源码为 `bend-lib:<path>`，其他源码为相对于 `NAMES.json` 所在目录的路径）。
- **分析**：清单里的所有模块在一次运行中一起分析。各优化 Pass 看得见别的模块的定义：别的模块返回的二元组或记录以多值传回，别的模块的小定义可以内联。
- **清单**：一个 JSON 文件，给出运行时包名、Base 的包名与文件名，以及按导入顺序排列的模块（`id`、`package`、`source`）。`source` 可以是绝对路径、相对于清单所在目录的路径，或 `bend-lib:<path>`（相对于 `BEND_LIB`，默认为 `~/.bend/lib`）。格式见英文 README 的 “The whole image in one run”。

可使用 `test/conformance.ts --modules <dir>` 对镜像目录中的任意模块执行端到端一致性验证，它读取该目录的 `NAMES.json`。

---

## 环境要求

- [Bun](https://bun.sh)（运行 TypeScript 编译器 CLI 与测试套件）
- [SBCL](https://www.sbcl.org)（已在 SBCL 2.6.8 / 2.6.9 / 2.6.10 上验证）
- 与 `BEND_VERSION` 匹配版本的 `bend` CLI（查找顺序：`$BEND` → `$BEND_TOOLCHAINS/bend-<version>/bin/bend` → `PATH` 中的 `bend`），用于 `test/conformance.ts` 的基准差分比对。运行 `./test.sh` 时若缺失 `bend` 会失败；如需跳过差分比对可执行 `SKIP_CONFORMANCE=1 ./test.sh`。

---

## 快速开始

```sh
# 将纯 Bend 2 核心编译为 Common Lisp
./src/cli.js path/to/core.bend ./dist

# 使用 SBCL 编译为原生 FASL 并调用
sbcl --noinform --non-interactive \
  --eval '(compile-file "dist/core.lisp")' \
  --load dist/core.fasl \
  --eval '(print (bend.core:my-fn 42))'
```

---

## CLI 参考

```text
usage: bend-emit-cl <core.bend> <outdir> [options]
       bend-emit-cl --image <manifest> <outdir> [--prune-base] [--report [<passes>]] [--arena] [--debug]

Options:
  --package <pkg>         指定 Lisp 包名（默认 bend.<stem>，core.bend 取父目录名）
  --image <manifest>      一次发射清单里的全部模块：每个模块写到 <outdir>/<id>.lisp 并有自己的包，
                          同时写出 Base、运行时（runtime.lisp）和各模块的名字（NAMES.json）
  --prune-base            配合 --image 使用，仅向 Base 写出清单模块实际可达的数据类型与函数
                          （也可在清单的 base.prune 中设为 true）
  --report [<passes>]     写出后逐候选打印优化决策（逗号分隔，默认全部：
                          pairs, reuse, build, fwd, rebuild, frames, pick, peel, loop, sink, sums）
  --arena                 对类型允许的公开入口启用 SBCL Arena 执行
  --debug                 生成可回溯调试版本（safety 3, debug 2, speed 1，其余优化 Pass 不变；
                          --image 下运行时一并按调试策略写出）
  -V, --version           输出编译器版本与锁定的 Bend 版本
  -h, --help              显示帮助信息
```

环境变量：

- `BEND_LIB`：BendHub 包缓存目录（默认 `~/.bend/lib`）。

### 优化决策报告（`--report`）

`--report` 不会改变产物内容（生成的 `.lisp` 与 `.map.json` 逐字节一致），仅在 `wrote …` 后按固定顺序输出每个候选定义的命中/拒绝明细：

```text
<pass> <Bend def> [<Lisp name>]: applied[, <detail>]
<pass> <Bend def> [<Lisp name>]: declined: <condition>
```

支持的 Pass：`pairs`（对与 `is Data` 记录拆为多值）、`reuse`（`is Type` 记录就地复用）、`build`（尾循环字符串缓冲）、`fwd`（前向字符串写入循环）、`rebuild`（消除原样重建）、`frames`（非尾递归堆帧，或向前链接的列表单元；调用点把深度写成不超过 256 的字面量时，另出一个在机器栈上递归的孪生 `<def>$st`，`BEND_EMIT_BOUNDED=0` 关闭）、`pick`（`Bool.pick` 下沉为 `if`）、`peel`（字符串就地索引与跨调用游标）、`loop`（多个 def 组成的循环由其中一个独自运行）、`sink`（小 def 的函数体在调用处展开，实参放到函数体读它的地方）、`sums`（循环的和类型状态拆成构造器标签和字段，不必每轮新建记录）。

### 调试构建（`--debug`）与回溯翻译

`--debug` 仅将文件优化策略从 `(speed 3) (safety 1) (debug 0)` 切为 `(speed 1) (safety 3) (debug 2)`，保持全部优化 Pass 一致，使运行时栈帧完整保留、声明类型全部在运行时校验（`--image` 下模块与运行时一起按调试策略写出；调试模块遇到非调试的运行时会在加载时报错）。

生成的每个 def（一个 `defbend` 形式：名字、带类型的参数、结果类型、函数体）均在头部带有 `:from` 选项，并在同目录生成 `<stem>.map.json`。映射条目的 `file` 是模块 ID，不是路径；`file:line` 与头部 `:from` 选项的第二个字符串一致。使用 `src/backtrace.ts` 可直接把 SBCL 回溯翻译回 Bend 源码位置（不向镜像注入额外元数据）：

```sh
bun src/backtrace.ts out/core.map.json < backtrace.txt       # 翻译所有匹配的符号名
bun src/backtrace.ts --frames out/ < backtrace.txt           # 仅保留错误与生成代码栈帧
```

---

## 库 API（TypeScript / Bun）

```ts
import { emitCl, describe } from "bend-emit-cl";

const { lispPath, exports, pub } = await emitCl("src/core.bend", "dist", "my.core", {
  debug: false,
  arena: false,
  report: undefined,
});
const info = await describe("src/core.bend");
```

- **`emitCl(corePath, outDir, pkgOverride?, opts?)`**：校验 Bend book、检查 `TODO` 洞与非法外部/law 调用，生成 `<stem>.lisp` 与 `<stem>.map.json`，返回 `{ lispPath, exports, pub }`。
- **`describe(corePath)`**：返回 `{ fns, adts }` 元数据（供一致性测试与外部绑定生成器使用）。

---

## 类型与运行时映射

| Bend 类型 | 内部 Lisp 表示 | 宿主 / 公开边界 |
|---|---|---|
| `Nat` | `(unsigned-byte 48)` fixnum（`bend-nat`，上限 $2^{48}-1$） | 整数 $0 \dots 2^{53}$（经 `nat-in`） |
| `U32` | `(unsigned-byte 32)`（`bend-u32`，模 $2^{32}$） | `(unsigned-byte 32)` |
| `F32` | 非装箱 IEEE-754 `single-float` | `single-float`（配合 `ieee-floats`） |
| `Char` | `bend-u32` Unicode 标量码点 | fixnum 码点 |
| `Bool` | `nil`（`False`）/ `t`（`True`） | `boolean` |
| `String` | `bend-str` / `bstr-slice` / `bstr-cat` Rope | 扁平 `(simple-array character (*))`（经 `str-in` / `bstr->string`） |
| `List<T>` | 原生 CL `cons` / `nil` | Proper list |
| `Sigma<A, B>` | `tuple` 结构体（内部经 `pairCl` 优先拆为 `cl:values`） | `tuple` 结构体 |
| `Cmp` | 单例结构体 `+lt+`、`+eq+`、`+gt+`（`bend-cmp`） | `bend-cmp` |
| `Array<T>` | 2 的幂次可变向量（下标按 `(len - 1)` 掩码） | CL `simple-vector` |
| 用户 ADT | `defstruct` + `+ctor+` 单例 + `deftype` 联合（`is Type` 可被 `reuseCl` 就地复写） | 结构体 / 单例 |
| `IO<...>` | 公开导出边界自动跳过（仅编译纯核心） | — |

---

## 适用边界与约束

- **仅限纯 Bend 核心**：顶层 `IO` 函数不导出；对 FFI/foreign 定义或未实现的 `law`（如 `Array.atomic.add`）的活调用会在编译期明确报错。
- **禁止在 `@unsafe` 代码中复制非 `Data` 值**：由于 `Array` 与 `is Type` 记录支持原地更新，任何在单条路径上多次使用非 `Data` 值的 `@unsafe` 定义都会在编译期被拒绝（`Base` 的 `Array.fork` 编译为调用时报错的函数）。
- **`Nat` 立即数上限（$2^{48}-1$）**：超过 `281,474,976,710,655` 的算术会抛出 `"bend: a Nat past the largest immediate 2^48-1"`，避免静默退化为 bignum。
- **值与 Bend 相同；在哪里撞上限可能不同**：活的 Bend 代码是纯的且必定结束，求值顺序不改变任何值，Lisp 返回时返回的就是 Bend 定义的值（`@unsafe` 的 def 除外；不是 Unicode 标量的 `Char` 也除外：`String` 里的代理项或超过 `0x10FFFF` 的码点读回来是 `U+FFFD`）。Lisp 在控制流到达表达式时求值，与 Bend 的两条编译 lane 一致（JavaScript：`main` 返回 `IO` 时的 `bend file.bend`；C：`bend file.bend -o x`）：构造器的字段、每个调用的每个实参、有人读的绑定的初值、循环一轮传给下一轮的值，都在写它的地方求值。控制流到不了的不算：`match` 没走的分支、还没被调用的函数值的函数体、`Bool.and`/`Bool.or` 第一个操作数已定结果后的第二个操作数、`Bool.pick` 没选的一侧。emitter 可以省掉没人读的值（小辅助函数的函数体在调用处展开时，实参放到函数体读它的那一处，见 `--report sink`），但不会去算控制流到不了的值。所以 Bend 原生程序能给出答案的调用，Lisp 不会撞 `Nat` 上限（上限相同，2^48-1）。在哪里撞控制栈或堆，是 Lisp 自己的事。`main` 返回一个值时的 `bend file.bend` 是检查器的归约，不是一条 lane：它按需求值且没有 `Nat` 上限，所以它能给出答案的地方，Lisp 和两条 lane 都可能给不出。只在需要时才算的东西，写成函数值，或放在 `match` 的分支里。[`test/fixtures/boundary.bend`](./test/fixtures/boundary.bend) 里每种位置有一个 def，在 Lisp 和 Bend 原生程序两侧都有断言（[`test/boundary-native.test.ts`](./test/boundary-native.test.ts)）。
- **大模块与深递归**：编译超大型密码学/ML 模块建议使用 `--dynamic-space-size 4096`（或更高）；运行未能堆帧化的深层非尾递归建议配置 `--control-stack-size 512MB`。
- **SBCL 专属浮点与底层原语**：`F32.bits`、`F32.from_bits`、`F32.show`、`F32.read` 与 `ieee-floats` 在 `#+sbcl` 条件编译下使用 `sb-kernel` / `sb-int` / `sb-ext`。

---

## 文档、基准与验证体系

### 项目文档导航

- **项目定位、语言哲学与为什么选 SBCL 而非 Chez Scheme（英文长文）**：[`docs/why-sbcl.md`](./docs/why-sbcl.md)
- **架构整改与三阶段编译器演进方案（中文）**：[`docs/refactor-plan.md`](./docs/refactor-plan.md)
- **当前编译管线、优化技术与 BendHub 扫描数据**：[`docs/techniques.md`](./docs/techniques.md)
- **编译器改进提案（S1–S5）**：[`docs/compiler-improvements.md`](./docs/compiler-improvements.md)
- **Typed IR 与记录拆包 RFC**：[`docs/ir-records-rfc.md`](./docs/ir-records-rfc.md)
- **Arena（`--arena`）：做什么、何时可能划算、为什么保持手动开关**：[`docs/arena.md`](./docs/arena.md)
- **内存模型实验结论（Arena / `dynamic-extent` / Goose 思想）**：[`docs/memory-ideas.md`](./docs/memory-ideas.md)
- **正则引擎热点分析与未决项**：[`docs/regex-open.md`](./docs/regex-open.md)
- **SIMD 折叠实验结论**：[`docs/simd-fold-experiment.md`](./docs/simd-fold-experiment.md)
- **将 Bend 库包装为 Common Lisp 库的设计**：[`docs/cl-library.md`](./docs/cl-library.md)
- **JSON / Markdown / CSV 基准套件**：[`bench/text/README.md`](./bench/text/README.md)

### 验证门禁与差分测试

运行完整验证门禁（TypeScript 类型检查、SBCL 零警告编译、运行时语义单测、以及 Bend vs SBCL 逐字节差分测试 + 模板变体测试）。差分测试唯一的参考是 Bend 的原生构建（`bend <file> -o <bin>` 后运行该程序）：严格求值，`Nat` 上限与 Lisp 相同（2^48-1），正是 emitter 承诺的语义；检查器的归约 `bend <file>` 不参与比对。

```sh
./test.sh
# 指定并发度：
JOBS=6 ./test.sh
# 仅跑单元与 SBCL 编译/运行测试：
bun test/unit.ts
# 串行运行（默认 4 个进程，预算 45 秒）：
UNIT_JOBS=1 bun test/unit.ts
```

- **失败记录与自动缩减（Shrinking）**：差分测试发现任何不一致时，会自动贪心缩减失败输入并写入 `test/repros/<core>.<function>.<kind>/`（含独立 `core/` 副本与 `record.json`），通过 `bun test/conformance.ts --repro <dir>` 可随时精确复现；`conformance.ts --debug` 可直接附加翻译后的 Bend 回溯栈。
- **程序模板变体生成（`variants.sh`）**：通过 `test/templates.ts` 的 8 类模板（`untaken`, `pairs`, `once`, `module`, `build`, `reuse`, `rebuild`, `frames`）自动生成良类型 Bend 程序并在失败时先缩减模板设置再缩减输入：

```sh
./variants.sh [--seed S] [--count N] [--template untaken,pairs,...] [--jobs J] [--cases C]
```

### Bend 版本锁定

`vendor/bend` 是子模块（`github.com/nohzafk/bend`），克隆后执行 `git submodule update --init`。升级 Bend 版本时，在 `vendor/bend` 切至目标提交，同步更新 `BEND_VERSION` 并提交新 pin。

---

## 许可证

MIT（[`LICENSE`](./LICENSE)）。`vendor/bend/` 下的 Bend 源码遵循其自有许可证 [`vendor/bend/LICENSE`](./vendor/bend/LICENSE)。
