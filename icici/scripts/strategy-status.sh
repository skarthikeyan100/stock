#!/usr/bin/env bash
# Realized / unrealized P&L for EVERY strategy, not a fixed list (from the running `order` process): one table per strategy, one per broker
# (kite / ant / breeze / prism), then UNREALIZED BY BROKER AND STRATEGY: one row per open position with the contract, bought price,
# live price, resting sell price and unrealized P&L.
# Live price: the trading process's last tick for the contract; a live ANT quote only when it has no tick from the last 5 minutes, else the stored
# price (marked `*`). Under BY STRATEGY, `NET (realized + unrealized)` adds the two totals: platform trades only, never the brokers' books.
# Which strategies: ONLY those enabled in config.yml (expanded per broker the way the platform names instances: <userId>, <userId>-ANT,
# <userId>-Breeze), shown with zeros until they trade, so a newly enabled strategy appears with no change here. Trades of a disabled
# strategy are left out of every table (user's rule, 2026-11-13); the by-broker table is filtered the same way (?match=).
# `traded` (the `a` key of `npm run status`) drops that filter: every strategy with a trade in the scope is listed, enabled or not, and counts in
# every table; enabled ones keep their zero rows. The date scope is unchanged (`all` is what widens it).
# The admin listed on the FrontendStrategy block (config.yml) counts as one strategy: the admin's OWN trades (not the mirrored copies of
# other users' trades) show as the `FrontendStrategy` row in
# every table (with a zero row before they trade). Other real users stay out.
# If config.yml cannot be read, a WARNING says the enabled-strategy filter could not be applied: every strategy with trades is listed, disabled
# ones included, still without real users (emails) or paper trades, and no zero rows.
# RESTING SELL is what rests NOW for that row's user + broker + contract: the order side's pending sell orders in Mongo (pendingLimitOrders,
# pendingAntLimitOrders, pendingBreezeLimitOrders, pendingPrismLimitOrders; read only). A filled or cancelled order is not there, a re-priced one
# is there at its new price. The price is the one stored on the pending order; an order tracked without it (placed by an older process) takes the
# price of the order process's "Bare .. limit sell .. price=<p> for <user>" log line that placed that order id (today's log), "?" if none.
# One price covering the whole row prints as "<price>"; otherwise "<price> x<qty>" per price. No pending order: a Kite GTT / exit-monitor line
# "target <price> / stop <price> protected via <gtt|..>" shows "<price> (<gtt|..>)", else the position's target "<price> (tick)", else "-".
# By default ONLY trades OPENED today (IST day of the trade's entry time) count, realized and unrealized: a trade bought on an earlier day and
# sold today, or still open from an earlier day, is left out (?opened=today on /strategyPnl; a trade with no entry time counts as today).
# With `all` it also counts trades opened on an earlier day but closed today and positions still open from earlier days (?opened=all), and lists
# every disabled strategy that has trades beside the enabled ones (which keep their zero rows).
# `users` switches to the REAL USERS who trade from the frontend (Trade.user is an email; strategy pseudo-users are not): BY USER, BY BROKER,
# OPEN POSITIONS by user (target/stop as stored on the position, "-" if none) and the day's closed TRADES one row each (?match=@ on /strategyPnl,
# ?closed=1 for the closed rows). The admin email also carries the mirrored shares of other users buys (settings.mirrorPercentage); a trade row
# does not record that, so admin rows are not marked. The strategy tables are not printed in this mode; `all` works the same way.
# `net` prints today's P&L from the brokers' OWN books (kite, ant, prism, breeze), so orders placed outside the platform (manual) count too. This is the one exception to the manual-orders-are-ignored rule.
# Output is ONE number and nothing else (user's rule 2026-11-26): the net, realized + unrealized summed over the brokers (2 decimals). Each broker uses its OWN convention: kite, ant, prism the DAY-AVERAGE (realized = sold qty x (avg sell - avg buy), unrealized = open qty x (ltp - avg of the open side)), not FIFO); breeze reports the average of its still-open lots, so it is FIFO per contract from its trade book (the last 7 days, so a lot carried from an earlier day is closed against its own buy price; only today's closes are realized). A carried-over lot counts from its BUY price (entry cost) on every broker, so the earlier days' move is included: ant and prism value it at the previous close, so it is rebased to ant overnightPrice / prism upldprc. A contract Kite carried from an earlier day is taken from its NET row (Kite's own pnl, from the entry cost, so it includes the earlier days' move). Kite derives the split from its buy/sell value fields (it reports every pnl as unrealised), ant and prism use their own realized/unrealized fields, breeze (no P&L reported) is derived from its trade book. A proof per broker (total = the broker's own pnl / MtoM / amounts, breeze net quantity and FIFO open-lot average = its positions), or a carried-over contract on ant / prism with no entry cost, leaves that broker out and the same line then ends with `(EXCLUDES <broker> (<why>), ...)`. If no broker gives a figure the one line is `ERROR: ...` instead. `net all` is accepted and prints the same.
# Paper is left out by the BROKER of each trade / position, never by a strategy's current config: a real trade of a strategy that is on paper now stays
# in BY STRATEGY and BY BROKER (their TOTALs agree), a paper trade never shows, and a paper-only strategy with no real trade has no row.
# `reconcile` is the same-day proof that the platform's books agree with the brokers' fills: per broker and per contract, sell value - buy value of the platform's
# own fills plus the cost of its open lots (from each broker's trade book, /strategyPnl?detail=1) against the platform's closedTrades realized (/strategyPnl?closed=1),
# listing every contract that differs by more than 1.5 rupees x lots with the likely cause (a fill with no raw Trade doc, an order-id collision with another broker,
# a Sell with no closedTrades row, a duplicated or mis-priced booking). A pairing difference is not a gap; the user's manual orders are left out except what the
# platform booked from them. A contract traded on an earlier day is compared over its whole life (all its closedTrades rows against all the book's days) when the
# broker's book still lists every one of its fills, else it is named as NOT checked. Read-only (dist/tools/reconcileRealized.js; the platform's own 15:45 sync logs the same gaps as `realizedGap` ALERT lines).
# Usage: scripts/strategy-status.sh [net|users|reconcile] [all] [traded] [port]
#   e.g.  scripts/strategy-status.sh   |  scripts/strategy-status.sh all 3000  |  scripts/strategy-status.sh 3000  |  scripts/strategy-status.sh users  |  scripts/strategy-status.sh users all
OPENED=today
USERS=0
NET=0
TRADED=0
ARGS=()
for a in "$@"; do if [ "$a" = "reconcile" ]; then RECONCILE=1; fi; done
for a in "$@"; do if [ "$a" = "all" ]; then OPENED=all; elif [ "$a" = "reconcile" ]; then :; elif [ "$a" = "users" ]; then USERS=1; elif [ "$a" = "net" ]; then NET=1; elif [ "$a" = "traded" ]; then TRADED=1; else ARGS+=("$a"); fi; done
PORT="${ARGS[0]:-3000}"
if [ "$1" = "reset" ]; then PORT="${2:-3000}" exec node "$(dirname "$0")/claude/status-since-reset.js"; fi
for a in "$@"; do if [ "$a" = "list" ]; then
  cat <<'LIST'
