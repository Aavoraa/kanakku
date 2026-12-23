import { describe, expect, it } from 'vitest';
import ExcelJS from 'exceljs';
import { reportXlsx } from '../src/reports/export';

describe('report export to Excel', () => {
  it('turns on-screen amounts into numbers, keeps Dr/Cr, and never makes formulas', async () => {
    const { file, name } = await reportXlsx({
      title: 'Trial Balance', subtitle: 'as at 31-Mar-27', company: 'Sharma Building Supplies',
      tables: [{ title: 'Ledgers', head: [['Particulars', 'Debit ₹', 'Credit ₹']],
        body: [['HDFC Bank', '5,65,000.00', ''], ['Sales', '', '1,23,456.50'], ['=HYPERLINK("http://x")', '12,000.00 Dr', '-450.00'], ['Rate', '18%', '2026']],
        foot: [['Total', '5,77,000.00', '1,23,006.50']] }],
    });
    expect(name).toBe('Trial Balance as at 31-Mar-27.xlsx');
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(file as unknown as ArrayBuffer);
    const ws = wb.worksheets[0];
    const find = (text: string) => { let at: ExcelJS.Row | null = null; ws.eachRow((r) => { if (r.getCell(1).value === text) at = r; }); return at as unknown as ExcelJS.Row; };
    expect(ws.getRow(1).getCell(1).value).toBe('Sharma Building Supplies');
    expect(find('HDFC Bank').getCell(2).value).toBe(565000);
    expect(find('Sales').getCell(3).value).toBe(123456.5);
    const evil = find('=HYPERLINK("http://x")');
    expect(evil.getCell(1).value).toBe('=HYPERLINK("http://x")');   // plain text, not { formula }
    expect(evil.getCell(2).value).toBe(12000);
    expect(evil.getCell(2).numFmt).toContain('"Dr"');
    expect(evil.getCell(3).value).toBe(-450);
    expect(find('Rate').getCell(2).value).toBeCloseTo(0.18);
    expect(find('Total').getCell(2).font?.bold).toBe(true);
  });

  it('refuses an empty export', async () => {
    await expect(reportXlsx({ title: 'X', tables: [] })).rejects.toThrow(/Nothing to export/);
  });
});
