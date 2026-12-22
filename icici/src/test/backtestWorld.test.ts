/**
 * The backtest's tick stream, simulated clock and broker router.
 * Run: npx tsc, then: node ./dist/test/backtestWorld.test.js
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { dayTicks } from '../tools/backtest/ticks';
import { SimClock } from '../tools/backtest/world';
import { BrokerRouter, StrategyBroker } from '../tools/backtest/mockBroker';
import OrderClient from '../processes/strategies/OrderClient';

function assert(condition: boolean, message: string) {
    console.log(`  ${condition ? 'PASS' : 'FAIL'}: ${message}`);
    if (!condition) process.exitCode = 1;
}

async function main() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bt-'));
    const nifty = path.join(dir, 'Quote.csv'), option = path.join(dir, 'OptionQuote.csv');
    fs.writeFileSync(nifty, '"_id","ltp","ltt","token","time","index"\n"a",25000,100,"26000","t","NIFTY"\n"b",80000,100,"1","t","SENSEX"\n"c",25010,103,"26000","t","NIFTY"\n"d",25005,102,"26000","t","NIFTY"\n');
    fs.writeFileSync(option, '"_id","ltp","ltt","time","tsym","index","strike","optionType","vol","tbq","tsq","oi","token"\n"e",100,100,"t","X","NIFTY",25000,"CE",1,30,10,,"1"\n"f",101,104,"t","X","NIFTY",25000,"CE",1,,,,"1"\n');
    const ticks = [...dayTicks(nifty, option)];
    assert(ticks.map((t) => t.ltp).join() === '25000,100,25005,25010,101', 'merged in time order, the index first on a tie, other indices dropped');
    assert(ticks[1].tbq === 30 && ticks[1].tsq === 10 && ticks[4].tbq === undefined, 'the order book is read where a row has one');
    assert(ticks[0].ltt === 100000, 'times are milliseconds');
    fs.rmSync(dir, { recursive: true });

    const router = new BrokerRouter();
    router.add('U', new StrategyBroker(new Map(), [], 0, 'U'));
    router.install();
    const client = OrderClient.getInstance() as any;
    assert(await client.getPCR('U') === null, 'a modelled call reaches the broker of that user');
    const error = await client.lockProfits('U').then(() => '', (e: Error) => e.message);
    assert(error.includes('lockProfits not implemented') && router.unmodelled.has('lockProfits'), 'an unmodelled call fails and is recorded');

    const clock = new SimClock(1_000_000);
    assert(Date.now() === 1_000_000 && new Date().getTime() === 1_000_000, 'Date follows the simulated clock');
    const seen: number[] = [];
    setTimeout(() => seen.push(Date.now()), 500);
    setTimeout(() => seen.push(Date.now()), 100);
    const dropped = setTimeout(() => seen.push(-1), 50);
    clearTimeout(dropped);
    const every = setInterval(() => seen.push(Date.now()), 200);
    await clock.advance(1_000_450);
    assert(seen.join() === '1000100,1000200,1000400', 'timers fire in order at their due time, a cleared one does not');
    clearInterval(every);
    await clock.advance(1_001_000);
    assert(seen.join() === '1000100,1000200,1000400,1000500' && Date.now() === 1_001_000, 'the clock ends where it was moved to');
    process.exit(process.exitCode ?? 0);
}
main();
