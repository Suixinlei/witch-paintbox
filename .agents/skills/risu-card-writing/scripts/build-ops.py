#!/usr/bin/env python3
"""从定稿正文生成 lorebook.py 的 ops，并查一遍写卡的硬规矩（字数、位置标记、触发词、旗标、泄密词）。

定稿正文的写法（标题顶格写，正文放在代码块里；正文里自己带的 # 标题在代码块里，不会被当成文档结构）：

    ## 卡面
    ### 卡面简介 desc          ← 标题最后那个英文词是字段名（desc、firstMessage、creatorNotes…）
    ```text
    正文
    ```
    ## 世界书
    ### ⚙️規則｜排序 10        ← 文件夹：去掉 ### 就是文件夹名，「｜排序 N」可省
    #### 世界運行規則          ← 条目：去掉 #### 就是条目名；和存档里的名字不同时，下一行写「条目：存档里的名字」
    触发词：甲, 乙, 丙         ← 只写在触发条目上；常驻条目不写这一行
    ```text
    @@priority 100001         ← 正文头一两行是位置标记：常驻 @@priority＋@@position，触发 @@reverse_depth 4
    @@position pt_常驻世界书
    正文…
    ```

用法（在 WSL 里跑；输出落文件再读，中文直接打印会乱码）：
    build-ops.py 定稿.md --check                                   只查不生成
    build-ops.py 定稿.md --ops 改卡.json --card 卡名 --existing 目录.txt
                                                                   改现有卡：存档里已有的条目换正文和触发词，没有的新增
    build-ops.py 定稿.md --ops 新卡.json --card 卡名 [--spec 规格.json]
                                                                   新建卡：建文件夹＋新增条目；--spec 另出一份给 lorebook.py create 的规格
目录.txt 是 `lorebook.py list --card 卡名` 的输出。查出错时退出码 1，不生成 ops。
"""
import argparse
import json
import re
import sys
from pathlib import Path

MAX_CHARS = 4000          # 单条人物条目的上限（主卡惯例）
DECOR = re.compile(r'^@@([a-z_]+)(?:\s+(.*))?$')
WHEN = re.compile(r'\{\{#when::var::([A-Za-z0-9_]+)\}\}')


def split_keys(raw: str) -> list:
    return [k.strip() for k in re.split(r'[,，]', raw) if k.strip()]


def parse_doc(text: str) -> dict:
    """→ {'fields': [{heading, path, text}], 'folders': [{name, order, entries: [{heading, name, keys, order, text}]}]}"""
    fields, folders = [], []
    state = {'h2': None, 'h3': None, 'entry': None, 'folder': None, 'in_fence': False, 'buf': []}

    def attach(body: str) -> None:
        entry, h3 = state['entry'], state['h3']
        if entry is not None:
            entry['text'] = body
        elif h3 is not None and '已作废' not in h3:      # 留作记录的旧稿不进卡
            first = h3.split('（')[0].split()[-1]          # 「开场白 firstMessage（…）」→ firstMessage
            m = re.match(r'[A-Za-z_][A-Za-z0-9_]*', first)
            fields.append({'heading': h3, 'path': m.group(0) if m else '', 'text': body})

    for ln in text.split('\n'):
        if state['in_fence']:
            if ln.strip().startswith('```'):
                state['in_fence'] = False
                attach('\n'.join(state['buf']).strip('\n'))
                state['buf'] = []
            else:
                state['buf'].append(ln)
            continue
        if ln.strip().startswith('```') and (state['entry'] is not None or state['h3'] is not None):
            state['in_fence'] = True
            continue
        if ln.startswith('#### '):
            heading = ln[5:].strip()
            entry = None
            if state['folder'] is not None:
                entry = {'heading': heading, 'name': heading, 'keys': None, 'order': None, 'text': None}
                state['folder']['entries'].append(entry)
            state['entry'] = entry
        elif ln.startswith('### '):
            h3 = ln[4:].strip()
            state.update(h3=h3, entry=None, folder=None)
            if state['h2'] == '世界书':
                name, _, order = h3.partition('｜')
                folder = {'name': name.strip(), 'order': None, 'entries': []}
                if order.strip():
                    folder['order'] = int(order.replace('排序', '').strip())
                folders.append(folder)
                state['folder'] = folder
        elif ln.startswith('## '):
            state.update(h2=ln[3:].strip(), h3=None, entry=None, folder=None)
        elif state['entry'] is not None:
            entry = state['entry']
            if ln.startswith('触发词：'):
                entry['keys'] = split_keys(ln[4:])
            elif ln.startswith('条目：'):
                entry['name'] = ln[3:].strip()
            elif ln.startswith('排序：'):
                entry['order'] = int(ln[3:].strip())
    if state['in_fence']:
        raise SystemExit('文档里有没闭合的代码块')
    return {'fields': fields, 'folders': folders}


