const fs = require('fs');
let s = fs.readFileSync('public/js/sima-jd.js', 'utf8');

// 在 openGoodsDialog 里加 try/catch，把所有步骤的 console.log 加上
const oldOpen = `  async function openGoodsDialog() {
    await loadGoods();
    let dlg = document.getElementById('simaGoodsDlg');
    if (!dlg) {
      const html = goodsDialogHtml();
      $body().insertAdjacentHTML('beforeend', html);
      dlg = document.getElementById('simaGoodsDlg');
      bindGoodsDialog(dlg);
    }
    renderGoodsDialog();
  }`;

const newOpen = `  async function openGoodsDialog() {
    console.log('[sima] openGoodsDialog START');
    try {
      await loadGoods();
      console.log('[sima] loadGoods done, goodsList.length=', goodsList.length);
      let dlg = document.getElementById('simaGoodsDlg');
      console.log('[sima] existing dlg:', !!dlg);
      if (!dlg) {
        const html = goodsDialogHtml();
        console.log('[sima] html len:', html.length, 'has st-mdl-overlay:', html.includes('st-mdl-overlay'));
        $body().insertAdjacentHTML('beforeend', html);
        console.log('[sima] insertAdjacentHTML done');
        dlg = document.getElementById('simaGoodsDlg');
        console.log('[sima] dlg after insert:', !!dlg);
        if (!dlg) { console.error('[sima] ❌ insert 后 getElementById 找不到 simaGoodsDlg！'); return; }
        bindGoodsDialog(dlg);
        console.log('[sima] bindGoodsDialog done');
      }
      renderGoodsDialog();
      console.log('[sima] renderGoodsDialog done — 弹窗应该显示了');
    } catch (e) {
      console.error('[sima] ❌ openGoodsDialog 内部异常:', e.message, e.stack);
    }
  }`;

if (!s.includes(oldOpen)) {
  console.log('❌ old openGoodsDialog 模板没找到！');
  console.log('搜索...');
  const idx = s.indexOf('async function openGoodsDialog');
  console.log('idx:', idx);
  if (idx !== -1) console.log(JSON.stringify(s.substring(idx, idx + 500)));
  process.exit(1);
}

s = s.replace(oldOpen, newOpen);
fs.writeFileSync('public/js/sima-jd.js', s, 'utf8');
console.log('✅ openGoodsDialog 加了诊断日志');

// 同样给 showArchives 加
const oldArch = `  async function showArchives() {
    let dlg = document.getElementById('simaArcDlg');
    if (!dlg) {
      const html = await buildArchivesHtml();
      $body().insertAdjacentHTML('beforeend', html);
      const dlg = document.getElementById('simaArcDlg');`;

// showArchives 的老版本（先不检查）
console.log('size after:', s.length);
