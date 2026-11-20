# RFC：bend-emit-cl 的 IR

- 状态：草稿。Q1、Q2 已定；Q3–Q6 不挡第 1 步
- 作者：Claude，与 Randall
- 决定者：Randall。未定日期。
- 代码行号指 `main` @ `1091a3d`（A1 拆分之后）。
- 在此之前已定（`ir-records-rfc.md`）：IR 是 TypeScript 里带类型的树，打印形式是 S 表达式；
  不做 LLVM 式的 SSA 框架；pass 不在 Lisp 里跑。
- 本文定四件事：两个阶段、类型的表示、绑定的表示、def 的模块归属。它是
  `refactor-plan.md` 的 A2，定下之后 A3、A4 按第 6 节落地。

## 1) 问题

下降阶段把检查过的 Bend 项（`HTerm`）写成 Lisp 文本，之后的一切都在文本上做。每条都读过
代码：

1. **严格性靠整单元重发。** `emit-cl.ts:413-472` 每一轮把全部可达 def 重新发成文本
   （`cl_def`），再把文本解析回来（`sx_parse`），问每个参数是不是每条路径都被求值
   （`sx_strict`，`opt/strictness.ts:77`）。结果写进 `C.LAZY`，下一轮再发，直到没有变化。
   内联成本、`SINGLE_CALL`、`CHEAP_DEFS` 也跟着每轮重算。
2. **“这个变量是惰性的”是一段文本。** `cl_func` 把惰性参数的名字登记成字符串
   `(bforce k)`（`lower/emit.ts:501`）；`lazy_arg` 再用正则 `^\(bforce (\S+)\)$` 把它认出来
   （`lower/emit.ts:303`）。`src/` 里有 7 处这样按文本认 `bforce`，另有 4 处按树的头认。
3. **类型在一处丢掉。** `clTypeOf`（`lower/emit.ts:640-682`）把 Bend 类型变成 CL 类型字符串：
   `List` 和 `Sigma` 只看名字，不看元素和分量；不认识的 ADT 是 `t`。之后没有任何地方知道
   一个 `car` 取出的是什么。这是 `speed 3` 下剩余 1,093 条 note 的主因（T1.3）。
4. **事实靠两条路过界。** 一是写进文本再解析回来：`pairCl`、`reuseCl`、`cursorCl`、
   `loopTypesCl` 都解析 `(declaim (ftype …))`。二是边表：`C.PAIR_PARTS`、`C.RECORD_KINDS`、
   `C.FORCE_TYPES`、`rebuildCtors()`、`reuseTypes()`，按 Lisp 名字查。
5. **每个 pass 自己追作用域。** 五套互不相同的实现：`opt/frames.ts:143-199`、
   `opt/rebuild.ts:157-196`、`opt/pairs.ts:307-318` 及 `650`、`917`、`opt/reuse.ts:276-286`、
   `opt/cursor.ts:187-197`。`Scope`（`emit-cl.ts:76-80`）只有改名计数和已发出的绑定文本，
   不记录一个变量的类型和求值方式。
6. **阈值按字符数算。** 是否内联看 `body.length`（`lower/dup-check.ts:218-229`，
   `INLINE_MAX = 400` 个字符）。
7. **一次发射只有一个包。** 整镜像试验（`emit-shape-rfc.md` 第 8 节）停在这里：文本层没有
   “这个 def 属于哪个模块”的位置。

## 2) 目标和非目标

目标：

- **G1.** 一个结构持有 pass 需要的全部事实：类型、求值方式、绑定、def 的归属。
- **G2.** 严格性在 IR 上算一次，不重发文本。
- **G3.** pass 不追作用域，不按名字认形状。
- **G4.** 交给 SBCL 的类型声明由节点的类型生成，包括取出的字段。
- **G5.** 一个 def 发到哪个包是 IR 里的一个字段，整镜像分析（`emit-shape-rfc.md`）因此可做。
- **G6.** 迁移一步一验：每一步之后镜像的输出不变，或者差异逐条列出（规则 4）。

非目标：

- SSA、基本块、CFG。循环展开、寄存器、指令选择留给 SBCL。
- 改变 Bend 的语义（规则 1）。
- 新的优化。本文只定结构；O1–O8 各自立项。
- 整镜像发射本身。本文只保证 IR 容得下它。
- Lisp 读得懂的 IR 方言。

