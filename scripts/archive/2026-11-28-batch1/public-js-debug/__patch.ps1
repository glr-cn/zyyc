$f = 'D:\数据中心网站\light-erp\public\js\stocktake.js'
$c = [IO.File]::ReadAllText($f)
$old = @"
      // th 激活态
      host.querySelectorAll('th.st-filterable').forEach((th) => {
        const ck = th.dataset.col;
        if (filterState[ck] && filterState[ck].size > 0) th.classList.add('st-filter-active');
        else th.classList.remove('st-filter-active');
      });
"@
$new = @"
      // th 激活态
      host.querySelectorAll('th.st-filterable').forEach((th) => {
        const ck = th.dataset.col;
        if (filterState[ck] && filterState[ck].size > 0) th.classList.add('st-filter-active');
        else th.classList.remove('st-filter-active');
      });
      // ★ 可见行数提示：让用户直接看到筛选效果
      const allTr = tbody.querySelectorAll('tr');
      const visible = Array.from(allTr).filter((t) => t.style.display !== 'none').length;
      const total = allTr.length;
      let hint = host.querySelector('.st-filter-hint');
      const hasActive = Object.keys(filterState).some((k) => filterState[k] && filterState[k].size > 0);
      if (!hint) {
        hint = document.createElement('div');
        hint.className = 'st-filter-hint';
        hint.style.cssText = 'padding:6px 10px;margin:6px 0;font-size:13px;background:#eff6ff;color:#1e40af;border-radius:4px;display:none;';
        const table = host.querySelector('.st-table');
        if (table && table.parentNode) table.parentNode.insertBefore(hint, table);
      }
      if (hasActive && visible !== total) {
        hint.style.display = '';
        hint.textContent = '📋 筛选后显示 ' + visible + ' / ' + total + ' 行 （表头点 ▾ 可调整筛选条件）';
      } else if (hasActive) {
        hint.style.display = '';
        hint.textContent = '📋 当前筛选条件下全部 ' + visible + ' 行均匹配';
      } else {
        hint.style.display = 'none';
      }
"@
if (-not $c.Contains($old)) { Write-Host "OLD NOT FOUND"; exit 1 }
$c = $c.Replace($old, $new)
[IO.File]::WriteAllText($f, $c, [Text.UTF8Encoding]::new($false))
Write-Host "OK"
