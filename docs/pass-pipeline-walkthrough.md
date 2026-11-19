# 证伪步：四个 def 手推 P、R 前后的 IR

`pass-pipeline-rfc.md` 3.7 的第 2 项。问题只有一个：**P（调用约定）在甲上、排在 R（续体）
之前，写得通吗。** 写不通就退回“R、P 都在乙，R 在前”。

“今天的甲”是 `BEND_EMIT_IR_DUMP=<文件>` 打出来的实际 IR，变量名我缩短了，别名 let 省掉了。
“P 之后”“R 之后”是手写的，没有任何代码生成过它们。

结论在第 5 节。

## 1. `copies`：拆积参数，然后前写缓冲

被拒的顺序里，它是变回递归的那个（`test/fixtures/fwd.bend`）。

```
def swap(a: Char, b: Char) -> Char & Char: (b, a)
def copies(n: Nat, r: Char & Char) -> String:
  match n: 0n → ""; 1n+p → (+a, b) = r; SCon{a, copies(p, swap(a, b))}
```

今天的甲（`r` 的 mode 是 `value`：惰性，但没有调用传 thunk）：

```
(match n
  (0 "")
  (1 (let p f0
       (match r
         ((Tuple a b) (make SCon a (prim :bstr-store (call copies p (call swap a b)))))))))
```

**P。** `r` 只出现在 `Match` 的被匹配位置。自调用给它的实参是 `(call swap a b)`：`swap` 的
结尾是 `make Tuple`，所以有多值结果的版本；这个实参今天在调用点就求值（乙里是 `beager`）。
两个签名：`swap` 的结果成多值，`copies` 的 `r` 拆开。

```
(def swap$mv (a b) (values b a))

(def copies$s1 (n r$f r$s)
  (match n
    (0 "")
    (1 (let p f0
         (make SCon r$f
           (prim :bstr-store
             (bind-values (x y) (call swap$mv r$f r$s)
               (call copies$s1 p x y))))))))
```

`match r ((Tuple a b) …)` 是这样消掉的：把 `r` 代成 `(make Tuple r$f r$s)`，N 的“已知构造器的
Match”把字段换成实参。原来的 `copies` 留着，它的自调用同样改调 `copies$s1`，于是它只跑第一轮。

**降到乙。** 绑定提升到作用域的边界：

```
(match n
  (0 "")
  (1 (let p (prim :- n 1)
       (bind-values (x y) (call swap$mv r$f r$s)
         (make SCon r$f (prim :bstr-store (call copies$s1 p x y)))))))
```

**R。** 自调用一定被求值；它到返回之间是 `(make SCon r$f (prim :bstr-store ·))`，即“字符串
前面放一个字符”：前写缓冲。R 需要认的只有“自调用外面可以隔着 `Let` 和 `BindValues`”。

```
(loop (start 0 n r$f r$s) (:locals (fb "") (fp 0))
  (((n) (r$f) (r$s))
   (match n
     (0 (prim :bfwd-done fb fp ""))
     (1 (let p (prim :- n 1)
          (bind-values (x y) (call swap$mv r$f r$s)
            (prim :bfwd-con fb fp r$f)
            (jump 0 p x y)))))))
```

写得通。被拒的顺序里失败，是因为文本 fwd 不认 `multiple-value-bind` 隔在中间。

## 2. `to_list`：游标，然后帧

frames 提前之后才得到游标的四个 def 之一（`base` 的 `String.to_list`）。

```
def to_list(s: String) -> List<Char>:
  match s: SNil{} → Nil{}; SCon{h, t} → h <> to_list(t)
```

今天的甲：

```
(match s ((SNil) (make Nil)) ((SCon h t) (make Con h (call to_list t))))
```

**P。** `s` 的使用：被匹配（读头、取尾）；尾巴传给自调用的同一个位置。全是游标能做的事。
今天的文本游标有一条限制“对 def 自己的调用不取游标”，所以它要等 frames 把递归变成循环
才动手；在 def 这一层做，就不需要等。

```
(def to_list (s)                       ; 入口：换表示，调工作函数
  (bind-values (b i e) (prim :bstr-span s) (call to_list$c0 b i e)))

(def to_list$c0 (s$b s$i s$e)          ; s$b: 底串；s$i、s$e: 下标
  (prim :if (prim :idx>= s$i s$e)
    (make Nil)
    (let h (prim :cur-head s$b s$i)
      (let t$i (prim :idx+1 s$i)
        (make Con h (call to_list$c0 s$b t$i s$e))))))
```

