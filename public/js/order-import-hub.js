// ============================================================================
// 订单导入（独立模块）· oih_import
// ----------------------------------------------------------------------------
// 数据与其他业务完全隔离：所有数据来自 /api/order-import-hub/*。
// 三个 Tab：导入 / 查询 / 地区分析。地区分析中的【各地区累计分布】
// 严格复用原 orders-module.js 的双栏进度条布局与 CSS（.od-region-*）。
// ============================================================================
(function () {
  const API = window.API;
  const PAGES = (window.ERP_PAGES = window.ERP_PAGES || {});
  const BTN_PRIMARY = 'background:#409eff;color:#fff;border:none;border-radius:4px;padding:8px 20px;font-size:14px;cursor:pointer;';
  const BTN_GHOST = 'background:#fff;color:#409eff;border:1px solid #409eff;border-radius:4px;padding:7px 16px;font-size:14px;cursor:pointer;';
  const CARD_CSS = 'background:#fff;border-radius:8px;padding:18px;margin-bottom:16px;box-shadow:0 1px 3px rgba(0,0,0,.06);';
  const API_BASE = '/order-import-hub';

  // ★ C层：委托 core.js 的 ERP.esc（单一来源），保留等价 fallback
  function esc(s) {
    if (typeof window !== 'undefined' && window.ERP && window.ERP.esc) return window.ERP.esc(s);
    return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }
  function toast(msg, type) {
    if (window.ERP && ERP.toast) ERP.toast(msg, type || 'info');
    else alert(msg);
  }

  // ★ 高危删除/清空：统一口令弹窗（委托 core.js 的 ERP.promptPassword）。
  //   返回用户输入的口令字符串；取消返回 falsy。后端会再次强校验。
  function askOpPwd(title) {
    if (window.ERP && ERP.promptPassword) return ERP.promptPassword(title);
    return Promise.resolve(prompt('请输入确认口令：') || '');
  }

  // --------------------------------------------------------------------------
  // 导入异常明细弹窗（跳过/失败行）：可筛选、查看原始行、下载 Excel
  // --------------------------------------------------------------------------
  function openRejectsModal(batchId) {
    const old = document.getElementById('__oihRejectsModal');
    if (old) old.remove();
    const TYPE_LABEL = { duplicate: '重复跳过', filtered: '条件过滤', empty: '空数据失败', write_error: '写入失败' };
    const TYPE_COLOR = { duplicate: '#e6a23c', filtered: '#909399', empty: '#f56c6c', write_error: '#c0c4cc' };
    const mask = document.createElement('div');
    mask.id = '__oihRejectsModal';
    mask.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,.45);z-index:2147483000;display:flex;align-items:center;justify-content:center;padding:24px;';
    mask.innerHTML = `
      <div style="background:#fff;border-radius:10px;width:min(1100px,96vw);max-height:88vh;display:flex;flex-direction:column;box-shadow:0 8px 32px rgba(0,0,0,.25);">
        <div style="display:flex;justify-content:space-between;align-items:center;padding:16px 20px;border-bottom:1px solid #ebeef5;">
          <div>
            <h3 style="margin:0;font-size:16px;color:#303133;">⚠️ 未导入数据明细 ${batchId ? `<span style="font-size:13px;color:#909399;font-weight:400;">（批次 #${batchId}）</span>` : '（全部批次）'}</h3>
            <div style="font-size:12px;color:#909399;margin-top:4px;">这些行未被导入，下面列出具体原因与原始数据，可下载后逐行核对</div>
          </div>
          <button id="__oihRejClose" style="background:none;border:none;font-size:22px;color:#909399;cursor:pointer;line-height:1;">×</button>
        </div>
        <div style="padding:12px 20px;border-bottom:1px solid #f0f2f5;display:flex;gap:10px;align-items:center;flex-wrap:wrap;">
          <select id="__oihRejType" style="padding:6px 10px;border:1px solid #dcdfe6;border-radius:4px;font-size:13px;">
            <option value="全部">全部原因</option>
            <option value="filtered">条件过滤</option>
            <option value="duplicate">重复跳过</option>
            <option value="empty">空数据失败</option>
            <option value="write_error">写入失败</option>
          </select>
          <span id="__oihRejSummary" style="font-size:12px;color:#606266;"></span>
          <div style="flex:1;"></div>
          <button id="__oihRejDownload" style="${BTN_GHOST}">⬇ 下载明细 Excel</button>
        </div>
        <div id="__oihRejBody" style="flex:1;overflow:auto;padding:0 20px;"></div>
        <div id="__oihRejPager" style="padding:12px 20px;border-top:1px solid #ebeef5;display:flex;gap:10px;align-items:center;justify-content:flex-end;font-size:13px;color:#606266;"></div>
      </div>`;
    document.body.appendChild(mask);
    const $ = (s) => mask.querySelector(s);
    let page = 1, pageSize = 50, curType = '全部';

    function load() {
      const p = new URLSearchParams({ page, pageSize });
      if (batchId) p.set('batchId', batchId);
      if (curType !== '全部') p.set('type', curType);
      $('#__oihRejBody').innerHTML = '<div style="padding:30px;text-align:center;color:#909399;">⏳ 加载中…</div>';
      API.get(API_BASE + '/rejects?' + p.toString()).then((data) => {
        const summary = (data.summary || []).map((s) => `${TYPE_LABEL[s.reason_type] || s.reason_type}: ${s.c}`).join(' · ') || '无异常';
        $('#__oihRejSummary').textContent = `共 ${data.total.toLocaleString()} 条 ｜ ${summary}`;
        const rows = data.rows || [];
        if (!rows.length) {
          $('#__oihRejBody').innerHTML = '<div style="padding:40px;text-align:center;color:#909399;">✅ 该条件下没有未导入的数据</div>';
          $('#__oihRejPager').innerHTML = '';
          return;
        }
        const body = rows.map((r) => {
          let raw = '';
          try { const o = JSON.parse(r.raw_json || '{}'); raw = Object.entries(o).map(([k, v]) => `${k}: ${v}`).join('\n'); } catch (e) { raw = r.raw_json || ''; }
          return `
            <tr style="border-bottom:1px solid #ebeef5;vertical-align:top;">
              <td style="padding:7px 8px;border:1px solid #ebeef5;white-space:nowrap;">${r.excel_row || '-'}</td>
              <td style="padding:7px 8px;border:1px solid #ebeef5;white-space:nowrap;">${esc(r.platform || '-')}</td>
              <td style="padding:7px 8px;border:1px solid #ebeef5;white-space:nowrap;">${esc(r.sheet_name || '-')}</td>
              <td style="padding:7px 8px;border:1px solid #ebeef5;">
                <span style="display:inline-block;padding:2px 8px;border-radius:3px;background:${TYPE_COLOR[r.reason_type] || '#909399'};color:#fff;font-size:12px;">${TYPE_LABEL[r.reason_type] || r.reason_type}</span>
                <div style="font-size:12px;color:#606266;margin-top:5px;max-width:460px;">${esc(r.reason)}</div>
              </td>
              <td style="padding:7px 8px;border:1px solid #ebeef5;white-space:nowrap;font-family:monospace;font-size:12px;">${esc(r.waybill_no || '-')}</td>
              <td style="padding:7px 8px;border:1px solid #ebeef5;white-space:nowrap;">${esc(r.owner_name || '-')}</td>
              <td style="padding:7px 8px;border:1px solid #ebeef5;">
                <button class="__oihRejRaw" data-raw="${encodeURIComponent(raw)}" style="background:#ecf5ff;color:#409eff;border:1px solid #b3d8ff;border-radius:3px;padding:3px 8px;cursor:pointer;font-size:12px;">查看原行</button>
              </td>
            </tr>`;
        }).join('');
        $('#__oihRejBody').innerHTML = `
          <div style="overflow:auto;border:1px solid #ebeef5;border-radius:6px;margin-top:10px;">
            <table style="width:100%;border-collapse:collapse;font-size:13px;"><thead><tr style="position:sticky;top:0;background:#f5f7fa;z-index:1;">
              <th style="padding:7px 8px;border:1px solid #ebeef5;">Excel行</th><th style="padding:7px 8px;border:1px solid #ebeef5;">平台</th>
              <th style="padding:7px 8px;border:1px solid #ebeef5;">Sheet</th><th style="padding:7px 8px;border:1px solid #ebeef5;">原因</th>
              <th style="padding:7px 8px;border:1px solid #ebeef5;">快递单号</th><th style="padding:7px 8px;border:1px solid #ebeef5;">货主</th>
              <th style="padding:7px 8px;border:1px solid #ebeef5;">原始数据</th>
            </tr></thead><tbody>${body}</tbody></table>
          </div>`;
        mask.querySelectorAll('.__oihRejRaw').forEach((btn) => {
          btn.onclick = () => {
            const raw = decodeURIComponent(btn.dataset.raw || '');
            alert('原始行数据：\n\n' + (raw || '（无数据）'));
          };
        });
        const pages = Math.max(1, Math.ceil(data.total / pageSize));
        $('#__oihRejPager').innerHTML = `
          <span>共 ${data.total.toLocaleString()} 条</span>
          <select id="__oihRejSize" style="padding:4px 6px;border:1px solid #dcdfe6;border-radius:4px;">
            ${[50, 100, 200].map((n) => `<option value="${n}" ${n === pageSize ? 'selected' : ''}>${n} 条/页</option>`).join('')}
          </select>
          <button id="__oihRejPrev" style="padding:4px 12px;border:1px solid #dcdfe6;border-radius:4px;background:#fff;cursor:pointer;" ${page <= 1 ? 'disabled' : ''}>上一页</button>
          <span>第 ${page} / ${pages} 页</span>
          <button id="__oihRejNext" style="padding:4px 12px;border:1px solid #dcdfe6;border-radius:4px;background:#fff;cursor:pointer;" ${page >= pages ? 'disabled' : ''}>下一页</button>`;
        $('#__oihRejSize').onchange = (e) => { pageSize = Number(e.target.value); page = 1; load(); };
        $('#__oihRejPrev').onclick = () => { if (page > 1) { page--; load(); } };
        $('#__oihRejNext').onclick = () => { if (page < pages) { page++; load(); } };
      }).catch((e) => {
        $('#__oihRejBody').innerHTML = `<div style="padding:30px;text-align:center;color:#f56c6c;">❌ 加载失败：${esc(e.message)}</div>`;
      });
    }
    $('#__oihRejType').onchange = (e) => { curType = e.target.value; page = 1; load(); };
    $('#__oihRejClose').onclick = () => mask.remove();
    mask.onclick = (e) => { if (e.target === mask) mask.remove(); };
    $('#__oihRejDownload').onclick = () => {
      const p = new URLSearchParams();
      if (batchId) p.set('batchId', batchId);
      if (curType !== '全部') p.set('type', curType);
      API.download(API_BASE + '/rejects/export' + (p.toString() ? '?' + p.toString() : ''), '导入异常明细.xlsx')
        .catch((e) => toast('下载失败：' + e.message, 'error'));
    };
    load();
  }

  // 与原地区看板完全相同的颜色映射（保留样式）
  const CLASS_COLOR = {
    '大偏远': { bg: '#fef0f0', text: '#f56c6c', border: '#f56c6c', bar: '#f56c6c', label: '🔴 大偏远' },
    '小偏远': { bg: '#fdf6ec', text: '#e6a23c', border: '#e6a23c', bar: '#e6a23c', label: '🟠 小偏远' },
    '正常': { bg: '#f0f9eb', text: '#67c23a', border: '#67c23a', bar: '#409eff', label: '🔵 正常' },
    '其他': { bg: '#f4f4f5', text: '#909399', border: '#909399', bar: '#909399', label: '⚪ 其他' },
  };

  PAGES.oih_import = function (host) {
    host.innerHTML = '';
    host.style.cssText = 'padding:16px;background:#f5f7fa;min-height:100%;box-sizing:border-box;';
    const wrap = document.createElement('div');
    wrap.style.maxWidth = '1400px'; wrap.style.margin = '0 auto';
    wrap.innerHTML = `
      <div style="display:flex;gap:4px;margin-bottom:16px;">
        <button class="oih-tab" data-tab="import"   style="padding:10px 24px;border:none;border-radius:6px 6px 0 0;cursor:pointer;font-size:14px;">📤 数据导入</button>
        <button class="oih-tab" data-tab="query"    style="padding:10px 24px;border:none;border-radius:6px 6px 0 0;cursor:pointer;font-size:14px;">🔎 集成查询</button>
        <button class="oih-tab" data-tab="dashboard" style="padding:10px 24px;border:none;border-radius:6px 6px 0 0;cursor:pointer;font-size:14px;">📊 地区分析</button>
      </div>
      <div>
        <div class="oih-panel" data-panel="import"    style="display:none;"></div>
        <div class="oih-panel" data-panel="query"     style="display:none;"></div>
        <div class="oih-panel" data-panel="dashboard" style="display:none;"></div>
      </div>`;
    host.appendChild(wrap);

    const tabs = wrap.querySelectorAll('.oih-tab');
    const panels = wrap.querySelectorAll('.oih-panel');
    const mounted = {};
    function switchTab(name) {
      tabs.forEach((t) => {
        const on = t.dataset.tab === name;
        t.style.background = on ? '#409eff' : '#e4e7ed';
        t.style.color = on ? '#fff' : '#606266';
        t.style.fontWeight = on ? '600' : '400';
      });
      panels.forEach((p) => { p.style.display = p.dataset.panel === name ? 'block' : 'none'; });
      if (!mounted[name]) {
        const fn = { import: mountImport, query: mountQuery, dashboard: mountDashboard }[name];
        if (fn) { fn(wrap.querySelector(`[data-panel="${name}"]`)); mounted[name] = true; }
      }
    }
    tabs.forEach((t) => { t.onclick = () => switchTab(t.dataset.tab); });
    switchTab('import');
  };

  // =========================================================================
  // Tab 1: 数据导入（多 Sheet 工作簿，自适应分流）
  // =========================================================================
  function mountImport(panel) {
    panel.innerHTML = `
      <div style="${CARD_CSS}">
        <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:10px;margin-bottom:12px;">
          <div>
            <h3 style="margin:0;font-size:16px;color:#303133;">📤 上传订单数据表</h3>
            <div style="font-size:12px;color:#909399;margin-top:4px;">支持一个工作簿多个 Sheet（每个 Sheet 一个平台），自动识别表头并分流；数据仅用于本模块分析，与其他业务数据无关。</div>
          </div>
          <button id="oihClearAll" style="${BTN_GHOST};border-color:#f56c6c;color:#f56c6c;">🗑 清空全部导入数据</button>
        </div>
        <div id="oihDrop" style="border:2px dashed #c0ccda;border-radius:8px;padding:36px;text-align:center;cursor:pointer;background:#fafafa;transition:border-color .15s,background .15s;">
          <div style="font-size:44px;color:#909399;margin-bottom:8px;">📁</div>
          <div style="font-size:15px;color:#606266;">点击选择 Excel 文件，或将文件拖拽到此处</div>
          <div style="font-size:12px;color:#909399;margin-top:6px;">支持 .xlsx / .xls，单文件最大 200MB；大文件请耐心等待</div>
          <input type="file" id="oihFile" accept=".xlsx,.xls" style="display:none;">
        </div>
        <div id="oihImportResult" style="margin-top:14px;"></div>
      </div>
      <div style="${CARD_CSS}">
        <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:12px;">
          <h3 style="margin:0;font-size:16px;color:#303133;">📋 导入批次记录</h3>
          <button id="oihRefreshBatches" style="${BTN_GHOST}">🔄 刷新</button>
        </div>
        <div id="oihBatches" style="overflow:auto;"></div>
        <div style="font-size:12px;color:#909399;margin-top:8px;">每个批次可单独删除；也可一键清空全部数据。删除只影响本模块，不影响系统其他业务数据。</div>
      </div>`;

    const $ = (s) => panel.querySelector(s);
    const fileInput = $('#oihFile');
    const drop = $('#oihDrop');
    drop.onclick = () => fileInput.click();
    drop.ondragover = (e) => { e.preventDefault(); drop.style.borderColor = '#409eff'; drop.style.background = '#f4f8ff'; };
    drop.ondragleave = () => { drop.style.borderColor = '#c0ccda'; drop.style.background = '#fafafa'; };
    drop.ondrop = (e) => {
      e.preventDefault(); drop.style.borderColor = '#c0ccda'; drop.style.background = '#fafafa';
      if (e.dataTransfer.files && e.dataTransfer.files[0]) doUpload(e.dataTransfer.files[0]);
    };
    fileInput.onchange = () => { if (fileInput.files && fileInput.files[0]) doUpload(fileInput.files[0]); };

    const CHUNK_SIZE = 6 * 1024 * 1024;  // 每片 6MB（低于后端 8MB 上限，且远低于网关限制）

    function renderImportResult(r) {
      const result = $('#oihImportResult');
      const sheets = (r.sheets || []).map((s) => `
        <tr>
          <td style="padding:6px 8px;border:1px solid #ebeef5;">${esc(s.sheet)}</td>
          <td style="padding:6px 8px;border:1px solid #ebeef5;">${esc(s.platform)}</td>
          <td style="padding:6px 8px;border:1px solid #ebeef5;text-align:center;">${s.detectedColumns}</td>
          <td style="padding:6px 8px;border:1px solid #ebeef5;text-align:right;">${s.total.toLocaleString()}</td>
          <td style="padding:6px 8px;border:1px solid #ebeef5;text-align:right;color:#67c23a;">${s.inserted.toLocaleString()}</td>
          <td style="padding:6px 8px;border:1px solid #ebeef5;text-align:right;color:#909399;">${(s.filtered || 0).toLocaleString()}</td>
          <td style="padding:6px 8px;border:1px solid #ebeef5;text-align:right;color:#e6a23c;">${s.skipped.toLocaleString()}</td>
          <td style="padding:6px 8px;border:1px solid #ebeef5;text-align:right;color:#f56c6c;">${s.failed.toLocaleString()}</td>
        </tr>`).join('');
      const notImported = (r.skipped || 0) + (r.failed || 0) + (r.filtered || 0);
      result.innerHTML = `
        <div style="padding:12px 16px;background:#f0f9eb;border-left:4px solid #67c23a;border-radius:6px;margin-bottom:12px;">
          ✅ 导入完成：共 <b>${r.total.toLocaleString()}</b> 行，成功 <b style="color:#67c23a;">${r.inserted.toLocaleString()}</b>，
          过滤(不符合统计条件) <b style="color:#909399;">${r.filtered || 0}</b>，
          跳过(重复) <b style="color:#e6a23c;">${r.skipped.toLocaleString()}</b>，失败 <b style="color:#f56c6c;">${r.failed.toLocaleString()}</b>，
          耗时 ${(r.elapsedMs / 1000).toFixed(1)}s
          ${notImported > 0 ? `<div style="margin-top:10px;padding-top:10px;border-top:1px dashed #c0c4cc;">
            ⚠️ 有 ${notImported.toLocaleString()} 行未导入，
            <a href="javascript:;" id="oihViewRejects" style="color:#409eff;font-weight:600;text-decoration:underline;">点击查看未导入原因（可下载明细）</a>
          </div>` : ''}
        </div>
        <div style="overflow:auto;border:1px solid #ebeef5;border-radius:6px;">
        <table style="width:100%;border-collapse:collapse;font-size:13px;"><thead><tr style="background:#f5f7fa;">
          <th style="padding:7px 8px;border:1px solid #ebeef5;">Sheet</th><th style="padding:7px 8px;border:1px solid #ebeef5;">识别平台</th>
          <th style="padding:7px 8px;border:1px solid #ebeef5;">识别字段数</th><th style="padding:7px 8px;border:1px solid #ebeef5;">总行</th>
          <th style="padding:7px 8px;border:1px solid #ebeef5;">成功</th><th style="padding:7px 8px;border:1px solid #ebeef5;">过滤</th>
          <th style="padding:7px 8px;border:1px solid #ebeef5;">跳过</th><th style="padding:7px 8px;border:1px solid #ebeef5;">失败</th>
        </tr></thead><tbody>${sheets}</tbody></table></div>`;
      const viewLink = result.querySelector('#oihViewRejects');
      if (viewLink) viewLink.onclick = () => openRejectsModal(r.batchId);
      loadBatches();
      toast('导入完成：成功 ' + r.inserted + ' 行', 'success');
    }

    function showProgress(pct, text) {
      $('#oihImportResult').innerHTML = `
        <div style="padding:16px 18px;background:#f4f8ff;border-radius:8px;border:1px solid #d9e8ff;">
          <div style="font-size:13px;color:#409eff;margin-bottom:8px;">${text}</div>
          <div style="height:10px;background:#e4ecfa;border-radius:5px;overflow:hidden;">
            <div style="height:100%;width:${pct.toFixed(1)}%;background:linear-gradient(90deg,#409eff,#67c23a);border-radius:5px;transition:width .2s;"></div>
          </div>
          <div style="font-size:12px;color:#909399;margin-top:6px;text-align:right;">${pct.toFixed(0)}%</div>
        </div>`;
    }

    // ★ 流式导入（FaaS 根治方案）：浏览器端解析 Excel → 每 1000 行一批上传 → 服务端小事务写入。
    //   服务端不再整体解析 33MB 文件，单请求内存/时长可控，避免 FaaS 实例被回收导致掉线。
    const ROWS_PER_BATCH = 1000;
    async function uploadStream(file) {
      if (!window.ERP || !ERP.ensureXlsx) throw new Error('Excel 解析组件未就绪，请刷新页面重试');
      showProgress(1, '📖 正在浏览器端解析 Excel（大文件可能需要十几秒，页面不会退出）…');
      const XLSX = await ERP.ensureXlsx();
      if (!XLSX) throw new Error('Excel 解析组件加载失败，请检查网络后刷新重试');
      const data = await new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = (e) => {
          try { resolve(XLSX.read(new Uint8Array(e.target.result), { type: 'array', cellDates: true, dense: true })); }
          catch (err) { reject(err); }
        };
        reader.onerror = () => reject(new Error('读取文件失败'));
        reader.readAsArrayBuffer(file);
      });

      // 逐 Sheet 转二维数组
      const sheets = data.SheetNames.map((name) => {
        const aoa = XLSX.utils.sheet_to_json(data.Sheets[name], { header: 1, defval: '', blankrows: false, raw: true });
        if (!aoa.length) return null;
        return { sheet: name, headers: aoa[0].map((h) => String(h == null ? '' : h)), rows: aoa.slice(1) };
      }).filter((s) => s && s.headers.length && s.rows.length);
      if (!sheets.length) throw new Error('工作簿中没有可导入的数据行（请保留首行表头）');

      const platformOf = (s) => {
        // 复用后端识别：Sheet 名 / 表头特征
        const keys = ['百世', '旺店通', '吉客云', '快麦', '多多打单', '聚水潭', '店管家', '风速'];
        for (const k of keys) if (s.sheet.includes(k)) return k;
        return s.sheet;
      };
      const totalRows = sheets.reduce((n, s) => n + s.rows.length, 0);
      const init = await API.post(API_BASE + '/stream/init', { fileName: file.name, totalRows });
      const batchId = init.batchId;
      let sent = 0;
      try {
        for (const s of sheets) {
          const platform = platformOf(s);
          for (let i = 0; i < s.rows.length; i += ROWS_PER_BATCH) {
            const chunk = s.rows.slice(i, i + ROWS_PER_BATCH);
            let ok = false, lastErr;
            for (let attempt = 0; attempt < 3; attempt++) {
              try {
                await API.post(API_BASE + '/stream/rows', {
                  batchId, sheet: s.sheet, platform, headers: s.headers,
                  rows: chunk, startRow: i + 2,
                });
                ok = true; break;
              } catch (e2) { lastErr = e2; await new Promise((r) => setTimeout(r, 500 * (attempt + 1))); }
            }
            if (!ok) throw new Error(`第 ${sent} 批上传失败：${lastErr.message}`);
            sent += chunk.length;
            showProgress(2 + (sent / totalRows) * 92,
              `📤 已导入 ${sent.toLocaleString()}/${totalRows.toLocaleString()} 行（${s.sheet}）`);
          }
        }
        showProgress(96, '⏳ 正在汇总导入结果…');
        return await API.post(API_BASE + '/stream/finish', { batchId });
      } catch (e) {
        try { await API.post(API_BASE + '/stream/abort', { batchId }); } catch (e2) {}
        throw e;
      }
    }

    function doUpload(file) {
      if (!/\.(xlsx|xls)$/i.test(file.name)) { toast('请选择 .xlsx 或 .xls 文件', 'error'); return; }
      showProgress(2, `📦 准备导入 ${esc(file.name)}（${(file.size / 1048576).toFixed(1)}MB）…`);

      // ★ 进入关键操作保护期：导入期间禁止 401 强制跳登录 / 版本更新强制刷新。
      API.setBusy(true);
      // 统一走流式导入：浏览器解析 + 分批上传，服务端不再整体解析大文件。
      const task = uploadStream(file);

      task.then((r) => { renderImportResult(r); })
        .catch((e) => {
          $('#oihImportResult').innerHTML = `<div style="padding:16px;color:#f56c6c;background:#fef0f0;border-radius:6px;">❌ 导入失败：${esc(e.message)}<br><span style="font-size:12px;color:#909399;">已自动回滚本次批次，未产生部分数据。请检查网络或文件后重试。</span></div>`;
        })
        .finally(() => { API.setBusy(false); });
    }

    function loadBatches() {
      API.get(API_BASE + '/meta').then((data) => {
        const list = data.batches || [];
        if (!list.length) { $('#oihBatches').innerHTML = '<div style="padding:28px;text-align:center;color:#909399;">📭 暂无导入记录，请先上传数据表</div>'; return; }
        $('#oihBatches').innerHTML = `
          <div style="overflow:auto;border:1px solid #ebeef5;border-radius:6px;">
          <table style="width:100%;border-collapse:collapse;font-size:13px;"><thead><tr style="background:#f5f7fa;">
            <th style="padding:7px 8px;border:1px solid #ebeef5;">批次</th><th style="padding:7px 8px;border:1px solid #ebeef5;">文件</th>
            <th style="padding:7px 8px;border:1px solid #ebeef5;">平台数</th><th style="padding:7px 8px;border:1px solid #ebeef5;">总行</th>
            <th style="padding:7px 8px;border:1px solid #ebeef5;">成功</th><th style="padding:7px 8px;border:1px solid #ebeef5;">跳过/失败</th>
            <th style="padding:7px 8px;border:1px solid #ebeef5;">状态</th><th style="padding:7px 8px;border:1px solid #ebeef5;">操作人</th>
            <th style="padding:7px 8px;border:1px solid #ebeef5;">时间</th><th style="padding:7px 8px;border:1px solid #ebeef5;">操作</th>
          </tr></thead><tbody>${list.map((b) => {
            const rejectTotal = (b.reject_duplicate || 0) + (b.reject_failed || 0);
            return `
            <tr style="border-bottom:1px solid #ebeef5;">
              <td style="padding:6px 8px;border:1px solid #ebeef5;">#${b.batch_id}</td>
              <td style="padding:6px 8px;border:1px solid #ebeef5;max-width:200px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;" title="${esc(b.file_name)}">${esc(b.file_name)}</td>
              <td style="padding:6px 8px;border:1px solid #ebeef5;text-align:center;">${b.platform_count}</td>
              <td style="padding:6px 8px;border:1px solid #ebeef5;text-align:right;">${b.total_rows.toLocaleString()}</td>
              <td style="padding:6px 8px;border:1px solid #ebeef5;text-align:right;color:#67c23a;">${b.inserted_rows.toLocaleString()}</td>
              <td style="padding:6px 8px;border:1px solid #ebeef5;text-align:right;color:${rejectTotal ? '#e6a23c' : '#909399'};">
                ${rejectTotal ? `<a href="javascript:;" class="oih-view-rejects" data-id="${b.batch_id}" style="color:#e6a23c;font-weight:600;text-decoration:underline;">${rejectTotal.toLocaleString()} 条 ▸</a>` : '0'}
              </td>
              <td style="padding:6px 8px;border:1px solid #ebeef5;text-align:center;">${b.status === 'done' ? '✅ 完成' : esc(b.status)}</td>
              <td style="padding:6px 8px;border:1px solid #ebeef5;">${esc(b.operator || '')}</td>
              <td style="padding:6px 8px;border:1px solid #ebeef5;font-size:12px;">${esc(b.created_at)}</td>
              <td style="padding:6px 8px;border:1px solid #ebeef5;white-space:nowrap;">
                ${rejectTotal ? `<button class="oih-view-rejects" data-id="${b.batch_id}" style="background:#e6a23c;color:#fff;border:none;border-radius:4px;padding:4px 8px;cursor:pointer;font-size:12px;">异常</button> ` : ''}
                <button class="oih-del-batch" data-id="${b.batch_id}" style="background:#f56c6c;color:#fff;border:none;border-radius:4px;padding:4px 8px;cursor:pointer;font-size:12px;">删除</button>
              </td>
            </tr>`;
          }).join('')}</tbody></table></div>`;
        panel.querySelectorAll('.oih-del-batch').forEach((btn) => {
          btn.onclick = async () => {
            if (!confirm('确定删除该批次的所有导入数据吗？（含异常明细）')) return;
            // ★ 高危删除：须输入确认口令，后端会再次强校验
            const pwd = await askOpPwd('删除导入批次 · 口令确认');
            if (!pwd) return;
            API.del(API_BASE + '/batch/' + btn.dataset.id, { opPassword: pwd }).then(() => { toast('批次已删除', 'success'); loadBatches(); })
              .catch((e) => toast('删除失败：' + e.message, 'error'));
          };
        });
        panel.querySelectorAll('.oih-view-rejects').forEach((btn) => {
          btn.onclick = () => openRejectsModal(btn.dataset.id);
        });
      }).catch(() => {});
    }
    $('#oihRefreshBatches').onclick = loadBatches;
    $('#oihClearAll').onclick = async () => {
      if (!confirm('⚠️ 确定清空全部导入数据吗？此操作只影响本模块，不可恢复！')) return;
      // ★ 高危清空：须输入确认口令，后端会再次强校验
      const pwd = await askOpPwd('清空全部导入数据 · 口令确认');
      if (!pwd) return;
      API.del(API_BASE + '/all', { opPassword: pwd }).then((r) => {
        toast(`已清空 ${r.deletedRows.toLocaleString()} 行数据`, 'success');
        loadBatches();
        $('#oihImportResult').innerHTML = '';
      }).catch((e) => toast('清空失败：' + e.message, 'error'));
    };
    loadBatches();
  }

  // =========================================================================
  // Tab 2: 集成查询（按快递单号快速定位货主及订单信息）
  // =========================================================================
  function mountQuery(panel) {
    panel.innerHTML = `
      <div style="${CARD_CSS}">
        <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:10px;margin-bottom:14px;">
          <h3 style="margin:0;font-size:16px;color:#303133;">🔎 订单集成查询</h3>
          <span style="color:#909399;font-size:12px;">填写快递单号时自动忽略日期；支持多个单号（逗号/空格分隔）</span>
        </div>
        <div style="display:flex;gap:10px;flex-wrap:wrap;align-items:center;margin-bottom:12px;">
          <input id="oihQ" placeholder="快递单号（多个用逗号/空格分隔）" style="padding:7px 10px;border:1px solid #dcdfe6;border-radius:4px;width:280px;font-size:13px;font-family:monospace;">
          <select id="oihQOwner" style="padding:6px 8px;border:1px solid #dcdfe6;border-radius:4px;min-width:130px;font-size:13px;"><option value="">货主 - 全部</option></select>
          <select id="oihQPlatform" style="padding:6px 8px;border:1px solid #dcdfe6;border-radius:4px;min-width:110px;font-size:13px;"><option value="">平台 - 全部</option></select>
          <select id="oihQCarrier" style="padding:6px 8px;border:1px solid #dcdfe6;border-radius:4px;min-width:120px;font-size:13px;"><option value="">快递公司 - 全部</option></select>
          <select id="oihQRegion" style="padding:6px 8px;border:1px solid #dcdfe6;border-radius:4px;min-width:110px;font-size:13px;">
            <option value="">地区分类 - 全部</option><option value="大偏远">大偏远</option><option value="小偏远">小偏远</option><option value="正常">正常</option><option value="其他">其他</option>
          </select>
          <label style="display:flex;align-items:center;gap:6px;font-size:13px;color:#606266;">日期 <input id="oihQStart" type="date" style="padding:5px;border:1px solid #dcdfe6;border-radius:4px;"> ~ <input id="oihQEnd" type="date" style="padding:5px;border:1px solid #dcdfe6;border-radius:4px;"></label>
          <button id="oihQBtn" style="${BTN_PRIMARY}">🔍 查询</button>
          <button id="oihQReset" style="${BTN_GHOST}">↩ 重置</button>
          <button id="oihQExport" style="${BTN_GHOST}">⬇ 导出</button>
        </div>
        <div id="oihQResult"></div>
      </div>`;
    const $ = (s) => panel.querySelector(s);
    let page = 1, pageSize = 50, total = 0;

    API.get(API_BASE + '/meta').then((d) => {
      const fill = (sel, list) => {
        const el = $(sel);
        (list || []).forEach((v) => { const o = document.createElement('option'); o.value = v; o.textContent = v; el.appendChild(o); });
      };
      fill('#oihQOwner', d.owners); fill('#oihQPlatform', d.platforms);
      // ★ 2026-11-24：快递公司选项 = 系统设置「物流映射」的标准名称（carrierOptions），
      //   不再直接列出 oih_rows 的原始杂乱值（0124/NA/YTO4/佐雍-xxx 等）。
      fill('#oihQCarrier', d.carrierOptions || d.carriers || []);
    }).catch(() => {});

    function params() {
      const p = new URLSearchParams();
      const put = (k, v) => { if (v && v !== '全部') p.set(k, v); };
      put('q', $('#oihQ').value.trim());
      put('owner', $('#oihQOwner').value);
      put('platform', $('#oihQPlatform').value);
      put('carrier', $('#oihQCarrier').value);
      put('region', $('#oihQRegion').value);
      // ★ 2026-11-24：已移除「仅申通」选项，查询默认返回全部快递公司。
      // 单号非空时不带日期（后端也会忽略）
      if (!$('#oihQ').value.trim()) { put('start', $('#oihQStart').value); put('end', $('#oihQEnd').value); }
      return p;
    }
    function doQuery() {
      const p = params(); p.set('page', page); p.set('pageSize', pageSize);
      $('#oihQResult').innerHTML = '<div style="padding:24px;text-align:center;color:#909399;">⏳ 查询中…</div>';
      API.get(API_BASE + '/query?' + p.toString()).then((data) => {
        total = data.total;
        const rows = data.rows || [];
        if (!rows.length) {
          $('#oihQResult').innerHTML = '<div style="padding:32px;text-align:center;color:#909399;border:1px dashed #dcdfe6;border-radius:6px;">📭 没有符合条件的订单数据</div>';
          return;
        }
        const body = rows.map((r) => {
          const c = CLASS_COLOR[r.region_class] || CLASS_COLOR['其他'];
          return `<tr style="border-bottom:1px solid #ebeef5;">
            <td style="padding:6px;border:1px solid #ebeef5;font-family:monospace;font-size:12px;">${esc(r.waybill_no || '-')}</td>
            <td style="padding:6px;border:1px solid #ebeef5;font-size:13px;font-weight:600;color:#409eff;">${esc(r.owner_name || '-')}</td>
            <td style="padding:6px;border:1px solid #ebeef5;font-size:12px;">${esc(r.shop_name || '-')}</td>
            <td style="padding:6px;border:1px solid #ebeef5;font-size:12px;">${esc(r.platform || '-')}</td>
            <td style="padding:6px;border:1px solid #ebeef5;font-size:12px;">${esc(r.carrier || '-')}</td>
            <td style="padding:6px;border:1px solid #ebeef5;font-size:12px;">${esc(r.order_date || '-')}</td>
            <td style="padding:6px;border:1px solid #ebeef5;font-size:12px;">${esc([r.to_province, r.to_city, r.to_district].filter(Boolean).join(' ') || '-')}</td>
            <td style="padding:6px;border:1px solid #ebeef5;font-size:12px;text-align:center;">
              <span style="padding:2px 8px;border-radius:3px;background:${c.bg};color:${c.text};border:1px solid ${c.border};font-size:12px;">${esc(r.region_class || '其他')}</span>
            </td>
          </tr>`;
        }).join('');
        const pages = Math.max(1, Math.ceil(total / pageSize));
        $('#oihQResult').innerHTML = `
          ${data.dateIgnored ? '<div style="margin-bottom:8px;padding:8px 12px;background:#fdf6ec;border-left:3px solid #e6a23c;border-radius:4px;font-size:12px;color:#e6a23c;">⚡ 已按快递单号检索，日期条件已自动忽略</div>' : ''}
          <div style="max-height:560px;overflow:auto;border:1px solid #ebeef5;border-radius:6px;">
            <table style="width:100%;border-collapse:collapse;font-size:13px;"><thead><tr style="position:sticky;top:0;background:#f5f7fa;z-index:1;">
              <th style="padding:7px;border:1px solid #ebeef5;">快递单号</th><th style="padding:7px;border:1px solid #ebeef5;">货主</th>
              <th style="padding:7px;border:1px solid #ebeef5;">店铺</th><th style="padding:7px;border:1px solid #ebeef5;">平台</th>
              <th style="padding:7px;border:1px solid #ebeef5;">快递公司</th><th style="padding:7px;border:1px solid #ebeef5;">日期</th>
              <th style="padding:7px;border:1px solid #ebeef5;">收件地区</th><th style="padding:7px;border:1px solid #ebeef5;">分类</th>
            </tr></thead><tbody>${body}</tbody></table>
          </div>
          <div style="margin-top:10px;display:flex;align-items:center;gap:10px;font-size:13px;color:#606266;justify-content:flex-end;">
            <span>共 <b>${total.toLocaleString()}</b> 条</span>
            <select id="oihPageSize" style="padding:4px 6px;border:1px solid #dcdfe6;border-radius:4px;">
              ${[20, 50, 100, 200].map((n) => `<option value="${n}" ${n === pageSize ? 'selected' : ''}>${n} 条/页</option>`).join('')}
            </select>
            <button id="oihPrev" style="padding:4px 12px;border:1px solid #dcdfe6;border-radius:4px;background:#fff;cursor:pointer;" ${page <= 1 ? 'disabled' : ''}>上一页</button>
            <span>第 ${page} / ${pages} 页</span>
            <button id="oihNext" style="padding:4px 12px;border:1px solid #dcdfe6;border-radius:4px;background:#fff;cursor:pointer;" ${page >= pages ? 'disabled' : ''}>下一页</button>
            <span style="margin-left:6px;">跳至</span>
            <input id="oihJumpPage" type="number" min="1" max="${pages}" value="${page}" style="width:60px;padding:4px 6px;border:1px solid #dcdfe6;border-radius:4px;text-align:center;">
            <span>页</span>
            <button id="oihJumpBtn" style="padding:4px 12px;border:1px solid #409eff;border-radius:4px;background:#409eff;color:#fff;cursor:pointer;">确定</button>
          </div>`;
        $('#oihPageSize').onchange = (e) => { pageSize = Number(e.target.value); page = 1; doQuery(); };
        $('#oihPrev').onclick = () => { if (page > 1) { page--; doQuery(); } };
        $('#oihNext').onclick = () => { if (page < pages) { page++; doQuery(); } };
        function jumpPage() {
          const target = Number($('#oihJumpPage').value);
          if (!Number.isInteger(target) || target < 1 || target > pages) {
            toast(`请输入 1 到 ${pages} 之间的页码`, 'error'); return;
          }
          if (target !== page) { page = target; doQuery(); }
        }
        $('#oihJumpBtn').onclick = jumpPage;
        $('#oihJumpPage').onkeydown = (e) => { if (e.key === 'Enter') jumpPage(); };
      }).catch((e) => {
        $('#oihQResult').innerHTML = `<div style="padding:24px;text-align:center;color:#f56c6c;">❌ 查询失败：${esc(e.message)}</div>`;
      });
    }
    $('#oihQBtn').onclick = () => { page = 1; doQuery(); };
    $('#oihQ').onkeydown = (e) => { if (e.key === 'Enter') { page = 1; doQuery(); } };
    $('#oihQReset').onclick = () => {
      $('#oihQ').value = '';
      $('#oihQOwner').value = '';
      $('#oihQPlatform').value = '';
      $('#oihQCarrier').value = '';
      $('#oihQRegion').value = '';
      $('#oihQStart').value = '';
      $('#oihQEnd').value = '';
      page = 1; doQuery();
    };
    $('#oihQExport').onclick = () => {
      API.download(API_BASE + '/export?' + params().toString(), '订单导入查询.xlsx')
        .catch((e) => toast('导出失败：' + e.message, 'error'));
    };
    doQuery();
  }

  // =========================================================================
  // Tab 3: 地区分析（保留【各地区累计分布】样式）
  // =========================================================================
  let dashCache = null;
  let dashPeriod = '';  // 当前地区分析周期文本（供「复制为图片」二级表头使用）
  let dashShowQty = true;  // ★ 2026-11-24：单量显示开关（占比始终显示）
  function mountDashboard(panel) {
    const today = new Date();
    const thisMonth = today.getFullYear() + '-' + String(today.getMonth() + 1).padStart(2, '0');
    panel.innerHTML = `
      <div style="${CARD_CSS}">
        <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:10px;margin-bottom:16px;">
          <div>
            <h3 style="margin:0;font-size:16px;color:#303133;">📊 申通地区分类分析</h3>
            <div style="font-size:12px;color:#909399;margin-top:4px;">仅统计导入数据中申通快递的订单（大偏远 / 小偏远 / 正常）</div>
          </div>
          <div style="display:flex;gap:8px;flex-wrap:wrap;">
            <button id="oihDashToggleQty" style="${BTN_GHOST}">👁 隐藏单量</button>
            <button id="oihDashCopyImg" style="${BTN_GHOST}">📷 复制为图片</button>
            <button id="oihDashExport" style="${BTN_GHOST}">⬇ 导出明细</button>
          </div>
        </div>
        <div style="display:flex;gap:12px;flex-wrap:wrap;align-items:center;margin-bottom:16px;">
          <label style="display:flex;align-items:center;gap:6px;font-size:13px;color:#606266;">月份 <input id="oihDashMonth" type="month" style="padding:5px 8px;border:1px solid #dcdfe6;border-radius:4px;" value="${thisMonth}"></label>
          <label style="display:flex;align-items:center;gap:6px;font-size:13px;color:#606266;">平台 <select id="oihDashPlatform" style="padding:5px 8px;border:1px solid #dcdfe6;border-radius:4px;"><option value="全部">全部</option></select></label>
          <button id="oihDashQuery" style="${BTN_PRIMARY}">🔍 查询</button>
          <button id="oihDashReset" style="${BTN_GHOST}">↺ 重置</button>
          <span style="flex:1;"></span>
          <button id="oihDashGoSettings" style="${BTN_GHOST};border-color:#e6a23c;color:#e6a23c;">⚙️ 偏远地区/物流映射设置</button>
        </div>
        <!-- ★ 可截图区：占比卡片 + 偏远合计 + 各地区分布 + 平台统计口径，复制图片时整块截走 -->
        <div id="oihDashShot">
          <div id="oihDashCards"></div>
          <div id="oihDashProvince"></div>
          <!-- ★ 需求3：统计/未统计平台（2026-11-24 起纳入复制图片） -->
          <div id="oihDashPlatforms" style="margin-top:16px;"></div>
        </div>
        <!-- ★ 需求4b：当前生效配置 -->
        <div id="oihDashConfig" style="margin-top:16px;"></div>
      </div>`;

    const $ = (s) => panel.querySelector(s);
    API.get(API_BASE + '/meta').then((d) => {
      const sel = $('#oihDashPlatform');
      (d.platforms || []).forEach((v) => { const o = document.createElement('option'); o.value = v; o.textContent = v; sel.appendChild(o); });
    }).catch(() => {});

    function params() {
      const month = $('#oihDashMonth').value || '';
      const p = new URLSearchParams();
      if (month) {
        p.set('start', month + '-01');
        const [y, m] = month.split('-').map(Number);
        p.set('end', month + '-' + String(new Date(y, m, 0).getDate()).padStart(2, '0'));
      }
      const platform = $('#oihDashPlatform').value;
      if (platform && platform !== '全部') p.set('platform', platform);
      // ★ 本看板固定为申通口径（标题即「申通偏远地区分析」），不再提供「仅申通」勾选框
      p.set('shentongOnly', '1');
      return p;
    }
    function load() {
      $('#oihDashCards').innerHTML = '<div style="padding:20px;text-align:center;color:#909399;">⏳ 加载中…</div>';
      $('#oihDashProvince').innerHTML = '';
      API.get(API_BASE + '/dashboard?' + params().toString()).then((data) => {
        dashCache = data; render(data);
      }).catch((e) => {
        $('#oihDashCards').innerHTML = `<div style="padding:20px;text-align:center;color:#f56c6c;">❌ 加载失败：${esc(e.message)}</div>`;
      });
    }
    function render(data) {
      const { by_class, total, remote_total, by_class_province } = data;
      dashPeriod = data.period_text || '';
      const pct = (n) => total ? ((n * 100) / total).toFixed(1) + '%' : '0%';
      const qty = (n) => dashShowQty ? Number(n || 0).toLocaleString() : '•••';  // ★ 需求2：单量可隐藏，占比不受影响
      const classList = ['大偏远', '小偏远', '正常'];
      if ((by_class['其他'] || 0) > 0) classList.push('其他');
      $('#oihDashCards').innerHTML = `
        <div style="display:flex;gap:16px;flex-wrap:wrap;">
          ${classList.map((c) => {
            const col = CLASS_COLOR[c];
            return `<div style="flex:1;min-width:180px;padding:16px;border-radius:8px;background:${col.bg};border-left:4px solid ${col.border};">
              <div style="color:${col.text};font-size:13px;font-weight:600;margin-bottom:6px;">${col.label}</div>
              <div class="oih-qty" style="font-size:22px;font-weight:700;color:#303133;">${qty(by_class[c] || 0)}</div>
              <div style="font-size:12px;color:#909399;margin-top:4px;">占比 ${pct(by_class[c] || 0)}</div>
            </div>`;
          }).join('')}
        </div>
        <div style="margin-top:12px;padding:12px 16px;background:#ecf5ff;border-radius:6px;border-left:4px solid #409eff;">
          📦 <b>偏远地区合计</b>（大偏远 + 小偏远）：<span class="oih-qty">${qty(remote_total || 0)}</span> 单 · 占比 <b style="color:#e6a23c;">${pct(remote_total || 0)}</b> · 总订单：<b class="oih-qty">${qty(total || 0)}</b> 单
        </div>`;

      // ★ 以下结构与原 orders-module.js:954–1013 完全一致（保留【各地区累计分布】样式）
      const groupTitle = { '大偏远': '大偏远', '小偏远': '小偏远', '正常': '正常地区' };
      const buildGroup = (clsName) => {
        const color = CLASS_COLOR[clsName];
        const list = (by_class_province && by_class_province[clsName]) || [];
        const groupTotal = list.reduce((s, x) => s + x.count, 0);
        const max = list.length ? Math.max(...list.map((x) => x.count)) : 0;
        const rows = list.map((p, idx) => {
          const w = max ? (p.count / max) * 100 : 0;
          return `<div class="od-region-row">
            <div class="od-region-rank">${idx + 1}</div>
            <span class="od-region-dot" style="background:${color.bar};"></span>
            <div class="od-region-name" title="${esc(p.province)}">${esc(p.province)}</div>
            <div class="od-region-track"><div class="od-region-fill" style="width:${Math.max(w, 1).toFixed(1)}%;background:${color.bar};"></div></div>
            <div class="od-region-val oih-qty">${qty(p.count)}</div>
            <div class="od-region-pct">${(p.pct || 0).toFixed(2)}%</div>
          </div>`;
        }).join('');
        const totalPct = total ? ((groupTotal * 100) / total).toFixed(2) : '0.00';
        return `<div>
          <div class="od-region-group-title" style="color:${color.text};">${groupTitle[clsName]}</div>
          ${list.length ? rows : '<div class="od-region-empty">暂无订单</div>'}
          <div class="od-region-row total">
            <div class="od-region-rank"></div>
            <span class="od-region-dot" style="background:${color.bar};"></span>
            <div class="od-region-name">合计</div>
            <div class="od-region-track"><div class="od-region-fill" style="width:100%;background:${color.bar};"></div></div>
            <div class="od-region-val oih-qty">${qty(groupTotal)}</div>
            <div class="od-region-pct">${totalPct}%</div>
          </div>
        </div>`;
      };
      const legend = ['大偏远', '小偏远', '正常'].map((c) =>
        `<span class="od-region-legend-item"><span class="od-region-legend-dot" style="background:${CLASS_COLOR[c].bar};"></span>${groupTitle[c]}</span>`
      ).join('');
      // ★ 2026-11-24 布局调整：正常地区（省份最多）占主栏在左，大偏远+小偏远放右侧窄栏。
      //   scoped class oih-dist-v2 只影响本模块，不改旧订单看板的 .od-region-* 全局样式。
      $('#oihDashProvince').innerHTML = `
        <div class="od-region-dist oih-dist-v2" id="oihDashDist">
          <div class="od-region-dist-head">
            <h4 class="od-region-dist-title">各地区累计分布</h4>
            <div class="od-region-legend">${legend}</div>
          </div>
          <div class="od-region-grid">
            <div class="od-region-col main">${buildGroup('正常')}</div>
            <div class="od-region-col side">${buildGroup('小偏远')}${buildGroup('大偏远')}</div>
          </div>
        </div>`;

      // ★ 需求3：统计 / 未统计平台列表
      const ps = data.platform_stats || { counted: [], excluded: [] };
      const scope = data.carrier_scope || { filtered: false, carriers: [] };
      $('#oihDashPlatforms').innerHTML = `
        <div style="${CARD_CSS};margin-bottom:0;">
          <div style="font-size:14px;font-weight:600;color:#303133;margin-bottom:8px;">📋 平台统计口径</div>
          <div style="font-size:12px;color:#909399;margin-bottom:12px;">
            统计范围：${scope.filtered
              ? '已配置偏远规则的快递公司（' + esc((scope.carriers || []).join('、') || '无') + '）'
              : '申通快递（系统内置规则）'}
            ；且仅统计有收件省市区的订单。
          </div>
          <div style="display:flex;gap:24px;flex-wrap:wrap;">
            <div style="flex:1;min-width:260px;">
              <div style="font-size:13px;font-weight:600;color:#67c23a;margin-bottom:6px;">✅ 参与统计（${ps.counted.length}）</div>
              <div>${ps.counted.length
                ? ps.counted.map((p) => `<span style="display:inline-block;margin:2px 6px 2px 0;padding:3px 10px;background:#f0f9eb;color:#67c23a;border:1px solid #c2e7b0;border-radius:4px;font-size:12px;">${esc(p)}</span>`).join('')
                : '<span style="color:#c0c4cc;font-size:12px;">无</span>'}</div>
            </div>
            <div style="flex:1;min-width:260px;">
              <div style="font-size:13px;font-weight:600;color:#909399;margin-bottom:6px;">⬜ 未参与统计（${ps.excluded.length}）</div>
              <div>${ps.excluded.length
                ? ps.excluded.map((x) => `<span style="display:inline-block;margin:2px 6px 2px 0;padding:3px 10px;background:#f4f4f5;color:#909399;border:1px solid #dcdfe6;border-radius:4px;font-size:12px;" title="${esc(x.reason)}">${esc(x.platform)} <span style="color:#c0c4cc;">（${esc(x.reason)}）</span></span>`).join('')
                : '<span style="color:#c0c4cc;font-size:12px;">无</span>'}</div>
            </div>
          </div>
        </div>`;

      // ★ 需求4b：当前生效配置摘要 + 设置入口
      const cs = data.config_summary || { regionCarriers: [], expressMapCount: 0 };
      $('#oihDashConfig').innerHTML = `
        <div style="${CARD_CSS};margin-bottom:0;">
          <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:10px;">
            <div>
              <div style="font-size:14px;font-weight:600;color:#303133;">⚙️ 当前生效配置</div>
              <div style="font-size:12px;color:#909399;margin-top:6px;line-height:1.8;">
                偏远地区规则（按快递公司）：${cs.regionCarriers && cs.regionCarriers.length
                  ? cs.regionCarriers.map((c) => esc(c.carrier) + '(' + c.count + ')').join('、')
                  : '<span style="color:#c0c4cc;">未配置（使用申通内置规则）</span>'}<br>
                物流映射：已配置 <b>${cs.expressMapCount || 0}</b> 条（表格编码 → 快递公司，导入时自动转换）
              </div>
            </div>
            <button class="oih-go-settings" style="${BTN_GHOST};border-color:#e6a23c;color:#e6a23c;">前往设置 →</button>
          </div>
        </div>`;
      const goSettings = () => { if (window.ERP && ERP._go) ERP._go('settings'); };
      $('#oihDashGoSettings').onclick = goSettings;
      $('#oihDashConfig').querySelector('.oih-go-settings').onclick = goSettings;
    }
    $('#oihDashQuery').onclick = load;
    $('#oihDashReset').onclick = () => {
      $('#oihDashMonth').value = thisMonth; $('#oihDashPlatform').value = '全部'; load();
    };
    // ★ 需求2：显示/隐藏单量（占比不受影响）
    $('#oihDashToggleQty').onclick = () => {
      dashShowQty = !dashShowQty;
      $('#oihDashToggleQty').textContent = dashShowQty ? '👁 隐藏单量' : '👁 显示单量';
      if (dashCache) render(dashCache);  // 用缓存重绘，无需重新请求
    };
    $('#oihDashExport').onclick = () => {
      API.download(API_BASE + '/export?' + params().toString(), '地区分析明细.xlsx')
        .catch((e) => toast('导出失败：' + e.message, 'error'));
    };

    // ★ 2026-11-22：复制地区分析为图片
    //   表头：主标题「申通偏远地区分析」+ 右侧二级表头「周期：11月1日-11月21日」
    // ★ 2026-11-23 Mac 修复：Safari 要求 clipboard.write() 在用户手势同步栈内发起；
    //   异步生成图片耗尽手势 → 首次写入被拒时缓存 blob，按钮变「再点一次复制」。
    let pendingPngBlob = null;
    async function copyImage() {
      const btn = $('#oihDashCopyImg');
      if (pendingPngBlob) {
        const blob = pendingPngBlob; pendingPngBlob = null;
        btn.disabled = true; btn.textContent = '复制中…';
        try {
          if (window.ERP && window.ERP.writeImageInGesture) await window.ERP.writeImageInGesture(blob);
          else await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
          toast('图片已复制到剪贴板，可直接粘贴发送', 'ok');
        } catch (e) {
          const url = URL.createObjectURL(blob);
          const a = document.createElement('a');
          a.href = url; a.download = (window.ERP && ERP.stampedName ? ERP.stampedName('申通偏远地区分析_' + (dashPeriod || '全部') + '.png') : '申通偏远地区分析_' + (dashPeriod || '全部') + '.png');
          document.body.appendChild(a); a.click(); a.remove();
          setTimeout(() => { try { URL.revokeObjectURL(url); } catch (_) {} }, 0);
          toast('浏览器禁止自动复制，已改为下载 PNG，请手动粘贴', 'warn');
        } finally {
          btn.disabled = false; btn.textContent = '📷 复制为图片';
        }
        return;
      }
      btn.disabled = true; btn.textContent = '生成中…';
      const hideRoot = document.createElement('div');
      // 用 z-index 藏到页面背后（不能用 left:-9999，html-to-image 会把样式克隆进 SVG 导致空白）
      hideRoot.style.cssText = 'position:fixed;left:0;top:0;z-index:-10000;pointer-events:none;background:#fff;padding:24px;width:900px;box-sizing:border-box;';
      try {
        if (!dashCache) throw new Error('请先查询出地区数据再截图');
        if (!window.htmlToImage) {
          if (!(window.ERP && window.ERP.ensureHtmlToImage)) throw new Error('图片组件不可用，请刷新页面重试');
          toast('正在加载图片组件…');
          try { await window.ERP.ensureHtmlToImage(); }
          catch (e) { throw new Error('图片组件加载失败，请检查网络后重试'); }
        }
        if (!window.htmlToImage) throw new Error('html-to-image 库未加载');

        // 1) 主标题 + 右侧二级表头（周期）
        const head = document.createElement('div');
        head.style.cssText = 'display:flex;justify-content:space-between;align-items:flex-end;border-bottom:2px solid #409eff;padding-bottom:12px;margin-bottom:18px;';
        const mainTitle = document.createElement('div');
        mainTitle.textContent = '申通偏远地区分析';
        mainTitle.style.cssText = 'font-size:26px;font-weight:700;color:#303133;font-family:"PingFang SC","Microsoft YaHei",sans-serif;';
        const subTitle = document.createElement('div');
        subTitle.textContent = '周期：' + (dashPeriod || '全部');
        subTitle.style.cssText = 'font-size:14px;color:#606266;font-family:"PingFang SC","Microsoft YaHei",sans-serif;';
        head.appendChild(mainTitle); head.appendChild(subTitle);
        hideRoot.appendChild(head);

        // 2) 克隆可截图区（占比卡片 + 偏远地区合计 + 各地区累计分布 + 平台统计口径，原 DOM 不动）
        //    ★ 2026-11-24：复制图片时把「占比模块」和「平台统计口径」一并带上；占比数值始终显示，
        //      但单量数字按当前「显示/隐藏单量」状态呈现（隐藏单量时用 ••• 遮盖）。
        const shot = $('#oihDashShot');
        if (!shot) throw new Error('找不到地区分析内容，请先查询');
        const clone = shot.cloneNode(true);
        clone.removeAttribute('id');
        hideRoot.appendChild(clone);
        document.body.appendChild(hideRoot);

        // 3) 生成图片
        const blob = await window.htmlToImage.toBlob(hideRoot, {
          pixelRatio: 2, cacheBust: true, backgroundColor: '#ffffff',
          width: hideRoot.scrollWidth, height: hideRoot.scrollHeight,
        });

        // 4) 写剪贴板（ERP.writeImageToClipboard 兼容 Mac Safari）或降级
        const fileName = '申通偏远地区分析_' + (dashPeriod || '全部') + '.png';
        if (window.ERP && window.ERP.writeImageToClipboard) {
          const r = await window.ERP.writeImageToClipboard(blob);
          if (r.ok) { toast('图片已复制到剪贴板，可直接粘贴发送', 'ok'); }
          else if (r.reason === 'not-allowed') {
            pendingPngBlob = blob;
            btn.disabled = false; btn.textContent = '再点一次复制';
            toast('请再点一次「再点一次复制」完成粘贴（Mac 浏览器限制）', 'warn');
          } else {
            if (window.ERP.downloadBlob) window.ERP.downloadBlob(blob, fileName);
            toast('已下载为 PNG（浏览器不支持自动复制图片）', 'warn');
          }
        } else if (navigator.clipboard && window.ClipboardItem) {
          await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
          toast('图片已复制到剪贴板，可直接粘贴发送', 'ok');
        } else {
          const url = URL.createObjectURL(blob);
          const a = document.createElement('a');
          a.href = url; a.download = (window.ERP && ERP.stampedName ? ERP.stampedName(fileName) : fileName);
          document.body.appendChild(a); a.click(); a.remove();
          setTimeout(() => { try { URL.revokeObjectURL(url); } catch (_) {} }, 0);
          toast('已下载为 PNG（非 HTTPS 环境无法写剪贴板）', 'warn');
        }
      } catch (ex) {
        console.error(ex);
        toast('生成图片失败：' + (ex.message || ex), 'err');
      } finally {
        if (hideRoot.parentNode) hideRoot.parentNode.removeChild(hideRoot);
        btn.disabled = false;
        btn.textContent = pendingPngBlob ? '再点一次复制' : '📷 复制为图片';
      }
    }
    $('#oihDashCopyImg').onclick = copyImage;
    load();
  }
})();
