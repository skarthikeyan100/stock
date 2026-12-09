/**
 * The shared entry of the four continuous hedge strategies: the root side is chosen only when PCR and the order-book surplus favour the same side.
 * Run: npx tsc, then: node ./dist/test/entrySignal.test.js
 */
import ContractSelection from '../strategy/ContractSelection';

function assert(condition: boolean, message: string) {
    console.log(`  ${condition ? 'PASS' : 'FAIL'}: ${message}`);
    if (!condition) process.exitCode = 1;
}

const ops: any = { pickContract: async (_u: string, _spot: number, right: string) => ({ tradingSymbol: `N${right}`, right }) };
function make(pcr: 'CE' | 'PE' | null, book: { side: 'CE' | 'PE' | null } | Error) {
    const s: any = new ContractSelection({ userId: 'E1' } as any);
    s.getCachedDirectionByPcr = async () => pcr;
    s.getDirectionBySurplus = async () => { if (book instanceof Error) throw book; return { ...book, ce: 5, pe: 3 }; };
    return s as ContractSelection & { entrySignalAt: number };
}
const pick = (s: any) => s.getContractByPcrAndSurplus(25000, Date.now(), '[T]', ops, 100, undefined);

(async () => {
    console.log('PCR and surplus agree');
    let r = await pick(make('PE', { side: 'PE' }));
    assert(r?.right === 'PE' && r.contract.tradingSymbol === 'NPE', 'PE bought');
    console.log('they disagree');
    assert((await pick(make('PE', { side: 'CE' }))) === null, 'no entry');
    console.log('either is missing');
    assert((await pick(make('CE', { side: null }))) === null, 'no surplus view: no entry');
    assert((await pick(make(null, { side: 'CE' }))) === null, 'no PCR view: no entry');
    assert((await pick(make('CE', new Error('depth read failed')))) === null, 'surplus read failed: no entry');
    console.log('the order-book read is repeated at most every 5 s');
    const s: any = make('CE', { side: 'CE' });
    assert((await pick(s)) !== null && (await pick(s)) === null, 'a second attempt right away waits');
    s.entrySignalAt = 0;
    assert((await pick(s)) !== null, 'and goes through again after the wait');
    process.exit(process.exitCode ?? 0);
})();