**R。** 上下文是 `(make Con h ·)`，不是字符串：帧。和今天一样压 `h`，循环，再逐帧 `cons` 回来。

终态与今天相同，只是今天是一个 `defun`（循环入口处 `bstr-span`），这里是入口加工作函数两个。
所以终态检查不能写“每个变体都有 `bstr-span`、都是循环”，要写“没有一个变体每步造切片，
有一个变体是循环”。`defs-keep` 清单按这个写。

## 3. `scan`：一个循环里既有游标又有拆开的积

被拒顺序的第一个洞是这一类（`bits_run$s5`、`at_go$s2`、`nfc_go$s1`、`gr_go$s1`）：pairs 造的
孪生里，peel 不认 pairs 写的赋值，游标丢了。

```
def scan(s: String, acc: U32 & U32) -> U32 & U32:
  match s:
    SNil{} → acc
    SCon{Chr{+c}, +t} → (+n, +l) = acc; scan(t, (pick(c == 97, n + 1, n), c))
def fst(r: U32 & U32) -> U32: (+a, +b) = r; a
def count(s: String) -> U32: fst(scan(s, (0, 0)))
```

今天的甲（尾位置的自调用已经是 `jump`）：

```
(match s
  ((SNil) acc)
  ((SCon c t) (match acc ((Tuple n l) (jump 0 t (make Tuple (prim :if (prim u32_is_eq c 97) (prim u32_add n 1) n) c))))))
```

**P。** 先积到不动点，再游标，然后按联合签名造一次：

- `acc`：一条路径上被匹配，另一条路径上整个返回。整个返回处重新 `make`；调用点省掉一次
  `make`，所以每次调用不多分配（今天 pairs 的规则）。
- 拆开之后，`SNil` 那个结尾是 `(make Tuple acc$f acc$s)`：结尾造积，所以结果可以是多值。
  今天的 pairs 没走到这一步（它报“no end of the body makes a pair”），`count` 里那个 tuple
  今天还在分配。
- `s`：游标。

```
(def scan$c0s1$mv (s$b s$i s$e acc$f acc$s)
  (prim :if (prim :idx>= s$i s$e)
    (values acc$f acc$s)
    (let c (prim :cur-head s$b s$i)
      (let t$i (prim :idx+1 s$i)
        (jump 0 s$b t$i s$e (prim :if (prim u32_is_eq c 97) (prim u32_add acc$f 1) acc$f) c)))))

(def fst$s0 (r$f r$s) r$f)

(def count (s)
  (bind-values (b i e) (prim :bstr-span s)
    (bind-values (x y) (call scan$c0s1$mv b i e 0 0)
      (call fst$s0 x y))))
```

**R。** 没有事：已经是尾跳。

写得通。两种表示在同一个签名里，孪生只造一次，没有“谁认谁写的形状”。

## 4. `dfas`：21 个参数的状态机

`regex` 的 DFA 主循环。今天有四个变体（`$dfas`、`$dfas$s4`、`$dfas$s17`、`$dfas$s4_17`），
都带游标。被拒顺序的第三个洞：`$dfas` 和 `$dfas$s17` 丢了游标。

今天的甲里和 P 有关的部分（全文 300 行，这里只列形状）：

```
(:params (fuel nat strict) (mode u32 value) (z (adt Dz) value) (s string value)
         (rt (lpair (array u32) u32) lazy) (sts … lazy) (keys … lazy) … (am (adt Asc) value) …)

(match fuel
  (0 (make DFull p))
  (1 (match mode
       (0 (match s
            ((SNil) (match rt ((Tuple tab e) (call dfas.end …))))
            ((SCon x t)
              (match rt ((Tuple tab e)
                …
                (let h (call str.head t)
                  …
                  (let rt2 (prim array_get tab idx)
                    (jump 0 f m (make Dz0) t rt2 sts keys …))))))))
       (1 (match rt ((Tuple tab e)
            (let pass (call skip.lead lead asc s (make Chr q))
              …
              (let s2 (call str.drop (call U32.to_nat nn) s)
                …
                (let rt2 (prim array_get tab idx)
                  (jump 0 f 0 (make Dz0) s2 rt2 sts keys …)))))))
       …))))
```

