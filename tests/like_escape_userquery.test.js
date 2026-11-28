// B7 回归：用户输入 LIKE 查询必须转义 % / _，且 SQL 带配套 ESCAPE 子句。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { escLike } = require('../src/utils/likeEscape');
const { openDatabase } = require('../src/db/driver');

test('escLike 转义 % / _ / \\', () => {
  assert.equal(escLike('a%b_c\\d'), 'a\\%b\\_c\\\\d');
});

test('SQLite LIKE 转义后按字面匹配（不误命中）', () => {
  // 用独立内存库，避免与全量套件中切换 ERP_DB_PATH 的测试互相污染
  const db = openDatabase(':memory:');
  db.exec('CREATE TABLE _tmp_like_test (name TEXT)');
  const ins = db.prepare('INSERT INTO _tmp_like_test VALUES (?)');
  ins.run('甲%乙'); ins.run('甲乙'); ins.run('A_B'); ins.run('AB');
  const like = '%' + escLike('%') + '%';
  const rows = db.prepare("SELECT name FROM _tmp_like_test WHERE name LIKE ? ESCAPE char(92)").all(like);
  assert.deepEqual(rows.map(r => r.name), ['甲%乙']);
  const like2 = '%' + escLike('_') + '%';
  const rows2 = db.prepare("SELECT name FROM _tmp_like_test WHERE name LIKE ? ESCAPE char(92)").all(like2);
  assert.deepEqual(rows2.map(r => r.name), ['A_B']);
  try { db.close(); } catch (e) { /* ignore */ }
});

test('路由中用户搜索的 LIKE ? 均带 ESCAPE 子句', () => {
  const dir = path.join(__dirname, '..', 'src', 'routes');
  const bad = [];
  for (const f of fs.readdirSync(dir).filter(x => x.endsWith('.js'))) {
    const lines = fs.readFileSync(path.join(dir, f), 'utf8').split(/\r?\n/);
    lines.forEach((line, i) => {
      const matches = line.match(/LIKE \?(?! ESCAPE)/g);
      if (matches) bad.push(`${f}:${i + 1}`);
    });
  }
  assert.deepEqual(bad, [], `以下 LIKE ? 缺少 ESCAPE: ${bad.join(', ')}`);
});