def main() -> int:
    ap = argparse.ArgumentParser(description='从定稿正文生成 lorebook.py 的 ops，并查硬规矩')
    ap.add_argument('doc')
    ap.add_argument('--check', action='store_true', help='只查不生成')
    ap.add_argument('--ops', help='ops 输出文件（给 lorebook.py apply／create 用）')
    ap.add_argument('--spec', help='新建卡时另出一份规格（lorebook.py create 的输入）')
    ap.add_argument('--card', help='卡名')
    ap.add_argument('--existing', help='lorebook.py list --card 卡名 的输出文件；给了就是「改现有卡」')
    ap.add_argument('--secret-words', default='', help='逗号分隔：只能出现在旗标包着的条目里的词')
    ap.add_argument('--persona-reuse', help='新建卡时绑设置里已有的人设（写人设名），不另建')
    ap.add_argument('--note', help='修订备注（进修订登记簿）')
    args = ap.parse_args()
    sys.stdout.reconfigure(encoding='utf-8')

    text = Path(args.doc).read_text(encoding='utf-8')
    doc = parse_doc(text)
    problems, warns, infos = [], [], []
    entries = [(f['name'], e) for f in doc['folders'] for e in f['entries']]

    if not doc['folders']:
        problems.append('「## 世界书」下面没有文件夹（###）')
    for f in doc['folders']:
        if not f['entries']:
            warns.append(f'文件夹「{f["name"]}」下面没有条目')
    names = [e['name'] for _, e in entries]
    for n in sorted({x for x in names if names.count(x) > 1}):
        problems.append(f'条目名重复：{n}')
    heads = [e['heading'] for _, e in entries]
    for n in sorted({x for x in heads if heads.count(x) > 1}):
        problems.append(f'小节标题重复（ops 靠它找正文）：{n}')

    # 旗标：哪些条目被包着、哪些地方能立起来（解锁表里写 [unlock:旗标] 或「- 旗标：条件」，或者卡里有 setvar）
    flags_in_doc = set(re.findall(r'\[unlock:([A-Za-z0-9_]+)\]', text)) | set(re.findall(r'\{\{set(?:global|default)?var::([A-Za-z0-9_]+)::', text))
    flags_in_doc |= set(re.findall(r'^\s*(?:[-*]\s*)?([A-Za-z][A-Za-z0-9]*_[A-Za-z0-9_]+)\s*[：:=]', text, flags=re.M))
    used_flags, all_keys, flagged = set(), [], {}
    secrets = split_keys(args.secret_words)
    for folder_name, e in entries:
        if e['text'] is None:
            problems.append(f'「{e["heading"]}」下面没有代码块')
            continue
        body = e['text']
        n = len(body)
        if n > MAX_CHARS:
            problems.append(f'「{e["name"]}」{n} 字，超过 {MAX_CHARS}')
        elif n > MAX_CHARS - 100:
            warns.append(f'「{e["name"]}」{n} 字，贴近上限')
        lines = body.split('\n')
        decors = []
        while lines and DECOR.match(lines[len(decors)]):
            decors.append(DECOR.match(lines[len(decors)]))
        names_d = [m.group(1) for m in decors]
        if not decors:
            warns.append(f'「{e["name"]}」正文开头没有 @@ 位置标记，会落到预设里夹在两段聊天记录之间的默认槽位')
        flags = WHEN.findall(body)
        used_flags |= set(flags)
        if flags:
            if body.rstrip().endswith('{{/}}'):
                flagged[e['name']] = flags
            else:
                problems.append(f'「{e["name"]}」用了 {{{{#when}}}} 但结尾不是 {{{{/}}}}')
            if e['keys']:
                infos.append(f'「{e["name"]}」既带触发词又包着旗标 {flags}：立了旗标还要提到才会进')
        for w in secrets:
            if w in body and not flags:
                problems.append(f'「{e["name"]}」没有被旗标包着，却出现了 {w}')
        if e['keys']:
            if not any(d in names_d for d in ('reverse_depth', 'depth', 'position', 'end')):
                warns.append(f'「{e["name"]}」是触发条目但没写 @@reverse_depth／@@position')
            for k in e['keys']:
                if len(k) == 1:
                    warns.append(f'单字触发词「{k}」（条目：{e["name"]}）')
                all_keys.append((k, e['name']))
        else:
            if 'position' not in names_d:
                warns.append(f'「{e["name"]}」是常驻条目但没写 @@position，不会进「常驻世界书」槽位')
    for flag in sorted(used_flags - flags_in_doc):
        warns.append(f'旗标 {flag} 在这份文档里没有任何地方能立起来（[unlock:{flag}]、「{flag}：条件」或 setvar）')
    seen = {}
    for k, owner in all_keys:
        seen.setdefault(k, []).append(owner)
    for k, owners in seen.items():
        if len(owners) > 1:
            warns.append(f'触发词「{k}」同时挂在：{"、".join(sorted(set(owners)))}')
    for k, owner in all_keys:
        bigger = sorted({k2 for k2, _ in all_keys if k2 != k and k in k2})
        if bigger:
            infos.append(f'「{k}」（{owner}）被别的触发词包含：{bigger}——命中那些词时这条也会进')

    for level, title, items in (('×', '要改', problems), ('!', '留意', warns), ('·', '说明', infos)):
        for item in items:
            print(f'{level} {item}')
    total = sum(len(e['text'] or '') for _, e in entries)
    print(f'文件夹 {len(doc["folders"])} 个，条目 {len(entries)} 条（常驻 {sum(1 for _, e in entries if not e["keys"])}、触发 {sum(1 for _, e in entries if e["keys"])}），正文合计 {total} 字；卡面字段 {", ".join(f["path"] for f in doc["fields"])}')
    if problems:
        print('查出错，没有生成 ops')
        return 1
    if args.check or not args.ops:
        return 0

    # ── 生成 ops ──
    card = args.card
    if not card:
        raise SystemExit('--ops 要同时给 --card 卡名')
    doc_path = str(Path(args.doc).resolve())
    existing_entries, existing_folders = set(), set()
    if args.existing:
        for ln in Path(args.existing).read_text(encoding='utf-8').split('\n'):
            m = re.match(r'^\s*#\d+\s+(?:常驻|触发|停用)\s+排序\s+\d+\s+\d+ 字\s+\d+ 键\s+(.*)$', ln)
            if m:
                existing_entries.add(m.group(1).strip())
            m = re.match(r'^\s*▸\s*#\d+\s+文件夹\s+排序\s+\d+\s+(.*?)（\d+ 条）\s*$', ln)
            if m:
                existing_folders.add(m.group(1).strip())
    ops = []
    for f in doc['folders']:
        if f['name'] not in existing_folders:
            op = {'op': 'folder.create', 'comment': f['name']}
            if f['order'] is not None:
                op['insertorder'] = f['order']
            ops.append(op)
    for f in doc['folders']:
        for e in f['entries']:
            ref = {'file': doc_path, 'under': e['heading']}
            # 「伊卡洛斯（ikaros）」照全称找；「笑斌（user）」这种全称对不上时，拿括号前面的名字再找一次
            known = e['name'] in existing_entries or (e['name'] == e['heading'] and e['heading'].split('（')[0] in existing_entries)
            if args.existing and known:
                target = e['name'] if e['name'] in existing_entries else e['heading'].split('（')[0]
                ops.append({'op': 'entry.set-content', 'entry': target, **ref})
                if e['keys']:
                    ops.append({'op': 'entry.meta', 'entry': target, 'set': {'key': e['keys']}})
            else:
                op = {'op': 'entry.add', 'comment': e['name'], 'folder': f['name'], **ref}
                if e['keys']:
                    op['key'] = e['keys']
                else:
                    op['alwaysActive'] = True
                if e['order'] is not None:
                    op['insertorder'] = e['order']
                ops.append(op)
    if not args.existing:
        for fld in doc['fields']:
            if fld['path'] in ('persona', 'customscript'):
                continue
            ops.append({'op': 'field.set', 'path': fld['path'], 'file': doc_path, 'under': fld['heading']})
    note = args.note or f'{card}：按 {Path(args.doc).name} 改'
    Path(args.ops).write_text(json.dumps({'card': card, 'note': note, 'ops': ops}, ensure_ascii=False, indent=1), encoding='utf-8')
    kinds = {}
    for op in ops:
        kinds[op['op']] = kinds.get(op['op'], 0) + 1
    print(f'ops {len(ops)} 条 {json.dumps(kinds)} → {args.ops}')
    if args.spec:
        by_path = {fld['path']: fld for fld in doc['fields']}
        card_fields = {
            'name': card,
            # 世界书扫描范围和预算，照主卡和「天降之物」用的数；不合适就改
            'loreSettings': {'tokenBudget': 40000, 'scanDepth': 10, 'recursiveScanning': False, 'fullWordMatching': False},
        }
        if 'customscript' in by_path:
            card_fields['customscript'] = json.loads(by_path['customscript']['text'])
        spec = {'note': note, 'card': card_fields, 'ops': ops}
        if args.persona_reuse:
            spec['persona'] = {'name': args.persona_reuse, 'reuse': True}
        elif 'persona' in by_path:
            spec['persona'] = {'name': '', 'note': '', 'prompt': {'file': doc_path, 'under': by_path['persona']['heading']}}
        Path(args.spec).write_text(json.dumps(spec, ensure_ascii=False, indent=1), encoding='utf-8')
        print(f'规格骨架 → {args.spec}（creator、tags、需要的话 characterVersion、creation_date 这些要自己补）')
    return 0


if __name__ == '__main__':
    sys.exit(main())
