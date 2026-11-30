// The salary components of the offer letter and payslip (src/salaryAmounts.ts).
export const STRUCTURE_FIELDS = [['basic', 'Basic pay'], ['vda', 'VDA'], ['internetAllowance', 'Internet / WFH allowance']] as const;
export type StructureField = typeof STRUCTURE_FIELDS[number][0];
export type SalaryStructure = Record<StructureField, number>;
/** The template's Tamil Nadu Zone A figures, offered as the starting values for a new employee. */
export const DEFAULT_STRUCTURE: SalaryStructure = { basic: 6829, vda: 7353, internetAllowance: 818 };

export interface SalaryRow {
  _id: string;
  month: string; // YYYY-MM
  earnings: SalaryStructure & { bonus: number };
  deductions: { epf: number; esic: number; professionalTax: number; otherDeductions: number };
  gross: number;
  totalDeductions: number;
  net: number;
  paidDays: number;
  totalDays: number;
  paidOn: string;
  paymentMode: string;
  paymentRef?: string;
  hasSlip: boolean;
}

export interface ReviewRow {
  user: string;
  username: string;
  name: string;
  employeeId: string;
  dateOfJoining: string;
  structure: SalaryStructure;
  paidDays: number;
  released: SalaryRow | null;
}

export const rupees = (n: number) => `₹${n.toLocaleString('en-IN', { maximumFractionDigits: 2 })}`;
export const monthLabel = (month: string) => new Date(`${month}-01T00:00:00Z`).toLocaleDateString('en-IN', { month: 'short', year: 'numeric', timeZone: 'UTC' });
export const structureGross = (s: SalaryStructure) => STRUCTURE_FIELDS.reduce((sum, [k]) => sum + Math.round(s[k] * 100), 0) / 100;
/** The pay lost for unpaid days, as the server computes it (pro rata on the monthly structure). */
export const lossOfPay = (monthlyGross: number, paidDays: number, totalDays: number) => Math.round(((monthlyGross * (totalDays - paidDays)) / totalDays) * 100) / 100;
