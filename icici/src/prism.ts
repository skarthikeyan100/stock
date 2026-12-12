import Log from './util/Log';
import { markNotPlaced } from './util/notPlaced';
import { brokerOrderAccepted } from './util/brokerRetry';
import { isPastMarketClose } from './util/marketHours';
// Strategy:
// If direction is sure, go for option else go for option plus

import NorenRestApi from './prism/RestAPI'

import _ from 'lodash'
import delay from 'delay';
import { NiftyQuote, Trade, Order, OrderInfo, OrderStatus } from './model/model';
import bookkeeping from './processes/order/bookkeeping';
import strategies from './strategy/strategies';

import { NIFTY, MOCK_BROKER, NIFTY_FREEZE_QUANTITY } from './constants'
import { sleep } from './util/sleep';
import indexMap from './nse_index';
import readLine from 'readline';
import Config from './prism/config'
import { UserContext } from './user';;
// let config = require("./prism/config").default;
import fs from 'fs';
import * as f from './orderList'
import { exchangeForTsym } from './util/underlyings';
const round = (num) => Math.round(num * 100) / 100;


function splitQty(qty) {
    // NIFTY exchange freeze quantity (1755 = 27 lots of 65). The old hardcoded 1800 exceeded the
    // freeze limit and is not a lot multiple, so every full chunk would have been rejected.
    const max = NIFTY_FREEZE_QUANTITY;
    const result = [];
    while (qty > 0) {
        result.push(Math.min(qty, max));
        qty -= max;
    }
    return result;
}

export default class Prism {
    headless = false
    username = process.env.PRISM_USERNAME ?? ''
    password = process.env.PRISM_LOGIN_PASSWORD ?? ''
    dob = process.env.PRISM_DOB ?? ''

    secretKey = process.env.PRISM_SECRET_KEY ?? '';
    appKey = process.env.PRISM_APP_KEY ?? ''
    apiSession: '2047386';
    sessionToken: String = process.env.PRISM_SESSION_TOKEN ?? '';

    app_name = 'options';
    loginUrl = 'https://api.icicidirect.com/apiuser/login?api_key=t8W086%26730M11UG47649g22Cv26q41J3'
    redirectUrl = 'http://localhost:3000/redirect';

    txtuid = 'txtuid'
    txtPass = 'txtPass'
    txtdob = 'txtdob'
    chkssTnc = 'chkssTnc'
    API_Session = 'API_Session'
    orders = [];


    pythonHost = 'http://localhost:5000'
    subscribedList = new Set();
    prevClose = 0;
    started: boolean = false;
    niftyQuote: NiftyQuote = {} as NiftyQuote
    bankNiftyQuote: NiftyQuote = {} as NiftyQuote
    finNiftyQuote: NiftyQuote = {} as NiftyQuote
    trades: Trade[] = [];


    sleep = (milliseconds: number) => sleep(milliseconds);

    socket_open = (data) => {
        Log.log('[Prism] onOpen: ', data)
        this.started = true;
        this.wsReconnectDelayMs = 2000; // healthy again: reset the backoff
    };

    private wsReconnectDelayMs = 2000;

    socket_close = (data) => {
        Log.log('[Prism] onClose: ', data)
        this.started = false
        if (isPastMarketClose()) {
            Log.log('[Prism] Past market close - not reconnecting');
            return;
        }
        // Exponential backoff (2s..60s): a handshake that never opens would otherwise reconnect in a hot loop.
        const wait = this.wsReconnectDelayMs;
        this.wsReconnectDelayMs = Math.min(wait * 2, 60000);
        Log.log(`[Prism] Reconnecting websocket in ${wait}ms`);
        setTimeout(() => {
            this.connect().catch((e) => Log.log('[Prism] reconnect after socket close failed:', e?.message ?? e));
        }, wait);
    };

    socket_error = (data) => {
        Log.log('[Prism] onError: ', data)
    };

    exhausted = () => {
        // Any trade still open when data runs out is a timeout
        for (const trade of bookkeeping.trades) {
            const strategy = strategies.getList().find(s => s.userId === trade.user);
            if (strategy) {
                const pnl = (trade.lastTradePrice - trade.price) * trade.quantity;
                strategy.recordOutcome('timeout', pnl);
            }
        }

        const allStats = strategies.getList().map(s => s.getStats());

        const cols = ['Strategy', 'Trades', 'Wins', 'Losses', 'Timeouts', 'Win%', 'P&L', 'Timeout P&L'];
        const rows = allStats.map(s => [
            s.userId,
            String(s.totalTrades),
            String(s.wins),
            String(s.losses),
            String(s.timeouts),
            s.winRate !== null ? `${s.winRate}%` : 'N/A',
            String(s.totalPnL),
            s.timeouts > 0 ? String(s.timeoutPnL) : '-',
        ]);

        // Also add a cumulative row per user
        bookkeeping.userPnL.forEach((pnl, user) => {
            if (!allStats.find(s => s.userId === user)) {
                rows.push([user, '-', '-', '-', '-', '-', String(Math.round(pnl)), '-']);
            }
        });

        const widths = cols.map((c, i) =>
            Math.max(c.length, ...rows.map(r => r[i].length))
        );
        const sep = '+' + widths.map(w => '-'.repeat(w + 2)).join('+') + '+';
        const fmt = (r: string[]) => '|' + r.map((v, i) => ` ${v.padEnd(widths[i])} `).join('|') + '|';

        Log.log('\n=== BACKTEST STATS ===');
        Log.log(sep);
        Log.log(fmt(cols));
        Log.log(sep);
        rows.forEach(r => Log.log(fmt(r)));
        Log.log(sep);
    };

    close = async () => {
        Log.log('[Prism] Closing the socket')
        await delay(5000);
        this.connect().catch((e) => Log.log('[Prism] reconnect failed:', e?.message ?? e));
    }

    // Quote streaming (touchline data + Monitor/Decision broadcast) has moved to
    // ANT (see AntStream.broadcastQuote) - Prism's WebSocket stays connected
    // solely for order-fill notifications via `order` below.
    _updateQuote = (data, niftyQuote) => {

        if (data.lp) {
            const prevLtp = niftyQuote.ltp;
            niftyQuote.ltp = +data.lp;
            if (prevLtp) {
                niftyQuote.changePercent = (niftyQuote.ltp - prevLtp) / prevLtp * 100;
            }
        } else {
            // Log.log('[Prism] find why ltp is zero or null: ', data)
            // TODO Monitor Open Interest
            // { t: 'tf', e: 'NSE', tk: '26000', toi: '134754000' }

        }
        niftyQuote.ltt = data.ft
        // Capture prevClose from WebSocket data if not already set
        if (data.c && !niftyQuote.prevClose) {
            niftyQuote.prevClose = +data.c;
        }
        if (niftyQuote.ltp > niftyQuote.high) {
            niftyQuote.high = +niftyQuote.ltp
        }
        if (niftyQuote.ltp < niftyQuote.low) {
            niftyQuote.low = +niftyQuote.ltp
        }
        // niftyQuote.token = data.tk == '26000' ? 'NIFTY' : data.tk == '26009' ? 'BANKNIFTY' : 'FINNIFTY';

    }

    
    order = async (data) => {
        await bookkeeping.updateTradeFromPrismMessage(data);
    };