逐项：

- **`rt` 是惰性的**（`fuel` 为 0 的路径不读它），所以入口处不能拆：第一轮可能拿到 thunk。
  每个回边传的是 `rt2`，一个 `let` 绑到 `array_get` 的变量。`let` 当场求值，`array_get` 的
  结果是积。所以回边的实参是“当场求值的积”，回边改跳 `rt` 拆开的版本。甲里变量是对象，
  “这个实参是哪个 `let` 绑的”是直接读出来的。
- 拆开的版本里，全部回边都传拆开的 `rt`，所以它们都是跳回自己：循环组整组特化。原来的
  `dfas` 的回边改成对拆开版本的尾调用，它只跑第一轮。
- **`s` 的游标**：读头、取尾；`t` 传给 `str.head`，`s` 传给 `skip.lead`，`str.drop` 返回 `s` 的
  后缀再传回自己。后两个被调方今天有游标变体（`$skip_lead$cur2`、`$str_drop$cur1`），`str.head` 有按下标读的变体（`$str_head$peel`）。
  游标的分析要有“结果是参数 j 的后缀，只回下标”这一条，和今天一样。
- **`am`**（`Asc`，单构造器的 `Data` 记录，`value`）：入口处可以拆。
- **R**：没有事。整个 def 是尾跳。

预计的变体：入口（`bstr-span`）、带游标跑第一轮的、带游标且 `rt` 拆开的循环，以及 `am` 拆开
的对应两个。被拒顺序里“入口 def 丢游标”在这里不会发生：游标在签名里，不取决于这个 def
是不是循环。

没有发现写不通的地方。这个 def 没有用到 R，所以它检验的是 P 的表达力，不是 P 和 R 的先后。

## 5. 结论

**四个 def 上，P 在甲、R 在后都写得通；没有找到要退回的理由。** 这是手推，不是证明；
先后关系真正被检验的是第 1、2 节，各一个 def。

手推中甲缺的东西，即第 0 步和第 4 步要补的：

1. `Ty` 没有下标和底串的类型（`s$i`、`s$b`）。
2. 甲的校验器不接受 `Jump`、`Values`、`BindValues`，也不接受返回多值的 def。
3. 没有游标的原语：到末尾了吗、读头、下标加一、恢复成切片；`bstr-span` 作为返回三个值的
   原语。
4. 孪生没有身份：`DefId`、签名（`Origin.variant`）、它自己的循环组。
5. “这个实参在调用点是否当场求值”今天只在乙上算得出（按打印出的形式数“便宜”）。P 的
   每个决定都要问它。所以 RFC 3.6 的第 3 步（严格性搬到甲）确实是 P 的前置。
6. 降级不认甲里的 `Values`、`BindValues`。
7. 甲里字段变量的类型全是 `any`。拆出来的叶子的类型要从参数的类型取（`(lpair char char)`
   的两个分量），记录要从 `Unit.insts` 取。
8. R 的循环要有自己的局部变量（缓冲区、帧表）。上面写成 `(:locals …)`，`Loop` 节点今天
   没有这个字段。

手推中定下、RFC 里没写的：

- **游标必然是“入口加工作函数”**：换表示要调 `bstr-span`，不是免费的。积的拆分在参数
  不是惰性时也可以这样做（入口拆开、调工作函数），那样原 def 的体不必保留两份；参数是
  惰性的（`dfas` 的 `rt`）就只能“原 def 跑第一轮，回边进孪生”。今天 pairs 一律保留原体。
  要不要改成前者，到第 4 步定。
- **P 和 A 互相依赖**：P 造的孪生要算 mode；孪生的叶子是值，又可能让更多实参变成“当场
  求值”。先定为 A、P、A 各一遍，不迭代。
- **IR 版会比文本版多做**：`scan` 的结果今天不拆，这里拆。3.8 第 2 条“多出来的只要求不差”
  用得上。

Bend 自己的一条规则帮了忙：`match` 只能匹配参数或字段，匹配算出来的值是类型错误（“a match
cannot scrutinize a computed value: give it its own def”）。所以“被匹配的总是变量”不是
`to-values.ts` 的习惯，是源语言保证的。
