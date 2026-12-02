# bend-emit-cl

[English](./README.md) | 简体中文

> **Proved in Bend 2. Run natively in the SBCL image.**
>
> **在 Bend 2 中证明，在 SBCL 镜像中原生运行。**

`bend-emit-cl` 是面向 SBCL 的 [Bend 2](https://github.com/HigherOrderCO/Bend) 优化编译器：Bend 2 负责依赖类型、证明与终止性检查；`bend-emit-cl` 在两阶段带类型 IR 上完成证明擦除、分析优化与静态类型降级，输出零外部依赖的 Common Lisp；SBCL 作为原生代码生成器与活镜像运行时直接产出本地机器码。

---

## 定位与架构

与 Bend Native 将 Bend 2 编译到 C 语言（由 Clang/LLVM 生成原生二进制）类似，`bend-emit-cl` 建立了一条面向 Common Lisp / SBCL 的原生编译管线：

```text
.bend 源码 + PROOF.bend
  │
  ▼  [前端：vendor/bend (v2.0.40)]
类型检查、依赖证明验证、终止性检查、Quant=0 擦除 → Checked HTerm Book
  │
  ▼  [中端优化器：bend-emit-cl（两阶段带类型 IR）]
可达性裁剪 → 记录重建消除与互尾循环合并 → 小辅助函数下沉
→ 积类型与和类型状态多值拆包 (cl:values) → 跨调用字符串游标 → 按 IR 权重与按轮内联
→ 尾循环/前向链表单元/缓冲/堆帧循环 → 线性记录就地复用 → CPS 尾调用保栈
→ 稠密 U32 查表 → 静态类型 defbend 输出与包隔离 → .lisp
  │
  ▼  [原生后端与活镜像运行时：SBCL]
类型传播、去装箱、寄存器分配、原生 x86-64/ARM64 机器码 (.fasl) + 分代 GC + 活镜像热加载
```

### 为什么目标选 SBCL（而非只做 C 后端）

- **经证明的纯核心 + 活镜像外壳**：编译到 C 产出的是封闭二进制；编译到 SBCL 产出的是活在 Common Lisp 镜像里的原生模块。关键状态机、协议编解码、权限裁决、正则引擎等核心逻辑留在 Bend 2 里做形式化证明，调度、I/O、REPL、条件与重启（conditions & restarts）、故障现场驻留（park）与热修复交给 SBCL 活镜像——例如 [host-app](https://github.com/example/host-app) 在单个 SBCL 镜像内原生承载了 70+ 个经证明的 Bend 核心。
- **复用成熟原生运行时，零外部 C 运行时依赖**：无需像 C 后端那样手写引用计数、Slab 分配器与闭包分发表，直接利用 SBCL 的 Python 原生编译器、分代拷贝 GC、原生闭包与 `cons` 列表；产物是自包含的 Common Lisp 包，不依赖任何第三方 Lisp 库。
- **针对纯函数式与符号/文本负载的深度优化**：零拷贝字符串游标与 Rope、积类型与和类型状态的多返回值去装箱（`cl:values`）、无包装 `Maybe<T>` 与 fixnum 枚举、线性 `is Type` 记录就地复用，让纯 Bend 解析器、状态机与符号核心在 SBCL 中以原生速度运行，同时保持极快的编译加载迭代周期。

---

## 核心特性

- **直接编译经类型检查的 `HTerm` AST**：直接调用锁定版本的 `Bend.book_load` 与 `Bend.book_valid`（无独立解析器、无 JS 反编译）；依赖类型、证明项与 `Quant = None` 参数在源头干净擦除，并降级为经过校验的两阶段带类型 IR（`src/ir/`）。
- **零依赖、静态类型化的 Common Lisp 产物**：生成独立 `(defpackage ...)`、`(speed 3) (safety 1) (debug 0)` 编译策略与结构化 `defbend` 形式；使用冻结结构体（`sb-ext:freeze-type`）、`define-load-time-global` 单例、无 `Some` 包装的 niche `Maybe<T>`、fixnum `0..K-1` 无字段枚举、非装箱数值（48 位 `Nat`、32 位 `U32`、立即数 IEEE-754 `single-float` `F32`）、原生 `cons`、稠密 `U32` 查表与宿主边界转换（`host_in` / `host_out`）。
- **按值求值，控制流到不了的不算**：表达式在控制流到达它时求值，与 Bend 编译后的 lane 一致，每个参数都是按精确类型声明的值；`Bool.pick`、`Bool.and`、`Bool.or` 编译为条件式；**下沉 Pass**（`src/pass/sink.ts`）将小辅助函数体展开到调用点并把计算实参放到其唯一读取处，使 Bend 里用“对 `Bool` 做 `match` 的辅助函数”写的选择只算走到的那一侧。
- **积/和类型多值去装箱与线性记录就地复用**：
  - 值阶段**积类型 Pass**（`src/pass/products.ts`）将 `Sigma` 对与单构造器 `is Data` 记录（含嵌套积类型与跨调用透传）拆解为 `cl:values` 多返回值与非装箱参数；
  - **和类型状态 Pass**（`src/pass/sums.ts`）将循环中的和类型状态拆成 `(tag, slots...)` 寄存器；
  - **记录复用 Pass**（`src/pass/reuse.ts`）利用 Bend 的 `is Type` 线性语义就地覆写槽位；
  - **重建消除 Pass**（`src/pass/rebuild.ts`）消除“拆开后原样重建”的冗余构造。
- **零拷贝字符串与多阶段字符串优化**：统一 `(simple-array character (*))`、`bstr-slice` O(1) 切片游标、`bstr-store` 保留有界拷贝与 `bstr-cat`（`>= 64` 字符）无锁有界压平 Rope；配合机器阶段前向/反向缓冲循环（`src/pass/loops.ts`）与值阶段**游标 Pass**（`src/pass/cursor.ts`，跨调用传递 `(base, idx, end)`），将扫描热循环降为无分配 fixnum 索引循环。
- **栈安全控制流**：Tarjan SCC 尾循环（`tail-loop`，配合 `src/pass/merge.ts` 合并单 def 互尾循环）保证 O(1) 栈深；`src/pass/loops.ts` 将非尾自递归降为显式堆帧循环（`frame-loop`，仅保存自由变量而非闭包）或前向链接链表单元循环（`collect-loop`，零堆帧）；`src/pass/bounded.ts` 为字面量深度 `<= 256` 的调用生成栈递归 `$st` 孪生；`src/pass/tails.ts` 在 CPS/尾调用环上放宽 `ftype` 返回类型以保证 SBCL 保留尾跳转。
- **源码出处映射、优化报告与调试构建**：每个生成的 def 都是单个 `defbend` 形式，头部带 `(:from "<Bend 名>" "<模块>:<行号>")` 并写出 `<stem>.map.json`；`--report` 逐候选报告各 Pass 命中或拒绝原因；`--debug` 与 `src/backtrace.ts` 将 SBCL 回溯直接翻译回 Bend 定义。
- **SBCL 工程硬化与包卫生**：自动避让 ANSI `CL` 锁定符号与运行时符号（`bend-*`、`*-p-slot`、`*-type`、`(:shadow ...)`），按 IR 权重控制内联预算（`24` / 展开后 `96`，以及循环按轮 `:kept` 内联，见 `src/pass/inline.ts`），并支持通过 `--arena` 在 SBCL Arena 中运行符合条件的公开入口。

---

## 多核心共存于同一镜像（Many cores in one image）

默认情况下，每个输出 `.lisp` 都是自包含的单文件（内含运行时、可达的 Base 定义与全部导入模块）。当需要在**同一个 SBCL 镜像中加载数十个 Bend 核心**并共享类型身份时，使用 `--image <manifest> <outdir>` 一次发射整个镜像：

- **输出**：每个模块一个 `.lisp` 文件与独立 Lisp 包；另有 Base 文件、共享 `runtime.lisp` 与 `NAMES.json`。
- **整镜像优化**：所有模块在一次运行中联合分析，各 Pass 跨越模块边界生效（跨模块多值拆包、游标、辅助函数下沉与内联），无需维护序列化接口文件。
- **清单格式**：JSON 文件，指定 `runtime` 包名、`base`（包名、文件名及可选 `"prune": true`）以及按导入顺序排列的 `modules`（`id`、`package`、`source`；`source` 支持绝对路径、相对清单路径或 `bend-lib:<path>`）。完整示例见英文 README。
- **`--prune-base`**：默认写出 Base 的全部可运行非 IO 定义与数据类型；传入 `--prune-base`（或在清单 `base.prune` 设为 `true`）则仅写出清单模块实际可达的 Base 内容。
- **一致性校验**：使用 `bun test/conformance.ts --modules <dir>` 按 `NAMES.json` 验证镜像目录中的任意模块。

---

## 环境要求

- [Bun](https://bun.sh)（运行 TypeScript 编译器 CLI 与测试套件）
- [SBCL](https://www.sbcl.org)（已在 SBCL 2.6.8 / 2.6.9 / 2.6.10 上验证）
- 与 `BEND_VERSION` 匹配版本的 `bend` CLI（`$BEND` 或 `PATH` 中的 `bend`），用于 `test/conformance.ts` 的基准差分比对。缺失时 `./test.sh` 会失败；`SKIP_CONFORMANCE=1 ./test.sh` 可跳过差分比对并在末行提示。
- [uv](https://docs.astral.sh/uv/)：单元测试通过 `uv run --with pytest` 运行 `tools/hub/hub-sweep.py` 的 Python 测试，缺失时 `./test.sh` 会失败。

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
- 诊断用 Pass 开关（设为 `0` 关闭）：`BEND_EMIT_SINK`、`BEND_EMIT_SUMS`、`BEND_EMIT_BOUNDED`。

### 优化决策报告（`--report`）

`--report` 不改变生成的 `.lisp` 与 `.map.json` 内容，仅在 `wrote …` 后按固定顺序输出每个候选定义的命中或拒绝明细（未知 Pass 名退出码为 2）：

```text
<pass> <Bend def> [<Lisp name>]: applied[, <detail>]
<pass> <Bend def> [<Lisp name>]: declined: <condition>
```

支持的 Pass：`pairs`（对与 `is Data` 记录拆为多值）、`reuse`（`is Type` 记录就地复用）、`build`（尾循环反向字符串缓冲）、`fwd`（前向字符串写入循环）、`rebuild`（消除原样重建）、`frames`（非尾递归堆帧、前向链接链表单元循环，以及字面量深度 `<= 256` 的栈递归孪生 `<def>$st`）、`pick`（`Bool.pick` 降为 `if`）、`loop`（互尾调用 SCC 合并为单 def 循环）、`sink`（小辅助函数展开并下沉计算实参）、`peel`（字符串就地索引与跨调用游标）、`sums`（和类型循环状态拆为标签与字段槽位）。

### 调试构建（`--debug`）与回溯翻译

`--debug` 仅将文件优化策略从 `(speed 3) (safety 1) (debug 0)` 切为 `(speed 1) (safety 3) (debug 2)`（`--image` 下运行时一并按调试策略写出），保持全部优化 Pass 一致，使栈帧完整保留且声明类型在运行时逐一检查。

使用 [`src/backtrace.ts`](./src/backtrace.ts) 与 `<stem>.map.json` 可直接把 SBCL 回溯翻译回 Bend 源码位置（不向镜像注入额外元数据）：

```sh
bun src/backtrace.ts out/core.map.json < backtrace.txt       # 翻译所有匹配的符号名
bun src/backtrace.ts --frames out/ < backtrace.txt           # 仅保留错误与生成代码栈帧
```

---

## 库 API（TypeScript / Bun）

```ts
import { emitCl, emitImage, describe } from "bend-emit-cl";

const { lispPath, exports, pub, report } = await emitCl("src/core.bend", "dist", "my.core", {
  debug: false,
  arena: false,
  report: undefined,
});

const image = await emitImage("IMAGE.json", "dist/image", {
  pruneBase: false,
  debug: false,
  arena: false,
});

const info = await describe("src/core.bend");
```

- **`emitCl(corePath, outDir, pkgOverride?, opts?)`**：校验 Bend book、检查 `TODO` 洞与非法外部/law 调用，写出 `<stem>.lisp` 与 `<stem>.map.json`，返回 `{ lispPath, exports, pub, report }`。
- **`emitImage(manifestFile, outDir, opts?)`**：按清单一次发射全部模块、Base、`runtime.lisp` 与 `NAMES.json`，返回 `{ dir, files, report }`。
- **`describe(corePath)`**：返回 `{ fns, adts }` 元数据（参数/返回类型树、活/擦除元数、计数/大小参数标记与 ADT 构造器/访问器）。

---

## 类型与运行时映射

| Bend 类型 | 内部 Lisp 表示 | 宿主 / 公开边界 |
|---|---|---|
| `Nat` | `(unsigned-byte 48)` fixnum（`bend-nat`，上限 `2^48 - 1`） | 整数 `0 .. 2^53`（经 `nat-in`） |
| `U32` | `(unsigned-byte 32)`（`bend-u32`，模 `2^32`） | `(unsigned-byte 32)` |
| `F32` | 立即数非装箱 IEEE-754 `single-float` | `single-float`（配合 `ieee-floats`） |
| `Char` | `bend-u32` Unicode 标量码点 | fixnum 码点 |
| `Bool` | `nil`（`False`）/ `t`（`True`） | `boolean` |
| `String` | 扁平串 / `bstr-slice` / `bstr-cat` Rope | 扁平 `(simple-array character (*))`（经 `str-in` / `bstr->string`） |
| `List<T>` | 原生 CL `cons` / `nil` | Proper list |
| `Sigma<A, B>` | 冻结 `tuple` 结构体（内部经 `products` 优先拆为 `cl:values`） | `tuple` 结构体 |
| `Cmp` | 冻结单例 `+lt+`、`+eq+`、`+gt+`（`bend-cmp`） | `bend-cmp` |
| `Word` | 冻结 `wnil` / `wcon` 结构体（`bend-word`） | `bend-word` |
| `Array<T>` | 2 的幂次可变 `simple-vector`（下标掩码） | CL `simple-vector` |
| `Maybe<T>`（`Base`） | `+none+` 单例 + 无包装 niche `Some`（嵌套/`any` 用 `$some-box`） | `+none+` / `make-bend-some` / `bend-some-p` / `bend-some-value` |
| 无字段 ADT | Fixnum `0 .. K-1`（`(integer 0 K-1)`） | Fixnum + `+<ctor>+` / `<ctor>-p` / `deftype` |
| 其他 ADT | 冻结 `defstruct` + 加载期全局单例 + `deftype` 联合（`is Type` 支持就地复用） | 结构体 / 单例 |
| `IO<...>` | 公开导出边界自动跳过（仅编译纯核心） | — |

---

## 适用边界与约束

- **仅限纯 Bend 核心**：顶层 `IO` 函数不导出；对 FFI/foreign 定义或未实现 `law`（如 `Array.atomic.add`）的活调用会在编译期报错。
- **多线程**：拼接字符串（`bstr-cat`）可被宿主多线程并发读取（压平缓存通过 `compare-and-swap` 发布）；函数值与 Bend 一致至多调用一次。
- **禁止在 `@unsafe` 代码中复制非 `Data` 值**：单条路径上多次使用非 `Data` 值的非 Base `@unsafe` 定义会在编译期被拒绝（Base 的 `Array.fork` 编译为调用时报错的桩函数）。
- **`Nat` 立即数上限（`2^48 - 1`）**：超过 `281,474,976,710,655` 会抛出 `"bend: a Nat past the largest immediate 2^48-1"`，避免静默退化为 bignum。
- **求值边界（值与 Bend 相同；在哪里撞上限可能不同）**：Lisp 在控制流到达表达式时求值，与 Bend 的编译 lane（`IO` `main` 的 JS 与原生 C `bend file.bend -o bin`）一致并共享 `2^48 - 1` 的 `Nat` 上限；`match` 未走分支、未调用的 `lambda`、`Bool.and`/`Bool.or` 短路右侧与 `Bool.pick` 未选一侧不会求值；非 Unicode 标量 `Char` 在 Lisp 字符串中夹紧为 `U+FFFD`。详见 [`test/fixtures/boundary.bend`](./test/fixtures/boundary.bend) 与 [`test/boundary-native.test.ts`](./test/boundary-native.test.ts)。
- **大模块与深递归**：编译超大型密码学/ML 模块建议使用 `--dynamic-space-size 4096`（或更高）；未能堆帧化的深层非尾递归建议配置 `--control-stack-size 512MB`。
- **SBCL 专属底层原语**：浮点位操作/陷阱/NaN 检查、`freeze-type`、`define-load-time-global`、`compare-and-swap` 与 `--arena` 在 `#+sbcl` 下使用 `sb-kernel` / `sb-int` / `sb-ext` / `sb-vm`。

---

## 文档导航

以下设计文档位于 `docs/`（英文）：

| 文档 | 主题 |
|---|---|
| [`docs/why-sbcl.md`](./docs/why-sbcl.md) | 项目定位、语言哲学与为什么选 SBCL 而非 Chez Scheme |
| [`docs/ir-and-pipeline.md`](./docs/ir-and-pipeline.md) | 两阶段带类型 IR、求值语义、Pass 管线顺序、整镜像发射（`--image`）与 `defbend` 布局 |
| [`docs/optimizations.md`](./docs/optimizations.md) | 数据表示、各优化 Pass、SBCL 硬化与评估后未采用的方案 |
| [`docs/memory.md`](./docs/memory.md) | 内存模型、SBCL 新生代实测、Arena（`--arena`）、风险与否决方案 |
| [`docs/influences.md`](./docs/influences.md) | 借鉴自 Coalton、Jai 与 Goose 的思想（含扁平树 SIMD 实验） |
| [`docs/conformance.md`](./docs/conformance.md) | 验证门禁、对照 Bend 原生构建的差分测试、失败缩减、变体生成与 BendHub 扫描 |
| [`docs/cl-library.md`](./docs/cl-library.md) | 将 Bend 包封装为地道 Common Lisp / ASDF 库的设计说明 |
| [`bench/README.md`](./bench/README.md) | 基准套件（`crypto`、`hash`、`regex`、`text`）与记分牌 |

---

## 验证门禁与 Bend 版本锁定

运行完整验证门禁（代码风格检查、TypeScript 类型检查、SBCL 零警告编译、运行时单测、Bend 原生构建 vs SBCL 差分测试与生成变体测试）：

```sh
./test.sh                        # 完整门禁（JOBS=N 控制并发度）
bun test/unit.ts                 # 仅单元与 SBCL 运行时测试（45 秒预算；UNIT_JOBS=1 串行）
bun test/conformance.ts --repro <record dir>   # 精确复现缩减后的失败记录
./variants.sh [--seed S] [--count N] [--template untaken,pairs,once,module,build,reuse,rebuild,frames]
```

差分测试机制、自动参数界定与 BendHub 扫描数据（编译扫描 559/560 单元零警告通过；值比对 113,307 例零差异）详见 [`docs/conformance.md`](./docs/conformance.md)。

`vendor/bend` 是子模块（`github.com/nohzafk/bend`），克隆后执行 `git submodule update --init`。升级 Bend 版本时，在 `vendor/bend` 切至目标提交，同步更新 `BEND_VERSION` 并提交新 pin。

---

## 许可证

MIT（[`LICENSE`](./LICENSE)）。`vendor/bend/` 下的 Bend 源码遵循其自有许可证 [`vendor/bend/LICENSE`](./vendor/bend/LICENSE)。
