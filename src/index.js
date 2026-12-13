const JSON_HEADERS = {
  "content-type": "application/json; charset=utf-8",
  "cache-control": "no-store"
};

function json(data, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: JSON_HEADERS });
}

async function fetchProviderJson(env, cacheKey, url, options = {}) {
  const ttlSeconds = options.ttlSeconds || 300;
  const kv = env.PUMP_STATE;
  const key = `provider-cache:${cacheKey}`;
  let cached = null;
  if (kv) {
    try { cached = await kv.get(key, "json"); } catch {}
    if (cached?.data && Date.now() - Number(cached.cachedAt || 0) < ttlSeconds * 1000) {
      return { data: cached.data, cache: "fresh" };
    }
  }
  try {
    const response = await fetch(url, {
      headers: options.headers || { accept: "application/json", "user-agent": "Solana-Meme-Coin-Intelligence/0.3" },
      signal: AbortSignal.timeout(options.timeoutMs || 9000)
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const data = await response.json();
    if (kv) {
      try { await kv.put(key, JSON.stringify({ cachedAt: Date.now(), data }), { expirationTtl: 86400 }); } catch {}
    }
    return { data, cache: "miss" };
  } catch (error) {
    if (cached?.data) return { data: cached.data, cache: "stale", staleError: error.message };
    throw error;
  }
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
      buyPressure: total ? Number((buys / total * 100).toFixed(1)) : 0,
      netBuyPressure: Number((pressure * 100).toFixed(1)),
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

async function readFeed(name, url, statuses, env) {
  try {
    const result = await fetchProviderJson(env, `feed-${name}`, url, { ttlSeconds: 300 });
    const data = result.data;
    const list = Array.isArray(data) ? data : (Array.isArray(data?.pairs) ? data.pairs : []);
    statuses[name] = { ok: true, count: list.length, cache: result.cache, ...(result.staleError ? { warning: result.staleError } : {}) };
    return list;
  } catch (error) {
    statuses[name] = { ok: false, error: error.message };
    return [];
  }
}

async function enrichWithHelius(tokens, env, statuses) {
  if (!env.HELIUS_API_KEY) {
    statuses.helius = { ok: false, configured: false, error: "HELIUS_API_KEY is not configured on the Worker." };
    return tokens;
  }
  if (!tokens.length) {
    statuses.helius = { ok: true, configured: true, count: 0, note: "Skipped: no market tokens were available to enrich." };
    return tokens;
  }

  try {
    // One batched DAS request for metadata and mint authority checks.
    // Helius DAS calls consume credits; keep the batch bounded and let the
    // existing /api/tokens 60-second cache prevent repeated requests.
    const batch = tokens.slice(0, 30);
    const response = await fetch(`https://mainnet.helius-rpc.com/?api-key=${encodeURIComponent(env.HELIUS_API_KEY)}`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: "meme-intel-assets",
        method: "getAssetBatch",
        params: { ids: batch.map(token => token.address) }
      }),
      signal: AbortSignal.timeout(10000)
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const payload = await response.json();
    if (payload.error) throw new Error(payload.error.message || "Helius DAS request failed");
    const assets = Array.isArray(payload.result) ? payload.result : [];
    const byMint = new Map(assets.filter(asset => asset?.id).map(asset => [asset.id, asset]));

    const enriched = tokens.map(token => {
      const asset = byMint.get(token.address);
      if (!asset) return token;
      const info = asset.token_info || {};
      const metadata = asset.content?.metadata || {};
      const links = asset.content?.links || {};
      return {
        ...token,
        name: token.name && token.name !== "Unknown" ? token.name : (metadata.name || token.name),
        symbol: token.symbol && token.symbol !== "—" ? token.symbol : (metadata.symbol || token.symbol),
        logo: token.logo || links.image || null,
        onChain: {
          dataAvailable: true,
          supply: info.supply == null ? null : Number(info.supply),
          decimals: info.decimals == null ? null : Number(info.decimals),
          mintAuthority: info.mint_authority || null,
          freezeAuthority: info.freeze_authority || null,
          tokenProgram: info.token_program || null,
          mutable: asset.mutable == null ? null : Boolean(asset.mutable)
        }
      };
    });
    const matched = enriched.filter(token => token.onChain?.dataAvailable).length;
    statuses.helius = { ok: true, configured: true, requested: batch.length, count: matched };
    return enriched;
  } catch (error) {
    statuses.helius = { ok: false, configured: true, error: error.message };
    return tokens;
  }
}

const PUMP_FUN_PROGRAM_ID = "6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P";

async function heliusRpc(env, method, params) {
  const response = await fetch(`https://mainnet.helius-rpc.com/?api-key=${encodeURIComponent(env.HELIUS_API_KEY)}`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: method, method, params }),
    signal: AbortSignal.timeout(10000)
  });
  if (!response.ok) throw new Error(`Helius HTTP ${response.status}`);
  const payload = await response.json();
  if (payload.error) throw new Error(payload.error.message || "Helius RPC error");
  return payload.result;
}