status             3 tables (BY STRATEGY, BY BROKER, UNREALIZED BY BROKER AND STRATEGY): trades opened today, ACTIVE strategies (enabled, max-profit/max-loss not latched today) and FrontendStrategy (its listed users) only
status all         the same 3 tables, also trades opened on an earlier day and closed today or still open; includes disabled strategies
status traded      the same 3 tables, trades opened today of every strategy that traded, enabled or not (in `npm run status`: key a = this, key d = enabled only)
status users       the real users (emails) who trade from the frontend: BY USER, BY BROKER, OPEN POSITIONS, closed TRADES (opened today)
status users all   the same, also earlier-day trades
status net         one number: today's net P&L from the brokers' own books (proof-checked), manual orders included; names any broker it excludes
status reconcile   per broker and contract: the platform fills' cash + open cost against the platform's closedTrades (manual orders left out), every contract that differs (> 1.5 rupees x lots) with the likely cause
status paper       paper-broker strategies (GammaBurst, HighLow on paper): config, paper positions and trades, log lines
status reset       closed trades bought after each strategy's last reset today, with a total
status list        this list
LIST
  exit 0
fi; done
if [ "${RECONCILE:-0}" = 1 ]; then
  exec node "$(dirname "$0")/../dist/tools/reconcileRealized.js" "$PORT"
fi
if [ "$NET" = 1 ]; then
  # `status net` (user's rule 2026-11-20: the brokers' OWN books, so manual / non-platform orders count too; 2026-11-25: realized, unrealized and total
  # must equal what each broker itself reports, rupee for rupee, 2 decimals). Per broker (kite/ant/prism use the broker's DAY-AVERAGE convention: realized =
  # sold qty * (average sell - average buy), unrealized = open qty * (ltp - average of the open side); NOT FIFO; verified 2026-11-25: ANT and Prism netAveragePrice = day buy average and their realized equals the day-average figure, not FIFO; Breeze below is FIFO)::
  #   kite   = positions.day (today's trades only), EXCEPT a contract whose positions.net row has overnight_quantity != 0: its NET row is used (Kite's own
  #            pnl, from the entry cost). The DAY row always shows overnight_quantity 0 and books the sale of a carried lot as a short with no cost
  #            (verified 2026-12-14). Kite labels every pnl "unrealised" (realised is always 0), so the split is derived from its own buy/sell value and
  #            quantity fields with that convention; a carried row whose split cannot be derived is counted whole (its pnl) as unrealized.
  #   ant    = realizedPnl / unrealizedPnl of its positions (its own fields); proof MtoM = realized + unrealized.
  #   prism  = rpnl / urmtom of its positions (its own fields); proof (totsellamt - totbuyamt + netqty*lp) = rpnl + urmtom.
  #            ant / prism CARRIED lots (user's rule 2026-12-14: counted from the buy price, like kite and breeze): their own figures value them at the
  #            previous close (verified 2026-12-14: ant MtoM = daySellValue - dayBuyValue + netQty*ltp - overnightQty*previousDayClose; prism
  #            cfbuyavgprc = previous close), so the row is rebased to the entry cost (ant overnightPrice, prism upldprc) and split with the day-average
  #            convention; a row without that price, or failing that proof, leaves the broker out.
  #   breeze = reports no P&L (positions pnl is null), so derived from its trade book (last 7 days) with FIFO per contract, counting today's closes and the open lots
  #            (its position average_price is the average of the open lots, verified 2026-11-25; the book lists newest first within a day and exchange);
  #            proof: net quantity and FIFO open-lot average (0.05) per contract equal the positions, so a lot opened before the book starts fails it.
  #            No broker figure exists to compare the money with.
  # Any proof that fails, a carried-over contract on ant / prism without an entry cost or an unreadable book leaves that broker out (named with the reason after the number), never a different number.
  # Output: the number only, no table and no users row.
  K="$(curl -s -m20 "localhost:$PORT/broker/kite/positions")"; A="$(curl -s -m20 "localhost:$PORT/broker/ant/positions")"
  P="$(curl -s -m20 "localhost:$PORT/broker/prism/positions")"; B="$(curl -s -m20 "localhost:$PORT/broker/breeze/positions")"
  BT="$(curl -s -m20 "localhost:$PORT/broker/breeze/trades")"
  # payloads go through private temp files (an env string is capped near 128 KB; the Breeze trade book exceeds it)
  NETDIR="$(mktemp -d)"; trap 'rm -rf "$NETDIR"' EXIT
  printf '%s' "$K" >"$NETDIR/K"; printf '%s' "$A" >"$NETDIR/A"; printf '%s' "$P" >"$NETDIR/P"; printf '%s' "$B" >"$NETDIR/B"; printf '%s' "$BT" >"$NETDIR/BT"
  NETDIR="$NETDIR" node -e '
