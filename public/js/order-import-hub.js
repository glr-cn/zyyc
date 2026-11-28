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
  // 数据清理（仅超级管理员）· 2026-11-28
  // -------------------------------------------------------------------------
  //  · 前端隐藏只是体验层，后端 roleGate('super_admin') 才是真闸门
  //  · 两段式确认：先「预览」看会删多少，再手输 DELETE + 口令才真正执行
  //  · 清理与 VACUUM 分开：VACUUM 单独按钮，点击时明确提示会卡顿 1~2 秒
  //  · 全过程轮询 /purge/status 显示进度；页面刷新后可恢复「进行中」状态
  // =========================================================================

  function isSuperAdmin() {
    const u = window.ERP_USER || {};
    return u.role_code === 'super_admin' || u.role === '超级管理员';
  }

  // 通用遮罩弹窗（本文件内自包含，不依赖主系统 modal 组件）
  function makeMask(width) {
    const mask = document.createElement('div');
    mask.style.cssText = 'position:fixed;inset:0;background:rgba(20,30,50,.45);z-index:2147482000;'
      + 'display:flex;align-items:center;justify-content:center;padding:20px;';
    const box = document.createElement('div');
    box.style.cssText = 'width:' + (width || 640) + 'px;max-width:96vw;max-height:92vh;overflow:auto;'
      + 'background:#fff;border-radius:10px;box-shadow:0 12px 40px rgba(0,0,0,.25);';
    mask.appendChild(box);
    document.body.appendChild(mask);
    return { mask, box, close: () => { try { mask.remove(); } catch (e) {} } };
  }

  function modalHead(title, onClose) {
    const h = document.createElement('div');
    h.style.cssText = 'display:flex;justify-content:space-between;align-items:center;'
      + 'padding:14px 18px;border-bottom:1px solid #ebeef5;font-weight:600;font-size:15px;color:#303133;';
    h.innerHTML = '<span>' + esc(title) + '</span>'
      + '<button type="button" style="border:none;background:none;font-size:20px;line-height:1;'
      + 'color:#909399;cursor:pointer;">×</button>';
    h.querySelector('button').onclick = onClose;
    return h;
  }

  // 数字格式化
  function fmtNum(n) { return Number(n || 0).toLocaleString('en-US'); }

  /**
   * 初始化清理 UI（按钮 + 三个弹窗 + 进度轮询）
   * @param {HTMLElement} panel 导入 Tab 的面板节点
   * @param {Function} reloadBatches 清理完成后刷新批次列表
   */
  function initPurgeUI(panel, reloadBatches) {
    const btn = panel.querySelector('#oihPurgeBtn');
    if (!btn) return;
    if (!isSuperAdmin()) return;   // 非超管：保持 display:none
    btn.style.display = '';

    // 若上次有任务在跑（比如刷新了页面），打开面板时把进度恢复出来
    API.get(API_BASE + '/purge/status').then((s) => {
      if (s && s.purgeRunning && s.purgeJob) showProgress(s.purgeJob, reloadBatches);
      else if (s && s.vacuumRunning && s.vacuumJob) showProgress(s.vacuumJob, reloadBatches);
    }).catch(() => {});

    btn.onclick = () => openPurgeDialog(reloadBatches);
  }

  // ---------------------------------------------------------------------------
  // 弹窗 1：选择清理口径
  // ---------------------------------------------------------------------------
  function openPurgeDialog(reloadBatches) {
    const { box, close } = makeMask(620);
    box.appendChild(modalHead('🧹 数据清理 · 选择范围', close));

    const body = document.createElement('div');
    body.style.cssText = 'padding:18px;';
    body.innerHTML = `
      <div style="background:#fef0f0;border:2px solid #f56c6c;border-left:6px solid #f56c6c;
                  padding:12px 14px;border-radius:6px;font-size:14px;font-weight:700;
                  color:#c45656;line-height:1.7;margin-bottom:16px;">
        ⚠️ 警告：清理后的明细数据将永久丢失，无法用于后续数据穿透分析！请仅在确认彻底废弃该批次时操作！
      </div>
      <div style="background:#fdf6ec;border-left:4px solid #e6a23c;padding:10px 14px;border-radius:4px;
                  font-size:13px;color:#8a6d3b;line-height:1.7;margin-bottom:16px;">
        <b>只清理明细行，不删批次记录。</b><br>
        oih_batches 中的文件名 / 总行数 / 成功数等统计信息全部保留，被清理的行数会单独记入「已清理」。
      </div>

      <div style="font-size:13px;color:#606266;margin-bottom:10px;">选择清理方式（二选一）：</div>

      <label data-purgemode="keep" style="display:flex;align-items:center;gap:8px;padding:10px 12px;border:1px solid #dcdfe6;
                    border-radius:6px;margin-bottom:8px;cursor:pointer;">
        <input type="radio" name="__purgeMode" value="keep" checked>
        <span style="font-size:14px;color:#303133;">只保留最近</span>
        <input id="__purgeKeepN" type="number" min="1" max="999" value="5"
               style="width:70px;padding:4px 8px;border:1px solid #dcdfe6;border-radius:4px;font-size:14px;">
        <span style="font-size:14px;color:#303133;">个导入批次</span>
        <span style="font-size:12px;color:#909399;">（更早批次的明细将被清理）</span>
      </label>

      <label data-purgemode="months" style="display:flex;align-items:center;gap:8px;padding:10px 12px;border:1px solid #dcdfe6;
                    border-radius:6px;margin-bottom:16px;cursor:pointer;">
        <input type="radio" name="__purgeMode" value="months">
        <span style="font-size:14px;color:#303133;">保留最近</span>
        <select id="__purgeMonths" style="padding:4px 8px;border:1px solid #dcdfe6;border-radius:4px;font-size:14px;">
          <option value="3">3 个月</option>
          <option value="6" selected>6 个月</option>
          <option value="12">12 个月</option>
          <option value="24">24 个月</option>
        </select>
        <span style="font-size:12px;color:#909399;">（按业务日期 order_date）</span>
      </label>

      <label style="display:flex;align-items:center;gap:8px;font-size:13px;color:#606266;margin-bottom:6px;">
        <input type="checkbox" id="__purgeInvalid">
        同时清理「日期缺失」的行（如导入时 Excel 没日期，值为 NA）
      </label>
      <div style="font-size:12px;color:#909399;margin-left:22px;">默认不清理这类行，因为它们不是「旧数据」。</div>
    `;
    box.appendChild(body);

    // 选中样式联动（用 data-purgemode 定位，避免依赖 style 字符串匹配——样式被改写后会失效）
    const radios = body.querySelectorAll('input[name="__purgeMode"]');
    const applySel = () => {
      body.querySelectorAll('label[data-purgemode]').forEach((l) => {
        const r = l.querySelector('input[type=radio]');
        const on = !!(r && r.checked);
        l.style.borderColor = on ? '#409eff' : '#dcdfe6';
        l.style.background = on ? '#f4f8ff' : '#fff';
      });
    };
    radios.forEach((r) => { r.onchange = applySel; });
    applySel();

    const foot = document.createElement('div');
    foot.style.cssText = 'padding:14px 18px;border-top:1px solid #ebeef5;display:flex;'
      + 'justify-content:flex-end;gap:10px;';
    foot.innerHTML = '<button type="button" id="__purgeCancel" style="' + BTN_GHOST + '">取消</button>'
      + '<button type="button" id="__purgeNext" style="' + BTN_PRIMARY + '">下一步：预览</button>';
    box.appendChild(foot);

    foot.querySelector('#__purgeCancel').onclick = close;
    foot.querySelector('#__purgeNext').onclick = async () => {
      const mode = (body.querySelector('input[name="__purgeMode"]:checked') || {}).value || 'keep';
      const payload = {};
      if (mode === 'keep') {
        const n = Number(body.querySelector('#__purgeKeepN').value);
        if (!Number.isFinite(n) || n < 1) { toast('请填写有效的批次数（≥1）', 'error'); return; }
        payload.keepBatches = n;
      } else {
        payload.months = Number(body.querySelector('#__purgeMonths').value);
      }
      if (body.querySelector('#__purgeInvalid').checked) payload.includeInvalidDate = true;

      foot.querySelector('#__purgeNext').disabled = true;
      foot.querySelector('#__purgeNext').textContent = '统计中…';
      try {
        const r = await API.post(API_BASE + '/purge/preview', payload);
        if (!r.ok) throw new Error(r.error || '预览失败');
        close();
        openPurgeConfirm(payload, r.preview, r.disk, reloadBatches);
      } catch (e) {
        toast('预览失败：' + e.message, 'error');
        foot.querySelector('#__purgeNext').disabled = false;
        foot.querySelector('#__purgeNext').textContent = '下一步：预览';
      }
    };
  }

  // ---------------------------------------------------------------------------
  // 弹窗 2：预览结果 + 手输 DELETE + 口令
  // ---------------------------------------------------------------------------
  function openPurgeConfirm(payload, p, disk, reloadBatches) {
    const { box, close } = makeMask(680);
    box.appendChild(modalHead('⚠️ 确认清理 · 不可撤销', close));

    const pct = p.totalRows ? ((p.willDeleteRows / p.totalRows) * 100).toFixed(1) : '0.0';

    const body = document.createElement('div');
    body.style.cssText = 'padding:18px;';
    body.innerHTML = `
      <div style="background:#fef0f0;border:2px solid #f56c6c;border-left:6px solid #f56c6c;
                  padding:12px 14px;border-radius:6px;font-size:14px;font-weight:700;
                  color:#c45656;line-height:1.7;margin-bottom:16px;">
        ⚠️ 警告：清理后的明细数据将永久丢失，无法用于后续数据穿透分析！请仅在确认彻底废弃该批次时操作！
      </div>
      <div style="background:#fef0f0;border-left:4px solid #f56c6c;padding:10px 14px;border-radius:4px;
                  font-size:13px;color:#c45656;line-height:1.7;margin-bottom:16px;">
        将删除 <b style="font-size:16px;">${fmtNum(p.willDeleteRows)}</b> 行明细数据（占 ${pct}%）。<br>
        删除前会自动做一次整库备份，可从备份恢复。
      </div>

      <table style="width:100%;border-collapse:collapse;font-size:13px;margin-bottom:16px;">
        <tr><td style="padding:7px 10px;color:#909399;width:130px;">清理方式</td>
            <td style="padding:7px 10px;color:#303133;">${esc(p.label)}</td></tr>
        <tr style="background:#fafafa;"><td style="padding:7px 10px;color:#909399;">明细行变化</td>
            <td style="padding:7px 10px;color:#303133;">${fmtNum(p.totalRows)} → <b>${fmtNum(p.willKeepRows)}</b> 行</td></tr>
        <tr><td style="padding:7px 10px;color:#909399;">涉及批次</td>
            <td style="padding:7px 10px;color:#303133;">${fmtNum(p.affectedBatches)} 个（批次记录本身不删）</td></tr>
        <tr style="background:#fafafa;"><td style="padding:7px 10px;color:#909399;">当前库大小</td>
            <td style="padding:7px 10px;color:#303133;">${p.fileSizeMB} MB</td></tr>
        <tr><td style="padding:7px 10px;color:#909399;">预计可回收</td>
            <td style="padding:7px 10px;color:#303133;">约 ${p.estReclaimMB} MB
              <span style="color:#909399;font-size:12px;">（需之后单独执行 VACUUM 才真正释放）</span></td></tr>
        ${p.invalidDateRows > 0 ? `<tr style="background:#fafafa;"><td style="padding:7px 10px;color:#909399;">日期缺失行</td>
            <td style="padding:7px 10px;color:#303133;">${fmtNum(p.invalidDateRows)} 行
              <span style="color:${p.includeInvalidDate ? '#f56c6c' : '#909399'};font-size:12px;">
              ${p.includeInvalidDate ? '（将一并清理）' : '（保留）'}</span></td></tr>` : ''}
      </table>
    `;
    box.appendChild(body);

    // ---- 手输 DELETE + 口令 ----
    const guard = document.createElement('div');
    guard.style.cssText = 'padding:0 18px 18px;';
    guard.innerHTML = `
      <div style="border:1px solid #fbc4c4;background:#fffafa;border-radius:6px;padding:14px;">
        <div style="font-size:13px;color:#606266;line-height:1.9;margin-bottom:10px;">
          请输入 <b style="color:#f56c6c;letter-spacing:1px;">DELETE</b>（全大写）以确认，并输入操作口令：
        </div>
        <div style="display:flex;gap:10px;flex-wrap:wrap;">
          <input id="__purgeConfirmWord" type="text" placeholder="输入 DELETE" autocomplete="off"
                 style="flex:1 1 160px;padding:8px 11px;border:1px solid #dcdfe6;border-radius:5px;
                        font-size:14px;font-family:ui-monospace,Consolas,monospace;letter-spacing:1px;">
          <input id="__purgePwd" type="password" placeholder="操作口令" autocomplete="off"
                 style="flex:1 1 160px;padding:8px 11px;border:1px solid #dcdfe6;border-radius:5px;font-size:14px;">
        </div>
        <div id="__purgeErr" style="color:#f56c6c;font-size:12px;min-height:16px;margin-top:8px;"></div>
      </div>
    `;
    box.appendChild(guard);

    const foot = document.createElement('div');
    foot.style.cssText = 'padding:14px 18px;border-top:1px solid #ebeef5;display:flex;'
      + 'justify-content:flex-end;gap:10px;';
    foot.innerHTML = '<button type="button" id="__purgeBack" style="' + BTN_GHOST + '">取消</button>'
      + '<button type="button" id="__purgeGo" style="background:#f56c6c;color:#fff;border:none;'
      + 'border-radius:4px;padding:8px 20px;font-size:14px;cursor:pointer;">确认清理</button>';
    box.appendChild(foot);

    const wordEl = guard.querySelector('#__purgeConfirmWord');
    const pwdEl = guard.querySelector('#__purgePwd');
    const errEl = guard.querySelector('#__purgeErr');
    const goBtn = foot.querySelector('#__purgeGo');

    const validate = () => {
      const w = wordEl.value.trim();
      const pwd = pwdEl.value;
      if (w !== 'DELETE') { errEl.textContent = '请完整输入 DELETE（全大写）'; return null; }
      if (!pwd) { errEl.textContent = '请输入操作口令'; return null; }
      errEl.textContent = '';
      return pwd;
    };
    wordEl.oninput = () => { if (wordEl.value.trim() === 'DELETE') errEl.textContent = ''; };
    pwdEl.oninput = () => { if (pwdEl.value) errEl.textContent = ''; };

    foot.querySelector('#__purgeBack').onclick = close;
    goBtn.onclick = async () => {
      const pwd = validate();
      if (!pwd) return;
      goBtn.disabled = true;
      goBtn.textContent = '提交中…';
      try {
        const r = await API.post(API_BASE + '/purge', Object.assign({}, payload, { opPassword: pwd }));
        if (!r.ok && !r.noop) throw new Error(r.error || '清理失败');
        close();
        if (r.noop) {
          toast(r.message || '没有需要清理的数据', 'info');
          if (reloadBatches) reloadBatches();
          return;
        }
        openProgressDialog(r.jobId, 'purge', reloadBatches);
      } catch (e) {
        errEl.textContent = e.message;
        goBtn.disabled = false;
        goBtn.textContent = '确认清理';
      }
    };
  }

  // ---------------------------------------------------------------------------
  // 弹窗 3：进度 / 结果 / VACUUM
  // ---------------------------------------------------------------------------
  function openProgressDialog(jobId, kind, reloadBatches) {
    const { box, close } = makeMask(560);
    const title = kind === 'purge' ? '🧹 正在清理数据' : '🗜 正在收缩数据库';
    box.appendChild(modalHead(title, close));

    const body = document.createElement('div');
    body.style.cssText = 'padding:22px 18px;';
    body.innerHTML = `
      <div id="__pgMsg" style="font-size:14px;color:#303133;margin-bottom:14px;">准备中…</div>
      <div style="height:10px;background:#e4ecfa;border-radius:5px;overflow:hidden;">
        <div id="__pgBar" style="height:100%;width:0;background:linear-gradient(90deg,#409eff,#67c23a);
                                  border-radius:5px;transition:width .25s;"></div>
      </div>
      <div id="__pgPct" style="font-size:12px;color:#909399;margin-top:8px;text-align:right;">0%</div>
      <div id="__pgDetail" style="font-size:12px;color:#909399;margin-top:14px;line-height:1.8;"></div>
    `;
    box.appendChild(body);

    const foot = document.createElement('div');
    foot.style.cssText = 'padding:14px 18px;border-top:1px solid #ebeef5;display:flex;'
      + 'justify-content:flex-end;gap:10px;';
    foot.innerHTML = '<button type="button" id="__pgClose" style="' + BTN_GHOST + '">关闭</button>'
      + '<button type="button" id="__pgVac" style="' + BTN_GHOST + ';border-color:#e6a23c;color:#e6a23c;display:none;">'
      + '🗜 收缩文件（VACUUM）</button>';
    box.appendChild(foot);

    const msgEl = body.querySelector('#__pgMsg');
    const barEl = body.querySelector('#__pgBar');
    const pctEl = body.querySelector('#__pgPct');
    const detEl = body.querySelector('#__pgDetail');
    const vacBtn = foot.querySelector('#__pgVac');
    foot.querySelector('#__pgClose').onclick = () => { stop(); close(); if (reloadBatches) reloadBatches(); };

    let timer = null;
    let stopped = false;
    const stop = () => { stopped = true; if (timer) { clearInterval(timer); timer = null; } };

    const render = (j) => {
      if (j.phase === 'delete' && j.progress && j.progress.total) {
        barEl.style.width = j.progress.pct + '%';
        pctEl.textContent = j.progress.pct + '%';
        msgEl.textContent = j.message || '正在删除…';
        detEl.innerHTML = fmtNum(j.progress.current) + ' / ' + fmtNum(j.progress.total) + ' 行';
      } else if (j.message) {
        msgEl.textContent = j.message;
      }
    };

    const onDone = (j) => {
      stop();
      if (j.status === 'failed') {
        msgEl.textContent = '❌ ' + (j.error || '执行失败');
        msgEl.style.color = '#f56c6c';
        barEl.style.background = '#f56c6c';
        barEl.style.width = '100%';
        pctEl.textContent = '';
        return;
      }
      // 成功
      barEl.style.width = '100%';
      pctEl.textContent = '100%';
      msgEl.textContent = '✅ ' + (j.type === 'purge' ? '清理完成' : 'VACUUM 完成');
      msgEl.style.color = '#67c23a';

      const r = j.result || {};
      if (j.type === 'purge') {
        detEl.innerHTML = [
          '删除明细行：<b>' + fmtNum(r.deletedRows) + '</b> 行',
          '涉及批次：' + fmtNum(r.changedBatches) + ' 个（批次记录未删）',
          '清理异常明细：' + fmtNum(r.purgedRejects) + ' 条',
          r.after ? '明细行数：' + fmtNum(r.before.totalRows) + ' → ' + fmtNum(r.after.totalRows) : '',
          r.backupPath ? '整库备份：<span style="word-break:break-all;">' + esc(r.backupPath) + '</span>' : '',
        ].filter(Boolean).join('<br>');
        // 提供 VACUUM 入口（清理后文件还没缩小）
        vacBtn.style.display = '';
        vacBtn.onclick = () => askVacuum(close, reloadBatches);
      } else {
        detEl.innerHTML = [
          '文件大小：' + r.sizeBeforeMB + ' MB → <b>' + r.sizeAfterMB + '</b> MB',
          '已回收：<b>' + r.reclaimedMB + '</b> MB',
          '用时：' + (r.ms ? (r.ms / 1000).toFixed(1) + ' 秒' : '-'),
        ].filter(Boolean).join('<br>');
      }
      if (reloadBatches) reloadBatches();
    };

    const poll = async () => {
      if (stopped) return;
      try {
        const s = await API.get(API_BASE + '/purge/status?jobId=' + encodeURIComponent(jobId));
        if (stopped) return;
        const j = s.job;
        if (!j) { stop(); msgEl.textContent = '❌ 任务已过期（服务可能重启过）'; return; }
        render(j);
        if (j.status !== 'running') onDone(j);
      } catch (e) {
        // 单次失败不终止，继续poll（网络抖动/服务重启中）
      }
    };

    poll();
    timer = setInterval(poll, 700);
  }

  // 从「已完成」弹窗直接展示已有任务（页面刷新后恢复）
  function showProgress(job, reloadBatches) {
    openProgressDialog(job.id, job.type, reloadBatches);
  }

  // ---------------------------------------------------------------------------
  // VACUUM 确认（明确提示卡顿）
  // ---------------------------------------------------------------------------
  function askVacuum(parentClose, reloadBatches) {
    const { box, close } = makeMask(520);
    box.appendChild(modalHead('🗜 收缩数据库文件（VACUUM）', close));

    const body = document.createElement('div');
    body.style.cssText = 'padding:18px;';
    body.innerHTML = `
      <div style="background:#f0f9eb;border-left:4px solid #67c23c;padding:12px 14px;border-radius:4px;
                  font-size:13px;color:#3f8e4f;line-height:1.8;margin-bottom:16px;">
        <b>✅ VACUUM 只整理磁盘碎片，绝不会删除任何一行订单记录。</b><br>
        它只是把数据库文件重新排列一遍，把已删除数据留下的空洞回收，现有数据的行数、内容、统计全部原样保留。
      </div>
      <div style="background:#fdf6ec;border-left:4px solid #e6a23c;padding:12px 14px;border-radius:4px;
                  font-size:13px;color:#8a6d3b;line-height:1.8;margin-bottom:16px;">
        <b>收缩期间系统将会卡顿 1-2 秒，建议低峰期执行。</b><br>
        VACUUM 会重建整个数据库文件以回收已删除数据的空间，期间数据库写入会短暂排队。
        数据量越大耗时越长（当前库越大越明显），但<b>不会丢失任何数据</b>。
      </div>
      <div style="font-size:13px;color:#606266;line-height:1.9;">
        · 执行前会自动检查磁盘空间，不足会直接中止<br>
        · 在独立进程中运行，不会卡死整个网站页面<br>
        · 即使进程被意外中断，数据库也是安全的（SQLite 事务保证）
      </div>
      <div style="margin-top:16px;">
        <input id="__vacPwd" type="password" placeholder="请输入操作口令" autocomplete="off"
               style="width:100%;box-sizing:border-box;padding:8px 11px;border:1px solid #dcdfe6;
                      border-radius:5px;font-size:14px;">
        <div id="__vacErr" style="color:#f56c6c;font-size:12px;min-height:16px;margin-top:8px;"></div>
      </div>
    `;
    box.appendChild(body);

    const foot = document.createElement('div');
    foot.style.cssText = 'padding:14px 18px;border-top:1px solid #ebeef5;display:flex;'
      + 'justify-content:flex-end;gap:10px;';
    foot.innerHTML = '<button type="button" id="__vacCancel" style="' + BTN_GHOST + '">取消</button>'
      + '<button type="button" id="__vacGo" style="' + BTN_PRIMARY + '">开始 VACUUM</button>';
    box.appendChild(foot);

    const pwdEl = body.querySelector('#__vacPwd');
    const errEl = body.querySelector('#__vacErr');
    const goBtn = foot.querySelector('#__vacGo');

    foot.querySelector('#__vacCancel').onclick = close;
    goBtn.onclick = async () => {
      const pwd = pwdEl.value;
      if (!pwd) { errEl.textContent = '请输入操作口令'; return; }
      goBtn.disabled = true;
      goBtn.textContent = '提交中…';
      try {
        const r = await API.post(API_BASE + '/vacuum', { opPassword: pwd });
        if (!r.ok) throw new Error(r.error || 'VACUUM 启动失败');
        close();
        if (typeof parentClose === 'function') parentClose();
        openProgressDialog(r.jobId, 'vacuum', reloadBatches);
      } catch (e) {
        errEl.textContent = e.message;
        goBtn.disabled = false;
        goBtn.textContent = '开始 VACUUM';
      }
    };
  }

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
          <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;">
            <!-- ★ 2026-11-28：数据清理（仅超级管理员可见；后端 roleGate 才是真闸门） -->
            <button id="oihPurgeBtn" style="${BTN_GHOST};border-color:#e6a23c;color:#e6a23c;display:none;">🧹 数据清理</button>
            <button id="oihClearAll" style="${BTN_GHOST};border-color:#f56c6c;color:#f56c6c;">🗑 清空全部导入数据</button>
          </div>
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
          ${r.statsRebuilding ? `<div style="margin-top:9px;padding:7px 10px;background:#ecf5ff;border-radius:4px;font-size:12px;color:#409eff;">
            ℹ️ 统计报表正在后台更新中，稍后刷新「地区分析」即可看到最新统计（不影响本次导入数据）。
          </div>` : ''}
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
            // ★ 2026-11-28：历史清理后标注「已清理」。inserted_rows 保留原值（批次统计信息），
            //   purged_rows 记录其中有多少行已被清理，避免「显示成功 N 行却查不到数据」的误解。
            const purged = Number(b.purged_rows) || 0;
            const isPurged = purged > 0;
            const statusCell = isPurged
              ? `<span title="清理时间：${esc(b.purged_at || '')}">🗄 已清理</span>`
              : (b.status === 'done' ? '✅ 完成' : esc(b.status));
            const insertedCell = isPurged
              ? `${b.inserted_rows.toLocaleString()}<br><span style="font-size:11px;color:#e6a23c;">（已清理 ${purged.toLocaleString()}）</span>`
              : b.inserted_rows.toLocaleString();
            return `
            <tr style="border-bottom:1px solid #ebeef5;${isPurged ? 'background:#fcfcfc;' : ''}">
              <td style="padding:6px 8px;border:1px solid #ebeef5;">#${b.batch_id}</td>
              <td style="padding:6px 8px;border:1px solid #ebeef5;max-width:200px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;${isPurged ? 'color:#909399;' : ''}" title="${esc(b.file_name)}">${esc(b.file_name)}</td>
              <td style="padding:6px 8px;border:1px solid #ebeef5;text-align:center;">${b.platform_count}</td>
              <td style="padding:6px 8px;border:1px solid #ebeef5;text-align:right;">${b.total_rows.toLocaleString()}</td>
              <td style="padding:6px 8px;border:1px solid #ebeef5;text-align:right;color:${isPurged ? '#909399' : '#67c23a'};">${insertedCell}</td>
              <td style="padding:6px 8px;border:1px solid #ebeef5;text-align:right;color:${rejectTotal ? '#e6a23c' : '#909399'};">
                ${rejectTotal ? `<a href="javascript:;" class="oih-view-rejects" data-id="${b.batch_id}" style="color:#e6a23c;font-weight:600;text-decoration:underline;">${rejectTotal.toLocaleString()} 条 ▸</a>` : '0'}
              </td>
              <td style="padding:6px 8px;border:1px solid #ebeef5;text-align:center;">${statusCell}</td>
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

    // ★ 2026-11-28：数据清理（仅超管可见）
    initPurgeUI(panel, loadBatches);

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
          <!-- ★ 2026-11-28：手动重新归类（仅超管可见，onclick 时再校验一次） -->
          <button id="oihQReclass" style="${BTN_GHOST};border-color:#e6a23c;color:#e6a23c;display:none;">🔄 刷新订单分类</button>
        </div>
        <div id="oihQResult"></div>
      </div>`;
    const $ = (s) => panel.querySelector(s);
    // ★ 2026-11-28：keyset 游标翻页（上一页/下一页）——用首末行的 (order_date,row_id) 定位，
    //   不再用 OFFSET 深翻页（实测第1000页要 2200ms）。page 仅作展示用。
    let page = 1, pageSize = 50, total = 0;
    let curCursor = null;        // 当前页游标 { first:{d,id}, last:{d,id} }
    let history = [];            // 游标历史栈，支持「上一页」回退
    let hasMore = false, hasPrev = false;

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
    // ★ 骨架屏 Loading（表格占位动画），避免查询期间白屏
    function skeletonHTML() {
      const shimmer = 'background:linear-gradient(90deg,#f0f2f5 25%,#e6e9ef 50%,#f0f2f5 75%);'
        + 'background-size:200% 100%;animation:oihShimmer 1.3s infinite;border-radius:4px;';
      const cells = [280, 90, 120, 80, 100, 100, 160, 60].map((w) =>
        `<td style="padding:8px;border:1px solid #ebeef5;"><div style="height:12px;width:${w}px;${shimmer}"></div></td>`).join('');
      const rows = Array.from({ length: 6 }, () => `<tr>${cells}</tr>`).join('');
      return `<style>@keyframes oihShimmer{0%{background-position:200% 0}100%{background-position:-200% 0}}</style>
        <div style="padding:6px 0 12px;color:#909399;font-size:13px;">⏳ 正在查询订单数据…</div>
        <div style="border:1px solid #ebeef5;border-radius:6px;overflow:hidden;">
          <table style="width:100%;border-collapse:collapse;"><tbody>${rows}</tbody></table>
        </div>`;
    }
    function doQuery(dir) {
      const p = params(); p.set('page', page); p.set('pageSize', pageSize);
      // ★ dir=next/prev 时带上游标（keyset），首次查询不带 → 走 page=1
      if (dir === 'next' && curCursor) {
        p.set('dir', 'next'); p.set('curDate', curCursor.last.d); p.set('curId', String(curCursor.last.id));
      } else if (dir === 'prev' && history.length) {
        const h = history.pop();
        p.set('dir', 'prev'); p.set('curDate', h.first.d); p.set('curId', String(h.first.id));
      }
      $('#oihQResult').innerHTML = skeletonHTML();
      API.get(API_BASE + '/query?' + p.toString()).then((data) => {
        if (data && data.error && data.pageLimit) { toast(data.error, 'warn'); return; }
        total = data.total;
        hasMore = !!data.hasMore; hasPrev = !!data.hasPrev;
        if (curCursor) history.push(curCursor);   // 记下当前页，供「上一页」回退
        curCursor = data.cursor || null;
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
            <span style="color:#c0c4cc;">（游标翻页 · 最多 100 页，更早历史请用导出）</span>
            <select id="oihPageSize" style="padding:4px 6px;border:1px solid #dcdfe6;border-radius:4px;">
              ${[20, 50, 100].map((n) => `<option value="${n}" ${n === pageSize ? 'selected' : ''}>${n} 条/页</option>`).join('')}
            </select>
            <button id="oihPrev" style="padding:4px 12px;border:1px solid #dcdfe6;border-radius:4px;background:#fff;cursor:pointer;" ${!hasPrev ? 'disabled' : ''}>← 上一页</button>
            <span>第 ${page} 页</span>
            <button id="oihNext" style="padding:4px 12px;border:1px solid #dcdfe6;border-radius:4px;background:#fff;cursor:pointer;" ${!hasMore ? 'disabled' : ''}>下一页 →</button>
          </div>`;
        $('#oihPageSize').onchange = (e) => { pageSize = Number(e.target.value); resetCursor(); doQuery(); };
        $('#oihPrev').onclick = () => { if (hasPrev) { page = Math.max(1, page - 1); doQuery('prev'); } };
        $('#oihNext').onclick = () => { if (hasMore) { page = page + 1; doQuery('next'); } };
      }).catch((e) => {
        $('#oihQResult').innerHTML = `<div style="padding:24px;text-align:center;color:#f56c6c;">❌ 查询失败：${esc(e.message)}</div>`;
      });
    }
    function resetCursor() { page = 1; curCursor = null; history = []; }
    $('#oihQBtn').onclick = () => { resetCursor(); doQuery(); };
    $('#oihQ').onkeydown = (e) => { if (e.key === 'Enter') { resetCursor(); doQuery(); } };
    $('#oihQReset').onclick = () => {
      $('#oihQ').value = '';
      $('#oihQOwner').value = '';
      $('#oihQPlatform').value = '';
      $('#oihQCarrier').value = '';
      $('#oihQRegion').value = '';
      $('#oihQStart').value = '';
      $('#oihQEnd').value = '';
      resetCursor(); doQuery();
    };
    $('#oihQExport').onclick = () => {
      API.download(API_BASE + '/export?' + params().toString(), '订单导入查询.xlsx')
        .catch((e) => toast('导出失败：' + e.message, 'error'));
    };
    // ★ 2026-11-28：手动重新归类入口（仅超管显示）
    const reclassBtn = $('#oihQReclass');
    if (isSuperAdmin()) {
      reclassBtn.style.display = '';
      reclassBtn.onclick = () => openReclassDialog(() => { resetCursor(); doQuery(); });
    }
    doQuery();
  }

  // =========================================================================
  // 手动重新归类（2026-11-28）
  //  · 弹窗：日期范围（复用页面同款 date input）+ 加粗警告 + 操作口令
  //  · ≤2万行同步返回；>2万行轮询 /refresh-classification/status 进度
  //  · 409 = 已有任务在跑；failed = 子进程异常（明确报错，不让业务员傻等）
  // =========================================================================
  function openReclassDialog(afterDone) {
    const { box, close } = makeMask(560);
    box.appendChild(modalHead('🔄 刷新订单分类 · 重新归类', close));

    const body = document.createElement('div');
    body.style.cssText = 'padding:18px;';
    const today = new Date();
    const monthAgo = new Date(today.getTime() - 29 * 86400000);
    const dstr = (d) => d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
    body.innerHTML = `
      <div style="background:#fdf6ec;border-left:4px solid #e6a23c;padding:10px 14px;border-radius:4px;
                  font-size:13px;color:#8a6d3b;line-height:1.8;margin-bottom:16px;">
        ⚠️ <b>此操作将根据最新的偏远地区和物流规则，重新计算所选日期范围内的订单分类，可能需要几十秒，请耐心等待。</b><br>
        <b style="color:#c45656;">刷新期间请勿在「偏远地区/物流设置」页修改规则，否则可能导致部分数据使用新旧混合规则计算！</b>
      </div>
      <div style="display:flex;gap:10px;align-items:center;flex-wrap:wrap;margin-bottom:14px;">
        <span style="font-size:13px;color:#606266;">日期范围（必填）</span>
        <input id="__rcStart" type="date" value="${dstr(monthAgo)}" style="padding:6px 8px;border:1px solid #dcdfe6;border-radius:4px;font-size:13px;">
        <span style="color:#909399;">~</span>
        <input id="__rcEnd" type="date" value="${dstr(today)}" style="padding:6px 8px;border:1px solid #dcdfe6;border-radius:4px;font-size:13px;">
        <span id="__rcCount" style="font-size:12px;color:#909399;"></span>
      </div>
      <div style="border:1px solid #fbc4c4;background:#fffafa;border-radius:6px;padding:14px;margin-bottom:4px;">
        <div style="font-size:13px;color:#606266;line-height:1.9;margin-bottom:10px;">
          此操作会批量改写订单的分类字段，请输入操作口令确认：
        </div>
        <input id="__rcPwd" type="password" placeholder="操作口令" autocomplete="off"
               style="width:100%;padding:8px 11px;border:1px solid #dcdfe6;border-radius:5px;font-size:14px;">
        <div id="__rcErr" style="color:#f56c6c;font-size:12px;min-height:16px;margin-top:8px;"></div>
      </div>`;
    box.appendChild(body);

    const foot = document.createElement('div');
    foot.style.cssText = 'padding:14px 18px;border-top:1px solid #ebeef5;display:flex;'
      + 'justify-content:flex-end;gap:10px;';
    foot.innerHTML = '<button type="button" id="__rcCancel" style="' + BTN_GHOST + '">取消</button>'
      + '<button type="button" id="__rcGo" style="background:#e6a23c;color:#fff;border:none;'
      + 'border-radius:4px;padding:8px 20px;font-size:14px;cursor:pointer;">确认更新</button>';
    box.appendChild(foot);

    const startEl = body.querySelector('#__rcStart');
    const endEl = body.querySelector('#__rcEnd');
    const cntEl = body.querySelector('#__rcCount');
    const pwdEl = body.querySelector('#__rcPwd');
    const errEl = body.querySelector('#__rcErr');
    const goBtn = foot.querySelector('#__rcGo');
    foot.querySelector('#__rcCancel').onclick = close;

    // 日期变化 → 预估行数提示（让业务员知道量级；接口失败静默）
    let cntTimer = null;
    const askCount = () => {
      clearTimeout(cntTimer);
      cntTimer = setTimeout(() => {
        const s = startEl.value, e2 = endEl.value;
        if (!s || !e2 || s > e2) { cntEl.textContent = ''; return; }
        const p = new URLSearchParams({ start: s, end: e2 });
        API.get(API_BASE + '/refresh-classification/count?' + p.toString())
          .then((d) => { cntEl.textContent = d && d.total != null ? ('范围共 ' + fmtNum(d.total) + ' 单' + (d.total > 20000 ? '（将后台执行）' : '')) : ''; })
          .catch(() => {});
      }, 300);
    };
    startEl.onchange = askCount; endEl.onchange = askCount; askCount();

    goBtn.onclick = async () => {
      errEl.textContent = '';
      const s = startEl.value, e2 = endEl.value;
      if (!s || !e2) { errEl.textContent = '请选择日期范围'; return; }
      if (s > e2) { errEl.textContent = '开始日期不能晚于结束日期'; return; }
      const pwd = pwdEl.value;
      if (!pwd) { errEl.textContent = '请输入操作口令'; return; }
      goBtn.disabled = true;
      goBtn.textContent = '提交中…';
      try {
        const r = await API.post(API_BASE + '/refresh-classification', { startDate: s, endDate: e2, opPassword: pwd });
        if (r.noop) {
          close();
          toast(r.message || '没有需要刷新的数据', 'info');
          return;
        }
        if (r.mode === 'sync') {
          close();
          toast('✅ 刷新完成：共 ' + fmtNum(r.total) + ' 单，更新 ' + fmtNum(r.updated) + ' 单（统计表正在后台重建）', 'success');
          if (afterDone) afterDone();
          return;
        }
        // async：关弹窗换进度条
        openReclassProgress(r.jobId, r.total, afterDone, close);
      } catch (e) {
        errEl.textContent = e.message || '提交失败';
        goBtn.disabled = false;
        goBtn.textContent = '确认更新';
      }
    };
  }

  // 进度弹窗（async 模式轮询；failed 红色醒目提示，绝不傻等）
  function openReclassProgress(jobId, total, afterDone, parentClose) {
    if (parentClose) parentClose();
    const { box, close } = makeMask(560);
    box.appendChild(modalHead('🔄 正在重新归类', close));
    const body = document.createElement('div');
    body.style.cssText = 'padding:22px 18px;';
    body.innerHTML = `
      <div id="__rpMsg" style="font-size:14px;color:#303133;margin-bottom:14px;">准备中…</div>
      <div style="height:10px;background:#e4ecfa;border-radius:5px;overflow:hidden;">
        <div id="__rpBar" style="height:100%;width:0;background:linear-gradient(90deg,#409eff,#67c23a);
                                  border-radius:5px;transition:width .25s;"></div>
      </div>
      <div id="__rpPct" style="font-size:12px;color:#909399;margin-top:8px;text-align:right;">0%</div>
      <div id="__rpDetail" style="font-size:12px;color:#909399;margin-top:14px;line-height:1.8;"></div>`;
    box.appendChild(body);
    const foot = document.createElement('div');
    foot.style.cssText = 'padding:14px 18px;border-top:1px solid #ebeef5;display:flex;justify-content:flex-end;';
    foot.innerHTML = '<button type="button" id="__rpClose" style="' + BTN_GHOST + '">关闭</button>';
    box.appendChild(foot);

    const msgEl = body.querySelector('#__rpMsg');
    const barEl = body.querySelector('#__rpBar');
    const pctEl = body.querySelector('#__rpPct');
    const detEl = body.querySelector('#__rpDetail');
    foot.querySelector('#__rpClose').onclick = () => { stop(); close(); };

    let timer = null, stopped = false;
    const stop = () => { stopped = true; if (timer) { clearInterval(timer); timer = null; } };

    const onDone = (j) => {
      stop();
      if (j.status === 'failed') {
        msgEl.textContent = '❌ 刷新失败：' + (j.error || '子进程异常退出，请稍后重试');
        msgEl.style.color = '#f56c6c';
        barEl.style.background = '#f56c6c';
        barEl.style.width = '100%';
        pctEl.textContent = '';
        detEl.textContent = '本次失败不会损坏数据：已完成批次保留，未处理部分未改动，可直接重试。';
        return;
      }
      barEl.style.width = '100%';
      pctEl.textContent = '100%';
      msgEl.textContent = '✅ 刷新完成';
      msgEl.style.color = '#67c23a';
      detEl.textContent = '统计表正在后台重建，稍后地区分析将展示最新结果。';
      if (afterDone) afterDone();
    };

    const poll = async () => {
      if (stopped) return;
      try {
        const s = await API.get(API_BASE + '/refresh-classification/status');
        if (stopped) return;
        const j = s.job;
        if (!j) { stop(); msgEl.textContent = '❌ 任务已丢失（服务可能重启过），请重新提交'; return; }
        if (j.progress && j.progress.total) {
          barEl.style.width = j.progress.pct + '%';
          pctEl.textContent = j.progress.pct + '%';
          msgEl.textContent = j.message || '正在重算…';
          detEl.textContent = '已处理 ' + fmtNum(j.progress.processed) + ' / ' + fmtNum(j.progress.total)
            + ' 单，已更新 ' + fmtNum(j.progress.updated) + ' 单';
        } else if (j.message) {
          msgEl.textContent = j.message;
        }
        if (j.status !== 'running') onDone(j);
      } catch (e) { /* 单次失败不终止，继续轮询 */ }
    };
    poll();
    timer = setInterval(poll, 1000);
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
            <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap;">
              <h3 style="margin:0;font-size:16px;color:#303133;">📊 申通地区分类分析</h3>
              <!-- ★ 2026-11-28：数据更新时间状态标签（无 stats_meta 时保持空，优雅降级不显示） -->
              <span id="oihStatsTag"></span>
            </div>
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
    // ★ 2026-11-28：渲染「数据更新时间」状态标签
    //   rebuilding → 黄色 ⏳；ready → 绿色 🟢；无 stats_meta → 不显示（优雅降级）
    function renderStatsTag(data) {
      const box = $('#oihStatsTag');
      if (!box) return;
      const sm = data && data.stats_meta;
      if (!sm || !sm.rebuild_status) { box.innerHTML = ''; return; }   // 查不到 → 静默隐藏，不报错
      const st = String(sm.rebuild_status);
      if (st === 'rebuilding') {
        box.innerHTML = '<span style="display:inline-block;padding:3px 9px;border-radius:10px;'
          + 'background:#fdf6ec;color:#b88230;border:1px solid #f5d9a8;font-size:12px;line-height:1.4;">'
          + '⏳ 报表更新中，当前展示为实时统计...</span>';
      } else if (st === 'ready' && sm.last_update_time) {
        box.innerHTML = '<span style="display:inline-block;padding:3px 9px;border-radius:10px;'
          + 'background:#f0f9eb;color:#529b2e;border:1px solid #b7d99e;font-size:12px;line-height:1.4;">'
          + '🟢 数据已更新至：' + esc(sm.last_update_time) + '</span>';
      } else {
        // pending 或其它未知状态：不显示，避免误导
        box.innerHTML = '';
      }
    }

    function load() {
      // ★ 骨架屏 Loading（与集成查询共用同一套 shimmer 动画）
      $('#oihDashCards').innerHTML = `
        <style>@keyframes oihShimmer{0%{background-position:200% 0}100%{background-position:-200% 0}}</style>
        <div style="color:#909399;font-size:13px;margin-bottom:12px;">⏳ 正在汇总地区分析…</div>
        <div style="display:flex;gap:12px;flex-wrap:wrap;">
          ${[1,2,3].map((n) => `<div style="flex:1 1 180px;height:76px;border:1px solid #ebeef5;border-radius:6px;padding:14px;">
            <div style="height:12px;width:60%;margin-bottom:10px;background:linear-gradient(90deg,#f0f2f5 25%,#e6e9ef 50%,#f0f2f5 75%);background-size:200% 100%;animation:oihShimmer 1.3s infinite;border-radius:4px;"></div>
            <div style="height:20px;width:40%;background:linear-gradient(90deg,#f0f2f5 25%,#e6e9ef 50%,#f0f2f5 75%);background-size:200% 100%;animation:oihShimmer 1.3s infinite;border-radius:4px;"></div>
          </div>`).join('')}
        </div>`;
      $('#oihDashProvince').innerHTML = '';
      API.get(API_BASE + '/dashboard?' + params().toString()).then((data) => {
        renderStatsTag(data);          // ★ 数据更新时间标签
        dashCache = data; render(data);
      }).catch((e) => {
        const tag = $('#oihStatsTag'); if (tag) tag.innerHTML = '';   // 失败时也不留旧标签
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
