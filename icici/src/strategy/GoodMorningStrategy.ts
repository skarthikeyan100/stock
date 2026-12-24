import Log from '../util/Log';
import moment from 'moment';
import { Strategy } from './strategy';
import { localDayKey } from './dayKey';
import Mongo from '../tools/mongo';
import { NiftyQuote, OptionQuote, SensexQuote, Trade } from '../model/model';
import OrderClient from '../processes/strategies/OrderClient';
import { CALL, PUT } from '../constants';

const STATE_COLLECTION = 'goodMorningState';
type GoodMorningIndex = 'NIFTY' | 'SENSEX';

// Morning momentum on NIFTY and SENSEX, one instance per index (util/strategyInstances.ts, expandIndexConfig), one decision per day: on the first tick of the `snapshotTime` minute (10:00) the index is
// compared with its previous close (quote.prevClose, from the feed). Up by at least minMovementPoints buys a CE, down buys a PE, otherwise
// nothing. The decision is claimed in Mongo BEFORE any order, so a restart, a reset or a re-enable never trades a second time that day.
// Config: snapshotTime, maxInvestment (rupees spent on EACH index), brokers (ant only), and a `nifty` / `sensex` sub-block each with target,
// completeStop, minMovementPoints. An instance sees its own `index` and that sub-block's values at the top level. The order process sizes the
// buy: the whole lots that fit in maxInvestment at the order price, split at the freeze quantity. NIFTY: ANT bracket order(s), placed and
// forgotten (not booked or watched by the platform). SENSEX (ANT has no bracket orders on BFO): plain INTRADAY order(s), booked, with target /
// completeStop held by the order process's exit monitor. No max-profit limit applies (NO_MAX_PROFIT_TYPES).
export default class GoodMorningStrategy extends Strategy {
    // Only keeps the ticks of the decision minute from re-entering while the Mongo claim is awaited; the once-a-day rule itself is in Mongo.
    private decidedDay = '';

    constructor(userId?: string) {
        super(userId);
        this.enabled = this.instanceConfig().enabled;
    }

    receive(oldStats: any, newStats: any) {}
    async processOptionQuote(quote: OptionQuote) {}
    canHandleOptionQuote(quote: OptionQuote): boolean {
        return false;
    }
    updateTrade = async (trade: Trade): Promise<void> => {};

    async processNiftyQuote(quote: NiftyQuote) {
        await this.decide('NIFTY', quote);
    }

    async processSensexQuote(quote: SensexQuote) {
        await this.decide('SENSEX', quote);
    }

    private async decide(index: GoodMorningIndex, quote: { ltp?: any; prevClose?: any }) {
        if (!this.enabled) return;
        const config = this.instanceConfig() as any;
        if (config.index !== index) return;
        const ltp = Number(quote?.ltp);
        const prevClose = Number(quote?.prevClose);
        // A tick without a previous close decides nothing: a later tick of the same minute may carry it.
        if (!(ltp > 0) || !(prevClose > 0)) return;

        if (moment().format('HH:mm') !== (config.snapshotTime || '10:00')) return;
        const today = localDayKey();
        if (this.decidedDay === today) return;
        this.decidedDay = today;
        if (!(await this.claimDay(index, today))) return;

        if (!(config.maxInvestment > 0)) {
            Log.log(`[GoodMorning] ALERT: maxInvestment is not set - no ${index} trade today`);
            return;
        }

        const diff = ltp - prevClose;
        const seen = `${index}=${ltp.toFixed(2)} prevClose=${prevClose.toFixed(2)} diff=${diff.toFixed(2)}`;
        if (Math.abs(diff) < config.minMovementPoints) {
            Log.log(`[GoodMorning] ${seen} below ${config.minMovementPoints}pt threshold - no ${index} trade today`);
            return;
        }

        const right = diff > 0 ? CALL : PUT;
        Log.log(`[GoodMorning] ${seen} - buying ${index} ${right}`);
        try {
            const trade = await OrderClient.getInstance().buyIndex(this.userId, {
                index,
                niftyLtp: ltp,
                right,
                quantity: 0,
                maxInvestment: config.maxInvestment,
                target: config.target,
                completeStop: config.completeStop,
            });
            if (config.logEnabled) Log.log(`[GoodMorning] Placed ${trade.tsym} qty=${trade.quantity} at ${trade.price}`);
        } catch (e) {
            Log.log(`[GoodMorning] ${index} buy failed (not retried today):`, e);
        }
    }

    // True only for the first caller of the day. The upsert matches a document of an earlier day (or none); one already claimed today
    // does not match, so the insert hits the unique _id and throws. Any failure means no trade.
    protected async claimDay(index: GoodMorningIndex, day: string): Promise<boolean> {
        try {
            const mongo = Mongo.getInstance();
            if (!mongo?.db) throw new Error('Mongo is not connected');
            await mongo.db.collection<{ _id: string; day: string }>(STATE_COLLECTION)
                .updateOne({ _id: `${this.userId}|${index}`, day: { $ne: day } }, { $set: { day } }, { upsert: true });
            return true;
        } catch (e: any) {
            if (e?.code === 11000) Log.log(`[GoodMorning] ${index} already decided today - not trading again`);
            else Log.log(`[GoodMorning] ALERT: could not record today's ${index} decision - not trading:`, e);
            return false;
        }
    }
}
