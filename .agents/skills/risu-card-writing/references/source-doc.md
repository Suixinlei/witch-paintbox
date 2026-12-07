# 定稿正文：一份文档当唯一来源

卡面字段、开场白、作者备注、世界书每一条的正文都写在同一份 `.local/` 文档里。写进存档的 ops 用 `file`＋`under` 从这份文档取正文，所以卡里的字、给用户审的新旧全文、以后回看时的底稿永远是同一份。`lorebook.py apply … --doc <审阅文档>` 会把每处改动的前后全文自动记进审阅文档，省掉手写长文档，也满足项目「定稿正文要进文档」的约定。别把正文直接写进 JSON 或脚本。

## 文档长什么样

标题都顶格写，正文放进代码块。条目正文里自己带的 `#` 标题在代码块里，不会被当成文档结构。

````markdown
# 卡名 · 定稿正文（2026-12-07）

开头一两句写口径（全员成年、主角从哪来之类），给人看，不进卡。

## 卡面

### 卡面简介 desc

```text
……
```

## 舞台設定

### 开场白 firstMessage

```text
……
```

### 作者备注 creatorNotes

```text
……
```

### 卡片脚本 customscript

```json
[{"comment": "解錠記号→旗標", "type": "editoutput", "in": "\\[unlock:([a-z_]+)\\]", "out": "{{setvar::$1::1}}"}]
```

## 世界书

### ⚙️規則｜排序 10

#### 世界運行規則

```text
@@priority 100001
@@position pt_常驻世界书
……
```

#### 桜井智树（tomoki）

触发词：樱井智树, 桜井智樹, 智树, 智樹, Tomoki

```text
@@reverse_depth 4
## 人物 - 桜井智树
……
```
````

| 写法 | 含义 |
|---|---|
| `### 卡面简介 desc` | 卡面字段。标题最后那个英文词是字段名（`desc`、`firstMessage`、`creatorNotes`…） |
| `### 卡片脚本 customscript` | 卡自带的正则脚本，写成 JSON 数组，新建卡时进规格的 `card.customscript` |
| `### 玩家人设 persona` | 只有确实要新建人设时才写；标题带「已作废」的小节会被脚本跳过 |
| `### ⚙️規則｜排序 10` | 世界书文件夹。去掉 `###` 就是文件夹名；`｜排序 N` 可省 |
| `#### 条目名` | 一条条目。去掉 `####` 就是条目名，和存档里不一致时在下一行写 `条目：存档里的名字` |
| `触发词：甲, 乙` | 只写在触发条目上。常驻条目不写这一行，脚本按「常驻」处理 |
| `排序：116` | 可选。不给的话新增条目由工具排到文件夹成员末尾 |
| 代码块头一两行的 `@@…` | 位置标记，见 [progress.md](progress.md) |

## 从文档到 ops

`scripts/build-ops.py` 读文档、查一遍硬规矩、生成 ops：

```bash
S=/mnt/d/Projects/witch-paintbox/.agents/skills/risu-card-writing/scripts
python3 $S/build-ops.py 定稿.md --check                                        # 只查
python3 $S/build-ops.py 定稿.md --ops 改卡.json --card 卡名 --existing 目录.txt  # 改现有卡
python3 $S/build-ops.py 定稿.md --ops 新卡.json --card 卡名 --spec 规格.json     # 新建卡
python3 $S/build-ops.py 定稿.md --ops 新卡.json --card 卡名 --spec 规格.json --persona-reuse 笑斌
```

`目录.txt` 是 `lorebook.py list --card 卡名` 的输出：给了它，存档里已有的条目生成 `entry.set-content`（带触发词的再加一条 `entry.meta` 改触发词），没有的生成 `entry.add`。新建卡时另出 `lorebook.py create` 的规格骨架；`--persona-reuse` 是绑设置里已有的人设，不另建。查出错（超 4000 字、旗标没闭合、泄密词）时不生成。`--secret-words "词,词"` 列出只能出现在旗标包着的条目里的词。

生成的 ops 交给 [risu-lorebook](../../../../../risu/.agents/skills/risu-lorebook/SKILL.md)：`apply 改卡.json --card 卡名`（默认演练，`--rehearse` 副本演练，`--apply` 落盘）或 `create 规格.json`。之后的流程见 [new-card.md](new-card.md)。

## 分头写，再并回来

一条条目一个文件，方便自己反复改，也方便交给 subagent 并行写。一篇稿就是一个文档片段：第一行 `#### 条目名`，后面照上表的写法。并进文档用 `scripts/merge-sections.py`：

```bash
python3 $S/merge-sections.py 定稿.md 片段目录/            # 演练：报每篇稿换哪一节、多少字
python3 $S/merge-sections.py 定稿.md 片段目录/ --apply    # 写回
```

它只替换文档里已有的同名小节（从这一行到下一个同级或更高级标题之前），文档里没有的新条目要先手动贴到该在的文件夹后面。改完文档再跑 `build-ops.py`，不要绕过文档去改 ops 里的正文。
