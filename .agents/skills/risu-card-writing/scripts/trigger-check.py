#!/usr/bin/env python3
"""触发词试读：拿普通聊天句试每条触发条目会不会进，和期望对不上就报。

匹配规则照 RisuAI 源码（src/ts/process/lorebook.svelte.ts 的 searchMatch）：
    聊天文字和触发词都转小写、去掉半角空格，再看是不是子串；<Thoughts> 里的文字不算；一条命中就进。
所以「长着 翅膀」也命中「长着翅膀」；「不会长时间停留」会命中「会长」这种短词。

触发词从定稿正文的「触发词：」行读，或者从 ops 文件读（entry.add 的 key、entry.meta 的 set.key）。

样例文件一行一句，期望用「=>」写在后面（条目名用逗号隔开；不该命中任何条目就写「=> 无」）：
    我想去找智树聊聊。 => 桜井智树（tomoki）
    我不会长时间停留，明天就走。 => 无
    河边有人在钓鱼。                       ← 没写期望的只显示命中，不判对错

用法（在 WSL 里跑；输出落文件再读）：
    trigger-check.py --doc 定稿.md 样例.txt
    trigger-check.py --ops 改卡.json 样例.txt
有对不上的退出码 1。
"""
import argparse
import json
import re
import sys
from pathlib import Path

THOUGHTS = re.compile(r'<(/?)(Thoughts|think|thinking)\b[^>]*>', re.I)


def norm(s: str) -> str:
    s = re.sub(r'\{\{(?:\/\/|comment:).+?\}\}', '', s, flags=re.S)
    return s.lower().replace(' ', '')


def scan_text(msg: str) -> str:
    """照 RisuAI 的 getLorebookScanText：去掉 <Thoughts> 块，断开处换行，免得前后拼出新词。"""
    parts, depth, cursor = [], 0, 0
    for m in THOUGHTS.finditer(msg):
        end = m.end()
        if not m.group(1):
            if depth == 0:
                parts.append(msg[cursor:m.start()])
            if re.search(r'/\s*>$', m.group(0)):
                if depth == 0:
                    cursor = end
            else:
                depth += 1
        elif depth > 0:
            depth -= 1
            if depth == 0:
                cursor = end
    if depth == 0:
        parts.append(msg[cursor:])
    return '\n'.join(parts)


def from_keys(raw) -> list:
    if raw is None:
        return []
    items = raw if isinstance(raw, list) else str(raw).split(',')
    return [str(k).strip() for k in items if str(k).strip()]


def entries_from_doc(path: Path) -> list:
    """定稿正文 → [(条目名, 触发词)]；只看代码块外面的「#### 条目」和它后面的「触发词：」行。"""
    out, heading, in_fence = [], None, False
    for ln in path.read_text(encoding='utf-8').split('\n'):
        if in_fence:
            in_fence = not ln.strip().startswith('```')
            continue
        if ln.strip().startswith('```'):
            in_fence = True
        elif ln.startswith('#### '):
            heading = ln[5:].strip()
        elif heading and ln.startswith('触发词：'):
            out.append((heading, [k.strip() for k in re.split(r'[,，]', ln[4:]) if k.strip()]))
            heading = None
        elif heading and ln.startswith('##'):
            heading = None
    return out


def entries_from_ops(path: Path) -> list:
    spec = json.loads(path.read_text(encoding='utf-8'))
    out, index = [], {}
    for op in (spec.get('ops') if isinstance(spec, dict) else spec):
        if op.get('op') == 'entry.add':
            if not op.get('alwaysActive') and op.get('key'):
                index[op['comment']] = len(out)
                out.append((op['comment'], from_keys(op.get('key'))))
        elif op.get('op') == 'entry.meta':
            keys = from_keys((op.get('set') or {}).get('key'))
            if keys:
                name = op['entry']
                if name in index:
                    out[index[name]] = (name, keys)
                else:
                    index[name] = len(out)
                    out.append((name, keys))
    return out


def main() -> int:
    ap = argparse.ArgumentParser(description='触发词试读：样例句 → 哪些条目会进')
    ap.add_argument('--doc', help='定稿正文')
    ap.add_argument('--ops', help='ops 文件（build-ops.py 生成的）')
    ap.add_argument('samples', help='样例文件：一行一句，「=>」后面写期望')
    args = ap.parse_args()
    sys.stdout.reconfigure(encoding='utf-8')
    if bool(args.doc) == bool(args.ops):
        raise SystemExit('--doc 和 --ops 二选一')
    entries = entries_from_doc(Path(args.doc)) if args.doc else entries_from_ops(Path(args.ops))
    if not entries:
        raise SystemExit('没读到带触发词的条目')

    all_keys = [(k, name) for name, keys in entries for k in keys]
    print(f'触发条目 {len(entries)} 条，触发词 {len(all_keys)} 个')
    single = sorted(k for k, _ in all_keys if len(k) == 1)
    if single:
        print(f'! 单字触发词：{"、".join(single)}（几乎什么句子都会带，确认是有意的）')
    owners = {}
    for k, name in all_keys:
        owners.setdefault(k, set()).add(name)
    for k, names in owners.items():
        if len(names) > 1:
            print(f'! 「{k}」同时挂在：{"、".join(sorted(names))}——提到就都进')
    for k, name in all_keys:
        bigger = sorted({k2 for k2, _ in all_keys if k2 != k and k in k2})
        if bigger:
            print(f'· 「{k}」（{name}）被 {"、".join(bigger)} 包含：命中那些词时这条也会进')

    bad, hit_count = 0, {name: 0 for name, _ in entries}
    for ln in Path(args.samples).read_text(encoding='utf-8').split('\n'):
        if not ln.strip() or ln.lstrip().startswith('#'):
            continue
        sentence, _, expect_raw = ln.partition('=>')
        has_expect = bool(_)
        expected = {x.strip() for x in re.split(r'[,，]', expect_raw) if x.strip() and x.strip() not in ('无', '-', '0')}
        text = norm(scan_text(sentence.strip()))
        hits = {name for name, keys in entries if any(norm(k) and norm(k) in text for k in keys)}
        for name in hits:
            hit_count[name] += 1
        mark = '✓' if not has_expect or hits == expected else '×'
        bad += mark == '×'
        shown = '、'.join(sorted(hits)) or '（无）'
        tail = f'   期望：{"、".join(sorted(expected)) or "无"}' if mark == '×' else ''
        print(f'{mark} {sentence.strip()}\n    → {shown}{tail}')
    print(f'样例里对不上的：{bad} 句')
    quiet = [name for name, keys in entries if hit_count[name] == 0]
    if quiet:
        print('! 这些触发条目没有一句样例命中，补两句试它：' + '、'.join(quiet))
    return 1 if bad else 0


if __name__ == '__main__':
    sys.exit(main())
