// AstralHub Bridge · plugin Kore que adiciona o AstralHub como provider do
// OpenCode em 1 clique: lê o config atual via opencode:///api/config, faz
// merge do bloco "astralhub" (com todos os modelos do AstralHub ao vivo) e
// escreve de volta via opencode:///api/experimental/fs/write.
//
// O protocolo opencode:// é registrado pelo Kore como CORS-enabled e
// authenticated (ver desktop-DzHXYLI2.js no app.asar). Esse é o mesmo canal
// que a UI oficial do Kore usa pra falar com o OpenCode in-process.
//
// Falar com o AstralHub do browser é limitado a rotas sem check de Origin:
//   /live, /health, /v1/models → funcionam
//   /api/* (admin)             → bloqueados (não dá pra criar contas daqui)

(() => {
  "use strict";

  const PLUGIN_ID = "kore-astralhub-wizard";
  const ASTRAL_BASE = "http://127.0.0.1:4319";
  const OPENCODE_BASE = "opencode:///api";
  const POLL_INTERVAL = 20000;
  const PROVIDER_ID = "astralhub";

  const PROVIDER_LABEL = {
    nvidia: "NVIDIA NIM",
    opencode: "OpenCode",
    tokenharbor: "TokenHarbor",
    sandbase: "SandBase",
    tokenrouter: "TokenRouter",
    numes: "Numes.ai",
    ccode: "CCode",
  };

  const state = {
    online: false,           // AstralHub respondendo
    health: null,            // /health do AstralHub
    models: [],              // /v1/models do AstralHub
    installed: false,        // provider astralhub já está no opencode.json
    installedModelCount: 0,  // quantos modelos estão no opencode.json
    configPath: null,        // path do opencode.json (vindo do OpenCode)
    pollTimer: null,
    lastError: null,         // string com último erro de install/sync
  };

  let fabEl = null;
  let backdropEl = null;
  let bodyEl = null;
  let activeTab = "install";

  const kore = window.Kore || {};
  const toast = (msg, ms) => (kore.toast ? kore.toast(msg, ms || 3500) : console.log("[astral]", msg));

  // ========================================================================
  // Clientes HTTP
  // ========================================================================

  // Fetch pro AstralHub (localhost:4319). NUNCA manda Content-Type em GET:
  // o AstralHub dispararia preflight OPTIONS e retorna 403 em algumas rotas.
  async function astralGet(path, timeout = 6000) {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), timeout);
    try {
      const res = await fetch(ASTRAL_BASE + path, { signal: ctrl.signal });
      if (!res.ok) throw new Error("HTTP " + res.status);
      return await res.json();
    } finally {
      clearTimeout(t);
    }
  }

  // GET no OpenCode in-process via opencode:// (CORS-enabled no Kore).
  async function ocGet(path, query = {}) {
    const url = new URL(OPENCODE_BASE + path);
    for (const [k, v] of Object.entries(query || {})) {
      if (v != null) url.searchParams.set(k, String(v));
    }
    const res = await fetch(url.toString());
    if (!res.ok) throw new Error(`opencode GET ${path} → HTTP ${res.status}`);
    return await res.json();
  }

  // POST binário no OpenCode (usa octet-stream pra file.write).
  async function ocWriteFile(absolutePath, contentText) {
    const url = new URL(OPENCODE_BASE + "/experimental/fs/write");
    // location[directory] = "/" + path absoluto permite escrever qualquer path.
    url.searchParams.set("location[directory]", "/");
    url.searchParams.set("path", absolutePath);
    const res = await fetch(url.toString(), {
      method: "POST",
      headers: { "Content-Type": "application/octet-stream" },
      body: new TextEncoder().encode(contentText),
    });
    if (!res.ok) {
      const txt = await res.text().catch(() => "");
      throw new Error(`opencode fs.write → HTTP ${res.status} ${txt.slice(0, 200)}`);
    }
    return true;
  }

  // ========================================================================
  // Detecção de estado (AstralHub + opencode.json)
  // ========================================================================

  async function detectAstralHub() {
    try {
      const ctrl = new AbortController();
      const t = setTimeout(() => ctrl.abort(), 2500);
      const res = await fetch(ASTRAL_BASE + "/live", { signal: ctrl.signal });
      clearTimeout(t);
      state.online = res.ok;
    } catch {
      state.online = false;
    }
    return state.online;
  }

  async function readOpenCodeConfig() {
    // Retorna { path, info } do Document global, ou null se não deu pra ler.
    try {
      const entries = await ocGet("/config");
      if (!Array.isArray(entries)) return null;
      // Pegamos o último Document (mais alta precedência — é o global do usuário).
      const docs = entries.filter((e) => e && e.type === "document" && e.path);
      if (!docs.length) return null;
      const doc = docs[docs.length - 1];
      return { path: doc.path, info: (doc.info && typeof doc.info === "object") ? doc.info : {} };
    } catch (e) {
      return null;
    }
  }

  async function refreshState() {
    await detectAstralHub();
    if (state.online) {
      try { state.health = await astralGet("/health"); } catch { state.health = null; }
      try {
        const m = await astralGet("/v1/models");
        state.models = Array.isArray(m && m.data) ? m.data : [];
      } catch { state.models = []; }
    } else {
      state.health = null;
      state.models = [];
    }

    // Lê opencode.json pra saber se astralhub já está instalado.
    const cfg = await readOpenCodeConfig();
    if (cfg) {
      state.configPath = cfg.path;
      const providers = (cfg.info && cfg.info.providers) || {};
      const existing = providers[PROVIDER_ID];
      state.installed = !!(existing && typeof existing === "object");
      state.installedModelCount = state.installed && existing.models && typeof existing.models === "object"
        ? Object.keys(existing.models).length
        : 0;
    } else {
      state.configPath = null;
      state.installed = false;
      state.installedModelCount = 0;
    }
  }

  // ========================================================================
  // Build / install do provider
  // ========================================================================

  function buildProviderBlock() {
    const models = {};
    for (const m of state.models) {
      if (!m || !m.id) continue;
      const owner = m.owned_by || m.provider;
      const name = m.name || m.id;
      const label = owner && PROVIDER_LABEL[owner];
      models[m.id] = label ? { name: `${name} (${label})` } : { name };
    }
    return {
      name: "AstralHub (Kore)",
      package: "@ai-sdk/openai-compatible",
      settings: {
        baseURL: `${ASTRAL_BASE}/v1`,
        apiKey: "astral-local",
      },
      models,
    };
  }

  async function installOrSync() {
    state.lastError = null;
    if (!state.online) throw new Error("AstralHub não está rodando em 127.0.0.1:4319.");
    if (!state.models.length) throw new Error("AstralHub não tem modelos disponíveis. Adicione pelo menos uma conta.");

    const cfg = await readOpenCodeConfig();
    if (!cfg) throw new Error("Não consegui ler o opencode.json via opencode:///api/config.");

    const newInfo = deepClone(cfg.info);
    if (!newInfo.providers || typeof newInfo.providers !== "object") newInfo.providers = {};

    const newBlock = buildProviderBlock();
    const prev = newInfo.providers[PROVIDER_ID];
    // Preserva apiKey customizada se o user tiver trocado.
    if (prev && prev.settings && typeof prev.settings.apiKey === "string" && prev.settings.apiKey.trim()) {
      newBlock.settings.apiKey = prev.settings.apiKey;
    }
    newInfo.providers[PROVIDER_ID] = newBlock;

    const text = JSON.stringify(newInfo, null, 2) + "\n";
    await ocWriteFile(cfg.path, text);
    return { path: cfg.path, modelsCount: Object.keys(newBlock.models).length };
  }

  function deepClone(obj) {
    try { return structuredClone(obj); } catch {}
    return JSON.parse(JSON.stringify(obj));
  }

  // ========================================================================
  // openExternal (Kore daemon abre no browser do SO)
  // ========================================================================

  async function openExternal(url) {
    const base = (kore && kore.apiBase) || "http://127.0.0.1:41990";
    try {
      const res = await fetch(base + "/api/open-url", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ url }),
      });
      if (!res.ok) throw new Error("HTTP " + res.status);
    } catch (e) {
      try { window.open(url, "_blank", "noopener,noreferrer"); } catch {}
      toast("Não consegui abrir. Copie: " + url.slice(0, 60) + "…", 6000);
    }
  }

  // ========================================================================
  // UI · FAB
  // ========================================================================

  function mountFab() {
    if (fabEl) return;
    fabEl = document.createElement("button");
    fabEl.id = "astral-fab";
    fabEl.type = "button";
    fabEl.innerHTML = '<span class="astral-dot"></span><span>AstralHub</span>';
    fabEl.onclick = openModal;
    document.body.appendChild(fabEl);
    if (typeof kore.registerCleanup === "function") {
      kore.registerCleanup(() => {
        try { fabEl && fabEl.remove(); } catch {}
        try { backdropEl && backdropEl.remove(); } catch {}
        if (state.pollTimer) clearInterval(state.pollTimer);
      });
    }
  }

  function updateFabStatus() {
    if (!fabEl) return;
    fabEl.classList.toggle("astral-online", state.online);
    fabEl.classList.toggle("astral-installed", state.online && state.installed);
    fabEl.title = state.online
      ? (state.installed
          ? `AstralHub integrado · ${state.installedModelCount} modelos no OpenCode`
          : `AstralHub online · ${state.models.length} modelos prontos pra instalar`)
      : "AstralHub offline";
  }

  // ========================================================================
  // Modal + abas
  // ========================================================================

  function openModal() {
    if (backdropEl) return;
    backdropEl = document.createElement("div");
    backdropEl.id = "astral-backdrop";
    backdropEl.onclick = (e) => { if (e.target === backdropEl) closeModal(); };

    const modal = document.createElement("div");
    modal.id = "astral-modal";
    modal.innerHTML = `
      <div class="astral-header">
        <div class="astral-title">AstralHub Bridge <span class="astral-badge">v1.2</span></div>
        <button class="astral-close" type="button" aria-label="Fechar">×</button>
      </div>
      <div class="astral-tabs">
        <button class="astral-tab" data-tab="install">Instalar</button>
        <button class="astral-tab" data-tab="models">Modelos</button>
        <button class="astral-tab" data-tab="status">Status</button>
      </div>
      <div class="astral-body" id="astral-body"></div>
    `;
    backdropEl.appendChild(modal);
    document.body.appendChild(backdropEl);
    bodyEl = modal.querySelector("#astral-body");
    modal.querySelector(".astral-close").onclick = closeModal;
    for (const btn of modal.querySelectorAll(".astral-tab")) {
      btn.onclick = () => { activeTab = btn.dataset.tab; render(); };
    }
    document.addEventListener("keydown", onEscape);
    refreshState().then(() => { updateFabStatus(); render(); });
    render();
  }

  function closeModal() {
    if (backdropEl) { backdropEl.remove(); backdropEl = null; bodyEl = null; }
    document.removeEventListener("keydown", onEscape);
  }

  function onEscape(e) { if (e.key === "Escape") closeModal(); }

  function render() {
    if (!bodyEl) return;
    const tabs = backdropEl.querySelectorAll(".astral-tab");
    for (const t of tabs) t.dataset.active = String(t.dataset.tab === activeTab);
    if (!state.online && activeTab !== "install") {
      bodyEl.innerHTML = renderOffline();
      bindOfflineActions();
      return;
    }
    if (activeTab === "install") { bodyEl.innerHTML = renderInstall(); bindInstallActions(); return; }
    if (activeTab === "models")  { bodyEl.innerHTML = renderModels();  bindModelsActions();  return; }
    if (activeTab === "status")  { bodyEl.innerHTML = renderStatus();  bindStatusActions();  return; }
  }

  // ---- Instalar (aba principal) ----
  function renderInstall() {
    if (!state.online) return renderOffline();
    const needsSync = state.installed && state.installedModelCount !== state.models.length;
    const primaryLabel = state.installed
      ? (needsSync ? `🔄 Atualizar (${state.installedModelCount} → ${state.models.length} modelos)` : "✓ Instalado — sincronizar novamente")
      : `🚀 Instalar automático (${state.models.length} modelos)`;
    const statusLine = state.installed
      ? (needsSync
          ? `<span class="astral-good">✓ Instalado</span>, mas o AstralHub tem ${state.models.length} modelos agora (você tem ${state.installedModelCount}).`
          : `<span class="astral-good">✓ Tudo em dia.</span> ${state.installedModelCount} modelos do AstralHub ativos no OpenCode.`)
      : `AstralHub detectado com <strong>${state.models.length} modelos</strong>. Clique no botão abaixo pra adicionar como provider do OpenCode.`;
    const err = state.lastError
      ? `<div class="astral-card astral-err"><div class="astral-card-title">Último erro</div><div class="astral-hint">${escapeHtml(state.lastError)}</div></div>`
      : "";
    return `
      <div class="astral-card">
        <div class="astral-card-title">Integração com o OpenCode</div>
        <div class="astral-hint">${statusLine}</div>
        <div class="astral-row" style="margin-top:14px">
          <button class="astral-btn astral-btn-primary" data-action="install">${primaryLabel}</button>
          <button class="astral-btn" data-action="refresh">Atualizar status</button>
        </div>
        <div id="astral-install-feedback" class="astral-hint" style="margin-top:10px"></div>
      </div>

      <div class="astral-card">
        <div class="astral-card-title">Como funciona</div>
        <div class="astral-hint">
          O plugin lê o seu <code>opencode.json</code> via <code>opencode:///api/config</code>
          (protocolo interno do Kore, já autenticado), adiciona um bloco
          <strong>${PROVIDER_ID}</strong> apontando pra <code>${ASTRAL_BASE}/v1</code>, com todos
          os ${state.models.length} modelos do AstralHub, e escreve de volta via
          <code>/api/experimental/fs/write</code>.
          <br/><br/>
          Depois é só abrir uma conversa nova no OpenCode: <strong>AstralHub (Kore)</strong>
          aparece no seletor de modelos (<em>Build > …</em>) junto com Kafox, Groq etc.
        </div>
      </div>

      ${err}

      <div class="astral-card">
        <div class="astral-card-title">Gerenciar contas & WARP</div>
        <div class="astral-hint">
          Criar contas, rotacionar WARP e configurar combos é feito na UI/CLI do próprio
          AstralHub — o <code>/api/*</code> admin dele rejeita cross-origin do Kore.
        </div>
        <div class="astral-row" style="margin-top:10px">
          <button class="astral-btn" data-action="open-astralhub">Abrir repo do AstralHub</button>
        </div>
      </div>
    `;
  }

  function bindInstallActions() {
    const btn = bodyEl.querySelector('[data-action="install"]');
    const fb = bodyEl.querySelector("#astral-install-feedback");
    if (btn) btn.onclick = async () => {
      btn.disabled = true;
      const old = btn.textContent;
      btn.textContent = "Instalando…";
      if (fb) fb.textContent = "Lendo opencode.json e escrevendo com o AstralHub…";
      try {
        const res = await installOrSync();
        if (fb) fb.innerHTML = `<span class="astral-good">✓ Instalado em <code>${escapeHtml(res.path)}</code> com ${res.modelsCount} modelos.</span><br/>Abra uma conversa nova no OpenCode pra ver os modelos no seletor.`;
        toast(`AstralHub integrado · ${res.modelsCount} modelos ativos`, 5000);
        await refreshState();
        updateFabStatus();
        // Não re-renderiza tudo pra não limpar o feedback.
        setTimeout(() => render(), 1200);
      } catch (e) {
        state.lastError = e.message || String(e);
        if (fb) fb.innerHTML = `<span class="astral-bad">❌ ${escapeHtml(state.lastError)}</span>`;
        toast("Falhou: " + state.lastError.slice(0, 80), 5500);
      } finally {
        btn.disabled = false;
        btn.textContent = old;
      }
    };
    const refresh = bodyEl.querySelector('[data-action="refresh"]');
    if (refresh) refresh.onclick = async () => {
      refresh.disabled = true;
      await refreshState();
      updateFabStatus();
      render();
    };
    const open = bodyEl.querySelector('[data-action="open-astralhub"]');
    if (open) open.onclick = () => openExternal("https://github.com/saimuelbr/astralhub");
  }

  // ---- Modelos ----
  function renderModels() {
    if (!state.models.length) {
      return `
        <div class="astral-card">
          <div class="astral-card-title">Nenhum modelo disponível</div>
          <div class="astral-hint">
            O AstralHub respondeu <code>/v1/models</code> vazio. Adicione contas na UI/CLI
            do AstralHub pra ver modelos aqui.
          </div>
          <div class="astral-row" style="margin-top:10px">
            <button class="astral-btn" data-action="refresh-models">Recarregar</button>
          </div>
        </div>
      `;
    }
    const grouped = modelsByProvider();
    return `
      <div class="astral-card">
        <div class="astral-card-title">${state.models.length} modelos em ${grouped.length} providers</div>
        <div class="astral-hint">
          Lista ao vivo de <code>/v1/models</code> do AstralHub.
          ${state.installed
            ? (state.installedModelCount === state.models.length
                ? "Todos já instalados no OpenCode."
                : `${state.installedModelCount}/${state.models.length} instalados — clique em Atualizar na aba Instalar.`)
            : "Clique em <strong>Instalar</strong> na aba ao lado pra ativar no OpenCode."}
        </div>
        <div class="astral-row" style="margin-top:10px">
          <button class="astral-btn" data-action="refresh-models">Atualizar lista</button>
        </div>
      </div>
      ${grouped.map(([owner, items]) => `
        <div class="astral-card">
          <div class="astral-card-title">${escapeHtml(PROVIDER_LABEL[owner] || owner)} <span class="astral-count">${items.length}</span></div>
          <div class="astral-model-list">
            ${items.map(m => `
              <div class="astral-model">
                <div class="astral-model-name">${escapeHtml(m.name || m.id)}</div>
                <div class="astral-model-meta">
                  <code>${escapeHtml(m.id)}</code>
                  ${m.context_window ? `· ctx ${formatNum(m.context_window)}` : ""}
                  ${m.max_output_tokens ? `· out ${formatNum(m.max_output_tokens)}` : ""}
                </div>
              </div>
            `).join("")}
          </div>
        </div>
      `).join("")}
    `;
  }

  function bindModelsActions() {
    const r = bodyEl.querySelector('[data-action="refresh-models"]');
    if (r) r.onclick = async () => { r.disabled = true; r.textContent = "…"; await refreshState(); render(); };
  }

  // ---- Status ----
  function renderStatus() {
    const h = state.health || {};
    const warp = h.warp && Array.isArray(h.warp.instances) ? h.warp.instances : [];
    const bridgeUp = !!(h.bridge && h.bridge.up);
    const accTotal = (h.accounts && h.accounts.total) || 0;
    const accEnabled = (h.accounts && h.accounts.enabled) || 0;
    const providers = Array.isArray(h.providers) ? h.providers : [];
    const uptime = typeof h.uptimeMs === "number" ? Math.round(h.uptimeMs / 1000) : null;

    return `
      <div class="astral-card">
        <div class="astral-card-title">AstralHub</div>
        <div class="astral-status-grid">
          <div class="astral-stat">
            <div class="astral-stat-label">Conexão</div>
            <div class="astral-stat-value astral-good">Online${h.version ? ` · v${escapeHtml(h.version)}` : ""}</div>
          </div>
          <div class="astral-stat">
            <div class="astral-stat-label">Bridge TLS</div>
            <div class="astral-stat-value ${bridgeUp ? "astral-good" : "astral-warn"}">${bridgeUp ? "Up" : "Down"}</div>
          </div>
          <div class="astral-stat">
            <div class="astral-stat-label">WARP sandboxes</div>
            <div class="astral-stat-value">${warp.filter(w => w && w.enabled).length}<span class="astral-sub"> / ${warp.length}</span></div>
          </div>
          <div class="astral-stat">
            <div class="astral-stat-label">Contas</div>
            <div class="astral-stat-value">${accEnabled}<span class="astral-sub"> / ${accTotal}</span></div>
          </div>
          <div class="astral-stat">
            <div class="astral-stat-label">Providers</div>
            <div class="astral-stat-value">${providers.length}</div>
          </div>
          <div class="astral-stat">
            <div class="astral-stat-label">Modelos</div>
            <div class="astral-stat-value">${state.models.length}</div>
          </div>
          ${uptime != null ? `
          <div class="astral-stat">
            <div class="astral-stat-label">Uptime</div>
            <div class="astral-stat-value">${formatUptime(uptime)}</div>
          </div>` : ""}
        </div>
      </div>

      <div class="astral-card">
        <div class="astral-card-title">OpenCode</div>
        <div class="astral-status-grid">
          <div class="astral-stat">
            <div class="astral-stat-label">Provider astralhub</div>
            <div class="astral-stat-value ${state.installed ? "astral-good" : "astral-warn"}">${state.installed ? "Instalado" : "Não instalado"}</div>
          </div>
          <div class="astral-stat">
            <div class="astral-stat-label">Modelos no opencode.json</div>
            <div class="astral-stat-value">${state.installedModelCount}<span class="astral-sub"> / ${state.models.length}</span></div>
          </div>
          <div class="astral-stat" style="grid-column: 1 / -1">
            <div class="astral-stat-label">Config path</div>
            <div class="astral-stat-value" style="font-size:12px; font-weight:400">${state.configPath ? `<code>${escapeHtml(state.configPath)}</code>` : "(não encontrado)"}</div>
          </div>
        </div>
      </div>

      <div class="astral-row">
        <button class="astral-btn" data-action="refresh">Atualizar</button>
      </div>
    `;
  }

  function bindStatusActions() {
    const refresh = bodyEl.querySelector('[data-action="refresh"]');
    if (refresh) refresh.onclick = async () => {
      refresh.disabled = true;
      await refreshState();
      updateFabStatus();
      render();
    };
  }

  // ---- Offline ----
  function renderOffline() {
    return `
      <div class="astral-offline">
        <h3>AstralHub não detectado</h3>
        <p>
          O plugin precisa do AstralHub rodando em <code>127.0.0.1:4319</code>.
          Baixe o executável, abra, e clique em "Tentar de novo".
        </p>
        <div class="astral-row" style="justify-content:center">
          <button class="astral-btn astral-btn-primary" data-action="retry">Tentar de novo</button>
          <button class="astral-btn" data-action="download">Baixar AstralHub</button>
        </div>
      </div>
    `;
  }

  function bindOfflineActions() {
    const retry = bodyEl.querySelector('[data-action="retry"]');
    if (retry) retry.onclick = async () => {
      retry.disabled = true; retry.textContent = "Verificando…";
      await refreshState(); updateFabStatus(); render();
    };
    const dl = bodyEl.querySelector('[data-action="download"]');
    if (dl) dl.onclick = () => openExternal("https://github.com/saimuelbr/astralhub/releases");
  }

  // ========================================================================
  // helpers
  // ========================================================================

  function modelsByProvider() {
    const buckets = new Map();
    for (const m of state.models) {
      const key = (m.owned_by || m.provider || "outros").toLowerCase();
      if (!buckets.has(key)) buckets.set(key, []);
      buckets.get(key).push(m);
    }
    return Array.from(buckets.entries()).sort((a, b) => a[0].localeCompare(b[0]));
  }

  function escapeHtml(s) {
    return String(s == null ? "" : s)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function formatNum(n) {
    n = Number(n || 0);
    if (n >= 1e6) return (n / 1e6).toFixed(1) + "M";
    if (n >= 1e3) return (n / 1e3).toFixed(0) + "k";
    return String(n);
  }

  function formatUptime(secs) {
    if (secs < 60) return secs + "s";
    if (secs < 3600) return Math.floor(secs / 60) + "m";
    if (secs < 86400) return Math.floor(secs / 3600) + "h " + Math.floor((secs % 3600) / 60) + "m";
    return Math.floor(secs / 86400) + "d";
  }

  // ========================================================================
  // boot
  // ========================================================================

  function boot() {
    mountFab();
    refreshState().then(updateFabStatus);
    state.pollTimer = setInterval(() => refreshState().then(() => {
      updateFabStatus();
      if (bodyEl) render();
    }), POLL_INTERVAL);
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", boot, { once: true });
  } else {
    boot();
  }
})();