function collectPumpCreateMints(tx) {
  const found = new Set();
  const addFromInstruction = instruction => {
    if (!instruction) return;
    const programId = instruction.programId?.toString?.() || instruction.programId;
    const logsCreate = (tx.meta?.logMessages || []).some(line => /Instruction: Create(?:V2)?/i.test(line));
    if (programId !== PUMP_FUN_PROGRAM_ID || !logsCreate) return;
    const accounts = Array.isArray(instruction.accounts) ? instruction.accounts : [];
    const first = accounts[0]?.pubkey || accounts[0];
    if (typeof first === "string" && /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(first)) found.add(first);
  };
  const message = tx.transaction?.message;
  for (const instruction of (message?.instructions || [])) addFromInstruction(instruction);
  for (const group of (tx.meta?.innerInstructions || [])) {
    for (const instruction of (group.instructions || [])) addFromInstruction(instruction);
  }
  const before = new Set((tx.meta?.preTokenBalances || []).map(balance => balance.mint));
  for (const balance of (tx.meta?.postTokenBalances || [])) {
    if (balance.mint && !before.has(balance.mint)) found.add(balance.mint);
  }
  return [...found];
}

async function discoverPumpMints(env, statuses) {
  if (!env.HELIUS_API_KEY) {
    statuses.heliusDiscovery = { ok: false, configured: false, error: "HELIUS_API_KEY missing" };
    return [];
  }
  if (!env.PUMP_STATE) {
    statuses.heliusDiscovery = { ok: false, configured: false, error: "PUMP_STATE KV binding missing" };
    return [];
  }

  try {
    // Keep a durable cursor and pending signature queue so scans resume where
    // they left off instead of repeatedly inspecting only the newest window.
    const headCursor = await env.PUMP_STATE.get("pump:head");
    const pendingStored = await env.PUMP_STATE.get("pump:pending", "json");
    const pending = Array.isArray(pendingStored) ? pendingStored : [];
    const signatures = await heliusRpc(env, "getSignaturesForAddress", [
      PUMP_FUN_PROGRAM_ID,
      { limit: 100, commitment: "confirmed", ...(headCursor ? { until: headCursor } : {}) }
    ]);
    const validSignatures = (Array.isArray(signatures) ? signatures : []).filter(item => !item.err && item.signature);
    const newestCursor = validSignatures[0]?.signature || headCursor || null;

    // RPC returns newest-first; append oldest-first so queued work is drained
    // in chain order while newly discovered signatures wait behind it.
    const queued = [...pending, ...validSignatures.slice().reverse().map(item => item.signature)];
    const seen = new Set();
    const queue = queued.filter(signature => {
      if (seen.has(signature)) return false;
      seen.add(signature);
      return true;
    });

    const batch = queue.slice(0, 25);
    const txs = await Promise.all(batch.map(signature =>
      heliusRpc(env, "getTransaction", [signature, {
        encoding: "jsonParsed", commitment: "confirmed", maxSupportedTransactionVersion: 1
      }]).then(tx => ({ signature, tx })).catch(error => ({ signature, error: error.message }))
    ));

    const retainedStored = await env.PUMP_STATE.get("pump:retained", "json");
    const retained = new Map((Array.isArray(retainedStored) ? retainedStored : [])
      .filter(item => item?.tokenAddress).map(item => [item.tokenAddress, item]));
    const completed = new Set();
    let transactionErrors = 0;
    let mintsAdded = 0;

    for (const result of txs) {
      if (result.error) {
        transactionErrors++;
        continue; // retry transient failures on the next scan
      }
      completed.add(result.signature);
      const tx = result.tx;
      if (!tx?.meta || tx.meta.err) continue;
      const logs = tx.meta.logMessages || [];
      if (!logs.some(line => /Instruction: Create(?:V2)?/i.test(line))) continue;
      for (const mint of collectPumpCreateMints(tx)) {
        const previous = retained.get(mint);
        retained.set(mint, {
          tokenAddress: mint,
          chainId: "solana",
          discoveredBy: "helius-pump-program",
          signature: result.signature,
          firstSeenAt: previous?.firstSeenAt || new Date().toISOString(),
          lastSeenAt: new Date().toISOString()
        });
        if (!previous) mintsAdded++;
      }
    }

    const remaining = queue.filter(signature => !completed.has(signature));
    const retainedList = [...retained.values()]
      .sort((a, b) => new Date(b.lastSeenAt || b.firstSeenAt || 0) - new Date(a.lastSeenAt || a.firstSeenAt || 0))
      .slice(0, 500);

    await Promise.all([
      env.PUMP_STATE.put("pump:pending", JSON.stringify(remaining)),
      env.PUMP_STATE.put("pump:retained", JSON.stringify(retainedList)),
      ...(newestCursor && newestCursor !== headCursor ? [env.PUMP_STATE.put("pump:head", newestCursor)] : [])
    ]);

    statuses.heliusDiscovery = {
      ok: true,
      signaturesFetched: validSignatures.length,
      signaturesQueued: queue.length,
      signaturesChecked: batch.length,
      transactionsRead: txs.filter(item => item.tx).length,
      transactionErrors,
      pendingSignatures: remaining.length,
      mintsFoundThisScan: mintsAdded,
      retainedMints: retainedList.length,
      method: "Resumable Helius Pump.fun signature queue + KV-retained mint registry"
    };
    return retainedList.slice(0, 300);
  } catch (error) {
    statuses.heliusDiscovery = { ok: false, error: error.message };
    return [];
  }
}
async function fetchGeckoPoolsForMints(mints, statuses) {
  const selected = mints.slice(0, 8);
  const results = await Promise.all(selected.map(async mint => {
    try {
      const result = await fetchProviderJson(env, `gecko-pools-${mint}`, `https://api.geckoterminal.com/api/v2/networks/solana/tokens/${mint}/pools?page=1`, {
        ttlSeconds: 180,
        headers: { accept: "application/json;version=20230203", "user-agent": "MemeIntel/1.0" },
        timeoutMs: 9000
      });
      const payload = result.data;
      const pool = (payload.data || []).sort((a,b) => Number(b.attributes?.reserve_in_usd || 0) - Number(a.attributes?.reserve_in_usd || 0))[0];
      if (!pool) return null;
      const a = pool.attributes || {};
      const tx = a.transactions || {};
      const vol = a.volume_usd || {};
      const changes = a.price_change_percentage || {};
      const address = mint;
      const name = String(a.name || "").split("/")[0].trim() || mint.slice(0,6);
      const pair = {
        baseToken: { address, name, symbol: name },
        priceUsd: Number(a.base_token_price_usd || 0),
        marketCap: Number(a.market_cap_usd || a.fdv_usd || 0),
        fdv: Number(a.fdv_usd || 0),
        liquidity: { usd: Number(a.reserve_in_usd || 0) },
        volume: { m5: Number(vol.m5 || 0), h1: Number(vol.h1 || 0) },
        txns: { m5: { buys: Number(tx.m5?.buys || 0), sells: Number(tx.m5?.sells || 0) } },
        priceChange: { m5: Number(changes.m5 || 0), h1: Number(changes.h1 || 0) },
        pairCreatedAt: a.pool_created_at ? Date.parse(a.pool_created_at) : null
      };
      return {
        address, name, symbol: name, pairAddress: a.address || pool.id,
        dexId: "geckoterminal", url: `https://www.geckoterminal.com/solana/pools/${a.address || pool.id}`,
        discoverySource: "geckoterminal", discoverySources: ["geckoterminal"],
        priceUsd: pair.priceUsd, marketCap: pair.marketCap, fdv: pair.fdv,
        logo: null, ...scorePair(pair)
      };
    } catch (error) {
      return { address: mint, _error: error.message };
    }
  }));
  const tokens = results.filter(item => item && !item._error);
  statuses.geckoMintPools = {
    ok: tokens.length > 0,
    requested: selected.length,
    count: tokens.length,
    errors: results.filter(item => item?._error).length
  };
  return tokens;
}