    static instance: Prism = null

    static getInstance() {
        if (!Prism.instance) {
            Prism.instance = new Prism();
            Prism.instance.cacheFile().catch((e) => Log.log("[Prism] symbol cache load failed:", e?.message ?? e));
        }
        return Prism.instance;
    }

    constructor() {
    }

    connect = async () => {
        delay(500)

        await this._startWebsocket();
        // Socket stays open for order-fill notifications only - touchline
        // quote subscription has moved to ANT (see AntStream).
        // await this.refreshTradeList();
    }

    getOAuthURL = () => {
        return NorenRestApi.getOAuthURL();
    }

    logout = async () => {
        await NorenRestApi.logout();
    }

    loginWithGenAcsTok = async (code: string) => {
        await NorenRestApi.loginWithGenAcsTok(code);
        this.niftyQuote = await this.getQuote(NIFTY);
        Log.log('Logged in with GenAcsTok')
        this.connect().catch((e) => Log.log('[Prism] connect after loginWithGenAcsTok failed:', e));
    }

    login = async (otp: string) => {
        await NorenRestApi.login(otp);
        this.niftyQuote = await this.getQuote(NIFTY);
        Log.log('Logged in')
        this.connect().catch((e) => Log.log('[Prism] connect after login failed:', e));
    }

    getQuote = async (index: string) => {
        const token = indexMap.get(index).token;
        const response = await NorenRestApi.get_quotes('NSE', token);  // Nifty Quotes
        // Log.log(index.toString(), ' quote: ', response);
        if (response != null) {
            return NiftyQuote.fromPrism(response)
        }
        return new NiftyQuote();
    }

    getNiftyQuote = async () => this.getQuote("NIFTY");
    getBankNiftyQuote = async () => this.getQuote("BANKNIFTY");
    getFinNiftyQuote = async () => this.getQuote("FINNIFTY");
    // The quote of EXACTLY this contract, or a throw. On 2026-11-19 10:00 two GetQuotes calls for an NFO option came back as the
    // NIFTY index quote (exch NSE, token 26000, lp 25282) and the index level was used as a limit price (rejected twice). The reply's
    // tsym must equal the requested contract and its price must sit inside the contract's own circuit band; one retry for a transient
    // wrong reply, then fail closed so no caller can derive a price from another instrument.
    getStockOptionQuote = async (contract) : Promise<NiftyQuote> => {
        const token = await this.getToken(contract)
        if (!token) throw new Error(`Prism: no NFO token for ${contract} in the symbol file - refusing to quote`);
        let lastProblem = '';
        for (let attempt = 1; attempt <= 2; attempt++) {
            const response: any = await NorenRestApi.get_quotes('NFO', token);
            if (attempt === 1) Log.log(response)
            if (response == null) { lastProblem = 'empty reply'; }
            else if (response.tsym !== contract) { lastProblem = `reply is for ${response.exch}:${response.tsym} (token ${response.token}), not ${contract}`; }
            else {
                const quote = NiftyQuote.fromPrism(response);
                const lc = parseFloat(response.lc), uc = parseFloat(response.uc);
                if (!(quote.ltp > 0)) lastProblem = `non-positive lp ${response.lp}`;
                else if ((uc > 0 && quote.ltp > uc) || (lc >= 0 && quote.ltp < lc)) lastProblem = `lp ${quote.ltp} outside the contract's circuit band ${lc}-${uc}`;
                else return quote;
            }
            Log.log(`[Prism.getStockOptionQuote] attempt ${attempt} rejected for ${contract}: ${lastProblem}`);
            if (attempt < 2) await this.sleep(300);
        }
        throw new Error(`Prism: no valid quote for ${contract}: ${lastProblem}`);
    }

    // Last line of defence on every Prism order: an option premium can never be anywhere near its strike. A limit price that is
    // (e.g. the index level used by mistake) is refused before it reaches the broker.
    private _assertSaneOptionPrice = async (tsym: string, price: any) => {
        const px = Number(price);
        if (!(px > 0)) return; // market order / no price
        await this.cacheFile();
        for (const line of this.lines) {
            const values = line.split(',');
            if (values[4] !== tsym) continue;
            const strike = parseFloat(values[8]);
            if (strike > 0 && px > strike * 0.5) {
                throw new Error(`Prism: refusing ${tsym} order at ${px} - more than half the strike ${strike}, so not an option premium (wrong quote?)`);
            }
            return;
        }
    }

    getStockQuote = async (symbol) => {
        const response = await NorenRestApi.get_quotes('NSE', symbol);  // Nifty Quotes
        // Log.log(index.toString(), ' quote: ', response);
        if (response != null) {
            return NiftyQuote.fromPrism(response)
        }
        return new NiftyQuote();
    }

    _startWebsocket = async () => {
        if (this.started == false) {
            await NorenRestApi.start_websocket(this)
        }

        let i = 1;

        while (this.started == false) {
            Log.log('Waiting for socket to open successfully')
            await this.sleep(2000);
            i++;
            if ( i == 5) {
                throw new Error('Websocket is not opened successfully after 5 attempts. Please check the connection and try again.')
            }
        }
    }

    getToken = async (tsym) => {
        await this.cacheFile();
        for (const line of this.lines) {
            const values = line.split(',');
            if (tsym === values[4]) {
                return values[1];
            }
        }
    }

    getContract = async (token) => {

        //If matches exact requested token, then return it
        var lineReader = readLine.createInterface({
            input: fs.createReadStream(Config.NFOSymbolsPath)
        });

        try {
            for await (const line of lineReader) {
                const values = line.split(',');
                if (token === values[1]) {
                    return values[4];
                }
            }
        } catch (e) {
            Log.log(e);
        } finally {
            lineReader.close();
        }

    }

    findLotSizeByContract = async (contract) => {
        await this.cacheFile();
        for (const line of this.lines) {
            const values = line.split(',');
            if (contract === values[4]) {
                return values[2];
            }
        }

    }

    lines = [];
    private cachePromise: Promise<void> | null = null;
    cacheFile = async () => {
        if (this.lines.length > 0) return;
        // Single in-flight load: concurrent callers (startup race) used to each append the whole
        // file, duplicating every line.
        if (!this.cachePromise) {
            this.cachePromise = (async () => {
                const loaded: string[] = [];
                const lineReader = readLine.createInterface({
                    input: fs.createReadStream(Config.NFOSymbolsPath)
                });
                try {
                    for await (const line of lineReader) {
                        loaded.push(line);
                    }
                } finally {
                    lineReader.close();
                }
                this.lines = loaded;
                Log.log('[Symbols] Loaded', this.lines.length, 'NFO symbols')
            })().finally(() => { this.cachePromise = null; });
        }
        await this.cachePromise;
    }



