const ExcelJS = require('exceljs');
const fs = require('fs');
(async () => {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.readFile('/tmp/v80.xlsx');
  for (const name of ['货品汇总', '数量汇总', '盘点明细']) {
    const ws = wb.getWorksheet(name);
    const first = [];
    for (let c = 1; c <= 3; c++) first.push(ws.getRow(1).getCell(c).value);
    console.log(name + ' -> 首行前3列: ' + JSON.stringify(first));
  }
})().catch(e => { console.error('ERR', e.message); process.exit(1); });