async function discoverTokens(env) {
  const statuses = {};
  const feeds = [
    ["latestProfiles", "https://api.dexscreener.com/token-profiles/latest/v1"],
    ["latestBoosts", "https://api.dexscreener.com/token-boosts/latest/v1"],
    ["topBoosts", "https://api.dexscreener.com/token-boosts/top/v1"],
    ["communityTakeovers", "https://api.dexscreener.com/community-takeovers/latest/v1"]
  ];
  const lists = await Promise.all(feeds.map(([name, url]) => readFeed(name, url, statuses, env)));
  const candidates = new Map();
  const discoverySourcesByMint = new Map();
  const addDiscoverySource = (mint, source) => {
    if (!mint) return;
    const sources = discoverySourcesByMint.get(mint) || [];
    if (!sources.includes(source)) sources.push(source);
    discoverySourcesByMint.set(mint, sources);
  };
  const heliusMints = await discoverPumpMints(env, statuses);
  for (const mint of heliusMints) {
    candidates.set(mint.tokenAddress, mint);
    addDiscoverySource(mint.tokenAddress, "pump.fun");
  }
  for (const list of lists) for (const item of list) {
    if (item.chainId === "solana" && item.tokenAddress) {
      candidates.set(item.tokenAddress, item);
      addDiscoverySource(item.tokenAddress, "dexscreener");
    }
  }

  // Fallback discovery via public pair search if the profile/boost feeds return no Solana mints.
  if (!candidates.size) {
    const fallback = await Promise.all([
      readFeed("searchSOL", "https://api.dexscreener.com/latest/dex/search?q=SOL", statuses, env),
      readFeed("searchPUMP", "https://api.dexscreener.com/latest/dex/search?q=PUMP", statuses, env)
    ]);
    for (const list of fallback) for (const pair of list) {
      if (pair.chainId !== "solana") continue;
      if (pair.baseToken?.address) { candidates.set(pair.baseToken.address, { tokenAddress: pair.baseToken.address, chainId: "solana" }); addDiscoverySource(pair.baseToken.address, "dexscreener"); }
      if (pair.quoteToken?.address) { candidates.set(pair.quoteToken.address, { tokenAddress: pair.quoteToken.address, chainId: "solana" }); addDiscoverySource(pair.quoteToken.address, "dexscreener"); }
    }
  }

  // Add latest profile/boost candidates without replacing Helius-discovered Pump mints.
  const addresses = [...candidates.keys()].slice(0, 30);
  let pairs = [];
  if (addresses.length) {
    try {
      const result = await fetchProviderJson(env, `token-pairs-${addresses.slice().sort().join("-")}`, `https://api.dexscreener.com/tokens/v1/solana/${addresses.join(",")}`, { ttlSeconds: 180 });
      pairs = Array.isArray(result.data) ? result.data : [];
      statuses.tokenPairs = { ok: true, count: pairs.length, cache: result.cache, ...(result.staleError ? { warning: result.staleError } : {}) };
    } catch (error) {
      statuses.tokenPairs = { ok: false, error: error.message };
    }
  } else statuses.tokenPairs = { ok: false, error: "No Solana mint addresses returned by discovery feeds." };

  const best = new Map();
  for (const pair of pairs) {
    if (pair.chainId !== "solana" || !pair.baseToken?.address || !pair.quoteToken?.address) continue;
    const base = pair.baseToken.address, quote = pair.quoteToken.address;
    const address = candidates.has(base) ? base : candidates.has(quote) ? quote : null;
    if (!address) continue;
    const isBase = address === base;
    const token = isBase ? pair.baseToken : pair.quoteToken;
    const nativePrice = Number(pair.priceNative || 0);
    const priceUsd = isBase ? Number(pair.priceUsd || 0) : (nativePrice > 0 ? Number(pair.priceUsd || 0) / nativePrice : 0);
    const txns = isBase ? pair.txns : Object.fromEntries(Object.entries(pair.txns || {}).map(([k,v]) => [k,{buys:Number(v?.sells||0),sells:Number(v?.buys||0)}]));
    const normalized = { ...pair, baseToken: token, priceUsd, txns };
    const previous = best.get(address);
    if (!previous || Number(pair.liquidity?.usd||0) > Number(previous.liquidity?.usd||0)) best.set(address, normalized);
  }

  let tokens = [...best.entries()].map(([address,pair]) => ({
    address, name: pair.baseToken.name || "Unknown", symbol: pair.baseToken.symbol || "—",
    pairAddress: pair.pairAddress, dexId: pair.dexId, url: pair.url,
    discoverySources: discoverySourcesByMint.get(address) || ["dexscreener"],
    discoverySource: (discoverySourcesByMint.get(address) || ["dexscreener"]).includes("pump.fun") ? "pump.fun" : "dexscreener",
    priceUsd: Number(pair.priceUsd||0), marketCap: Number(pair.marketCap||pair.fdv||0),
    fdv: Number(pair.fdv||0), logo: pair.info?.imageUrl || null, ...scorePair(pair)
  }));

  // Independently recheck newly discovered Pump.fun mints against GeckoTerminal,
  // even when unrelated DexScreener/Gecko pools already populate the main scanner.
  // This is the promotion path from PENDING to a market-backed token.
  if (heliusMints.length) {
    const pumpMarketTokens = await fetchGeckoPoolsForMints(heliusMints.map(item => item.tokenAddress), statuses);
    const byAddress = new Map(tokens.map(token => [token.address, token]));
    for (const marketToken of pumpMarketTokens) {
      const existing = byAddress.get(marketToken.address);
      if (existing) {
        existing.discoverySources = [...new Set([...(existing.discoverySources || [existing.discoverySource].filter(Boolean)), "pump.fun", "geckoterminal"])];
        existing.discoverySource = "pump.fun";
      } else {
        marketToken.discoverySource = "pump.fun";
        marketToken.discoverySources = ["pump.fun", "geckoterminal"];
        tokens.push(marketToken);
        byAddress.set(marketToken.address, marketToken);
      }
    }
  }

  // Independent GeckoTerminal discovery feed; do not hide it when DexScreener has results.
  {
    try {
      const geckoResult = await fetchProviderJson(env, "gecko-solana-new-pools", "https://api.geckoterminal.com/api/v2/networks/solana/new_pools?page=1&include=base_token,quote_token,dex", {
        ttlSeconds: 300,
        headers: { accept: "application/json;version=20230203", "user-agent": "MemeIntel/1.0" },
        timeoutMs: 10000
      });
      const payload = geckoResult.data;
      const included = new Map((payload.included || []).map(item => [`${item.type}:${item.id}`, item.attributes || {}]));
      const gtTokens = [];
      for (const pool of (payload.data || [])) {
        const a = pool.attributes || {};
        const rel = pool.relationships || {};
        const baseId = rel.base_token?.data?.id;
        const quoteId = rel.quote_token?.data?.id;
        const base = included.get(`token:${baseId}`) || {};
        const quote = included.get(`token:${quoteId}`) || {};
        const address = base.address || (baseId ? baseId.replace(/^solana_/, "") : "");
        // Some GeckoTerminal responses omit included token attributes even when
        // the relationship ID is present. Recover a display symbol from pool name.
        const poolBaseName = String(a.name || "").split("/")[0].trim();
        const symbol = base.symbol || poolBaseName || "";
        const tokenName = base.name || symbol;
        if (!address || !symbol) continue;
        const tx = a.transactions || {};
        const vol = a.volume_usd || {};
        const changes = a.price_change_percentage || {};
        const pair = {
          baseToken: { address, name: tokenName, symbol },
          quoteToken: { address: quote.address || "", name: quote.name || "", symbol: quote.symbol || "" },
          pairAddress: a.address || pool.id,
          dexId: rel.dex?.data?.id || "geckoterminal",
          url: `https://www.geckoterminal.com/solana/pools/${a.address || pool.id}`,
          priceUsd: Number(a.base_token_price_usd || 0),
          marketCap: Number(a.market_cap_usd || a.fdv_usd || 0),
          fdv: Number(a.fdv_usd || 0),
          liquidity: { usd: Number(a.reserve_in_usd || 0) },
          volume: { m5: Number(vol.m5 || 0), h1: Number(vol.h1 || 0) },
          txns: { m5: { buys: Number(tx.m5?.buys || 0), sells: Number(tx.m5?.sells || 0) } },
          priceChange: { m5: Number(changes.m5 || 0), h1: Number(changes.h1 || 0) },
          pairCreatedAt: a.pool_created_at ? Date.parse(a.pool_created_at) : null
        };
        gtTokens.push({
          address, name: pair.baseToken.name, symbol: pair.baseToken.symbol,
          pairAddress: pair.pairAddress, dexId: pair.dexId, url: pair.url,
          discoverySource: "geckoterminal", discoverySources: ["geckoterminal"],
          priceUsd: pair.priceUsd, marketCap: pair.marketCap, fdv: pair.fdv,
          logo: base.image_url || null, ...scorePair(pair)
        });
      }
      statuses.geckoTerminal = { ok: true, count: gtTokens.length, cache: geckoResult.cache, ...(geckoResult.staleError ? { warning: geckoResult.staleError } : {}) };
      const byAddress = new Map(tokens.map(token => [token.address, token]));
      for (const geckoToken of gtTokens) {
        const existing = byAddress.get(geckoToken.address);
        if (existing) {
          existing.discoverySources = [...new Set([...(existing.discoverySources || [existing.discoverySource].filter(Boolean)), "geckoterminal"])];
        } else {
          tokens.push(geckoToken);
          byAddress.set(geckoToken.address, geckoToken);
        }
      }
    } catch (error) {
      statuses.geckoTerminal = { ok: false, error: error.message };
    }
  }

  // Final discovery fallback: Jupiter Token API recent listings.
  // One request per cached scan; keyless usage is deliberately rate-limited.
  if (!tokens.length) {
    try {
      const response = await fetch("https://api.jup.ag/tokens/v2/recent", {
        headers: { accept: "application/json" },
        signal: AbortSignal.timeout(10000)
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const recent = await response.json();
      const rows = Array.isArray(recent) ? recent : (Array.isArray(recent.data) ? recent.data : []);
      const mapped = rows.slice(0, 30).filter(item => item?.id).map(item => {
        const stats = item.stats5m || item.stats?.["5m"] || item.stats?.m5 || {};
        const buys = Number(stats.numBuys ?? stats.buys ?? 0);
        const sells = Number(stats.numSells ?? stats.sells ?? 0);
        const volume = Number(stats.volume ?? stats.volumeUsd ?? stats.volume_usd ?? 0);
        const priceChange = Number(stats.priceChange ?? stats.price_change ?? 0);
        const pair = {
          baseToken: { address: item.id, name: item.name || "Unknown", symbol: item.symbol || "—" },
          priceUsd: Number(item.usdPrice || 0),
          marketCap: Number(item.mcap || item.fdv || 0),
          fdv: Number(item.fdv || 0),
          liquidity: { usd: Number(item.liquidity || 0) },
          volume: { m5: volume, h1: Number(item.stats1h?.volume ?? item.stats?.["1h"]?.volume ?? volume * 12) },
          txns: { m5: { buys, sells } },
          priceChange: { m5: priceChange, h1: Number(item.stats1h?.priceChange ?? item.stats?.["1h"]?.priceChange ?? 0) },
          pairCreatedAt: item.createdAt ? Date.parse(item.createdAt) : null
        };
        return {
          address: item.id, name: pair.baseToken.name, symbol: pair.baseToken.symbol,
          pairAddress: null, dexId: "jupiter", url: `https://jup.ag/tokens/${item.id}`,
          priceUsd: pair.priceUsd, marketCap: pair.marketCap, fdv: pair.fdv,
          logo: item.icon || null, ...scorePair(pair),
          jupiter: { isVerified: Boolean(item.isVerified), organicScore: item.organicScore ?? null, holderCount: item.holderCount ?? null, audit: item.audit || null }
        };
      });
      tokens = mapped.filter(item => item.priceUsd > 0 || item.marketCap > 0 || item.metrics.liquidityUsd > 0);
      statuses.jupiterRecent = { ok: true, count: tokens.length, note: "Recent token discovery and market metadata from Jupiter; 5m stats are used when supplied by the API." };
    } catch (error) {
      statuses.jupiterRecent = { ok: false, error: error.message };
    }
  }

  // Keep newly created Pump.fun mints visible even before a DEX pair exists.
  // The browser watchlist refresh will promote them once live market data appears.
  const marketMintSet = new Set(tokens.map(token => token.address));
  const pendingPumpMints = heliusMints
    .filter(item => !marketMintSet.has(item.tokenAddress))
    .map(item => ({
      address: item.tokenAddress,
      name: "New Pump.fun token",
      symbol: "PENDING",
      pairAddress: null,
      dexId: "pump.fun",
      url: `https://pump.fun/coin/${item.tokenAddress}`,
      priceUsd: 0,
      marketCap: 0,
      fdv: 0,
      logo: null,
      score: 0,
      scoreMax: 0,
      scorePercent: 0,
      candidate: false,
      marketAvailable: false,
      discoveredBy: "helius-pump-program",
      discoverySource: "pump.fun",
      discoverySources: ["pump.fun"],
      discoveredAt: new Date().toISOString(),
      metrics: { buyPressure: 0, netBuyPressure: 0, buys5m: 0, sells5m: 0, volume5m: 0, volumeAcceleration: 0, liquidityUsd: 0, change5m: 0, change1h: 0, ageMinutes: 0, uniqueBuyers: null, smartMoneyWallets: null, holderGrowth: null },
      missingMetrics: ["DEX pair not available yet"],
      dataCoverage: "Pump.fun mint detected on-chain; waiting for a tradable market pair."
    }));
  tokens.push(...pendingPumpMints);

  tokens = await enrichWithHelius(tokens, env, statuses);
  tokens.sort((a,b)=>b.scorePercent-a.scorePercent);
  return { tokens, sourceStatus: statuses };
}
async function sendTelegramMessage(env, text) {
  const response = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ chat_id: env.TELEGRAM_CHAT_ID, text, disable_web_page_preview: true })
  });
  const result = await response.json().catch(() => ({}));
  return response.ok && result.ok ? { ok: true } : { ok: false, error: result.description || "Telegram API request failed." };
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname.startsWith("/api/")) {
      try {
        if (url.pathname === "/api/telegram/test" && request.method === "GET") {
          if (!env.TELEGRAM_BOT_TOKEN || !env.TELEGRAM_CHAT_ID) {
            return json({ ok: false, error: "Telegram secrets are not configured." }, 503);
          }
          const cache = caches.default;
          const key = new Request(`${url.origin}/__cache/telegram-test-rate-limit`);
          if (await cache.match(key)) return json({ ok: false, error: "Test message was recently sent. Wait 60 seconds before trying again." }, 429);
          const sent = await sendTelegramMessage(env, "✅ MEME INTEL — Telegram connection test\nBot connection is working. Auto BUY/SELL notifications are ready.");
          if (!sent.ok) return json({ ok: false, error: sent.error }, 502);
          await cache.put(key, new Response("sent", { headers: { "cache-control": "max-age=60" } }));
          return json({ ok: true, message: "Telegram test message sent." });
        }
        if (url.pathname === "/api/telegram/trade" && request.method === "POST") {
          if (!env.TELEGRAM_BOT_TOKEN || !env.TELEGRAM_CHAT_ID) {
            return json({ ok: false, error: "Telegram secrets are not configured." }, 503);
          }
          const ip = request.headers.get("CF-Connecting-IP") || "unknown";
          const body = await request.json();
          const type = body?.type === "BUY" || body?.type === "SELL" ? body.type : null;
          const mint = String(body?.mint || "");
          const symbol = String(body?.symbol || "TOKEN").slice(0, 24);
          const price = Number(body?.price);
          const amount = Number(body?.amount);
          const realized = Number(body?.realized || 0);
          if (!type || !/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(mint) || !(price > 0) || !(amount >= 0)) {
            return json({ ok: false, error: "Invalid trade notification payload." }, 400);
          }
          const rateKey = new Request(`${url.origin}/__cache/telegram-trade-rate/${ip}`);
          if (await caches.default.match(rateKey)) return json({ ok: false, error: "Notification rate limit reached." }, 429);
          const label = type === "BUY" ? "🟢 AUTO BUY" : "🔴 AUTO SELL";
          const lines = [
            label + " — MEME INTEL",
            "Token: " + symbol,
            "Price: $" + price.toPrecision(8),
            "Value: $" + amount.toFixed(2),
            type === "SELL" ? "Realized P&L: $" + realized.toFixed(2) : null,
            "Contract: " + mint,
            "Time: " + new Date().toLocaleString("en-US", { timeZone: "Asia/Jakarta" })
          ].filter(Boolean);
          const sent = await sendTelegramMessage(env, lines.join("\n"));
          if (!sent.ok) return json({ ok: false, error: sent.error }, 502);
          await caches.default.put(rateKey, new Response("sent", { headers: { "cache-control": "max-age=3" } }));
          return json({ ok: true });
        }
        if (url.pathname === "/api/health") {
          return json({ ok: true, app: "Solana Meme Coin Intelligence", version: "0.2.0", providers: ["DexScreener", "GeckoTerminal", "Helius DAS"] });
        }
        if (url.pathname === "/api/diagnostics") {
          const diagnostics = {
            ok: true,
            worker: "online",
            helius: { configured: Boolean(env.HELIUS_API_KEY) },
            providers: {}
          };
          const checks = [
            ["helius", async () => {
              if (!env.HELIUS_API_KEY) throw new Error("HELIUS_API_KEY missing in Worker environment");
              const result = await heliusRpc(env, "getSignaturesForAddress", [PUMP_FUN_PROGRAM_ID, { limit: 5, commitment: "confirmed" }]);
              const signatures = Array.isArray(result) ? result : [];
              const pending = env.PUMP_STATE ? await env.PUMP_STATE.get("pump:pending", "json") : [];
              const samples = Array.isArray(pending) ? pending.slice(0, 12) : signatures.slice(0, 12).map(item => item.signature);
              const inspected = [];
              for (const signature of samples) {
                try {
                  const tx = await heliusRpc(env, "getTransaction", [signature, { encoding: "jsonParsed", commitment: "confirmed", maxSupportedTransactionVersion: 1 }]);
                  const logs = tx?.meta?.logMessages || [];
                  const message = tx?.transaction?.message;
                  const instructions = [...(message?.instructions || []), ...((tx?.meta?.innerInstructions || []).flatMap(group => group.instructions || []))];
                  const pumpInstructions = instructions.filter(instruction => (instruction.programId?.toString?.() || instruction.programId) === PUMP_FUN_PROGRAM_ID);
                  const createLogs = logs.filter(line => /Instruction: Create(?:V2)?/i.test(line));
                  const mints = tx ? collectPumpCreateMints(tx) : [];
                  inspected.push({
                    signature,
                    available: Boolean(tx),
                    failed: Boolean(tx?.meta?.err),
                    createLogs: createLogs.slice(0, 3),
                    pumpInstructionCount: pumpInstructions.length,
                    pumpInstructionTypes: pumpInstructions.map(instruction => instruction.parsed?.type || instruction.data?.slice?.(0, 12) || "unparsed").slice(0, 5),
                    extractedMintCount: mints.length,
                    mintSamples: mints.slice(0, 3),
                    logSamples: logs.filter(line => /Program log: Instruction:|Program data:/i.test(line)).slice(0, 6)
                  });
                  if (createLogs.length || mints.length) break;
                } catch (error) {
                  inspected.push({ signature, error: error.message });
                }
              }
              const createMatch = inspected.find(item => item.createLogs?.length || item.extractedMintCount > 0);
              const transaction = { inspectedCount: inspected.length, createMatch: createMatch || null, samples: inspected.slice(0, 4) };
              return { signatures: signatures.length, pendingSignatures: Array.isArray(pending) ? pending.length : 0, transaction };
            }],
            ["dexScreener", async () => {
              const result = await fetchProviderJson(env, "feed-latestProfiles", "https://api.dexscreener.com/token-profiles/latest/v1", { ttlSeconds: 300 });
              return { items: Array.isArray(result.data) ? result.data.length : 0, cache: result.cache, ...(result.staleError ? { warning: result.staleError } : {}) };
            }],
            ["geckoTerminal", async () => {
              const result = await fetchProviderJson(env, "gecko-solana-new-pools", "https://api.geckoterminal.com/api/v2/networks/solana/new_pools?page=1&include=base_token,quote_token,dex", { ttlSeconds: 300, headers: { accept: "application/json;version=20230203", "user-agent": "MemeIntel/1.0" } });
              return { pools: Array.isArray(result.data?.data) ? result.data.data.length : 0, cache: result.cache, ...(result.staleError ? { warning: result.staleError } : {}) };
            }]
          ];
          await Promise.all(checks.map(async ([name, check]) => {
            try { diagnostics.providers[name] = { ok: true, ...(await check()) }; }
            catch (error) { diagnostics.providers[name] = { ok: false, error: error.message }; }
          }));
          diagnostics.ok = Object.values(diagnostics.providers).some(provider => provider.ok);
          return json(diagnostics, diagnostics.ok ? 200 : 502);
        }
        if (url.pathname === "/api/tokens") {
          // Share one short-lived result across page refreshes to avoid repeatedly
          // hitting DexScreener's discovery endpoints and triggering HTTP 429.
          const cache = caches.default;
          const cacheKey = new Request(`${url.origin}/__cache/api-tokens-v1`);
          const cached = await cache.match(cacheKey);
          if (cached) {
            const headers = new Headers(cached.headers);
            headers.set("x-scanner-cache", "HIT");
            return new Response(cached.body, { status: cached.status, headers });
          }

          const result = await discoverTokens(env);
          const allFailed = Object.values(result.sourceStatus).every(s => !s.ok);
          const payload = {
            ok: !allFailed,
            tokens: result.tokens,
            sourceStatus: result.sourceStatus,
            updatedAt: new Date().toISOString(),
            source: "DexScreener + GeckoTerminal + Helius DAS enrichment",
            note: "Discovery combines recent Pump.fun program transactions via Helius with DexScreener and GeckoTerminal market data. This is not a guaranteed complete mint stream. Unique buyers, smart money and holder growth are not yet verified."
          };
          const response = new Response(JSON.stringify(payload), {
            status: allFailed ? 502 : 200,
            headers: {
              ...JSON_HEADERS,
              "cache-control": "public, max-age=60",
              "x-scanner-cache": "MISS"
            }
          });
          // Cache successful token results only. Never cache an all-provider failure.
          if (!allFailed && result.tokens.length) {
            await cache.put(cacheKey, response.clone());
          }
          return response;
        }
        if (url.pathname.startsWith("/api/watchlist/")) {
          const address = url.pathname.split("/").pop();
          if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(address)) return json({ error: "Invalid Solana mint address" }, 400);
          const cache = caches.default;
          const cacheKey = new Request(`${url.origin}/__cache/watchlist-v2/${address}`);
          const cached = await cache.match(cacheKey);
          if (cached) return new Response(cached.body, { status: cached.status, headers: { ...Object.fromEntries(cached.headers), "x-watchlist-cache": "HIT" } });
          let pairs = [];
          let dexError = null;
          try {
            const data = await getJson(`https://api.dexscreener.com/latest/dex/tokens/${address}`);
            pairs = Array.isArray(data?.pairs) ? data.pairs : [];
          } catch (error) { dexError = error.message; }
          let matching = pairs.filter(pair => pair.chainId === "solana" && (pair.baseToken?.address === address || pair.quoteToken?.address === address));
          if (!matching.length) {
            try {
              const alt = await getJson(`https://api.dexscreener.com/token-pairs/v1/solana/${address}`);
              matching = (Array.isArray(alt) ? alt : []).filter(pair => pair.chainId === "solana" && (pair.baseToken?.address === address || pair.quoteToken?.address === address));
            } catch (error) { dexError = dexError || error.message; }
          }
          if (!matching.length) return json({ ok: false, unavailable: true, error: dexError || "No currently indexed Solana trading pair found." }, 404);
          let best = null;
          for (const pair of matching) {
            const isBase = pair.baseToken.address === address;
            const quotePriceUsd = Number(pair.priceUsd || 0);
            const nativePrice = Number(pair.priceNative || 0);
            const priceUsd = isBase ? quotePriceUsd : (nativePrice > 0 ? quotePriceUsd / nativePrice : 0);
            const txns = isBase ? pair.txns : Object.fromEntries(Object.entries(pair.txns || {}).map(([key,value]) => [key,{ buys:Number(value?.sells||0), sells:Number(value?.buys||0) }]));
            const normalized = { ...pair, baseToken: isBase ? pair.baseToken : pair.quoteToken, priceUsd, txns };
            if (!best || Number(pair.liquidity?.usd||0) > Number(best.liquidity?.usd||0)) best = normalized;
          }
          if (!(Number(best.priceUsd) > 0)) return json({ ok: false, unavailable: true, error: "Pair found but USD price is unavailable." }, 404);
          const token = {
            address, name: best.baseToken.name || "Unknown", symbol: best.baseToken.symbol || "—",
            pairAddress: best.pairAddress, dexId: best.dexId, url: best.url,
            priceUsd: Number(best.priceUsd), marketCap: Number(best.marketCap||best.fdv||0),
            fdv: Number(best.fdv||0), logo: best.info?.imageUrl || null,
            ...scorePair(best)
          };
          const enriched = await enrichWithHelius([token], env, {});
          const response = new Response(JSON.stringify({ ok: true, token: enriched[0], updatedAt: new Date().toISOString() }), {
            headers: { ...JSON_HEADERS, "cache-control": "public, max-age=20", "x-watchlist-cache": "MISS" }
          });
          await cache.put(cacheKey, response.clone());
          return response;
        }
        if (url.pathname.startsWith("/api/token/")) {
          const address = url.pathname.split("/").pop();
          if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(address)) return json({ error: "Invalid Solana mint address" }, 400);

          // Cache successful per-mint pair lookups to reduce DexScreener requests.
          const cache = caches.default;
          const cacheKey = new Request(`${url.origin}/__cache/project-pairs-v1/${address}`);
          const cached = await cache.match(cacheKey);
          if (cached) {
            const headers = new Headers(cached.headers);
            headers.set("x-project-cache", "HIT");
            return new Response(cached.body, { status: cached.status, headers });
          }

          const pairs = await getJson(`https://api.dexscreener.com/token-pairs/v1/solana/${address}`);
          const response = new Response(JSON.stringify({ ok: true, pairs }), {
            headers: { ...JSON_HEADERS, "cache-control": "public, max-age=120", "x-project-cache": "MISS" }
          });
          await cache.put(cacheKey, response.clone());
          return response;
        }
        return json({ error: "API route not found" }, 404);
      } catch (error) {
        return json({ error: error.message || "Unable to load market data" }, 502);
      }
    }
    // Always revalidate the app shell and frontend bundle so mobile Safari
    // cannot keep an older Paper Trading form after a deployment.
    const assetResponse = await env.ASSETS.fetch(request);
    const assetHeaders = new Headers(assetResponse.headers);
    if (url.pathname === "/" || url.pathname.endsWith(".html") || url.pathname.endsWith(".js") || url.pathname.endsWith(".css")) {
      assetHeaders.set("Cache-Control", "no-store, no-cache, must-revalidate, max-age=0");
      assetHeaders.set("Pragma", "no-cache");
      assetHeaders.set("Expires", "0");
    }
    assetHeaders.set("X-App-Version", "paper-risk-2026-12-13");
    return new Response(assetResponse.body, {
      status: assetResponse.status,
      statusText: assetResponse.statusText,
      headers: assetHeaders
    });
  }
};
