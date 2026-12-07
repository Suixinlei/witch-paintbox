#!/usr/bin/env python3
"""把分头写的条目稿并进定稿正文：一篇稿就是一个文档片段，第一行是「#### 条目名」，后面照定稿正文的写法写
（触发词行＋代码块）。自己写、subagent 写的稿都走这里，不为一轮改动另写合并脚本。

    片段目录/空美学園.md：
        #### 空美学園

        触发词：空美学园, 学校, 大学

        ```text
        @@reverse_depth 4
        ## 空美学園
        …
        ```

用法（在 WSL 里跑）：merge-sections.py 定稿.md 片段目录/ [--apply]
默认演练：报告每篇稿换掉文档里的哪一节、多少字；--apply 才写回文档。
文档里没有同名小节的稿不动（新条目先手动贴到该在的文件夹后面，之后再用这个脚本改）。
"""
import re
import sys
from pathlib import Path

MAX_CHARS = 4000


def headings(lines: list) -> list:
    """代码块外面的标题：[(行号, 级别, 标题文字)]"""
    out, in_fence = [], False
    for i, ln in enumerate(lines):
        if ln.strip().startswith('```'):
            in_fence = not in_fence
        elif not in_fence:
            m = re.match(r'^(#{2,4}) (.+)$', ln)
            if m:
                out.append((i, len(m.group(1)), m.group(2).strip()))
    return out


def main() -> int:
    if len(sys.argv) < 3 or sys.argv[1] in ('-h', '--help'):
        print(__doc__)
        return 0 if len(sys.argv) >= 2 else 1
    doc_path, frag_dir = Path(sys.argv[1]), Path(sys.argv[2])
    apply = '--apply' in sys.argv[3:]
    sys.stdout.reconfigure(encoding='utf-8')
    lines = doc_path.read_text(encoding='utf-8').split('\n')
    eol_is_crlf = '\r\n' in doc_path.read_bytes().decode('utf-8')
    heads = headings(lines)
    edits, bad = [], 0
    for frag in sorted(frag_dir.glob('*.md')):
        text = frag.read_text(encoding='utf-8').strip('\n')
        flines = text.split('\n')
        first = flines[0] if flines else ''
        if not first.startswith('#### '):
            print(f'× {frag.name}：第一行要是「#### 条目名」，现在是 {first[:30]!r}')
            bad += 1
            continue
        level = 4
        hits = [h for h in heads if h[1] == level and h[2] == first[5:].strip()]
        if not hits:
            print(f'· {frag.name}：文档里没有「{first[5:]}」这一节，没动（新条目先手动贴进文档）')
            continue
        if len(hits) > 1:
            print(f'× {frag.name}：文档里「{first[5:]}」有 {len(hits)} 节，先处理重名')
            bad += 1
            continue
        body = '\n'.join(flines[1:]).strip('\n')
        blocks = body.count('```')
        if blocks != 2:
            print(f'× {frag.name}：标题下面应当恰好一个代码块，现在数到 {blocks} 个 ```')
            bad += 1
            continue
        inner = body.split('```')[1]                       # 'text\n正文…'：去掉开头的语言标记
        inner = (inner.split('\n', 1)[1] if '\n' in inner else '').strip('\n')
        n = len(inner)
        if n > MAX_CHARS:
            print(f'× {frag.name}：{n} 字，超过 {MAX_CHARS}')
            bad += 1
            continue
        start = hits[0][0]
        ends = [h[0] for h in heads if h[0] > start and h[1] <= level]
        end = ends[0] if ends else len(lines)
        edits.append((start, end, text))
        print(f'✓ {frag.name} → 换掉第 {start + 1} 行起的「{first[5:]}」一节（原 {end - start} 行），正文 {n} 字'
              + ('，贴近上限' if n > MAX_CHARS - 100 else ''))
    if bad:
        print(f'{bad} 篇稿有问题，文档没动')
        return 1
    if not edits:
        print('没有要换的')
        return 0
    for start, end, text in sorted(edits, reverse=True):
        new = text.split('\n')
        if end < len(lines):
            new.append('')                              # 节和节之间空一行
        elif lines and lines[-1] == '':
            new.append('')                              # 换的是文档最后一节，保留文件末尾的换行
        lines[start:end] = new
    out = '\n'.join(lines)
    if eol_is_crlf:
        out = out.replace('\n', '\r\n')
    if not apply:
        print(f'（演练，没改文档；加 --apply 换进 {len(edits)} 篇）')
        return 0
    with doc_path.open('w', encoding='utf-8', newline='') as f:
        f.write(out)
    print(f'已换进 {len(edits)} 篇：{doc_path}')
    return 0


if __name__ == '__main__':
    sys.exit(main())