process.on("uncaughtException",e=>{console.log("ERROR: net not computed: "+e.message);process.exit(1)});
const parse=s=>{try{return JSON.parse(s)}catch{return null}};
const num=v=>{const n=parseFloat(v);return Number.isFinite(n)?n:0};
const has=v=>v!==null&&v!==undefined&&v!==""&&Number.isFinite(parseFloat(v));
const sum=(rows,f)=>rows.reduce((a,r)=>a+f(r),0);
const TOL=0.011; // broker figures carry paise; a proof may differ by float noise only
// Day-average split of one contract from its totals: bq/bv = bought qty/value, sq/sv = sold qty/value, q = net qty (signed), last = ltp (already x multiplier).
// long (q>=0): realized = sv - sq*avgBuy, unrealized = q*(last - avgBuy); short (q<0): realized = bq*avgSell - bv, unrealized = -q*(avgSell - last).
// realized + unrealized = sv - bv + q*last always (the broker total).
const split=(bq,bv,sq,sv,q,last)=>{
  if(q>=0){const ab=bq>0?bv/bq:0;return {r:sq>0?sv-sq*ab:0,u:q*(last-ab)}}
  const as=sq>0?sv/sq:0;return {r:bq>0?bq*as-bv:0,u:-q*(as-last)};
};
const kite=()=>{
  const k=parse(require("fs").readFileSync(process.env.NETDIR+"/K","utf8"));
  if(!(k&&k.success&&k.positions&&Array.isArray(k.positions.day)&&Array.isArray(k.positions.net)))return {name:"kite",err:"positions unavailable"};
  // A contract carried from an earlier day shows that only on its NET row (the DAY row always says overnight_quantity 0): use the NET row for it.
  const id=p=>[p.exchange,p.tradingsymbol,p.product].join("|");
  const carried=new Map(k.positions.net.filter(p=>num(p.overnight_quantity)!==0).map(p=>[id(p),p]));
  let r=0,u=0,tot=0;
  for(const p of [...k.positions.day.filter(p=>!carried.has(id(p))),...carried.values()]){
    if(!has(p.pnl)||!has(p.buy_value)||!has(p.sell_value)||!has(p.quantity)||!has(p.last_price))return {name:"kite",err:"a position row is unreadable ("+p.tradingsymbol+")"};
    const m=num(p.multiplier)||1,q=num(p.quantity),s=split(num(p.buy_quantity),num(p.buy_value),num(p.sell_quantity),num(p.sell_value),q,num(p.last_price)*m);
    const proven=Math.abs(s.r+s.u-num(p.pnl))<=TOL;
    if(carried.has(id(p))){
      // Kite\u0027s own pnl is the figure; it is split only when the open side\u0027s quantity covers the remainder and the split adds up to it.
      if(q===0)r+=num(p.pnl);
      else if(proven&&num(q>0?p.buy_quantity:p.sell_quantity)>=Math.abs(q)){r+=s.r;u+=s.u}
      else u+=num(p.pnl);
    }else{
      if(!proven)return {name:"kite",err:"proof failed on "+p.tradingsymbol+": realized+unrealized "+(s.r+s.u).toFixed(2)+" != Kite pnl "+num(p.pnl).toFixed(2)};
      r+=s.r;u+=s.u;
    }
    tot+=num(p.pnl);
  }
  if(Math.abs(r+u-tot)>TOL)return {name:"kite",err:"proof failed: total "+(r+u).toFixed(2)+" != sum of Kite pnl "+tot.toFixed(2)};
  return {name:"kite",r,u};
};
const ant=()=>{
  const a=parse(require("fs").readFileSync(process.env.NETDIR+"/A","utf8"));
  if(!(a&&a.success===true&&Array.isArray(a.positions)))return {name:"ant",err:"positions unavailable"};
  let r=0,u=0,tot=0;
  for(const p of a.positions){
    if(!has(p.realizedPnl)||!has(p.unrealizedPnl)||!has(p.MtoM))return {name:"ant",err:"a position row is unreadable ("+p.tradingSymbol+")"};
    if(Math.abs(num(p.realizedPnl)+num(p.unrealizedPnl)-num(p.MtoM))>TOL)return {name:"ant",err:"proof failed on "+p.tradingSymbol+": realized+unrealized != MtoM"};
    const on=num(p.overnightQuantity);
    if(on===0){r+=num(p.realizedPnl);u+=num(p.unrealizedPnl);tot+=num(p.MtoM);continue}
    // carried: MtoM values the lot at the previous close; rebase it to overnightPrice (the entry cost)
    if(!(num(p.overnightPrice)>0)||!(num(p.previousDayClose)>0)||!has(p.dayBuyValue)||!has(p.daySellValue)||!has(p.netQuantity)||!has(p.ltp))return {name:"ant",err:"no entry cost for carried-over contract "+p.tradingSymbol};
    const m=num(p.multiplier)||1,q=num(p.netQuantity),last=num(p.ltp)*m,db=num(p.dayBuyValue),ds=num(p.daySellValue);
    if(Math.abs(ds-db+q*last-on*num(p.previousDayClose)*m-num(p.MtoM))>1)return {name:"ant",err:"proof failed on carried-over "+p.tradingSymbol+": MtoM is not measured from the previous close"};
    const cost=Math.abs(on)*num(p.overnightPrice)*m;
    const s=split(num(p.dayBuyQuantity)+Math.max(on,0),db+(on>0?cost:0),num(p.daySellQuantity)+Math.max(-on,0),ds+(on<0?cost:0),q,last);
    const t=num(p.MtoM)+on*(num(p.previousDayClose)-num(p.overnightPrice))*m;
    if(Math.abs(s.r+s.u-t)>1)return {name:"ant",err:"proof failed on carried-over "+p.tradingSymbol+": day quantities do not add up to the net quantity"};
    r+=s.r;u+=s.u;tot+=s.r+s.u;
  }
  if(Math.abs(r+u-tot)>TOL)return {name:"ant",err:"proof failed: total != sum of MtoM"};
  return {name:"ant",r,u};
};
const prism=()=>{
  const p=parse(require("fs").readFileSync(process.env.NETDIR+"/P","utf8"));
  if(!(p&&p.success&&Array.isArray(p.positions)))return {name:"prism",err:"positions unavailable"};
  let r=0,u=0;
  for(const x of p.positions){
    if(!has(x.rpnl)||!has(x.urmtom)||!has(x.totbuyamt)||!has(x.totsellamt)||!has(x.netqty)||!has(x.lp))return {name:"prism",err:"a position row is unreadable ("+x.tsym+")"};
    const t=(num(x.totsellamt)-num(x.totbuyamt)+num(x.netqty)*num(x.lp))*(num(x.mult)||1)*(num(x.prcftr)||1);
    // Prism rounds each row to paise but computes rpnl and urmtom from the unrounded averages: allow 1 rupee per row
    if(Math.abs(num(x.rpnl)+num(x.urmtom)-t)>1)return {name:"prism",err:"proof failed on "+x.tsym+": rpnl+urmtom "+(num(x.rpnl)+num(x.urmtom)).toFixed(2)+" != sell-buy+net*ltp "+t.toFixed(2)};
    const cb=num(x.cfbuyqty),cs=num(x.cfsellqty);
    if(cb===0&&cs===0){r+=num(x.rpnl);u+=num(x.urmtom);continue}
    // carried: cfbuyamt / cfsellamt value the lot at the previous close; rebase it to upldprc (the entry cost)
    const e=num(x.upldprc),m=(num(x.mult)||1)*(num(x.prcftr)||1);
    if((cb!==0&&cs!==0)||!(e>0)||!has(x.cfbuyamt)||!has(x.cfsellamt)||!has(x.daybuyqty)||!has(x.daysellqty))return {name:"prism",err:"no entry cost for carried-over contract "+x.tsym};
    const s=split(num(x.daybuyqty)+cb,num(x.totbuyamt)-num(x.cfbuyamt)+cb*e,num(x.daysellqty)+cs,num(x.totsellamt)-num(x.cfsellamt)+cs*e,num(x.netqty),num(x.lp));
    const adj=(num(x.cfbuyamt)-cb*e+cs*e-num(x.cfsellamt))*m;
    if(Math.abs((s.r+s.u)*m-(t+adj))>1)return {name:"prism",err:"proof failed on carried-over "+x.tsym+": day quantities do not add up to the net quantity"};
    r+=s.r*m;u+=s.u*m;
  }
  return {name:"prism",r,u};
};
const MON=["Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"];
const ist=new Date(Date.now()+330*60000);
const today=String(ist.getUTCDate()).padStart(2,"0")+"-"+MON[ist.getUTCMonth()]+"-"+ist.getUTCFullYear();
const breeze=()=>{
  const bt=parse(require("fs").readFileSync(process.env.NETDIR+"/BT","utf8")),b=parse(require("fs").readFileSync(process.env.NETDIR+"/B","utf8"));
  if(!(bt&&bt.success===true&&Array.isArray(bt.trades)))return {name:"breeze",err:"trade book unavailable"};
  if(!(b&&b.success===true&&Array.isArray(b.positions)))return {name:"breeze",err:"positions unavailable"};
  const key=t=>[t.expiry_date,num(t.strike_price),t.right].join("|");
  // FIFO per contract (Breeze reports its position average as the average of the lots still OPEN, verified 2026-11-25) over the WHOLE book (7 days), so a
  // lot bought on an earlier day and sold today is closed against its own buy price; only closes made today are realized. The book lists newest first
  // (NFO then BFO), so the rows are reversed and then ordered by day (stable: the order within a day is kept). A lot is signed (+ long, - short).
  const c=new Map();
  for(const t of bt.trades.slice().reverse().sort((a,b)=>Date.parse(a.trade_date)-Date.parse(b.trade_date))){
    const q=num(t.quantity),px=num(t.average_cost);
    if(!(q>0)||!(px>0)||!Number.isFinite(Date.parse(t.trade_date))||(t.action!=="Buy"&&t.action!=="Sell"))return {name:"breeze",err:"trade book has an unreadable row"};
    const k=key(t);if(!c.has(k))c.set(k,{lots:[],r:0,today:false,expiry:t.expiry_date});const x=c.get(k);
    const now=t.trade_date===today;if(now)x.today=true;
    let left=q;const sgn=t.action==="Buy"?1:-1;
    while(left>0&&x.lots.length&&Math.sign(x.lots[0].q)===-sgn){
      const l=x.lots[0],n=Math.min(left,Math.abs(l.q));
      if(now)x.r+=n*(l.q>0?px-l.px:l.px-px); // long lot closed by a sell, short lot closed by a buy
      l.q-=Math.sign(l.q)*n;left-=n;if(l.q===0)x.lots.shift();
    }
    if(left>0)x.lots.push({q:sgn*left,px});
  }
  const pos=new Map();
  for(const p of b.positions){const q=num(p.quantity);if(q>0)pos.set(key(p),{q:p.action==="Sell"?-q:q,avg:num(p.average_price),ltp:num(p.ltp)})}
  let r=0,u=0;
  for(const [k,x] of c){
    const q=sum(x.lots,l=>l.q),p=pos.get(k);
    // skipped: closed on an earlier day, or left open by the book on a contract already expired (settled, no position)
    if(!x.today&&!p&&(q===0||Date.parse(x.expiry)<Date.parse(today)))continue;
    if(q!==0&&(!p||p.q!==q))return {name:"breeze",err:"proof failed: trade book net quantity "+q+" != positions for "+k};
    if(q===0&&p)return {name:"breeze",err:"proof failed: positions hold "+k+" the trade book has closed"};
    r+=x.r;
    if(q!==0){
      if(!(p.ltp>0))return {name:"breeze",err:"no ltp for an open leg"};
      const avg=sum(x.lots,l=>Math.abs(l.q)*l.px)/Math.abs(q);
      if(Math.abs(avg-p.avg)>0.051)return {name:"breeze",err:"proof failed: FIFO open-lot average "+avg.toFixed(2)+" != positions average "+p.avg+" for "+k};
      u+=sum(x.lots,l=>l.q*(p.ltp-l.px));
    }
  }
  for(const k of pos.keys())if(!c.has(k))return {name:"breeze",err:"carried-over contract "+k+" (opened before the trade book starts)"};
  return {name:"breeze",r,u};
};
const brokers=[kite(),ant(),prism(),breeze()];
const f=n=>(n<0?"-":"")+Math.abs(n).toLocaleString("en-US",{minimumFractionDigits:2,maximumFractionDigits:2});
let R=0,U=0;const bad=[];
for(const x of brokers){
  if(x.r===undefined){bad.push(x.name+" ("+x.err+")");continue}
  R+=x.r;U+=x.u;
}
if(bad.length===brokers.length)console.log("ERROR: net not computed: "+bad.join(", "));
else console.log(f(R+U)+(bad.length?"  (EXCLUDES "+bad.join(", ")+")":""));'
  exit 0
