# 就地填写、builder 和两处类型声明上 IR：分片方案

这份方案把读打印出的 Lisp 文本的 pass 搬到乙阶段的节点和打印器上，之后发射的文本只由打印器产生。原有四个：就地填写 `reuseCl`、builder、`loopTypesCl`、`forceTypesCl`。builder 已做完（B1），其余三个还在 `src/emit-cl.ts` 的管线里。各 pass 的文本版规则逐条记在本文末尾的“规则清单”里，来源是对源码的一次取证。

## 为什么现在做

- **收益不在速度。** 在 host-app 的镜像上，就地填写应用 7 处、拒绝 3 处，builder 应用 5 处、拒绝 9 处（记分牌 `passes.tsv`）。
- **收益在打印器。** 这两个文本 pass 靠固定的文本形状认代码：字段读取在函数体开头的 `let*` 里、循环是 `(cl:prog () :loop …)`、累加参数的读取恰好是 `(bforce v)`。只要它们还在，打印器就不能改这些形状。下一步的类型声明（给字段读取、循环变量、`bforce` 加类型）正要改这些形状。

## 各片

| 片 | 做什么 | 镜像输出 | 怎么判 |
|---|---|---|---|
| B1 | builder 上 IR：`src/pass/loops.ts` 认“每轮在累加参数前面放一个字符”的循环，`Loop` 节点带上缓冲和指针，打印器印出今天的形式；删 `buildCl` | 形式相同 | `--report build` 的应用集不少于文本版；`test.sh`；镜像逐文件比形式 |
| M1 | 就地填写上 IR：新 pass 在乙的函数体上造 `Fill`，`$r` 孪生作为 `Def` 进 `Unit`；打印器和 `form.ts` 认 `Fill`；校验器加检查；删 `reuseCl` 和 `opt/pairs.ts` 里剩下的读回辅助 | 应用集相同处形式相同；多应用的 def 逐个列出 | 同上，另加校验器的新检查在全镜像通过 |
| T1 | 两处类型声明进打印器：循环参数的 `declare` 由参数类型印出，`(the T (bforce p))` 由 `Force` 节点印出；删 `loopTypesCl`、`forceTypesCl` | 形式相同 | 镜像逐文件比形式；`test.sh` |

三片各自提交。B1 与 M1 互不依赖：就地填写不碰循环，builder 只碰循环。T1 排最后，因为文本版 builder 认的是不带 `the` 的 `(bforce v)`。

## B1：builder（已做）

实现是 `src/pass/loops.ts` 的 `toBuilder`。与下面写的不同之处：缓冲和指针是循环自己的两个槽位（`Loop.own`），每次回跳像别的实参一样给出它们的下一个值，不是可变的局部变量；镜像里应用的仍是文本版那 5 处，发出的形式因此不同，行为相同。文本版“每轮开头恰好命名一次”的要求在节点上不存在，其余判定条件与文本版相同，应用集没有因此变大。

- **位置**：`src/pass/loops.ts`，和前向字符串的缓冲循环在同一处判定。
- **条件**（与文本版相同）：
  - 单个 def 的尾循环，没有帧表，也不是缓冲循环。
  - 每个回跳给参数 `k` 的实参都是“一个字符接在 `k` 前面”，字符的计算不读 `k`。
  - `k` 不是惰性参数。
  - `k` 的其余读取只出现在循环给出结果的地方，且不在闭包或 thunk 里。
- **IR 上的表示**：`Loop` 记下每个这样的参数及它的缓冲变量、指针变量；回跳带上要放的字符。结果处读 `k` 时得到“缓冲里的内容接上 `k` 的初值”。
- **比文本版多认的**：文本版要求 `k` 在每轮开头恰好被命名一次，这是文本形状的限制，IR 上不需要。因此应用集可能变大，变大的 def 逐个列出。

## M1：就地填写

- **位置**：新文件 `src/pass/reuse.ts`，在循环 pass 之后，对 `Def.body` 的乙节点跑。
- **可填写的类型**（与文本版相同）：没有类型参数、只有一个构造器、`is Type`（线性）、发成 struct、至少一个字段、不是别的包的类型。
- **消费者**：参数 `p` 是这种类型，`p` 的每次使用要么是读字段，要么是在结尾整个返回；某个结尾构造同类型的记录，或调用一个“造这种记录”的 def。构造改成 `Fill`，调用改成调 `$r` 孪生并把 `p` 作为目标传入。
- **制造者和 `$r` 孪生**：返回这种类型、不是循环、某个结尾是构造或对另一个制造者的调用。孪生多一个目标参数，名字和文本版相同（`名字$r`）。
- **求值顺序**：`Fill` 的实参全部算完才写字段；实参等于“从 `p` 的同一个字段读出的变量”时不写。
- **整体关闭**（与文本版相同）：`--arena`；核里有 `@unsafe` 的 def。
- **第一版保持的限制**：每个 def 只填一个参数；循环既不是消费者也不是制造者。
- **比文本版多认的**：文本版要求字段读取都在函数体开头的 `let*` 里。IR 上改成“读 `p` 的字段不在闭包或 thunk 里”。夹具里因此被拒的 `$w_arm` 预计会变成应用。
- **校验器新增**：
  - `Fill` 的目标类型就是构造器所属的类型。
  - `Fill` 不出现在闭包或 thunk 里。
  - 目标是线性类型的变量。