## 3) 方案

### 3.1 三层

```text
Unit    一次发射的全部：模块表、类型表、def 表
 Def    头：参数、返回类型、求值方式、内联策略、循环组、出处、所属模块
  Node  函数体：带类型的树
```

```ts
interface Unit { modules: Module[]; types: Map<TypeId, TypeD>; defs: Map<DefId, Def>; phase: "甲" | "乙" }
interface Module { id: string; pkg: string; file: string }
interface Def {
  id: DefId; module: Module;
  params: Param[]; ret: Ty; body: Node | null;       // null: 别的单元里的 def
  loop: DefId[];                                     // 互尾递归的一组，今天的 loop_of
  inline: "yes" | "no" | "twin"; origin: Origin;     // Origin: Bend def、文件、行、它是谁的变体
  open: boolean;                                     // 别的单元可能调用它（今天的 openAbi）
}
interface Param { v: Var; mode: "strict" | "lazy" | "value" }
```

- `mode` 的三个值对应今天的三种情形：`strict`（不在 `C.LAZY` 里）、`lazy`（可能收到
  thunk）、`value`（惰性但没有调用点传 thunk，今天的 `thunkFree`）。
- `TypeD` 是一个数据类型的一条记录：`is Data` 还是 `is Type`，每个构造器的字段名和字段类型，
  以及它在 Lisp 里的表示（`defstruct`、原生的 `cons`/`nil`、常量）。它取代
  `rebuildCtors()`、`reuseTypes()`、`C.RECORD_KINDS` 和 `C.PAIR_PARTS`。
- 逐模块发射时，`Unit` 是一个模块加上它从 `.iface.json` 读到的外部 def（`body: null`）。
  整镜像发射时，`Unit` 是整个镜像。IR 的形状相同。

### 3.2 类型：自己的一小组，从 `HTerm` 算一次

```ts
type Ty =
  | { k: "nat" | "u32" | "f32" | "char" | "bool" | "string" }
  | { k: "list"; e: Ty } | { k: "array"; e: Ty }
  | { k: "pair"; a: Ty; b: Ty; lin: boolean }
  | { k: "adt"; id: TypeId; args: Ty[] }
  | { k: "fn"; params: Ty[]; ret: Ty }
  | { k: "any" }                     // 被擦除的、多态的、算不出来的
```

- 它是 `frontend/describe.ts:18` 已有的 `Ty` 加上 `f32`、`array`、`fn`、`any` 和类型实参。
  `describe` 改用同一个定义。
- 下降时由 `ty_erased_wnf` 的结果算一次，记在节点上。算不出来就是 `any`，不报错：今天这种
  情形的 CL 类型是 `t`。
- CL 类型在打印时由 `Ty` 算出，`clTypeOf` 变成打印器的一个函数。`(list u32)` 的 ftype 仍写
  `list`，但从它 `car` 出来的节点类型是 `u32`，打印器据此声明（G4）。
- 阶段乙另加两种只在 IR 里出现的类型：`values`（多值）和 `cursor`（字符串游标）。

不直接用 `HTerm` 当类型的原因：它的绑定体是 JavaScript 函数（`All`、`Lam` 的 `BodyOf`，`vendor/bend/bend2/bend.ts:290-291`），
不能比较、打印、做表的键；每次用都要重新归一。

### 3.3 绑定：变量是对象，引用指向对象

```ts
interface Var { id: number; hint: string; ty: Ty }
```

- 每个绑定点新建一个 `Var`，`id` 在单元内唯一；引用节点持有这个对象。遮蔽不可能出现。
- `freeVars`、`uses`、`subst` 各只有一份实现，对所有 pass 通用（G3）。
- Lisp 名字在打印时才取：`hint` 加计数后缀，规则与今天的 `name_local` 相同，所以打印出来的
  名字不变。
- pass 造新变量时调用 `fresh(hint, ty)`，不需要知道周围有哪些名字。

### 3.4 两个阶段

**阶段甲：值。** 没有 thunk，没有循环，没有赋值。

```text
Var x            Lit              Prim op args        Fail
Call def args    Apply f args     Lam params body
Let x v body     Make ctor args   Match x arms
```

