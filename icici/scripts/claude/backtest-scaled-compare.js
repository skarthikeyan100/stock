// Backtests ScaledHedged or ProposedScaled with the ScaledHedgedStrategy block of config.yml (needs `npx tsc` first).
// Usage: MOCK_BROKER=true node scripts/claude/backtest-scaled-compare.js ScaledHedged|ProposedScaled --out file.html [--only Dec-09]
// The stock tools copy the SimpleContinuous block instead, so that block is swapped in memory only. Also supplied here:
//  - ScaledHedged: the order-book surplus of its root entry, read from the tbq/tsq columns of the stored option ticks.
//  - ProposedScaled: the fill event of a market sell (the stock tool never delivers it, so a stopped leg would stay open).
const fs = require('fs');
const path = require('path');

const name = process.argv[2];
if (!['ScaledHedged', 'ProposedScaled'].includes(name)) throw new Error('first argument: ScaledHedged or ProposedScaled');
const root = path.join(__dirname, '../..');
const dist = (p) => require(path.join(root, 'dist', p));

const configService = dist('prism/ConfigService').default;
const blocks = configService.config.strategies;
const source = blocks.find((s) => s.type === 'ScaledHedgedStrategy');
configService.config.strategies = [...blocks.filter((s) => s.type !== 'SimpleContinuousStrategy'), { ...source, type: 'SimpleContinuousStrategy' }];
const cap = (source.maxInvestmentByBroker || {})[source.brokers[0]] || source.maxInvestment;
process.argv.push('--maxInvestment', String(cap));

// The tools run in mock mode, which skips settings.entryStartTime; apply it here (only ScaledHedged reads the setting; ProposedScaled hard-codes 10:00).
const entry = dist('util/entryStart');
entry.isBeforeEntryStart = (fallback) => {
    const [h, m] = String(entry.entryStartTime() || fallback).split(':').map(Number);
    const d = new Date(Date.now());
    return d.getHours() * 60 + d.getMinutes() < h * 60 + m;
};

const surplusSeen = {};
process.on('exit', () => { if (name === 'ScaledHedged') console.error('surplus checks per day (side: count)', JSON.stringify(surplusSeen)); });

const dataDir = require('path').resolve(__dirname, '../../../data/backups');
if (name === 'ScaledHedged') {
    const ContractSelection = dist('strategy/ContractSelection').default;
    let loaded = '', series = new Map();
    const load = (day) => {
        loaded = day; series = new Map();
        const text = fs.readFileSync(path.join(dataDir, day, 'csv/OptionQuote.csv'), 'utf-8');
        const lines = text.split('\n');
        const header = lines[0].trim().replace(/"/g, '').split(',');
        const [tbq, tsq] = ['tbq', 'tsq'].map((c) => header.indexOf(c)); // column order differs between days
        for (const line of lines) {
            const f = line.split(',');
            if (f[5] !== '"NIFTY"' || !f[tbq]?.trim() || !f[tsq]?.trim()) continue;
            const key = `${f[6]}${f[7].replace(/"/g, '')}`;
            if (!series.has(key)) series.set(key, []);
            series.get(key).push([Number(f[2]) * 1000, Number(f[tbq]) - Number(f[tsq])]);
        }
        for (const rows of series.values()) rows.sort((a, b) => a[0] - b[0]);
    };
    const at = (key, now) => {
        const rows = series.get(key) || [];
        let lo = 0, hi = rows.length;
        while (lo < hi) { const mid = (lo + hi) >> 1; if (rows[mid][0] <= now) lo = mid + 1; else hi = mid; }
        return lo ? rows[lo - 1][1] : null;
    };
    ContractSelection.prototype.getDirectionBySurplus = async function (_index, spot, step) {
        const now = Date.now();
        const d = new Date(now + 19800000).toISOString();
        const day = `${['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][Number(d.slice(5, 7)) - 1]}-${d.slice(8, 10)}`;
        if (day !== loaded) load(day);
        const ceStrike = Math.ceil(spot / step) * step, peStrike = Math.floor(spot / step) * step;
        const ce = at(`${ceStrike}CE`, now), pe = at(`${peStrike}PE`, now);
        const side = ce === null || pe === null ? null : ContractSelection.sideOfSurplus(ce, pe);
        const seen = (surplusSeen[day] = surplusSeen[day] || {});
        const kind = ce === null || pe === null ? 'noData' : side || 'bothNotPositive';
        seen[kind] = (seen[kind] || 0) + 1;
        return { side, ce, pe, ceStrike, peStrike, ceToken: '', peToken: '' };
    };
} else {
    const OrderClient = dist('processes/strategies/OrderClient').default;
    const Strategy = dist('strategy/ProposedScaledStrategy').default;
    const { Trade } = dist('model/model');
    const fills = [];
    let instance;
    Object.defineProperty(OrderClient, 'instance', {
        configurable: true,
        get: () => instance,
        set: (mock) => {
            instance = mock;
            fills.length = 0;
            const sell = mock.chunkedSquareOff.bind(mock);
            mock.chunkedSquareOff = async (u, p) => {
                const res = await sell(u, p);
                const c = [...mock.contractDirectory.values()].find((x) => x.tsym === p.tradingSymbol);
                const t = Object.assign(new Trade(), { tsym: p.tradingSymbol, token: c.token, quantity: p.quantity, action: 'Sell', status: 'COMPLETE', user: 'Backtest' });
                t.price = t.lastTradePrice = mock.latestPrice.get(c.token.slice(4));
                fills.push(t);
                return res;
            };
        },
    });
    const nifty = Strategy.prototype.processNiftyQuote;
    Strategy.prototype.processNiftyQuote = async function (q) {
        while (fills.length) await this.updateTrade(fills.shift());
        return nifty.call(this, q);
    };
}

dist(`tools/${name}Backtest`);
