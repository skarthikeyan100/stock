import Log from '../util/Log';
import fs from 'fs';
import path from 'path';
import express from 'express';
import configService from '../prism/ConfigService';
import { validateFlatConfig, validateConfigFile } from '../prism/configValidation';
import OrderClient from '../processes/strategies/OrderClient';
import StrategiesClient from '../ipc/StrategiesClient';
import { asyncRouter } from './asyncRouter';
import { requireAdmin, requireCsrfHeader } from './session';
import { parseRecommendation, recommendationKey, tradeInProgress } from '../strategy/recommendationBlock';
import { localDayKey } from '../strategy/dayKey';
import { levelRules } from '../levelRules';
import { toPercentNumber } from '../prism/percentConfig';
const strategiesClient = StrategiesClient.getInstance();

const router = asyncRouter();
const orderClient = OrderClient.getInstance();

// ============================== Strategy Admin ==============================


const strategiesRoute = async function (req: express.Request, res: express.Response) {
    try {
        // Read-only. Enabling or disabling a strategy is a config.yml edit (hot-reloaded by every process); an in-memory toggle
        // would be lost on restart and silently diverge from the file.
        res.json(await strategiesClient.list());
    } catch (e) {
        Log.log(e);
        res.sendStatus(500);
    }
};
router.get('/strategies', requireAdmin, strategiesRoute);
router.post('/strategies', requireAdmin, strategiesRoute);

router.post('/strategies/:type/reset', requireAdmin, async function (req: express.Request, res) {
    try {
        const { type } = req.params;
        // ?userId=BulkPcr-NIFTY resets only that instance (default: every strategy of the type); ?clearPnl=true also clears the day's realized P&L.
        const userId = typeof req.query.userId === 'string' && req.query.userId ? req.query.userId : undefined;
        res.json(await strategiesClient.reset(type, { userId, clearPnl: req.query.clearPnl === 'true' }));
    } catch (e) {
        Log.log(e);
        res.sendStatus(500);
    }
});

// ============================== Recommendation block ==============================
// The HTTP form of the /recommend skill: sets the RecommendationStrategy block Recommendation-1 in config.yml to the given trade and enables it.
// The strategy places the order. Parameters are the ones POST /order/buy takes. Only that block is changed.
const REC_USER = 'Recommendation-1';

router.post('/strategies/recommendation', requireAdmin, requireCsrfHeader, async function (req: express.Request, res) {
    const findBlock = (): any => (configService.getConfig().strategies || []).find((s: any) => s.type === 'RecommendationStrategy' && s.userId === REC_USER);
    try {
        // Read first: from here to the write nothing yields, so two requests cannot interleave.
        const held = ((await orderClient.stats(REC_USER)).trades as any[]).find((t) => t.user === REC_USER && Number(t.quantity) > 0);
        const block = findBlock();
        if (!block) { res.status(404).json({ error: `config.yml has no RecommendationStrategy block ${REC_USER}` }); return; }
        const parsed = parseRecommendation(req.query as Record<string, unknown>, block.entryOffset == null ? 5 : Number(block.entryOffset));
        if ('error' in parsed) { res.status(400).json({ error: parsed.error }); return; }

        let state: any = null;
        try {
            state = JSON.parse(fs.readFileSync(path.join(__dirname, `../../.RecommendationStrategy.${REC_USER}.json`), 'utf8'));
        } catch (e: any) {
            if (e?.code !== 'ENOENT') throw new Error(`the state file of ${REC_USER} could not be read, nothing changed: ${e?.message ?? e}`);
        }
        const today = localDayKey();
        const busy = held ? `open position ${held.broker ?? ''} ${held.tsym}` : tradeInProgress(state, today);
        if (busy) { res.status(409).json({ error: `A trade is still in progress: ${busy}` }); return; }
        const next = { ...block, ...parsed.values };
        if (state?.day === today && state.keys?.includes(recommendationKey(next))) { res.status(409).json({ error: 'This recommendation was already placed today' }); return; }

        Object.assign(block, parsed.values, { enabled: true });
        configService.writeConfig(configService.getConfig());
        configService.reloadNow();
        Log.log(`[recommendation] ${REC_USER} set and enabled: ${next.index} ${next.contract} entry ${next.entryPrice} target ${next.targetPrice} stop ${next.completeStopPrice}`);
    } catch (e: any) {
        Log.log('[frontend] /strategies/recommendation failed:', e);
        res.status(500).json({ error: e?.message ?? String(e) });
        return;
    }
    // The block is saved: a failed live sync is not an error (every process also hot-reads config.yml).
    try { await strategiesClient.syncFromConfig(); } catch (e) { Log.log('[recommendation] Failed to live-sync strategies process:', e); }
    try { await orderClient.reloadUserLimits(); } catch (e) { Log.log('[recommendation] Failed to live-sync order-process user limits:', e); }

    const block = findBlock();
    const offset = block.entryOffset == null ? 5 : Number(block.entryOffset);
    res.json({
        userId: REC_USER, enabled: block.enabled, index: block.index, contract: block.contract,
        entryPrice: block.entryPrice, targetPrice: block.targetPrice, completeStopPrice: block.completeStopPrice,
        orderPrice: Math.round((block.entryPrice - offset) * 100) / 100, brokers: block.brokers, maxInvestment: block.maxInvestment, startTime: block.startTime,
    });
});

