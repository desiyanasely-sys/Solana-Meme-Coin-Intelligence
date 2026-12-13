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
    const batch = tokens.filter(token =>
      token?.discoveredBy === "helius-pump-program" ||
      token?.symbol === "PENDING" ||
      token?.name === "New Pump.fun token" ||
      token?.name === "Unknown Pump.fun token"
    ).slice(0, 30);
    if (!batch.length) {
      statuses.helius = { ok: true, configured: true, requested: 0, count: 0, note: "No on-chain placeholder tokens needed metadata fallback." };
      return tokens;
    }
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
        name: token.name && !["Unknown", "New Pump.fun token", "Unknown Pump.fun token"].includes(token.name) ? token.name : (metadata.name || token.name),
        symbol: token.symbol && !["—", "PENDING"].includes(token.symbol) ? token.symbol : (metadata.symbol || token.symbol),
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

function decodeBase58Bytes(value) {
  const alphabet = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
  let number = 0n;
  for (const char of String(value || "")) {
    const digit = alphabet.indexOf(char);
    if (digit < 0) return [];
    number = number * 58n + BigInt(digit);
  }
  const bytes = [];
  while (number > 0n) { bytes.unshift(Number(number & 255n)); number >>= 8n; }
  for (const char of String(value || "")) { if (char !== "1") break; bytes.unshift(0); }
  return bytes;
}
function collectPumpCreateMints(tx) {
  const found = new Map();
  const message = tx.transaction?.message || {};
  const rawKeys = message.accountKeys || [];
  const staticAccountKeys = rawKeys.map(key => typeof key === "string" ? key : (key?.pubkey?.toString?.() || key?.pubkey));
  const loaded = tx.meta?.loadedAddresses || {};
  const accountKeys = [...staticAccountKeys, ...(loaded.writable || []), ...(loaded.readonly || [])];
  const instructions = [
    ...(message.instructions || []),
    ...((tx.meta?.innerInstructions || []).flatMap(group => group.instructions || []))
  ];
  const createDiscriminators = new Set(["24,30,200,40,5,28,7,119", "214,144,76,236,95,139,49,180"]);
  const readBorshString = (bytes, offset) => {
    if (offset + 4 > bytes.length) return null;
    const length = bytes[offset] | (bytes[offset+1] << 8) | (bytes[offset+2] << 16) | (bytes[offset+3] << 24);
    if (length < 0 || length > 10000 || offset + 4 + length > bytes.length) return null;
    try { return new TextDecoder().decode(new Uint8Array(bytes.slice(offset + 4, offset + 4 + length))); }
    catch { return null; }
  };
  for (const instruction of instructions) {
    const programId = instruction?.programId?.toString?.() || instruction?.programId ||
      (Number.isInteger(instruction?.programIdIndex) ? accountKeys[instruction.programIdIndex] : null);
    if (programId !== PUMP_FUN_PROGRAM_ID) continue;
    const data = String(instruction.data || "");
    const bytes = decodeBase58Bytes(data);
    const discriminator = bytes.slice(0, 8).join(",");
    const parsedType = String(instruction.parsed?.type || "");
    if (!createDiscriminators.has(discriminator) && !/^create(?:_v2)?$/i.test(parsedType)) continue;
    const rawMint = Array.isArray(instruction.accounts) ? instruction.accounts[0] : null;
    const mint = typeof rawMint === "number" ? accountKeys[rawMint] :
      (typeof rawMint === "string" ? rawMint : (rawMint?.pubkey?.toString?.() || rawMint?.pubkey));
    if (!mint || !/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(mint)) continue;
    let name = null, symbol = null, uri = null;
    if (bytes.length > 8) {
      name = readBorshString(bytes, 8);
      if (name !== null) {
        const nameLength = 4 + new TextEncoder().encode(name).length;
        symbol = readBorshString(bytes, 8 + nameLength);
        if (symbol !== null) {
          const symbolLength = 4 + new TextEncoder().encode(symbol).length;
          uri = readBorshString(bytes, 8 + nameLength + symbolLength);
        }
      }
    }
    const parsedInfo = instruction.parsed?.info || {};
    found.set(mint, {
      tokenAddress: mint,
      name: parsedInfo.name || name || null,
      symbol: parsedInfo.symbol || symbol || null,
      uri: parsedInfo.uri || uri || null
    });
  }
  // Helius jsonParsed may omit raw Pump instruction fields. Accept a fallback mint
  // only when the Pump program was invoked, execution logs explicitly report Create,
  // and the transaction's post-token balances contain a Pump mint.
  const pumpInvoked = instructions.some(instruction => {
    const programId = instruction?.programId?.toString?.() || instruction?.programId ||
      (Number.isInteger(instruction?.programIdIndex) ? accountKeys[instruction.programIdIndex] : null);
    return programId === PUMP_FUN_PROGRAM_ID;
  });
  const createLogged = (tx.meta?.logMessages || []).some(line =>
    /Program log: Instruction: Create(?:V2)?\\b/i.test(line)
  );
  if (pumpInvoked && createLogged) {
    for (const balance of (tx.meta?.postTokenBalances || [])) {
      const mint = balance?.mint;
      if (typeof mint !== "string" || !mint.endsWith("pump") ||
          !/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(mint)) continue;
      if (!found.has(mint)) found.set(mint, { tokenAddress: mint, name: null, symbol: null, uri: null });
    }
  }
  return [...found.values()];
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
    const headCursor = await env.PUMP_STATE.get("pump:v2:head");
    const pendingStored = await env.PUMP_STATE.get("pump:v2:pending", "json");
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

    const retainedStored = await env.PUMP_STATE.get("pump:v2:retained", "json");
    // Ignore entries created by earlier heuristic scans. Only retain mints
    // explicitly confirmed by the strict Create/CreateV2 parser in this version.
    const retained = new Map((Array.isArray(retainedStored) ? retainedStored : [])
      .filter(item => item?.tokenAddress && item?.createVerifiedAt)
      .map(item => [item.tokenAddress, item]));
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
      // Do not depend on log text: successful Pump.fun transactions may omit decoded Create logs.
      // Raw instruction discriminators are the authoritative Create/CreateV2 signal.
      for (const created of collectPumpCreateMints(tx)) {
        const mint = created.tokenAddress;
        const previous = retained.get(mint);
        retained.set(mint, {
          ...previous,
          ...created,
          tokenAddress: mint,
          chainId: "solana",
          discoveredBy: "helius-pump-program",
          verifiedCreate: true,
          createVerifiedAt: previous?.createVerifiedAt || new Date().toISOString(),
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
      env.PUMP_STATE.put("pump:v2:pending", JSON.stringify(remaining)),
      env.PUMP_STATE.put("pump:v2:retained", JSON.stringify(retainedList)),
      ...(newestCursor && newestCursor !== headCursor ? [env.PUMP_STATE.put("pump:v2:head", newestCursor)] : [])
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
      method: "V2 clean registry; Pump.fun Create/CreateV2 IDL account[0] mint validation"
    };
    return retainedList.slice(0, 300);
  } catch (error) {
    statuses.heliusDiscovery = { ok: false, error: error.message };
    return [];
  }
}
async function fetchPumpCoin(env, mint) {
  const result = await fetchProviderJson(env, 'pump-coin-' + mint, 'https://frontend-api-v3.pump.fun/coins-v2/' + mint, { ttlSeconds: 60, timeoutMs: 9000 });
  return result.data;
}

async function discoverTokens(env) {
  const statuses = {};
  let feedTokens = [];
  let feedError = null;
  const feedUrls = [
    { label: "latest", url: "https://frontend-api-v3.pump.fun/coins/latest" },
    { label: "active-bonding", url: "https://frontend-api-v3.pump.fun/coins?offset=0&limit=50&sort=created_timestamp&order=DESC&includeNsfw=false&complete=false" },
    { label: "graduated", url: "https://frontend-api-v3.pump.fun/coins?offset=0&limit=50&sort=created_timestamp&order=DESC&includeNsfw=false&complete=true" }
  ];
  try {
    let rows = [];
    const feedResults = [];
    let lastFeedError = null;
    for (let i = 0; i < feedUrls.length; i++) {
      try {
        const feed = feedUrls[i];
        const candidate = await fetchProviderJson(env, "pump-lifecycle-v2-" + feed.label, feed.url, {
          ttlSeconds: 30,
          timeoutMs: 12000,
          headers: { accept: "application/json", "user-agent": "Mozilla/5.0 (compatible; MemeIntel/1.0)", referer: "https://pump.fun/", origin: "https://pump.fun" }
        });
        const payload = candidate.data;
        const candidateRows = Array.isArray(payload) ? payload : (Array.isArray(payload?.coins) ? payload.coins : (Array.isArray(payload?.data) ? payload.data : []));
        feedResults.push({ label: feed.label, count: candidateRows.length, cache: candidate.cache });
        rows.push(...candidateRows.map(coin => ({ ...coin, __feedLabel: feed.label })));
      } catch (error) {
        lastFeedError = error.message;
        feedResults.push({ label: feedUrls[i].label, count: 0, error: error.message });
      }
    }
    const dedupedRows = new Map();
    for (const coin of rows) {
      const mint = coin.mint || coin.address || coin.tokenAddress;
      if (!mint) continue;
      const previous = dedupedRows.get(mint);
      dedupedRows.set(mint, previous ? { ...previous, ...coin, complete: Boolean(previous.complete || coin.complete || coin.__feedLabel === "graduated") } : { ...coin, complete: Boolean(coin.complete || coin.__feedLabel === "graduated") });
    }
    rows = [...dedupedRows.values()];
    if (!rows.length) throw new Error(lastFeedError || "Pump.fun latest, bonding and graduated feeds returned zero coins");
    feedTokens = rows.map(coin => {
      const address = coin.mint || coin.address || coin.tokenAddress;
      if (!address || !/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(address)) return null;
      const createdRaw = Number(coin.created_timestamp || coin.createdAt || 0);
      const createdMs = createdRaw ? (createdRaw < 1e12 ? createdRaw * 1000 : createdRaw) : null;
      const marketCap = Number(coin.usd_market_cap || coin.market_cap || coin.marketCap || 0);
      const priceUsd = Number(coin.usd_price || coin.price_usd || coin.priceUsd || 0);
      const bondingCurve = coin.bonding_curve || coin.bondingCurve || null;
      const pumpSwapPool = coin.pump_swap_pool || coin.pumpSwapPool || null;
      return { address, name: coin.name || 'Unknown Pump.fun token', symbol: coin.symbol || '—', pairAddress: pumpSwapPool, dexId: 'pump.fun', url: 'https://pump.fun/coin/' + address, priceUsd, marketCap, fdv: marketCap, logo: coin.image_uri || coin.imageUri || null, score: 0, scoreMax: 0, scorePercent: 0, candidate: false, marketAvailable: priceUsd > 0, complete: Boolean(coin.complete), bondingCurve, pumpSwapPool, creator: coin.creator || null, createdAt: createdMs ? new Date(createdMs).toISOString() : null, discoveredBy: 'pump-fun-latest-coins-api', discoverySource: 'pump.fun', discoverySources: ['pump.fun'], metrics: { buyPressure: 0, netBuyPressure: 0, buys5m: 0, sells5m: 0, volume5m: 0, volumeAcceleration: 0, liquidityUsd: 0, change5m: 0, change1h: 0, ageMinutes: createdMs ? Math.max(0, Math.round((Date.now()-createdMs)/60000)) : null, uniqueBuyers: null, smartMoneyWallets: null, holderGrowth: null }, missingMetrics: ['5-minute buy/sell flow', 'Liquidity and volume metrics', 'Unique buyer growth', 'Smart money wallet tracking', 'Holder growth'], dataCoverage: 'Latest coins feed from Pump.fun. Market-flow metrics are not provided by this feed.' };
    }).filter(Boolean);
    statuses.pumpFunFeed = { ok: true, count: feedTokens.length, feeds: feedResults };
  } catch (error) {
    feedError = error.message;
    statuses.pumpFunFeed = { ok: false, count: 0, error: feedError };
  }

  // Always merge the independent on-chain discovery registry so a temporary
  // Pump.fun feed outage cannot leave the scanner blank.
  let heliusMints = [];
  // Always run the independent Helius on-chain discovery, even when the
  // Pump.fun latest/bonding/graduated feeds return tokens. Merge both sources
  // by mint so feed results never suppress newly observed on-chain launches.
  try { heliusMints = await discoverPumpMints(env, statuses); }
  catch (error) { statuses.heliusDiscovery = { ok: false, error: error.message }; }
  const mintMap = new Map(feedTokens.map(token => [token.address, token]));
  for (const item of heliusMints) {
    const mint = item.tokenAddress;
    if (!mint || mintMap.has(mint)) continue;
    try {
      const coin = await fetchPumpCoin(env, mint);
      const createdRaw = Number(coin.created_timestamp || 0);
      const createdMs = createdRaw ? (createdRaw < 1e12 ? createdRaw * 1000 : createdRaw) : null;
      const marketCap = Number(coin.usd_market_cap || coin.usdMarketCap || 0);
      const priceUsd = Number(coin.usd_price || coin.price_usd || coin.priceUsd || 0);
      mintMap.set(mint, { address: mint, name: coin.name || item.name || 'New Pump.fun token', symbol: coin.symbol || item.symbol || 'PENDING', pairAddress: coin.pump_swap_pool || null, dexId: 'pump.fun', url: 'https://pump.fun/coin/' + mint, priceUsd, marketCap, fdv: marketCap, logo: coin.image_uri || null, metadataUri: item.uri || null, score: 0, scoreMax: 0, scorePercent: 0, candidate: false, marketAvailable: priceUsd > 0, complete: Boolean(coin.complete), bondingCurve: coin.bonding_curve || null, pumpSwapPool: coin.pump_swap_pool || null, creator: coin.creator || null, createdAt: createdMs ? new Date(createdMs).toISOString() : item.firstSeenAt || null, discoveredBy: 'helius-pump-program', discoverySource: 'pump.fun', discoverySources: ['pump.fun'], metrics: { buyPressure: 0, netBuyPressure: 0, buys5m: 0, sells5m: 0, volume5m: 0, volumeAcceleration: 0, liquidityUsd: 0, change5m: 0, change1h: 0, ageMinutes: createdMs ? Math.max(0, Math.round((Date.now()-createdMs)/60000)) : null, uniqueBuyers: null, smartMoneyWallets: null, holderGrowth: null }, missingMetrics: ['5-minute buy/sell flow and liquidity metrics unavailable'], dataCoverage: 'Verified Pump.fun Create instruction; metadata read from transaction and Pump.fun.' });
    } catch (error) {
      mintMap.set(mint, { address: mint, name: item.name || 'New Pump.fun token', symbol: item.symbol || 'PENDING', pairAddress: null, dexId: 'pump.fun', url: 'https://pump.fun/coin/' + mint, priceUsd: 0, marketCap: 0, fdv: 0, logo: null, metadataUri: item.uri || null, score: 0, scoreMax: 0, scorePercent: 0, candidate: false, marketAvailable: false, complete: false, bondingCurve: null, pumpSwapPool: null, creator: null, createdAt: item.firstSeenAt || null, discoveredBy: 'helius-pump-program', discoverySource: 'pump.fun', discoverySources: ['pump.fun'], metrics: { buyPressure: 0, netBuyPressure: 0, buys5m: 0, sells5m: 0, volume5m: 0, volumeAcceleration: 0, liquidityUsd: 0, change5m: 0, change1h: 0, ageMinutes: null, uniqueBuyers: null, smartMoneyWallets: null, holderGrowth: null }, missingMetrics: ['Pump.fun market metrics temporarily unavailable'], dataCoverage: error.message });
    }
  }
  const tokens = [...mintMap.values()].sort((a,b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0)).slice(0, 100);
  const enrichedTokens = await enrichWithHelius(tokens, env, statuses);
  statuses.pumpFun = { ok: enrichedTokens.length > 0, count: enrichedTokens.length, latestFeedCount: feedTokens.length, onChainRetainedCount: heliusMints.length, feedError };
  return { tokens: enrichedTokens, sourceStatus: statuses };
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
          return json({ ok: true, app: "Solana Meme Coin Intelligence", version: "0.3.0", providers: ["Pump.fun", "Helius"] });
        }
        if (url.pathname === "/api/diagnostics") {
          const diagnostics = {
            ok: true,
            worker: "online",
            helius: { configured: Boolean(env.HELIUS_API_KEY) },
            providers: {}
          };
          const probes = [
            ["latest", "https://frontend-api-v3.pump.fun/coins/latest"],
            ["bonding", "https://frontend-api-v3.pump.fun/coins?offset=0&limit=5&sort=created_timestamp&order=DESC&includeNsfw=false&complete=false"],
            ["graduated", "https://frontend-api-v3.pump.fun/coins?offset=0&limit=5&sort=created_timestamp&order=DESC&includeNsfw=false&complete=true"],
            ["mintMetadataExample", null]
          ];
          await Promise.all(probes.filter(([, endpoint]) => endpoint).map(async ([name, endpoint]) => {
            try {
              const result = await fetchProviderJson(env, "pump-diag-" + name, endpoint, {
                ttlSeconds: 15,
                timeoutMs: 10000,
                headers: { accept: "application/json", "user-agent": "Mozilla/5.0 (compatible; MemeIntel/1.0)", referer: "https://pump.fun/", origin: "https://pump.fun" }
              });
              const payload = result.data;
              const rows = Array.isArray(payload) ? payload : (Array.isArray(payload?.coins) ? payload.coins : (Array.isArray(payload?.data) ? payload.data : []));
              diagnostics.providers[name] = {
                ok: rows.length > 0,
                httpData: true,
                count: rows.length,
                cache: result.cache,
                sample: rows.slice(0, 2).map(coin => ({
                  mint: coin.mint || coin.address || null,
                  name: coin.name || null,
                  symbol: coin.symbol || null,
                  complete: coin.complete ?? null,
                  bonding_curve: coin.bonding_curve || null,
                  pump_swap_pool: coin.pump_swap_pool || null
                }))
              };
            } catch (error) {
              diagnostics.providers[name] = { ok: false, error: error.message };
            }
          }));
          if (env.HELIUS_API_KEY) {
            try {
              const signatures = await heliusRpc(env, "getSignaturesForAddress", [
                PUMP_FUN_PROGRAM_ID, { limit: 30, commitment: "confirmed" }
              ]);
              const sampleSignatures = (Array.isArray(signatures) ? signatures : []).filter(item => !item.err && item.signature).slice(0, 20);
              diagnostics.helius.recentSignatures = sampleSignatures.length;
              diagnostics.helius.transactionSamples = [];
              for (const item of sampleSignatures) {
                try {
                  const tx = await heliusRpc(env, "getTransaction", [item.signature, {
                    encoding: "jsonParsed", commitment: "confirmed", maxSupportedTransactionVersion: 1
                  }]);
                  const message = tx?.transaction?.message || {};
                  const accountKeys = [
                    ...(message.accountKeys || []),
                    ...(tx?.meta?.loadedAddresses?.writable || []),
                    ...(tx?.meta?.loadedAddresses?.readonly || [])
                  ].map(key => typeof key === "string" ? key : (key?.pubkey?.toString?.() || key?.pubkey));
                  const instructions = [...(message.instructions || []), ...((tx?.meta?.innerInstructions || []).flatMap(group => group.instructions || []))];
                  const pumpInstructions = instructions.filter(instruction => {
                    const programId = Number.isInteger(instruction?.programIdIndex) ? accountKeys[instruction.programIdIndex] : (instruction?.programId || null);
                    return programId === PUMP_FUN_PROGRAM_ID;
                  });
                  const createInstructions = pumpInstructions.filter(instruction => {
                    const discriminator = decodeBase58Bytes(instruction?.data || "").slice(0, 8).join(",");
                    return ["24,30,200,40,5,28,7,119", "214,144,76,236,95,139,49,180"].includes(discriminator);
                  });
                  diagnostics.helius.transactionSamples.push({
                    signature: item.signature,
                    error: tx?.meta?.err || null,
                    createInstructionCount: createInstructions.length,
                    pumpProgramInstructionCount: pumpInstructions.length,
                    pumpProgramInstructions: pumpInstructions.slice(0, 4).map(instruction => ({ dataPrefix: String(instruction?.data || "").slice(0, 16), accountIndexes: instruction?.accounts || [] })),
                    createInstructions: createInstructions.slice(0, 2).map(instruction => ({
                      parsedType: instruction?.parsed?.type || null,
                      programId: instruction?.programId || null,
                      dataPrefix: String(instruction?.data || "").slice(0, 16),
                      account0: Array.isArray(instruction?.accounts) && Number.isInteger(instruction.accounts[0]) ? accountKeys[instruction.accounts[0]] : null,
                      accountCount: instruction?.accounts?.length || 0
                    })),
                    postTokenMints: (tx?.meta?.postTokenBalances || []).map(balance => balance.mint).slice(0, 12),
                    pumpMintCandidates: (tx?.meta?.postTokenBalances || []).map(balance => balance.mint).filter(mint => typeof mint === "string" && mint.endsWith("pump")).slice(0, 12),
                    logSamples: (tx?.meta?.logMessages || []).filter(line => /Instruction: (Create|CreateV2|Migrate|MigrateToAmm)/i.test(line)).slice(0, 8)
                  });
                } catch (error) {
                  diagnostics.helius.transactionSamples.push({ signature: item.signature, error: error.message });
                }
              }
            } catch (error) {
              diagnostics.helius.transactionProbeError = error.message;
            }
          }
          const retained = env.PUMP_STATE ? await env.PUMP_STATE.get("pump:v2:retained", "json").catch(() => []) : [];
          diagnostics.helius.retainedMintCount = Array.isArray(retained) ? retained.length : 0;
          diagnostics.helius.retainedMintSample = Array.isArray(retained) ? retained.slice(0, 5).map(item => ({
            mint: item.tokenAddress,
            firstSeenAt: item.firstSeenAt,
            signature: item.signature
          })) : [];
          diagnostics.ok = Object.values(diagnostics.providers).some(provider => provider.ok);
          return json(diagnostics, 200);
        }
        if (url.pathname === "/api/tokens") {
          // Share one short-lived result across page refreshes to avoid repeatedly
          // hitting DexScreener's discovery endpoints and triggering HTTP 429.
          const cache = caches.default;
          const cacheKey = new Request(`${url.origin}/__cache/api-tokens-pump-v2`);
          const cached = await cache.match(cacheKey);
          if (cached) {
            const headers = new Headers(cached.headers);
            headers.set("x-scanner-cache", "HIT");
            return new Response(cached.body, { status: cached.status, headers });
          }

          const result = await discoverTokens(env);
          const allFailed = !result.sourceStatus.pumpFun?.ok;
          const payload = {
            ok: !allFailed,
            tokens: result.tokens,
            sourceStatus: result.sourceStatus,
            updatedAt: new Date().toISOString(),
            source: "Pump.fun latest coins API",
            note: "Pump.fun latest coin feed sorted by creation time. Market-flow, liquidity and wallet-intelligence metrics are not provided by this feed and are not fabricated."
          };
          const response = new Response(JSON.stringify(payload), {
            status: allFailed ? 502 : 200,
            headers: {
              ...JSON_HEADERS,
              "cache-control": "public, max-age=20",
              "x-scanner-cache": "MISS"
            }
          });
          // Cache successful token results only. Never cache an all-provider failure.
          if (!allFailed) {
            await cache.put(cacheKey, response.clone());
          }
          return response;
        }
        if (url.pathname.startsWith("/api/watchlist/") || url.pathname.startsWith("/api/token/")) {
          const address = url.pathname.split("/").pop();
          if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(address)) return json({ error: "Invalid Solana mint address" }, 400);
          const coin = await fetchPumpCoin(env, address);
          return json({ ok: true, token: { address, name: coin.name || "Unknown", symbol: coin.symbol || "—", logo: coin.image_uri || null, priceUsd: Number(coin.usd_price || coin.price_usd || coin.priceUsd || 0), marketCap: Number(coin.usd_market_cap || coin.usdMarketCap || 0), complete: Boolean(coin.complete), bondingCurve: coin.bonding_curve || null, pumpSwapPool: coin.pump_swap_pool || null, creator: coin.creator || null, createdAt: coin.created_timestamp || null, discoverySource: "pump.fun", discoverySources: ["pump.fun"], marketAvailable: Boolean(coin.usd_price || coin.price_usd || coin.priceUsd), metrics: { buyPressure: 0, netBuyPressure: 0, buys5m: 0, sells5m: 0, volume5m: 0, volumeAcceleration: 0, liquidityUsd: 0, change5m: 0, change1h: 0, ageMinutes: null } }, coin, updatedAt: new Date().toISOString() });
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
