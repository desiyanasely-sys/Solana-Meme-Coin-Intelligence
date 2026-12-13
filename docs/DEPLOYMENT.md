# Cloudflare deployment

This project deploys to Cloudflare Workers with Static Assets. It does not use Vercel.

## Required GitHub Actions secrets
Create these repository secrets under Settings → Secrets and variables → Actions:
- CLOUDFLARE_API_TOKEN
- CLOUDFLARE_ACCOUNT_ID

The API token must have Workers Scripts: Edit permission, scoped to the correct Cloudflare account.

## Deploy
The workflow `.github/workflows/deploy.yml` deploys automatically on every push to `main`. You can also start it manually from GitHub Actions.

Worker name: `solana-meme-coin-intelligence`. Find its `workers.dev` URL in Cloudflare → Workers & Pages after a successful deployment.

## Paper trading
Simulation data is stored in the current browser's localStorage. It does not sync across devices. Export the CSV journal before clearing browser storage.

## First-version data limits
The scanner uses public DexScreener endpoints. Unique buyers, holder growth and smart-money wallet labels are not connected in v0.1 and are deliberately marked unavailable instead of being fabricated.