// ============================== Market Data / Quotes ==============================








// ============================== Reconcile ==============================

// Explicit, on-demand broker -> Mongo sync (the same job as POST /sync and the end-of-day run) followed by every strategy re-reading Mongo into its
// own state. A restart does not need it: `order` restores bookkeeping.trades from Mongo alone at start-up. Order matters: the sync repairs Mongo first, and
// only then do strategies reconcile against it. If any broker's sync failed, strategies are NOT reconciled (they would otherwise conclude "no open
// position" from incomplete data) - 409 with the per-broker report so the caller can fix that broker's session and call again. No order is ever placed.
router.post('/reconcile', requireAdmin, async (req, res) => {
    try {
        const brokers = await orderClient.reconcileBrokerPositions();
        const failed = Object.entries(brokers).filter(([, ok]) => !ok).map(([broker]) => broker);
        if (failed.length > 0) {
            res.status(409).json({
                error: `broker positions could not be read for: ${failed.join(', ')} - strategies not reconciled. Log in to that broker and call POST /reconcile again.`,
                brokers,
            });
            return;
        }
        const strategies = await strategiesClient.reconcile();
        res.json({ brokers, strategies });
    } catch (e: any) {
        Log.log('[frontend] /reconcile failed:', e);
        res.status(500).json({ error: e?.message ?? 'reconcile failed' });
    }
});

// On-demand broker -> Mongo sync (`npm run sync`; the same job runs by itself at settings.eodReconcileTime, default 15:45): books the fills the brokers
// report that Mongo lacks (closes a broker made on its own, at their exact price), reports what it cannot attribute with evidence, and places no order.
// Strategies are not touched: POST /reconcile also re-reads Mongo into them.
router.post('/sync', requireAdmin, async (req, res) => {
    try {
        res.json(await orderClient.eodSync());
    } catch (e: any) {
        Log.log('[frontend] /sync failed:', e);
        res.status(500).json({ error: e?.message ?? 'sync failed' });
    }
});

// ============================== Per-trade loss budget ==============================
// settings.levelRules.<level>.maxLossPerTradePercent (percent of the user's accountCapital one trade may lose at its stop). Read and written
// only for these two keys; config.yml is hot-read (bookkeeping.lossBudgetFor reads configService.getConfig() on every call), so a save applies
// to the next buy with no restart.
const LOSS_LEVELS = ['beginner', 'advanced'] as const;

router.get('/admin/level-loss-budget', requireAdmin, (req, res) => {
    const settings = configService.getConfig().settings as any;
    const out: Record<string, number> = {};
    for (const lv of LOSS_LEVELS) out[lv] = levelRules(settings, lv).maxLossPerTradePercent;
    res.json(out);
});

