#!/bin/bash
sqlite3 /var/lib/light-erp/erp.db "SELECT menu_id, menu_code, parent_id, sort, group_name FROM menus WHERE menu_code IN ('stocktake','sima_jd','ocean_crab','docs') ORDER BY menu_id;"
echo "--- role_menus for these ---"
sqlite3 /var/lib/light-erp/erp.db "SELECT rm.role_id, rm.menu_id, m.menu_code FROM role_menus rm JOIN menus m ON m.menu_id=rm.menu_id WHERE m.menu_code IN ('stocktake','sima_jd','ocean_crab') ORDER BY rm.role_id, rm.menu_id;"
echo "--- fingerprint ---"
sqlite3 /var/lib/light-erp/erp.db "SELECT * FROM _erp_migrations WHERE fingerprint='move_to_docs_20261126';"