- 它是擦除之后的 Bend：证明和类型实参已经去掉（`Eql`、`Rfl`、`Rwt`、`Ann`、量为 `None` 的
  `Lam`），HOAS 已经展开成一阶绑定，调用已经是饱和的（今天的 `term_spine` 和 `term_eta`）。
- 语义是 Bend 的按需求值：实参只在用到它的路径上求值。`Let` 和 `Make` 的字段是立即求值的，
  与今天的发射一致：今天 thunk 只在调用点给惰性参数传实参时产生
  （`lazy_arg`，`lower/emit.ts:292-316`）。
- `Match` 的分支带字段变量：`{ ctor, fields: Var[], body }`，或字面量，或默认分支。
- `Prim` 是内建运算（`+`、`bstr-con`、`aref`……），由一张表映到 Lisp，取代
  `CL_OPTIMIZED` 的模板字符串。

在甲上做的事，都是分析，结果写进 `Def` 的头：

| 今天 | 在甲上 |
|---|---|
| `sx_strict` 加整单元重发 | `strict(node, x)`：`x` 是否在每条路径上被求值。按 SCC 的依赖顺序迭代到不动点，只重算头，不重新下降。 |
| `cheapSx`、`C.CHEAP_DEFS` | `cheap(node)`：便宜且必定终止的表达式 |
| `markThunked`、`C.THUNKED` | 每个调用点对每个惰性参数：实参是常量、变量、便宜的，还是要包 thunk |
| `C.SINGLE_CALL`、`C.INLINE_COST` | 调用图上的计数和节点数 |

**甲到乙：一次下降。** 读头里的 `mode`，做三件事：

1. 给惰性参数的每次读取插入 `Force`；在调用点按上表插入 `Thunk`、`Pass` 或直接求值。
2. 把尾调用自己或同组 def 的 def 变成 `Loop`，尾调用变成 `Jump`（今天的 `cl:prog`、
   `cl:psetq`、`$pc`）。
3. 把 `Match` 的字段变量变成显式的字段读取（`Field ctor i x`），每个读取带类型。

**阶段乙：机器形状。** 甲的节点之外，增加：

```text
Thunk body       Force x          Pass x
Loop arms start  Jump to args
Field ctor i x   Fill x ctor args Values vs    BindValues xs v body
```

- `Loop` 的每个分支是循环里的一个 def，带它自己的参数和求值方式；`Jump` 指明去哪个分支，
  实参个数和 `Thunk`/`Pass` 的位置按那个分支的参数查。今天几个 def 共用 `$0..$n` 槽位
  和 `$pc`，那是打印器的事。
- 没有 `Return`：分支尾位置上不是 `Jump` 的节点，它的值就是循环的值。

- `Fill` 是就地填一个记录（`reuseCl`），`Values`/`BindValues` 是多值（`pairCl` 的孪生函数）。
- 字符串游标的形状（`peelCl`、`cursorCl`、`fwdCl`、`buildCl`）在迁那几个 pass 时加，本文不定。
- 现有 9 个文本 pass 全部落在乙上：它们要么需要循环，要么需要多值或就地写入。

**校验器。** 每个 pass 之后跑，知道当前阶段。

| 检查 | 甲 | 乙 |
|---|---|---|
| 每个 `Var` 只绑定一次，引用都在作用域里 | ✓ | ✓ |
| `Call` 的实参个数等于 def 的参数个数 | ✓ | ✓ |
| 没有 `Thunk`、`Pass`、`Force`、`Loop`、`Field`、`Fill`、`Values`、`BindValues` | ✓ | |
| `Jump` 在 def 的尾位置、不在函数值里，def 在循环组里，个数与目标 def 的参数相符 | ✓ | |
| 分支绑定的字段是构造器的字段，各一次（`Pat.at`）；数字行绑定它的组成部分 | ✓ | |
| 分支不绑定字段 | | ✓ |
| `Force x`：`x` 是 `mode: lazy` 的参数 | | ✓ |
| `Thunk`、`Pass` 只在实参位置，对应参数是 `lazy` | | ✓ |
| `Jump` 在 `Loop` 的尾位置，个数相符 | | ✓ |
| 每处给出的值的个数等于那里期待的个数（`Values`、返回多值的 `Call` 和 `Prim`） | | ✓ |
| 变量的 `id` 在单元内唯一；变量不持有多值 | ✓ | ✓ |
| `is Type` 的值没有被用两次（未实现，见 Q4） | ✓ | ✓ |

