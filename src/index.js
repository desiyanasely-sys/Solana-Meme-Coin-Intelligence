const JSON_HEADERS = {
  "content-type": "application/json; charset=utf-8",
  "cache-control": "no-store"
};

function json(data, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: JSON_HEADERS });
}

async function getJson(url) {
  const response = await fetch(url, {
    headers: { "accept": "application/json", "user-agent": "Solana-Meme-Coin-Intelligence/0.1" },
    cf: { cacheTtl: 15, cacheEverything: true }
  });
  if (!response.ok) throw new Error(`Data provider returned HTTP ${response.status}`);
  return response.json();
}

function ageMinutes(createdAt) {
  if (!createdAt) return null;
  return Math.max(0, (Date.now() - Number(createdAt)) / 60000);
}

function scorePair(pair) {
  const tx = pair.txns?.m5 || {};
  const buys = Number(tx.buys || 0);
  const sells = Number(tx.sells || 0);
  const total = buys + sells;
  const pressure = total ? (buys - sells) / total : 0;
  const volume5m = Number(pair.volume?.m5 || 0);
  const volume1h = Number(pair.volume?.h1 || 0);
  const baseline5m = volume1h / 12;
  const acceleration = baseline5m > 0 ? volume5m / baseline5m : 0;
  const liquidity = Number(pair.liquidity?.usd || 0);
  const change5m = Number(pair.priceChange?.m5 || 0);
  const change1h = Number(pair.priceChange?.h1 || 0);
  const age = ageMinutes(pair.pairCreatedAt);
  let pressurePoints = pressure >= 0.5 ? 20 : pressure >= 0.35 ? 16 : pressure >= 0.2 ? 12 : pressure > 0 ? 6 : 0;
  let volumePoints = acceleration >= 3 ? 15 : acceleration >= 2 ? 12 : acceleration >= 1.5 ? 8 : acceleration >= 1 ? 4 : 0;
  let liquidityPoints = liquidity >= 50000 ? 15 : liquidity >= 25000 ? 12 : liquidity >= 10000 ? 9 : liquidity >= 5000 ? 4 : 0;
  let momentumPoints = change5m > 0 && change5m <= 12 && change1h < 60 ? 15 : change5m > -5 && change5m <= 20 && change1h < 100 ? 9 : change5m > 20 ? 3 : 0;
  let agePoints = age !== null && age <= 30 ? 10 : age !== null && age <= 180 ? 7 : age !== null && age <= 360 ? 4 : 0;
  const activityPoints = total >= 50 ? 5 : total >= 20 ? 3 : total >= 8 ? 1 : 0;
  const score = pressurePoints + volumePoints + liquidityPoints + momentumPoints + agePoints + activityPoints;
  const coverage = 80;
  const passLiquidity = liquidity >= 10000;
  const hasTrades = total >= 8;
  const candidate = score >= 56 && passLiquidity && hasTrades && pressure > 0.2;
  return {
    score,
    scoreMax: coverage,
    scorePercent: Math.round(score / coverage * 100),
    candidate,
    metrics: {
      buyPressure: Number((pressure * 100).toFixed(1)),
      buys5m: buys,
      sells5m: sells,
      volume5m,
      volumeAcceleration: Number(acceleration.toFixed(2)),
      liquidityUsd: liquidity,
      change5m,
      change1h,
      ageMinutes: age === null ? null : Math.round(age),
      uniqueBuyers: null,
      smartMoneyWallets: null,
      holderGrowth: null
    },
    missingMetrics: ["Unique buyer growth", "Smart money wallet tracking", "Holder growth"],
    dataCoverage: "Discovery is limited to DexScreener latest profile/boost feeds and listed pairs; this is not a complete Pump.fun new-mint stream. On-chain wallet metrics are not connected yet."
  };
}

