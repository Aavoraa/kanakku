-- What a printed invoice carries beyond the books: the business's address, contact, bank details, logo and terms,
-- and a party's legal name, full address, email and usual ship-to address. Kept as JSON so another printed field
-- needs no schema change (ledger/invoice-details.ts checks what goes in). Safe to re-run.
ALTER TABLE companies ADD COLUMN IF NOT EXISTS profile jsonb NOT NULL DEFAULT '{}';
ALTER TABLE counterparties ADD COLUMN IF NOT EXISTS contact jsonb NOT NULL DEFAULT '{}';
