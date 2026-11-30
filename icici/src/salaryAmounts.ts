/** Salary amounts: the components of the offer letter and payslip templates, and their totals (pure; used by employee.ts and salary.ts). */

/** The monthly structure an employee is hired on. */
export const STRUCTURE_KEYS = ['basic', 'vda', 'internetAllowance'] as const;
export const EARNING_KEYS = [...STRUCTURE_KEYS, 'bonus'] as const;
export const DEDUCTION_KEYS = ['epf', 'esic', 'professionalTax', 'otherDeductions'] as const;
export type SalaryStructure = Record<typeof STRUCTURE_KEYS[number], number>;
export type Earnings = Record<typeof EARNING_KEYS[number], number>;
export type Deductions = Record<typeof DEDUCTION_KEYS[number], number>;

/** An error a route answers with this status. */
export class SalaryError extends Error {
    constructor(message: string, public readonly status = 400) { super(message); }
}

export const paise = (n: number) => Math.round(n * 100);

export function amounts<K extends string>(source: any, keys: readonly K[]): Record<K, number> {
    const out = {} as Record<K, number>;
    for (const k of keys) {
        const v = source?.[k];
        if (typeof v !== 'number' || !Number.isFinite(v) || v < 0 || v > 100_000_000) throw new SalaryError(`${k} must be an amount of 0 or more`);
        out[k] = paise(v) / 100;
    }
    return out;
}

export const sumOf = (o: Record<string, number>): number => Object.values(o).reduce((s, v) => s + paise(v), 0) / 100;

export function parseStructure(body: unknown): SalaryStructure {
    const s = amounts(body, STRUCTURE_KEYS);
    if (!(sumOf(s) > 0)) throw new SalaryError('The monthly salary must be more than 0');
    return s;
}

export function salaryTotals(earnings: Earnings, deductions: Deductions): { gross: number; totalDeductions: number; net: number } {
    const gross = sumOf(amounts(earnings, EARNING_KEYS)), totalDeductions = sumOf(amounts(deductions, DEDUCTION_KEYS));
    if (paise(totalDeductions) > paise(gross)) throw new SalaryError('Deductions cannot be more than the earnings');
    return { gross, totalDeductions, net: (paise(gross) - paise(totalDeductions)) / 100 };
}

/** The pay lost for the unpaid days of a month, pro rata on the monthly structure. */
export function lossOfPay(monthlyGross: number, paidDays: number, totalDays: number): number {
    return paise((monthlyGross * (totalDays - paidDays)) / totalDays) / 100;
}
