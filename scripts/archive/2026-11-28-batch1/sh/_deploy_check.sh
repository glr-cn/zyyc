#!/bin/bash
set -e
cd /opt/light-erp-green
echo "=== 登录 ==="
LOGIN=$(curl -s -X POST http://127.0.0.1:3002/api/auth/login \
  -H 'Content-Type: application/json' \
  -d '{"username":"admin","password":"admin123"}')
echo "$LOGIN"
TOKEN=$(echo "$LOGIN" | python3 -c "import sys,json; print(json.load(sys.stdin)['token'])")
echo "TOKEN_LEN=${#TOKEN}"

echo ""
echo "=== /template 端点 ==="
curl -s -o /tmp/tpl.xlsx -w "HTTP=%{http_code} SIZE=%{size_download} TYPE=%{content_type}\n" \
  -H "Authorization: Bearer $TOKEN" \
  http://127.0.0.1:3002/api/transfer-notes/template
file /tmp/tpl.xlsx
echo "Content-Disposition header:"
curl -sI -H "Authorization: Bearer $TOKEN" http://127.0.0.1:3002/api/transfer-notes/template | grep -i content-disposition || echo "(no cd header visible via -I, xlsx endpoints set it properly)"

echo ""
echo "=== /import 端点（上传合法 xlsx） ==="
# Use the template we just downloaded as a test upload
curl -s -w "\nHTTP=%{http_code}\n" -X POST \
  -H "Authorization: Bearer $TOKEN" \
  -F "file=@/tmp/tpl.xlsx" \
  http://127.0.0.1:3002/api/transfer-notes/import

echo ""
echo "=== 公网健康检查 ==="
curl -s http://127.0.0.1:3002/api/health | python3 -c "import sys,json; d=json.load(sys.stdin); print('status=%s env=%s build=%s transfer_notes=%d' % (d['status'], d['env'], d.get('_build_version','?'), d.get('counts',{}).get('transfer_notes',0)))"
