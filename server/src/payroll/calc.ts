/**
 * One employee's pay for a month, in paise. Statutory rules as they stand (check the notifications when they change):
 *  - PF: employee 12% of PF wages (basic), on at most Rs 15,000 unless the employee contributes on full basic.
 *    Employer 12% of the same: Pension (EPS) 8.33% of wages up to Rs 15,000 (so at most Rs 1,250), the rest to EPF.
 *  - ESI: while the monthly gross salary is Rs 21,000 or less: employee 0.75%, employer 3.25% of gross earned,
 *    each rounded up to the next rupee.
 *  - Professional tax ("AUTO"): Maharashtra — up to Rs 7,500 nil, up to Rs 10,000 Rs 175, above Rs 200 (Rs 300 in
 *    February); Karnataka — Rs 200 from a gross of Rs 25,000. Other states: a fixed amount set on the employee.
 *  - TDS on salary: the monthly amount set on the employee (it depends on their declarations and regime).
 * Amounts are rounded to whole rupees, as salaries are paid.
 */
export interface Structure { basicMinor: bigint; hraMinor: bigint; specialMinor: bigint; otherMinor: bigint; pfOn: boolean; pfFullBasic: boolean; esiOn: boolean; ptMode: 'AUTO' | 'FIXED' | 'NONE'; ptFixedMinor: bigint; tdsMinor: bigint }
export interface Payslip {
  earnings: { basic: bigint; hra: bigint; special: bigint; other: bigint };
  grossMinor: bigint; pfWageMinor: bigint;
  pfEmployeeMinor: bigint; epsMinor: bigint; epfEmployerMinor: bigint;
  esiEmployeeMinor: bigint; esiEmployerMinor: bigint; ptMinor: bigint; tdsMinor: bigint; otherDeductionMinor: bigint;
  deductionsMinor: bigint; netMinor: bigint; employerCostMinor: bigint;
}

const RUPEE = 100n;
const roundRupee = (m: bigint) => ((m + 50n) / RUPEE) * RUPEE;                          // nearest rupee (m >= 0)
const ceilRupee = (m: bigint) => ((m + 99n) / RUPEE) * RUPEE;
/** pct in basis points of a hundredth: 1200 = 12.00%. */
const pctOf = (m: bigint, hundredthsOfPct: bigint) => (m * hundredthsOfPct) / 10000n;

export function ptAuto(stateCode: string, grossMinor: bigint, month: number): bigint {
  const g = grossMinor / RUPEE;
  if (stateCode === '27') return g <= 7500n ? 0n : g <= 10000n ? 17500n : month === 2 ? 30000n : 20000n;
  if (stateCode === '29') return g >= 25000n ? 20000n : 0n;
  return 0n;
}

export function computePayslip(s: Structure, o: { paidDays: number; daysInMonth: number; stateCode: string; month: number; otherDeductionMinor?: bigint }): Payslip {
  if (!(o.paidDays >= 0 && o.paidDays <= o.daysInMonth)) throw new Error('Paid days must be between 0 and the days in the month');
  // Paid days in hundredths, so half days work exactly.
  const paid = BigInt(Math.round(o.paidDays * 100)), whole = BigInt(o.daysInMonth * 100);
  const earn = (m: bigint) => roundRupee((m * paid) / whole);
  const earnings = { basic: earn(s.basicMinor), hra: earn(s.hraMinor), special: earn(s.specialMinor), other: earn(s.otherMinor) };
  const gross = earnings.basic + earnings.hra + earnings.special + earnings.other;
  const ceiling = 15000n * RUPEE;
  const pfWage = s.pfOn ? (s.pfFullBasic ? earnings.basic : (earnings.basic < ceiling ? earnings.basic : ceiling)) : 0n;
  const pfEmp = roundRupee(pctOf(pfWage, 1200n));
  const epsBase = pfWage < ceiling ? pfWage : ceiling;
  let eps = roundRupee(pctOf(epsBase, 833n));
  if (eps > 125000n) eps = 125000n;
  const pfEr = roundRupee(pctOf(pfWage, 1200n));
  const epfEr = pfEr - eps;
  // ESI eligibility follows the full monthly gross in the structure, not a short month's pay.
  const fullGross = s.basicMinor + s.hraMinor + s.specialMinor + s.otherMinor;
  const esi = s.esiOn && fullGross <= 21000n * RUPEE && gross > 0n;
  const esiEmp = esi ? ceilRupee(pctOf(gross, 75n)) : 0n;
  const esiEr = esi ? ceilRupee(pctOf(gross, 325n)) : 0n;
  const pt = gross === 0n || s.ptMode === 'NONE' ? 0n : s.ptMode === 'FIXED' ? s.ptFixedMinor : ptAuto(o.stateCode, gross, o.month);
  const tds = gross === 0n ? 0n : s.tdsMinor;
  const other = o.otherDeductionMinor ?? 0n;
  const deductions = pfEmp + esiEmp + pt + tds + other;
  return {
    earnings, grossMinor: gross, pfWageMinor: pfWage, pfEmployeeMinor: pfEmp, epsMinor: eps, epfEmployerMinor: epfEr,
    esiEmployeeMinor: esiEmp, esiEmployerMinor: esiEr, ptMinor: pt, tdsMinor: tds, otherDeductionMinor: other,
    deductionsMinor: deductions, netMinor: gross - deductions, employerCostMinor: gross + pfEr + esiEr,
  };
}
