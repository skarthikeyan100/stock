#!/usr/bin/env node
// One-time key rename of a config YAML to the target / stop / completeStop vocabulary (docs/plans/rename-keys-glossary.md).
// Line based, so formatting, order and comments stay. No block is ever deleted. Idempotent: a renamed file is left unchanged.
//
//   node scripts/claude/rename-config-keys.js <file>           dry run: prints every change
//   node scripts/claude/rename-config-keys.js <file> --write   writes the file
//
// Exits 1 and writes nothing when a block holds both an old key and its new name.
const fs = require('fs');

const HEDGE = ['SimpleContinuousStrategy', 'DoubledOnceSimpleContinuousStrategy', 'ScaledHedgedStrategy', 'ProposedScaledStrategy', 'ExperimentalScaledStrategy'];
const LEGS = ['ContinuousStrategy', 'SupportResistanceStrategy'];
const BULK = ['BulkPcrStrategy', 'BulkPcrAutoStartStrategy'];
const EXIT_RULES = ['RuleBasedStrategy', 'MomentumAtFixedTimeStrategy', 'OptimizedTradeStrategy', 'NextWeekStrategy', 'BreakoutStrategy',
    'HighLowStrategy', 'ExpiryStrategy', 'ExpiryRocStrategy', 'GammaBurstStrategy'];
const OLD_KEYS = ['priceDiff', 'slDistance', 'squareOffDistance', 'targetDistance', 'targetPoints', 'targetPriceDiff', 'stopLossPoints',
    'stopLossPriceDiff', 'stopLossPrice', 'stopLossPercent', 'stopLoss', 'coverOrderStopLossPoints'];

const [file, flag] = process.argv.slice(2);
if (!file) { console.error('usage: node scripts/claude/rename-config-keys.js <file> [--write]'); process.exit(2); }
const lines = fs.readFileSync(file, 'utf8').split('\n');