    search = async (token, index, expiryDate, strikePrice, right) => {
        await this.cacheFile();
        expiryDate = expiryDate.slice(0, 2) + '-' + expiryDate.slice(2, 5) + '-20' + expiryDate.slice(5);
        right = right == 'call'? 'CE' : 'PE';
        Log.log(`[Token] ${index} strike=${strikePrice} right=${right} expiry=${expiryDate} → ${token}`);


        // const token = await NorenRestApi.searchscrip(text);
        // const index = this._getIndexFromToken(token);

        

        // fs.createReadStream("./migration_data.csv")
        // .pipe(parse({ delimiter: ",", from_line: 2 }))
        // .on("data", function (row) {
        //   Log.log(row);
        // })
        // .on("end", function () {
        //   Log.log("finished");
        // })
        // .on("error", function (error) {
        //   Log.log(error.message);
        // });

        //If matches exact requested token, then return it
        // var lineReader = readLine.createInterface({
        //     input: fs.createReadStream(Config.NFOSymbolsPath)
        // });

        // NIFTY30JAN25P23000
        for (const line of this.lines) {
            const values = line.split(',');
            if (token === values[4]) {
                return values[4];
            }
        }

        let tempToken;
        let diff = 1000;
        const strikePriceAsInt = parseInt(strikePrice);

        for (const line of this.lines) {
            const values = line.split(',');
            if (right == 'CE' && parseInt(values[8]) < strikePriceAsInt && diff <= 50) {
                return tempToken;
            }
            if (right == 'PE' && parseInt(values[8]) > strikePriceAsInt && diff <= 50) {
                return tempToken;
            }
            if (values[7] === right && index === values[3] && expiryDate === values[5]) {
                tempToken = values[4];
                diff = Math.abs(parseInt(values[8]) - strikePriceAsInt);
            }
        }

        // Fallback: requested expiry not in NFO file — find nearest available expiry for this index
        if (!tempToken || diff === 1000) {
            const monthNameToIdx: Record<string, number> = {
                JAN: 0, FEB: 1, MAR: 2, APR: 3, MAY: 4, JUN: 5,
                JUL: 6, AUG: 7, SEP: 8, OCT: 9, NOV: 10, DEC: 11
            };
            const now = Date.now();
            let nearestExpiry: string | null = null;
            let minDiff = Infinity;
            const seen = new Set<string>();
            for (const line of this.lines) {
                const values = line.split(',');
                if (values[3] !== index || values[7] !== right) continue;
                const exp = values[5]; // e.g. "02-MAR-2026"
                if (seen.has(exp)) continue;
                seen.add(exp);
                const parts = exp.split('-');
                const expMs = new Date(parseInt(parts[2]), monthNameToIdx[parts[1].toUpperCase()], parseInt(parts[0])).getTime();
                const delta = expMs - now;
                if (delta > 0 && delta < minDiff) { minDiff = delta; nearestExpiry = exp; }
            }
            if (nearestExpiry) {
                Log.log(`[search] Requested expiry ${expiryDate} not found; using nearest: ${nearestExpiry}`);
                tempToken = undefined;
                diff = 1000;
                for (const line of this.lines) {
                    const values = line.split(',');
                    if (right === 'CE' && parseInt(values[8]) < strikePriceAsInt && diff <= 50) break;
                    if (right === 'PE' && parseInt(values[8]) > strikePriceAsInt && diff <= 50) break;
                    if (values[7] === right && index === values[3] && nearestExpiry === values[5]) {
                        const d = Math.abs(parseInt(values[8]) - strikePriceAsInt);
                        if (d < diff) { diff = d; tempToken = values[4]; }
                    }
                }
            }
        }

        if (tempToken) {
            Log.log(`[search] Found token: ${tempToken}`);
            return tempToken;
        }
        Log.log('strikePriceAsInt1: ', strikePriceAsInt, 'right: ', right, 'index: ', index, ' token: ', token)
        return token;
    }

    getOptionQuote = async (token: string) => {
        const response = await NorenRestApi.get_quotes('NFO', token);  // Nifty Quotes
        Log.log('Response: ', response)
        if (response != null) {
            return NiftyQuote.fromPrism(response)
        }


        // { request_time: '14:35:40 29-03-2023',
        // stat: 'Ok',
        // exch: 'NFO',
        // tsym: 'NIFTY06APR23C17150',
        // cname: 'NIFTY 06APR23 17150 CE ',
        // symname: 'NIFTY',
        // seg: 'DER',
        // exd: '06-APR-2023',
        // instname: 'OPTIDX',
        // optt: 'CE',
        // pp: '2',
        // ls: '50',
        // ti: '0.05',
        // mult: '1',
        // lut: '1680080739',
        // uc: '403.90',
        // lc: '0.05',
        // oi: '650100',
        // strprc: '17150.00',
        // prcftr_d: '(1 / 1 ) * (1 / 1)',
        // token: '44236',
        // lp: '69.05',
        // c: '75.30',
        // h: '93.45',
        // l: '55.75',
        // ap: '73.73',
        // o: '74.20',
        // v: '5639950',
        // ltq: '200',
        // ltt: '14:35:39',
        // tbq: '344350',
        // tsq: '150350',
        // bp1: '68.95',
        // sp1: '69.20',
        // bp2: '68.90',
        // sp2: '69.25',
        // bp3: '68.85',
        // sp3: '69.30',
        // bp4: '68.80',
        // sp4: '69.35',
        // bp5: '68.75',
        // sp5: '69.40',
        // bq1: '800',
        // sq1: '1400',
        // bq2: '950',
        // sq2: '1650',
        // bq3: '1450',
        // sq3: '2700',
        // bq4: '2500',
        // sq4: '1100',
        // bq5: '2200',
        // sq5: '3050',
        // bo1: '2',
        // so1: '5',
        // bo2: '3',
        // so2: '6',
        // bo3: '3',
        // so3: '6',
        // bo4: '6',
        // so4: '3',
        // bo5: '5',
        // so5: '5' }


        // Option Quote:  NiftyQuote {
        //     ltp: '69.05',
        //     ltt: '1680080840',
        //     open: '74.20',
        //     high: '93.45',
        //     low: '55.75',
        //     prevClose: '75.30',
        //     volume: '5662850' }

        return new NiftyQuote();
    }

    sellContract = async( contract, qty, price, user?: string) : Promise<{ filledQty: number }> => {

        Log.log('In Sell Contract contract: ', contract, ' price: ', price)
        if (!price) {
            const quote = await this.getStockOptionQuote(contract);
            price = quote.ltp
        }

        const transactionType = 'S'
        const limit = "LMT"
        const nse = exchangeForTsym(contract)
        const normal = "M" //for fno

        let filledQty = 0;
        let lastError: any = null;
        if (!(qty > 0)) throw new Error(`sellContract: invalid quantity ${qty} for ${contract}`);
        const parts = splitQty(qty)
        for (let i = 0; i < parts.length; i++) {
            const order = {
                "trantype": transactionType,
                "prd": normal,
                "exch": nse,
                "tsym": contract,
                "qty": parts[i],
                "prctyp": limit,
                "prc": price
            }

            try {
                await this._placeOrderWithForce(order, user)
                filledQty += parts[i];
            } catch (e) {
                lastError = e;
                Log.log(`[Order] sellContract leg ${i + 1}/${parts.length} FAILED for ${contract} (qty ${parts[i]}) - stopping, ${filledQty} already sold:`, e);
                break;
            }
        }

        if (filledQty === 0) {
            throw lastError ?? new Error(`sellContract: no leg filled for ${contract} (requested qty ${qty})`);
        }
        if (lastError) {
            Log.log(`[Order] sellContract PARTIAL FILL for ${contract}: ${filledQty}/${qty}`);
        }
        return { filledQty };
    }