fi
HDR="$(mktemp)"; trap 'rm -f "$HDR"' EXIT
if [ "$USERS" = 1 ]; then
Q="opened=$OPENED&match=%40"
BY_USER="$(curl -s -m10 -D "$HDR" "localhost:$PORT/strategyPnl?$Q")"
FILTER_OK=0; grep -qi '^x-opened-filter: today' "$HDR" && FILTER_OK=1
BY_BROKER="$(curl -s -m10 "localhost:$PORT/strategyPnl?by=broker&$Q")"
DETAIL="$(curl -s -m20 "localhost:$PORT/strategyPnl?detail=1&$Q")"
CLOSED="$(curl -s -m10 -D "$HDR" "localhost:$PORT/strategyPnl?closed=1&$Q")"
CLOSED_OK=0; grep -qi '^x-closed-rows: 1' "$HDR" && CLOSED_OK=1
OPENED="$OPENED" FILTER_OK="$FILTER_OK" CLOSED_OK="$CLOSED_OK" BY_USER="$BY_USER" BY_BROKER="$BY_BROKER" DETAIL="$DETAIL" CLOSED="$CLOSED" node -e '
const f=n=>(n>=0?"+":"")+n.toFixed(2);
const parse=s=>{try{const r=JSON.parse(s);return Array.isArray(r)?r:null}catch{return null}};
const byUser=parse(process.env.BY_USER);
if(!byUser){console.log("order process not reachable");process.exit(1)}
if(process.env.OPENED==="today"&&process.env.FILTER_OK!=="1")console.log("WARNING: the web server predates the ?opened filter (needs a restart): the tables below count ALL trades, not only those opened today");
console.log(process.env.OPENED==="all"?"(all trades: also those opened on an earlier day)":"(trades opened today only; "+String.fromCharCode(96)+"all"+String.fromCharCode(96)+" adds earlier-day trades closed or still open today)");
const notPaper=rows=>rows.filter(r=>r.broker!=="paper"); // paper is reported only by "status paper" (a server that predates the real-only route still lists it)
const detail=notPaper(parse(process.env.DETAIL)||[]);
// one ?detail=1 snapshot prices every table, so unrealized agrees across them (each endpoint call re-prices at its own moment)
const snap=(rows,key)=>{for(const r of rows)r.unrealized=detail.filter(d=>key(d)===key(r)).reduce((a,d)=>a+d.unrealized,0)};
snap(byUser,r=>r.strategy);
const table=(title,rows,label)=>{
  console.log(title);
  let R=0,U=0;
  for(const r of rows){R+=r.realized;U+=r.unrealized;
    console.log(`  ${r.strategy.padEnd(label)} realized ${f(r.realized).padStart(11)}  unrealized ${f(r.unrealized).padStart(11)}  (open ${r.open}, closed ${r.closed})`)}
  console.log(`  ${"TOTAL".padEnd(label)} realized ${f(R).padStart(11)}  unrealized ${f(U).padStart(11)}`);
};
byUser.sort((a,b)=>a.strategy.localeCompare(b.strategy));
if(!byUser.length){console.log("no real-user trades");process.exit(0)}
const lab=Math.max(10,...byUser.map(r=>r.strategy.length));
table("BY USER",byUser,lab);
const byBroker=(parse(process.env.BY_BROKER)||[]).filter(r=>r.strategy!=="paper"&&r.broker!=="paper");
snap(byBroker,r=>r.broker??r.strategy);
byBroker.sort((a,b)=>a.strategy.localeCompare(b.strategy));
if(byBroker.length){console.log("");table("BY BROKER",byBroker,lab)}
const grid=(hdr,rows,left)=>{
  const w=hdr.map((h,i)=>Math.max(h.length,...rows.map(r=>r[i].length)));
  const line=r=>"  "+r.map((c,i)=>left.includes(i)?c.padEnd(w[i]):c.padStart(w[i])).join("  ");
  console.log(line(hdr));for(const r of rows)console.log(line(r));
};
console.log("\nOPEN POSITIONS by user");
if(!detail.length)console.log("  none open");
else{
  detail.sort((a,b)=>a.user.localeCompare(b.user)||a.broker.localeCompare(b.broker)||a.tsym.localeCompare(b.tsym));
  grid(["user","broker","contract","qty","bought","ltp","target","stop","unrealized"],
    detail.map(r=>[r.user,r.broker,r.tsym,String(r.quantity),r.price.toFixed(2),r.ltp==null?"?":r.ltp.toFixed(2)+(r.liveQuote?"":"*"),r.targetPrice!=null?r.targetPrice.toFixed(2):"-",r.stopLossPrice!=null?r.stopLossPrice.toFixed(2):"-",f(r.unrealized)]),[0,1,2]);
  if(detail.some(r=>!r.liveQuote))console.log("  * no live quote, last known price");
}
console.log("\nTRADES (closed)");
const closed=process.env.CLOSED_OK==="1"?(parse(process.env.CLOSED)||null)&&notPaper(parse(process.env.CLOSED)):null;
if(!closed)console.log("  (closed-trade list unavailable: the web server predates the ?closed=1 option - restart it)");
else if(!closed.length)console.log("  none closed");
else{
  const hhmm=t=>t?new Date(t).toLocaleTimeString("en-GB",{timeZone:"Asia/Kolkata",hour:"2-digit",minute:"2-digit"}):"-";
  const px=v=>v==null?"-":v.toFixed(2);
  grid(["user","broker","contract","qty","entry","exit","in","out","realized"],
    closed.map(r=>[r.user,r.broker,r.tsym,String(r.quantity),px(r.entryPrice),px(r.exitPrice),hhmm(r.entryTime),hhmm(r.exitTime),f(r.realizedPnL)]),[0,1,2]);
  console.log(`  ${"TOTAL".padEnd(8)} ${closed.length} trades, realized ${f(closed.reduce((a,r)=>a+r.realizedPnL,0))}`);
}
console.log("\nNote: the admin email also holds mirrored shares of other users buys (settings.mirrorPercentage); the trade rows do not say which, so they are not marked.");
'
exit 0
fi
BY_STRATEGY="$(curl -s -m10 -D "$HDR" "localhost:$PORT/strategyPnl?frontend=own&opened=$OPENED")"
if ! grep -qi '^x-frontend-own: 1' "$HDR"; then echo "WARNING: the web server predates ?frontend=own (needs a restart): FrontendStrategy still includes the mirrored copy trades"; fi
if [ "$OPENED" = today ] && ! grep -qi '^x-opened-filter: today' "$HDR"; then echo "WARNING: the web server predates the ?opened filter (needs a restart): the tables below count ALL trades, not only today's"; fi
DETAIL="$(curl -s -m20 "localhost:$PORT/strategyPnl?frontend=own&detail=1&opened=$OPENED")"
CLOSED_ALL="$(curl -s -m10 "localhost:$PORT/strategyPnl?frontend=own&closed=1&opened=$OPENED")"
ROOT="$(dirname "$(readlink -f "$0")")/.."
LOG="$(dirname "$(readlink -f "$0")")/../logs/orchestrator-$(TZ=Asia/Kolkata date +%F).log"
OPENED="$OPENED" TRADED="$TRADED" PORT="$PORT" BY_STRATEGY="$BY_STRATEGY" DETAIL="$DETAIL" CLOSED_ALL="$CLOSED_ALL" LOG="$LOG" ROOT="$ROOT" node -e '
const f=n=>(n>=0?"+":"")+n.toFixed(2);
// config.yml: the enabled strategy blocks, and the frontend users listed on the FrontendStrategy block, whose trades are shown as ONE strategy.
const FRONTEND="FrontendStrategy";
let cfgBlocks=null,cfgError=null,listed=new Set();
try{
  cfgBlocks=require(process.env.ROOT+"/node_modules/js-yaml").load(require("fs").readFileSync(process.env.CONFIG_PATH||process.env.ROOT+"/config.yml","utf8")).strategies||[];
  listed=require(process.env.ROOT+"/dist/util/frontendUsers.js").frontendUsers(cfgBlocks);
}catch(e){cfgError=e}
const isListed=n=>listed.has(String(n||"").toLowerCase());
// Every list from the server names a listed user\u0027s rows after the strategy.
const parse=(s)=>{try{const r=JSON.parse(s);if(!Array.isArray(r))return null;for(const x of r)if(x&&(isListed(x.user)||isListed(x.strategy)))x.strategy=FRONTEND;return r}catch{return null}};
const table=(title,rows)=>{
  console.log(title);
  let R=0,U=0;
  for(const r of rows){R+=r.realized;U+=r.unrealized;
    console.log(`  ${r.strategy.padEnd(30)} realized ${f(r.realized).padStart(11)}  unrealized ${f(r.unrealized).padStart(11)}  (open ${r.open}, closed ${r.closed})`)}
  console.log(`  ${"TOTAL".padEnd(30)} realized ${f(R).padStart(11)}  unrealized ${f(U).padStart(11)}`);
};
const byStrategy=parse(process.env.BY_STRATEGY);
if(!byStrategy){console.log("order process not reachable");process.exit(1)}
// Several listed users: their grouped rows are one row.
for(let i=byStrategy.length-1,first;i>=0;i--){
  if(byStrategy[i].strategy!==FRONTEND)continue;
  first=byStrategy.findIndex(r=>r.strategy===FRONTEND);
  if(first===i)continue;
  for(const k of ["realized","unrealized","open","closed"])byStrategy[first][k]+=byStrategy[i][k];
  byStrategy.splice(i,1);
}
// The three endpoint calls each re-price open legs at the tick of their own moment, so their unrealized totals drift apart by a few hundred.
// Realized and counts do not move with ticks; unrealized is overwritten below from the single ?detail=1 snapshot so every table agrees.
// Paper is excluded by the BROKER of each trade / position (never by the strategy'"'"'s current config: a strategy switched from kite to paper
// mid-day keeps its real trades). A server that predates the real-only /strategyPnl still mixes paper into its rows; the paper share is then
// taken out of the rows here from the per-trade (?closed=1) and per-position (?detail=1) lists, which carry the broker. A current server returns no paper.
const isPaperRow=r=>r&&r.broker==="paper";
const detailSnap=parse(process.env.DETAIL);
if(detailSnap)for(let i=detailSnap.length-1;i>=0;i--)if(isPaperRow(detailSnap[i]))detailSnap.splice(i,1);
{
  const paperShare=new Map();
  const share=s=>{if(!paperShare.has(s))paperShare.set(s,{realized:0,open:0,closed:0});return paperShare.get(s)};
  for(const t of (parse(process.env.CLOSED_ALL)||[]))if(isPaperRow(t)){const p=share(t.strategy);p.realized+=t.realizedPnL;p.closed++}
  for(const t of (parse(process.env.DETAIL)||[]))if(isPaperRow(t))share(t.strategy).open++;
  for(let i=byStrategy.length-1;i>=0;i--){
    const p=paperShare.get(byStrategy[i].strategy);if(!p)continue;
    const r=byStrategy[i];r.realized=+(r.realized-p.realized).toFixed(2);r.closed-=p.closed;r.open-=p.open;
    if(r.closed<=0&&r.open<=0)byStrategy.splice(i,1); // nothing real left: a paper-only strategy has no row
  }
}
// The source is the snapshot rows of the strategies the table covers (see keepDetail): a BY BROKER row summed over EVERY open position of that broker
// also counted real users and disabled strategies that the other tables leave out (2026-11-18: Breeze showed the user position on top).
const snapUnreal=(rows,key,src=detailSnap)=>{if(!src)return;for(const r of rows){const k=key(r);r.unrealized=src.filter(d=>key(d)===k).reduce((a,d)=>a+d.unrealized,0)}};
snapUnreal(byStrategy,r=>r.strategy);
const netLine=rows=>console.log(`  ${"NET (realized + unrealized)".padEnd(30)}          ${f(rows.reduce((a,r)=>a+r.realized+r.unrealized,0)).padStart(11)}`);
// Strategies enabled in config.yml, named as the platform names its instances (src/util/strategyInstances.ts, compiled in dist/).
let enabledNames=null;
let zeroNames=new Set();
try{
  if(cfgError)throw cfgError;
  const {expandStrategyInstances}=require(process.env.ROOT+"/dist/util/strategyInstances.js");
  // enabledNames: every enabled strategy (its REAL trades are listed even when its block is paper-only now). zeroNames: the ones shown with a
  // zero row before they trade; a paper-only block (brokers: [paper], in memory, nothing in Mongo) is not, since `paper` is reported only by "status paper".
  const isPaperOnly=c=>Array.isArray(c.brokers)&&c.brokers.length>0&&c.brokers.every(b=>b==="paper");
  // Plain `status` shows ACTIVE strategies only (user rule 2026-12-21): one whose max-profit / max-loss latch is tripped today (state file
  // .<type>.<userId>.json: day = today, profitTripped / lossTripped) is left out of every table; `all` and `traded` still list it.
  const istDay=new Date(Date.now()+19800000).toISOString().slice(0,10);
  const latched=c=>{try{const st=JSON.parse(require("fs").readFileSync(process.env.ROOT+"/."+c.type+"."+(c.userId||c.type)+".json","utf8"));return st.day===istDay&&(st.profitTripped===true||st.lossTripped===true)}catch(e){return false}};
  const activeOnly=process.env.OPENED!=="all"&&process.env.TRADED!=="1";
  const active=i=>!(activeOnly&&latched(i)); // checked per expanded instance: each broker instance has its own state file
  enabledNames=new Set(expandStrategyInstances(cfgBlocks.filter(c=>c&&c.enabled===true&&c.type!==FRONTEND)).filter(active).map(c=>c.userId||c.type));
  zeroNames=new Set(expandStrategyInstances(cfgBlocks.filter(c=>c&&c.enabled===true&&c.type!==FRONTEND&&!isPaperOnly(c))).filter(active).map(c=>c.userId||c.type));
  if(listed.size){enabledNames.add(FRONTEND);zeroNames.add(FRONTEND)} // the block has no enabled key: listing users is enough
}catch(e){
  enabledNames=null;zeroNames=new Set();
  console.log("WARNING: the enabled-strategy filter could not be applied (config.yml not read: "+e.message.split("\n")[0]+"): disabled strategies with trades are not filtered out, and enabled strategies without trades are not shown");
}
// status (today): enabled strategies only (rule of 2026-11-13). status all: every strategy with trades, enabled or disabled/latched
// (rule of 2026-11-17). Neither shows the real users (their rows contain an @ sign), also when config.yml cannot be read.
const allMode=process.env.OPENED==="all";
const isUserName=n=>n.includes("@");
// everyStrategy: no enabled filter (`all`, `traded`, or config.yml unreadable): every non-user strategy.
const everyStrategy=allMode||process.env.TRADED==="1"||!enabledNames;
// The open positions every table must be built from: the same strategies as BY STRATEGY.
const keepDetail=s=>everyStrategy?!isUserName(s):enabledNames.has(s);
const tableDetail=detailSnap?detailSnap.filter(d=>keepDetail(d.strategy)):null;
for(let i=byStrategy.length-1;i>=0;i--)if(!keepDetail(byStrategy[i].strategy))byStrategy.splice(i,1);
// Both modes: a zero row for each enabled, not paper-only strategy with no row yet (zeroNames is empty when config.yml could not be read).
const have=new Set(byStrategy.map(r=>r.strategy));
for(const name of zeroNames)if(!have.has(name))byStrategy.push({strategy:name,realized:0,unrealized:0,open:0,closed:0});
byStrategy.sort((a,b)=>a.strategy.localeCompare(b.strategy));
// No row at all: say only what is known. Plain status hides disabled strategies, so it must not claim there were no trades at all.
if(!byStrategy.length){
  const none=allMode?"no real strategy trade (closed or still open)":(!everyStrategy?"no real trade opened today by an enabled strategy":"no real strategy trade opened today");
  if(!enabledNames)console.log(none+"; which strategies are enabled is unknown");
  else if(enabledNames.size)console.log("only paper strategies are enabled (see `status paper`); "+none);
  else console.log("no strategy enabled; "+none+(everyStrategy?"":" (`status all` also lists disabled strategies)"));
  process.exit(0);
}
console.log(process.env.OPENED==="all"?"(all trades: also those opened on an earlier day)":"(trades opened today only; `all` adds earlier-day trades closed or still open today)");
table("BY STRATEGY",byStrategy);
netLine(byStrategy);
const esc=n=>n.replace(/[.*+?^${}()|[\]\\]/g,"\\$&");
// The server matches a trade by its own name (a listed user\u0027s email), so the emails go into the filter beside the strategy names.
const emails=[...listed].map(esc);
const matchQ="&match="+encodeURIComponent(everyStrategy?"^("+["[^@]+",...emails].join("|")+")$":"^("+[...[...enabledNames].map(esc),...emails].join("|")+")$");
const byBroker=parse(require("child_process").execFileSync("curl",["-s","-m10","localhost:"+process.env.PORT+"/strategyPnl?frontend=own&by=broker&opened="+process.env.OPENED+matchQ]).toString());
if(byBroker){for(let i=byBroker.length-1;i>=0;i--)if(byBroker[i].strategy==="paper"||byBroker[i].broker==="paper")byBroker.splice(i,1)} // paper is its own broker row on a server that predates the real-only route
if(byBroker)snapUnreal(byBroker,r=>r.broker??r.strategy,tableDetail);
// An empty array is a valid answer (no trades yet). A server that predates ?by=broker ignores it and returns BY STRATEGY rows (named by strategy,
// not by broker), so a row whose name is a strategy of the table above (and no broker name) means the option is missing; null = no/unparseable reply.
const brokerNames=new Set(["kite","ant","breeze","prism","shoonya","paper"]);
const oldServer=byBroker&&byBroker.some(r=>!brokerNames.has(r.strategy)&&byStrategy.some(s=>s.strategy===r.strategy));
if(!byBroker||oldServer)console.log("\n(by-broker table unavailable: "+(byBroker?"the API process predates the ?by=broker option - restart it":"no valid reply from the API")+")");
else if(byBroker.length){console.log("");table("BY BROKER",byBroker)}
else console.log("\nBY BROKER: no trades");

