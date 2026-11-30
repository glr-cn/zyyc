// 面单异常「纯表格无感录入」回归：
//  · 无「+ 新增一行」按钮 / 无「暂无数据」提示；底部固定空白网格行
//  · Enter→下一行同列、Tab→右邻单元格
//  · 粘贴超出自动追加空白行；非本角色列灰色只读、不接受粘贴
//  · 空白行填完（有单号）即保存并转为正式数据行
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const src = fs.readFileSync(path.join(__dirname, '..', 'public/js/waybill-exception.js'), 'utf8');

test('彻底删除 "+ 新增一行" 按钮与 "暂无数据" 提示', () => {
  assert.ok(!src.includes('weAddRow'), '无 weAddRow 按钮 id');
  assert.ok(!src.includes('＋ 新增一行'), '无新增一行文案');
  assert.ok(!src.includes('新增一行'), '无任何新增一行残留');
  assert.ok(!src.includes('暂无数据'), '无「暂无数据」提示文案');
  assert.ok(!src.includes('ENTRY_HINT'), '无录入提示条');
});

test('固定空白网格：默认 10~20 行，连续衔接在正式数据下方', () => {
  assert.match(src, /const BLANK_ROWS = (1[0-9]|20);/, '空白行数在 10~20 之间');
  assert.match(src, /let drafts = \[\{\}\];/, '空白网格数组，初始 1 行');
  assert.match(src, /function ensureBlankRows\(n\)[\s\S]{0,120}while \(drafts\.length < n\) drafts\.push\(\{\}\)/, '不足时自动补足');
  assert.match(src, /const body = bodyRows \+ blankRows;/, '正式行与空白行连续衔接');
  assert.match(src, /drafts\.map\(\(d, i\) => renderRow\(d, true, i\)\)/, '逐行渲染空白网格');
});

test('Enter→下一行同列；Tab→右邻；保存后重定位焦点', () => {
  assert.match(src, /function nextRowSameCol\(cellId, key\)/, '下一行同列函数存在');
  assert.match(src, /ev\.key === 'Enter'[\s\S]{0,260}navAfter = nextRowSameCol/, 'Enter 键绑定下一行同列');
  assert.match(src, /ev\.key === 'Tab'[\s\S]{0,200}navAfter = nextColSameRow/, 'Tab 键绑定右邻列');
  assert.match(src, /ev\.shiftKey \? -1 : 1/, 'Shift+Tab 反向');
  assert.match(src, /if \(navAfter\) \{ focusCell\(navAfter\.id, navAfter\.key\); navAfter = null; \}/, '保存完成后把焦点移到目标格');
  assert.match(src, /ensureBlankRows\(target \+ 1\)/, 'Enter 到最后一行时自动追加空白行');
});

test('粘贴：多行超出自动追加空白行承接', () => {
  assert.match(src, /if \(startDraftIdx >= 0\) ensureBlankRows\(startDraftIdx \+ matrix\.length \+ 1\)/, '粘贴到空白网格时按粘贴行数自动追加');
  assert.match(src, /text\.indexOf\('\\t'\) >= 0 \|\| text\.indexOf\('\\n'\) >= 0/, 'TSV 多行多列识别');
  assert.match(src, /await pasteMatrix\(text\)/, '多行走批量粘贴');
});

test('只读列严格隔离：灰色样式 + 点击不进入编辑 + 粘贴被守卫拒绝', () => {
  assert.match(src, /roStyle = ed \? '' : 'background:#f5f5f5;color:#b0b0b0;cursor:not-allowed;'/,
    '非本角色列灰色只读');
  assert.match(src, /if \(!editable\(selCell\.key\)\) \{ toast\('该字段当前角色只读，无法粘贴'/,
    '粘贴起点为只读列直接拦截');
  assert.match(src, /if \(!editable\(col\.key\)\) continue; \/\/ 非本角色字段忽略/,
    '粘贴矩阵中非本角色列跳过，绝不落值');
  assert.match(src, /if \(editable\(key\) && !cell\.querySelector\('input,select'\)\) startEdit\(cell\)/,
    '点击只读列不进入编辑态');
});

test('空白行录入后即刻转正式数据行（有单号即幂等保存并刷新）', () => {
  assert.match(src, /if \(d\.waybill_no && d\.waybill_no\.trim\(\)\) await saveDraft\(idx\)/,
    '填入快递单号立即触发保存');
  assert.match(src, /drafts\[idx\] = \{\};/, '保存后该网格槽位就地清空');
  assert.match(src, /await loadData\(\);[\s\S]{0,120}toast\(r\.created/, '保存后刷新列表，新行出现在正式数据区');
});