const keyLine = /^(\s*(?:- )?)([A-Za-z0-9_]+):(\s*)(.*)$/;
const isContent = (l) => l.trim() !== '' && !l.trim().startsWith('#');
const bare = (v) => v.replace(/\s+#.*$/, '').trim().replace(/^['"]|['"]$/g, '');
const conflicts = [];
const changes = [];
const edits = new Map(); // line index -> replacement lines ([] = drop the line)

// The direct keys of the block whose lines are [from, to) at indentation `indent`.
function keysOf(from, to, indent) {
    const keys = new Map();
    for (let i = from; i < to; i++) {
        const m = keyLine.exec(lines[i]);
        if (m && m[1].length === indent) keys.set(m[2], { i, prefix: m[1], space: m[3] || ' ', value: m[4] });
    }
    return keys;
}

// First line after `from` that is not indented more than `indent`.
function endOf(from, indent) {
    let i = from + 1;
    while (i < lines.length && (!isContent(lines[i]) || lines[i].search(/\S/) > indent)) i++;
    return i;
}

function renameBlock(name, keys) {
    const taken = new Set();
    const emit = (old, names, value) => {
        const k = keys.get(old);
        if (!k) return;
        for (const n of names) {
            if (n !== old && (keys.has(n) || taken.has(n))) conflicts.push(`${name}: both ${old} and ${n} are present`);
            taken.add(n);
        }
        edits.set(k.i, names.map((n, j) => `${j === 0 ? k.prefix : ' '.repeat(k.prefix.length)}${n}:${k.space}${value ?? k.value}`));
        changes.push(`${name}: ${old}: ${k.value} -> ${names.map((n) => `${n}: ${value ?? k.value}`).join(' + ') || '(removed)'}`);
    };
    const drop = (old, why) => {
        const k = keys.get(old);
        if (!k) return;
        edits.set(k.i, []);
        changes.push(`${name}: ${old}: ${k.value} removed (${why})`);
    };
    return { emit, drop };
}

function strategy(type, label, keys) {
    const { emit, drop } = renameBlock(label, keys);
    if (HEDGE.includes(type)) {
        emit('priceDiff', ['target', 'stop']);
        const sl = keys.get('slDistance');
        if (sl) emit('slDistance', ['completeStop'], Number(bare(sl.value)) > 0 ? undefined : 'none');
    } else if (LEGS.includes(type)) {
        emit('slDistance', ['stop']);
        emit('targetDistance', ['target']);
        emit('squareOffDistance', ['completeStop']);
    } else if (BULK.includes(type)) {
        emit('slDistance', ['stop']);
        emit('targetPoints', ['target']);
    } else if (type === 'SentimentStrategy' || type === 'HourlyStrategy') {
        emit('targetPrice', ['target']);
    } else if (type === 'GapStrategy') {
        emit('targetPrice', ['target']);
        emit('stopLossPrice', ['completeStop']);
        emit('coverOrderStopLossPoints', ['coverOrderCompleteStop']);
    } else if (type === 'TargetReachStrategy') {
        emit('targetPrice', ['entryPrice']);
        emit('targetPoints', ['target']);
        emit('stopLossPoints', ['completeStop']);
    } else if (type === 'RecommendationStrategy') {
        emit('stopLoss', ['completeStopPrice']);
    } else if (type === 'NiftyChangeStrategy') {
        emit('targetPoints', ['target']);
        const pct = keys.get('stopLossPercent');
        const n = pct ? Number(bare(pct.value).replace('%', '')) : NaN;
        if (n > 0 && n < 100) { // the percentage won over the points
            emit('stopLossPercent', ['completeStop'], `${n}%`);
            drop('stopLossPoints', 'the percentage took precedence');
        } else {
            drop('stopLossPercent', 'not a usable percentage, it was ignored');
            emit('stopLossPoints', ['completeStop']);
        }
    } else if (EXIT_RULES.includes(type)) {
        emit('stopLoss', ['completeStop']);
        for (const k of ['targetPoints', 'stopLossPoints', 'stopLossPercent']) drop(k, 'ignored by this strategy');
    } else if (type === 'GoodMorningStrategy' || type === 'GoodMorningSensexStrategy' || type === 'ButterflyStrategy') {
        emit('targetPoints', ['target']);
        emit('stopLossPoints', ['completeStop']);
    } else {
        for (const k of OLD_KEYS) if (keys.has(k)) conflicts.push(`${label}: unknown strategy type with the old key ${k} - rename it by hand`);
    }
}

for (let i = 0; i < lines.length; i++) {
    if (/^settings:/.test(lines[i])) {
        const keys = keysOf(i + 1, endOf(i, 0), 2);
        const { emit, drop } = renameBlock('settings', keys);
        for (const [canonical, legacy, now] of [['targetPoints', 'targetPriceDiff', 'manualTarget'], ['stopLossPoints', 'stopLossPriceDiff', 'manualCompleteStop']]) {
            if (keys.has(canonical)) { emit(canonical, [now]); drop(legacy, `old alias of ${canonical}`); }
            else emit(legacy, [now]);
        }
        emit('stopLoss', ['completeStop']);
    } else if (/^srHypothesis:/.test(lines[i])) {
        renameBlock('srHypothesis', keysOf(i + 1, endOf(i, 0), 2)).emit('stopLoss', ['completeStop']);
    } else if (/^ {2}orders:/.test(lines[i])) {
        const { emit } = renameBlock('forecast.orders', keysOf(i + 1, endOf(i, 2), 4));
        emit('targetPoints', ['target']);
        emit('stopLossPoints', ['completeStop']);
    } else {
        const m = /^(\s*)- type:\s*(\S+)/.exec(lines[i]);
        if (!m) continue;
        const keys = keysOf(i + 1, endOf(i, m[1].length), m[1].length + 2);
        const userId = keys.get('userId');
        strategy(m[2], userId ? `${m[2]}:${bare(userId.value)}` : m[2], keys);
    }
}

for (const c of changes) console.log(c);
if (conflicts.length) {
    for (const c of conflicts) console.error(`CONFLICT ${c}`);
    process.exit(1);
}
if (!changes.length) console.log('nothing to rename');
else if (flag === '--write') {
    const out = lines.flatMap((l, i) => edits.get(i) ?? [l]).join('\n');
    fs.writeFileSync(`${file}.tmp`, out);
    fs.renameSync(`${file}.tmp`, file);
    console.log(`written: ${file}`);
} else console.log('dry run (add --write to apply)');