// ---- Unrealized by broker and strategy, per open position ----
const detail=parse(process.env.DETAIL);
if(detail){
  for(let i=detail.length-1;i>=0;i--){
    const s=detail[i].strategy;
    if(isPaperRow(detail[i])||!keepDetail(s))detail.splice(i,1);
  }
}
if(!detail){console.log("\n(position table unavailable: the API process predates the ?detail=1 option - restart it)");process.exit(0)}
// Resting sells: the pending sell orders in Mongo (what rests now), priced from the order itself or, for one tracked without a price, from the
// "Bare .. limit sell" log line that placed that order id. Keyed user|broker|tsym, never the strategy type or tsym alone.
const restingSells=async()=>{
  const {MongoClient}=require(process.env.ROOT+"/node_modules/mongodb");
  const url=process.env.MONGO_URL||"mongodb://localhost:27017/stocks";
  const client=await MongoClient.connect(url,{useUnifiedTopology:true,serverSelectionTimeoutMS:3000,connectTimeoutMS:3000});
  const orders=[];
  try{
    for(const [broker,name] of [["kite","pendingLimitOrders"],["ant","pendingAntLimitOrders"],["breeze","pendingBreezeLimitOrders"],["prism","pendingPrismLimitOrders"]])
      for(const o of await client.db().collection(name).find({}).toArray())
        if(o.action==="Sell")orders.push({key:o.userId+"|"+broker+"|"+o.tradingSymbol,id:String(o.orderId),qty:Number(o.quantity),price:Number(o.price)>0?Number(o.price):null});
  }finally{await client.close()}
  return orders;
};
// Fills in the missing prices from the log and returns the "protected via" targets by user|broker|tsym (the last line wins).
const readLog=orders=>{
  const protectedBy=new Map(),wanted=new Map(),placedAt=new Map();
  for(const o of orders)if(o.price===null){if(!wanted.has(o.id))wanted.set(o.id,[]);wanted.get(o.id).push(o)}
  let text="";try{text=require("fs").readFileSync(process.env.LOG,"utf8")}catch{return protectedBy}
  let now=0;
  for(const line of text.split("\n")){
    const t=line.match(/^\[(\d\d):(\d\d):(\d\d)\]/);
    if(t)now=t[1]*3600+t[2]*60+ +t[3];
    // CandleEntry family (NextWeek, Breakout): "[Type:<user>] <broker> <tsym> qty=<n> avg=<a>: target <t> / stop <s> protected via gtt"
    let m=line.match(/\[[^\]:]+:([^\]]+)\] (\w+) (\S+) qty=\d+ avg=\S+: target ([0-9.]+) \/ stop [0-9.]+ protected via (\w+)/);
    if(m)protectedBy.set(m[1]+"|"+m[2]+"|"+m[3],{p:+m[4],via:m[5]});
    if(!wanted.size)continue;
    m=line.match(/\[order\] Bare (?:(ANT|Breeze|Prism) )?limit sell (?:\(at best bid\) )?(\S+) qty=(\d+) (?:price=|@ )([0-9.]+) for (\S+)/);
    if(m){placedAt.set(m[5]+"|"+(m[1]||"kite").toLowerCase()+"|"+m[2],{qty:+m[3],price:+m[4],at:now});continue}
    // The first mention of the order id after its placement line (the broker answers within seconds) ties the id to that line.
    for(const id of line.match(/\d{12,}/g)||[])for(const o of wanted.get(id)||[]){
      const b=placedAt.get(o.key);
      if(o.price===null&&b&&o.qty<=b.qty&&now>=b.at&&now-b.at<=60)o.price=b.price;
    }
  }
  return protectedBy;
};
const restText=(r,orders,protectedBy)=>{
  const key=r.user+"|"+r.broker+"|"+r.tsym;
  const mine=orders?orders.filter(o=>o.key===key):[];
  if(mine.length){
    // One figure: the quantity-weighted average of the resting sell prices (unpriced sells are left out).
    let pq=0,q=0;
    for(const o of mine)if(o.price!==null){pq+=o.price*o.qty;q+=o.qty}
    return q?(pq/q).toFixed(2):"?";
  }
  const g=protectedBy.get(key);
  if(g)return g.p.toFixed(2)+" ("+g.via+")";
  if(!orders)return "?";
  return r.targetPrice!=null?r.targetPrice.toFixed(2)+" (tick)":"-";
};
(async()=>{
let orders=null;
if(detail.length){try{orders=await restingSells()}catch(e){console.log("\n(resting sells unavailable: the pending orders in Mongo could not be read: "+e.message+")")}}
const protectedBy=readLog(orders||[]);
console.log("\nUNREALIZED BY BROKER AND STRATEGY (open positions)");
if(!detail.length){console.log("  none open");process.exit(0)}
detail.sort((a,b)=>a.broker.localeCompare(b.broker)||a.strategy.localeCompare(b.strategy)||a.tsym.localeCompare(b.tsym));
const hdr=["broker","strategy","contract","qty","bought","ltp","resting sell","unrealized"];
const rows=detail.map(r=>{
  const rest=restText(r,orders,protectedBy);
  return [r.broker,r.strategy,r.tsym,String(r.quantity),r.price.toFixed(2),r.ltp==null?"?":r.ltp.toFixed(2)+(r.liveQuote?"":"*"),rest,f(r.unrealized)];
});
const w=hdr.map((h,i)=>Math.max(h.length,...rows.map(r=>r[i].length)));
const line=r=>"  "+r.map((c,i)=>i>=3?c.padStart(w[i]):c.padEnd(w[i])).join("  ");
console.log(line(hdr));
for(const r of rows)console.log(line(r));
console.log(line(["TOTAL","","","","","","",f(detail.reduce((a,r)=>a+r.unrealized,0))]));
if(detail.some(r=>!r.liveQuote))console.log("  * no live quote, last known price");
})();
'