### 3.5 模块归属

每个 `Def` 和 `TypeD` 有 `module`。打印器按模块分文件；引用别的模块的 def 时写
`包::符号`，这只是打印器里的一个比较。所以 `emit-shape-rfc.md` 留下的 X 和 Y，我建议 X：
内部函数也按模块分包，包名和今天一样。当初 X 贵，是因为文本层每个生成点都要知道当前模块；
在 IR 里它是一个字段。

模板实例（`List.map~3`）的归属，建议一条规则：**它引用到的模块里载入顺序最靠后的那个。**
用到这个实例的模块都导入了它引用的模块，所以都在它之后载入。这条规则到整镜像发射那一步
才用得上，届时再验证。

### 3.6 打印形式和 `--dump-ir`

`--dump-ir <dir>` 把每个 def 在每个 pass 之后的 IR 写成 S 表达式，供调试和做测试的黄金文件。
它没有版本，Lisp 不读它。

```lisp
(def $hash_w64_xor (:module "kit/hash/hash") (:bend "W64.xor" "hash.bend" 13)
  (:params (a#1 w64 strict) (b#2 w64 strict)) (:ret w64) (:inline yes)
  (match a#1 ((w64 ah#3 al#4)
    (match b#2 ((w64 bh#5 bl#6)
      (make w64 (prim logxor ah#3 bh#5) (prim logxor al#4 bl#6)))))))
```

## 4) 考虑过的其他方案

- **A1. 留在文本上，共用一套工具。** 把五套作用域代码合成一套，边表合成一张。便宜，能解决
  问题 5 和问题 4 的一半。解决不了 1、2、3、7：文本里没有类型和模块，严格性仍要重发。
- **A2. 只有一个阶段，从一开始就有 `Thunk`/`Force`。** 上一版计划的 14 个节点是这样。只要
  一个校验器。但严格性分析就得去掉已经插入的 thunk，比不插入难；而且今天的规则
  （“便宜的直接求值”“变量直接传”）是关于调用点的判断，不是关于 thunk 的改写。
- **A3. 不设阶段甲，分析直接在 `HTerm` 上做。** 少写一组节点。但 `HTerm` 有 21 种标签，
  含证明项和被擦除的参数，绑定体是函数；每个分析都要重做擦除、展开和饱和，结果也没有地方
  挂。阶段甲就是“这些事做完一次之后的 `HTerm`”。
- **A4. 更低的 IR：ANF 或基本块。** 数据流分析更整齐。但要多写一步重建 Lisp 的嵌套结构，
  而现有 pass 的规则都是树形的（“函数体的每个结尾”“`let*` 里的自调用”）。SBCL 自己会做
  这一层。
- **A5. 类型直接用 CL 类型字符串或 `HTerm`。** 前者已经丢了元素类型（问题 3）；后者见 3.2。

**要避开的状态：两套权威。** 一个 pass 写 IR、下一个 pass 读文本、再下一个又读 IR，每个边界
都要互相转换。规则 3 的单一切点管的就是这个：切点之前全在 IR 上，之后全在文本上，切点只
向后移。同理，IR 里不设“一段原样的 Lisp”这种节点。

## 5) 代价和未定的问题

### 代价

- **下降要重写。** `src/lower/` 约 1,800 行，现在返回字符串，要改成返回节点。
  `ir-records-rfc.md` 的 A2 因此否决过这条路（“不能一次只改一个 pass”）。现在可行，靠的是
  第 6 节第 3 步的做法：新旧下降并存，逐个 def 比较输出。
- **打印器要学会今天的排版。** 见 Q1。
- **迁移期间有两份下降。** 第 3 步结束时删掉旧的。

### 未定

- **Q1. 第 6 节各步怎么判。第 1 到 4 步按“输出不变”（S 表达式树相同）；第 5 步起按行为判，
  见计划的规则 4。** 前四步是搬运，输出不变是最便宜的判据；之后是重写优化，它成了多余的
  约束。以下是前四步的判法：每个 `.lisp` 文件用
  `sx_parse` 读成树，树相同；其余文件逐字节相同（`bench/gen-same.ts`）。逐字节相同会要求
  打印器复制今天偶然的空白和换行。代价：注释和排版的变化门禁看不见。规则 4 已照此修改。