## T1：类型声明

- 循环参数的 `declare`：现在由 `loopTypesCl` 从 `ftype` 的文本抄到 `defun` 下面；改为印循环时由参数的类型直接印。多 def 循环（`$pc`）今天不声明，保持不声明。
- `(the T (bforce p))`：现在由 `forceTypesCl` 按 def 名查表后替换文本；改为印 `Force` 节点时直接印。

## 做完之后还读文本的地方

- `STRICT_OPS` 和打印表：内建运算的模板本身就是 Lisp 文本，判断“模板是否读某个实参”仍要解析模板。
- `BEND_EMIT_IR_CHECK`：把打印出的文本读回来与节点的形式比较，这是检查手段，保留。

## 评审

B1 和 M1 做完后一起送一次评审。简报里写明范围：目标是与文本版行为相同或应用更多，不追究需要 `@unsafe` 或手写 Lisp 才能触发的情况。

## 规则清单（文本版，取证所得）

### `reuseCl`（`src/opt/reuse.ts`）

- 只读“单独发出的一个 `defun`”：名字以 `$` 开头，参数表没有 `&` 关键字，函数体是一个形式，旁边只有 `declaim`。
- 候选：`ftype` 的返回类型是可填写的类型；函数体里有 `make-S` 或对返回 `S` 的 def 的调用；有 `S` 类型的参数且读过它的字段。
- 消费者的函数体必须是 `let*`，开头的绑定里有 `(S-slot p)`；`p` 的其余使用只能是结尾的整个 `p`。
- 结尾沿 `let`、`let*`、`progn`、`if`、`cond`、`the` 找；`make-S` 改成 `(cl:progn (setf (S-slot C) A) … C)`，非符号的实参先绑到 `$u0`、`$u1`…；对制造者 `g` 的调用改成 `(g$r C …)`。
- 拒绝原因（报告原文）：
  - `the body does not start by reading its fields in a let`
  - `no binding at the head of the body reads one of its fields`
  - `it is used other than by reading its fields at the head of the body or being returned whole: …`
  - `the def already fills in PARAM`
  - `no end of the body makes a TYPE it makes or calls a def that returns one it makes`
  - `no def of this core that is not a loop returns a TYPE it makes`
  - 整体关闭的两条（`--arena`、`@unsafe`）
  - 文本读不回来的六条（多个 `defun`、符号含 `|` 或 `\`、旁边有非声明形式、名字或参数表不认、`&` 关键字、函数体多于一个形式）

### `buildCl`（`src/opt/string-builder.ts`）

- 只看同时含 `(cl:go :loop)` 和 `(bstr-con ` 的文本；含 `($pc ` 的整体拒绝。
- 函数体必须恰好是 `(cl:prog () :loop BODY)`，`BODY` 以 `let*` 开头，里面没有嵌套的 `cl:prog`。
- 参数 `k` 在开头被命名为 `v` 一次；每个 `cl:psetq`/`cl:psetf` 都给 `k` 赋 `(bstr-con CHAR v)` 或 `(bstr-con CHAR (bstr-store v))`；`CHAR` 不读 `v`；`cl:return` 里的 `v` 不在 `make-bthunk`、`lambda`、`function`、`quote` 下；`v` 和 `k` 没有别的读取。
- 发出：外层 `(let ((k$sb "") (k$sp 0)) (declare (type bend-str k$sb) (type fixnum k$sp)) (cl:prog …))`；更新处 `(multiple-value-setq (k$sb k$sp) (bsb-con k$sb k$sp CHAR))`；返回处 `(let ((v (bsb-done k$sb k$sp k))) …)`。
- 拒绝原因有 12 条，都在 `test/report.test.ts` 里有断言。

### `loopTypesCl`、`forceTypesCl`（`src/opt/forward-string.ts`）

- `loopTypesCl`：对含 `(cl:go :loop)` 且不含 `($pc ` 的文本，把 `ftype` 里不是 `t` 的参数类型写成 `defun` 下的 `(declare (type T p) …)`。
- `forceTypesCl`：按 def 名（或名字里第二个 `$` 之前的部分）查惰性参数的类型，把 `(bforce p)` 换成 `(the T (bforce p))`。
- 这两个 pass 没有专门的测试，只被形状断言间接覆盖。

### 测试

- `test/report.test.ts`：`report.bend`（就地填写的应用和拒绝）、`report_passes.bend`（builder 的应用和各条拒绝）。
- `test/emit-cl.test.ts`：builder 的形状和运行结果。就地填写除报告夹具外没有专门的测试。
