---
name: risu-card-writing
description: 为本机的 RisuAI 写角色卡的内容和做法：从设定稿或原作写新卡、旅行副卡，给现有卡补人物设定、场景背景、xp 段，定触发词、开场白和卡面。用户提到写卡、建新卡、做一张卡、基于设定稿写卡、人物设定补全、故事背景太少、世界书条目或 xp 段怎么写、触发词、开场白时用。读写存档的具体操作交给 risu-lorebook，加人和五处接线交给 risu-academy-add-character。
---

# Risu 写卡

一份卡从设定稿到写进存档的顺序如下。每一步的细节放在 `references/`，用到哪一步读哪一篇；脚本在 `scripts/`，都在 WSL 里跑，输出落文件再读（直接打印中文会乱码）。

```
取材 → 定口径 → 写定稿正文 → 触发词 → 审阅 → 验证 → 落盘 → 写后复核
        new-card.md   source-doc.md   keys.md   审核页   new-card.md   AGENTS.md「写存档的节奏」
                      entries.md / scenes.md / progress.md
```

## 取材

以用户指定的版本、时间点和资料为准。用户分别指定外貌、能力、持有物的来源时，逐项对照相应原文。参考现有卡时，查看实际生效的人设（`lorebook.py cards --personas`）、卡面和同类世界书条目。版权角色每个细节读原设：资料页、经历页、档案里的语音原文，只搜一次会把性格写反。用户给这张卡定过的口径（比如二创全员成年）不再回头考据。尚无依据的细节留白。

## 先定口径

动笔前把要用户拍板的点想清楚、写好推荐项，用提问工具一个一个问：来源和时间点、主角怎么来、成年口径、尺度、进度怎么解锁、预设、配图做到哪一步、用完怎么处置。先读设置里现存的人设，卡内主角条目和人设对不上的地方一起问。清单和旅行卡的选择见 [references/new-card.md](references/new-card.md)。

## 写定稿正文

卡面字段、开场白、作者备注、世界书每一条都写在同一份 `.local/` 文档里，这是唯一来源；写进存档的 ops 从这份文档取正文。文档的写法、分头写稿再并回来的办法见 [references/source-doc.md](references/source-doc.md)。

- **卡面与开场**：卡面写清这张卡扮演谁或呈现哪个世界、故事从何时开始。开场用玩家此刻能感知的场景和已经成立的关系，停在玩家可以行动的位置。设定正文写日文，人名和引用的条目名沿用现有写法；开场沿用目标卡的语言。
- **世界书正文**：按实际调用场景组织。每轮都需要的身份或世界前提做常驻；遇到某人、谈及某地或使用某物才需要的细节写进触发条目；同一事实放在最合适的一处。人物、组织、机制条目的模板和写作规矩见 [references/entries.md](references/entries.md)，场景见 [references/scenes.md](references/scenes.md)。
- **进度与秘密**：开局知识与后期真相分开。普通人物条目只写当前阶段可用的背景；后面才揭晓的放进旗标包着的秘密条目，名字命中只表示当前谈及此人。位置标记、旗标解锁、真实管线测试见 [references/progress.md](references/progress.md)。

条目正文开头带位置标记：常驻写 `@@priority 100xxx` 和 `@@position pt_常驻世界书`，触发写 `@@reverse_depth 4`，排序号全卡唯一。不带标记会落到预设的默认槽位，审阅器也不把它算进常驻块。

## 触发词

从玩家与模型在对话里会实际使用的词取键，中文聊天也要能命中；开局时大家对它的叫法最常漏。关键词跟随游玩语言，先看目标卡的扫描范围和已有条目，再用普通聊天句试读——RisuAI 是去空格后的子串匹配，「不会长时间停留」会命中「会长」。匹配规则、取法和试读脚本见 [references/keys.md](references/keys.md)。

## 审阅与落盘

用户要看世界书时，在项目的世界书审阅器中展示目标卡的实际正文、关键词和常驻状态，标明正在审阅副本还是实盘；还没落盘的卡在存档副本上建好后另起一个预览实例。新旧全文写进 `.local/` 文档，敏感内容只进文档。

新建整张卡和改现有卡的世界书、卡面字段，都交给相邻 Risu 仓库的 [risu-lorebook](../../../../risu/.agents/skills/risu-lorebook/SKILL.md)：新建用 `create <规格.json>`，改卡用 `apply <ops.json> --card 卡名`，默认演练、`--rehearse` 副本演练、`--apply` 落盘。落盘之前把验证链走完（检查、触发词试读、演练、体检、token、真实管线），节奏照 AGENTS.md，写完立刻只读复核。完整清单和被旧页面盖回的处理见 [references/new-card.md](references/new-card.md)。

## 文件

| 文件 | 用途 |
|---|---|
| `scripts/build-ops.py` | 从定稿正文生成 ops 和新建规格；查字数、位置标记、触发词、旗标、泄密词 |
| `scripts/merge-sections.py` | 把分头写的条目稿（一篇一节）并进定稿正文 |
| `scripts/trigger-check.py` | 用样例句试读触发词，和期望比对 |
| `scripts/run-pipeline-test.sh` ＋ `assets/lore-pipeline.test.ts` | 在 RisuAI 真实解析管线上测条目、旗标、正则 |
| `references/new-card.md` | 新建一张卡的全过程：口径清单、人设、模块、预览、验证链、落盘、旅行副卡 |
| `references/source-doc.md` | 定稿正文的写法 |
| `references/entries.md` | 人物条目模板、xp 段六行、口調行、写作规矩 |
| `references/scenes.md` | 场景条目写什么、subagent 并行写的共用简报和审稿清单 |
| `references/keys.md` | RisuAI 的匹配规则、触发词取法 |
| `references/progress.md` | 常驻／触发／旗标、位置标记一览、旗标解锁、真实管线测试、量 token |
