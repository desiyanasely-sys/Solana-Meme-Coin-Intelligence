const $ = (id) => document.getElementById(id);
const STORE_KEY = "smci-paper-account-v1";
const STARTING_BALANCE = 10000;
const SUPABASE_URL = "https://kkyvjpxvugtbpfozejby.supabase.co";
const SUPABASE_PUBLISHABLE_KEY = "sb_publishable_mxxpcrNBkgiL55lzslkEAA_xKviRfYg";
const authClient = window.supabase?.createClient(SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY);
let authUser = null;
let cloudSyncTimer = null;
let cloudSyncInProgress = false;
let tokens = [];
let activeScannerSource = "pump.fun";
let lastTokensUpdatedAt = null;
let tokenDataIsStale = false;
let account = loadAccount();

function loadAccount() {
  try {
    const saved = JSON.parse(localStorage.getItem(STORE_KEY));
    if (saved && Array.isArray(saved.positions) && Array.isArray(saved.trades)) {
      saved.autoConfig ||= { amount: 25, maxPositions: 3, maxDaily: 5 };
      saved.autoState ||= { enabled: false, lastScanAt: null, lastMessage: "Engine is OFF." };
      saved.watchlist ||= [];
      return saved;
    }
  } catch {}
  return { initialBalance: STARTING_BALANCE, cash: STARTING_BALANCE, positions: [], trades: [], watchlist: [], settings: { fee: 0.5, slippage: 1 }, autoConfig: { amount: 25, maxPositions: 3, maxDaily: 5 }, autoState: { enabled: false, lastScanAt: null, lastMessage: "Engine is OFF." } };
}
function saveAccount() {
  localStorage.setItem(STORE_KEY, JSON.stringify(account));
  if (authUser && authClient) {
    clearTimeout(cloudSyncTimer);
    cloudSyncTimer = setTimeout(syncAccountToCloud, 900);
  }
}
async function syncAccountToCloud() {
  if (!authUser || !authClient || cloudSyncInProgress) return;
  cloudSyncInProgress = true;
  try {
    const payload = { user_id: authUser.id, account_state: account, updated_at: new Date().toISOString() };
    const { error } = await authClient.from("paper_account_snapshots").upsert(payload, { onConflict: "user_id" });
    if (error) throw error;
    setAuthMessage("Cloud sync active · last saved " + new Date().toLocaleTimeString());
  } catch (error) {
    setAuthMessage("Cloud sync failed: " + error.message);
  } finally { cloudSyncInProgress = false; }
}
async function loadAccountFromCloud(user) {
  if (!authClient || !user) return;
  setAuthMessage("Loading your cloud trading data…");
  try {
    const { data, error } = await authClient.from("paper_account_snapshots").select("account_state").eq("user_id", user.id).maybeSingle();
    if (error) throw error;
    if (data?.account_state && Array.isArray(data.account_state.positions) && Array.isArray(data.account_state.trades)) {
      account = data.account_state;
      account.autoConfig ||= { amount: 25, maxPositions: 3, maxDaily: 5 };
      account.autoState ||= { enabled: false, lastScanAt: null, lastMessage: "Engine is OFF." };
      account.watchlist ||= [];
      renderPersistentWatchlist();
      localStorage.setItem(STORE_KEY, JSON.stringify(account));
      renderDashboard(); renderPaper(); renderJournal(); renderSettings(); renderAutoEngine();
      setAuthMessage("Cloud sync active · your saved trading data has been loaded.");
    } else {
      await syncAccountToCloud();
      setAuthMessage("Cloud backup created from this browser's existing paper trading data.");
    }
  } catch (error) { setAuthMessage("Cloud sync error: " + error.message); }
}
function setAuthMessage(message) {
  const el = $("auth-message");
  if (el) el.textContent = message;
  const status = $("account-auth-status");
  if (status) status.textContent = authUser ? "Signed in as " + authUser.email + " · " + message : message;
}
function renderAuthState() {
  const signedIn = !!authUser;
  if ($("account-auth-form")) $("account-auth-form").hidden = signedIn;
  if ($("account-auth-user")) $("account-auth-user").hidden = !signedIn;
  if ($("auth-user-email")) $("auth-user-email").textContent = authUser?.email || "";
  if ($("account-auth-status")) $("account-auth-status").textContent = signedIn ? "Signed in as " + authUser.email + " · Cloud sync enabled." : "Not signed in. Your data is currently saved only in this browser.";
}
async function initAuth() {
  if (!authClient) { setAuthMessage("Supabase client could not load. Local browser storage remains active."); return; }
  const { data } = await authClient.auth.getSession();
  authUser = data.session?.user || null;
  renderAuthState();
  if (authUser) await loadAccountFromCloud(authUser);
  authClient.auth.onAuthStateChange((event, session) => {
    const nextUser = session?.user || null;
    const changed = nextUser?.id !== authUser?.id;
    authUser = nextUser;
    renderAuthState();
    if (changed && authUser) setTimeout(() => loadAccountFromCloud(authUser), 0);
    if (!authUser) setAuthMessage("Signed out. Changes will remain on this browser until you sign in again.");
  });
}
$("auth-sign-in")?.addEventListener("click", async () => {
  const email = $("auth-email").value.trim(), password = $("auth-password").value;
  if (!email || !password) return setAuthMessage("Enter your email and password.");
  const { error } = await authClient.auth.signInWithPassword({ email, password });
  setAuthMessage(error ? error.message : "Signed in. Loading cloud data…");
});
$("auth-sign-up")?.addEventListener("click", async () => {
  const email = $("auth-email").value.trim(), password = $("auth-password").value;
  if (!email || password.length < 8) return setAuthMessage("Enter a valid email and a password with at least 8 characters.");
  const { data, error } = await authClient.auth.signUp({ email, password });
  if (error) return setAuthMessage(error.message);
  setAuthMessage(data.session ? "Account created. Cloud sync is being enabled…" : "Account created. Check your email to confirm the address, then sign in.");
});
$("auth-resend-confirmation")?.addEventListener("click", async () => {
  if (!authClient) return setAuthMessage("Supabase client could not load.");
  const email = $("auth-email").value.trim();
  if (!email) return setAuthMessage("Enter the email address used when creating your account.");
  const button = $("auth-resend-confirmation");
  button.disabled = true;
  setAuthMessage("Requesting a new confirmation email…");
  const { error } = await authClient.auth.resend({
    type: "signup",
    email,
    options: { emailRedirectTo: window.location.origin }
  });
  if (error) {
    setAuthMessage("Could not resend confirmation: " + error.message + ". Do not keep retrying; wait for the email limit to reset.");
    button.disabled = false;
    return;
  }
  setAuthMessage("Confirmation email requested. Check Inbox and Spam. If it does not arrive, wait before requesting another.");
  let remaining = 60;
  button.textContent = "Try again in " + remaining + "s";
  const timer = setInterval(() => {
    remaining -= 1;
    if (remaining <= 0) {
      clearInterval(timer);
      button.disabled = false;
      button.textContent = "Resend confirmation email";
    } else button.textContent = "Try again in " + remaining + "s";
  }, 1000);
});
$("auth-sign-out")?.addEventListener("click", async () => {
  const { error } = await authClient.auth.signOut();
  setAuthMessage(error ? error.message : "Signed out.");
});
function money(n) { return new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", maximumFractionDigits: n < 1 ? 6 : 2 }).format(Number(n || 0)); }
function compact(n) { return Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 2 }).format(Number(n || 0)); }
function pct(n) { return `${Number(n || 0).toFixed(1)}%`; }
function shortAddress(a) { return a ? `${a.slice(0,5)}…${a.slice(-5)}` : "—"; }
function notify(message) { const el = $("toast"); el.textContent = message; el.classList.add("show"); setTimeout(() => el.classList.remove("show"), 2600); }
function esc(s) { return String(s ?? "").replace(/[&<>"']/g, c => ({ "&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;" }[c])); }
function nav(page) {
  document.querySelectorAll(".page").forEach(el => el.classList.toggle("active", el.id === `page-${page}`));
  document.querySelectorAll(".nav-item").forEach(el => el.classList.toggle("active", el.dataset.page === page));
  const titles = { dashboard:"Dashboard", scanner:"Early Scanner", project:"Project Details", signals:"Early Signal Intelligence", paper:"Paper Trading", journal:"Trading Journal", risk:"Token Risk Analysis", settings:"Settings", account:"Account / Login" };
  $("page-title").textContent = titles[page] || "Dashboard";
  if (page === "signals") renderEarlySignals();
  if (page === "risk") renderTokenRisk();
  if (page === "paper") { renderPaper(); renderAutoEngine(); }
  if (page === "journal") renderJournal();
  if (page === "settings") renderSettings();
}
const menuToggle = $("menu-toggle");
const pageMenu = $("page-menu");
function closePageMenu() {
  if (!menuToggle || !pageMenu) return;
  pageMenu.hidden = true;
  menuToggle.setAttribute("aria-expanded", "false");
  menuToggle.classList.remove("is-open");
}
menuToggle?.addEventListener("click", () => {
  const opening = pageMenu.hidden;
  pageMenu.hidden = !opening;
  menuToggle.setAttribute("aria-expanded", String(opening));
  menuToggle.classList.toggle("is-open", opening);
});
document.addEventListener("keydown", event => { if (event.key === "Escape") closePageMenu(); });
document.querySelectorAll("[data-page]").forEach(el => el.addEventListener("click", e => { e.preventDefault(); nav(el.dataset.page); closePageMenu(); }));
document.querySelectorAll("[data-goto]").forEach(el => el.addEventListener("click", () => nav(el.dataset.goto)));

async function refreshPositionMarks() {
  for (const pos of account.positions) {
    const listed = tokens.find(t => t.address === pos.mint);
    if (listed?.priceUsd > 0) { pos.lastPrice = listed.priceUsd; continue; }
    try {
      const response = await fetch(`/api/token/${encodeURIComponent(pos.mint)}`);
      if (!response.ok) continue;
      const data = await response.json();
      const best = (data.pairs || []).filter(p => Number(p.priceUsd) > 0).sort((a,b) => Number(b.liquidity?.usd || 0) - Number(a.liquidity?.usd || 0))[0];
      if (best) pos.lastPrice = Number(best.priceUsd);
    } catch {}
  }
  for (const pos of account.positions) {
    pos.takeProfitPct = 100; pos.stopLossPct = 80;
    if (typeof pos.tp1Hit !== 'boolean') pos.tp1Hit = false;
  }
  saveAccount();
  for (const pos of [...account.positions]) {
    const price = positionValue(pos);
    if (!(pos.avgPrice > 0) || !(price > 0)) continue;
    if (!pos.tp1Hit && price <= pos.avgPrice * 0.20) { closePosition(pos.mint, 100, 'stop loss -80%'); continue; }
    if (!pos.tp1Hit && price >= pos.avgPrice * 2) {
      closePosition(pos.mint, 50, 'TP1 +100% (50%)');
      const remaining = account.positions.find(p => p.mint === pos.mint);
      if (remaining) {
        remaining.tp1Hit = true; remaining.stopLossPct = 0; remaining.breakEvenStop = remaining.avgPrice;
        saveAccount(); renderPaper();
        notify(`TP1 reached: ${remaining.symbol} · 50% closed · remaining protected at break-even`);
      }
      continue;
    }
    if (pos.tp1Hit && price >= pos.avgPrice * 4) { closePosition(pos.mint, 100, 'TP2 +300%'); continue; }
    if (pos.tp1Hit && price <= Number(pos.breakEvenStop || pos.avgPrice)) closePosition(pos.mint, 100, 'break-even stop after TP1');
  }
}
function mergeDiscoveredTokensIntoWatchlist(discovered) {
  account.watchlist ||= [];
  const now = new Date().toISOString();
  const byMint = new Map(account.watchlist.map(item => [item.address, item]));
  for (const token of discovered) {
    const previous = byMint.get(token.address);
    const mergedSources = [...new Set([...(previous?.discoverySources || (previous?.discoverySource ? [previous.discoverySource] : [])), ...(token.discoverySources || (token.discoverySource ? [token.discoverySource] : []))])];
    byMint.set(token.address, { ...(previous || {}), ...token, discoverySources: mergedSources, discoverySource: token.discoverySource || previous?.discoverySource || mergedSources[0] || "dexscreener", firstSeenAt: previous?.firstSeenAt || token.firstSeenAt || now, lastSeenAt: now, lastMarketUpdateAt: token.marketAvailable === false ? (previous?.lastMarketUpdateAt || null) : now, marketAvailable: token.marketAvailable !== false });
  }
  account.watchlist = [...byMint.values()].sort((a,b) => new Date(b.lastSeenAt || 0) - new Date(a.lastSeenAt || 0)).slice(0,300);
  saveAccount();
}
async function refreshPersistentWatchlist() {
  account.watchlist ||= [];
  const watched = account.watchlist.slice(0,150);
  for (let i = 0; i < watched.length; i += 5) {
    await Promise.all(watched.slice(i, i + 5).map(async item => {
      try {
        const response = await fetch(`/api/watchlist/${encodeURIComponent(item.address)}`, { cache: "no-store" });
        if (!response.ok) {
          const failure = await response.json().catch(() => ({}));
          item.marketAvailable = false;
          item.lastRefreshError = failure.error || (response.status === 404 ? "No indexed market pair" : `Market refresh HTTP ${response.status}`);
          item.lastRefreshAttemptAt = new Date().toISOString();
          return;
        }
        const data = await response.json();
        if (!data?.token?.priceUsd || !(data.token.priceUsd > 0)) {
          item.marketAvailable = false;
          item.lastRefreshError = data?.error || "USD price unavailable";
          item.lastRefreshAttemptAt = new Date().toISOString();
          return;
        }
        const index = account.watchlist.findIndex(x => x.address === item.address);
        if (index >= 0) account.watchlist[index] = { ...item, ...data.token, firstSeenAt: item.firstSeenAt, lastSeenAt: item.lastSeenAt, lastMarketUpdateAt: data.updatedAt, marketAvailable: true };
      } catch (error) {
        item.marketAvailable = false;
        item.lastRefreshError = error?.message || "Network refresh failed";
        item.lastRefreshAttemptAt = new Date().toISOString();
      }
    }));
  }
  saveAccount();
  renderPersistentWatchlist();
}
async function loadTokens() {
  $("connection-label").textContent = "Loading live market data";
  $("scanner-tokens").innerHTML = '<tr><td colspan="8" class="empty">Loading scanner…</td></tr>';
  try {
    const response = await fetch("/api/tokens", { cache: "no-store" });
    let data;
    try { data = await response.json(); }
    catch { throw new Error(`Scanner API returned invalid JSON (HTTP ${response.status})`); }

    // Keep usable results visible even when the provider reports a partial failure.
    tokens = Array.isArray(data.tokens) ? data.tokens : [];
    renderScannerSourceTabs();
    mergeDiscoveredTokensIntoWatchlist(tokens);
    await refreshPersistentWatchlist();
    lastTokensUpdatedAt = data.updatedAt || new Date().toISOString();
    tokenDataIsStale = false;
    const signalStatus = $("signal-data-status");
    if (signalStatus) { signalStatus.hidden = true; signalStatus.textContent = ""; }
    if (tokens.length) {
      $("connection-label").textContent = response.ok ? "Market data connected" : "Market data partial";
      $("nav-count").textContent = tokens.length;
      renderTokenTables();
      await refreshPositionMarks();
      renderDashboard();
      renderPaper();
      if (response.ok && !tokenDataIsStale) await runAutoTradingScan();
      if (!response.ok) notify("Showing available tokens; some data feeds failed");
      return;
    }

    const failedSources = Object.entries(data.sourceStatus || {})
      .filter(([, status]) => !status.ok || (Number(status.count) === 0))
      .map(([name, status]) => `${name}: ${status.error || (status.count === 0 ? "no tokens returned" : "failed")}`);
    const detail = failedSources.length ? failedSources.join(" · ") : (data.error || `HTTP ${response.status}`);
    throw new Error(detail || "No tokens returned by market data provider");
  } catch (error) {
    tokenDataIsStale = tokens.length > 0;
    const signalStatus = $("signal-data-status");
    if (signalStatus && tokenDataIsStale) {
      const time = lastTokensUpdatedAt ? new Date(lastTokensUpdatedAt).toLocaleString() : "waktu tidak diketahui";
      signalStatus.hidden = false;
      signalStatus.textContent = `DATA SINYAL LAMA — refresh market gagal. Menampilkan snapshot terakhir (${time}). Jangan anggap ini sinyal live.`;
    }
    $("connection-label").textContent = "Market data unavailable";
    const message = error?.name === "TypeError"
      ? "Network request failed. Check connection and retry."
      : (error.message || "Unknown scanner error");
    $("scanner-tokens").innerHTML = `<tr><td colspan="9" class="empty">${esc(message)} · Retry refresh.</td></tr>`;
    notify("Could not refresh market data");
  }
}
function renderPersistentWatchlist() {
  const rows = $("watchlist-rows");
  if (!rows) return;
  const list = account.watchlist || [];
  const available = list.filter(item => item.marketAvailable !== false && Number(item.priceUsd) > 0);
  const unavailable = list.length - available.length;
  $("watchlist-count").textContent = list.length;
  const lastUpdated = available.map(item => item.lastMarketUpdateAt).filter(Boolean).sort().pop();
  $("watchlist-summary").textContent = `${available.length} actively monitored · ${unavailable} temporarily unavailable · newest discoveries retained (up to 300)${lastUpdated ? " · Last market update: " + new Date(lastUpdated).toLocaleTimeString() : ""}`;
  rows.innerHTML = list.slice(0,100).map(token => {
    const m = token.metrics || {};
    const status = token.marketAvailable === false
      ? `<span class="tag watch" title="${esc(token.lastRefreshError || "Market data unavailable")}">UNAVAILABLE · ${esc((token.lastRefreshError || "No market data").slice(0,48))}</span>`
      : token.candidate
        ? '<span class="tag">EARLY CANDIDATE</span>'
        : '<span class="tag watch">WATCHING</span>';
    return `<tr>
      <td><b>${esc(token.symbol || token.name || "TOKEN")}</b><small class="token-sub">${shortAddress(token.address)}</small></td>
      <td>${money(token.priceUsd || 0)}</td>
      <td>${Number(m.buyPressure || 0).toFixed(1)}%</td>
      <td>${money(m.liquidityUsd || 0)}</td>
      <td>${Number(token.scorePercent || 0)}%</td>
      <td>${status}</td>
    </tr>`;
  }).join("") || '<tr><td colspan="6" class="empty">No retained tokens yet. Refresh the scanner to collect discoveries.</td></tr>';
}
function tokenRow(token, scanner = false) {
  const m = token.metrics;
  const logo = token.logo ? `<img src="${esc(token.logo)}" alt="" loading="lazy" onerror="this.remove()">` : esc((token.symbol || "?").slice(0,2));
  const status = token.candidate ? '<span class="tag">EARLY CANDIDATE*</span>' : '<span class="tag watch">WATCH</span>';
  const action = `<button class="small-btn" data-trade="${esc(token.address)}" ${token.marketAvailable === false ? "disabled title=\\"Waiting for DEX market\\"" : ""}>Paper BUY</button>`;
  if (!scanner) return `<tr><td data-label="TOKEN"><div class="token-cell"><span class="token-avatar">${logo}</span><span><b class="token-name">${esc(token.symbol)}</b><small class="token-sub">${esc(token.name)}</small></span></div></td><td>${money(token.priceUsd)}</td><td class="${m.buyPressure >= 0 ? "positive" : "negative"}">${pct(m.buyPressure)}</td><td>${money(m.liquidityUsd)}</td><td data-label="SCANNER SCORE" class="score">${token.scorePercent}%</td><td>${status}</td></tr>`;
  const sourceLabel = (token.discoverySources || [token.discoverySource || "dexscreener"]).map(source => source === "pump.fun" ? "Pump.fun" : source === "geckoterminal" ? "GeckoTerminal" : "DexScreener").join(" + ");
  const marketLabel = token.marketAvailable === false ? '<span class="tag watch">NO DEX PAIR</span>' : sourceLabel;
  return `<tr><td><div class="token-cell"><span class="token-avatar">${logo}</span><span><button class="project-link" data-project="${esc(token.address)}">${esc(token.symbol)}</button><small class="token-sub" title="${esc(token.address)}">${shortAddress(token.address)}</small></span></div></td><td>${esc(marketLabel)}</td><td>${money(token.priceUsd)}</td><td>${m.buys5m} / ${m.sells5m}<small class="token-sub">${pct(m.buyPressure)} buy pressure</small></td><td>${money(m.volume5m)}</td><td>${money(m.liquidityUsd)}</td><td>${m.ageMinutes == null ? "—" : m.ageMinutes + "m"}</td><td class="score">${token.scorePercent}%<small class="token-sub">${token.score}/80 pts</small></td><td>${action}</td></tr>`;
}
function renderTokenTables() {
  filterScanner();
  renderEarlySignals();
  renderTokenRisk();
}

function deriveEarlySignals(token) {
  const m = token.metrics || {};
  const pressure = Number(m.buyPressure || 0);
  const buys = Number(m.buys5m || 0);
  const sells = Number(m.sells5m || 0);
  const volume = Number(m.volume5m || 0);
  const acceleration = Number(m.volumeAcceleration || 0);
  const liquidity = Number(m.liquidityUsd || 0);
  const change = Number(m.change5m || 0);
  const age = m.ageMinutes == null ? null : Number(m.ageMinutes);
  const signals = [];

  if (pressure >= 55 && acceleration >= 1.5 && liquidity >= 10000 && age !== null && age <= 180) {
    signals.push({ name:"EARLY ACCUMULATION", tone:"signal-strong", evidence:`${pressure.toFixed(1)}% buy pressure · ${acceleration.toFixed(2)}× volume · ${money(liquidity)} liquidity` });
  }
  if (pressure >= 65 && buys >= 8 && buys > sells) {
    signals.push({ name:"INCREASING BUY PRESSURE", tone:"signal-positive", evidence:`${buys} buys / ${sells} sells · ${pressure.toFixed(1)}% buy pressure` });
  }
  if (acceleration >= 2 && volume > 0) {
    signals.push({ name:"VOLUME EXPANSION", tone:"signal-info", evidence:`${money(volume)} 5m volume · ${acceleration.toFixed(2)}× 1h baseline` });
  }
  if (change >= 5 && change <= 20 && pressure >= 55 && acceleration >= 1.5) {
    signals.push({ name:"MOMENTUM BREAKOUT", tone:"signal-positive", evidence:`+${change.toFixed(2)}% in 5m · ${pressure.toFixed(1)}% buy pressure` });
  }
  if (pressure < 45 && change < 0) {
    signals.push({ name:"WEAK MOMENTUM", tone:"signal-warning", evidence:`${pressure.toFixed(1)}% buy pressure · ${change.toFixed(2)}% price change in 5m` });
  }
  if (!signals.length) signals.push({ name:"NO CLEAR SIGNAL", tone:"signal-neutral", evidence:"Current snapshot does not meet the signal thresholds." });

  const risks = [];
  if (liquidity < 10000) risks.push("Low liquidity");
  if (age !== null && age < 5) risks.push("Very new pool");
  if (change > 20) risks.push("Rapid price extension");
  if (pressure < 45) risks.push("Weak buy pressure");
  if (sells > buys) risks.push("Sells exceed buys");
  if (token.onChain?.dataAvailable) {
    if (token.onChain.mintAuthority) risks.push("Mint authority active");
    if (token.onChain.freezeAuthority) risks.push("Freeze authority active");
  } else {
    risks.push("On-chain authority check unavailable");
  }
  return { signals, risks: risks.length ? risks.join(" · ") : "No basic risk flag from available metrics" };
}

function renderEarlySignals() {
  if (!$("signal-rows")) return;
  const signalStatus = $("signal-data-status");
  if (signalStatus && tokenDataIsStale) signalStatus.hidden = false;
  const rows = tokens.map(token => ({ token, analysis: deriveEarlySignals(token) }));
  const count = name => rows.filter(row => row.analysis.signals.some(signal => signal.name === name)).length;
  $("signal-accumulation").textContent = count("EARLY ACCUMULATION");
  $("signal-pressure").textContent = count("INCREASING BUY PRESSURE");
  $("signal-volume").textContent = count("VOLUME EXPANSION");
  $("signal-breakout").textContent = count("MOMENTUM BREAKOUT");
  $("signal-count").textContent = rows.filter(row => row.analysis.signals.some(s => s.name !== "NO CLEAR SIGNAL")).length;
  $("signal-rows").innerHTML = rows.map(({token,analysis}) => {
    const signalTags = analysis.signals.map(s => `<span class="signal-tag ${s.tone}">${s.name}</span>`).join(" ");
    const observations = analysis.signals.map(s => esc(s.evidence)).join(" · ");
    return `<article class="signal-card">
      <div class="signal-card-head"><div><button class="project-link signal-project-link" data-project="${esc(token.address)}">${esc(token.name || token.symbol)}</button><small class="token-sub">${esc(token.symbol)} · ${shortAddress(token.address)}</small></div><div class="signal-score-badge">${token.scorePercent}%<small>${token.score}/80 pts</small></div></div>
      <div class="signal-card-section"><span class="signal-card-label">EARLY SIGNAL</span><div class="signal-stack">${signalTags}</div></div>
      <div class="signal-card-section"><span class="signal-card-label">OBSERVATIONS</span><p>${observations || "No observation available"}</p></div>
      <div class="signal-card-section"><span class="signal-card-label">RISK CHECK</span><p class="signal-risk">${esc(analysis.risks)}</p></div>
      <button class="signal-paper-btn" data-signal-trade="${esc(token.address)}">PAPER TRADE <span>→</span></button>
    </article>`;
  }).join("") || '<div class="empty">No token data available for signal analysis.</div>';
  document.querySelectorAll("[data-signal-trade]").forEach(btn => btn.addEventListener("click", () => {
    const token = tokens.find(t => t.address === btn.dataset.signalTrade);
    if (!token) return;
    $("trade-mint").value = token.address;
    $("trade-symbol").value = token.symbol;
    $("trade-price").value = token.priceUsd || "";
    nav("paper");
    notify(`Paper trade prepared: ${token.symbol}`);
  }));
}
function analyzeTokenRisk(token) {
  const m = token.metrics || {};
  const flags = [];
  const unknown = [];
  const liquidity = Number(m.liquidityUsd || 0);
  const buys = Number(m.buys5m || 0), sells = Number(m.sells5m || 0);
  const pressure = Number(m.buyPressure || 0);
  const age = m.ageMinutes == null ? null : Number(m.ageMinutes);
  const chain = token.onChain || {};
  let high = false, review = false;

  if (liquidity <= 0) { unknown.push("Liquidity unavailable"); }
  else if (liquidity < 5000) { flags.push("Very low liquidity"); high = true; }
  else if (liquidity < 10000) { flags.push("Low liquidity"); review = true; }
  if (age === null) unknown.push("Pool age unavailable");
  else if (age < 5) { flags.push("Very new pool (<5m)"); review = true; }
  if (buys + sells > 0 && sells > buys) { flags.push("5m sells exceed buys"); review = true; }
  if (buys + sells > 0 && pressure < 40) { flags.push("Weak buy pressure"); review = true; }
  if (chain.dataAvailable) {
    if (chain.mintAuthority) { flags.push("Mint authority active"); high = true; }
    if (chain.freezeAuthority) { flags.push("Freeze authority active"); high = true; }
    if (!chain.mintAuthority && !chain.freezeAuthority) flags.push("No active mint/freeze authority reported");
  } else {
    unknown.push("Mint/freeze authority not verified");
  }
  unknown.push("Holder concentration and top-wallet ownership unavailable");
  unknown.push("LP lock/burn and sell simulation unavailable");
  const level = high ? "high" : (review ? "review" : "unverified");
  return { level, flags, unknown, liquidity, age, buys, sells, pressure, chain };
}
function renderTokenRisk() {
  const cards = $("risk-cards");
  if (!cards) return;
  const query = ($("risk-search")?.value || "").trim().toLowerCase();
  const filter = $("risk-filter")?.value || "all";
  const analyses = tokens.map(token => ({ token, risk: analyzeTokenRisk(token) }));
  $("risk-reviewed").textContent = analyses.length;
  $("risk-high").textContent = analyses.filter(x => x.risk.level === "high").length;
  $("risk-review").textContent = analyses.filter(x => x.risk.level === "review").length;
  $("risk-unverified").textContent = analyses.filter(x => x.risk.unknown.length > 0).length;
  const shown = analyses.filter(({token,risk}) => {
    const matches = (token.name + " " + token.symbol + " " + token.address).toLowerCase().includes(query);
    return matches && (filter === "all" || risk.level === filter);
  });
  cards.innerHTML = shown.map(({token,risk}) => {
    const label = risk.level === "high" ? "HIGH RISK" : risk.level === "review" ? "REVIEW REQUIRED" : "NOT VERIFIED";
    const flags = risk.flags.length ? risk.flags.map(x => `<li>${esc(x)}</li>`).join("") : "<li>No critical flag detected in available fields</li>";
    const unknown = risk.unknown.map(x => `<li>${esc(x)}</li>`).join("");
    return `<article class="panel risk-card">
      <div class="risk-card-head"><div><button class="project-link" data-risk-project="${esc(token.address)}">${esc(token.name || token.symbol || "Unknown token")}</button><small class="token-sub">${esc(token.symbol || "—")} · ${shortAddress(token.address)}</small></div><span class="risk-badge risk-${risk.level}">${label}</span></div>
      <div class="risk-metrics"><div><span>LIQUIDITY</span><b>${money(risk.liquidity)}</b></div><div><span>POOL AGE</span><b>${risk.age === null ? "Unknown" : risk.age + "m"}</b></div><div><span>5M BUY / SELL</span><b>${risk.buys} / ${risk.sells}</b></div><div><span>BUY PRESSURE</span><b>${pct(risk.pressure)}</b></div></div>
      <div class="risk-findings"><b>Observed flags</b><ul>${flags}</ul></div>
      <div class="risk-findings risk-unknown"><b>Not yet verified</b><ul>${unknown}</ul></div>
      <button class="small-btn" data-risk-project="${esc(token.address)}">Open token details →</button>
    </article>`;
  }).join("") || '<div class="empty">No tokens match this risk filter in the current scanner snapshot.</div>';
  document.querySelectorAll("[data-risk-project]").forEach(btn => btn.addEventListener("click", () => openProjectDetails(btn.dataset.riskProject)));
}
function tokenSources(token) {
  if (Array.isArray(token.discoverySources) && token.discoverySources.length) return token.discoverySources;
  if (token.discoverySource) return [token.discoverySource];
  if (token.discoveredBy === "helius-pump-program" || token.dexId === "pump.fun") return ["pump.fun"];
  return ["dexscreener"];
}
function renderScannerSourceTabs() {
  const counts = {
    "pump.fun": tokens.filter(token => tokenSources(token).includes("pump.fun")).length,
    "dexscreener": tokens.filter(token => tokenSources(token).includes("dexscreener")).length,
    "geckoterminal": tokens.filter(token => tokenSources(token).includes("geckoterminal")).length
  };
  $("source-count-pump").textContent = counts["pump.fun"];
  $("source-count-dex").textContent = counts.dexscreener;
  $("source-count-gecko").textContent = counts.geckoterminal;
  document.querySelectorAll("[data-source]").forEach(button => {
    const active = button.dataset.source === activeScannerSource;
    button.classList.toggle("active", active);
    button.setAttribute("aria-selected", String(active));
  });
}
function filterScanner() {
  const query = ($("token-search")?.value || "").toLowerCase();
  const minScore = Number($("score-filter")?.value || 0);
  const minLiq = Number($("liquidity-filter")?.value || 0);
  const filtered = tokens.filter(t => tokenSources(t).includes(activeScannerSource) && (t.symbol + " " + t.name + " " + t.address).toLowerCase().includes(query) && t.scorePercent >= minScore && Number(t.metrics?.liquidityUsd || 0) >= minLiq);
  $("scanner-tokens").innerHTML = filtered.map(t => tokenRow(t, true)).join("") || '<tr><td colspan="9" class="empty">No tokens discovered from this source yet.</td></tr>';
  document.querySelectorAll("[data-trade]").forEach(btn => btn.addEventListener("click", () => {
    const token = tokens.find(t => t.address === btn.dataset.trade);
    if (!token || token.marketAvailable === false || !(Number(token.priceUsd) > 0)) return;
    $("trade-mint").value = token.address; $("trade-symbol").value = token.symbol; $("trade-price").value = token.priceUsd || ""; nav("paper");
  }));
}
function selectScannerSource(source) {
  if (!["pump.fun", "dexscreener", "geckoterminal"].includes(source)) return;
  activeScannerSource = source;
  renderScannerSourceTabs();
  filterScanner();
}

let activeProjectAddress = "";
async function openProjectDetails(address) {
 const token=tokens.find(t=>t.address===address); if(!token)return;
 activeProjectAddress=address; nav("project");
 $("project-title").textContent=token.name||token.symbol||"Project Details";
 $("project-subtitle").textContent=`${token.symbol||"Token"} · ${shortAddress(address)}`;
 $("project-source").textContent="LOADING LIVE DETAILS";
 $("project-loading").hidden=false;
 $("project-loading").textContent="Loading live pair data. Scanner snapshot is ready as fallback…";
 $("project-content").hidden=false;

 let pair=null, loadError="";
 try {
  const response=await fetch(`/api/token/${encodeURIComponent(address)}`,{cache:"no-store"});
  const payload=await response.json();
  if(!response.ok)throw new Error(payload.error||`HTTP ${response.status}`);
  const pairs=Array.isArray(payload.pairs)?payload.pairs:[];
  pair=pairs.filter(p=>p.baseToken?.address===address||p.quoteToken?.address===address)
    .sort((a,b)=>Number(b.liquidity?.usd||0)-Number(a.liquidity?.usd||0))[0]||pairs[0]||null;
 } catch(error) {
  loadError=error?.message||"Live pair data unavailable";
 }

 // Always render the scanner snapshot, even when the live provider is rate-limited.
 const base=!pair||pair.baseToken?.address===address, m=token.metrics||{}, tx=pair?.txns?.m5||{};
 const buys=base?Number(tx.buys??m.buys5m??0):Number(tx.sells??m.buys5m??0);
 const sells=base?Number(tx.sells??m.sells5m??0):Number(tx.buys??m.sells5m??0);
 const total=buys+sells, pressure=total?buys/total*100:Number(m.buyPressure||0);
 const price=Number(token.priceUsd||(base?pair?.priceUsd:pair?.priceNative)||0);
 $("project-name").textContent=token.name||token.symbol||"Unknown token";
 $("project-symbol").textContent=token.symbol||"—";
 $("project-logo").hidden=!token.logo;
 if(token.logo){$("project-logo").src=token.logo;$("project-logo").onerror=()=>{$("project-logo").hidden=true;};}
 $("project-price").textContent=money(price);
 $("project-marketcap").textContent=money(token.marketCap||pair?.marketCap||pair?.fdv||0);
 $("project-liquidity").textContent=money(pair?.liquidity?.usd??m.liquidityUsd??0);
 $("project-score").textContent=`${token.scorePercent??"—"}%`;
 $("project-score-note").textContent=`${token.score??"—"} / ${token.scoreMax??80} points`;
 $("project-volume5m").textContent=money(pair?.volume?.m5??m.volume5m??0);
 $("project-volume1h").textContent=money(pair?.volume?.h1??0);
 $("project-buys-sells").textContent=`${buys} / ${sells}`;
 $("project-pressure").textContent=pct(pressure);
 $("project-pressure").className=pressure>=50?"positive":"negative";
 $("project-change5m").textContent=pct(pair?.priceChange?.m5??m.change5m??0);
 $("project-change1h").textContent=pct(pair?.priceChange?.h1??m.change1h??0);
 $("project-age").textContent=m.ageMinutes==null?"Not available":`${m.ageMinutes} minutes`;
 $("project-dex").textContent=pair?.dexId||token.dexId||"Not available";
 $("project-contract").textContent=shortAddress(address);
 $("project-pair").textContent=shortAddress(pair?.pairAddress||token.pairAddress||"");
 $("project-authority").textContent=token.onChain?.dataAvailable
   ?(token.onChain.mintAuthority||token.onChain.freezeAuthority?"Authority active — review risk":"No mint/freeze authority reported")
   :"Data unavailable";
 const info=pair?.info||{}, websites=Array.isArray(info.websites)?info.websites:[], socials=Array.isArray(info.socials)?info.socials:[];
 const marketUrl=token.url||pair?.url||(token.pairAddress?`https://dexscreener.com/solana/${token.pairAddress}`:`https://dexscreener.com/solana/${address}`);
 const links=[...websites.map(x=>({label:x.label||"Website",url:x.url})),...socials.map(x=>({label:x.type||"Social",url:x.url})),{label:"Open market chart",url:marketUrl}]
   .filter(x=>/^https?:\/\//i.test(x.url||""));
 $("project-links").innerHTML=links.map(x=>`<a class="secondary-btn project-external-link" href="${esc(x.url)}" target="_blank" rel="noopener noreferrer">${esc(x.label)}</a>`).join("")
   ||'<span class="token-sub">No official links supplied by provider.</span>';
 $("project-disclaimer").textContent=token.onChain?.dataAvailable
   ?"On-chain metadata is available. Market data and project links are provider-supplied; verify independently."
   :"On-chain authority metadata is unavailable for this mint. Verify the contract independently.";
 $("project-source").textContent=pair?"LIVE PAIR DATA":"SCANNER SNAPSHOT";
 $("project-loading").hidden=!loadError;
 if(loadError) $("project-loading").textContent=`Live pair data unavailable (${loadError}). Showing the latest scanner snapshot instead; some project details may be incomplete.`;
 $("project-content").hidden=false;
}
document.addEventListener("click",event=>{const el=event.target.closest("[data-project]");if(el){event.preventDefault();openProjectDetails(el.dataset.project);}});
$("project-copy-contract").addEventListener("click",async()=>{if(!activeProjectAddress)return;try{await navigator.clipboard.writeText(activeProjectAddress);notify("Contract address copied");}catch{notify("Could not copy address on this browser");}});

function positionValue(pos) { const t = tokens.find(x => x.address === pos.mint); return t?.priceUsd || pos.lastPrice || pos.avgPrice; }
function positionPnl(pos) { const price = positionValue(pos); return (price - pos.avgPrice) * pos.quantity - pos.entryFees; }
function totalEquity() { return account.cash + account.positions.reduce((sum,p) => sum + positionValue(p) * p.quantity, 0); }
function renderLivePaperBalance() {
  const equity=totalEquity(), balance=$("live-paper-equity");
  if(balance) balance.textContent=money(equity);
  const chip=$("live-paper-balance");
  if(chip) chip.classList.toggle("is-negative",equity<Number(account.initialBalance||STARTING_BALANCE));
}
function renderDashboard() {
  renderLivePaperBalance();
  const openPnl = account.positions.reduce((sum,p) => sum + positionPnl(p), 0);
  $("dash-balance").textContent = money(totalEquity());
  $("dash-open").textContent = account.positions.length;
  $("dash-pnl").textContent = money(openPnl);
  $("dash-pnl").className = openPnl >= 0 ? "positive" : "negative";
  const closed = account.trades.filter(t => t.type === "SELL");
  const wins = closed.filter(t => Number(t.realized) > 0).length;
  $("dash-winrate").textContent = closed.length ? pct(wins / closed.length * 100) : "0%";
  $("dash-closed-trades").textContent = closed.length;

  const n = tokens.length;
  const pressure = n ? tokens.reduce((sum,t) => sum + Number(t.metrics?.buyPressure || 0),0) / n : 0;
  $("dash-market-pairs").textContent = compact(n);
  $("dash-market-pressure").textContent = pct(pressure);
  const bias = n ? (pressure >= 55 ? "BUYERS" : pressure <= 45 ? "SELLERS" : "BALANCED") : "—";
  $("dash-market-bias").textContent = bias;
  $("dash-market-bias-note").textContent = n ? (bias === "BUYERS" ? "Buying pressure leads" : bias === "SELLERS" ? "Selling pressure leads" : "No clear side dominates") : "Waiting for market data";

  const analyses = tokens.map(token => ({analysis:deriveEarlySignals(token)}));
  const count = name => analyses.filter(row => row.analysis.signals.some(signal => signal.name === name)).length;
  $("dash-signal-accumulation").textContent = count("EARLY ACCUMULATION");
  $("dash-signal-pressure").textContent = count("INCREASING BUY PRESSURE");
  $("dash-signal-volume").textContent = count("VOLUME EXPANSION");
  $("dash-signal-breakout").textContent = count("MOMENTUM BREAKOUT");
}
function renderPaper() {
  renderLivePaperBalance();
  renderAutoEngine();
  $("paper-balance").textContent = money(account.cash);
  $("open-positions").innerHTML = account.positions.map(pos => {
    const price = positionValue(pos), pnl = positionPnl(pos), value = price * pos.quantity;
    return `<div class="position-card"><div class="position-top"><b>${esc(pos.symbol)}</b><span class="${pnl >= 0 ? "positive" : "negative"}">${money(pnl)} (${pct(pos.avgPrice ? pnl / (pos.avgPrice * pos.quantity) * 100 : 0)})</span></div><small class="token-sub">${shortAddress(pos.mint)} · ${pos.entries.length} entries</small><div class="position-metrics"><span>Avg entry <b>${money(pos.avgPrice)}</b></span><span>Mark <b>${money(price)}</b></span><span>Value <b>${money(value)}</b></span></div><div class="position-metrics"><span>TP1 <b class="positive">${money(pos.avgPrice * 2)} · sell 50%</b></span><span>TP2 <b class="positive">${money(pos.avgPrice * 4)} · close rest</b></span><span>SL <b class="negative">${money(pos.tp1Hit ? (pos.breakEvenStop || pos.avgPrice) : pos.avgPrice * 0.2)}</b></span></div><div class="position-actions"><button data-sell="25" data-mint="${esc(pos.mint)}">Sell 25%</button><button data-sell="50" data-mint="${esc(pos.mint)}">Sell 50%</button><button class="sell-all" data-sell="100" data-mint="${esc(pos.mint)}">Sell 100%</button></div></div>`;
  }).join("") || '<div class="empty">No open positions yet. Select a token from the scanner or enter a mint address.</div>';
  document.querySelectorAll("[data-sell]").forEach(btn => btn.addEventListener("click", () => closePosition(btn.dataset.mint, Number(btn.dataset.sell))));
  renderDashboard();
}
async function sendAutoTradeTelegram(trade) {
  try {
    const response = await fetch("/api/telegram/trade", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(trade)
    });
    if (!response.ok) {
      const result = await response.json().catch(() => ({}));
      console.warn("Telegram trade notification failed:", result.error || response.status);
    }
  } catch (error) {
    console.warn("Telegram trade notification failed:", error.message);
  }
}

function openPosition(options = {}) {
  const mint = String(options.mint ?? $("trade-mint").value).trim();
  const symbol = String(options.symbol ?? $("trade-symbol").value).trim().toUpperCase() || "TOKEN";
  const price = Number(options.price ?? $("trade-price").value), amount = Number(options.amount ?? $("trade-amount").value);
  const feeRate = Number($("fee-setting").value) / 100, slipRate = Number($("slippage-setting").value) / 100;
  const takeProfitPct = 100, stopLossPct = 80;
  if (!(takeProfitPct > 0) || !(stopLossPct > 0) || stopLossPct >= 100) return notify("Enter valid take-profit and stop-loss percentages");
  if (mint.length < 32 || mint.length > 44) return notify("Enter a valid Solana mint address");
  if (!(price > 0) || !(amount > 0)) return notify("Enter a valid token price and buy amount");
  const fillPrice = price * (1 + slipRate), fee = amount * feeRate, total = amount + fee;
  if (total > account.cash) return notify("Insufficient virtual balance");
  const quantity = amount / fillPrice;
  let pos = account.positions.find(p => p.mint === mint);
  if (!pos) {
    pos = { mint, symbol, quantity: 0, avgPrice: 0, entryFees: 0, entries: [], lastPrice: price, takeProfitPct, stopLossPct, tp1Hit: false, breakEvenStop: null };
    account.positions.push(pos);
  }
  // Averaging into an existing position must never reset TP1 or break-even protection.
  pos.takeProfitPct = takeProfitPct;
  if (typeof pos.tp1Hit !== "boolean") pos.tp1Hit = false;
  if (pos.tp1Hit) { pos.stopLossPct = 0; pos.breakEvenStop = pos.breakEvenStop || pos.avgPrice; }
  else pos.stopLossPct = stopLossPct;
  const previousCost = pos.avgPrice * pos.quantity;
  pos.quantity += quantity;
  pos.avgPrice = (previousCost + amount) / pos.quantity;
  pos.entryFees += fee;
  pos.lastPrice = price;
  pos.entries.push({ price: fillPrice, amount, quantity, fee, time: new Date().toISOString() });
  account.cash -= total;
  account.trades.unshift({ time: new Date().toISOString(), type: "BUY", mint, symbol, price: fillPrice, quantity, fee, realized: 0, amount, auto: options.auto === true, source: options.auto ? "AUTO ENGINE" : "MANUAL" });
  saveAccount(); renderPaper(); renderJournal(); renderDashboard();
  if (options.auto) sendAutoTradeTelegram({ type: "BUY", mint, symbol, price: fillPrice, amount });
  if (!options.auto) notify(`Paper BUY recorded: ${symbol}`);
}
function renderAutoEngine() {
  if (!$("auto-toggle")) return;
  const cfg = account.autoConfig || (account.autoConfig = { amount: 25, maxPositions: 3, maxDaily: 5 });
  const state = account.autoState || (account.autoState = { enabled: false, lastScanAt: null, lastMessage: "Engine is OFF." });
  $("auto-amount").value = cfg.amount;
  $("auto-max-positions").value = cfg.maxPositions;
  $("auto-max-daily").value = cfg.maxDaily;
  $("auto-engine-status").textContent = state.enabled ? "ON · PAPER ONLY" : "OFF";
  $("auto-engine-status").className = "auto-status " + (state.enabled ? "auto-on" : "auto-off");
  $("auto-toggle").textContent = state.enabled ? "STOP AUTO PAPER TRADING" : "START AUTO PAPER TRADING";
  $("auto-toggle").className = state.enabled ? "danger-btn" : "primary-btn";
  const today = new Date().toISOString().slice(0,10);
  $("auto-today-count").textContent = account.trades.filter(t => t.type === "BUY" && t.auto && String(t.time).slice(0,10) === today).length;
  $("auto-open-count").textContent = account.positions.filter(p => p.autoManaged).length;
  $("auto-last-scan").textContent = state.lastScanAt ? new Date(state.lastScanAt).toLocaleTimeString() : "Not started";
  $("auto-engine-log").textContent = state.lastMessage || "Waiting for next market scan.";
}
function saveAutoConfig() {
  const amount = Number($("auto-amount").value);
  const maxPositions = Number($("auto-max-positions").value);
  const maxDaily = Number($("auto-max-daily").value);
  if (!(amount >= 5 && amount <= 250) || !(maxPositions >= 1 && maxPositions <= 10) || !(maxDaily >= 1 && maxDaily <= 20)) {
    notify("Limits: $5–$250 per trade, 1–10 positions, 1–20 entries/day");
    return false;
  }
  account.autoConfig = { amount, maxPositions: Math.floor(maxPositions), maxDaily: Math.floor(maxDaily) };
  saveAccount(); renderAutoEngine(); notify("Auto Trading limits saved");
  return true;
}
function setAutoTrading(enabled) {
  account.autoState ||= { lastScanAt: null, lastMessage: "" };
  account.autoState.enabled = enabled;
  account.autoState.lastMessage = enabled
    ? "Engine ON. Waiting for a fresh market scan; entries require every rule to pass."
    : "Engine OFF. Existing paper positions continue to follow TP/SL rules.";
  saveAccount(); renderAutoEngine();
  notify(enabled ? "Auto Paper Trading started" : "Auto Paper Trading stopped");
}
async function runAutoTradingScan() {
  const state = account.autoState;
  if (!state?.enabled || tokenDataIsStale || !tokens.length) return;
  const now = Date.now();
  state.lastScanAt = new Date(now).toISOString();
  const cfg = account.autoConfig || { amount: 25, maxPositions: 3, maxDaily: 5 };
  const today = new Date(now).toISOString().slice(0,10);
  const todayEntries = account.trades.filter(t => t.type === "BUY" && t.auto && String(t.time).slice(0,10) === today).length;
  if (todayEntries >= cfg.maxDaily) {
    state.lastMessage = `Daily auto-entry limit reached (${todayEntries}/${cfg.maxDaily}).`;
    saveAccount(); renderAutoEngine(); return;
  }
  if (account.positions.filter(p => p.autoManaged).length >= cfg.maxPositions) {
    state.lastMessage = `Maximum open auto positions reached (${cfg.maxPositions}).`;
    saveAccount(); renderAutoEngine(); return;
  }
  const monitoredTokens = (account.watchlist || []).filter(token => token.marketAvailable !== false && Number(token.priceUsd) > 0);
  const eligible = monitoredTokens.map(token => ({ token, signals: deriveEarlySignals(token), risk: analyzeTokenRisk(token) }))
    .filter(({token,signals,risk}) => {
      const names = signals.signals.map(s => s.name);
      const m = token.metrics || {};
      const authorityVerified = token.onChain?.dataAvailable === true
        && !token.onChain.mintAuthority && !token.onChain.freezeAuthority;
      const recentEntry = account.trades.some(t => t.type === "BUY" && t.auto && t.mint === token.address && now - new Date(t.time).getTime() < 6*60*60*1000);
      return token.candidate === true
        && names.includes("EARLY ACCUMULATION")
        && names.includes("INCREASING BUY PRESSURE")
        && names.includes("VOLUME EXPANSION")
        && Number(m.liquidityUsd) >= 10000
        && Number(m.ageMinutes) >= 5 && Number(m.ageMinutes) <= 180
        && Number(m.sells5m) <= Number(m.buys5m)
        && risk.level !== "high" && risk.level !== "review"
        && authorityVerified
        && Number(token.priceUsd) > 0
        && !account.positions.some(p => p.mint === token.address)
        && !recentEntry;
    })
    .sort((a,b) => Number(b.token.scorePercent || 0) - Number(a.token.scorePercent || 0));
  if (!eligible.length) {
    state.lastMessage = `Scan complete: monitoring ${monitoredTokens.length} retained tokens; none passed every entry and risk rule.`;
    saveAccount(); renderAutoEngine(); return;
  }
  const slots = Math.max(0, cfg.maxPositions - account.positions.filter(p => p.autoManaged).length);
  const dailySlots = Math.max(0, cfg.maxDaily - todayEntries);
  let opened = 0;
  for (const item of eligible.slice(0, Math.min(slots, dailySlots))) {
    if (account.cash < cfg.amount * (1 + Number(account.settings.fee || 0.5)/100)) break;
    const token = item.token;
    $("trade-mint").value = token.address;
    $("trade-symbol").value = token.symbol || token.name || "TOKEN";
    $("trade-price").value = token.priceUsd;
    $("trade-amount").value = cfg.amount;
    const before = account.trades.length;
    openPosition({ mint: token.address, symbol: token.symbol || token.name || "TOKEN", price: token.priceUsd, amount: cfg.amount, auto: true });
    if (account.trades.length > before) {
      const pos = account.positions.find(p => p.mint === token.address);
      if (pos) pos.autoManaged = true;
      opened++;
    }
  }
  state.lastMessage = opened
    ? `Scan complete: ${opened} automatic paper entr${opened === 1 ? "y" : "ies"} opened. Entry filters and risk checks passed.`
    : "Scan complete: candidates found, but virtual balance or position limits prevented entry.";
  saveAccount(); renderAutoEngine();
}
function closePosition(mint, percentToSell, autoReason = "") {
  const index = account.positions.findIndex(p => p.mint === mint);
  if (index < 0) return;
  const pos = account.positions[index], marketPrice = positionValue(pos);
  const slipRate = Number($("slippage-setting").value || account.settings.slippage) / 100;
  const feeRate = Number($("fee-setting").value || account.settings.fee) / 100;
  const fillPrice = marketPrice * (1 - slipRate), quantity = pos.quantity * percentToSell / 100;
  const gross = fillPrice * quantity, fee = gross * feeRate;
  const allocatedEntryFees = pos.entryFees * (quantity / pos.quantity);
  const realized = (fillPrice - pos.avgPrice) * quantity - allocatedEntryFees - fee;
  account.cash += gross - fee;
  pos.quantity -= quantity; pos.entryFees -= allocatedEntryFees;
  account.trades.unshift({ time: new Date().toISOString(), type: "SELL", mint, symbol: pos.symbol, price: fillPrice, quantity, fee, realized, amount: gross, auto: pos.autoManaged === true, source: pos.autoManaged ? "AUTO ENGINE" : "MANUAL" });
  if (pos.quantity <= 1e-12) account.positions.splice(index, 1);
  saveAccount(); renderPaper(); renderJournal(); renderDashboard();
  if (pos.autoManaged && autoReason) sendAutoTradeTelegram({ type: "SELL", mint, symbol: pos.symbol, price: fillPrice, amount: gross, realized });
  notify(autoReason ? `Auto ${autoReason}: ${pos.symbol} · P&L ${money(realized)}` : `Paper SELL recorded: ${pos.symbol} · P&L ${money(realized)}`);
}
function renderJournal() {
  const sells = account.trades.filter(t => t.type === "SELL");
  const wins = sells.filter(t => Number(t.realized) > 0);
  const losses = sells.filter(t => Number(t.realized) < 0);
  const realized = sells.reduce((sum,t) => sum + Number(t.realized || 0), 0);
  const fees = account.trades.reduce((sum,t) => sum + Number(t.fee || 0), 0);
  const grossProfit = wins.reduce((sum,t) => sum + Number(t.realized || 0), 0);
  const grossLoss = Math.abs(losses.reduce((sum,t) => sum + Number(t.realized || 0), 0));
  const avg = arr => arr.length ? arr.reduce((sum,t) => sum + Number(t.realized || 0), 0) / arr.length : null;
  const best = sells.length ? Math.max(...sells.map(t => Number(t.realized || 0))) : null;
  const worst = sells.length ? Math.min(...sells.map(t => Number(t.realized || 0))) : null;
  const factor = grossLoss > 0 ? grossProfit / grossLoss : (grossProfit > 0 ? Infinity : null);
  $("journal-closed").textContent = sells.length;
  $("journal-winrate").textContent = sells.length ? pct(wins.length / sells.length * 100) : "0%";
  $("journal-realized").textContent = money(realized);
  $("journal-realized").className = realized >= 0 ? "positive" : "negative";
  $("journal-fees").textContent = money(fees);
  $("journal-profit-factor").textContent = factor === Infinity ? "∞" : factor === null ? "—" : factor.toFixed(2);
  $("journal-avg-win").textContent = wins.length ? money(avg(wins)) : "—";
  $("journal-avg-loss").textContent = losses.length ? money(avg(losses)) : "—";
  $("journal-best").textContent = best === null ? "—" : money(best);
  $("journal-worst").textContent = worst === null ? "—" : money(worst);
  $("journal-average").textContent = sells.length ? money(realized / sells.length) : "—";
  $("journal-gross-profit").textContent = money(grossProfit);
  $("journal-gross-loss").textContent = money(grossLoss);
  const starting = Number(account.initialBalance || STARTING_BALANCE);
  $("journal-roi").textContent = starting > 0 ? pct(realized / starting * 100) : "—";
  let equity = starting, peak = starting, maxDrawdown = 0;
  [...sells].sort((a,b) => new Date(a.time) - new Date(b.time)).forEach(t => {
    equity += Number(t.realized || 0); peak = Math.max(peak, equity);
    if (peak > 0) maxDrawdown = Math.max(maxDrawdown, (peak - equity) / peak * 100);
  });
  $("journal-drawdown").textContent = pct(maxDrawdown);
  $("journal-auto-sells").textContent = sells.filter(t => t.auto === true).length;
  $("journal-manual-sells").textContent = sells.filter(t => t.auto !== true).length;
  const chart = $("journal-daily-chart");
  if (chart) {
    const chronological = [...sells].sort((a,b) => new Date(a.time) - new Date(b.time)).slice(-30);
    if (!chronological.length) {
      chart.innerHTML = '<div class="empty">No realized results yet. Performance line will appear after the first SELL.</div>';
    } else {
      let running = 0;
      const points = chronological.map((trade,index) => ({
        label: new Date(trade.time).toLocaleDateString("en-US",{month:"short",day:"numeric"}) + " " + new Date(trade.time).toLocaleTimeString("en-US",{hour:"2-digit",minute:"2-digit"}),
        daily: Number(trade.realized || 0),
        cumulative: (running += Number(trade.realized || 0)),
        type: trade.symbol || "Token"
      }));
      const values = points.map(p => p.cumulative);
      let min = Math.min(0, ...values), max = Math.max(0, ...values);
      if (max - min < 1) { max += 0.5; min -= 0.5; }
      const span = max-min;
      const width = Math.max(640, points.length*82), height=280;
      const left=104,right=24,top=26,bottom=56;
      const plotW=width-left-right,plotH=height-top-bottom;
      const x=i=>left+(points.length===1?plotW/2:i*plotW/(points.length-1));
      const y=v=>top+(max-v)/span*plotH;
      const path=points.map((p,i)=>(i?"L":"M")+x(i).toFixed(1)+","+y(p.cumulative).toFixed(1)).join(" ");
      const labels=points.map((p,i)=>'<text x="'+x(i).toFixed(1)+'" y="'+(height-22)+'" text-anchor="middle">'+esc(p.label)+'</text>').join("");
      const dots=points.map((p,i)=>'<circle cx="'+x(i).toFixed(1)+'" cy="'+y(p.cumulative).toFixed(1)+'" r="4"><title>'+esc(p.label)+' · '+esc(p.type)+' · exit '+money(p.daily)+' · cumulative '+money(p.cumulative)+'</title></circle>').join("");
      const grid=[0,0.25,0.5,0.75,1].map(k=>{
        const value=max-span*k, yy=top+plotH*k;
        return '<line x1="'+left+'" y1="'+yy.toFixed(1)+'" x2="'+(width-right)+'" y2="'+yy.toFixed(1)+'"/><text x="'+(left-12)+'" y="'+(yy+4).toFixed(1)+'" text-anchor="end">'+(value<0?"−":"")+ "$"+Math.abs(value).toFixed(2)+'</text>';
      }).join("");
      chart.innerHTML='<div class="journal-line-summary"><span>CUMULATIVE REALIZED P&amp;L · LAST '+points.length+' EXITS</span><strong class="'+(running>=0?"positive":"negative")+'">'+money(running)+'</strong></div><div class="journal-line-scroll"><svg class="journal-line-svg" viewBox="0 0 '+width+' '+height+'" role="img" aria-label="Cumulative realized profit and loss line chart by exit event">'+grid+'<line class="journal-zero-line" x1="'+left+'" y1="'+y(0).toFixed(1)+'" x2="'+(width-right)+'" y2="'+y(0).toFixed(1)+'"/><path class="journal-line-path" d="'+path+'"/>'+dots+labels+'</svg></div><p class="journal-chart-note">Each point represents one SELL event. The line tracks cumulative realized P&amp;L after each exit. Hold a point to inspect the token, exit result and cumulative total. Scroll horizontally to see older exits.</p>';
    }
  }
  $("journal-rows").innerHTML = account.trades.map(t => '<tr><td>' + new Date(t.time).toLocaleString() + '</td><td class="' + (t.type === "BUY" ? "positive" : "negative") + '">' + t.type + '<small class="token-sub">' + (t.source === "AUTO ENGINE" || t.auto ? "AUTO ENGINE" : "MANUAL") + '</small></td><td>' + esc(t.symbol) + '<small class="token-sub">' + shortAddress(t.mint) + '</small></td><td>' + money(t.price) + '</td><td>' + t.quantity.toLocaleString("en-US",{maximumFractionDigits:4}) + '</td><td>' + money(t.fee) + '</td><td class="' + (t.realized >= 0 ? "positive" : "negative") + '">' + (t.type === "SELL" ? money(t.realized) : "—") + '</td></tr>').join("") || '<tr><td colspan="7" class="empty">No trades recorded yet.</td></tr>';
}
function renderSettings() {
  $("starting-balance").value = account.initialBalance;
  $("default-fee").value = account.settings.fee;
  $("default-slippage").value = account.settings.slippage;
}
function exportCsv() {
  const rows = [["time","type","mint","symbol","price","quantity","fee","realized_pnl"], ...account.trades.map(t => [t.time,t.type,t.mint,t.symbol,t.price,t.quantity,t.fee,t.realized])];
  const csv = rows.map(row => row.map(v => `"${String(v ?? "").replace(/"/g,'""')}"`).join(",")).join("\n");
  const url = URL.createObjectURL(new Blob([csv], { type:"text/csv" }));
  const a = document.createElement("a"); a.href = url; a.download = "solana-paper-trading-journal.csv"; a.click(); URL.revokeObjectURL(url);
}
$("buy-btn").addEventListener("click", () => openPosition());
$("auto-toggle")?.addEventListener("click", () => setAutoTrading(!account.autoState?.enabled));
$("auto-save-config")?.addEventListener("click", saveAutoConfig);
$("refresh-btn").addEventListener("click", loadTokens);
$("scanner-refresh").addEventListener("click", loadTokens);
$("risk-refresh")?.addEventListener("click", loadTokens);
$("risk-search")?.addEventListener("input", renderTokenRisk);
$("risk-filter")?.addEventListener("change", renderTokenRisk);
$("token-search").addEventListener("input", filterScanner);
$("score-filter").addEventListener("change", filterScanner);
$("liquidity-filter").addEventListener("change", filterScanner);
document.querySelectorAll("[data-amount]").forEach(btn => btn.addEventListener("click", () => $("trade-amount").value = btn.dataset.amount));
$("export-journal").addEventListener("click", exportCsv);
$("save-settings").addEventListener("click", () => {
  const start = Number($("starting-balance").value), fee = Number($("default-fee").value), slip = Number($("default-slippage").value);
  if (!(start >= 100) || fee < 0 || fee > 5 || slip < 0 || slip > 20) return notify("Check settings values");
  if (account.positions.length || account.trades.length) return notify("Reset account before changing starting balance");
  account.initialBalance = start; account.cash = start; account.settings = { fee, slippage: slip };
  $("fee-setting").value = fee; $("slippage-setting").value = slip;
  saveAccount(); renderPaper(); renderDashboard(); notify("Settings saved");
});
$("reset-account").addEventListener("click", () => {
  if (!confirm("Reset all paper positions, trades and balance? This cannot be undone.")) return;
  account = { initialBalance: Number($("starting-balance").value) || STARTING_BALANCE, cash: Number($("starting-balance").value) || STARTING_BALANCE, positions: [], trades: [], settings: { fee: Number($("default-fee").value) || .5, slippage: Number($("default-slippage").value) || 1 } };
  account.autoConfig = { amount: 25, maxPositions: 3, maxDaily: 5 };
  account.autoState = { enabled: false, lastScanAt: null, lastMessage: "Engine is OFF." };
  saveAccount(); renderPaper(); renderJournal(); renderDashboard(); renderAutoEngine(); notify("Paper account reset");
});
document.querySelectorAll("[data-source]").forEach(button => button.addEventListener("click", () => selectScannerSource(button.dataset.source)));
async function init() {
  $("fee-setting").value = account.settings.fee;
  $("slippage-setting").value = account.settings.slippage;
  renderDashboard(); renderPaper(); renderJournal(); renderSettings(); renderAutoEngine();
  await initAuth();
  await loadTokens();
  setInterval(loadTokens, 60000);
}
init();
