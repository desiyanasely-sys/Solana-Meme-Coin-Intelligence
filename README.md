# Solana Meme Coin Intelligence

A Solana meme coin early-discovery dashboard with a browser-based paper trading simulator. Deployed on **Cloudflare Workers with Static Assets**. This project does not use Vercel.

## Current features
- Solana token discovery from DexScreener latest token profiles and boosts.
- Market pair data: price, 5-minute buys/sells, volume, liquidity, pair age and price changes.
- Provisional early-activity score with visible data coverage limitations.
- Browser paper trading: virtual USD balance, averaging/multi-entry, simulated fee and slippage, partial/full exits, unrealized and realized P&L.
- Trading journal with CSV export and responsive dashboard.

## Data limitation
The current scanner uses public DexScreener data. Unique buyer counts, holder-growth history and verified smart-money wallet labels are not provided by the endpoints used here. These metrics are deliberately marked unavailable rather than fabricated. Add an indexed on-chain provider such as Helius before treating the score as a fully verified signal.

## Paper trading storage
Paper account data is stored in browser localStorage on the current device/browser. It does not sync across devices or users. Export the journal before clearing browser storage. No wallet connection or real-money transaction is performed.

## Local development
Requirements: Node.js 20+.
```bash
npm install --global wrangler
wrangler dev
```

## Cloudflare deployment
1. Create a Cloudflare API token with Workers Scripts: Edit permissions, scoped to the intended account.
2. In GitHub repository Settings → Secrets and variables → Actions, add `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`.
3. Push to `main`, or run Actions → Deploy to Cloudflare Workers → Run workflow.
4. Find the deployed `workers.dev` URL in Cloudflare → Workers & Pages.

Worker name: `solana-meme-coin-intelligence`.

## Roadmap
- Helius on-chain integration for unique buyers, holder changes and wallet clustering.
- Smart-money scoring based on realized historical performance.
- Rug-risk checks and sellability simulation.
- Historical data capture and out-of-sample backtesting.
- Optional Cloudflare D1 + Cloudflare Access for private cross-device persistence.

## Disclaimer
Research and paper-trading software only, not financial advice. Meme coins are highly speculative. Simulated fills do not reproduce real market execution.