    // Places a single resting LIMIT sell at a caller-chosen price and
    // returns as soon as it's accepted by the broker - does NOT wait for a
    // fill, unlike sellContract above (which loops over splitQty chunks and
    // assumes each one fills before moving to the next). Mirrors
    // placeLimitSellBareOnAnt's shape exactly - needed for
    // BulkPcrStrategy's target-hit exit (a caller-locked price, tracked to
    // completion later via pendingPrismLimitOrders.ts's poller), which
    // can't use sellContract's blocking-per-chunk assumption.
    placeLimitSellBare = async (contract: string, token: string, qty: number, price: number, user?: string, exchange: 'NFO' | 'BFO' = 'NFO'): Promise<{ orderId: string }> => {
        const order = {
            "trantype": 'S',
            "prd": "M",
            "exch": exchange,
            "tsym": contract,
            "qty": qty,
            "prctyp": "LMT",
            "prc": price,
        };
        Log.log('[Order] Bare Prism limit sell ', contract, ' qty: ', qty, ' price: ', price, ' for ', user);
        const response = await this._placeOrderWithForce(order, user);
        if (!response?.norenordno) {
            throw new Error(`placeLimitSellBare: no order id returned for ${contract}`);
        }
        return { orderId: response.norenordno };
    }

    // Places a single LIMIT buy at a caller-chosen price and returns as soon
    // as it's accepted by the broker - does NOT wait for a fill, same shape
    // as placeLimitSellBare above. Used by prismExecutor.buyOnPrism's plain
    // path, which polls getOrderStatus itself afterward rather than trusting
    // buyContract's flat-delay "placed == filled" assumption - see
    // waitForPrismBuyFill's comment in prismExecutor.ts for why that
    // assumption is unsafe for BulkPcrStrategy's auto-arm entry.
    placeLimitBuyBare = async (contract: string, token: string, qty: number, price: number, user?: string, exchange: 'NFO' | 'BFO' = 'NFO'): Promise<{ orderId: string }> => {
        const order = {
            "trantype": 'B',
            "prd": "M",
            "exch": exchange,
            "tsym": contract,
            "qty": qty,
            "prctyp": "LMT",
            "prc": price,
        };
        Log.log('[Order] Bare Prism limit buy ', contract, ' qty: ', qty, ' price: ', price, ' for ', user);
        const response = await this._placeOrderWithForce(order, user);
        if (!response?.norenordno) {
            throw new Error(`placeLimitBuyBare: no order id returned for ${contract}`);
        }
        return { orderId: response.norenordno };
    }

    // One get_orderbook fetch - exposed separately from getOrderStatus so a
    // caller polling several orders at once (pendingPrismLimitOrders.ts) can
    // fetch it ONCE per poll tick and match every pending order against that
    // single snapshot, instead of refetching the whole orderbook per order
    // (BulkPcrStrategy's freeze-quantity chunking can leave several resting
    // chunks per broker - this project has already hit a live broker-API
    // rate limit from exactly this kind of redundant back-to-back call
    // pattern, see chunkedOrder.ts's own throttle comment).
    getOrderBook = async (): Promise<any[]> => {
        const book: any = await NorenRestApi.get_orderbook();
        // An empty book comes back as an object ({stat:'Not_Ok'}), not an array.
        return Array.isArray(book) ? book : [];  // (RestAPI.get_orderbook already throws on non-"no data" Not_Ok)
    }

    // Single-shot order-status check, mirroring ANT.getOrderStatus's shape
    // exactly (one get_orderbook poll, not getOrderFillPrice's own
    // multi-attempt retry loop) - needed by pendingPrismLimitOrders.ts's
    // interval poller, which already provides its own retry-over-time via
    // repeated calls. Field names (avgprc/flprc/avgPrice) reuse the same
    // unconfirmed-live fallback chain getOrderFillPrice already needed.
    // `orders`, when supplied, is a pre-fetched getOrderBook() snapshot to
    // match against instead of fetching again - see getOrderBook's comment.
    //
    // filledQuantity: Noren/Shoonya's own order-book record carries
    // `fillshares` as the cumulative filled quantity separately from
    // `status` - the same field monitor.ts's `isCompleted` check and
    // bookkeeping.ts already trust elsewhere in this codebase (not newly
    // discovered here, just not previously wired into getOrderStatus). This
    // means a partial-fill-then-cancel record (status CANCELED/CANCELLED
    // with nonzero fillshares) is no longer indistinguishable from a true
    // non-fill - see docs/status/gaps.md's "Partial-fill accounting" entry.
    getOrderStatus = async (orderNo: string, orders?: any[]): Promise<{ status: string; fillPrice?: number; filledQuantity?: number; reason?: string }> => {
        const list = orders ?? (await this.getOrderBook());
        const match = list.find((o) => o.norenordno === orderNo);
        if (!match) return { status: 'PENDING', filledQuantity: 0 };
        // Left undefined when the record omits the field, so a caller can tell "zero filled" from "unknown".
        const filledQuantity = match.fillshares === undefined || match.fillshares === null ? undefined : Number(match.fillshares);
        const rowPrice = match.avgprc ?? match.flprc ?? match.avgPrice;
        const fillPrice = rowPrice && Number(rowPrice) > 0 ? Number(rowPrice) : undefined;
        if (match.status === 'COMPLETE') {
            return { status: 'COMPLETE', fillPrice, filledQuantity };
        }
        // Accept both spellings seen across Shoonya/Finvasia's own
        // documentation for a rejection ('REJECTED' per the official FAQ's
        // enum, 'REJECT' per the ShoonyaApi-py README's own sample response -
        // the two contradict each other and neither has been confirmed
        // against this specific account's live API yet) and both spellings
        // for a cancellation ('CANCELLED'/'CANCELED'), normalizing to one
        // canonical string either way so callers never need their own
        // spelling table.
        if (match.status === 'REJECTED' || match.status === 'REJECT') {
            return { status: 'REJECTED', filledQuantity, ...(match.rejreason ? { reason: String(match.rejreason) } : {}), ...(Number(filledQuantity ?? 0) > 0 && fillPrice ? { fillPrice } : {}) };
        }
        if (match.status === 'CANCELED' || match.status === 'CANCELLED') {
            // A partial fill before the cancel: its average price travels with it so the caller can book the filled part.
            return { status: 'CANCELLED', filledQuantity, ...(Number(filledQuantity ?? 0) > 0 && fillPrice ? { fillPrice } : {}) };
        }
        return { status: 'PENDING', filledQuantity };
    }

