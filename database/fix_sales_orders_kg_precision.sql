-- ============================================================
-- Fix kg_dzn and total_kg precision in sales_orders table
-- to match inventory_items (DECIMAL(15,6)) and invoice_items (DECIMAL(10,3))
-- ============================================================
-- Problem: sales_orders.kg_dzn was DECIMAL(10,2)
--   → 3.396 was rounded to 3.40 in MySQL, causing rate/total mismatches vs SI!
-- Fix:
--   kg_dzn   -> DECIMAL(15, 6) (matches inventory_items.kg_dzn)
--   total_kg -> DECIMAL(10, 3) (matches invoice_items.total_weight / 3-decimal UI)
-- ============================================================

ALTER TABLE sales_orders
  MODIFY COLUMN kg_dzn    DECIMAL(15, 6),
  MODIFY COLUMN total_kg  DECIMAL(10, 3);

-- Verify:
-- SHOW COLUMNS FROM sales_orders WHERE Field IN ('kg_dzn', 'total_kg', 'rate_pcs', 'total_rs');
