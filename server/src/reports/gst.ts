import { many, type Db } from '../db/client';
import { HEADS, setOff, type Head, type HeadTotals } from '../tax/setoff';

/**
 * How an outward supply is reported: zero-rated (exports, place of supply outside India, supplies to an SEZ; with or
 * without IGST), nil-rated / exempt (no GST on the line; non-GST supplies land here too), or taxable. SQL over
 * voucher_tax_lines tl, vouchers v and counterparties cp.
 */
const CATEGORY = `CASE WHEN cp.gst_reg_type IN ('SEZ','OVERSEAS') OR v.place_of_supply IN ('96','97') THEN 'ZERO_RATED'
                       WHEN tl.component = 'NONE' THEN 'NIL_EXEMPT' ELSE 'TAXABLE' END`;

type Category = 'TAXABLE' | 'ZERO_RATED' | 'NIL_EXEMPT';
interface Supplies { taxableMinor: bigint; igstMinor: bigint; cgstMinor: bigint; sgstMinor: bigint; cessMinor: bigint }

/** Output vs input tax for a period, by component and rate — the numbers behind GSTR-3B. */
export async function gstSummary(db: Db, companyId: string, from: string, to: string) {
  const rows = await many<{ direction: 'INPUT' | 'OUTPUT'; component: string; rate_ppm: number; reverse_charge: boolean; itc_eligible: boolean; taxable: bigint; tax: bigint }>(db,
    `SELECT direction, component, rate_ppm, reverse_charge, itc_eligible,
            SUM(taxable_minor)::bigint AS taxable, SUM(tax_minor)::bigint AS tax
       FROM voucher_tax_lines
      WHERE company_id = $1 AND voucher_date BETWEEN $2 AND $3
      GROUP BY direction, component, rate_ppm, reverse_charge, itc_eligible
      ORDER BY direction DESC, component, rate_ppm`, [companyId, from, to]);
  const totals = Object.fromEntries(HEADS.map((c) => [c, {
    outputMinor: rows.filter((r) => r.component === c && r.direction === 'OUTPUT').reduce((s, r) => s + r.tax, 0n),
    rcmMinor: rows.filter((r) => r.component === c && r.direction === 'INPUT' && r.reverse_charge).reduce((s, r) => s + r.tax, 0n),
    itcMinor: rows.filter((r) => r.component === c && r.direction === 'INPUT' && r.itc_eligible).reduce((s, r) => s + r.tax, 0n),
  }])) as Record<Head, HeadTotals>;
  // netPayableMinor is the cash to pay for the head after the legal set-off order (see tax/setoff.ts).
  const byComponent = setOff(totals)
    .map((r) => ({ ...r, netPayableMinor: r.cashMinor }))
    .filter((r) => r.outputMinor || r.rcmMinor || r.itcMinor);

  // Taxable value sits once per line: on the IGST or CGST part of a taxed line, on the NONE part of an untaxed one.
  const sales = await many<{ kind: string; category: Category; supply: string; ratePpm: number; taxableMinor: bigint; taxMinor: bigint }>(db,
    `SELECT CASE WHEN cp.gstin IS NULL THEN 'B2C' ELSE 'B2B' END AS kind,
            ${CATEGORY} AS category,
            CASE WHEN tl.component = 'IGST'
                   OR (tl.component = 'NONE' AND (cp.gst_reg_type IN ('SEZ','OVERSEAS') OR v.place_of_supply <> c.state_code))
                 THEN 'INTER' ELSE 'INTRA' END AS supply,
            CASE WHEN tl.component IN ('IGST','NONE') THEN tl.rate_ppm ELSE tl.rate_ppm * 2 END AS "ratePpm",
            COALESCE(SUM(tl.taxable_minor) FILTER (WHERE tl.component IN ('IGST','CGST','NONE')), 0)::bigint AS "taxableMinor",
            SUM(tl.tax_minor)::bigint AS "taxMinor"
       FROM voucher_tax_lines tl JOIN vouchers v ON v.id = tl.voucher_id JOIN companies c ON c.id = tl.company_id
       LEFT JOIN counterparties cp ON cp.id = v.counterparty_id
      WHERE tl.company_id = $1 AND tl.voucher_date BETWEEN $2 AND $3 AND tl.direction = 'OUTPUT' AND tl.component <> 'CESS'
      GROUP BY 1, 2, 3, 4
      ORDER BY 1, 2 DESC, 3, 4`, [companyId, from, to]);

  // GSTR-3B 3.1 (a) taxable, (b) zero-rated, (c) nil-rated and exempt outward supplies, with tax by head.
  const outward = await many<{ category: Category; component: string; taxable: bigint; tax: bigint }>(db,
    `SELECT ${CATEGORY} AS category, tl.component, SUM(tl.taxable_minor)::bigint AS taxable, SUM(tl.tax_minor)::bigint AS tax
       FROM voucher_tax_lines tl JOIN vouchers v ON v.id = tl.voucher_id
       LEFT JOIN counterparties cp ON cp.id = v.counterparty_id
      WHERE tl.company_id = $1 AND tl.voucher_date BETWEEN $2 AND $3 AND tl.direction = 'OUTPUT'
      GROUP BY 1, 2`, [companyId, from, to]);
  const supplies = (cat: Category): Supplies => {
    const of = outward.filter((r) => r.category === cat);
    const tax = (...cs: string[]) => of.filter((r) => cs.includes(r.component)).reduce((s, r) => s + r.tax, 0n);
    return {
      taxableMinor: of.filter((r) => ['IGST', 'CGST', 'NONE'].includes(r.component)).reduce((s, r) => s + r.taxable, 0n),
      igstMinor: tax('IGST'), cgstMinor: tax('CGST'), sgstMinor: tax('SGST', 'UTGST'), cessMinor: tax('CESS'),
    };
  };

  // GSTR-3B Table 5: nil-rated, exempt and non-GST inward supplies, inter-state and intra-state (by the supplier's state).
  const inward = await many<{ supply: 'INTER' | 'INTRA'; taxable: bigint }>(db,
    `SELECT CASE WHEN cp.gst_reg_type IN ('SEZ','OVERSEAS') OR cp.state_code <> c.state_code THEN 'INTER' ELSE 'INTRA' END AS supply,
            SUM(tl.taxable_minor)::bigint AS taxable
       FROM voucher_tax_lines tl JOIN vouchers v ON v.id = tl.voucher_id JOIN companies c ON c.id = tl.company_id
       LEFT JOIN counterparties cp ON cp.id = v.counterparty_id
      WHERE tl.company_id = $1 AND tl.voucher_date BETWEEN $2 AND $3 AND tl.direction = 'INPUT' AND tl.component = 'NONE'
      GROUP BY 1`, [companyId, from, to]);

  return {
    from, to,
    lines: rows.map((r) => ({
      direction: r.direction, component: r.component, ratePpm: r.rate_ppm, reverseCharge: r.reverse_charge,
      itcEligible: r.itc_eligible, taxableMinor: r.taxable, taxMinor: r.tax,
    })),
    byComponent,
    netPayableMinor: byComponent.reduce((s, r) => s + r.cashMinor, 0n),
    carryForwardMinor: byComponent.reduce((s, r) => s + r.carryForwardMinor, 0n),
    salesByRate: sales,
    gstr3b: {
      outwardTaxable: supplies('TAXABLE'),
      outwardZeroRated: supplies('ZERO_RATED'),
      outwardNilExempt: supplies('NIL_EXEMPT'),
      inwardNilExempt: {
        interStateMinor: inward.find((r) => r.supply === 'INTER')?.taxable ?? 0n,
        intraStateMinor: inward.find((r) => r.supply === 'INTRA')?.taxable ?? 0n,
      },
    },
  };
}