- **Q2. 切点后移的顺序。已定。** 链改为 `rebuildCl → unwindCl → fwdCl → peelCl → pairCl → reuseCl →
  buildCl → loopTypesCl → forceTypesCl`，按这个顺序迁。原来的链以 `fwdCl → peelCl` 开头；
  现在 `rebuildCl` 和 `unwindCl` 在前，Heap Frames 把 Forward String 会改写的 def 留给它
  （`fwdTakes`）。输出只在 Heap Frames 造出的循环上变了：peel 现在能改写它们（`base` 的
  4 个 def 和 `turn/linebuf` 的 `feed`）。
  试过把三个字符串 pass 排到 `reuseCl` 之后，被评审拒绝：Pairs 拆出孪生函数之后，Forward
  String 和 peel 不认得它写出的形状。一个该成循环的 def 变回递归，`regex` 的 `dfas` 丢了
  cursor；pass 的应用次数和基准都没显示出来。Pairs 与字符串 pass 的先后，等 `rebuildCl` 和
  `unwindCl` 迁完再定。
- **Q3. 内联阈值的单位。** 今天是字符数。第 3 步为了输出不变，继续用打印出的文本长度；
  之后改成节点数会改变哪些 def 内联，要过记分牌。什么时候改，未定。
- **Q4. `Fill` 之后的线性检查。** 校验器要知道一个值是 `is Type`。`TypeD` 里有这个事实；
  多态位置上的 `any` 怎么算，未定。今天的 `dup_check` 在 `HTerm` 上做，第 3 步先保留。
- **Q5. X 还是 Y，模板实例的归属。** 3.5 给了建议，到整镜像发射那一步才定。
- **Q6. 发射时间。** 多一层树，少了多轮重发。净效果没量过；第 4 步之后量。

## 6) 落地步骤

每一步一个分支。第 1 到 4 步的判据是 Q1 定下的“输出不变”，另报记分牌差值；第 5 步起按
计划的规则 4 判行为。

1. **`src/ir/`：** `Ty`、`Var`、节点、`Def`、`Unit`，两个阶段的校验器，`--dump-ir` 的打印。
   只加文件，不接进管线。判据：单元测试；现有输出不变。
2. **头（计划的 A3）：** 下降时填 `Unit.types` 和每个 `Def` 的头。`pairCl`、`reuseCl`、
   `rebuildCl`、`forceTypesCl` 改从它读，删掉 `C.PAIR_PARTS`、`C.RECORD_KINDS`、
   `C.FORCE_TYPES`、`rebuildCtors()`、`reuseTypes()`。函数体仍是文本。
   已做（`src/lower/heads.ts`）：三张表删除，后两个函数改为从 `Unit` 推导。头里的 `inline`、
   `origin`、`module` 还没填；函数类型只记为 `fn`，不含参数和结果。设 `BEND_EMIT_IR_CHECK`
   时每个单元发射前过一次校验器。
3. **函数体走 IR：** 新下降 `HTerm → 甲 → 乙 → 文本`，与旧下降并存。每个 def 先走新的，
   遇到还不支持的形状就退回旧的；`mode` 仍取自旧的不动点（`C.LAZY`）。进度是“走新路径的
   def 数 / 37,617”，每次提交输出都不变。到 100% 后删掉 `cl_func`、`cl_expr`、`cl_match`、
   `cl_call` 的文本版。全部文本 pass 不动。
   已做：旧下降（`cl_func`、`cl_expr`、`cl_match`、`cl_call`、`lazy_arg`）已删除，`BEND_EMIT_IR_BODY`
   等对比开关随之删除；下面是做的过程。
   `lower/to-values.ts`（HTerm→甲）、`lower/to-machine.ts`（甲→乙，旧 `cl_expr` 的
   移植：绑定的提升、共用和取名在这里）、`codegen/print.ts`。`BEND_EMIT_IR_BODY=check` 时
   新旧两条路径都跑并比较，`BEND_EMIT_IR_STATS=<文件>` 记下每个 def 的结果。过渡期变量的
   `hint` 就是 Lisp 名字，“共用”按打印出的文本判断。切片 1（无 match、函数值、惰性、循环）：
   全镜像 35,306 个非循环 def 中 890 个走新路径，0 个不同。切片 2（构造器上的 match）：15,931 个，
   0 个不同；剩下的退回原因是惰性（19,109）、数字上的 match（188）、带元素类型的数组运算（44）、
   函数值（34）。切片 3（惰性：`Thunk`、`Pass`、`Force`、提前求值）：35,040 个，0 个不同。切片 4（循环：`Jump` 和循环的分支）：循环里的 def 有 464 个，290 个走新路径；连同循环外的共 35,330 / 35,770，0 个不同。切片 5（数字上的 match：行、省掉的掩码行、查表）：35,656 / 35,770，0 个不同。切片 6（函数值、带元素类型的数组）：35,766 / 35,770，0 个不同；剩下的 4 个是函数值里有循环的下一轮。之后函数值里对本循环 def 的调用改为普通调用（旧下降在闭包里写 `go`，只在被调方尾调用该闭包时才对）：全部 35,770 个走新路径；eztoml 的 `rows.find`、`rows.look` 各一行与旧输出不同，门禁的参考随之更新。