    getContractByPriceRange = async( right: string): Promise<string> => {
        const ltp = this.niftyQuote?.ltp || (await this.getNiftyQuote()).ltp
        let result = null;
        const index = 'NIFTY'
        const nseIndex = indexMap.get(index);
        const factor = 50
        const floorPrice = Math.floor(ltp/factor) * factor;
        const ceilPrice = Math.ceil(ltp/factor) * factor;
        const floorDiff = Math.abs(floorPrice - ltp)
        const ceilDiff = Math.abs(ceilPrice - ltp)
        Log.log('Prism.getContractByPriceRange: ltp: ', ltp, ' floorPrice: ', floorPrice, ' ceilPrice: ', ceilPrice, ' right: ', right, ' floorDiff: ', floorDiff, ' ceilDiff: ', ceilDiff)
        
        for(var depth = 0; depth < 5; depth++) {
            let strikePrice = floorDiff > ceilDiff ? ceilPrice: floorPrice
            Log.log('Strike Price: ', strikePrice, ' depth: ', depth, ' right: ', right)
            if (right == 'call') {
                strikePrice += (depth * factor)
            } else {
                strikePrice -= (depth * factor)
            }
            
            const contract = await nseIndex.findTokenFor(index, right, strikePrice);
            const quote = await this.getOptionQuote(contract);
            Log.log('Prism.getContractByPriceRange: strikePrice: ', strikePrice, ' ltp: ', quote.ltp)
            if (f.isPriceInRange(quote.ltp)) {
                result = contract;
                break;
            } else {
                Log.log('[Search] Contract price not in configured range, trying next depth')
            }
        }

        if (result == null) {
            for(var depth = 1; depth < 5; depth++) {
                let strikePrice = floorDiff > ceilDiff ? ceilPrice: floorPrice
                if (right == 'call') {
                    strikePrice -= (depth * factor)
                } else {
                    strikePrice += (depth * factor)
                }
                
                const contract = await nseIndex.findTokenFor(index, right, strikePrice);
                const quote = await this.getOptionQuote(contract);
                Log.log('Prism.getContractByPriceRange: strikePrice: ', strikePrice, ' ltp: ', quote.ltp)
                if (f.isPriceInRange(quote.ltp)) {
                    result = contract;
                    break;
                } else {
                    Log.log('[Search] Contract price not in configured range, trying next depth')
                }
            }
        }

        return result

    }

    buyContract = async(contract, qty, price?, userContext?: UserContext) => {
        if (!price) {
            const quote = await this.getStockOptionQuote(contract);
            console.log('OptionQuote: ', quote)
            price = quote.ltp
        }
        const lotSize = await this.findLotSizeByContract(contract);
        const lotSizeAsInt = parseInt(lotSize);
        if (!qty) {
            if (userContext?.investmentMode === 'investmentAmount') {
                const amountPerLot = price * lotSizeAsInt;
                qty = amountPerLot > 0 ? Math.floor(userContext.availableAmount / amountPerLot) * lotSizeAsInt : 0;
            } else {
                const lotCount = userContext?.lotLimit ?? Config.lotCount;
                qty = lotCount * lotSizeAsInt;
            }
        }
        const user = userContext?.email;

        const transactionType = 'B'
        const limit = "LMT"
        const nse = "NFO"
        const normal = "M" //for fno
        let response: any = {};
        let filledQty = 0;
        let lastError: any = null;

        if (!(qty > 0)) throw new Error(`buyContract: invalid quantity ${qty} for ${contract}`);
        const parts = splitQty(qty)
        for (let i = 0; i < parts.length; i++) {
            const partQty = parts[i];
            const order = {
                "trantype": transactionType,
                "prd": normal,
                "exch": nse,
                "tsym": contract,
                "qty": partQty,
                "prctyp": limit,
                "prc": price
            }

            try {
                response = await this._placeOrderWithForce(order, user)
                Log.log(`[Order] Placed ${response?.tsym} orderId=${response?.norenordno} qty=${response?.qty} price=${response?.prc}`)
                filledQty += partQty;
            } catch (e) {
                lastError = e;
                Log.log(`[Order] Leg ${i + 1}/${parts.length} FAILED for ${contract} (qty ${partQty}) - stopping, ${filledQty} already filled:`, e);
                break;
            }
        }

        if (filledQty === 0) {
            throw lastError ?? new Error(`buyContract: no leg filled for ${contract} (requested qty ${qty})`);
        }
        if (lastError) {
            Log.log(`[Order] buyContract PARTIAL FILL for ${contract}: ${filledQty}/${qty} - recording the real filled quantity, not the requested one`);
        }
        response.qty = filledQty
        return response

    }

    // Cover order (prd 'H') - protects the position with a broker-native
    // stop-loss leg placed at entry, mirroring ANT.placeCoverOrder's shape:
    // the fill price isn't known before submission, so - same reasoning as
    // antExecutor.enterPosition's bracket-order branch - this quotes first,
    // derives a marketable limit price from that quote, and computes the
    // absolute book-loss price (blprc) from *that* reference price, not the
    // eventual real fill. Unverified against a live Shoonya response - see
    // ToDo.md's live-verification entry for this feature; if `bookloss_price`
    // turns out to need a different convention (e.g. points instead of an
    // absolute price) this will reject or silently mis-bracket the position,
    // exactly the same caveat class ANT's placeBracketOrder/placeCoverOrder
    // already carry.
    // `entryLimit`: the entry price from the central order price (the best bid); without it the legacy LTP + 1% is used.
    placeCoverOrder = async (contract: string, qty: number, stopLossPoints: number, userContext?: UserContext, entryLimit?: number): Promise<any> => {
        let limitPrice = entryLimit as number;
        if (entryLimit === undefined) {
            const quote = await this.getStockOptionQuote(contract);
            limitPrice = Math.round(quote.ltp * 1.01 * 20) / 20;
        }
        const bookLossPrice = Math.round((limitPrice - stopLossPoints) * 20) / 20;

        if (!qty) {
            const lotSize = await this.findLotSizeByContract(contract);
            const lotSizeAsInt = parseInt(lotSize);
            const lotCount = userContext?.lotLimit ?? Config.lotCount;
            qty = lotCount * lotSizeAsInt;
        }
        const user = userContext?.email;

        const order = {
            "trantype": 'B',
            "prd": 'H',
            "exch": 'NFO',
            "tsym": contract,
            "qty": qty,
            "prctyp": 'LMT',
            "prc": limitPrice,
            "bookloss_price": bookLossPrice,
        };

        Log.log(`[Order] Placing cover order ${contract} qty=${qty} limit=${limitPrice} bookLoss=${bookLossPrice}`);
        const response = await this._placeOrderWithForce(order, user);
        Log.log(`[Order] Cover order placed ${response?.contract} orderId=${response?.norenordno} qty=${response?.qty}`);

        if (response?.norenordno) {
            try {
                response.price = await this.getOrderFillPrice(response.norenordno, limitPrice);
            } catch (e: any) {
                if (!e?.timedOut) throw e;
                // Order was placed and is tracked via its norenordno; don't discard it just because the
                // fill wasn't confirmed in time - fall back to the requested limit price as before.
                Log.log(`[Order] Cover order ${response.norenordno} fill not confirmed in time - using requested price ${limitPrice}`);
                response.price = limitPrice;
            }
        }
        return response;
    }

