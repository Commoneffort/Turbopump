import { CANON_EPOCH_LEN_SLOTS, MANIFEST as M, ROUTER, ROUTER_BATCH_SECS, ROUTER_BATCH_SLOTS, ROUTER_DELAY_SECS, ROUTER_DELAY_SLOTS, ROUTER_GRACE_SECS, SLOT_TIME, X1, slotSeconds } from "./chain";
import { LEAN_PROGRAM } from "./lean";
import { LEAN } from "./leanConfig";
import { COPY_FEE_TEXT, LEADER_PAID } from "./social";

// This page describes the site as it runs: Turbopump on Percolator's Lean v2 engine. The v16
// markets were retired on 2026-12-28; their documentation is in the repository's history.

/** The wait before a trade's price, in words for this network: slots on X1 (slot time), seconds on Solana. */
const WAIT = SLOT_TIME ? `${ROUTER_DELAY_SLOTS} slots (about a second)` : `${ROUTER_DELAY_SECS} seconds`;
const REPO = "https://github.com/Commoneffort/Turbopump";
const ex = (k: string) => (X1 ? `https://explorer.testnet.x1.xyz/address/${k}` : `https://explorer.solana.com/address/${k}?cluster=devnet`);
const A = ({ k }: { k: string }) => <a className="mono" href={ex(k)} target="_blank" rel="noreferrer">{k}</a>;
const Out = ({ to, children }: { to: string; children: React.ReactNode }) => <a href={to} target="_blank" rel="noreferrer">{children}</a>;
/** An amount in this network's coin, with the other network's after it. */
const coin = (xnt: string, sol: string) => (X1 ? `${xnt} XNT (${sol} SOL on devnet)` : `${sol} SOL (${xnt} XNT on X1)`);

const TOC = [
  ["overview", "Overview"],
  ["layers", "Percolator and Turbopump"],
  ["engine", "The Lean engine"],
  ["frontrun", "Front-running, solved"],
  ["design", "Design"],
  ["fills", "How trades fill"],
  ["instant", "Instant trades"],
  ["oneclick", "One-click trading"],
  ["orders", "Order types"],
  ["desk", "The trading desk"],
  ["margin", "Margin and liquidation"],
  ["funding", "Funding"],
  ["earn", "Providing liquidity"],
  ["pricing", "Share pricing"],
  ["fees", "Fees"],
  ["copy", "Track records and copy trading"],
  ["spot", "Spot swaps on xDEX"],
  ["prices", "Where prices come from"],
  ["rails", "Safety rails"],
  ["risks", "Risks"],
  ["security", "Security model"],
  ["instructions", "Instruction reference"],
  ["keeper", "Run a keeper"],
  ["integrate", "Integrating"],
  ["networks", "Two test networks"],
  ["addresses", "Addresses"],
  ["mainnet", "Path to mainnet"],
  ["history", "The older engine (v16)"],
  ["faq", "FAQ"],
  ["credits", "Credits"],
];

function Diagram() {
  // Arrows show value and control flow; boxes are programs, accounts and people.
  return (
    <svg className="diagram" viewBox="0 0 900 430" role="img" aria-label="How a trade, prices, fees and deposits flow between traders, the router, the vault and the Lean engine">
      <defs>
        <marker id="arr" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
          <path d="M0,0 L10,5 L0,10 z" className="d-head" />
        </marker>
      </defs>
      <g className="d-box"><rect x="20" y="40" width="170" height="64" rx="10" /><text x="105" y="68">Trader</text><text x="105" y="88" className="d-sub">wallet or trading key</text></g>
      <g className="d-box accent"><rect x="330" y="30" width="240" height="84" rx="10" /><text x="450" y="62">Router program</text><text x="450" y="82" className="d-sub">queue, quotes, orders, records,</text><text x="450" y="98" className="d-sub">median of the reporters</text></g>
      <g className="d-box"><rect x="710" y="40" width="170" height="64" rx="10" /><text x="795" y="68">Price reporters</text><text x="795" y="88" className="d-sub">each posts its own price</text></g>
      <g className="d-box accent"><rect x="330" y="175" width="240" height="84" rx="10" /><text x="450" y="207">Vault program</text><text x="450" y="227" className="d-sub">one pooled vault per market,</text><text x="450" y="243" className="d-sub">no admin instruction</text></g>
      <g className="d-box"><rect x="20" y="185" width="170" height="64" rx="10" /><text x="105" y="213">Liquidity providers</text><text x="105" y="233" className="d-sub">deposit, earn the fees</text></g>
      <g className="d-box"><rect x="710" y="185" width="170" height="64" rx="10" /><text x="795" y="213">Keepers (anyone)</text><text x="795" y="233" className="d-sub">fill, roll, liquidate, harvest</text></g>
      <g className="d-box strong"><rect x="330" y="325" width="240" height="84" rx="10" /><text x="450" y="357">Percolator (Lean v2)</text><text x="450" y="377" className="d-sub">risk engine: margin, PnL, funding,</text><text x="450" y="393" className="d-sub">liquidation. Unmodified</text></g>
      <path className="d-line" d="M190,72 L330,72" markerEnd="url(#arr)" /><text x="260" y="62" className="d-label">trade</text>
      <path className="d-line" d="M710,72 L570,72" markerEnd="url(#arr)" /><text x="640" y="62" className="d-label">prices</text>
      <path className="d-line" d="M450,114 L450,175" markerEnd="url(#arr)" /><text x="458" y="150" className="d-label start">fill at the median</text>
      <path className="d-line" d="M190,217 L330,217" markerEnd="url(#arr)" /><text x="260" y="207" className="d-label">deposits</text>
      <path className="d-line dash" d="M710,217 L570,217" markerEnd="url(#arr)" /><text x="640" y="207" className="d-label">upkeep</text>
      <path className="d-line" d="M450,259 L450,325" markerEnd="url(#arr)" /><text x="458" y="297" className="d-label start">the trade itself</text>
    </svg>
  );
}