4. **严格性上 IR：** `strict`、`cheap`、调用点分类、内联计数在甲上算，删掉
   `emit-cl.ts:413-472` 的重发循环和 `sx_strict`。判据：每个 def 的 `mode` 与旧结果相同；
   输出不变；报发射时间。
   已做的是改小了的一版，原样做不到“输出不变”：“便宜”数的是实参发成 Lisp 之后的表达式个数，
   取决于乙阶段的提升和共用；参数是否严格又经循环的“读了自己的参数就当轮求值”规则依赖
   它。所以逐轮重降保留（全镜像 164 次发射共 532 轮、9.5 秒 CPU，不是时间所在），改的是
   判断的依据：`codegen/form.ts` 从乙节点直接建出形式树，`sx_strict` 和 `cheapSx` 问它，
   不再把文本解析回来；“读了自己的参数”查节点。函数体存进 `Def.body`（循环里的 def 存整个
   `Loop`，各分支用自己的参数变量），别的单元的 def 在第一次调用时建一个没有体的头，
   `BEND_EMIT_IR_CHECK` 于是校验每个函数体，并逐体比较形式树与文本。校验表多一条：`value`
   参数接受不含 thunk 的变量的 `Pass`，不接受 `Thunk`。乙阶段的四个模块级变量收进作用域。
   在甲上分析、只降一次，后来按 `pass-pipeline-rfc.md` 的第 3 步做了（`src/pass/strict.ts`）：逐轮重降
   已删，“便宜”按甲节点的步数定，内联按甲函数体的权重定。
5. **pass 上 IR：** 按 `pass-pipeline-rfc.md`，它取代了这里原来的“按 Q2 定的顺序，一个 pass
   一步”；每一步的状态在该文 3.6 节。已做到它的第 4 步：rebuild、严格性、内联、积、游标在甲上，
   循环在乙上；`reuseCl`、`buildCl`、`loopTypesCl`、`forceTypesCl` 仍读文本。
   甲函数体存在 `Def.values`，乙函数体在 `Def.body`，各降一次，校验器每次发射都查两者。
   `to-values.ts` 的边表没有了：`data`、`Match.num`、`Pat.at`、`Prim.elem` 是节点的字段，节点带
   真实的 `Ty`；`Let.role` 已去掉，被匹配的值有自己的变量（`Match.self`）。
6. **字段类型（B3 第 1 条）：** 打印器给 `Field` 的结果声明类型。这一步改输出；判据是
   记分牌的 note 数和基准。
7. **整镜像：** `Unit` 取整个镜像，按 `emit-shape-rfc.md`。

第 1 到 4 步之后，问题 1、2、6 消失；第 5 步之后，问题 4、5 消失；第 6、7 步对应问题 3、7。

## 7) 参考

- [refactor-plan.md](refactor-plan.md)：规则 3、4；A2–A4。
- [ir-records-rfc.md](ir-records-rfc.md)：IR 的第一版草图，头的设计（3.1）来自它。
- [emit-shape-rfc.md](emit-shape-rfc.md)：整镜像发射，X 和 Y（第 8 节）。
- [techniques.md](techniques.md)：现有每个 pass 的规则。