    // Polls get_orderbook for this order's terminal status, mirroring
    // ANT.getFillPrice's poll/timeout shape and multi-field fallback (the
    // real field name for a filled Noren order's average price is
    // unconfirmed live for this endpoint specifically - falls back through
    // the same candidates ANT's getFillPrice already needed). Falls back to
    // the requested limit price if the broker never confirms a fill within
    // the timeout, matching this file's existing buyContract behavior
    // (trusts the requested price) rather than throwing and orphaning an
    // otherwise-successful order.
    getOrderFillPrice = async (orderNo: string, requestedPrice: number, maxAttempts = 12, intervalMs = 5000): Promise<number> => {
        if (MOCK_BROKER) return requestedPrice;
        for (let attempt = 0; attempt < maxAttempts; attempt++) {
            let match: any;
            try {
                const orders: any[] = await this.getOrderBook();
                match = orders.find((o) => o.norenordno === orderNo);
            } catch (e) {
                Log.log(`[Order] getOrderFillPrice poll attempt ${attempt + 1}/${maxAttempts} failed for ${orderNo}:`, e);
                await delay(intervalMs);
                continue;
            }
            // Deliberately outside the try/catch above - this throw must
            // propagate to the caller, not get caught by the fetch's own
            // catch and logged as a transient polling failure. That exact
            // bug existed here before: a genuinely REJECTED/CANCELLED order
            // threw inside the try, was swallowed by the catch below it,
            // and this function silently retried for the full timeout before
            // falling back to `return requestedPrice` - trusting a broker
            // rejection as if it had filled at the requested price. Found via
            // code-review while widening the REJECT/REJECTED and
            // CANCELED/CANCELLED spelling match below (see getOrderStatus's
            // comment above for that ambiguity).
            if (match && (match.status === 'REJECTED' || match.status === 'REJECT' || match.status === 'CANCELED' || match.status === 'CANCELLED')) {
                throw new Error(`Prism cover order ${orderNo} ended ${match.status}: ${JSON.stringify(match)}`);
            }
            if (match && match.status === 'COMPLETE') {
                const fillPrice = match.avgprc ?? match.flprc ?? match.avgPrice;
                if (fillPrice) return Number(fillPrice);
                Log.log(`[Order] Cover order ${orderNo} COMPLETE but no recognizable fill-price field - using requested price ${requestedPrice}:`, match);
                return requestedPrice;
            }
            await delay(intervalMs);
        }
        // Never confirmed filled: surface that instead of booking the requested price as a fill.
        // The order is still live at the broker; callers decide what to do (tagged `timedOut`).
        throw Object.assign(
            new Error(`Prism order ${orderNo} fill not confirmed within ${maxAttempts * intervalMs}ms (requested price ${requestedPrice})`),
            { timedOut: true }
        );
    }

    // Closes a cover-order position - Shoonya/Noren's exit_order (already
    // live, product_type-aware) mirrors ANT.exitBracketOrder.
    exitCoverOrder = async (orderNo: string): Promise<void> => {
        const reply: any = await NorenRestApi.exit_order(orderNo, 'H');
        if (reply?.stat !== 'Ok') {
            throw new Error(`Prism exitCoverOrder failed for ${orderNo}: ${JSON.stringify(reply)}`);
        }
    }

    // Cancels a still-resting (unfilled) order - RestAPI.ts's cancel_order
    // was already live, just never exposed above this layer.
    // Changes the limit price of a resting day order (lock profits). `quantity` is the order's total quantity.
    modifyOrder = async (orderNo: string, tsym: string, quantity: number, price: number, exchange: 'NFO' | 'BFO' = 'NFO'): Promise<void> => {
        Log.log(`[Order] Modify Prism order ${orderNo} ${tsym} to price ${price}`);
        const reply: any = await NorenRestApi.modify_order({ orderno: orderNo, exch: exchange, tsym, quantity, price, prctyp: 'LMT' });
        if (reply?.stat !== 'Ok') {
            throw new Error(`Prism modifyOrder failed for ${orderNo}: ${JSON.stringify(reply)}`);
        }
    }

    cancelOrder = async (orderNo: string): Promise<void> => {
        const reply: any = await NorenRestApi.cancel_order(orderNo);
        if (reply?.stat !== 'Ok') {
            throw new Error(`Prism cancelOrder failed for ${orderNo}: ${JSON.stringify(reply)}`);
        }
    }

    // RestAPI.ts's get_positions (/PositionBook) was already live, just never
    // exposed above this layer. Field names (tsym/token/netqty/netavgprc/exch)
    // are the standard Noren/Shoonya position-book convention but - like the
    // rest of this session's new Prism work - unconfirmed against a live
    // response; falls back defensively (0 qty/price) rather than throwing on
    // an unexpected shape.
    getPositions = async (opts?: { strict?: boolean }): Promise<any[]> => {
        const raw: any = await NorenRestApi.get_positions();
        // strict: a null/non-array reply (a Not_Ok envelope, an expired session) must throw, not read as "no positions" - the
        // never-short guard would otherwise refuse a real exit on a flat-looking account. Checked BEFORE any `?? []` default.
        if (opts?.strict && !Array.isArray(raw)) throw new Error(`Prism get_positions returned a non-array reply: ${JSON.stringify(raw)?.slice(0, 200)}`);
        return Array.isArray(raw) ? raw : [];
    }

    // The Shoonya token currently loaded ('' = none). The pending-order poll uses it to stop retrying a token Shoonya already rejected.
    currentToken = (): string => NorenRestApi.userToken || '';

    // Per-broker session probe (brokerSessions / position reconcile): a Shoonya token is loaded AND a strict positions read works.
    hasValidSession = async (): Promise<boolean> => {
        if (!NorenRestApi.userToken) return false;
        try { await this.getPositions({ strict: true }); return true; } catch { return false; }
    }

