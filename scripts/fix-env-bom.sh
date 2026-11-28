#!/usr/bin/env bash
# ============================================================================
#  修复环境文件的 UTF-8 BOM（2026-11-28 事故固化脚本）
#  ----------------------------------------------------------------------------
#  事故背景：
#    线上 /etc/light-erp.env 首行以 UTF-8 BOM（字节 EF BB BF）开头，
#    systemd 把首行解析成变量名 "\xEF\xBB\xBFNODE_ENV"，不是合法变量名 → 静默丢弃。
#    结果：NODE_ENV=production 从未生效，所有「生产环境强制校验」形同虚设
#    （包括 JWT 弱密钥拦截）。而第 2 行起的 ERP_LOCAL_DEV=0 等正常生效。
#
#  本脚本只做一件事：移除文件开头的 3 字节 BOM，其余内容一字节不动。
#  安全保证：
#    · 默认 dry-run，只报告是否含 BOM，不写入；
#    · --apply 时才修改，且修改前自动备份为 <文件>.bak-<时间戳>；
#    · 修改后再次校验：除 BOM 外内容必须完全一致（用 md5 比对正文）。
#
#  用法：
#    sudo bash scripts/fix-env-bom.sh /etc/light-erp.env            # 预览
#    sudo bash scripts/fix-env-bom.sh /etc/light-erp.env --apply    # 实际修复
# ============================================================================
set -u

FILE="${1:-/etc/light-erp.env}"
MODE="${2:-}"

if [ ! -f "$FILE" ]; then
  echo "❌ 文件不存在：$FILE"
  exit 1
fi

# 读取前 3 字节的十六进制
HEAD_HEX=$(head -c 3 "$FILE" | od -An -tx1 | tr -d ' \n')
echo "检查文件：$FILE"
echo "前 3 字节：$HEAD_HEX"

if [ "$HEAD_HEX" != "efbbbf" ]; then
  echo "✅ 未检测到 UTF-8 BOM，无需修复。"
  exit 0
fi

echo "⚠️  检测到 UTF-8 BOM（efbbbf），会导致首行的 NODE_ENV=production 被 systemd 丢弃。"
echo "    受影响行：$(head -1 "$FILE" | sed -E 's/=(.*)$/=<值已隐藏>/')"

if [ "$MODE" != "--apply" ]; then
  echo ""
  echo "当前为 dry-run（预览模式），未做任何修改。"
  echo "确认无误后执行：sudo bash $0 $FILE --apply"
  exit 0
fi

STAMP=$(date +%Y%m%d-%H%M%S)
BACKUP="${FILE}.bak-${STAMP}"
cp -p "$FILE" "$BACKUP" || { echo "❌ 备份失败，已中止（未修改原文件）"; exit 1; }
echo "已备份 -> $BACKUP"

# 去掉开头 3 字节 BOM 写入临时文件，再原子替换
TMP=$(mktemp)
tail -c +4 "$FILE" > "$TMP" || { echo "❌ 写入临时文件失败"; rm -f "$TMP"; exit 1; }

# 校验：新文件内容必须等于原文件去掉前 3 字节（逐字节一致）
ORIG_BODY_MD5=$(tail -c +4 "$FILE" | md5sum | awk '{print $1}')
NEW_BODY_MD5=$(md5sum "$TMP" | awk '{print $1}')
if [ "$ORIG_BODY_MD5" != "$NEW_BODY_MD5" ]; then
  echo "❌ 内容校验失败（正文哈希不一致），已中止，原文件未改动"
  rm -f "$TMP"
  exit 1
fi

cat "$TMP" > "$FILE" && chmod --reference="$BACKUP" "$FILE" 2>/dev/null || true
rm -f "$TMP"

NEW_HEAD=$(head -c 3 "$FILE" | od -An -tx1 | tr -d ' \n')
echo "修复后前 3 字节：$NEW_HEAD"
if [ "$NEW_HEAD" = "efbbbf" ]; then
  echo "❌ 修复失败（BOM 仍存在），请用备份恢复：cp -p $BACKUP $FILE"
  exit 1
fi

echo "✅ 修复完成。请确认首行现在是：$(head -1 "$FILE" | sed -E 's/=(.*)$/=<值已隐藏>/')"
echo "   随后重启服务使 NODE_ENV 生效：systemctl restart light-erp@<槽位>"
echo "   回滚：cp -p $BACKUP $FILE"
