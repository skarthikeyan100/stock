/**
 * OptimizedTradeStrategy's slot decision (decideSlot) on its own - no broker, no order process.
 * Run: npx tsc, then: node ./dist/test/optimizedTradeStrategy.test.js
 */
import { decideSlot, SlotInput } from '../strategy/OptimizedTradeStrategy';

function assert(condition: boolean, message: string) {
    console.log(`  ${condition ? 'PASS' : 'FAIL'}: ${message}`);
    if (!condition) process.exitCode = 1;
}

const base: SlotInput = { ltp: 25800, pcr: 1.2, ceSurplus: -100, peSurplus: 500, prevSide: 'PE', prevPrice: 25810, momentumThreshold: 5 };

console.log('PCR above 1 (PE) and surplus PE, previous slot PE, Nifty down 10 points: PE trades');
const pe = decideSlot(base);
assert(pe.side === 'PE' && pe.agreed === 'PE', `side PE (got ${pe.side}: ${pe.reason})`);

console.log('PCR below 1 (CE) and surplus CE, previous slot CE, Nifty up 10 points: CE trades');
const ce = decideSlot({ ...base, pcr: 0.8, ceSurplus: 500, peSurplus: -100, prevSide: 'CE', prevPrice: 25790 });
assert(ce.side === 'CE', `side CE (got ${ce.side}: ${ce.reason})`);

console.log('PCR and surplus disagree: no trade, nothing agreed');
const dis = decideSlot({ ...base, pcr: 0.8 });
assert(dis.side === null && dis.agreed === null, `no agreement (got ${dis.reason})`);

console.log('No positive surplus winner: no trade');
const neg = decideSlot({ ...base, ceSurplus: -50, peSurplus: -20 });
assert(neg.side === null && neg.agreed === null, `no positive winner (got ${neg.reason})`);

console.log('Equal surplus: no winner');
const eq = decideSlot({ ...base, ceSurplus: 300, peSurplus: 300 });
assert(eq.side === null, `equal surplus no trade (got ${eq.reason})`);

console.log('PCR missing: no trade');
const noPcr = decideSlot({ ...base, pcr: null });
assert(noPcr.side === null && noPcr.agreed === null, `no PCR (got ${noPcr.reason})`);

console.log('Depth missing: no trade');
const noDepth = decideSlot({ ...base, peSurplus: null });
assert(noDepth.side === null, `no depth (got ${noDepth.reason})`);

console.log('Previous slot agreed on the other side: agreed now, no trade');
const prevOther = decideSlot({ ...base, prevSide: 'CE' });
assert(prevOther.side === null && prevOther.agreed === 'PE', `previous side differs (got ${prevOther.reason})`);

console.log('No previous slot agreement (null): no trade');
const prevNone = decideSlot({ ...base, prevSide: null });
assert(prevNone.side === null, `no previous side (got ${prevNone.reason})`);

console.log('PE agreed but Nifty moved only 4 points down (threshold 5): no trade');
const small = decideSlot({ ...base, ltp: 25806 });
assert(small.side === null, `move below threshold (got ${small.reason})`);

console.log('PE agreed but Nifty moved up (against PE): no trade');
const against = decideSlot({ ...base, ltp: 25820 });
assert(against.side === null, `move against direction (got ${against.reason})`);

console.log('Exactly 5 points in the direction (threshold 5): trades');
const exact = decideSlot({ ...base, ltp: 25805 });
assert(exact.side === 'PE', `move equal to threshold (got ${exact.side}: ${exact.reason})`);

console.log('Threshold 0 with a move in the direction: trades; with no move: no trade');
const zero = decideSlot({ ...base, momentumThreshold: 0, ltp: 25809.5 });
const flat = decideSlot({ ...base, momentumThreshold: 0, ltp: 25810 });
assert(zero.side === 'PE' && flat.side === null, `threshold 0 (move ${zero.side}, flat ${flat.side})`);

console.log('No Nifty price at the previous slot: no trade');
const noPrev = decideSlot({ ...base, prevPrice: null });
assert(noPrev.side === null && noPrev.agreed === 'PE', `no previous price (got ${noPrev.reason})`);
