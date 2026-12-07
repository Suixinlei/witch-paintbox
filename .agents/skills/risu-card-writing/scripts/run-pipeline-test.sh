#!/usr/bin/env bash
# 在 RisuAI 的真实解析管线上跑一份世界书测试：把测试文件拷进 risu 仓库（路径按它的相对引用写死），
# 只跑这一个文件，跑完把拷贝删掉（risu 仓库里不留文件）。在 WSL 里跑。
#   bash run-pipeline-test.sh <测试文件.ts>      例：bash run-pipeline-test.sh ../assets/lore-pipeline.test.ts
# 输出落到调用方给的第二参数（可选，默认打印；中文直接打印会乱码，建议落文件再读）
export PATH="$HOME/.local/bin:$PATH"
SRC="$1"
OUT="${2:-/dev/stdout}"
RISU=/mnt/d/Projects/risu
TEST="$RISU/src/ts/parser/tests/cbs/tmpCardWriting.test.ts"
[ -f "$SRC" ] || { echo "找不到测试文件：$SRC"; exit 2; }
if [ -e "$TEST" ]; then
  echo "risu 仓库里已经有 $TEST，先处理掉它再跑（别的会话在跑测试？）"
  exit 3
fi
cp "$SRC" "$TEST" || exit 4
cd "$RISU" || exit 5
{
  node_modules/.bin/vitest run src/ts/parser/tests/cbs/tmpCardWriting.test.ts
  echo "vitest exit=$?"
} > "$OUT" 2>&1
rm -f "$TEST"
[ -e "$TEST" ] && echo "⚠ 临时测试文件没删掉：$TEST" >> "$OUT"
grep -a "Tests \|Test Files \|vitest exit" "$OUT" | LC_ALL=C tr -cd '\11\12\15\40-\176'
