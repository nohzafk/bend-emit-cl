# bend-emit-cl

[English](./README.md) | 简体中文

> **Proved core. Native speed. Live code.**  
> **经证明的核心。原生速度。活代码。**  
> Bend 2 + Common Lisp，同一运行时。

`bend-emit-cl` 将纯 [Bend 2](https://github.com/bendlang/bend) 代码编译为**零外部依赖、静态类型化的 Common Lisp**，由 SBCL 在运行中的 Lisp 镜像内直接生成本地机器码。

你可以把最关键的核心逻辑——解析器、状态机、协议编解码、密码学、正则引擎、物理内核——写在 Bend 2 里（或直接引入 BendHub 上现成的包），交给 Bend 证明内核验证不变量，然后在 Common Lisp 中直接调用：没有 FFI 墙、没有外部 C 运行时、热循环零垃圾分配。

<p align="center">
  <img src="./docs/images/split-architecture.png" alt="同一 SBCL 运行时中的 Bend 2 与 Common Lisp" width="640">
</p>

---

## 为什么做 `bend-emit-cl`？

编程语言的表达力总在两个方向上拉扯：**向上（UP）**是抽象能力（宏、DSL、活 REPL 交互开发），**向下（DOWN）**是贴近机器（非装箱数值、零堆分配、原生速度）——再加上**机器检验的形式化证明**。

<p align="center">
  <img src="./docs/images/language-tradeoffs.png" alt="语言权衡：向上抽象、向下贴近机器与形式化证明" width="640">
</p>

很难有哪一种单一语法能把三者同时装下：

- **C / Zig** 足够简单、贴近硬件，但没有证明，也没有活镜像。
- **Rust** 兼顾安全与性能，代价是生命周期与语法复杂度。
- **Haskell / Lean** 擅长抽象与证明，但离硬件较远，落地常要跨一层 FFI 墙。
- **Common Lisp（SBCL）** 同时够得到**向上**（宏、条件与重启、活 REPL）与**向下**（立即数浮点、原生模运算、本地编译），唯独缺少形式化证明内核。

`bend-emit-cl` 的思路是**拆分语言职责，但不拆分运行时**：

1. **经证明的核心（Bend 2）** — 小巧、纯粹、必终止的函数，由内核检查全部不变量；易读、易证，外围代码无法破坏核心约束。
2. **向下编译（`bend-emit-cl` → SBCL）** — 利用 Bend 的静态类型与线性语义，把结构体、二元组、和类型、`Maybe` 与字符串游标直接拆进 SBCL 寄存器与多返回值（`cl:values`）。
3. **向上构建（Common Lisp）** — 宏、DSL、网络、界面与实时 REPL 开发都围绕在核心*外围*，从不侵入证明。
4. **同一个运行时** — 编译出来的 Bend 本身就是普通 SBCL 函数：同一个堆、同一个栈、同一个调试器。没有 FFI 胶水，没有第二个进程，外围 Lisp 出错时还能带栈驻留、现场修复、原地续跑。

落到日常使用上，这意味着你可以把 BendHub 上经证明的库（线性时间 RE2 正则、JSON、CSV、Markdown、哈希、密码学）直接搬进 Common Lisp 项目，或者在单个 SBCL 镜像里原生承载几十个经证明的决策核心。

---

## 眼见为实：交互演示

仓库 [`demos/`](./demos/) 自带两个实时可视化演示，同时展示上述四个特性：

### 1. [Falling Sand（落沙）](./demos/falling-sand/README.md) — 经证明的物理核，120 FPS、每帧 0 字节分配

512 × 512 的 262,144 格世界（沙、水、岩浆、蒸汽、石头、墙等 7 种材质），底层核心只有一个 Bend 函数 `step_block`，带有 5 条内核验证过的质量守恒与重力定律。`bend-emit-cl` 把 2×2 块结果拆成四个普通值返回（`$step_block$mv`），在原生 SDL3 窗口中以 **120 FPS、每帧 0 字节分配**运行。

<p align="center">
  <img src="./docs/images/demo-falling-sand.png" alt="落沙演示：121 FPS、每帧 0 字节分配、核心定律已证明" width="720">
</p>

运行中按 `U` 键可实时切换“多值去装箱”与“装箱结构体返回”：帧率不变，但每帧内存分配会从 **0 B/frame** 跳到 **6.2 MB/frame**：

<p align="center">
  <img src="./docs/images/boxed-vs-values.png" alt="装箱结构体返回（6.2 MB/帧）对比 bend-emit-cl 多值返回（0 B/帧）" width="640">
</p>

### 2. [Particle Galaxy（粒子星系）](./demos/galaxy/README.md) — 围绕经证明核心的实时 Lisp 宏 DSL

5 万至 20 万颗 3D 发光粒子，由 Bend 证明过的 `step` 核心按每帧 **0 字节分配**步进（对*任意*外力——包括 `NaN` 和无穷大——证明了边界约束与速度上限），由同一个 SBCL 进程通过 WebSocket 推送到浏览器渲染（WebSocket 握手用到的 SHA-1 和 base64 同样来自 BendHub 包经 `bend-emit-cl` 编译）。在 Emacs 里通过 SLY 现场求值 `(deffield vortex ...)`，星系立刻起旋并被牢牢挡在经证明的边界内：

<p align="center">
  <img src="./docs/images/demo-galaxy-live.png" alt="粒子星系演示：在 Emacs SLY 中实时编写 vortex 力场" width="720">
</p>

### 3. 同一运行时 — 活代码出错时不崩溃，而是带栈驻留

因为宿主 Lisp 与编译后的 Bend 核心共用同一个 SBCL 栈，即便你现场写的力场有 Bug（比如对负数开方 `(sqrt (- r 0.5))` 产出复数），进程也不会崩溃：星系会**冻结在当前活栈上**并弹出 `sly-db` 调试器，5 万颗粒子完好无损；在 Emacs 里改好代码后选择 `RETRY-FRAME`，直接从出错那一帧接着飞：

<p align="center">
  <img src="./docs/images/demo-galaxy-parked.png" alt="粒子星系带栈驻留在 SLY 调试器中，修复后选 RETRY-FRAME 原地恢复" width="720">
</p>

---

## 性能基准（Benchmarks）

将纯 Bend 代码编译到 SBCL，与 **Bend 自带的原生 C 编译器（`bend -o`）**以及手写 Common Lisp 库（**Ironclad**、**cl-ppcre**）相比有多快？

以下均为单核实测（Apple M3 Max，Bend 2.0.40，SBCL 2.6.10，Ironclad 0.61），每条路径的输出结果逐字节一致。完整数据与脚本见 [`bench/`](./bench/README.md)。

### 文本处理（[`bench/text`](./bench/text/README.md)）— 15 次取最快

| 包 | 操作 | Bend 原生 (C) | `bend-emit-cl` (SBCL) | 倍率（`cl / native`） |
|---|---|---:|---:|---:|
| Markdown | `to_html`（35 KB） | 13.59 ms | **4.06 ms** | **0.3×（快 3.3 倍）** |
| CSV | `encode` | 9.86 ms | **7.70 ms** | **0.8×（快 1.3 倍）** |
| CSV | `parse` | 4.96 ms | 5.69 ms | 1.1× |
| JSON | `unique.keys` | 2.27 ms | 2.32 ms | 1.0× |
| JSON | `encode.parts` | 4.09 ms | **3.68 ms** | **0.9×（快 1.1 倍）** |
| JSON | `encode.bytes` | 2.76 ms | 3.30 ms | 1.2× |
| JSON | `parse.bytes` | 3.25 ms | 6.66 ms | 2.1× |

### 哈希（[`bench/hash`](./bench/hash/README.md)）— 16.7 MB 输入，15 次取最快

| 算法 | Bend 原生 (C) | `bend-emit-cl` (SBCL) | `cl` 堆分配 / 次 | Ironclad (CL) |
|---|---:|---:|---:|---:|
| `crc32` | 6.41 ms | **10.11 ms** | **0.0 MB** | 52.95 ms（慢 5.2 倍） |
| `crc32_short`（16 B × 10 万次） | 0.41 ms | **1.10 ms** | 3.2 MB | 15.19 ms（慢 13.8 倍） |
| `adler32` | 15.65 ms | 16.62 ms | **0.0 MB** | 13.04 ms |
| `fnv1a32` | 17.62 ms | 20.80 ms | **0.0 MB** | — |
| `fnv1a64` | 37.34 ms | 51.41 ms | **0.0 MB** | — |
| `xxh64` | 6.09 ms | 10.60 ms | **0.0 MB** | — |
| `siphash13` | 4.42 ms | 9.12 ms | **0.0 MB** | 3.06 ms |

### 密码学（[`bench/crypto`](./bench/crypto/README.md)）— 1 MiB 输入，`bend-collections`，7 次取最快

| 算法 | Bend 原生 (C) | `bend-emit-cl` (SBCL) | 倍率（`cl / native`） | Ironclad (CL) |
|---|---:|---:|---:|---:|
| `poly1305` | 435.19 ms | **106.60 ms** | **0.2×（快 4.1 倍）** | 1.01 ms |
| `chacha20poly1305` | 480.71 ms | **173.28 ms** | **0.4×（快 2.8 倍）** | — |
| `sha3_256` | 18.01 ms | **9.22 ms** | **0.5×（快 2.0 倍）** | 3.13 ms |
| `chacha20` | 25.43 ms | **14.66 ms** | **0.6×（快 1.7 倍）** | 7.69 ms |
| `sha512` | 20.70 ms | **19.33 ms** | **0.9×（快 1.1 倍）** | 4.33 ms |
| `blake2s`（数组，0.0 MB） | 1.32 ms | 4.72 ms | 3.6× | 3.85 ms |
| `sha256`（0.0 MB） | 5.00 ms | 11.51 ms | 2.3× | 5.74 ms |

### 正则与实时模拟

- **RE2 正则（[`bench/regex`](./bench/regex/README.md)）**：完整单核基准套件（1M 字符扫描 + 批量短/中用例）中，生成的 Lisp 总 CPU 用时 **6.3 秒**，对比 Bend 原生 **18.3 秒**与 `cl-ppcre` **21.5 秒**；面对病态模式仍保持线性时间（不回溯），并与 Go `regexp` 对照通过 **43,000** 条差分用例。
- **实时演示（[`demos/`](./demos/)）**：落沙 262,144 格每步约 **1.8 ms**（**120 FPS / 每帧 0 B**）；粒子星系 5 万粒子每步约 **1 ms**（20 万粒子约 **3.6 ms**），**每帧 0 B**。

---

## 全生态测试：157 个纯 BendHub 包

为确保 `bend-emit-cl` 能扛住真实第三方 Bend 代码而非仅限玩具测试，[`tools/hub/hub-sweep.py`](./tools/hub/hub-sweep.py) 会自动拉取 **BendHub 上全部纯包**（直接及传递依赖均不含原生代码），分两轮验证：

### 1. SBCL 零警告原生编译扫描（157 个纯包中的 563 个有效单元、约 194,400 个函数）

| 结果 | 单元数 | 说明 |
|---|---:|---|
| 零警告编译并加载成功 | **559** | 生成原生 SBCL `.fasl` 且无任何警告 |
| 仅风格提示（style warning） | **1** | `bend-ml-bpe-tokenizer`（不可达分支上的 `Unit{}`） |
| 编译警告 / 错误 / 发射失败 | **0** | 零警告、零错误、零崩溃 |
| 按纯核心规则明确拒绝 | 3 | `@unsafe` 重复使用数组（2）或活调用 `Array.atomic.add`（1） |

### 2. 对照 Bend 原生构建的端到端值比对（`--run`）

将所有可编译单元（549 个单元，每个可调用公开函数 5 组随机输入，6 进程并行，耗时 21 分钟）同时在 **Bend 原生构建（`bend -o`）**与 **SBCL 生成 Lisp** 上运行并逐一比对返回值：

- 共比对 **23,041** 个公开函数、**113,949** 组随机用例
- **113,307** 组用例结果**完全一致**
- **0 差异**、**0 失败**、**0 超时**
- *（其余用例：236 例 Bend 原生构建自身未返回，371 例为已记录的非标量 `Char` 夹紧至 `U+FFFD`，35 例共同命中上限；另有 102 个 `spec/` 一元自然数规约文件与 138 个无可调用公开函数的单元自动跳过。）*

此外，[`test/conformance.ts`](./test/conformance.ts) 与 [`variants.sh`](./variants.sh) 还会对全部夹具和 11 类随机生成的良类型程序模板执行差分模糊测试，发现不一致时自动缩减为独立 `--repro` 复现目录。详见 [`docs/testing.md`](./docs/testing.md) 与 [`docs/conformance.md`](./docs/conformance.md)。

---

## 快速开始

### 环境要求

- **编译与运行必需**：[Bun](https://bun.sh)（>= 1.4）与 [SBCL](https://www.sbcl.org)（已在 SBCL 2.6.8–2.6.11 验证）。
- **可选**：与 [`BEND_VERSION`](./BEND_VERSION) 匹配的 `bend` CLI（`$BEND` 或 `PATH` 中）仅在运行 Bend 证明检查、拉取 BendHub 包或跑一致性测试时需要；[uv](https://docs.astral.sh/uv/) 仅在运行 `./test.sh` 时需要。

### 安装

`bend-emit-cl` 是零运行时依赖的独立 Bun CLI 包（内部已打包锁定版本的 Bend 2 前端）：

```sh
# 无需下载源码，直接通过 bunx 运行
bunx bend-emit-cl hello.bend ./dist

# 或全局安装 CLI
bun add -g bend-emit-cl
```

也可以直接从本地仓库使用（无需 `bun install`）：

```sh
git clone https://github.com/nohzafk/bend-emit-cl.git
cd bend-emit-cl && tools/fetch-bend.sh   # 下载 Bend 源码文件到 vendor/bend
bun link   # 将 `bend-emit-cl` 链接到 PATH（或直接运行 `./src/cli.js`）
```

### 30 秒上手：从 Bend 到原生 SBCL

写一个纯 Bend 文件（`hello.bend`）：

```bend
import Base

def sum_list.go(xs: List<&2, Nat>, acc: Nat) -> Nat:
  match xs:
    case []: acc
    case x <> rest: sum_list.go(rest, (acc + x : Nat))

def sum_list(xs: List<&2, Nat>) -> Nat:
  sum_list.go(xs, 0n)
```

编译为独立的零依赖 Common Lisp 文件（`dist/hello.lisp` 与 `dist/hello.map.json`）：

```sh
bend-emit-cl hello.bend ./dist
```

用 SBCL 编译为原生机器码，并直接传入普通 Lisp 列表调用：

```sh
sbcl --noinform --non-interactive \
  --eval '(compile-file "dist/hello.lisp")' \
  --load dist/hello.fasl \
  --eval "(print (bend.hello:sum-list '(1 2 3 4 5)))"
# => 15
```

生成的 `dist/hello.lisp` **不依赖任何 Quicklisp 或 ASDF 第三方库**，开箱即用。

### 将 BendHub 包桥接到 Common Lisp

把 BendHub 上的纯包（如 `bend-kit-regex`、`bend-kit-json`、`bend-kit-csv`、`bend-kit-hash`、`element-crypto`）接入 Common Lisp 只需三步：

1. 写一个薄薄的 Bend 入口文件 `import` 该包并暴露需要调用的函数（真实示例见 [`demos/galaxy/handshake.bend`](./demos/galaxy/handshake.bend)，从 BendHub 引入了 SHA-1 与 base64；`bend` 拉取的包缓存在 `~/.bend/lib` 或 `$BEND_LIB`）。
2. 运行 `bend-emit-cl my_bridge.bend ./dist --package my.bridge`。
3. 在 SBCL 中 `(load (compile-file "dist/my_bridge.lisp"))` 并调用 `(my.bridge:...)`。

公开函数名中的 `_` 和 `.` 会转为 `-`，与 `COMMON-LISP` 冲突的符号自动加 `bend-` 前缀（如 `bend-find`）。如需进一步封装为地道 Common Lisp / ASDF 库，参见 [`docs/cl-library.md`](./docs/cl-library.md)。

### Bend 类型在 Common Lisp 里长什么样

公开入口会自动校验宿主入参（`host_in`）并压平返回字符串（`host_out`）：

| Bend 类型 | 在 Common Lisp 中传入 / 拿到什么 | SBCL 内部表示 |
|---|---|---|
| `Nat` | 非负整数（`0 .. 2^48 - 1`） | 非装箱 `(unsigned-byte 48)` fixnum（`bend-nat`） |
| `U32` | 整数（`0 .. 2^32 - 1`） | 非装箱 `(unsigned-byte 32)` 模运算 |
| `F32` | `single-float` | 立即数 32 位 `single-float`（0 堆分配，IEEE-754 via `ieee-floats`） |
| `Char` | Unicode 码点（`fixnum`） | `bend-u32`（非标量夹紧为 `U+FFFD`） |
| `Bool` | `t` / `nil` | 原生 CL 布尔值 |
| `String` | 普通 `(simple-array character (*))` | 零拷贝切片（`bstr-slice`）、二元 Rope（`bstr-cat`）、游标循环 |
| `List<T>` | 普通 CL 列表（`cons` / `nil`） | 原生 `cons` 与前向链接单元循环 |
| `Sigma<A, B>` | `tuple` 结构体（`tuple-fst` / `tuple-snd`） | 内部调用自动拆为 `cl:values` 多值 |
| `Maybe<T>` | `+none+` / `make-bend-some` / `bend-some-p` / `bend-some-value` | Niche 表示：具体类型下 `Some{x}` **0 字节分配** |
| `Array<U32>`、`Array<Char>` | `simple-vector` 或 `(simple-array (unsigned-byte 32) (*))` | `(or simple-vector (simple-array (unsigned-byte 32) (*)))`：单态 `Array.new`/`ALeaf` 分配非装箱的 `(simple-array (unsigned-byte 32) (*))`，由多态构造器得到的数组仍是 `simple-vector` |
| `Array<F32>` | `simple-vector` 或 `(simple-array single-float (*))` | `(or simple-vector (simple-array single-float (*)))`：单态分配产出非装箱的 `(simple-array single-float (*))` |
| `Array<A>`（多态 `A`） | `simple-vector` 或两种非装箱数组之一 | `(or simple-vector (simple-array (unsigned-byte 32) (*)) (simple-array single-float (*)))` |
| `Array<T>`（其他 `T`） | CL `simple-vector` | 2 的幂次可变向量，就地更新 |
| 无字段 ADT | Fixnum `0 .. K-1` 与 `+<ctor>+` / `<ctor>-p` | 立即数 `(integer 0 K-1)` |
| 其他 ADT | 冻结 `defstruct` + 单例 + `deftype` 联合 | `sb-ext:freeze-type`（`is Type` 记录支持就地复用） |
| `IO<...>` | 公开边界自动跳过（仅编译纯核心） | — |

*（注：嵌套在返回结构体或列表内的字符串仍可能是内部切片或 Rope，读取时调用 `bstr->string` 压平即可。）*

`Array<U32>`、`Array<Char>`、`Array<F32>` 以及多态 `Array<A>` 是若干 Lisp 数组类型的联合，因此读取返回的数组请用 `aref`，判断类型请用 `vectorp` 或 `typep`——不要用 `svref` 或 `simple-vector-p`，它们认不出非装箱数组（`svref` 会对其抛 `TYPE-ERROR`）。向期望 `Array<U32>`、`Array<Char>` 或 `Array<F32>` 的位置传入 `simple-vector` 依然可行：元素就地读写，返回的就是同一个对象（`eq`），不会复制。若传入另一种特化元素类型的 `simple-array`（例如在要求 `Array<U32>` 处传 `single-float` 数组），则会抛 `TYPE-ERROR`。

---

## 用法与 CLI 参考

### 单文件 vs. 整镜像多模块（`--image`）

- **单文件模式**（`bend-emit-cl core.bend ./dist`）：把运行时、可达的 Base 定义与全部导入打包成一个独立 `.lisp` 文件和包。
- **整镜像模式**（`bend-emit-cl --image IMAGE.json ./dist`）：一次发射**多个共享类型的 Bend 核心**——按加载顺序为每个模块写出独立 `.lisp` 与包，另写出共享的 `base.lisp`、`runtime.lisp` 与 `NAMES.json`。所有优化 Pass **跨模块生效**（跨模块 `cl:values` 拆包、字符串游标、辅助函数下沉与内联），无需维护序列化接口文件：

```json
{
  "runtime": "bend.runtime",
  "base": { "package": "bend.base", "file": "base.lisp" },
  "modules": [
    { "id": "kit/hash", "package": "bend.kit.hash", "source": "bend-lib:bend-kit-hash@0.3.2.0/hash.bend" },
    { "id": "app/core", "package": "my.app.core", "source": "./core.bend" }
  ]
}
```

默认情况下，`base.lisp` 只包含模块实际可达的 Base 函数与类型（与单文件模式一致）。若宿主 Lisp 或 REPL 代码需要调用未被模块引用的全部 Base 函数，传入 `--full-base`（或在 `base` 下设 `"full": true`）。`source` 支持绝对路径、相对清单路径，或 `bend-lib:<path>`（相对于 `$BEND_LIB`）。

宿主 Lisp 从不调用的模块（只被其他模块导入的表或辅助库）可以设 `"importOnly": true`：它没有公开入口，其文件只包含其他模块的入口（经任意多个模块）可达的定义；它的数据类型照常生成。没有该标志的清单生成结果与以前完全相同。适用于镜像只调用其中少数函数的大型库。

宿主 Lisp 只调用其中少数函数的模块可以改为列出它们：`"entries": ["compile", "find", "Span"]`，即模块源码中定义和数据类型的名字。它的公开入口就是所列的定义，其文件只包含这些入口和其他模块的入口可达的定义，数据类型只保留生成的代码、生成的签名或所列类型可达的那些；`"entries": []` 相当于 `importOnly` 再去掉不可达的数据类型。不是该模块公开定义或数据类型的名字会被拒绝。

### 查看优化报告（`--report`）与调试（`--debug`、`backtrace`）

- **检查优化决策**：`--report`（或 `--report pairs,reuse,peel`）逐候选打印各 Pass 命中或拒绝原因，不改变生成的 `.lisp` 或 `.map.json`：
  ```sh
  bend-emit-cl demos/galaxy/galaxy.bend ./out --report pairs
  # pairs step [$step]: applied, twin $step$s0_1$mv takes p and f apart and returns the result as values
  ```
  支持的 Pass：`pairs`、`sums`、`reuse`、`rebuild`、`peel`、`build`、`fwd`、`frames`、`loop`、`sink`、`pick`。
- **回溯到 Bend 源码行号**：`--debug` 保持全部优化 Pass 一致，只把编译策略切为 `(speed 1) (safety 3) (debug 2)`，保留栈帧并在运行时校验类型声明。使用 `bend-emit-cl backtrace` 配合 `.map.json` 可离线把 SBCL 回溯翻译回 Bend 函数与行号：
  ```sh
  bend-emit-cl backtrace out/hello.map.json < backtrace.txt       # 翻译所有匹配的符号
  bend-emit-cl backtrace --frames out/ < backtrace.txt            # 仅保留错误与生成代码栈帧
  ```

### CLI 选项与环境变量

```text
usage: bend-emit-cl <core.bend> <outdir> [options]
       bend-emit-cl --image <manifest> <outdir> [--full-base] [--report [<passes>]] [--arena] [--debug]
       bend-emit-cl backtrace [--frames] <map.json|dir>... < backtrace.txt

Options:
  --package <pkg>         指定 Lisp 包名（默认 bend.<stem>，core.bend 取父目录名）
  --image <manifest>      一次发射清单里的全部模块（每模块一文件一包，外加可达 Base、runtime.lisp、NAMES.json）
  --full-base             配合 --image 使用，即使未被模块引用也写出全部可运行的 Base 类型与函数
  --report [<passes>]     逐候选打印各 Pass 命中或拒绝原因（逗号分隔，默认全部）
  --arena                 对符合类型条件的公开入口启用 SBCL Arena（手动开关，见 docs/memory.md）
  --debug                 按 safety 3, debug 2, speed 1 生成调试版本（Pass 与 .map.json 不变）
  -V, --version           输出编译器与锁定的 Bend 版本
  -h, --help              显示帮助信息
```

- `BEND_LIB`：BendHub 包缓存目录（默认 `~/.bend/lib`）。
- 诊断用 Pass 开关（设为 `0` 关闭）：`BEND_EMIT_SINK`、`BEND_EMIT_SUMS`、`BEND_EMIT_BOUNDED`、`BEND_EMIT_TABLES`。

### 编程 API（嵌入自定义 Bun 构建脚本）

绝大多数用户只需要使用 `bend-emit-cl` CLI。如果要在 TypeScript / Bun 构建脚本或绑定生成器中直接调用编译器，也可以作为库导入：

```ts
import { emitCl, emitImage, describe } from "bend-emit-cl";

const { lispPath, exports, pub, report } = await emitCl("hello.bend", "dist", "my.hello", {
  debug: false,
  arena: false,
  report: undefined,
});

const image = await emitImage("IMAGE.json", "dist/image", { fullBase: false });
const info = await describe("hello.bend");
```

---

## 使用边界（Good to Know）

- **仅限纯 Bend 核心**：顶层 `IO` 函数不导出；对 FFI/foreign 定义或未实现 `law` 的活调用会在编译期报错。
- **严格求值，对齐 Bend 原生构建**：表达式在控制流到达时求值，共享 `2^48 - 1` 的 `Nat` 立即数上限（溢出直接报错而非转 bignum）。`match` 未走分支、未调用的 `lambda`、`Bool.and`/`Bool.or` 短路右侧与 `Bool.pick` 未选一侧不会求值。
- **多线程安全**：拼接字符串（`bstr-cat`）通过 `compare-and-swap` 发布压平缓存，可被宿主多线程安全并发读取。
- **禁止在 `@unsafe` 中复制非 `Data` 值**：单条路径上多次使用 `is Type` 记录、`Array` 或函数的非 Base `@unsafe` 定义会在编译期被拒绝。
- **面向 SBCL**：浮点陷阱/位操作/NaN 检查、`freeze-type`、`define-load-time-global`、`compare-and-swap` 与 `--arena` 在 `#+sbcl` 下使用 `sb-*` 扩展；超大型密码学/ML 模块建议配 `--dynamic-space-size 4096`。

---

## 深入文档导航

如果你想进一步了解编译器内部架构、优化技术、实测数据与语言设计权衡，以下设计文档位于 `docs/`（英文）：

| 文档 | 主题 |
|---|---|
| [`docs/why-sbcl.md`](./docs/why-sbcl.md) | 为什么选择 SBCL 而非只做 C 或 Chez Scheme |
| [`docs/ir-and-pipeline.md`](./docs/ir-and-pipeline.md) | 两阶段带类型 IR、求值语义、15 阶段 Pass 管线、`--image` 与 `defbend` 布局 |
| [`docs/optimizations.md`](./docs/optimizations.md) | 数据表示、全部优化 Pass、SBCL 硬化与评估后未采用的方案 |
| [`docs/memory.md`](./docs/memory.md) | 内存模型、SBCL 新生代实测、`--arena` 基准与风险、否决方案 |
| [`docs/influences.md`](./docs/influences.md) | 借鉴自 Coalton、Jai 与 Goose 的设计思想（含 ARM64 NEON 扁平树 SIMD 实验） |
| [`docs/testing.md`](./docs/testing.md) | 八层测试与验证体系全景：风格、类型、IR 校验、SBCL 运行时/GC/并发、差分测试、模板模糊与生态扫描 |
| [`docs/conformance.md`](./docs/conformance.md) | 对照 Bend 原生构建的差分测试、失败缩减、变体生成与 BendHub 扫描数据 |
| [`docs/cl-library.md`](./docs/cl-library.md) | 将 Bend 包封装为地道 Common Lisp / ASDF 库的设计说明 |
| [`demos/falling-sand/`](./demos/falling-sand/README.md) & [`demos/galaxy/`](./demos/galaxy/README.md) | 落沙（SDL3）与粒子星系（Three.js）交互演示源码与脚本 |
| [`bench/README.md`](./bench/README.md) | 基准套件（`crypto`、`hash`、`regex`、`text`）与记分牌 |

---

## 验证体系与 Bend 源码锁定

运行本地验证门禁（代码风格检查、TypeScript 类型检查、SBCL 零警告编译、运行时单测、Bend 原生构建 vs SBCL 差分测试与随机模板变体测试）：

```sh
./test.sh                        # 完整门禁：风格检查、类型检查、单测、差分测试、变体测试
bun test/unit.ts                 # 仅单元与 SBCL 运行时测试（45 秒预算）
bun test/conformance.ts --repro <record dir>   # 精确复现缩减后的失败记录
./variants.sh [--seed S] [--count N]           # 随机良类型 Bend 程序模糊测试
tools/hub/hub-sweep.py <work-dir>              # 对全部纯 BendHub 包执行编译扫描
```

发射器只读取 Bend 源码（`github.com/bendlang/bend`）中的三个文件：`bend2/bend.ts`、`bend2/base.bend` 和 `LICENSE`。`BEND_SOURCE` 锁定它们：仓库、tag、提交，以及每个文件的 sha256。`tools/fetch-bend.sh` 把它们下载到 `vendor/bend/`（不进 git），逐个校验 sha256，不在别处保留副本；文件已正确时什么也不做。`./test.sh`、`./variants.sh` 和 `bun pm pack`（其 `prepack`）都会运行它。升级到新的 Bend 版本：`tools/fetch-bend.sh --update <tag>` 解析该 tag 的提交，并用新的 sha256 改写 `BEND_SOURCE` 与 `BEND_VERSION`。

## 许可证

MIT（[`LICENSE`](./LICENSE)）。`vendor/bend/` 下的 Bend 源码遵循其自有许可证 [`vendor/bend/LICENSE`](./vendor/bend/LICENSE)。