    buyIndex = async({ userContext, index, ltp, right, qty }: { userContext?: UserContext, index: string, ltp?: number, right?: string, qty?: number }) => {
        Log.log('Buy Index ', index, ' ltp: ', ltp, ' right: ', right, ' qty: ', qty)
        const nseIndex = indexMap.get(index as string);
        let calculatedRight
        let calculatedOptionPrice
        let calculatedToken
        
        // The index's own strike step (never undefined, so a non-NIFTY index cannot produce NaN strikes).
        const factor = nseIndex.factor
        if (!ltp) {
            const indexQuote = await this.getNiftyQuote()
            ltp = indexQuote.ltp
        }

        const floorPrice = Math.floor(ltp/factor) * factor;
        const ceilPrice = Math.ceil(ltp/factor) * factor;
        const floorDiff = Math.abs(floorPrice - ltp)
        const ceilDiff = Math.abs(ceilPrice - ltp)
        const strikePrice = floorDiff > ceilDiff ? ceilPrice: floorPrice
        // Log.log('LTP: ', ltp, ' FloorPrice: ', floorPrice, ' CeilPrice: ', ceilPrice)
        // Log.log('floorDiff: ', floorDiff, ' ceilDiff: ', ceilDiff, ' strikePrice: ', strikePrice)

        let callStrikePrice = strikePrice;
        const direction = (Config.optionDirection) == "OTM" ? 1 : -1
        callStrikePrice += direction * (Config.depth * factor)
        const callToken = await nseIndex.findTokenFor(index as string, 'call', callStrikePrice);
        
        const callDiff = ltp - callStrikePrice
        
    
        let putStrikePrice = strikePrice
        putStrikePrice += (-direction) * (Config.depth * factor)
        const putToken = await nseIndex.findTokenFor(index as string, 'put', putStrikePrice);
        
        const putDiff = putStrikePrice - ltp
        
        if (Config.bidirection) {
            const callQuote = await this.getOptionQuote(callToken);
            const putQuote = await this.getOptionQuote(putToken);
            Log.log('Bidirection: ', Config.bidirection)
            await this.sendLimitOrder(putToken, putQuote.ltp, 'put', 'buy', qty, userContext);
            return await this.sendLimitOrder(callToken, callQuote.ltp, 'call', 'buy', qty, userContext);

        } else {
            if (right == 'call' || Config.selectedOption == 'call') {
                const callQuote = await this.getOptionQuote(callToken);
                return await this.sendLimitOrder(callToken, callQuote.ltp, 'call', 'buy', qty, userContext);
            } else if (right == 'put' || Config.selectedOption == 'put') {
                const putQuote = await this.getOptionQuote(putToken);
                return await this.sendLimitOrder(putToken, putQuote.ltp, 'put', 'buy', qty, userContext);
            } else {
                const callQuote = await this.getOptionQuote(callToken);
                const putQuote = await this.getOptionQuote(putToken);

                const callExtrinsicPrice = callQuote.ltp - callDiff
                const putExtrinsicPrice = putQuote.ltp - putDiff

                // If the value is more then people are thinking that option will move in that direction
                Log.log('callExtrinsicPrice: ', callExtrinsicPrice, ' putExtrinsicPrice: ', putExtrinsicPrice)
                Log.log('Call, buyQty: ', callQuote.buyQty, ' sellQty: ', callQuote.sellQty, ' change: ', callQuote.changePercent)
                Log.log('Put, buyQty: ', putQuote.buyQty, ' sellQty: ', putQuote.sellQty, ' change: ', putQuote.changePercent)

                if ((callQuote.buyQty > callQuote.sellQty) && (putQuote.buyQty < putQuote.sellQty)) {
                    calculatedRight = 'call'
                } else if ((callQuote.buyQty < callQuote.sellQty) && (putQuote.buyQty > putQuote.sellQty)) {
                    calculatedRight = 'put'
                }

                Log.log('calculatedRight: ', calculatedRight)
                if (calculatedRight == null) {
                    if (callExtrinsicPrice > putExtrinsicPrice) {
                        calculatedRight = 'call'
                    } else {
                        calculatedRight = 'put'
                    }
                }

                calculatedOptionPrice = (calculatedRight == 'put') ? putQuote.ltp : callQuote.ltp
                calculatedToken = (calculatedRight == 'put') ? putToken : callToken
                // Log.log('calculatedRight: ', calculatedRight, ' calculatedStrikePrice: ', calculatedStrikePrice)
                // Log.log('calculatedOptionPrice: ', calculatedOptionPrice, ' calculatedToken: ', calculatedToken)
                return await this.sendLimitOrder(calculatedToken, calculatedOptionPrice, calculatedRight, 'buy', qty, userContext);
            }
        }
    }

    calculateRight = async(ltp) => {
        const nseIndex = indexMap.get('NIFTY');
        let calculatedRight
        
        // The index's own strike step (never undefined, so a non-NIFTY index cannot produce NaN strikes).
        const factor = nseIndex.factor
        if (!ltp) {
            const indexQuote = await this.getNiftyQuote()
            ltp = indexQuote.ltp
        }

        const floorPrice = Math.floor(ltp/factor) * factor;
        const ceilPrice = Math.ceil(ltp/factor) * factor;
        const floorDiff = Math.abs(floorPrice - ltp)
        const ceilDiff = Math.abs(ceilPrice - ltp)
        const strikePrice = floorDiff > ceilDiff ? ceilPrice: floorPrice

        let callStrikePrice = strikePrice;
        const direction = (Config.optionDirection) == "OTM" ? 1 : -1
        callStrikePrice += direction * (Config.depth * factor)
        const callToken = await nseIndex.findTokenFor('NIFTY', 'call', callStrikePrice);
        
        const callDiff = ltp - callStrikePrice
        
    
        let putStrikePrice = strikePrice
        putStrikePrice += (-direction) * (Config.depth * factor)
        const putToken = await nseIndex.findTokenFor('NIFTY', 'put', putStrikePrice);
        
        const putDiff = putStrikePrice - ltp
        
        const callQuote = await this.getOptionQuote(callToken);
        const putQuote = await this.getOptionQuote(putToken);

        const callExtrinsicPrice = callQuote.ltp - callDiff
        const putExtrinsicPrice = putQuote.ltp - putDiff

        // If the value is more then people are thinking that option will move in that direction
        Log.log('callExtrinsicPrice: ', callExtrinsicPrice, ' putExtrinsicPrice: ', putExtrinsicPrice)
        Log.log('Call, buyQty: ', callQuote.buyQty, ' sellQty: ', callQuote.sellQty, ' change: ', callQuote.changePercent)
        Log.log('Put, buyQty: ', putQuote.buyQty, ' sellQty: ', putQuote.sellQty, ' change: ', putQuote.changePercent)
        
        if ((callQuote.buyQty > callQuote.sellQty) && (putQuote.buyQty < putQuote.sellQty)) {
            calculatedRight = 'call'
        } else if ((callQuote.buyQty < callQuote.sellQty) && (putQuote.buyQty > putQuote.sellQty)) {
            calculatedRight = 'put'
        }

        Log.log('calculatedRight: ', calculatedRight)
        if (calculatedRight == null) {
            if (callExtrinsicPrice > putExtrinsicPrice) {
                calculatedRight = 'call'
            } else {
                calculatedRight = 'put'
            }
        }
        return calculatedRight
        
    }

    sendLimitOrder = async (tsym: string, price: number, right: string, action: string, quantity: number, userContext?: UserContext) : Promise<OrderInfo> => {
        const user = userContext?.email;
        const limit = "LMT"
        Log.log('tsym: ' +tsym);
        const indexObj = tsym.startsWith('BANK') ? indexMap.get('BANKNIFTY') : tsym.startsWith('NIFTY') ? indexMap.get('NIFTY') : indexMap.get('FINNIFTY');
        let qty = quantity;
        if (!qty) {
            qty = indexObj.getQuantity(price, userContext);
        }
        
        if (!(qty > 0)) {
            throw new Error(`Order is not placed, qty: ${qty} price: ${price}`);
        }
        const nse = "NFO"
        const normal = "M" //for fno
        const order = {
            "trantype": 'B',
            "prd": normal,
            "exch": nse,
            "tsym": tsym,
            "qty": qty,
            "prctyp": limit,
            "prc": round(price)
        }

        await this._placeOrder(order, user);
        const token = await this.getToken(order.tsym);
        return {
            "contract": tsym,
            "qty": qty,
            "price": price,
            "lastOrderedPrice": price,
            "token": token,
            "profit": 0,
            "status": OrderStatus.ORDERED
        }
        
    }

    _placeOrder = async (order, user?: string) => {
        // Can have a condition not to place an order
        await this._placeOrderWithForce(order, user)
    }

    // Every Prism order this process has placed (both place_order sites): see ANT.placedOrderIds.
    private placedOrderIds = new Set<string>();
    isOwnOrder = (orderId: string): boolean => this.placedOrderIds.has(String(orderId));

