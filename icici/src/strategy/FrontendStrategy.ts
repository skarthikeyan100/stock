import { Strategy } from './strategy';
import { NiftyQuote, OptionQuote } from '../model/model';

// The trades listed users place from the frontend, treated as one strategy by lock profits, settings.combinedMaxProfit and `status`
// (util/frontendUsers.ts reads the block's `users`). It trades nothing itself: it takes no tick, fill or cancellation, and no other config
// key has any effect.
export default class FrontendStrategy extends Strategy {
    name = 'FrontendStrategy';
    receivesEvents(): boolean { return false; }
    receive() { }
    processNiftyQuote(_quote: NiftyQuote) { }
    processOptionQuote(_quote: OptionQuote) { }
}
