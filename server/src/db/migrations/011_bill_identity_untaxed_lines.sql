-- Two additions, both safe to re-run and neither touching a stored row.
--
-- 1. A bill is (party ledger, bill ref, bill date), not just (ledger, ref): a supplier restarts invoice numbers every
--    financial year, so "101" of May 2025 and "101" of May 2026 are two bills. bill_lines is bill_allocations plus
--    bill_key, the date of the bill each row belongs to:
--      * a new bill (NEW_REF) or an advance keys itself by its own bill_date;
--      * an Agst Ref carries the date of the bill it settles. Rows written before this change may carry their own
--        voucher date instead (credit and debit notes did), so an Agst Ref is matched to the latest bill of that ref
--        dated on or before it, else to the earliest one;
--      * On Account rows, and an Agst Ref with no bill at all, have no key (they group by ref, as before).
CREATE OR REPLACE VIEW bill_lines AS
SELECT ba.id, ba.company_id, ba.ledger_entry_id, ba.ledger_id, ba.bill_ref, ba.alloc_type, ba.amount_minor,
       ba.bill_date, ba.due_date,
       CASE
         WHEN ba.alloc_type IN ('NEW_REF', 'ADVANCE') THEN ba.bill_date
         WHEN ba.alloc_type = 'AGST_REF' THEN COALESCE(
           (SELECT max(o.bill_date) FROM bill_allocations o
             WHERE o.company_id = ba.company_id AND o.ledger_id = ba.ledger_id AND o.bill_ref = ba.bill_ref
               AND o.alloc_type IN ('NEW_REF', 'ADVANCE') AND o.bill_date <= ba.bill_date),
           (SELECT min(o.bill_date) FROM bill_allocations o
             WHERE o.company_id = ba.company_id AND o.ledger_id = ba.ledger_id AND o.bill_ref = ba.bill_ref
               AND o.alloc_type IN ('NEW_REF', 'ADVANCE')))
       END AS bill_key
  FROM bill_allocations ba;

-- 2. Lines of a sale or purchase that carry no GST (nil-rated, exempt, zero-rated under LUT, SEZ without tax) are
--    recorded as a tax line with component NONE, rate 0 and tax 0, on the line's sales or purchase ledger, so GSTR-3B
--    3.1(b)/(c), Table 5 and GSTR-1 see their value. Only the CHECK on component widens.
DO $$
DECLARE c text;
BEGIN
  FOR c IN SELECT conname FROM pg_constraint
            WHERE conrelid = 'voucher_tax_lines'::regclass AND contype = 'c' AND pg_get_constraintdef(oid) LIKE '%component%'
  LOOP
    EXECUTE format('ALTER TABLE voucher_tax_lines DROP CONSTRAINT %I', c);
  END LOOP;
END $$;
ALTER TABLE voucher_tax_lines ADD CONSTRAINT voucher_tax_lines_component_check
  CHECK (component IN ('CGST', 'SGST', 'UTGST', 'IGST', 'CESS', 'NONE'));