    _placeOrderWithForce = async (order, user?: string) => {
        Log.log('Place Order ', order);
        if (user) {
            bookkeeping.trackPendingOrder(order.tsym, user);
        }
        try {
            if (!(Number(order.qty) > 0)) {
                throw new Error(`Prism: refusing to place a zero/invalid-quantity order for ${order.tsym} (qty=${order.qty})`);
            }
            await this._assertSaneOptionPrice(order.tsym, order.prc);
            const response = await NorenRestApi.place_order(order) as any;
            Log.log('User: ', user, 'Response from place_order: ', response)
            this._assertOrderAccepted(response, order);
            this.placedOrderIds.add(String(response.norenordno));
            if (user && response?.norenordno) {
                bookkeeping.trackOrder(response.norenordno, user);
            }
            const token = await this.getToken(order.tsym);
            if (!MOCK_BROKER) {
                await delay(2000)
            }
            Log.log('Returning price ', order.prc, ' for ', order.tsym)

            return {
                "contract": order.tsym,
                "qty": order.qty,
                "price": order.prc,
                "lastOrderedPrice": order.prc,
                "token": token,
                "profit": 0,
                "status": OrderStatus.ORDERED,
                "norenordno": response?.norenordno,
            }
        } finally {
            if (user) bookkeeping.clearPendingOrder(order.tsym, user);
        }
    }

    // A Noren reply is only an accepted order when stat is 'Ok' AND it carries an order number;
    // {stat:'Not_Ok', emsg} (or an empty reply) means nothing was placed.
    _assertOrderAccepted = (reply: any, order: any) => {
        if (!reply || (reply.stat !== undefined && reply.stat !== 'Ok') || !reply.norenordno) {
            // The broker ANSWERED with a rejection: definitively not placed (safe to retry). A missing reply is ambiguous and is not tagged.
            const answered = !!reply && reply.stat !== undefined && reply.stat !== 'Ok';
            const refusal = new Error(`Prism order for ${order?.tsym} was not accepted: ${reply?.emsg ?? JSON.stringify(reply) ?? 'no reply'}`);
            throw answered ? markNotPlaced(refusal) : refusal;
        }
        brokerOrderAccepted('prism');
    }

    // Equity delivery (NSE cash, prd 'C') order for scripts/momentum-amo.js. amo=true sets Noren's amo flag (after-market order). NOT yet verified
    // against a live Shoonya response: tsym '<SYMBOL>-EQ' and the amo flag - check the first live order's logged reply.
    placeEquityDelivery = async (params: { symbol: string; qty: number; side: 'B' | 'S'; amo: boolean; price?: number }): Promise<{ orderNo: string }> => {
        if (!(params.qty > 0)) throw new Error(`Prism: refusing a zero/invalid-quantity order for ${params.symbol}`);
        const order = {
            trantype: params.side, prd: 'C', exch: 'NSE', tsym: `${params.symbol}-EQ`, qty: params.qty,
            prctyp: params.price === undefined ? 'MKT' : 'LMT', prc: params.price ?? 0, amo: params.amo,
        };
        Log.log('[Prism] equity order', order);
        const response = await NorenRestApi.place_order(order) as any;
        Log.log('[Prism] equity order reply', response);
        this._assertOrderAccepted(response, order);
        this.placedOrderIds.add(String(response.norenordno));
        return { orderNo: String(response.norenordno) };
    }

    squareOffOrder = async (token, qty, user?: string, price?: number) => {
        let tsymForCleanup: string | undefined;
        try {
            const tsym = await this.getContract(token);
            if (!tsym) {
                throw markNotPlaced(new Error(`could not resolve tsym for token ${token}`));
            }
            // No true MARKET orders anywhere (a blind market order has no price floor): the caller must give a limit price.
            if (!(price && price > 0)) {
                throw markNotPlaced(new Error(`no limit price given for ${tsym} - refusing a MARKET square-off`));
            }

            const order = {
                "trantype": 'S',
                "prd": "M",
                "exch": exchangeForTsym(tsym),
                "tsym": tsym,
                "qty": qty,
                "prctyp": "LMT",
                "prc": price
            }

            Log.log('Square off Order ', order);
            if (user) {
                bookkeeping.trackPendingOrder(tsym, user);
                tsymForCleanup = tsym;
            }
            // The axios interceptor in RestAPI.ts already unwraps `.data`.
            const orderReply = await NorenRestApi.place_order(order) as any;
            this._assertOrderAccepted(orderReply, order);
            this.placedOrderIds.add(String(orderReply.norenordno));
            if (user) {
                bookkeeping.trackOrder(orderReply.norenordno, user);
            }
        } catch (e) {
            // Rethrown: swallowing this made callers (Monitor, Decision) treat a failed exit as a successful one.
            Log.log(`[Prism] squareOffOrder failed for token ${token}:`, e?.message ?? e);
            throw e;
        } finally {
            if (user && tsymForCleanup) bookkeeping.clearPendingOrder(tsymForCleanup, user);
        }
    }

    getOrders = async () => {
        const orders : Order[] = []
        const response = await this.getOrderBook()
        // Log.log('Response: ', response)
        for(let i = 0; i < response.length; i++) {
            const orderItem = response[i];
            Log.log('Order Item: ', orderItem)
            if (orderItem.stat !== 'Not_Ok') { 
                if (orderItem.status != 'COMPLETE') {
                    const order = Order.fromPrism(orderItem)
                    order.token = await this.getToken(order.tsym)
                    orders.push(order)
                }                
            }
        }
        
        Log.log('Orders size: ', orders)
       
        return orders
    }

    // The broker-side trade book (Shoonya /TradeBook): one row per fill (norenordno, trantype, tsym, flqty, flprc, fltm, ...). Throws on a
    // failed read (expired session, rate limit, non-array reply) - never [] for an error; only a genuine 'no data' reply is an empty book.
    getTrades = async (): Promise<any[]> => {
        const raw: any = await NorenRestApi.get_tradebook();
        if (!Array.isArray(raw)) throw new Error(`Prism get_tradebook returned a non-array reply: ${JSON.stringify(raw)?.slice(0, 200)}`);
        return raw;
    }

    // Platform bookkeeping rows (in-memory, order process only) - NOT the broker trade book; see getTrades.
    getTradeList = () => {
        return bookkeeping.trades;
    }


    refreshTradeList = async () => {
        // const response = await NorenRestApi.get_tradebook() as any
        const response = await NorenRestApi.get_positions() as any
        Log.log('Positions: ', response)

        const trades: Trade[] = []
        if (!Array.isArray(response)) {
            return;
        }
        response.forEach(element => {
            if (parseInt(element.netqty, 10) > 0) {
                Log.log('Construct trade now in refresh trades')
                var trade = Trade.fromPrism(element);
                Log.log('Trade sym: ', trade.tsym, ' trade.quantity: ', trade.quantity)
                if ((trade.tsym.startsWith('NIFTY') || trade.tsym.startsWith('SENSEX')) && trade.quantity > 0) {
                    trade.broker = 'prism';
                    trades.push(trade)
                }
            }
        });
        // Replace only Prism's own rows: this used to overwrite bookkeeping.trades wholesale, dropping every kite/ant/breeze position
        // from risk bookkeeping.
        bookkeeping.refreshTrades([...bookkeeping.trades.filter((t) => t.broker !== 'prism'), ...trades]);
        return bookkeeping.trades;
    }
}