router.post('/admin/level-loss-budget', requireAdmin, (req, res) => {
    const body = req.body || {};
    const changes: Array<[typeof LOSS_LEVELS[number], number]> = [];
    for (const lv of LOSS_LEVELS) {
        if (body[lv] === undefined) continue;
        const n = typeof body[lv] === 'number' || typeof body[lv] === 'string' ? toPercentNumber(body[lv]) : null;
        if (n === null || !(n > 0 && n <= 100)) return res.status(400).json({ error: `${lv}: must be a percent above 0 and at most 100, e.g. 10 or 10%` });
        changes.push([lv, n]);
    }
    if (changes.length === 0) return res.status(400).json({ error: 'send beginner and/or advanced' });
    const config = configService.getConfig() as any;
    config.settings = config.settings || {};
    config.settings.levelRules = config.settings.levelRules || {};
    for (const [lv, n] of changes) {
        config.settings.levelRules[lv] = config.settings.levelRules[lv] || {};
        config.settings.levelRules[lv].maxLossPerTradePercent = `${n}%`;
    }
    // The in-memory config is the object written, so ConfigService.mergeIntoFile applies only the keys that differ from the loaded snapshot onto a fresh read of the file.
    configService.writeConfig(config);
    const settings = configService.getConfig().settings as any;
    const out: Record<string, number> = {};
    for (const lv of LOSS_LEVELS) out[lv] = levelRules(settings, lv).maxLossPerTradePercent;
    res.json(out);
});

// ============================== Configuration ==============================

router.get('/config', requireAdmin, (req, res) => {
    res.json(configService.configToFlat());
});

router.post('/config', requireAdmin, async (req, res) => {
    const flat = req.body;
    const current = configService.configToFlat();
    const errors = validateFlatConfig(flat, current);
    if (errors.length > 0) {
        return res.status(400).json({ error: errors.join('; ') });
    }
    // Refuse a save that the reload would reject (ConfigService.loadConfig runs
    // the same file-level check), so the admin is told instead of the file
    // being written and the old config silently staying live.
    const nextConfig = configService.flatToConfig(flat);
    const fileErrors = validateConfigFile(nextConfig);
    if (fileErrors.length > 0) {
        return res.status(400).json({ error: fileErrors.join('; ') });
    }
    // A save must never silently drop a strategy instance (it would be removed from the running processes, possibly
    // with an open position). Removal is only allowed when explicitly requested with ?allowRemove=true.
    const kept = new Set((nextConfig.strategies || []).map((s: any) => configService.instanceKey(s)));
    const dropped = (configService.getConfig().strategies || []).filter((s: any) => !kept.has(configService.instanceKey(s)));
    if (dropped.length > 0 && req.query.allowRemove !== 'true') {
        return res.status(400).json({ error: `Save would remove strategy instance(s): ${dropped.map((s: any) => `${s.type}:${s.userId || s.type}`).join(', ')}. Re-send with ?allowRemove=true if intended.` });
    }
    configService.writeConfig(nextConfig, { preserveTopLevelKeys: true }); // flatToConfig carries settings + strategies only: keep forecast: etc.
    configService.reloadNow(); // this process's own in-memory copy shouldn't lag its own write either

    // config.yml is hot-*read* (ConfigService.watchConfig), but several
    // fields are only ever consumed once at process boot and cached from
    // there (a strategy's `enabled`/`broker` in `strategies`'s Strategies
    // list and expandedConfigs; `broker`/`maxInvestment`/`useGTT` in
    // `order`'s bookkeeping settings cache - see Strategies.syncFromConfig's
    // and loadUserLimits's own comments). Refresh both unconditionally on
    // every save rather than diffing which specific field changed - both are
    // cheap, idempotent, and never touch live position/trade state, so this
    // is simpler and can't miss a field the way a per-field diff can.
    try {
        await strategiesClient.syncFromConfig();
    } catch (e) {
        Log.log('[config] Failed to live-sync strategies process:', e);
    }
    try {
        await orderClient.reloadUserLimits();
    } catch (e) {
        Log.log('[config] Failed to live-sync order-process user limits:', e);
    }

    res.json(flat);
});


export default router;
