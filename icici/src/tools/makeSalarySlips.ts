/**
 * Makes the salary slip PDFs of one month, for every salary marked paid; running it again replaces them. Employees download them from their
 * profile.
 *
 *   npm run salary-slips -- --month=2026-11 [--user=<username>]
 */
import 'dotenv/config';
import Mongo from './mongo';
import { generateSalarySlips } from '../salarySlip';
import { employeeEmail } from '../employee';

async function main(): Promise<void> {
    const arg = (name: string) => process.argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);
    const month = arg('month');
    if (!month) { console.error('usage: npm run salary-slips -- --month=YYYY-MM [--user=<username>]'); process.exitCode = 1; return; }
    const username = arg('user');
    await Mongo.init();
    const out = await generateSalarySlips(month, username ? employeeEmail(username.toLowerCase()) : undefined);
    for (const g of out.generated) console.log(`made     ${g.user}  ${g.filename}`);
    for (const s of out.skipped) console.log(`skipped  ${s.user}  (${s.reason})`);
    if (!out.generated.length && !out.skipped.length) console.log(`no salary records for ${month}`);
}

main().catch((e) => { console.error(e?.message ?? e); process.exitCode = 1; }).finally(() => Mongo.getInstance()?.close().catch(() => undefined)).finally(() => setTimeout(() => process.exit(), 200));