export default function Docs() {
  return (
    <main className="docs">
      <aside className="toc">
        <div className="toc-title">Documentation</div>
        {TOC.map(([id, t]) => <a key={id} href={`#/docs`} onClick={e => { e.preventDefault(); document.getElementById(id)?.scrollIntoView({ behavior: "smooth" }); }}>{t}</a>)}
      </aside>
      <article className="doc">
        <h1 id="overview">Turbopump</h1>
        <p className="lead">
          Turbopump is a perpetual-futures exchange that is built so nobody can trade ahead of you. You can go long or short on BTC, ETH and SOL with test
          USDC. It runs on Percolator, Anatoly Yakovenko's risk engine, and adds what an exchange needs around it: a shared
          pool of liquidity for each market, trades that nobody can front-run, {X1 ? "instant trades, one-click trading, " : ""}standing
          orders, copy trading and spot swaps.
        </p>
        <div className="callout">
          <b>Status.</b> Live on Solana devnet and X1 testnet, on Percolator's Lean v2 engine since December 2026. Unaudited: neither
          Turbopump nor Percolator has been audited. Use test funds only. Source: <Out to={REPO}>github.com/Commoneffort/Turbopump</Out>.
        </div>
        <p>Some words used on this page:</p>
        <ul>
          <li><b>Perpetual (perp).</b> A bet on a price going up (<i>long</i>) or down (<i>short</i>) that has no end date. You never own the coin.</li>
          <li><b>Margin.</b> The money you put behind a position. With $100 of margin and 10× leverage you hold a $1,000 position.</li>
          <li><b>Index price (mark).</b> The market's price, taken from the big exchanges. It decides what every position is worth.</li>
          <li><b>Vault.</b> The pool of depositors' money that takes the other side of queued trades.</li>
          <li><b>Slot.</b> One step of the chain, about {slotSeconds().toFixed(2)} seconds here.</li>
          <li><b>bps.</b> Hundredths of a percent: 5 bps is 0.05%, or $0.50 on a $1,000 trade.</li>
        </ul>

        <h2 id="layers">Percolator and Turbopump</h2>
        <p>
          Two different things, by two different authors. <b>Percolator</b> keeps the books; we did not write it and we do not
          change it. <b>Turbopump</b> is what this project built on top, and what you use on this site.
        </p>
        <table className="doc-table">
          <thead><tr><th></th><th>Percolator (the engine, not ours)</th><th>Turbopump (what we built)</th></tr></thead>
          <tbody>
            <tr><td>What it is</td><td>One program by Anatoly Yakovenko, written in Lean 4</td><td>Two programs (vault and router), a keeper anyone can run, and this site</td></tr>
            <tr><td>Its job</td><td>Margin, profit and loss, funding, the liquidation rule, bad debt</td><td>Who provides liquidity, how and at what price a trade fills, orders, records, copying</td></tr>
            <tr><td>Liquidity</td><td>None of its own: a trade needs someone on the other side</td><td>One shared vault per market{X1 ? ", and makers for instant trades" : ""}</td></tr>
            <tr><td>Price of a trade</td><td>Whatever both sides sign</td><td>Queued: the first price published {WAIT} after the request, plus the vault's spread.{X1 ? " Instant: the price a maker signed." : ""}</td></tr>
          </tbody>
        </table>

        <h2 id="engine">The Lean engine</h2>
        <p>
          Percolator Lean v2 is Yakovenko's rewrite of his risk engine in Lean 4, a language made for proving that programs do what
          they should. We run <Out to="https://github.com/aeyakovenko/percolator-lean">his source</Out> exactly as he publishes it,
          with no line changed, so his fixes and reviews apply to us as they are. The exact version is pinned in the repository
          (<code>deploy/lean-engine.pin</code>) and the build is checked against its fingerprint.
        </p>
        <ul>
          <li><b>Small accounts.</b> Every trader, market and vault has its own account, so a trade only touches the ones in it. A trade costs the engine about 6,000 compute units; on the older engine it cost about 139,000.</li>
          <li><b>No constant upkeep.</b> A market nobody trades costs almost nothing. The older engine had to be moved forward all the time.</li>
          <li><b>No admin.</b> A market's rules are fixed when it is created. Its price can only be moved by our vault program, and only to the median of the price reporters; its fees can only go to the vault. Its insurance and its bad-debt buffer have no key: nobody can take money out of them.</li>
        </ul>

        <h2 id="frontrun">Front-running, solved</h2>
        <p>
          A pool that fills trades at once at a published price loses money to anyone who sees the real price first: people
          connected to the exchanges, whoever publishes the price, and validators who see transactions before they land. Say BTC
          jumps from $50,000 to $50,100 and the chain still says $50,000: they buy from the pool at the old price and the
          depositors pay the $100.
        </p>
        <p>
          Here a trade against a vault is a request first. It fills at a price published <b>after</b> it was sent, which nobody can
          know when they send it. <b>No one can trade against a vault at a price they already know, and no one can choose the price
          a queued trade fills at.</b> {X1 && "Instant trades never touch the vault: there a maker sets the price and carries the risk with the maker's own money."}
        </p>

        <h2 id="design">Design</h2>
        <Diagram />
        <ul>
          <li><b>Router program.</b> The only way to trade with a vault. It queues trades, takes the median of the reporters' prices, fills, checks margin, carries standing orders and copies, and keeps track records. Your trading account belongs to an address the router derives from your wallet; money can only leave it to your own wallet.</li>
          <li><b>Vault program.</b> One vault per market. It holds the depositors' money, takes the other side of queued trades within its limits, collects the fees and takes over positions that are liquidated. The vault's address comes from the market's price feed, so a second vault for the same feed cannot exist and liquidity is not split.</li>
          <li><b>Lean engine.</b> Holds the money and does the accounting.</li>
          <li><b>Nobody in charge.</b> The router has no admin, no pause and no allow or block list. The one human power left on the test networks is the upgrade key of the programs (see Risks).</li>
        </ul>

        <h2 id="fills">How trades fill</h2>
        <ol>
          <li><b>Request.</b> You send a size. When it lands it gets a target: {SLOT_TIME
            ? <>{ROUTER_DELAY_SLOTS} slots later, rounded up to the next multiple of {ROUTER_BATCH_SLOTS} slots. The wait grows when prices are unusually uncertain (see Safety rails)</>
            : <>{ROUTER_DELAY_SECS} seconds later, rounded up to the next {ROUTER_BATCH_SECS}-second mark</>}. Your account must have the margin for it.</li>
          <li><b>Price.</b> The trade fills at the first median published at or after that target. The chain decides which price that is; whoever carries out the fill has no say.</li>
          <li><b>Fill.</b> Anyone may carry it out and earns the request's bond. The vault takes the other side.</li>
          <li><b>No backing out.</b> A request cannot be cancelled, or people would cancel the ones that turned out badly. If nobody fills it within about {ROUTER_GRACE_SECS} seconds of its target it expires and nothing is traded.</li>
        </ol>
        <p><b>How long it takes.</b> {X1 ? "About 2 to 3 seconds from sending to filled." : "Several seconds at best: the wait is 4 to 6 seconds, and the public devnet connection adds more, sometimes much more (20 to 45 seconds in our own test over it)."}</p>
        <p><b>What you pay.</b> The vault fills 0.10% away from the index price, and 0.05% more when the trade makes the vault's own position bigger. The 0.05% trade fee comes on top. Example: a $100 trade costs $0.15 when it brings the vault back toward zero and $0.20 when it does not.</p>
        <p>
          <b>Bond and deposit.</b> A request carries a bond of {coin("0.02", "0.002")}, which pays whoever fills it, and a deposit of 0.10% of
          the trade's value in the chain's coin, {X1 ? "about 5 XNT per $1,000 and never more than 5 XNT" : "never more than 0.01 SOL"}. The deposit comes back when the trade fills. It is
          kept only if the request expires after its price was already known, so that letting a bad trade lapse is not free.
        </p>
        <p>
          <b>A trade can fill in part.</b> A vault has a limit on what it can hold (see Providing liquidity). A trade larger than the
          room left is cut to what fits, and the rest is not traded. If your account can no longer afford the trade at the price
          it gets, nothing is traded. Check the positions table after a large trade.
        </p>

        <h2 id="instant">Instant trades{X1 ? "" : " (X1 only for now)"}</h2>
        <p>
          On X1 a market order first asks a maker for a price. The maker signs a quote for your account only: a size, a price and the last
          slot it is good for. Your transaction carries the signature, the router checks it, and the trade fills in that same
          transaction at exactly the quoted price. From asking to filled takes about 0.3 to 0.6 seconds, plus the time you take to
          approve in your wallet.
        </p>
        <ul>
          <li><b>Who is on the other side.</b> The maker, with the maker's own money. The vault's depositors are not involved.</li>
          <li><b>Limits.</b> The price must be within 1% of the index price (0.5% when the trading key signs), and the quote works once, only for you.</li>
          <li><b>How long a quote lives.</b> The page asks for 10 slots (about 3 seconds) when your trading key signs and 40 slots (about 14 seconds) when you approve in a wallet. A longer life costs a little more, because the market can move while the maker is bound by the price.</li>
          <li><b>If it runs out, or no maker quotes.</b> The order goes to the queue by itself and fills at the next price as described above. With a trading key nothing more is asked of you; with a wallet you approve that second transaction.</li>
          <li><b>If a price source is down.</b> A quote waits at most 0.3 seconds, less than a slot, for the maker's fastest source, then uses the reporters' median.</li>
        </ul>

        <h2 id="oneclick">One-click trading</h2>
        <p>
          Your wallet approves a trading key once; after that, market orders and closes need no wallet popup. The key is random
          and made in your browser, and where the browser supports it no script can copy it out.
        </p>
        <ul>
          <li><b>What it can do.</b> Trade for you for one day, within limits the router checks on chain: at most $5,000 a trade, 200 trades and $100,000 of new positions a day{X1 ? ", and only quotes within 0.5% of the index price" : ""}. Closing is never limited.</li>
          <li><b>What still needs your wallet.</b> Deposits, withdrawals, standing orders, copying, and trades with a note or an isolated top-up. The key can never withdraw.</li>
          <li><b>What it holds.</b> Turning it on sends the key 1 {X1 ? "XNT" : "SOL"} for transaction fees and queue deposits.{X1 ? " That covers the deposit of a queued trade up to about $190; for a larger one your wallet signs instead. Instant trades need no deposit." : ""} Turning it off ends the key and returns what is left, except about 0.01 for the last fee.</li>
          {X1 && <li><b>When the key runs dry.</b> A sponsor sends an approved key 0.1 XNT for fees, up to three times a day.</li>}
        </ul>
        <p>Turn it off on a computer you do not trust. The design follows Jack Levin's work and Hyperliquid's agent keys (see Credits).</p>

        <h2 id="orders">Order types</h2>
        <p>
          A standing order is signed once and kept on chain. When its condition holds, anyone can carry it out, and doing so
          queues an ordinary trade. So orders fill like any queued trade and cannot be front-run either.
        </p>
        <table className="doc-table">
          <thead><tr><th>Order</th><th>What it does</th></tr></thead>
          <tbody>
            <tr><td>Market</td><td>{X1 ? "Trades now: at a maker's quote when there is one, otherwise through the queue" : "Trades through the queue"}</td></tr>
            <tr><td>Limit</td><td>Trades once the index price is at your price or better, and only if it still is when the trade fills. The vault's spread comes on top</td></tr>
            <tr><td>Stop loss</td><td>Closes a position, or part of it, once the price moves to your level against you</td></tr>
            <tr><td>Take profit</td><td>The same in your favour</td></tr>
            <tr><td>Trailing stop</td><td>Follows the price and closes once it has come back a chosen percentage, up to 50%, from its best</td></tr>
            <tr><td>TWAP</td><td>Splits a size into 2 to 500 equal slices and trades one every interval, at least 10 seconds apart</td></tr>
            <tr><td>Grid</td><td>Buys below the price and sells above it; each filled level turns into the opposite order one step away</td></tr>
          </tbody>
        </table>
        <ul>
          <li>Up to 8 standing orders per account on each market. Cancel one at any time, except while a trade it queued is waiting.</li>
          <li>Stops, take-profits, trailing stops and the Close buttons can only shrink a position. They can never open or flip one, even if the page shows an old size.</li>
          <li>A stop is not a guarantee: it fills at the first price after it triggers, which can be worse than your level in a fast market.</li>
          <li>Each order sets aside a small budget in {X1 ? "XNT" : "SOL"} for whoever carries it out. What is left comes back.</li>
        </ul>

        <h2 id="desk">The trading desk</h2>
        <ul>
          <li><b>Charts.</b> Candles from one minute to one day, indicators, drawing tools, several charts side by side, your entry, orders and liquidation price as lines, and the trades of people you follow.</li>
          <li><b>Ticket.</b> Size in coin or dollars, cross or isolated margin, and the cost and liquidation price before you sign. You can attach a public note to a trade.</li>
          <li><b>Side widgets.</b> Queue, live trades, long against short, open positions, liquidation levels, running TWAPs, top traders, messages, a position-size calculator and vault events. Pick the ones you want.</li>
          <li><b>Below the chart.</b> Your positions in every account, open orders, the liquidation shield, copy trading, your track record and the market's rules.</li>
          <li><b>Test wallet and faucet.</b> A wallet kept in your browser and a button for test USDC, so you can try it without installing anything.</li>
        </ul>

        <h2 id="margin">Margin and liquidation</h2>
        <table className="doc-table">
          <thead><tr><th>Market</th><th>Most leverage</th><th>Margin to open</th><th>Liquidated below</th><th>Liquidation fee</th></tr></thead>
          <tbody>
            <tr><td>BTC, ETH</td><td>20×</td><td>5%</td><td>3.5%</td><td>0.5%</td></tr>
            <tr><td>SOL</td><td>10×</td><td>10%</td><td>6%</td><td>1%</td></tr>
          </tbody>
        </table>
        <ul>
          <li><b>Example.</b> A $1,000 BTC position needs $50 to open. If your account's value falls below $35, it can be liquidated.</li>
          <li><b>Cross or isolated.</b> <i>Cross</i> is your main account: all its money stands behind all its positions. <i>Isolated</i> gives a market its own account, so a bad trade can lose only what you put in there.</li>
          <li><b>Partial liquidation.</b> Anyone may hand an account below its level to the vault, which takes over only as much of the position as makes the rest safe again (all of it when the rest would be tiny). The caller earns the fee.</li>
          <li><b>If an account owes more than it has.</b> The engine closes it and the market's bad-debt buffer pays the difference. If a loss empties that buffer, the market is wound down.</li>
          <li><b>You can always close.</b> An account that cannot pay the spread any more closes at the index price itself.</li>
          <li><b>Liquidation shield.</b> You can let the router move USDC from your wallet into your account in steps when it gets close to liquidation (within 20% of the level), up to a total you approve. It can only ever go into your own account.</li>
          <li><b>Withdrawing.</b> You can withdraw with a position open, down to the margin it needs to open. Every market you hold must have a price at most about {Math.round(900 * slotSeconds() / 60)} minutes old, so nobody leaves at a price they know is out of date; the page refreshes an old price in the same transaction. The same rule holds for growing a position and for liquidating.</li>
        </ul>

        <h2 id="funding">Funding</h2>
        <p>
          Funding is a small payment between longs and shorts that keeps a market from leaning one way for free. The engine sets it
          by itself, from how far recent trades were from the index price. When buyers keep paying above it, longs pay shorts; when
          sellers keep selling below it, shorts pay longs.
        </p>
        <ul>
          <li>At most 0.10% per 8 hours. Example: at the maximum, a $1,000 long pays $1 in 8 hours.</li>
          <li>Without new trades it fades to nothing within {Math.round(36_000 * slotSeconds() / 3600 * 10) / 10} hours.</li>
          <li>Nobody sets the rate, us included. The current one is under Market details on the Trade page.</li>
        </ul>

        <h2 id="earn">Providing liquidity</h2>
        <p>
          A vault is the other side of every queued trade on its market. Its depositors earn <b>the fees and the spread, plus what
          traders lose, minus what traders win</b>. That last part is a real risk: if traders do well, depositors lose.
        </p>
        <ul>
          <li><b>In and out.</b> Deposits and withdrawals wait for the end of the vault's epoch, {CANON_EPOCH_LEN_SLOTS.toLocaleString()} slots (about {Math.round(CANON_EPOCH_LEN_SLOTS * slotSeconds() / 60)} minutes), and are then settled together at one price. Come back to claim the shares or the USDC.</li>
          <li><b>Nobody picks the price.</b> A vault without a position can be settled by anyone, since its value does not depend on the market. One holding a position is settled at a price published after the settlement was queued, like a trade.</li>
          <li><b>Position limit.</b> The BTC and ETH vaults hold at most 2× their value, others 1×. Ordinary trades may use 80% of it, and the rest is kept for closes and liquidations. Example: a $400 BTC vault takes on at most about $640 from ordinary trades.</li>
          <li><b>Limit per trade.</b> One trade adds at most 0.5× the vault's value on BTC and ETH, 0.25× elsewhere, and less the fuller the vault already is on that side.</li>
          <li><b>Cash reserve.</b> 30% of the vault's value stays as cash, so ordinary withdrawals are paid without closing its position. If its trading money falls below 40% of its value, anyone can move cash in, up to 60%.</li>
          <li><b>Large withdrawals.</b> If the vault cannot pay everyone who leaves, it takes only trades that shrink its position until it is flat. Those withdrawals pay 0.5%, which stays with the depositors who remain.</li>
        </ul>

        <h2 id="pricing">Share pricing</h2>
        <p>At the end of an epoch withdrawals are priced first, then deposits, with <code>S</code> the number of shares at that moment:</p>
        <pre>{`low  = cash not owed or queued + the vault's trading money − its open loss
high = low + its open gain + the depositors' part of fees not collected yet

withdrawal:  assets = shares × (low + 1) / (S + 1000)      (rounded down)
deposit:     shares = assets × (S + 1000) / (high + 1)     (rounded down)`}</pre>
        <p>
          Withdrawals are priced low and deposits high, so neither can take value from the people who stay. The added 1 and 1000
          stop a known trick in which the first depositor inflates the share price to rob the second. If a vault has lost
          everything, that epoch's deposits are returned instead of priced.
        </p>

        <h2 id="fees">Fees</h2>
        <table className="doc-table">
          <thead><tr><th>What</th><th>Cost</th><th>Who gets it</th></tr></thead>
          <tbody>
            <tr><td>Each trade</td><td>0.05% of its value, on each side</td><td>The market's vault (split below)</td></tr>
            <tr><td>Vault spread, on queued trades</td><td>0.10%, or 0.15% when the vault's position grows</td><td>The vault's depositors</td></tr>
            {X1 && <tr><td>Maker's spread, on instant trades</td><td>Inside the quoted price you see</td><td>The maker</td></tr>}
            <tr><td>Funding, while holding</td><td>0 to 0.10% per 8 hours</td><td>The other side of the market</td></tr>
            <tr><td>Liquidation</td><td>0.5% on BTC and ETH, 1% on SOL, of the part taken over</td><td>Whoever carries it out</td></tr>
            <tr><td>Withdrawal that forces a vault to close its position</td><td>0.5%</td><td>The depositors who stay</td></tr>
            <tr><td>Bond per queued trade</td><td>{coin("0.02", "0.002")}</td><td>Whoever fills it</td></tr>
            <tr><td>Deposit per queued trade</td><td>0.10% of its value in the chain's coin, at most {coin("5", "0.01")}</td><td>Comes back when it fills</td></tr>
            <tr><td>Spot swap</td><td>The pool's own fee only</td><td>The pool</td></tr>
            <tr><td>Opening a market</td><td>{coin("10", "0.02")}</td><td>Burned</td></tr>
            <tr><td>Starting to copy a trader</td><td>{COPY_FEE_TEXT}, once</td><td>{LEADER_PAID ? "Half to the trader copied, half burned" : "Burned"}</td></tr>
            <tr><td>A name, or changing it</td><td>{coin("1", "0.002")}</td><td>Burned</td></tr>
            <tr><td>A day in the featured row</td><td>{coin("1", "0.002")}</td><td>Burned</td></tr>
            <tr><td>A badge picture</td><td>{coin("10", "0.02")}, each time one is saved</td><td>Burned</td></tr>
          </tbody>
        </table>
        <p>
          <b>Where trade fees go.</b> Of every $100 collected, $20 goes to the market's bad-debt buffer. Of the other $80, 5% ($4) goes
          to whoever opened the market, up to 10% ($8) to a pool that pays price reporters and keepers until it holds $200, and
          the rest ($68 or more) to the depositors. <b>There is no platform share.</b> Burned means destroyed: nobody receives it.
        </p>

        <h2 id="copy">Track records and copy trading</h2>
        <ul>
          <li><b>A record only the router writes.</b> Once your track record is open, the router books your deposits, withdrawals and fills itself. Profit is what trading made, not money you added. Nothing is self-reported.</li>
          <li><b>The leaderboard.</b> Shows traders with an account or a record on the Lean markets, by profit, return, win ratio, volume or copiers. The arrow (bullish or bearish) comes from the positions they hold now. Wallets that only traded on the retired v16 markets are not listed.</li>
          <li><b>Names, badges, following.</b> Take a unique name and a badge, and follow traders to see their fills on your chart. A picture is stored on chain as a small JPEG; the page never loads one from a link.</li>
          <li><b>Copying.</b> Sign once to keep your account at a trader's leverage, times a ratio of up to 3× and within a limit per market if you set one. When they trade, anyone can queue the trade that brings you in line. The router works out its size; the caller cannot change it.</li>
          <li><b>What to know first.</b> If the trader loses, you lose in proportion. A good record is not a promise. While you copy, positions you open yourself are brought back in line. Copying uses the main account only, and stopping leaves your positions as they are.</li>
        </ul>

        <h2 id="spot">Spot swaps on xDEX</h2>
        <p>
          The Spot tab swaps real tokens in xDEX pools. The router passes your swap to xDEX, takes no fee, and checks what
          arrives in your wallet: if it is less than the minimum you accepted, everything is undone. It holds no tokens. Tokens
          with a transfer fee or hook are refused.
        </p>

        <h2 id="prices">Where prices come from</h2>
        <ul>
          <li><b>Reporters.</b> Several independent keys each post their own price from the exchanges they read. The router takes the median of the posts from the last two slots, and only when enough of them agree within 1.5%.</li>
          <li><b>On X1 today</b> five reporters are seated and three must agree. One broken or stolen key cannot set a price. <b>On Solana devnet</b> two are seated and one is enough, which is weaker.</li>
          <li><b>Who chooses them.</b> The reporters themselves, by vote on chain. An approved change waits 7 days before it applies.</li>
          <li><b>Be aware:</b> we run all the reporters today. Outside operators can be voted in, and that is what will remove this trust.</li>
          <li><b>If every reporter disappeared.</b> After 216,000 slots without a price (about {Math.round(216_000 * slotSeconds() / 3600)} hours) anyone can end the market: positions close at the last price and everyone takes their money out.</li>
        </ul>

        <h2 id="rails">Safety rails</h2>
        <ul>
          <li><b>Risk dial.</b> When the reporters disagree more than usual (from 0.2% apart), opening or growing a position needs two to four times the margin and the vault takes less{X1 ? ", and the queue's wait doubles at each step" : ""}. Closing is never held back.</li>
          <li><b>Price band.</b> A new price may differ from the last by at most 2% plus 0.5% for each second between them, so a wrong price is refused and a real move is accepted a little later.</li>
          <li><b>Bounded steps.</b> The engine moves a market's price only so far at a time. A large move takes several slots, and a trade waits until the market has reached its price.</li>
          <li><b>Room kept for closing.</b> The last 20% of a vault's limit, and four places in each queue, are not open to ordinary trades.</li>
          <li><b>A stuck request does not block the rest.</b> One that cannot fill can be removed after its price has stood for 30 seconds.</li>
          <li><b>Deposits freeze before a settlement.</b> Once an epoch's settlement is queued, it takes no new deposits or withdrawals, because its price is public shortly before it is used.</li>
        </ul>

        <h2 id="risks">Risks</h2>
        <ul>
          <li><b>Unaudited code.</b> The programs, the engine included, have not been audited. Test funds only.</li>
          <li><b>We hold the upgrade keys.</b> On both test networks we can still replace the programs. A mainnet version must put those keys behind a public delay and several signers, or give them up.</li>
          <li><b>We run the price reporters.</b> See Where prices come from.</li>
          <li><b>Someone has to run a keeper.</b> Anyone can, but if nobody does, queued trades expire, orders do not trigger and liquidations wait.</li>
          <li><b>Depositors can lose.</b> A vault at its full 2× limit loses 60% of its value on a 30% move against it.</li>
          <li><b>Small vaults.</b> The test vaults hold a few hundred dollars, so large queued trades fill only in part.</li>
          {X1 && <li><b>One maker.</b> We run the only maker today. When it is offline, trades go through the queue.</li>}
          <li><b>Trading keys.</b> Malware in your browser could make the page's key trade within its limits. It cannot withdraw.</li>
          <li><b>Thin swap pools.</b> A large spot swap in a small pool moves its price a lot. The ticket shows how much before you sign.</li>
        </ul>

        <h2 id="security">Security model</h2>
        <table className="doc-table">
          <thead><tr><th>Who</th><th>Can</th><th>Cannot</th></tr></thead>
          <tbody>
            <tr><td>Traders</td><td>Queue trades, take quotes, move margin in, and out to their own wallet</td><td>Trade with a vault at a price they know; cancel a queued trade; withdraw while one waits</td></tr>
            <tr><td>Trading key</td><td>Trade for one wallet within its limits until it expires; end itself</td><td>Withdraw, deposit, copy, or act for another wallet</td></tr>
            <tr><td>Makers</td><td>Sign prices for their own money</td><td>Quote further than 1% from the index price; have a quote used twice</td></tr>
            <tr><td>Keepers (anyone)</td><td>Fill, trigger orders and copies, liquidate, settle epochs, collect fees into the vault</td><td>Choose a price, a size or where money goes</td></tr>
            <tr><td>Price reporters</td><td>Post their own price; vote on who reports</td><td>Set the price alone where a quorum is needed (X1)</td></tr>
            <tr><td>Market opener</td><td>Pick the feed; claim 5% of the collected fees</td><td>Set any rule, pause, or move funds</td></tr>
            <tr><td>Depositors</td><td>Deposit, withdraw, claim</td><td>Affect what others are paid</td></tr>
            <tr><td>Upgrade keys (ours)</td><td>Replace our programs and the deployed engine</td><td>—</td></tr>
          </tbody>
        </table>
        <p>
          The Lean tests run our two programs against the real engine binary, including random sequences of actions with the money counted after every step. On X1,
          live drills of trades, records, orders and instant trades run every hour, and a watchdog alerts when one fails. More
          in <Out to={`${REPO}/blob/master/SECURITY.md`}>SECURITY.md</Out>.
        </p>

        <h2 id="instructions">Instruction reference</h2>
        <p>The instructions the Lean markets use. Router program:</p>
        <table className="doc-table">
          <thead><tr><th>Tag</th><th>Instruction</th><th>Who</th><th>Effect</th></tr></thead>
          <tbody>
            <tr><td>60</td><td>LeanOpenAccount</td><td>trader</td><td>Opens the main trading account, or an isolated one (number 1 to 255)</td></tr>
            <tr><td>61</td><td>LeanWithdraw</td><td>trader</td><td>Margin out, only to the wallet's own token account</td></tr>
            <tr><td>62</td><td>LeanRequest</td><td>trader or trading key</td><td>Queues a trade, optionally close-only</td></tr>
            <tr><td>64</td><td>LeanFill</td><td>anyone</td><td>Fills a request at its price and earns the bond</td></tr>
            <tr><td>65</td><td>LeanTakeQuote</td><td>trader or trading key</td><td>Fills a maker's signed quote at once</td></tr>
            <tr><td>5 / 45</td><td>Advance / AggregatePrice</td><td>anyone</td><td>Takes the reporters' median and moves the market's queue to it</td></tr>
            <tr><td>7</td><td>Expire</td><td>anyone</td><td>Removes a request nobody filled in time</td></tr>
            <tr><td>9 / 10</td><td>RequestSettle / Settle</td><td>anyone</td><td>Settles the epoch of a vault holding a position, at a later price</td></tr>
            <tr><td>11</td><td>PostPrice</td><td>a seated reporter</td><td>Posts that reporter's own price</td></tr>
            <tr><td>12 / 13 / 14</td><td>PlaceOrder / CancelOrder / TriggerOrder</td><td>trader / trader / anyone</td><td>Standing orders</td></tr>
            <tr><td>15 / 35</td><td>OpenStats / RefreshRecord</td><td>anyone</td><td>Track records</td></tr>
            <tr><td>16 to 18, 25 to 28</td><td>SetProfile, Follow, Unfollow, badge pictures, Feature</td><td>wallet</td><td>Names, badges and the featured row</td></tr>
            <tr><td>19 / 20 / 21</td><td>SetCopy / StopCopy / TriggerCopy</td><td>follower / follower / anyone</td><td>Copy trading</td></tr>
            <tr><td>30</td><td>Swap</td><td>wallet</td><td>A spot swap on xDEX, undone below the wallet's minimum</td></tr>
            <tr><td>39 / 40</td><td>OpenSession / CloseSession</td><td>wallet / wallet or key</td><td>Approves or ends a trading key</td></tr>
            <tr><td>41 / 42 / 43</td><td>SetShield / TriggerShield / RemoveShield</td><td>wallet / anyone / wallet</td><td>The liquidation shield</td></tr>
            <tr><td>46 to 51</td><td>Reporter set</td><td>reporters, anyone</td><td>Votes on who reports prices, with a 7-day wait</td></tr>
          </tbody>
        </table>
        <p>Vault program:</p>
        <table className="doc-table">
          <thead><tr><th>Tag</th><th>Instruction</th><th>Who</th><th>Effect</th></tr></thead>
          <tbody>
            <tr><td>17 / 18 / 20</td><td>RequestDeposit / RequestWithdraw / Claim</td><td>depositor</td><td>Into and out of a vault</td></tr>
            <tr><td>29</td><td>ClaimOpenerFees</td><td>opener</td><td>The opener's 5%</td></tr>
            <tr><td>47 / 48 / 49</td><td>OpenWorkPool / PayReporters / ClaimKeeperPay</td><td>anyone / anyone / keeper</td><td>Pays reporters and keepers from the fees</td></tr>
            <tr><td>50</td><td>OpenLeanVault</td><td>anyone</td><td>Opens the market and vault of a listed feed</td></tr>
            <tr><td>51</td><td>LeanPushMark</td><td>router only</td><td>Moves the market toward the median</td></tr>
            <tr><td>52</td><td>LeanHeartbeat</td><td>anyone</td><td>Refreshes a price at least 150 slots old</td></tr>
            <tr><td>53 / 61</td><td>LeanTrade / LeanQuoteTrade</td><td>router only</td><td>The trade with the vault, or with a maker</td></tr>
            <tr><td>54</td><td>LeanRollEpoch</td><td>anyone (vault flat)</td><td>Settles an epoch</td></tr>
            <tr><td>55</td><td>LeanHarvest</td><td>anyone</td><td>Collects fees and splits them</td></tr>
            <tr><td>56 / 57</td><td>LeanRequireFlat / LeanTopUp</td><td>anyone</td><td>Closing-only for leavers; cash into trading money</td></tr>
            <tr><td>58</td><td>LeanLiquidate</td><td>anyone</td><td>The vault takes over what makes an account safe again</td></tr>
            <tr><td>59 / 60</td><td>LeanOpenMaker / LeanMakerWithdraw</td><td>maker</td><td>A maker's account, paid out only to the maker's wallet</td></tr>
          </tbody>
        </table>
        <p>Margin goes in with the engine's own <code>DepositCollateral</code>. The steps in order, with who may do each, are in <Out to={`${REPO}/blob/master/docs/LEAN-OPERATIONS.md`}>docs/LEAN-OPERATIONS.md</Out>.</p>

        <h2 id="keeper">Run a keeper</h2>
        <p>
          A keeper sends the transactions that keep the exchange going: it takes the median, fills trades, triggers orders and copies,
          settles epochs, liquidates and collects fees. There is no sign-up and no special power, and several can run at once. It pays transaction fees and
          earns bonds and liquidation fees. We tested it with our own keeper switched off and a brand-new key doing all the work.
        </p>
        <pre><code>{`git clone ${REPO} percolator-vault
cd percolator-vault/app && npm install
NETWORK=x1-testnet RPC=https://rpc.testnet.x1.xyz KEYPAIR=~/my-key.json npx tsx scripts/lean-keeper.ts`}</code></pre>
        <p>A keeper needs fresh prices to work with, and only seated reporters can post those.</p>

        <h2 id="integrate">Integrating</h2>
        <ul>
          <li><b>Queued trades.</b> <code>LeanOpenAccount</code> once, deposit margin, then <code>LeanRequest</code>. Nothing more to sign.</li>
          <li><b>Instant trades (X1).</b> Ask <code>/api/quote?network=x1-testnet&amp;lean=MARKET&amp;trader=ACCOUNT&amp;size=SIZE&amp;life=10</code> (size in millionths of a coin, positive to buy), then send the signature check and <code>LeanTakeQuote</code> in one transaction before the quote's last slot.</li>
          <li><b>Bots.</b> Approve a key of your own with <code>OpenSession</code> and sign with it.</li>
          <li><b>Code.</b> <code>app/src/lean.ts</code> builds every instruction from public data, with no server of ours involved.</li>
        </ul>

        <h2 id="networks">Two test networks</h2>
        <p>The switch at the top right chooses the network. Both run the same engine version and the same markets.</p>
        <table className="doc-table">
          <thead><tr><th></th><th>X1 testnet</th><th>Solana devnet</th></tr></thead>
          <tbody>
            <tr><td>Markets</td><td>BTC, ETH, SOL</td><td>BTC, ETH, SOL</td></tr>
            <tr><td>Wait before a queued trade's price</td><td>3 slots (about a second), on a 2-slot grid</td><td>4 seconds, on a 2-second grid</td></tr>
            <tr><td>Queued trade, sent to filled</td><td>About 2 to 3 seconds</td><td>Slower, limited by the public connection</td></tr>
            <tr><td>Instant trades</td><td>Yes</td><td>Not yet: no maker there</td></tr>
            <tr><td>One-click trading</td><td>Yes</td><td>Yes, through the queue</td></tr>
            <tr><td>Price reporters</td><td>5 seated, 3 must agree</td><td>2 seated, 1 is enough</td></tr>
            <tr><td>Fees and rent paid in</td><td>Test XNT</td><td>Devnet SOL</td></tr>
          </tbody>
        </table>

        <h2 id="addresses">Addresses on {X1 ? "X1 testnet" : "Solana devnet"}</h2>
        <table className="doc-table">
          <tbody>
            <tr><td>Vault program</td><td><A k={M.vault_program} /></td></tr>
            <tr><td>Router program</td><td><A k={ROUTER.toBase58()} /></td></tr>
            <tr><td>Percolator Lean engine</td><td><A k={LEAN_PROGRAM.toBase58()} /></td></tr>
            {LEAN && <tr><td>Lean dex</td><td><A k={LEAN.dex} /></td></tr>}
            {LEAN?.vaults.map(v => <tr key={v.market}><td>{v.symbol} market</td><td><A k={v.market} /></td></tr>)}
            {LEAN?.vaults.map(v => <tr key={v.vault}><td>{v.symbol} vault</td><td><A k={v.vault} /></td></tr>)}
            <tr><td>Test USDC</td><td><A k={LEAN?.mint ?? M.collateral_mint} /></td></tr>
          </tbody>
        </table>

        <h2 id="mainnet">Path to mainnet</h2>
        <ol>
          <li>An audit of the vault and router programs, and a final, reviewed version of the Lean engine.</li>
          <li>Price reporters run by independent operators.</li>
          <li>Upgrade keys held by several signers behind a public delay, and later given up.</li>
          <li>Several keepers and makers run by different people.</li>
          <li>Mainnet settings, such as longer epochs, and real collateral.</li>
          <li>No free coins: gas sponsored for a trading key becomes a debt that is repaid at withdrawal.</li>
        </ol>

        <h2 id="history">The older engine (v16)</h2>
        <p>
          Until December 2026 Turbopump ran on Percolator v16, written in Rust, with our own changes to it for speed. Trading moved
          to Lean v2 on 6 December, and the v16 markets were retired on both networks on 28 December: nothing fills there
          or moves their prices any more. A few things went with them: the Strategies, Execution and Health pages, ladder, pair and
          cross-market orders, the holding fee, the loss cover and the stock and metal markets. The Telegram alerts bot has not been
          moved to Lean yet and does not see Lean trades.
        </p>

        <h2 id="faq">FAQ</h2>
        <dl className="faq">
          <dt>Why does a queued trade take a few seconds?</dt>
          <dd>It fills at the first price published {WAIT} after your request landed. That wait is what makes the price one nobody could know in advance.</dd>
          {X1 && <><dt>I clicked an instant trade and it was queued. Why?</dt>
          <dd>No maker offered a price for that size, or the quote ran out before the transaction landed. The order then fills at the next price instead of failing.</dd></>}
          <dt>Why did only part of my trade fill?</dt>
          <dd>The vault had no more room on that side. It can take more once deposits grow or other traders take the opposite side.</dd>
          <dt>Can a stop or limit order be front-run?</dt>
          <dd>No more than a market order: carrying it out only queues a trade, which fills at a later price nobody knows yet.</dd>
          <dt>Is Turbopump part of Percolator?</dt>
          <dd>No. Percolator is Anatoly Yakovenko's engine, which Turbopump calls. The vault, the router, the orders, copy trading and this site are Turbopump's.</dd>
          <dt>Why do vault deposits wait for the epoch?</dt>
          <dd>So everyone who enters or leaves gets one price that nobody can time.</dd>
          <dt>Can the same coin be listed twice?</dt>
          <dd>No. The vault's address comes from the price feed, so a second attempt fails on chain.</dd>
          <dt>Why am I not on the leaderboard?</dt>
          <dd>It lists wallets with a trading account or track record on the Lean markets. Trades on the retired v16 markets do not count.</dd>
          <dt>What is the "Devnet Burner" wallet?</dt>
          <dd>A key kept encrypted in your browser so you can try the app without installing a wallet, on either test network. Unlock it with a passkey, a passphrase or a PIN (a passphrase is safer than a short PIN). You can export the key. A private window forgets it when it closes. Never use it for real funds.</dd>
        </dl>

        <h2 id="credits">Credits</h2>
        <ul>
          <li><b>Anatoly Yakovenko</b>: Percolator, the risk engine every trade settles in.</li>
          <li><b>Jack Levin</b>: one-click trading follows his work on X1, <Out to="https://github.com/jacklevin74/vero">Vero</Out> (a session wallet that trades while withdrawals only go to the main wallet) and <Out to="https://github.com/jacklevin74/x1-terminal">X1 Terminal</Out> (one approval, then no popups). His price oracle is also one of the sources we read on X1.</li>
          <li><b>Hyperliquid</b>: approved agent keys that can trade but not withdraw.</li>
        </ul>
      </article>
    </main>
  );
}
