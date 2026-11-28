SELECT expected_qty, COUNT(*) as cnt FROM crab_card_orders GROUP BY expected_qty ORDER BY expected_qty DESC LIMIT 10;
SELECT id, so_no, expected_qty, assigned_qty FROM crab_card_orders WHERE archived=0 LIMIT 10;
PRAGMA table_info(crab_card_orders);
