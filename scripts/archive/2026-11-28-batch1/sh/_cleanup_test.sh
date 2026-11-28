#!/bin/bash
set -e
cd /opt/light-erp-green

echo "=== 登录 ==="
curl -s -X POST http://127.0.0.1:3002/api/auth/login \
  -H 'Content-Type: application/json' \
  -d '{"username":"admin","password":"admin123"}' > /tmp/login.json 2>&1
cat /tmp/login.json
TOKEN=$(python3 -c "import json; print(json.load(open('/tmp/login.json'))['token'])")
echo "TOKEN_LEN=${#TOKEN}"

echo ""
echo "=== 查找测试导入行 ==="
curl -s -H "Authorization: Bearer $TOKEN" "http://127.0.0.1:3002/api/transfer-notes?status=pending" > /tmp/list.json
python3 <<'PYEOF'
import json
d = json.load(open('/tmp/list.json'))
targets = [r for r in d['data'] if r.get('out_no') == 'OUT20261126001' and r.get('in_no') == 'IN20261126001']
print(f"Found {len(targets)} test rows to delete")
for t in targets:
    print(f"  transfer_id={t['transfer_id']}")
with open('/tmp/tids.txt','w') as f:
    for t in targets:
        f.write(str(t['transfer_id']) + '\n')
PYEOF

echo ""
echo "=== 删除 ==="
while IFS= read -r tid; do
  [ -z "$tid" ] && continue
  echo "DELETE transfer_id=$tid"
  curl -s -X DELETE -H "Authorization: Bearer $TOKEN" "http://127.0.0.1:3002/api/transfer-notes/$tid"
  echo ""
done < /tmp/tids.txt

echo "=== 清理后 transfer_notes 计数 ==="
curl -s http://127.0.0.1:3002/api/health > /tmp/h.json
python3 -c "import json; d=json.load(open('/tmp/h.json')); print('transfer_notes:', d.get('counts',{}).get('transfer_notes',0))"
