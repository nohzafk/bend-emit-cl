# 就地填写、builder 和两处类型声明上 IR：分片方案

就地填写和字符串 builder 在乙阶段改写函数体 IR，打印器据此写 Lisp。`loopTypesCl` 和 `forceTypesCl` 仍在 Lisp 文本上加类型声明。

## 各片

| 片 | 做什么 | 镜像输出 | 怎么判 |
|---|---|---|---|
| B1 | builder 上 IR：`src/pass/loops.ts` 认“每轮在累加参数前面放一个字符”的循环，`Loop` 节点带上缓冲和指针，打印器印出今天的形式；删 `buildCl` | 形式相同 | `--report build` 的应用集不少于文本版；`test.sh`；镜像逐文件比形式 |
| M1 | `src/pass/reuse.ts` 在乙阶段生成 `Fill`，按需登记并检查 `$r` 孪生 `Def` | 对照记录复用结果与 `--report reuse` | `test.sh`；镜像逐文件比形式 |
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

- **位置**：`src/pass/reuse.ts` 在循环 pass 之后改写机器阶段的 `Def.body`，并用打印器替换函数体文本。
- **可填写的类型**：无类型参数、只有一个构造器、`is Type`、本包 struct，且至少有一个字段。
- **消费者**：不是 `Loop`；参数 `p` 至少有一次字段读取。所有使用必须是闭包和 thunk 之外对 `p` 的 `Field` 或 `Match`，或者在结尾返回 `p` 本身。只填写参数列表中第一个符合条件的参数。
- **结尾**：沿 `Let`、`BindValues` 的体、`Match` 的各臂、`Bool.pick` 的两支和 `the` 的值查找。一个结尾必须改成 `Fill` 或把目标传给一个 `$r` 孪生。
- **制造者和孪生**：返回该类型的非循环 def，其某个结尾构造记录或调用制造者。仅为消费者或其他孪生调用的制造者登记 `$r` `Def`，以原函数体为基础，增加目标参数。FTYPE 和 INLINE 从原函数的 Lisp 外壳导出。
- **求值顺序**：`Fill` 的实参先求值，再写字段。若实参是由目标的同一字段绑定的变量，则略去写入；没有剩余读取的字段绑定可删除。
- **限制和检查**：`--arena` 或可达 `@unsafe` def 关闭整个 pass。被填写的 struct 的槽不标 `:read-only`。单元校验检查 `Fill` 的目标是与构造器同类型的线性变量，并且不在闭包或 thunk 内。

## T1：类型声明

- 循环参数的 `declare`：现在由 `loopTypesCl` 从 `ftype` 的文本抄到 `defun` 下面；改为印循环时由参数的类型直接印。多 def 循环（`$pc`）今天不声明，保持不声明。
- `(the T (bforce p))`：现在由 `forceTypesCl` 按 def 名查表后替换文本；改为印 `Force` 节点时直接印。

## 做完之后还读文本的地方

- `STRICT_OPS` 和打印表：内建运算的模板本身就是 Lisp 文本，判断“模板是否读某个实参”仍要解析模板。
- `BEND_EMIT_IR_CHECK`：把打印出的文本读回来与节点的形式比较，这是检查手段，保留。

## 评审

B1 和 M1 做完后一起送一次评审。简报里写明范围：目标是与文本版行为相同或应用更多，不追究需要 `@unsafe` 或手写 Lisp 才能触发的情况。

## 规则清单（文本版，取证所得）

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
