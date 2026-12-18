import Log from '../util/Log';
import { OptionQuote } from '../model/model';
import { Strategy } from './strategy';
import OrderClient from '../processes/strategies/OrderClient';
import { subscribeTokenDepth, unsubscribeTokenDepth } from '../processes/strategies/DataClient';
import { leaseTokenOnSource } from '../processes/strategies/tokenRouter';
import { CALL, PUT } from '../constants';
import { sleep } from '../util/sleep';
import { exchangeForIndex } from '../util/underlyings';

interface PendingLeg {
    tbq?: number;
    tsq?: number;
    refs: number; // concurrent getDirection calls sharing this token's reading
    release: () => void; // drops this entry's tick lease (independent of any slot/position watch on the token)
}

// Momentum signal for ContinuousStrategy's PCR veto (see
// ContinuousStrategy.resolveEntryRight) - a one-shot read of AliceBlue's
// order-book imbalance (tbq/tsq, total buy/sell qty) on the nearest ATM
// CALL and PUT, only available via ANT's depth-mode WebSocket subscription
// (touchline mode does not carry tbq/tsq - see src/tools/antws/AntWebSocket.subscribeDepth).
// Subscribes a token only if not already tracked by this instance, and
// unsubscribes it again once a reading is obtained (or the wait times out) -
// a one-shot fetch, not a standing subscription. One instance per owning
// strategy (ContinuousStrategy creates its own).
export default class MomentumSignal {
    private pending = new Map<string, PendingLeg>();

    // ContinuousStrategy.canHandleOptionQuote needs this to let a momentum-
    // check tick (not a leg token) through to processOptionQuote/onTick.
    isTracking(token: string): boolean {
        return this.pending.has(token);
    }

    onTick(quote: OptionQuote): void {
        const leg = this.pending.get(quote.token);
        if (!leg) return;
        if (quote.tbq !== undefined) leg.tbq = quote.tbq;
        if (quote.tsq !== undefined) leg.tsq = quote.tsq;
    }

    // One-shot read of tbq/tsq for the given ANT tokens (any contracts, not just ATM). Resolves to token -> {tbq, tsq} once every token
    // has both, or null on timeout. Same lease/depth-subscription handling and shared pending entries as getDirection.
    async readDepth(strategy: Strategy, tokens: string[], exchange: 'NFO' | 'BFO', timeoutMs: number): Promise<Map<string, { tbq: number; tsq: number }> | null> {
        const joined: string[] = [];
        for (const token of new Set(tokens)) {
            const existing = this.pending.get(token);
            if (existing) {
                existing.refs++;
            } else {
                this.pending.set(token, { refs: 1, release: leaseTokenOnSource('ant', token, strategy, exchange) });
                subscribeTokenDepth(token, 'ant', exchange);
            }
            joined.push(token);
        }
        try {
            const deadline = Date.now() + timeoutMs;
            while (Date.now() < deadline) {
                const out = new Map<string, { tbq: number; tsq: number }>();
                for (const token of joined) {
                    const e = this.pending.get(token);
                    if (e?.tbq !== undefined && e?.tsq !== undefined) out.set(token, { tbq: e.tbq, tsq: e.tsq });
                }
                if (out.size === joined.length) return out;
                await sleep(100);
            }
            Log.log(`[MomentumSignal] Timed out after ${timeoutMs}ms waiting for depth ticks on ${joined.join(', ')}`);
            return null;
        } finally {
            for (const token of joined) {
                const entry = this.pending.get(token);
                if (!entry) continue;
                if (--entry.refs > 0) continue;
                this.pending.delete(token);
                entry.release();
                unsubscribeTokenDepth(token, 'ant', exchange);
            }
        }
    }

    // Resolves to CALL/PUT once both ATM legs' tbq/tsq favor the same
    // direction, or null if the ATM lookup fails, the wait times out, or the
    // two legs' order-book imbalance is inconclusive (doesn't agree with each
    // other). null always means "momentum unavailable" to the caller, which
    // falls back to PCR alone - never a reason to block an entry by itself.
    async getDirection(strategy: Strategy, niftyLtp: number, timeoutMs: number, index: string = 'NIFTY'): Promise<string | null> {
        let ceToken: string, peToken: string;
        try {
            const tokens = await OrderClient.getInstance().getATMTokens(strategy.userId, niftyLtp, index);
            ceToken = tokens.ce.token;
            peToken = tokens.pe.token;
        } catch (e) {
            Log.log('[MomentumSignal] ATM token lookup failed, momentum unavailable:', e);
            return null;
        }

        // SENSEX ATM tokens are BFO, not NFO - found on review: this used to
        // default to NFO regardless of `index`, which would silently never
        // get a depth tick back for a SENSEX momentum check.
        const exchange: 'NFO' | 'BFO' = exchangeForIndex(index);
        // Shared per token: a concurrent call joins the existing entry (and its reading) instead of finding it 'taken', and only the
        // last one out tears the subscription down - the first call's cleanup used to delete the entry from under the second.
        const joined: string[] = [];
        for (const token of [ceToken, peToken]) {
            const existing = this.pending.get(token);
            if (existing) {
                existing.refs++;
            } else {
                // A lease, not a watch: watchTokenOnSource is a no-op when the strategy already watches the token (a live slot's tick
                // routing), and removing it afterwards would silence that slot - including a watch a slot adds mid-wait.
                this.pending.set(token, { refs: 1, release: leaseTokenOnSource('ant', token, strategy, exchange) });
                subscribeTokenDepth(token, 'ant', exchange);
            }
            joined.push(token);
        }

        try {
            const pollMs = 100;
            const deadline = Date.now() + timeoutMs;
            while (Date.now() < deadline) {
                const ce = this.pending.get(ceToken);
                const pe = this.pending.get(peToken);
                if (ce?.tbq !== undefined && ce?.tsq !== undefined && pe?.tbq !== undefined && pe?.tsq !== undefined) {
                    const callFavored = ce.tbq > ce.tsq && pe.tbq < pe.tsq;
                    const putFavored = ce.tbq < ce.tsq && pe.tbq > pe.tsq;
                    Log.log(`[MomentumSignal] CE tbq=${ce.tbq} tsq=${ce.tsq} | PE tbq=${pe.tbq} tsq=${pe.tsq} -> ${callFavored ? CALL : putFavored ? PUT : 'inconclusive'}`);
                    if (callFavored) return CALL;
                    if (putFavored) return PUT;
                    return null; // inconclusive - CE/PE order books disagree with each other
                }
                await sleep(pollMs);
            }
            Log.log(`[MomentumSignal] Timed out after ${timeoutMs}ms waiting for ATM CE/PE depth ticks - momentum unavailable this window`);
            return null;
        } finally {
            for (const token of joined) {
                const entry = this.pending.get(token);
                if (!entry) continue;
                if (--entry.refs > 0) continue;
                this.pending.delete(token);
                entry.release();
                unsubscribeTokenDepth(token, 'ant', exchange);
            }
        }
    }
}