async function discoverTokens() {
  const [profiles, boosts] = await Promise.all([
    getJson("https://api.dexscreener.com/token-profiles/latest/v1").catch(() => []),
    getJson("https://api.dexscreener.com/token-boosts/latest/v1").catch(() => [])
  ]);
  const map = new Map();
  for (const item of [...(Array.isArray(profiles) ? profiles : []), ...(Array.isArray(boosts) ? boosts : [])]) {
    if (item.chainId !== "solana" || !item.tokenAddress) continue;
    if (!map.has(item.tokenAddress)) map.set(item.tokenAddress, item);
  }
  const addresses = [...map.keys()].slice(0, 30);
  if (!addresses.length) return [];
  const pairs = await getJson(`https://api.dexscreener.com/tokens/v1/solana/${addresses.join(",")}`);
  const best = new Map();
  for (const pair of Array.isArray(pairs) ? pairs : []) {
    if (pair.chainId !== "solana" || !pair.baseToken?.address || !pair.quoteToken?.address) continue;
    const baseAddress = pair.baseToken.address;
    const quoteAddress = pair.quoteToken.address;
    const address = map.has(baseAddress) ? baseAddress : map.has(quoteAddress) ? quoteAddress : null;
    if (!address) continue;
    const targetIsBase = address === baseAddress;
    const token = targetIsBase ? pair.baseToken : pair.quoteToken;
    const nativePrice = Number(pair.priceNative || 0);
    const targetPrice = targetIsBase ? Number(pair.priceUsd || 0) : (nativePrice > 0 ? Number(pair.priceUsd || 0) / nativePrice : 0);
    const normalizedTxns = targetIsBase ? pair.txns : Object.fromEntries(Object.entries(pair.txns || {}).map(([period, value]) => [period, { buys: Number(value?.sells || 0), sells: Number(value?.buys || 0) }]));
    const normalizedChanges = targetIsBase ? pair.priceChange : Object.fromEntries(Object.entries(pair.priceChange || {}).map(([period, value]) => [period, Number(value) === -100 ? 0 : (-Number(value) / (1 + Number(value) / 100))]));
    const normalized = {
      ...pair,
      baseToken: token,
      priceUsd: targetPrice,
      txns: normalizedTxns,
      priceChange: normalizedChanges,
      marketCap: targetIsBase ? pair.marketCap : null,
      fdv: targetIsBase ? pair.fdv : null
    };
    const current = best.get(address);
    if (!current || Number(pair.liquidity?.usd || 0) > Number(current.liquidity?.usd || 0)) best.set(address, normalized);
  }
  return [...best.entries()].map(([address, pair]) => {
    const scored = scorePair(pair);
    return {
      address,
      name: pair.baseToken.name || "Unknown",
      symbol: pair.baseToken.symbol || "—",
      pairAddress: pair.pairAddress,
      dexId: pair.dexId,
      url: pair.url,
      priceUsd: Number(pair.priceUsd || 0),
      marketCap: Number(pair.marketCap || pair.fdv || 0),
      fdv: Number(pair.fdv || 0),
      logo: pair.info?.imageUrl || null,
      ...scored
    };
  }).sort((a, b) => b.scorePercent - a.scorePercent);
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname.startsWith("/api/")) {
      try {
        if (url.pathname === "/api/health") {
          return json({ ok: true, app: "Solana Meme Coin Intelligence", version: "0.1.0", provider: "DexScreener" });
        }
        if (url.pathname === "/api/tokens") {
          const tokens = await discoverTokens();
          return json({ ok: true, tokens, updatedAt: new Date().toISOString(), source: "DexScreener", note: "Discovery is limited to DexScreener latest profile/boost feeds and listed pairs, not every new Pump.fun mint. Scores are provisional; unique buyers, smart money and holder growth require a separate on-chain data integration." });
        }
        if (url.pathname.startsWith("/api/token/")) {
          const address = url.pathname.split("/").pop();
          if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(address)) return json({ error: "Invalid Solana mint address" }, 400);
          const pairs = await getJson(`https://api.dexscreener.com/token-pairs/v1/solana/${address}`);
          return json({ ok: true, pairs });
        }
        return json({ error: "API route not found" }, 404);
      } catch (error) {
        return json({ error: error.message || "Unable to load market data" }, 502);
      }
    }
    return env.ASSETS.fetch(request);
  }
};
