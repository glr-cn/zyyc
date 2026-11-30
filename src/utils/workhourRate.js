// ============================================================================
//  工时费率统一定义（单一来源）
//  ----------------------------------------------------------------------------
//  供经营看板(dashboard.js)与工时汇总(analytics.js)共同引用，杜绝两处费率漂移。
//  费率口径：
//    - 后勤「管理人员」项目 → 60 元/小时
//    - 发货/收货/库内 + 后勤其余项目 → 17 元/小时
//  成本 = 总工时(main+other+shared) × 本文件 calcRate(work_type, project)
// ============================================================================
'use strict';

const RATE_MANAGER = 60;   // 后勤"管理人员" → 60元/小时
const RATE_NORMAL = 17;    // 发货/收货/库内 + 后勤的"制单人员"/"其他" → 17元/小时

function calcRate(workType, project) {
  if (workType === '后勤' && project === '管理人员') return RATE_MANAGER;
  return RATE_NORMAL;
}

module.exports = { RATE_MANAGER, RATE_NORMAL, calcRate };
