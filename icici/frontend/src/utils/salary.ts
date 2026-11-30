export const EARNING_FIELDS = [['basic', 'Basic'], ['hra', 'HRA'], ['otherAllowance', 'Other allowance']] as const;
export const DEDUCTION_FIELDS = [['pf', 'PF'], ['professionalTax', 'Professional tax'], ['tds', 'TDS']] as const;
export const SALARY_FIELDS = [...EARNING_FIELDS, ...DEDUCTION_FIELDS];
export type SalaryField = typeof SALARY_FIELDS[number][0];
export type SalaryStructure = Record<SalaryField, number>;

export interface SalaryRow {
  _id: string;
  user: string;
  username?: string;
  name?: string;
  month: string; // YYYY-MM
  earnings: { basic: number; hra: number; otherAllowance: number };
  deductions: { pf: number; professionalTax: number; tds: number };
  gross: number;
  totalDeductions: number;
  net: number;
  status: 'pending' | 'paid';
  paidOn?: string;
  paymentRef?: string;
  hasSlip: boolean;
}

export const rupees = (n: number) => `₹${n.toLocaleString('en-IN', { maximumFractionDigits: 2 })}`;
export const monthLabel = (month: string) => new Date(`${month}-01T00:00:00Z`).toLocaleDateString('en-IN', { month: 'short', year: 'numeric', timeZone: 'UTC' });
