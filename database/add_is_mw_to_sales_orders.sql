-- Add is_mw column to sales_orders table for orange row highlight (no row pinning)
ALTER TABLE sales_orders
  ADD COLUMN is_mw TINYINT(1) NOT NULL DEFAULT 0;
