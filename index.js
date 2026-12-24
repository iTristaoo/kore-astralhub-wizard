// AstralHub Bridge · plugin Kore que adiciona o AstralHub como provider do
// OpenCode em 1 clique: lê o config atual via opencode:///api/config, faz
// merge dos blocos "astralhub" (modelos individuais) e "astralhub-combos"
// (combos em /combos/v1) com o que o AstralHub expoe ao vivo, e escreve de
// volta via opencode:///api/experimental/fs/write.
//
// O protocolo opencode:// é registrado pelo Kore como CORS-enabled e
// authenticated (ver desktop-DzHXYLI2.js no app.asar). Esse é o mesmo canal
// que a UI oficial do Kore usa pra falar com o OpenCode in-process.
//
// O admin do AstralHub (:4319/api/*) rejeita Origin cross-origin, então contas
// e provedores são configurados pelo proxy loopback do daemon do Kore
// (/api/astral/* → allowlist de rotas em source/src/kore_daemon.py).

(() => {
  "use strict";

  const PLUGIN_ID = "kore-astralhub-wizard";
  const ASTRAL_BASE = "http://127.0.0.1:4319";
  const OPENCODE_BASE = "opencode:///api";
  const POLL_INTERVAL = 20000;
  const PROVIDER_ID = "astralhub";

  const PROVIDER_LABEL = {
    opencode: "OpenCode",
    tokenharbor: "TokenHarbor",
    nvidia: "NVIDIA NIM",
    sandbase: "SandBase",
    tokenrouter: "TokenRouter",
    numes: "Numes.ai",
    ccode: "CCode",
  };

  const PROVIDER_ORDER = ["opencode", "tokenharbor", "nvidia", "sandbase", "tokenrouter", "numes", "ccode"];

  // Limites de contas por provedor (docs/FULL-GUIDELINE.md) — [recomendadas, máximo].
  const PROVIDER_LIMITS = {
    opencode: [4, 6],
    tokenharbor: [5, 7],
    nvidia: [2, 3],
    sandbase: [2, 4],
    tokenrouter: [2, 3],
    numes: [1, 2],
    ccode: [2, 4],
  };

  // Base URLs padrão do gateway do AstralHub (astral-core/src/config.rs) — só placeholder/hint.
  const PROVIDER_DEFAULT_URL = {
    opencode: "https://opencode.ai/inference",
    tokenharbor: "https://tokenharbor.ai/v1",
    nvidia: "https://integrate.api.nvidia.com/v1",
    sandbase: "https://api.sandbase.ai/v1",
    tokenrouter: "https://api.tokenrouter.com/v1",
    numes: "https://api.numes.ai/api/v1",
    ccode: "https://api.ccode.si/v1",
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
    accounts: [],            // GET /api/astral/accounts (proxy do daemon)
    providers: [],           // GET /api/astral/providers (proxy do daemon)
    accountsLoaded: false,
    accountsLoading: false,
    accountsError: null,     // último erro do proxy de contas
    feedback: null,          // { kind: "good"|"bad", text } do último Ação
    editingId: null,         // conta com form de edição inline aberto
    confirmDeleteId: null,   // exclusão em duas etapas
    acctDirty: false,        // input em edição: o poll não re-renderiza por cima
    openProvider: null,      // <details> de estratégia aberto
    drafts: {},              // rascunho por form (sobrevive a re-render)
    login: { session: null, status: "idle", message: "", busy: false },
    loginTimer: null,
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

  function buildCombosBlock(combos) {
    const models = {};
    for (const c of combos || []) {
      if (!c) continue;
      const id = c.id || c.name;
      if (!id) continue;
      models[id] = { name: c.name || id };
    }
    if (!Object.keys(models).length) return null;
    return {
      name: "AstralHub Combos",
      package: "@ai-sdk/openai-compatible",
      settings: {
        baseURL: `${ASTRAL_BASE}/combos/v1`,
        apiKey: "astral-local",
      },
      models,
    };
  }

  // Tenta instalar via opencode:///api/* (só funciona em dev/local builds do Kore —
  // no release atual a feature "opencode_api" tá off, então cai no fallback).
  async function tryAutoInstall() {
    const cfg = await readOpenCodeConfig();
    if (!cfg) return null; // sem acesso → cai no fallback manual
    const newInfo = deepClone(cfg.info);
    if (!newInfo.providers || typeof newInfo.providers !== "object") newInfo.providers = {};
    const newBlock = buildProviderBlock();
    const prev = newInfo.providers[PROVIDER_ID];
    if (prev && prev.settings && typeof prev.settings.apiKey === "string" && prev.settings.apiKey.trim()) {
      newBlock.settings.apiKey = prev.settings.apiKey;
    }
    newInfo.providers[PROVIDER_ID] = newBlock;

    // Combos: lista vazia remove o bloco antigo; falha de rede preserva o que ja existia.
    let combosList = null;
    try {
      const c = await astralGet("/combos/v1/models");
      if (c && Array.isArray(c.data)) combosList = c.data;
    } catch {}
    if (combosList && combosList.length) {
      const comboBlock = buildCombosBlock(combosList);
      const prevCombos = newInfo.providers["astralhub-combos"];
      if (comboBlock && prevCombos && prevCombos.settings && typeof prevCombos.settings.apiKey === "string" && prevCombos.settings.apiKey.trim()) {
        comboBlock.settings.apiKey = prevCombos.settings.apiKey;
      }
      if (comboBlock) newInfo.providers["astralhub-combos"] = comboBlock;
    } else if (combosList && newInfo.providers["astralhub-combos"]) {
      delete newInfo.providers["astralhub-combos"];
    }

    const text = JSON.stringify(newInfo, null, 2) + "\n";
    try {
      await ocWriteFile(cfg.path, text);
      return { path: cfg.path, modelsCount: Object.keys(newBlock.models).length };
    } catch {
      return null;
    }
  }

  // Snippet pra colar dentro de "providers": {…} no opencode.json.
  function configSnippetAsText() {
    return JSON.stringify({ [PROVIDER_ID]: buildProviderBlock() }, null, 2);
  }

  async function copyConfigSnippet() {
    const text = configSnippetAsText();
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      return false;
    }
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
    fabEl.innerHTML = '<span class="astral-fab-logo">A</span><span>AstralHub</span><span class="astral-dot"></span>';
    fabEl.onclick = openModal;
    document.body.appendChild(fabEl);
    if (typeof kore.registerCleanup === "function") {
      kore.registerCleanup(() => {
        try { fabEl && fabEl.remove(); } catch {}
        try { backdropEl && backdropEl.remove(); } catch {}
        if (state.pollTimer) clearInterval(state.pollTimer);
        if (state.loginTimer) clearInterval(state.loginTimer);
      });
    }
  }

  function updateFabStatus() {
    if (!fabEl) return;
    fabEl.classList.toggle("astral-online", state.online);
    fabEl.title = state.online
      ? `AstralHub online · ${state.models.length} modelos`
      : "AstralHub offline";
  }

  // ========================================================================
  // Modal + abas
  // ========================================================================

  // SVG icons (sem emoji — segue o padrao Kore)
  const ICONS = {
    install: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>',
    models:  '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="7" height="7"/><rect x="14" y="3" width="7" height="7"/><rect x="14" y="14" width="7" height="7"/><rect x="3" y="14" width="7" height="7"/></svg>',
    guide:   '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20"/><path d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z"/></svg>',
    status:  '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M22 12h-4l-3 9L9 3l-3 9H2"/></svg>',
    accounts:'<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M22 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/></svg>',
    close:   '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>',
    external:'<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/><polyline points="15 3 21 3 21 9"/><line x1="10" y1="14" x2="21" y2="3"/></svg>',
    refresh: '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><polyline points="23 4 23 10 17 10"/><path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10"/></svg>',
  };

  const TABS = [
    { id: "install",  label: "Instalar", icon: ICONS.install  },
    { id: "accounts", label: "Contas",   icon: ICONS.accounts },
    { id: "models",   label: "Modelos",  icon: ICONS.models   },
    { id: "guide",    label: "Guia",     icon: ICONS.guide    },
    { id: "status",   label: "Status",   icon: ICONS.status   },
  ];

  function openModal() {
    if (backdropEl) return;
    backdropEl = document.createElement("div");
    backdropEl.id = "astral-backdrop";
    backdropEl.onclick = (e) => { if (e.target === backdropEl) closeModal(); };

    const modal = document.createElement("div");
    modal.id = "astral-modal";
    modal.innerHTML = `
      <div class="astral-side">
        <div class="astral-brand">
          <div class="astral-logo">A</div>
          <div class="astral-brand-name">AstralHub</div>
          <div class="astral-brand-ver">v1.8.1</div>
        </div>
        <div class="astral-side-nav">
          ${TABS.map(t => `
            <button class="astral-side-btn" data-tab="${t.id}" type="button">
              <span class="astral-side-icon">${t.icon}</span>
              <span>${t.label}</span>
            </button>
          `).join("")}
        </div>

        <div class="astral-side-status" id="astral-side-status"></div>

        <div class="astral-side-foot">
          <div class="astral-side-foot-row">
            <span class="astral-side-foot-tag">por</span>
            <strong>iTristaoo</strong>
          </div>
          <a href="#" data-action="open-repo" class="astral-side-foot-link">
            <span>Repositório</span>
            ${ICONS.external}
          </a>
        </div>
      </div>
      <div class="astral-main">
        <div class="astral-main-head">
          <div>
            <h2 id="astral-main-title">Instalar</h2>
            <small id="astral-main-sub">Adicione o AstralHub como provider do OpenCode</small>
          </div>
          <button class="astral-close" type="button" aria-label="Fechar">${ICONS.close}</button>
        </div>
        <div class="astral-scroll" id="astral-body"></div>
      </div>
    `;
    backdropEl.appendChild(modal);
    document.body.appendChild(backdropEl);
    bodyEl = modal.querySelector("#astral-body");
    modal.querySelector(".astral-close").onclick = closeModal;
    for (const btn of modal.querySelectorAll(".astral-side-btn")) {
      btn.onclick = () => {
        const next = btn.dataset.tab;
        if (next === "accounts") {
          // Sincroniza um login OpenCode que possa ter ficado em andamento
          // enquanto outra aba estava aberta (o polling continua global).
          openAccountsTab();
          return;
        }
        state.editingId = null;
        state.confirmDeleteId = null;
        state.acctDirty = false;
        state.drafts = {};
        activeTab = next;
        render();
      };
    }
    const repoLink = modal.querySelector('[data-action="open-repo"]');
    if (repoLink) repoLink.onclick = (e) => { e.preventDefault(); openExternal("https://github.com/iTristaoo/kore-astralhub-wizard"); };

    document.addEventListener("keydown", onEscape);
    refreshState().then(() => { updateFabStatus(); render(); });
    render();
  }

  const TAB_TITLES = {
    install:  ["Instalar", "Adicione o AstralHub como provider do OpenCode"],
    accounts: ["Contas", "Contas, estratégias e rotas dos provedores no AstralHub"],
    models:   ["Modelos", "Catálogo ao vivo do AstralHub local"],
    guide:    ["Guia", "Configurar contas, WARP e combos no AstralHub"],
    status:   ["Status", "Diagnóstico do AstralHub e do OpenCode"],
  };

  function closeModal() {
    stopLoginPoll();
    state.editingId = null;
    state.confirmDeleteId = null;
    state.acctDirty = false;
    state.drafts = {};
    if (backdropEl) { backdropEl.remove(); backdropEl = null; bodyEl = null; }
    document.removeEventListener("keydown", onEscape);
  }

  function onEscape(e) { if (e.key === "Escape") closeModal(); }

  function render() {
    if (!bodyEl) return;
    const sides = backdropEl.querySelectorAll(".astral-side-btn");
    for (const t of sides) t.setAttribute("aria-selected", String(t.dataset.tab === activeTab));

    const [title, sub] = TAB_TITLES[activeTab] || ["AstralHub Bridge", ""];
    const titleEl = backdropEl.querySelector("#astral-main-title");
    const subEl = backdropEl.querySelector("#astral-main-sub");
    if (titleEl) titleEl.textContent = title;
    if (subEl) subEl.textContent = sub;

    renderSideStatus();

    bodyEl.oninput = null;
    bodyEl.onchange = null;

    if (!state.online && activeTab !== "install") {
      bodyEl.innerHTML = renderOffline();
      bindOfflineActions();
      return;
    }
    if (activeTab === "install")   { bodyEl.innerHTML = renderInstall();  bindInstallActions();  return; }
    if (activeTab === "accounts")  { bodyEl.innerHTML = renderAccounts(); bindAccountsActions(); return; }
    if (activeTab === "models")    { bodyEl.innerHTML = renderModels();   bindModelsActions();   return; }
    if (activeTab === "guide")     { bodyEl.innerHTML = renderGuide();    bindGuideActions();    return; }
    if (activeTab === "status")    { bodyEl.innerHTML = renderStatus();   bindStatusActions();   return; }
  }

  // ---- Guia (PT-BR) ----
  function renderGuide() {
    const providers = [
      {
        id: "opencode",
        name: "OpenCode",
        signup: "https://opencode.ai/console/",
        create: "Login com Google (recomendado). Crie as contas no site antes de adicionar ao AstralHub.",
        recommended: 4,
        max: 6,
        strategy: "fallback",
        quota: "Cota diária individual por conta; reseta 24h após atingir o limite.",
        routing: "Conta 1 direta + contas 2–6 em WARP 1–5 (uma rota diferente por conta).",
        tip: "Fallback: queima a conta 1 antes de tocar nas reservas. Não passe de 6 contas — acima do limite o provider pode detectar abuso e bloquear seu acesso por vários dias.",
      },
      {
        id: "tokenharbor",
        name: "TokenHarbor",
        signup: "https://tokenharbor.ai",
        create: "Login com Google — único método funcional no momento.",
        recommended: 5,
        max: 7,
        strategy: "round-robin",
        quota: "Cota semanal grande, reset a cada 7 dias.",
        routing: "3 contas diretas + 4 contas em WARP 1–4.",
        tip: "Round-robin distribui a carga entre as 5 contas e dura a semana inteira. Acima de 7 contas o provider pode desativar contas e marcar seu IP/fingerprint em blacklist.",
      },
      {
        id: "nvidia",
        name: "NVIDIA NIM (build.nvidia.com)",
        signup: "https://build.nvidia.com/",
        create: "Cadastro com e-mail + senha e confirmação por telefone (único método atual).",
        recommended: 2,
        max: 3,
        strategy: "round-robin",
        quota: "40 requests/min por API key.",
        routing: "Conta 1 direta + contas 2–3 em WARP 1–2.",
        tip: "Round-robin resolve o teto de 40/min. Até 3 contas é tranquilo; acima disso começa o risco de bloqueio. Modelos Nemotron, Inkling e Minimax vêm daqui.",
      },
      {
        id: "sandbase",
        name: "SandBase",
        signup: "https://www.sandbase.ai",
        create: "Login com Google (recomendado).",
        recommended: 2,
        max: 4,
        strategy: "fallback",
        quota: "Cota diária gratuita generosa.",
        routing: "Conta 1 direta + contas 2–4 em WARP 1–3.",
        tip: "Fallback: usa a conta 1 até quebrar e só então vai pras reservas. Não passe de 4 contas — não é necessário e aumenta o risco de bloqueio.",
      },
      {
        id: "tokenrouter",
        name: "TokenRouter",
        signup: "https://www.tokenrouter.com",
        create: "Login com Google (recomendado).",
        recommended: 2,
        max: 3,
        strategy: "round-robin",
        quota: "Cota diária gratuita bem generosa.",
        routing: "Conta 1 direta + contas 2–3 em WARP 1–2.",
        tip: "Com 2 contas em round-robin você raramente bate o teto. Acima do recomendado há risco de ban por atividade abusiva.",
      },
      {
        id: "numes",
        name: "Numes.ai",
        signup: "https://numes.ai",
        create: "Login com Google.",
        recommended: 1,
        max: 2,
        strategy: "fallback",
        quota: "Incerta — provider extremamente instável.",
        routing: "Conta 1 direta + conta 2 em WARP 1.",
        tip: "Use como último recurso no combo. Não passe de 2 contas — acima do máximo há risco de ban.",
      },
      {
        id: "ccode",
        name: "CCode",
        signup: "https://ccode.si",
        create: "Login com GitHub (único método funcional — sem GitHub não recebe o saldo mensal).",
        recommended: 2,
        max: 4,
        strategy: "fallback",
        quota: "US$ 10/mês por conta (US$ 2 a cada 5h, US$ 5/semana, US$ 10/mês).",
        routing: "Conta 1 direta + contas 2–4 em WARP 1–3.",
        tip: "Fallback com no máximo 4 contas. Em testes, passar do máximo causou blacklist permanente do fingerprint e da faixa de IP.",
      },
    ];

    const faq = [
      {
        q: "O que eu preciso fazer para usar no Kore?",
        tag: "comece aqui",
        a: `<p>O plugin só conecta o AstralHub ao OpenCode — <strong>ele não vem com cota pronta</strong>. Você precisa <strong>configurar as contas dos provedores no AstralHub</strong> (criar as contas, adicionar cada uma e atribuir uma rota), porque é de lá que sai toda a quota. Sem contas configuradas o <code>/v1/models</code> fica vazio e nada aparece no seletor do OpenCode.</p>
            <p>Dá pra fazer isso pela <strong>aba Contas</strong> do próprio plugin (adicionar, editar, testar, ativar/desativar e escolher rota e estratégia de cada provedor) ou pela interface do AstralHub. O AstralHub precisa estar aberto em <code>127.0.0.1:4319</code>. Combos e rotação de WARP continuam sendo criados dentro do app do AstralHub.</p>
            <p>Depois de configurar as contas, volte na aba <strong>Instalar</strong> e rode o <strong>auto-sync</strong> (ou o <code>install.bat</code>) pra regravar o <code>opencode.json</code> com os modelos e os combos novos.</p>`,
      },
      {
        q: "Como eu configuro as contas?",
        tag: "contas & rotas",
        a: `<p>Na <strong>aba Contas</strong> do plugin (ou na interface do AstralHub), para <strong>cada provedor</strong>:</p>
            <ol class="astral-guide-ol">
              <li>Crie a conta no site do provedor (o método recomendado está em cada cartão abaixo).</li>
              <li>Adicione a conta e escolha a <strong>estratégia de uso</strong> do provedor: <em>round-robin</em> (alterna as contas) ou <em>fallback</em> (só vai pra próxima quando a atual quebra). No plugin: selecione o provedor em <strong>Adicionar conta</strong>, cole a API key/token e clique em <strong>Adicionar conta</strong>; em OpenCode dá pra usar também o <strong>Entrar com OpenCode</strong> (login por código no navegador, sem colar token).</li>
              <li>Atribua uma <strong>rota de requisição</strong> por conta — <em>Direta</em> ou <em>WARP 1–5</em> — seguindo o mapa do cartão. Nunca duas contas do mesmo provedor na mesma rota.</li>
              <li>Clique em <strong>Testar</strong> na conta: se ficar verde, está ativa.</li>
            </ol>
            <p>Respeite o número máximo de contas de cada provedor: passar do máximo é a principal causa de flag, restrição e ban. Quando todas as contas de um provedor baterem o limite, pare — não adicione mais contas.</p>`,
      },
      {
        q: "Como posso aumentar o meu tempo de uso?",
        tag: "combos",
        a: `<p>Use os <strong>Combos</strong> do AstralHub: um combo junta vários modelos/contas atrás de um único nome de modelo (um "modelo virtual"). Ao escolher esse nome no OpenCode, o AstralHub distribui as requisições entre os membros do combo conforme a estratégia:</p>
            <ul class="astral-guide-ul">
              <li><strong>Round-robin</strong> — alterna entre todos os membros (recomendado). Multiplica a cota efetiva: 3 contas × 1000 req = 3000 req.</li>
              <li><strong>Fallback</strong> — usa o primeiro até quebrar e passa pro próximo; preserva as reservas.</li>
            </ul>
            <p>Monte um combo em <strong>round-robin</strong> juntando provedores com cotas complementares (ex.: TokenHarbor semanal + NVIDIA 40 req/min + TokenRouter diária). Assim nenhuma conta carrega o tráfego sozinha e o tempo de uso sobe bastante.</p>`,
      },
      {
        q: "O uso é infinito?",
        tag: "expectativa real",
        a: `<p><strong>Não.</strong> O AstralHub não foi feito pra entregar uma falsa promessa de uso infinito — isso seria totalmente instável e só causa dor de cabeça e estresse. Ele foi construído pra te dar uma experiência <strong>estável, sem quedas repentinas</strong>, aproveitando ao máximo o tempo de uso sem sofrer com limites pequenos.</p>
            <p>Tempo médio de uso configurando <strong>todos os provedores</strong> como está neste guia e usando os <strong>Combos</strong> nativos do app: <strong>8–12 horas</strong>.</p>`,
      },
      {
        q: "Para usar o plugin eu preciso do AstralHub instalado?",
        tag: "requisito",
        a: `<p><strong>Sim.</strong> O plugin não substitui o AstralHub — é preciso tê-lo instalado no mesmo computador e <strong>mantê-lo em execução</strong> em <code>127.0.0.1:4319</code> para o OpenCode/Kore conseguir falar com os modelos. Se o AstralHub fechar, o plugin fica offline e as requisições falham.</p>`,
      },
      {
        q: "Preciso do aplicativo Cloudflare One Client para usar o WARP?",
        tag: "atenção",
        a: `<p><strong>Não.</strong> A conexão WARP foi integrada nativamente ao AstralHub — cada sandbox tem a própria saída, isolada, e não altera o sistema. <strong>Não deixe o aplicativo da Cloudflare aberto</strong>: ele ocupa a porta que o WARP nativo do AstralHub usa, e a conexão fica bloqueada porque a porta já está em uso. Use só o AstralHub.</p>`,
      },
    ];

    const faqCards = faq.map((f) => `
      <details class="astral-guide-provider">
        <summary>
          <strong>${escapeHtml(f.q)}</strong>
          <span class="astral-tag astral-tag-ghost">${escapeHtml(f.tag)}</span>
        </summary>
        <div class="astral-guide-provider-body">${f.a}</div>
      </details>
    `).join("");

    const providerCards = providers.map((p) => `
      <details class="astral-guide-provider">
        <summary>
          <span class="astral-guide-dot" style="background: ${providerColor(p.id)}"></span>
          <strong>${escapeHtml(p.name)}</strong>
          <span class="astral-tag">${p.recommended} recomend.</span>
          <span class="astral-tag astral-tag-ghost">${p.strategy}</span>
        </summary>
        <div class="astral-guide-provider-body">
          <div class="astral-guide-row"><span class="astral-guide-row-label">Cadastro</span><span>${escapeHtml(p.create)}</span></div>
          <div class="astral-guide-row"><span class="astral-guide-row-label">Estratégia</span><span>${p.strategy === "round-robin" ? "Round-robin — alterna entre as contas" : "Fallback — usa a próxima quando a anterior quebra"}</span></div>
          <div class="astral-guide-row"><span class="astral-guide-row-label">Rota</span><span>${escapeHtml(p.routing)}</span></div>
          <div class="astral-guide-row"><span class="astral-guide-row-label">Contas</span><span>${p.recommended} recomendadas · máximo ${p.max}</span></div>
          <div class="astral-guide-row"><span class="astral-guide-row-label">Quota</span><span>${escapeHtml(p.quota)}</span></div>
          <div class="astral-guide-tip">${escapeHtml(p.tip)}</div>
          <div class="astral-row" style="margin-top:8px">
            <button class="astral-btn" data-action="open-signup" data-url="${escapeHtml(p.signup)}">Abrir cadastro ${ICONS.external}</button>
          </div>
        </div>
      </details>
    `).join("");

    return `
      <div class="astral-card">
        <div class="astral-card-head">
          <h3>Perguntas frequentes</h3>
          <span class="astral-tag astral-tag-ghost">FAQ oficial</span>
        </div>
        <p class="astral-sub">
          Baseado no guia oficial atualizado do AstralHub (<code>docs/FULL-GUIDELINE.md</code>).
          Clique em cada pergunta pra abrir a resposta.
        </p>
        ${faqCards}
      </div>

      <div class="astral-card">
        <div class="astral-card-title">Visão geral</div>
        <div class="astral-hint">
          O <strong>AstralHub</strong> junta <strong>7 providers gratuitos</strong> de LLM num só
          endpoint OpenAI-compatível (<code>${ASTRAL_BASE}/v1</code>). Pra você usar bem:
          <ol class="astral-guide-ol">
            <li><strong>Instale e mantenha o AstralHub aberto</strong> (<code>127.0.0.1:4319</code>) — o plugin não substitui o app</li>
            <li>Crie <strong>contas</strong> em cada provider e adicione no AstralHub — pela aba <strong>Contas</strong> do plugin ou pela interface do app (o plugin não cria contas nos sites)</li>
            <li>Cada conta ganha uma <strong>rota</strong>: rota direta ou um dos 5 sandboxes <strong>WARP</strong> (IPs diferentes)</li>
            <li>Combina várias contas num <strong>combo</strong> — vira um "modelo virtual" com estratégia
              <em>round-robin</em> (distribui) ou <em>fallback</em> (usa a próxima quando a anterior quebra)</li>
          </ol>
        </div>
      </div>

      <div class="astral-card">
        <div class="astral-card-head">
          <h3>Endpoints locais</h3>
          <span class="astral-tag astral-tag-ghost">127.0.0.1:4319</span>
        </div>
        <p class="astral-sub">
          O plugin já conecta o OpenCode na URL global. Se outro agente for usar o AstralHub, estas são as três formas de apontar:
        </p>
        <div class="astral-guide-row"><span class="astral-guide-row-label">Global</span><span><code>${ASTRAL_BASE}/v1</code> — todos os providers, modelos listados uma vez</span></div>
        <div class="astral-guide-row"><span class="astral-guide-row-label">Provider</span><span><code>${ASTRAL_BASE}/&lt;provider&gt;/v1</code> — <code>opencode</code>, <code>tokenharbor</code>, <code>nvidia</code>, <code>sandbase</code>, <code>tokenrouter</code>, <code>numes</code>, <code>ccode</code></span></div>
        <div class="astral-guide-row"><span class="astral-guide-row-label">Combos</span><span><code>${ASTRAL_BASE}/combos/v1</code> — só nomes de combo</span></div>
        <div class="astral-row" style="margin-top:8px">
          <button class="astral-btn" data-action="open-signup" data-url="https://github.com/saimuelbr/astralhub/blob/main/docs/FULL-GUIDELINE.md">Ver guia oficial completo ${ICONS.external}</button>
        </div>
      </div>

      <div class="astral-card">
        <div class="astral-card-title">Direto vs WARP — quando usar cada</div>
        <div class="astral-hint">
          Cada provider costuma identificar você pelo <strong>IP + token da conta</strong>. Se você tem 3 contas
          e todas saem pelo seu IP real, o provider pode ligar uma à outra e cortar todas de uma vez.
          Os <strong>WARP sandboxes</strong> (WARP 1-5) do AstralHub dão IPs diferentes pra cada conta.
        </div>
        <ul class="astral-guide-ul">
          <li><strong>Rota direta</strong>: use pra <strong>1 conta por provider</strong>, a principal. Zero latência extra.</li>
          <li><strong>WARP 1 a 5</strong>: contas adicionais do mesmo provider — cada uma em um WARP diferente.
            Nunca ponha 2 contas do mesmo provider no mesmo WARP.</li>
          <li><strong>Máximo de 5 conexões WARP simultâneas</strong> — cada uma é um sandbox isolado com IP próprio e não afeta o seu sistema.</li>
          <li><strong>Sem app da Cloudflare</strong>: o WARP é nativo do AstralHub. Não deixe o Cloudflare One Client aberto — ele ocupa a porta que o WARP do AstralHub usa e impede a conexão.</li>
          <li><strong>Rotacionar WARP</strong>: no AstralHub, botão "Rotate WARP" troca o IP das sandboxes.
            Vale rodar 1x por dia ou quando sentir que bateu rate-limit cedo.</li>
        </ul>
      </div>

      <div class="astral-card">
        <div class="astral-card-title">Providers suportados</div>
        <div class="astral-hint" style="margin-bottom: 10px">Clique em cada um pra expandir cadastro, estratégia, rotas, limite de contas e quota.</div>
        ${providerCards}
      </div>

      <div class="astral-card">
        <div class="astral-card-head">
          <h3>Combos — round-robin vs fallback</h3>
          <span class="astral-tag">recomendado: round-robin</span>
        </div>
        <p class="astral-sub">
          Um <strong>combo</strong> é um modelo virtual que o AstralHub expõe no <code>/v1/models</code>
          combinando várias contas. Você escolhe esse combo no OpenCode em vez de um modelo cru.
        </p>
        <div class="astral-grid-2">
          <div class="astral-stat-card">
            <div class="astral-card-head">
              <h3>Round-robin</h3>
            </div>
            <p class="astral-sub">Distribui requests entre as contas, uma por vez.</p>
            <ul class="astral-guide-ul">
              <li><strong>Pra quê</strong>: multiplicar a quota efetiva (3 contas × 1000 reqs = 3000 reqs)</li>
              <li><strong>Use em</strong>: TokenHarbor, NVIDIA, TokenRouter</li>
              <li><strong>Trade-off</strong>: se 1 conta quebrar, 1/3 dos requests falham</li>
            </ul>
          </div>
          <div class="astral-stat-card">
            <div class="astral-card-head">
              <h3>Fallback</h3>
            </div>
            <p class="astral-sub">Usa a conta 1 até quebrar, aí vai pra 2, depois 3…</p>
            <ul class="astral-guide-ul">
              <li><strong>Pra quê</strong>: queimar a conta 1 antes de tocar nas reservas</li>
              <li><strong>Use em</strong>: OpenCode, SandBase, Numes, CCode</li>
              <li><strong>Trade-off</strong>: a conta 1 queima rápido</li>
            </ul>
          </div>
        </div>
        <p class="astral-sub" style="margin-top:12px">
          <strong>Receita boa pra quem tá começando</strong>: 1 combo "mix-free" em round-robin
          juntando TokenHarbor + NVIDIA + TokenRouter (os 3 generosos). Pra pico, 1 combo "burst"
          em fallback com OpenCode + SandBase. CCode e Numes só se precisar.
        </p>
        <p class="astral-sub" style="margin-top:8px">
          Configurando <strong>todos os provedores</strong> como no guia e usando Combos, a média de uso fica em <strong>8–12 horas</strong> — não existe uso infinito.
        </p>
      </div>

      <div class="astral-card">
        <div class="astral-card-title">Passo-a-passo recomendado</div>
        <ol class="astral-guide-ol">
          <li>Instale e abra o AstralHub (<code>127.0.0.1:4319</code>) — o ponto do botão flutuante fica verde. Ele precisa ficar aberto junto com o Kore</li>
          <li>Crie <strong>1 conta de cada</strong> provider pra começar; não precisa das 7 de uma vez (método de cadastro em cada cartão acima)</li>
          <li>Adicione as contas na aba <strong>Contas</strong> do plugin (ou no AstralHub) e atribua a rota de cada uma: a primeira em "direto", as próximas em WARP 1, 2…</li>
          <li>Clique em <strong>Testar</strong> em cada conta — se der verde, tá ativa</li>
          <li>Crie 1 combo em round-robin pros providers generosos (TokenHarbor + NVIDIA + TokenRouter)</li>
          <li>Volte na aba <strong>Instalar</strong> do plugin → baixe e rode o <strong>auto-sync</strong> (ou o <code>install.bat</code>) pra atualizar o <code>opencode.json</code> com os modelos individuais e os combos</li>
          <li>Abra conversa nova no OpenCode → selecione um modelo do grupo <strong>AstralHub (Kore)</strong> ou o combo no grupo <strong>AstralHub Combos</strong></li>
        </ol>
      </div>

      <div class="astral-card">
        <div class="astral-card-title">Regras de ouro (guia oficial)</div>
        <ol class="astral-guide-ol">
          <li><strong>Respeite o máximo de contas de cada provider</strong> — passar do limite é a causa número 1 de flag, restrição e ban.</li>
          <li><strong>Espalhe as contas em rotas diferentes</strong> como o mapa de cada provider manda. Não rode todas pelo mesmo IP.</li>
          <li><strong>Quando todas as contas de um provider baterem o limite, pare</strong> — não adicione mais contas pra caçar cota.</li>
          <li><strong>No máximo 5 conexões WARP simultâneas.</strong></li>
          <li><strong>Crie as contas no site do provider primeiro</strong>, depois adicione na aba Contas do plugin (ou no AstralHub) com a estratégia e a rota recomendadas.</li>
          <li><strong>Prefira Combos</strong> a adicionar mais contas a um único provider.</li>
        </ol>
      </div>

      <div class="astral-card">
        <div class="astral-card-title">Problemas comuns</div>
        <ul class="astral-guide-ul">
          <li><strong>"AstralHub não detectado"</strong>: confira se o executável tá rodando e que a porta 4319 tá livre (não tem outro app usando).</li>
          <li><strong>WARP não conecta</strong>: feche o aplicativo da Cloudflare (One Client) — ele ocupa a porta que o WARP nativo do AstralHub usa.</li>
          <li><strong>Modelos no OpenCode somem</strong>: você reinstalou o plugin ou o <code>opencode.json</code> foi sobrescrito. Clique em Instalar de novo — é idempotente.</li>
          <li><strong>Erro 429 (rate limit)</strong>: a conta ativa queimou. Se for combo round-robin, o AstralHub pula sozinho pra próxima. Em fallback, idem. Se for conta única, rotacione o WARP ou troque de conta.</li>
          <li><strong>Erro 401 (unauthorized)</strong>: a API key da conta é inválida ou expirou. Recrie no painel do provider e atualize no AstralHub — exclua a conta antiga e adicione a nova na aba Contas do plugin.</li>
          <li><strong>Aba Contas offline ou "proxy ausente"</strong>: o AstralHub precisa estar aberto em <code>127.0.0.1:4319</code>, e o daemon do Kore em execução precisa ser o build com o proxy <code>/api/astral/*</code>. Atualize o Kore/plugin e reabra o painel.</li>
          <li><strong>Resposta muito lenta</strong>: o WARP tem overhead; se a conta direta não tem problema de rate-limit, use ela em rota direta pra latência menor.</li>
        </ul>
      </div>
    `;
  }

  // ========================================================================
  // Contas (proxy loopback do daemon: /api/astral/* → 127.0.0.1:4319/api/*)
  // ========================================================================

  async function astralProxy(method, path, body) {
    const base = (kore && kore.apiBase) || "http://127.0.0.1:41990";
    const init = { method, headers: {} };
    if (body !== undefined) {
      init.headers["Content-Type"] = "application/json";
      init.body = JSON.stringify(body);
    }
    let res;
    try {
      res = await fetch(base + "/api/astral" + path, init);
    } catch (e) {
      return {
        ok: false, status: 0, code: "daemon_offline",
        message: "O daemon do Kore não respondeu em " + base + ". Reinicie o Kore e tente de novo.",
      };
    }
    const viaProxy = res.headers.get("X-Kore-Astral-Proxy") === "1";
    let data = null;
    const text = await res.text().catch(() => "");
    if (text) { try { data = JSON.parse(text); } catch { data = null; } }
    if (res.ok) return { ok: true, status: res.status, data };
    if (!viaProxy && res.status === 404) {
      return {
        ok: false, status: 404, code: "proxy_missing",
        message: "O daemon do Kore em execução não tem o proxy /api/astral/*. Feche o Kore e abra o build atualizado.",
      };
    }
    const errObj = data && typeof data.error === "object" && data.error ? data.error : null;
    const message = (errObj && errObj.message)
      || (typeof (data && data.error) === "string" ? data.error : "")
      || (data && data.message)
      || ("HTTP " + res.status);
    const code = (errObj && errObj.code) || (data && data.code) || ("http_" + res.status);
    return { ok: false, status: res.status, code, message };
  }

  function astralErrText(r) {
    if (!r) return "Erro desconhecido.";
    if (r.code === "quota_locked") {
      return "Bloqueada por cota gratuita: " + r.message + " (o AstralHub reativa sozinho no reset).";
    }
    if (r.code === "astral_offline") return "AstralHub offline ou inacessível em 127.0.0.1:4319 — abra o app.";
    if (r.code === "astral_timeout") return "O AstralHub não respondeu a tempo.";
    return r.message || ("HTTP " + (r.status || "?"));
  }

  function setFeedback(kind, text) {
    state.feedback = { kind, text: String(text || "") };
  }

  async function loadAccounts() {
    state.accountsLoading = true;
    let acc;
    let prov;
    try {
      [acc, prov] = await Promise.all([
        astralProxy("GET", "/accounts"),
        astralProxy("GET", "/providers"),
      ]);
    } finally {
      state.accountsLoading = false;
      state.accountsLoaded = true;
    }
    if (acc && acc.ok && Array.isArray(acc.data)) state.accounts = acc.data;
    if (prov && prov.ok && Array.isArray(prov.data)) state.providers = prov.data;
    state.accountsError = (acc && !acc.ok) ? acc : ((prov && !prov.ok) ? prov : null);
    return state.accountsError;
  }

  function warpOptions() {
    const list = state.health && state.health.warp && Array.isArray(state.health.warp.instances)
      ? state.health.warp.instances : [];
    return list.filter((w) => w && w.id && w.enabled !== false).map((w) => String(w.id));
  }

  function routeValueOf(a) {
    if (!a) return "auto";
    if (a.route === "warp") return a.warpId ? String(a.warpId) : "warp";
    if (a.route === "direct") return "direct";
    return "auto";
  }

  function routeLabelOf(a) {
    if (!a) return "Auto";
    if (a.route === "warp") return a.warpId ? "WARP " + String(a.warpId).replace(/^warp-?/i, "") : "WARP padrão";
    if (a.route === "direct") return "Direta";
    return "Auto";
  }

  function routeLabelText(patch) {
    if (!patch) return "";
    if (patch.route === "warp") return patch.warpId ? "WARP " + patch.warpId : "WARP padrão";
    if (patch.route === "direct") return "Direta";
    return "Auto";
  }

  function routeToPatch(value, extraWarpId) {
    if (value === "direct") return { route: "direct", warpId: null };
    if (value === "warp") return { route: "warp", warpId: null };
    if (value === "auto") return { route: "auto", warpId: null };
    const known = warpOptions();
    if (extraWarpId && !known.includes(extraWarpId)) known.push(extraWarpId);
    if (known.includes(value)) return { route: "warp", warpId: value };
    return { route: "auto", warpId: null };
  }

  function renderRouteOptions(selected, extraWarpId) {
    const warps = warpOptions();
    if (extraWarpId && !warps.includes(extraWarpId)) warps.push(extraWarpId);
    const opts = [
      ["auto", "Auto (padrão do gateway)"],
      ["direct", "Direta (IP real)"],
    ];
    if (selected === "warp") opts.push(["warp", "WARP padrão (gateway)"]);
    for (const id of warps) {
      const label = /^warp-?\d+$/i.test(id) ? "WARP " + id.replace(/^warp-?/i, "") + " (" + id + ")" : "WARP " + id;
      opts.push([id, label]);
    }
    return opts.map(([v, l]) => `<option value="${escapeHtml(v)}"${v === selected ? " selected" : ""}>${escapeHtml(l)}</option>`).join("");
  }

  function captureDraftInput(target) {
    const holder = target && target.closest ? target.closest("[data-draft-key]") : null;
    if (!holder) return;
    const field = target.getAttribute("data-field");
    if (!field) return;
    const key = holder.getAttribute("data-draft-key");
    const draft = state.drafts[key] || (state.drafts[key] = {});
    draft[field] = target.type === "checkbox" ? !!target.checked : String(target.value);
    state.acctDirty = true;
  }

  function draftField(key, field, fallback) {
    const d = state.drafts[key];
    return d && Object.prototype.hasOwnProperty.call(d, field) ? d[field] : fallback;
  }

  function draftChecked(key, field, fallback) {
    const d = state.drafts[key];
    return d && Object.prototype.hasOwnProperty.call(d, field) ? !!d[field] : !!fallback;
  }

  function parseIntInRange(raw, min, max) {
    const text = String(raw == null ? "" : raw).trim();
    if (!/^-?\d+$/.test(text)) return null;
    const n = Number(text);
    return Number.isInteger(n) && n >= min && n <= max ? n : null;
  }

  function formatRemaining(untilMs) {
    const secs = Math.max(0, Math.round((Number(untilMs) - Date.now()) / 1000));
    if (secs < 60) return secs + "s";
    if (secs < 3600) return Math.floor(secs / 60) + "m";
    if (secs < 86400) return Math.floor(secs / 3600) + "h " + Math.floor((secs % 3600) / 60) + "m";
    return Math.floor(secs / 86400) + "d";
  }

  // ---- Login device do OpenCode (POST start, GET state, POST cancel) ----

  const LOGIN_STATUS_TEXT = {
    starting: "Iniciando autorização no opencode.ai…",
    pending: "Abra o link e confirme o código no navegador.",
    validating: "Validando a conta…",
    completed: "Conta OpenCode conectada.",
    failed: "Autorização falhou.",
    expired: "Código expirou — inicie de novo.",
    canceled: "Login cancelado.",
    idle: "",
  };

  function loginActive() {
    return !!(state.login && ["starting", "pending", "validating"].includes(state.login.status));
  }

  function stopLoginPoll() {
    if (state.loginTimer) { clearInterval(state.loginTimer); state.loginTimer = null; }
  }

  function applyLoginPayload(data) {
    const d = data && typeof data === "object" ? data : {};
    const session = d.session && typeof d.session === "object" ? d.session : null;
    const status = String(d.status || (session && session.status) || "idle");
    state.login = { session, status, message: String(d.message || ""), busy: false };
    if (!["starting", "pending", "validating"].includes(status)) stopLoginPoll();
  }

  function updateLoginBox() {
    if (!bodyEl) return;
    const box = bodyEl.querySelector("#astral-login-box");
    if (!box) return;
    box.innerHTML = renderLoginBox();
    bindLoginActions(box);
  }

  async function pollLoginState() {
    const r = await astralProxy("GET", "/login/opencode/state");
    if (!r.ok) {
      stopLoginPoll();
      state.login = { session: null, status: "failed", message: astralErrText(r), busy: false };
      updateLoginBox();
      return;
    }
    const prev = state.login ? state.login.status : "idle";
    applyLoginPayload(r.data);
    if (state.login.status === "completed" && prev !== "completed") {
      stopLoginPoll();
      setFeedback("good", "Login do OpenCode concluído — conta adicionada ao AstralHub.");
      toast("Conta OpenCode adicionada");
      await loadAccounts();
      if (activeTab === "accounts") render();
      return;
    }
    updateLoginBox();
    if (!loginActive()) stopLoginPoll();
  }

  function startLoginPoll() {
    stopLoginPoll();
    state.loginTimer = setInterval(() => { pollLoginState(); }, 3000);
  }

  async function startOpenCodeLogin() {
    if (state.login && state.login.busy) return;
    state.login = { session: null, status: "starting", message: "", busy: true };
    updateLoginBox();
    const r = await astralProxy("POST", "/login/opencode/start", {});
    if (!r.ok) {
      if (r.status === 409) {
        // Já existe login em andamento no AstralHub — puxa o código atual.
        state.login = { session: null, status: "starting", message: "", busy: false };
        await pollLoginState();
      } else {
        state.login = { session: null, status: "failed", message: astralErrText(r), busy: false };
        updateLoginBox();
        return;
      }
    } else {
      applyLoginPayload(r.data);
    }
    updateLoginBox();
    if (loginActive()) startLoginPoll();
  }

  function openAccountsTab() {
    const changed = activeTab !== "accounts";
    if (changed) {
      state.accountsLoaded = false;
      state.accountsError = null;
      state.feedback = null;
      state.acctDirty = false;
      state.drafts = {};
      state.editingId = null;
      state.confirmDeleteId = null;
    }
    activeTab = "accounts";
    render();
    if (changed) syncLoginState();
  }

  async function syncLoginState() {
    const r = await astralProxy("GET", "/login/opencode/state");
    if (!r.ok) return;
    const before = state.login ? state.login.status : "idle";
    applyLoginPayload(r.data);
    if (loginActive()) {
      if (!state.loginTimer) startLoginPoll();
      updateLoginBox();
      return;
    }
    if (state.login.status === "completed" && ["starting", "pending", "validating"].includes(before)) {
      setFeedback("good", "Login do OpenCode concluído — conta adicionada ao AstralHub.");
      toast("Conta OpenCode adicionada");
      await loadAccounts();
      if (activeTab === "accounts") render();
      return;
    }
    updateLoginBox();
  }

  function renderLoginBox() {
    const lg = state.login || {};
    const ses = lg.session;
    const status = lg.status || "idle";
    if (["starting", "pending", "validating"].includes(status)) {
      const msg = LOGIN_STATUS_TEXT[status] || "Aguardando autorização…";
      const expires = ses && ses.expiresAt ? ` · expira em ${formatRemaining(ses.expiresAt)}` : "";
      const code = ses && ses.userCode ? `<div class="astral-login-code">${escapeHtml(ses.userCode)}</div>` : "";
      const url = ses && ses.verificationUri
        ? `<div class="astral-acct-meta"><code class="astral-mono">${escapeHtml(ses.verificationUri)}</code></div>` : "";
      const openBtn = ses && ses.verificationUri
        ? `<button class="astral-btn primary" type="button" data-action="login-open" data-url="${escapeHtml(ses.verificationUri)}">Abrir opencode.ai pra autorizar ${ICONS.external}</button>` : "";
      const copyBtn = ses && ses.userCode
        ? `<button class="astral-btn" type="button" data-action="login-copy" data-code="${escapeHtml(ses.userCode)}">Copiar código</button>` : "";
      return `
        <div class="astral-hint">${escapeHtml(msg + expires)}</div>
        ${code}${url}
        <div class="astral-row">
          ${openBtn}${copyBtn}
          <button class="astral-btn" type="button" data-action="login-cancel">Cancelar login</button>
        </div>
      `;
    }
    if (status === "completed") {
      return `
        <div class="astral-good">Conta conectada ao AstralHub — ela já aparece na lista de contas acima.</div>
        <div class="astral-row">
          <button class="astral-btn" type="button" data-action="login-start">Entrar com outra conta OpenCode</button>
        </div>
      `;
    }
    if (status === "failed" || status === "expired" || status === "canceled") {
      const detail = (status === "failed" && lg.message) ? ` (${lg.message})` : "";
      return `
        <div class="astral-bad">${escapeHtml(LOGIN_STATUS_TEXT[status] + detail)}</div>
        <div class="astral-row">
          <button class="astral-btn primary" type="button" data-action="login-start">Tentar de novo</button>
        </div>
      `;
    }
    return `
      <div class="astral-row">
        <button class="astral-btn primary" type="button" data-action="login-start"${lg.busy ? " disabled" : ""}>${lg.busy ? "Iniciando…" : "Entrar com OpenCode"}</button>
        <span class="astral-hint-inline">Gera o código de dispositivo no opencode.ai e salva a conta já configurada no AstralHub.</span>
      </div>
    `;
  }

  function bindLoginActions(root) {
    const start = root.querySelector('[data-action="login-start"]');
    if (start) start.onclick = () => { startOpenCodeLogin(); };
    const cancel = root.querySelector('[data-action="login-cancel"]');
    if (cancel) cancel.onclick = async () => {
      cancel.disabled = true;
      stopLoginPoll();
      const r = await astralProxy("POST", "/login/opencode/cancel", {});
      if (r.ok) state.login = { session: null, status: "canceled", message: "cancelado por você.", busy: false };
      else state.login = { session: null, status: "failed", message: astralErrText(r), busy: false };
      updateLoginBox();
    };
    const open = root.querySelector('[data-action="login-open"]');
    if (open) open.onclick = () => openExternal(open.dataset.url || "");
    const copy = root.querySelector('[data-action="login-copy"]');
    if (copy) copy.onclick = async () => {
      const code = copy.dataset.code || "";
      if (!code) return;
      try {
        await navigator.clipboard.writeText(code);
        toast("Código copiado.");
      } catch {
        toast("Não deu pra copiar — selecione o código na tela.");
      }
    };
  }

  // ---- Render da aba Contas ----

  function accountsByProvider() {
    const map = new Map();
    for (const a of state.accounts || []) {
      if (!a || !a.id) continue;
      const key = String(a.provider || "outros");
      if (!map.has(key)) map.set(key, []);
      map.get(key).push(a);
    }
    return map;
  }

  function renderAccounts() {
    if (!state.accountsLoaded) {
      return `
        <div class="astral-card">
          <div class="astral-card-title">Contas no AstralHub</div>
          <div class="astral-hint">Carregando contas e provedores pelo proxy do daemon do Kore…</div>
        </div>
      `;
    }
    if (state.accountsError) {
      return `
        <div class="astral-card">
          <div class="astral-card-head">
            <h3>Contas no AstralHub</h3>
            <span class="astral-tag astral-tag-ghost">indisponível</span>
          </div>
          <div class="astral-bad" role="alert">${escapeHtml(astralErrText(state.accountsError))}</div>
          <p class="astral-sub">
            O painel de contas fala com o AstralHub pelo proxy loopback do daemon do Kore
            (<code>/api/astral/*</code> → <code>127.0.0.1:4319/api/*</code>). Confira se o AstralHub está
            aberto e se o daemon em execução já é o build com o proxy.
          </p>
          <div class="astral-row">
            <button class="astral-btn primary" type="button" data-action="accounts-refresh">Tentar de novo</button>
            <button class="astral-btn" type="button" data-action="accounts-open-guide">Ver Guia</button>
          </div>
        </div>
      `;
    }
    const accounts = state.accounts || [];
    const grouped = accountsByProvider();
    const order = PROVIDER_ORDER.slice();
    for (const key of grouped.keys()) if (!order.includes(key)) order.push(key);
    const groupsHtml = order.filter((p) => grouped.has(p)).map((p) => renderProviderAccounts(p, grouped.get(p))).join("");
    return `
      <div class="astral-card">
        <div class="astral-card-head">
          <h3>Contas no AstralHub</h3>
          <span class="astral-tag">${accounts.filter((a) => a && a.enabled).length} ativa(s) de ${accounts.length}</span>
        </div>
        <p class="astral-sub">
          Adicione, edite, teste, ative, suspenda e remova contas — e defina a estratégia de cada
          provedor — sem sair do Kore. O AstralHub precisa estar aberto em <code>127.0.0.1:4319</code>.
        </p>
        ${state.feedback ? `<div class="astral-feedback ${state.feedback.kind === "good" ? "astral-good" : "astral-bad"}" role="status">${escapeHtml(state.feedback.text)}</div>` : ""}
        <div class="astral-row">
          <button class="astral-btn" type="button" data-action="accounts-refresh">Atualizar</button>
          <button class="astral-btn" type="button" data-action="accounts-open-guide">Regras de contas no Guia</button>
        </div>
      </div>
      ${groupsHtml || `
        <div class="astral-card">
          <div class="astral-card-title">Nenhuma conta cadastrada ainda</div>
          <div class="astral-hint">
            O <code>/v1/models</code> fica vazio enquanto não há conta ativa. Use o formulário abaixo
            (ou o login do OpenCode) pra adicionar a primeira conta — os modelos aparecem no OpenCode
            depois do auto-sync.
          </div>
        </div>
      `}
      ${renderAddAccountForm()}
      ${renderOpenCodeLoginCard()}
      ${renderProviderSettings()}
    `;
  }

  function renderProviderAccounts(provider, items) {
    const limits = PROVIDER_LIMITS[provider] || null;
    const p = (state.providers || []).find((x) => x && x.id === provider);
    const mode = (p && p.accountMode) || "fallback";
    const on = items.filter((a) => a && a.enabled).length;
    const over = limits && items.length > limits[1];
    return `
      <div class="astral-card">
        <div class="astral-card-head">
          <span class="astral-guide-dot" style="background: ${providerColor(provider)}"></span>
          <h3>${escapeHtml(PROVIDER_LABEL[provider] || provider)}</h3>
          <span class="astral-tag astral-tag-ghost">${items.length}${limits ? ` · rec. ${limits[0]} · máx ${limits[1]}` : ""}</span>
          <span class="astral-tag">${escapeHtml(mode)}</span>
        </div>
        ${on === 0 ? `<div class="astral-hint">Nenhuma conta ativa neste provedor — o gateway não usa este provider enquanto todas estiverem desativadas.</div>` : ""}
        ${over ? `<div class="astral-bad">Acima do máximo recomendado (${limits[1]} contas): risco de flag/ban. Não adicione mais contas deste provedor.</div>` : ""}
        <div class="astral-model-list">
          ${items.map((a) => renderAccountRow(a)).join("")}
        </div>
      </div>
    `;
  }

  function renderAccountRow(a) {
    const id = String(a.id);
    const rt = (a.runtime && typeof a.runtime === "object") ? a.runtime : {};
    const enabled = !!a.enabled;
    const until = Math.max(Number(a.rateLimitedUntil) || 0, Number(rt.cooldownUntil) || 0);
    const waiting = until > Date.now();
    const autoDisabled = !!(a.autoDisabled || rt.autoDisabled);
    const reason = String(a.rateLimitReason || rt.rateLimitReason || "");
    const dotCls = (enabled && !waiting && !autoDisabled) ? "ok" : ((waiting || autoDisabled) ? "warn" : "off");
    const bits = [];
    if (enabled) bits.push(waiting ? `ativa · bloqueada por ${formatRemaining(until)}` : "ativa");
    else if (waiting) bits.push(`desativada · bloqueada por ${formatRemaining(until)}`);
    else bits.push("desativada");
    if (autoDisabled) bits.push("auto-desativada");
    if (reason) bits.push("motivo: " + reason);
    if (Number(rt.requests) > 0 || Number(rt.failures) > 0) {
      bits.push(`${Number(rt.requests) || 0} req · ${Number(rt.failures) || 0} falha(s)`);
    }
    if (rt.lastError) bits.push("último erro: " + String(rt.lastError).slice(0, 120));
    const editing = state.editingId === id;
    const confirmDelete = state.confirmDeleteId === id;
    return `
      <div class="astral-acct${editing ? " astral-acct-editing" : ""}">
        <div class="astral-acct-main">
          <div class="astral-acct-head">
            <span class="astral-acct-dot astral-acct-dot-${dotCls}"></span>
            <span class="astral-acct-label">${escapeHtml(a.label || "(sem rótulo)")}</span>
            <span class="astral-tag astral-tag-ghost">${escapeHtml(routeLabelOf(a))}</span>
            ${a.source === "device" ? `<span class="astral-tag astral-tag-ghost">device</span>` : ""}
            ${a.credits ? `<span class="astral-tag">${escapeHtml(String(a.credits))}</span>` : ""}
          </div>
          <div class="astral-acct-meta">
            <code class="astral-mono">${escapeHtml(id)}</code>
            · credencial ${a.credential ? "definida" : "ausente"}
            · peso ${Number(a.weight) || 0} · concorrência ${Number(a.concurrency) || 0}
            ${a.baseUrl ? ` · <code class="astral-mono">${escapeHtml(a.baseUrl)}</code>` : ""}
          </div>
          <div class="astral-acct-status">${escapeHtml(bits.join(" · "))}</div>
        </div>
        <div class="astral-row astral-acct-actions">
          <button class="astral-btn astral-btn-sm${enabled ? "" : " primary"}" type="button" data-action="acct-toggle" data-id="${escapeHtml(id)}">${enabled ? "Desativar" : "Ativar"}</button>
          <button class="astral-btn astral-btn-sm" type="button" data-action="acct-test" data-id="${escapeHtml(id)}">Testar</button>
          <button class="astral-btn astral-btn-sm" type="button" data-action="acct-edit" data-id="${escapeHtml(id)}">${editing ? "Fechar edição" : "Editar"}</button>
          ${enabled ? `<button class="astral-btn astral-btn-sm" type="button" data-action="acct-suspend" data-id="${escapeHtml(id)}">Suspender 30m</button>` : ""}
          <button class="astral-btn astral-btn-sm${confirmDelete ? " astral-btn-danger" : ""}" type="button" data-action="acct-delete" data-id="${escapeHtml(id)}">${confirmDelete ? "Confirmar exclusão" : "Excluir"}</button>
        </div>
        ${editing ? renderEditAccountForm(a) : ""}
      </div>
    `;
  }

  function renderEditAccountForm(a) {
    const key = "acct:" + a.id;
    const label = draftField(key, "label", a.label || "");
    const weight = draftField(key, "weight", String(a.weight || 1));
    const concurrency = draftField(key, "concurrency", String(a.concurrency || 2));
    const baseUrl = draftField(key, "baseUrl", a.baseUrl || "");
    const routeSel = draftField(key, "route", routeValueOf(a));
    const extraWarp = (a.route === "warp" && a.warpId) ? String(a.warpId) : null;
    return `
      <div class="astral-acct-edit" data-draft-key="${escapeHtml(key)}">
        <div class="astral-form-grid">
          <label class="astral-field">
            <span>Rótulo</span>
            <input class="astral-input" data-field="label" type="text" maxlength="80" value="${escapeHtml(label)}">
          </label>
          <label class="astral-field">
            <span>Rota de saída</span>
            <select class="astral-input" data-field="route">${renderRouteOptions(routeSel, extraWarp)}</select>
          </label>
          <label class="astral-field">
            <span>Peso (1–20)</span>
            <input class="astral-input" data-field="weight" type="number" min="1" max="20" value="${escapeHtml(weight)}">
          </label>
          <label class="astral-field">
            <span>Concorrência (1–64)</span>
            <input class="astral-input" data-field="concurrency" type="number" min="1" max="64" value="${escapeHtml(concurrency)}">
          </label>
          <label class="astral-field astral-field-wide">
            <span>Base URL (opcional — vazio usa a padrão do provedor)</span>
            <input class="astral-input" data-field="baseUrl" type="url" placeholder="${escapeHtml(PROVIDER_DEFAULT_URL[a.provider] || "https://…")}" value="${escapeHtml(baseUrl)}">
          </label>
        </div>
        <div class="astral-row">
          <button class="astral-btn primary" type="button" data-action="acct-save" data-id="${escapeHtml(a.id)}">Salvar</button>
          <button class="astral-btn" type="button" data-action="acct-cancel-edit" data-id="${escapeHtml(a.id)}">Cancelar</button>
        </div>
      </div>
    `;
  }

  function renderAddAccountForm() {
    const key = "add";
    const provider = draftField(key, "provider", "opencode");
    const label = draftField(key, "label", "");
    const credential = draftField(key, "credential", "");
    const route = draftField(key, "route", "auto");
    const weight = draftField(key, "weight", "1");
    const concurrency = draftField(key, "concurrency", "2");
    const enabled = draftChecked(key, "enabled", true);
    const limits = PROVIDER_LIMITS[provider] || null;
    return `
      <div class="astral-card" id="astral-add-form" data-draft-key="${escapeHtml(key)}">
        <div class="astral-card-head">
          <h3>Adicionar conta</h3>
          <span class="astral-tag astral-tag-ghost">POST /api/accounts</span>
        </div>
        <p class="astral-sub">
          Cole a API key/token da conta criada no site do provedor; o AstralHub gera o id
          (<code>&lt;provedor&gt;_&lt;8hex&gt;</code>).${limits ? ` Limite do provedor: <strong>${limits[0]} recomendadas · máximo ${limits[1]}</strong> — acima do máximo há risco de flag/ban.` : ""}
        </p>
        <div class="astral-form-grid">
          <label class="astral-field">
            <span>Provedor</span>
            <select class="astral-input" data-field="provider">
              ${PROVIDER_ORDER.map((id) => `<option value="${escapeHtml(id)}"${id === provider ? " selected" : ""}>${escapeHtml(PROVIDER_LABEL[id] || id)}</option>`).join("")}
            </select>
          </label>
          <label class="astral-field">
            <span>Rótulo (opcional)</span>
            <input class="astral-input" data-field="label" type="text" maxlength="80" placeholder="ex.: Conta principal" value="${escapeHtml(label)}">
          </label>
          <label class="astral-field astral-field-wide">
            <span>Credencial (API key ou token)</span>
            <input class="astral-input" data-field="credential" type="password" autocomplete="off" spellcheck="false" placeholder="cole a chave da conta (4 a 8192 caracteres)" value="${escapeHtml(credential)}">
          </label>
          <label class="astral-field">
            <span>Rota de saída</span>
            <select class="astral-input" data-field="route">${renderRouteOptions(route, null)}</select>
          </label>
          <label class="astral-field">
            <span>Peso (1–20)</span>
            <input class="astral-input" data-field="weight" type="number" min="1" max="20" value="${escapeHtml(weight)}">
          </label>
          <label class="astral-field">
            <span>Concorrência (1–64)</span>
            <input class="astral-input" data-field="concurrency" type="number" min="1" max="64" value="${escapeHtml(concurrency)}">
          </label>
        </div>
        <label class="astral-check">
          <input type="checkbox" data-field="enabled"${enabled ? " checked" : ""}>
          <span>Já adicionar ativa</span>
        </label>
        <div class="astral-row">
          <button class="astral-btn primary" type="button" data-action="acct-add">Adicionar conta</button>
          <span class="astral-hint-inline">OpenCode também aceita login por device no cartão abaixo (sem colar token).</span>
        </div>
      </div>
    `;
  }

  function renderOpenCodeLoginCard() {
    return `
      <div class="astral-card">
        <div class="astral-card-head">
          <h3>Entrar com OpenCode</h3>
          <span class="astral-tag astral-tag-ghost">device login</span>
        </div>
        <p class="astral-sub">
          O jeito mais fácil de adicionar conta OpenCode: autoriza no navegador e o AstralHub cria a
          conta com o refresh token. Depois ajuste a rota (Direta ou WARP) na lista acima.
        </p>
        <div id="astral-login-box">${renderLoginBox()}</div>
      </div>
    `;
  }

  function renderProviderSettings() {
    const byId = new Map((state.providers || []).map((p) => [p && p.id, p]));
    const rows = PROVIDER_ORDER.map((id) => {
      const p = byId.get(id) || { id, baseUrl: "", accountMode: "fallback", apiKey: null, enabled: false };
      const key = "prov:" + id;
      const mode = draftField(key, "accountMode", p.accountMode === "round-robin" ? "round-robin" : "fallback");
      const baseUrl = draftField(key, "baseUrl", p.baseUrl || "");
      const apiKey = draftField(key, "apiKey", "");
      const hasKey = p.apiKey === "***" || (typeof p.apiKey === "string" && p.apiKey.length > 0);
      const open = state.openProvider === id ? " open" : "";
      return `
        <details class="astral-guide-provider" data-draft-key="${escapeHtml(key)}"${open}>
          <summary>
            <span class="astral-guide-dot" style="background: ${providerColor(id)}"></span>
            <strong>${escapeHtml(PROVIDER_LABEL[id] || id)}</strong>
            <span class="astral-tag astral-tag-ghost">${p.enabled ? "com conta ativa" : "sem conta ativa"}</span>
            <span class="astral-tag">${escapeHtml(mode)}</span>
          </summary>
          <div class="astral-guide-provider-body">
            <div class="astral-form-grid">
              <label class="astral-field">
                <span>Estratégia (accountMode)</span>
                <select class="astral-input" data-field="accountMode">
                  <option value="fallback"${mode === "fallback" ? " selected" : ""}>Fallback — usa a próxima quando a atual quebra</option>
                  <option value="round-robin"${mode === "round-robin" ? " selected" : ""}>Round-robin — alterna entre as contas</option>
                </select>
              </label>
              <label class="astral-field">
                <span>Base URL (vazio = padrão do provedor)</span>
                <input class="astral-input" data-field="baseUrl" type="url" placeholder="${escapeHtml(PROVIDER_DEFAULT_URL[id] || "https://…")}" value="${escapeHtml(baseUrl)}">
              </label>
              <label class="astral-field astral-field-wide">
                <span>API key do provedor (opcional)</span>
                <input class="astral-input" data-field="apiKey" type="password" autocomplete="off" spellcheck="false" placeholder="${hasKey ? "já definida — deixe vazio para manter" : "não definida (vazio)"}" value="${escapeHtml(apiKey)}">
              </label>
            </div>
            <div class="astral-row">
              <button class="astral-btn" type="button" data-action="provider-save" data-provider="${escapeHtml(id)}">Salvar ${escapeHtml(PROVIDER_LABEL[id] || id)}</button>
              <span class="astral-hint-inline">API key vazia não é enviada; <code>***</code> nunca vai de volta como chave.</span>
            </div>
          </div>
        </details>
      `;
    }).join("");
    return `
      <div class="astral-card">
        <div class="astral-card-head">
          <h3>Estratégia e chaves por provedor</h3>
          <span class="astral-tag astral-tag-ghost">/api/providers</span>
        </div>
        <p class="astral-sub">
          Define o <strong>accountMode</strong> de cada provedor (fallback ou round-robin), a
          <code>baseUrl</code> opcional e a <code>apiKey</code> compartilhada do provedor. Abra o
          provedor pra editar.
        </p>
        ${rows}
      </div>
    `;
  }

  function readFieldValue(holder, name) {
    if (!holder) return "";
    const node = holder.querySelector(`[data-field="${name}"]`);
    return node ? String(node.value || "") : "";
  }

  function readFieldChecked(holder, name, fallback) {
    const node = holder && holder.querySelector(`[data-field="${name}"]`);
    return node ? !!node.checked : !!fallback;
  }

  function parseAccountBasics(fields) {
    const label = String((fields && fields.label) || "").trim();
    if (!label) return { ok: false, error: "Rótulo não pode ficar vazio." };
    if (label.length > 80) return { ok: false, error: "Rótulo pode ter no máximo 80 caracteres." };
    const weight = parseIntInRange(fields.weight, 1, 20);
    if (weight == null) return { ok: false, error: "Peso precisa ser um inteiro entre 1 e 20." };
    const concurrency = parseIntInRange(fields.concurrency, 1, 64);
    if (concurrency == null) return { ok: false, error: "Concorrência precisa ser um inteiro entre 1 e 64." };
    return { ok: true, label, weight, concurrency };
  }

  async function submitNewAccount(fields) {
    const f = fields || {};
    const provider = String(f.provider || "");
    if (!PROVIDER_ORDER.includes(provider)) {
      setFeedback("bad", "Provedor inválido.");
      render();
      return false;
    }
    const labelRaw = String(f.label || "").trim();
    const basics = parseAccountBasics({
      label: labelRaw || PROVIDER_LABEL[provider] || provider,
      weight: f.weight,
      concurrency: f.concurrency,
    });
    if (!basics.ok) { setFeedback("bad", basics.error); render(); return false; }
    const credential = String(f.credential || "").trim();
    if (credential.length < 4 || credential.length > 8192) {
      setFeedback("bad", "Credencial precisa ter entre 4 e 8192 caracteres (sem espaços nas pontas).");
      render();
      return false;
    }
    const routePatch = routeToPatch(f.route, null);
    const payload = Object.assign({
      provider,
      label: basics.label,
      credential,
      weight: basics.weight,
      concurrency: basics.concurrency,
      enabled: f.enabled !== false,
    }, routePatch);
    const r = await astralProxy("POST", "/accounts", payload);
    if (r.ok) {
      const newId = (r.data && r.data.id) || "?";
      setFeedback("good", `Conta adicionada: ${newId} (${PROVIDER_LABEL[provider] || provider} · ${routeLabelText(routePatch)}).`);
      toast("Conta adicionada: " + newId);
      delete state.drafts.add;
      state.confirmDeleteId = null;
      await loadAccounts();
    } else {
      setFeedback("bad", "Adicionar falhou: " + astralErrText(r));
    }
    render();
    return r.ok;
  }

  async function submitAccountEdit(id, fields) {
    const f = fields || {};
    const a = (state.accounts || []).find((x) => x && String(x.id) === id);
    if (!a) return false;
    const basics = parseAccountBasics(f);
    if (!basics.ok) { setFeedback("bad", basics.error); render(); return false; }
    const routePatch = routeToPatch(f.route, (a.route === "warp" && a.warpId) ? String(a.warpId) : null);
    const baseUrl = String(f.baseUrl || "").trim();
    const payload = Object.assign({
      label: basics.label,
      weight: basics.weight,
      concurrency: basics.concurrency,
      baseUrl: baseUrl || null,
    }, routePatch);
    const r = await astralProxy("PATCH", "/accounts/" + encodeURIComponent(id), payload);
    if (r.ok) {
      setFeedback("good", `Conta ${id} atualizada (${routeLabelText(routePatch)}).`);
      delete state.drafts["acct:" + id];
      state.editingId = null;
      await loadAccounts();
    } else {
      setFeedback("bad", "Salvar falhou: " + astralErrText(r));
    }
    state.confirmDeleteId = null;
    render();
    return r.ok;
  }

  async function toggleAccount(id, enable) {
    const r = await astralProxy("PATCH", "/accounts/" + encodeURIComponent(id), { enabled: !!enable });
    if (r.ok) {
      setFeedback("good", `Conta ${id} ${enable ? "ativada" : "desativada"}.`);
      delete state.drafts["acct:" + id];
      if (state.editingId === id) state.editingId = null;
      await loadAccounts();
    } else {
      setFeedback("bad", `${enable ? "Ativar" : "Desativar"} falhou: ${astralErrText(r)}`);
    }
    state.confirmDeleteId = null;
    render();
    return r.ok;
  }

  async function testAccount(id) {
    const r = await astralProxy("POST", "/accounts/" + encodeURIComponent(id) + "/test", {});
    if (r.ok) {
      const d = r.data || {};
      setFeedback("good", `Teste da conta ${id}: provider ${d.provider || "?"} · credencial ${d.credential ? "presente" : "ausente"}${d.baseUrl ? " · baseUrl " + d.baseUrl : ""}.`);
    } else {
      setFeedback("bad", "Teste falhou: " + astralErrText(r));
    }
    state.confirmDeleteId = null;
    render();
    return r.ok;
  }

  async function suspendAccount(id) {
    const r = await astralProxy("POST", "/accounts/" + encodeURIComponent(id) + "/suspend", {});
    if (r.ok) {
      setFeedback("good", `Conta ${id} suspensa por 30 minutos (religada sozinha depois do prazo).`);
      delete state.drafts["acct:" + id];
      if (state.editingId === id) state.editingId = null;
      await loadAccounts();
    } else {
      setFeedback("bad", "Suspender falhou: " + astralErrText(r));
    }
    state.confirmDeleteId = null;
    render();
    return r.ok;
  }

  async function deleteAccount(id) {
    const r = await astralProxy("DELETE", "/accounts/" + encodeURIComponent(id));
    if (r.ok) {
      setFeedback("good", `Conta ${id} excluída.`);
      delete state.drafts["acct:" + id];
      if (state.editingId === id) state.editingId = null;
      await loadAccounts();
    } else {
      setFeedback("bad", "Excluir falhou: " + astralErrText(r));
    }
    state.confirmDeleteId = null;
    render();
    return r.ok;
  }

  async function saveProviderSettings(provider, fields) {
    if (!PROVIDER_ORDER.includes(provider)) return false;
    const f = fields || {};
    const accountMode = f.accountMode === "round-robin" ? "round-robin" : "fallback";
    const baseUrl = String(f.baseUrl || "").trim();
    const apiKey = String(f.apiKey || "").trim();
    const payload = { accountMode, baseUrl };
    if (apiKey && apiKey !== "***") payload.apiKey = apiKey;
    const r = await astralProxy("PATCH", "/providers/" + encodeURIComponent(provider), payload);
    if (r.ok) {
      const extra = payload.apiKey ? " · apiKey atualizada" : "";
      setFeedback("good", `Provedor ${PROVIDER_LABEL[provider] || provider} atualizado: estratégia ${accountMode} · ${baseUrl ? "baseUrl " + baseUrl : "baseUrl padrão"}${extra}.`);
      delete state.drafts["prov:" + provider];
      state.openProvider = provider;
      await loadAccounts();
    } else {
      setFeedback("bad", "Salvar provedor falhou: " + astralErrText(r));
    }
    render();
    return r.ok;
  }

  function bindAccountsActions() {
    bodyEl.oninput = (e) => captureDraftInput(e.target);
    bodyEl.onchange = (e) => captureDraftInput(e.target);

    bodyEl.querySelectorAll("details[data-draft-key]").forEach((d) => {
      d.addEventListener("toggle", () => {
        const key = d.getAttribute("data-draft-key") || "";
        if (!key.startsWith("prov:")) return;
        const prov = key.slice(5);
        if (d.open) state.openProvider = prov;
        else if (state.openProvider === prov) state.openProvider = null;
      });
    });

    if (!state.accountsLoaded && !state.accountsLoading) {
      state.accountsLoading = true;
      loadAccounts().then(() => {
        if (activeTab === "accounts") { state.acctDirty = false; render(); }
      });
    }

    const each = (sel, handler) => {
      bodyEl.querySelectorAll(sel).forEach((el) => { el.onclick = () => handler(el); });
    };

    each('[data-action="accounts-refresh"]', async (el) => {
      el.disabled = true;
      state.acctDirty = false;
      state.editingId = null;
      state.confirmDeleteId = null;
      state.feedback = null;
      state.drafts = {};
      await loadAccounts();
      render();
    });

    each('[data-action="accounts-open-guide"]', () => {
      activeTab = "guide";
      render();
    });

    each('[data-action="acct-toggle"]', async (el) => {
      const id = String(el.dataset.id || "");
      const a = (state.accounts || []).find((x) => x && String(x.id) === id);
      if (!a) return;
      el.disabled = true;
      await toggleAccount(id, !a.enabled);
    });

    each('[data-action="acct-test"]', async (el) => {
      el.disabled = true;
      el.textContent = "Testando…";
      await testAccount(String(el.dataset.id || ""));
    });

    each('[data-action="acct-edit"]', (el) => {
      const id = String(el.dataset.id || "");
      state.confirmDeleteId = null;
      if (state.editingId === id) {
        state.editingId = null;
        delete state.drafts["acct:" + id];
      } else {
        state.editingId = id;
      }
      render();
    });

    each('[data-action="acct-cancel-edit"]', (el) => {
      const id = String(el.dataset.id || "");
      state.editingId = null;
      state.confirmDeleteId = null;
      delete state.drafts["acct:" + id];
      render();
    });

    each('[data-action="acct-save"]', async (el) => {
      const id = String(el.dataset.id || "");
      const form = el.closest("[data-draft-key]");
      if (!form) return;
      el.disabled = true;
      await submitAccountEdit(id, {
        label: readFieldValue(form, "label"),
        route: readFieldValue(form, "route"),
        weight: readFieldValue(form, "weight"),
        concurrency: readFieldValue(form, "concurrency"),
        baseUrl: readFieldValue(form, "baseUrl"),
      });
    });

    each('[data-action="acct-suspend"]', async (el) => {
      el.disabled = true;
      await suspendAccount(String(el.dataset.id || ""));
    });

    each('[data-action="acct-delete"]', async (el) => {
      const id = String(el.dataset.id || "");
      if (state.confirmDeleteId !== id) {
        state.confirmDeleteId = id;
        render();
        return;
      }
      el.disabled = true;
      await deleteAccount(id);
    });

    each('[data-action="provider-save"]', async (el) => {
      const provider = String(el.dataset.provider || "");
      const holder = el.closest("[data-draft-key]");
      if (!provider || !holder) return;
      el.disabled = true;
      await saveProviderSettings(provider, {
        accountMode: readFieldValue(holder, "accountMode"),
        baseUrl: readFieldValue(holder, "baseUrl"),
        apiKey: readFieldValue(holder, "apiKey"),
      });
    });

    const addBtn = bodyEl.querySelector('[data-action="acct-add"]');
    if (addBtn) addBtn.onclick = async () => {
      const form = bodyEl.querySelector("#astral-add-form");
      if (!form) return;
      addBtn.disabled = true;
      addBtn.textContent = "Adicionando…";
      await submitNewAccount({
        provider: readFieldValue(form, "provider"),
        label: readFieldValue(form, "label"),
        credential: readFieldValue(form, "credential"),
        route: readFieldValue(form, "route"),
        weight: readFieldValue(form, "weight"),
        concurrency: readFieldValue(form, "concurrency"),
        enabled: readFieldChecked(form, "enabled", true),
      });
    };

    bindLoginActions(bodyEl);
  }

  function bindGuideActions() {
    bodyEl.querySelectorAll('[data-action="open-signup"]').forEach((btn) => {
      btn.onclick = () => openExternal(btn.dataset.url);
    });
  }

  function providerColor(id) {
    const map = {
      opencode: "#8459ec",
      tokenharbor: "#4ade80",
      nvidia: "#76b900",
      sandbase: "#fbbf24",
      tokenrouter: "#38bdf8",
      numes: "#f472b6",
      ccode: "#ff8c6b",
    };
    return map[id] || "#888";
  }

  const INSTALLER_SOURCE_URL = "https://github.com/iTristaoo/kore-astralhub-wizard/blob/main/install.ps1";
  const WATCHER_SOURCE_URL = "https://github.com/iTristaoo/kore-astralhub-wizard/blob/main/astral-watcher.ps1";

  // Arquivos do instalador embutidos no plugin (base64 dos bytes de cada arquivo).
  // Ficam no proprio index.js pra download depender so do renderer: o botao
  // salva via Blob + <a download> em vez de abrir raw.githubusercontent.com
  // (que responde text/plain e o Chrome mostrava como codigo em vez de baixar).
  // Fonte: astral-watcher.ps1, install-watcher.bat, install.ps1, install.bat,
  // uninstall-watcher.bat neste repositorio.
  const BUNDLED_FILES = {
    "astral-watcher.ps1": `
IyBhc3RyYWwtd2F0Y2hlci5wczEgKG1vZGVsb3MgaW5kaXZpZHVhaXMgKyBjb21ib3MpCiMgRmljYSBlbSBsb29wIGVtIGJhY2tn
cm91bmQgZSBhdHVhbGl6YSBvIG9wZW5jb2RlLmpzb24gYXV0b21hdGljYW1lbnRlCiMgcXVhbmRvIG8gQXN0cmFsSHViIGdhbmhh
L3BlcmRlIG1vZGVsb3Mgb3UgY29tYm9zLgojCiMgSW5zdGFsYSBjb20gaW5zdGFsbC13YXRjaGVyLmJhdDsgcm9kYSBlc2NvbmRp
ZG8gdmlhIFN0YXJ0dXAgZG8gV2luZG93cy4KCiRFcnJvckFjdGlvblByZWZlcmVuY2UgPSAnQ29udGludWUnCgojIC0tLS0gc2lu
Z2xlLWluc3RhbmNlIGd1YXJkIC0tLS0KJG11dGV4ID0gTmV3LU9iamVjdCBTeXN0ZW0uVGhyZWFkaW5nLk11dGV4KCRmYWxzZSwg
J0dsb2JhbFxBc3RyYWxIdWJXYXRjaGVyJykKaWYgKC1ub3QgJG11dGV4LldhaXRPbmUoMCkpIHsKICAgICMgT3V0cm8gd2F0Y2hl
ciBqYSBlc3RhIHJvZGFuZG8KICAgIGV4aXQgMAp9CgojIC0tLS0gY29uZmlnIC0tLS0KJGFzdHJhbCAgICAgICA9ICdodHRwOi8v
MTI3LjAuMC4xOjQzMTknCiRjZmdQYXRoICAgICAgPSBKb2luLVBhdGggJEhPTUUgJy5jb25maWdcb3BlbmNvZGVcb3BlbmNvZGUu
anNvbicKJGxvZ1BhdGggICAgICA9IEpvaW4tUGF0aCAkSE9NRSAnLmNvbmZpZ1xvcGVuY29kZVxhc3RyYWwtd2F0Y2hlci5sb2cn
CiRwb2xsU2Vjb25kcyAgPSAyMAokbG9nTWF4TGluZXMgID0gNTAwCiRsb2dLZWVwTGluZXMgPSAzMDAKCiMgLS0tLSBoZWxwZXJz
IC0tLS0KZnVuY3Rpb24gV3JpdGUtTG9nKCRtc2cpIHsKICAgIHRyeSB7CiAgICAgICAgJGxpbmUgPSAnW3swfV0gezF9JyAtZiAo
R2V0LURhdGUgLUZvcm1hdCAneXl5eS1NTS1kZCBISDptbTpzcycpLCAkbXNnCiAgICAgICAgQWRkLUNvbnRlbnQgLVBhdGggJGxv
Z1BhdGggLVZhbHVlICRsaW5lIC1FbmNvZGluZyBVVEY4IC1FcnJvckFjdGlvbiBTaWxlbnRseUNvbnRpbnVlCiAgICAgICAgIyBS
b3RhY2FvOiBzZSBwYXNzb3UgZG8gbWF4LCBtYW50ZW0gc28gYXMgdWx0aW1hcyBOIGxpbmhhcwogICAgICAgIGlmICgoVGVzdC1Q
YXRoICRsb2dQYXRoKSAtYW5kICgoR2V0LUl0ZW0gJGxvZ1BhdGgpLkxlbmd0aCAtZ3QgMjAwMDAwKSkgewogICAgICAgICAgICAk
YWxsID0gR2V0LUNvbnRlbnQgJGxvZ1BhdGggLUVycm9yQWN0aW9uIFNpbGVudGx5Q29udGludWUKICAgICAgICAgICAgaWYgKCRh
bGwuQ291bnQgLWd0ICRsb2dNYXhMaW5lcykgewogICAgICAgICAgICAgICAgJGtlcHQgPSAkYWxsIHwgU2VsZWN0LU9iamVjdCAt
TGFzdCAkbG9nS2VlcExpbmVzCiAgICAgICAgICAgICAgICBTZXQtQ29udGVudCAtUGF0aCAkbG9nUGF0aCAtVmFsdWUgJGtlcHQg
LUVuY29kaW5nIFVURjgKICAgICAgICAgICAgfQogICAgICAgIH0KICAgIH0gY2F0Y2gge30KfQoKZnVuY3Rpb24gQ29udmVydFRv
LU9yZGVyZWRIYXNodGFibGUoJG8pIHsKICAgIGlmICgkbnVsbCAtZXEgJG8pIHsgcmV0dXJuICRudWxsIH0KICAgIGlmICgkbyAt
aXMgW1N5c3RlbS5Db2xsZWN0aW9ucy5JRGljdGlvbmFyeV0pIHsKICAgICAgICAkaCA9IFtvcmRlcmVkXUB7fQogICAgICAgIGZv
cmVhY2ggKCRrIGluICRvLktleXMpIHsgJGhbW3N0cmluZ10ka10gPSBDb252ZXJ0VG8tT3JkZXJlZEhhc2h0YWJsZSAkb1ska10g
fQogICAgICAgIHJldHVybiAkaAogICAgfQogICAgaWYgKCRvIC1pcyBbU3lzdGVtLk1hbmFnZW1lbnQuQXV0b21hdGlvbi5QU0N1
c3RvbU9iamVjdF0pIHsKICAgICAgICAkaCA9IFtvcmRlcmVkXUB7fQogICAgICAgIGZvcmVhY2ggKCRwIGluICRvLlBTT2JqZWN0
LlByb3BlcnRpZXMpIHsgJGhbJHAuTmFtZV0gPSBDb252ZXJ0VG8tT3JkZXJlZEhhc2h0YWJsZSAkcC5WYWx1ZSB9CiAgICAgICAg
cmV0dXJuICRoCiAgICB9CiAgICBpZiAoJG8gLWlzIFtTeXN0ZW0uQ29sbGVjdGlvbnMuSUVudW1lcmFibGVdIC1hbmQgLW5vdCAo
JG8gLWlzIFtzdHJpbmddKSkgewogICAgICAgICRsaXN0ID0gQCgpCiAgICAgICAgZm9yZWFjaCAoJGkgaW4gJG8pIHsgJGxpc3Qg
Kz0gLCAoQ29udmVydFRvLU9yZGVyZWRIYXNodGFibGUgJGkpIH0KICAgICAgICByZXR1cm4gJGxpc3QKICAgIH0KICAgIHJldHVy
biAkbwp9CgpmdW5jdGlvbiBHZXQtUmF3TW9kZWxzIHsKICAgIHRyeSB7CiAgICAgICAgJHIgPSBJbnZva2UtV2ViUmVxdWVzdCAt
VXJpICgiJGFzdHJhbC92MS9tb2RlbHMiKSAtVGltZW91dFNlYyA1IC1Vc2VCYXNpY1BhcnNpbmcKICAgICAgICByZXR1cm4gJHIu
Q29udGVudAogICAgfSBjYXRjaCB7CiAgICAgICAgcmV0dXJuICRudWxsCiAgICB9Cn0KCmZ1bmN0aW9uIEdldC1SYXdDb21ib3Mg
ewogICAgIyBPIEFzdHJhbEh1YiByZXNwb25kZSBvcyBkb2lzIGNhbWluaG9zOyAvY29tYm9zL3YxL21vZGVscyBzZWd1ZSBvIHBh
ZHJhbyBPcGVuQUkuCiAgICBmb3JlYWNoICgkZXAgaW4gQCgiJGFzdHJhbC9jb21ib3MvdjEvbW9kZWxzIiwgIiRhc3RyYWwvY29t
Ym9zL3YxIikpIHsKICAgICAgICB0cnkgewogICAgICAgICAgICAkciA9IEludm9rZS1XZWJSZXF1ZXN0IC1VcmkgJGVwIC1UaW1l
b3V0U2VjIDUgLVVzZUJhc2ljUGFyc2luZwogICAgICAgICAgICBpZiAoJHIuQ29udGVudCkgeyByZXR1cm4gJHIuQ29udGVudCB9
CiAgICAgICAgfSBjYXRjaCB7fQogICAgfQogICAgcmV0dXJuICRudWxsCn0KCmZ1bmN0aW9uIFVwZGF0ZS1PcGVuY29kZUNvbmZp
ZygkbW9kZWxzUmF3LCAkY29tYm9zUmF3KSB7CiAgICAkbGFiZWxzID0gQHsKICAgICAgICAnbnZpZGlhJyAgICAgID0gJ05WSURJ
QSBOSU0nCiAgICAgICAgJ29wZW5jb2RlJyAgICA9ICdPcGVuQ29kZScKICAgICAgICAndG9rZW5oYXJib3InID0gJ1Rva2VuSGFy
Ym9yJwogICAgICAgICdzYW5kYmFzZScgICAgPSAnU2FuZEJhc2UnCiAgICAgICAgJ3Rva2Vucm91dGVyJyA9ICdUb2tlblJvdXRl
cicKICAgICAgICAnbnVtZXMnICAgICAgID0gJ051bWVzLmFpJwogICAgICAgICdjY29kZScgICAgICAgPSAnQ0NvZGUnCiAgICB9
CgogICAgdHJ5IHsKICAgICAgICAkbW9kZWxzRGF0YSA9ICRtb2RlbHNSYXcgfCBDb252ZXJ0RnJvbS1Kc29uCiAgICAgICAgJG1v
ZGVscyA9IEAoJG1vZGVsc0RhdGEuZGF0YSkKICAgICAgICBpZiAoJG1vZGVscy5Db3VudCAtZXEgMCkgewogICAgICAgICAgICBX
cml0ZS1Mb2cgJ3NraXA6IEFzdHJhbEh1YiAvdjEvbW9kZWxzIHZhemlvJwogICAgICAgICAgICByZXR1cm4gJGZhbHNlCiAgICAg
ICAgfQoKICAgICAgICAjIERlZHVwbGljYSBwb3IgJ25hbWUnIChBc3RyYWxIdWIgZXhwb2UgY2FkYSBtb2RlbG8gMng6IGlkIGN1
cnRvICsgaWQgcHJlZml4YWRvKS4KICAgICAgICAjIE1hbnRlbSBvIGRlIGlkIG1haXMgY3VydG8gKG1haXMgbGltcG8gbm8gc2Vs
ZXRvciBkbyBPcGVuQ29kZSkuCiAgICAgICAgJHNlZW5OYW1lID0gQHt9CiAgICAgICAgJGRlZHVwZWQgPSBAKCkKICAgICAgICAk
YnlMZW4gPSAkbW9kZWxzIHwgU29ydC1PYmplY3QgeyAoJF8uaWQgLWFzIFtzdHJpbmddKS5MZW5ndGggfQogICAgICAgIGZvcmVh
Y2ggKCRtIGluICRieUxlbikgewogICAgICAgICAgICBpZiAoLW5vdCAkbS5pZCkgeyBjb250aW51ZSB9CiAgICAgICAgICAgICRu
YW1lS2V5ID0gaWYgKCRtLm5hbWUpIHsgW3N0cmluZ10kbS5uYW1lIH0gZWxzZSB7IFtzdHJpbmddJG0uaWQgfQogICAgICAgICAg
ICBpZiAoJHNlZW5OYW1lLkNvbnRhaW5zS2V5KCRuYW1lS2V5KSkgeyBjb250aW51ZSB9CiAgICAgICAgICAgICRzZWVuTmFtZVsk
bmFtZUtleV0gPSAkdHJ1ZQogICAgICAgICAgICAkZGVkdXBlZCArPSAkbQogICAgICAgIH0KCiAgICAgICAgJG1vZGVsc0hhc2gg
PSBbb3JkZXJlZF1Ae30KICAgICAgICBmb3JlYWNoICgkbSBpbiAkZGVkdXBlZCkgewogICAgICAgICAgICAkYmFzZU5hbWUgPSBp
ZiAoJG0ubmFtZSkgeyAkbS5uYW1lIH0gZWxzZSB7ICRtLmlkIH0KICAgICAgICAgICAgJG93bmVyID0gaWYgKCRtLm93bmVkX2J5
KSB7ICRtLm93bmVkX2J5IH0gZWxzZSB7ICRtLnByb3ZpZGVyIH0KICAgICAgICAgICAgJGxhYmVsID0gJG51bGwKICAgICAgICAg
ICAgaWYgKCRvd25lciAtYW5kICRsYWJlbHMuQ29udGFpbnNLZXkoJG93bmVyKSkgeyAkbGFiZWwgPSAkbGFiZWxzWyRvd25lcl0g
fQogICAgICAgICAgICAkZGlzcGxheU5hbWUgPSBpZiAoJGxhYmVsKSB7ICIkYmFzZU5hbWUgKCRsYWJlbCkiIH0gZWxzZSB7ICIk
YmFzZU5hbWUiIH0KICAgICAgICAgICAgJG1vZGVsc0hhc2hbJG0uaWRdID0gQHsgbmFtZSA9ICRkaXNwbGF5TmFtZSB9CiAgICAg
ICAgfQoKICAgICAgICAjIENvbWJvczogR0VUIC9jb21ib3MvdjEvbW9kZWxzIC0+IHsgZGF0YTogW3sgaWQ6ICI8bm9tZSBkbyBj
b21ibz4iLCAuLi4gfV0gfQogICAgICAgICRjb21ib3NIYXNoID0gW29yZGVyZWRdQHt9CiAgICAgICAgaWYgKCRudWxsIC1uZSAk
Y29tYm9zUmF3IC1hbmQgJGNvbWJvc1Jhdy5UcmltKCkpIHsKICAgICAgICAgICAgdHJ5IHsKICAgICAgICAgICAgICAgICRjRGF0
YSA9ICRjb21ib3NSYXcgfCBDb252ZXJ0RnJvbS1Kc29uCiAgICAgICAgICAgICAgICAkY0xpc3QgPSBAKCkKICAgICAgICAgICAg
ICAgIGlmICgkbnVsbCAtbmUgJGNEYXRhLmRhdGEpIHsgJGNMaXN0ID0gQCgkY0RhdGEuZGF0YSkgfQogICAgICAgICAgICAgICAg
ZWxzZWlmICgkbnVsbCAtbmUgJGNEYXRhLmNvbWJvcykgeyAkY0xpc3QgPSBAKCRjRGF0YS5jb21ib3MpIH0KICAgICAgICAgICAg
ICAgIGVsc2VpZiAoJGNEYXRhIC1pcyBbU3lzdGVtLkFycmF5XSkgeyAkY0xpc3QgPSBAKCRjRGF0YSkgfQoKICAgICAgICAgICAg
ICAgIGZvcmVhY2ggKCRjIGluICRjTGlzdCkgewogICAgICAgICAgICAgICAgICAgICRjaWQgPSAkbnVsbAogICAgICAgICAgICAg
ICAgICAgIGlmICgkYyAtaXMgW3N0cmluZ10pIHsgJGNpZCA9ICRjIH0KICAgICAgICAgICAgICAgICAgICBlbHNlaWYgKCRjLmlk
KSB7ICRjaWQgPSBbc3RyaW5nXSRjLmlkIH0KICAgICAgICAgICAgICAgICAgICBlbHNlaWYgKCRjLm5hbWUpIHsgJGNpZCA9IFtz
dHJpbmddJGMubmFtZSB9CiAgICAgICAgICAgICAgICAgICAgaWYgKC1ub3QgJGNpZCkgeyBjb250aW51ZSB9CiAgICAgICAgICAg
ICAgICAgICAgJGNuYW1lID0gaWYgKCgkYyAtaXNub3QgW3N0cmluZ10pIC1hbmQgJGMubmFtZSkgeyBbc3RyaW5nXSRjLm5hbWUg
fSBlbHNlIHsgJGNpZCB9CiAgICAgICAgICAgICAgICAgICAgJGNvbWJvc0hhc2hbJGNpZF0gPSBAeyBuYW1lID0gJGNuYW1lIH0K
ICAgICAgICAgICAgICAgIH0KICAgICAgICAgICAgfSBjYXRjaCB7CiAgICAgICAgICAgICAgICBXcml0ZS1Mb2cgIndhcm46IGZh
bGhhIGFvIGxlciBjb21ib3M6ICRfIgogICAgICAgICAgICB9CiAgICAgICAgfQoKICAgICAgICAkY2ZnID0gW29yZGVyZWRdQHt9
CiAgICAgICAgaWYgKFRlc3QtUGF0aCAkY2ZnUGF0aCkgewogICAgICAgICAgICB0cnkgewogICAgICAgICAgICAgICAgJHJhdyA9
IEdldC1Db250ZW50ICRjZmdQYXRoIC1SYXcgLUVuY29kaW5nIFVURjgKICAgICAgICAgICAgICAgIGlmICgkcmF3LlRyaW0oKSkg
ewogICAgICAgICAgICAgICAgICAgICRwYXJzZWQgPSAkcmF3IHwgQ29udmVydEZyb20tSnNvbgogICAgICAgICAgICAgICAgICAg
ICRjZmcgPSBDb252ZXJ0VG8tT3JkZXJlZEhhc2h0YWJsZSAkcGFyc2VkCiAgICAgICAgICAgICAgICB9CiAgICAgICAgICAgIH0g
Y2F0Y2ggewogICAgICAgICAgICAgICAgV3JpdGUtTG9nICJ3YXJuOiBvcGVuY29kZS5qc29uIGNvbSBKU09OIGludmFsaWRvLCBy
ZWNyaWFuZG86ICRfIgogICAgICAgICAgICAgICAgJGNmZyA9IFtvcmRlcmVkXUB7fQogICAgICAgICAgICB9CiAgICAgICAgfQog
ICAgICAgIGlmICgtbm90ICRjZmcuQ29udGFpbnMoJ3Byb3ZpZGVycycpIC1vciAkY2ZnWydwcm92aWRlcnMnXSAtaXNub3QgW1N5
c3RlbS5Db2xsZWN0aW9ucy5JRGljdGlvbmFyeV0pIHsKICAgICAgICAgICAgJGNmZ1sncHJvdmlkZXJzJ10gPSBbb3JkZXJlZF1A
e30KICAgICAgICB9CiAgICAgICAgJGV4aXN0aW5nS2V5ID0gJ2FzdHJhbC1sb2NhbCcKICAgICAgICBpZiAoJGNmZ1sncHJvdmlk
ZXJzJ10uQ29udGFpbnMoJ2FzdHJhbGh1YicpKSB7CiAgICAgICAgICAgICRwcmV2ID0gJGNmZ1sncHJvdmlkZXJzJ11bJ2FzdHJh
bGh1YiddCiAgICAgICAgICAgIGlmICgkcHJldiAtaXMgW1N5c3RlbS5Db2xsZWN0aW9ucy5JRGljdGlvbmFyeV0gLWFuZCAkcHJl
di5Db250YWlucygnc2V0dGluZ3MnKSAtYW5kICRwcmV2WydzZXR0aW5ncyddLkNvbnRhaW5zKCdhcGlLZXknKSkgewogICAgICAg
ICAgICAgICAgJGsgPSBbc3RyaW5nXSRwcmV2WydzZXR0aW5ncyddWydhcGlLZXknXQogICAgICAgICAgICAgICAgaWYgKCRrLlRy
aW0oKSkgeyAkZXhpc3RpbmdLZXkgPSAkayB9CiAgICAgICAgICAgIH0KICAgICAgICB9CgogICAgICAgICRjZmdbJ3Byb3ZpZGVy
cyddWydhc3RyYWxodWInXSA9IFtvcmRlcmVkXUB7CiAgICAgICAgICAgIG5hbWUgICAgID0gJ0FzdHJhbEh1YiAoS29yZSknCiAg
ICAgICAgICAgIHBhY2thZ2UgID0gJ0BhaS1zZGsvb3BlbmFpLWNvbXBhdGlibGUnCiAgICAgICAgICAgIHNldHRpbmdzID0gW29y
ZGVyZWRdQHsKICAgICAgICAgICAgICAgIGJhc2VVUkwgPSAiJGFzdHJhbC92MSIKICAgICAgICAgICAgICAgIGFwaUtleSAgPSAk
ZXhpc3RpbmdLZXkKICAgICAgICAgICAgfQogICAgICAgICAgICBtb2RlbHMgICA9ICRtb2RlbHNIYXNoCiAgICAgICAgfQoKICAg
ICAgICBpZiAoJG51bGwgLWVxICRjb21ib3NSYXcpIHsKICAgICAgICAgICAgIyBOYW8gY29uc2VndWl1IGxlciAvY29tYm9zL3Yx
IG5lc3RlIGNpY2xvICh0aW1lb3V0L2Vycm8pOiBwcmVzZXJ2YSBvIGJsb2NvIGF0dWFsLgogICAgICAgIH0gZWxzZWlmICgkY29t
Ym9zSGFzaC5Db3VudCAtZ3QgMCkgewogICAgICAgICAgICAkY2ZnWydwcm92aWRlcnMnXVsnYXN0cmFsaHViLWNvbWJvcyddID0g
W29yZGVyZWRdQHsKICAgICAgICAgICAgICAgIG5hbWUgICAgID0gJ0FzdHJhbEh1YiBDb21ib3MnCiAgICAgICAgICAgICAgICBw
YWNrYWdlICA9ICdAYWktc2RrL29wZW5haS1jb21wYXRpYmxlJwogICAgICAgICAgICAgICAgc2V0dGluZ3MgPSBbb3JkZXJlZF1A
ewogICAgICAgICAgICAgICAgICAgIGJhc2VVUkwgPSAiJGFzdHJhbC9jb21ib3MvdjEiCiAgICAgICAgICAgICAgICAgICAgYXBp
S2V5ICA9ICRleGlzdGluZ0tleQogICAgICAgICAgICAgICAgfQogICAgICAgICAgICAgICAgbW9kZWxzICAgPSAkY29tYm9zSGFz
aAogICAgICAgICAgICB9CiAgICAgICAgfSBlbHNlaWYgKCRjZmdbJ3Byb3ZpZGVycyddLkNvbnRhaW5zKCdhc3RyYWxodWItY29t
Ym9zJykpIHsKICAgICAgICAgICAgIyBPIEFzdHJhbEh1YiByZXNwb25kZXUgZSBhIGxpc3RhIGRlIGNvbWJvcyBlc3RhIHZhemlh
OiByZW1vdmUgbyBibG9jbyBhbnRpZ28uCiAgICAgICAgICAgICRjZmdbJ3Byb3ZpZGVycyddLlJlbW92ZSgnYXN0cmFsaHViLWNv
bWJvcycpCiAgICAgICAgfQoKICAgICAgICAkY2ZnRGlyID0gU3BsaXQtUGF0aCAkY2ZnUGF0aCAtUGFyZW50CiAgICAgICAgaWYg
KC1ub3QgKFRlc3QtUGF0aCAkY2ZnRGlyKSkgeyBOZXctSXRlbSAtSXRlbVR5cGUgRGlyZWN0b3J5IC1QYXRoICRjZmdEaXIgLUZv
cmNlIHwgT3V0LU51bGwgfQogICAgICAgICRqc29uT3V0ID0gJGNmZyB8IENvbnZlcnRUby1Kc29uIC1EZXB0aCAyMAogICAgICAg
ICR0bXAgPSAkY2ZnUGF0aCArICcuYXN0cmFsLnRtcCcKICAgICAgICAkdXRmOE5vQm9tID0gTmV3LU9iamVjdCBTeXN0ZW0uVGV4
dC5VVEY4RW5jb2RpbmcgJGZhbHNlCiAgICAgICAgW1N5c3RlbS5JTy5GaWxlXTo6V3JpdGVBbGxUZXh0KCR0bXAsICRqc29uT3V0
LCAkdXRmOE5vQm9tKQogICAgICAgIE1vdmUtSXRlbSAtUGF0aCAkdG1wIC1EZXN0aW5hdGlvbiAkY2ZnUGF0aCAtRm9yY2UKICAg
ICAgICBXcml0ZS1Mb2cgKCJzeW5jOiB7MH0gbW9kZWxvcyBlIHsxfSBjb21ib3MgZ3JhdmFkb3MiIC1mICRtb2RlbHNIYXNoLkNv
dW50LCAkY29tYm9zSGFzaC5Db3VudCkKICAgICAgICByZXR1cm4gJHRydWUKICAgIH0gY2F0Y2ggewogICAgICAgIFdyaXRlLUxv
ZyAiZXJybyBubyBzeW5jOiAkXyIKICAgICAgICByZXR1cm4gJGZhbHNlCiAgICB9Cn0KCldyaXRlLUxvZyAnd2F0Y2hlciBzdGFy
dGVkIChtb2RlbG9zICsgY29tYm9zKScKJGxhc3RIYXNoID0gJycKCnRyeSB7CiAgICB3aGlsZSAoJHRydWUpIHsKICAgICAgICAk
cmF3ID0gR2V0LVJhd01vZGVscwogICAgICAgICRjb21ib3NSYXcgPSBHZXQtUmF3Q29tYm9zCiAgICAgICAgaWYgKCRudWxsIC1u
ZSAkcmF3KSB7CiAgICAgICAgICAgICMgSGFzaCBkbyBjb250ZXVkbyBqdW50byAobW9kZWxvcyArIGNvbWJvcykgcHJhIGRldGVj
dGFyIHF1YWxxdWVyIG11ZGFuY2EKICAgICAgICAgICAgJGNvbWJpbmVkID0gJHJhdyArICJgbi0tLUNPTUJPUy0tLWBuIiArICgk
Y29tYm9zUmF3IC1hcyBbc3RyaW5nXSkKICAgICAgICAgICAgJG1kNSA9IFtTeXN0ZW0uU2VjdXJpdHkuQ3J5cHRvZ3JhcGh5Lk1E
NV06OkNyZWF0ZSgpCiAgICAgICAgICAgICRoYXNoID0gW1N5c3RlbS5CaXRDb252ZXJ0ZXJdOjpUb1N0cmluZygkbWQ1LkNvbXB1
dGVIYXNoKFtTeXN0ZW0uVGV4dC5FbmNvZGluZ106OlVURjguR2V0Qnl0ZXMoJGNvbWJpbmVkKSkpLlJlcGxhY2UoJy0nLCAnJykK
ICAgICAgICAgICAgJG1kNS5EaXNwb3NlKCkKCiAgICAgICAgICAgIGlmICgkaGFzaCAtbmUgJGxhc3RIYXNoKSB7CiAgICAgICAg
ICAgICAgICAkb2xkID0gJGxhc3RIYXNoCiAgICAgICAgICAgICAgICBpZiAoVXBkYXRlLU9wZW5jb2RlQ29uZmlnICRyYXcgJGNv
bWJvc1JhdykgewogICAgICAgICAgICAgICAgICAgICRsYXN0SGFzaCA9ICRoYXNoCiAgICAgICAgICAgICAgICAgICAgaWYgKCRv
bGQgLWVxICcnKSB7CiAgICAgICAgICAgICAgICAgICAgICAgIFdyaXRlLUxvZyAncHJpbWVpcm8gc3luYyBhcG9zIGJvb3QnCiAg
ICAgICAgICAgICAgICAgICAgfSBlbHNlIHsKICAgICAgICAgICAgICAgICAgICAgICAgV3JpdGUtTG9nICgibW9kZWxvcy9jb21i
b3MgbXVkYXJhbTogaGFzaCB7MH0gLT4gezF9IiAtZiAkb2xkLlN1YnN0cmluZygwLDgpLCAkaGFzaC5TdWJzdHJpbmcoMCw4KSkK
ICAgICAgICAgICAgICAgICAgICB9CiAgICAgICAgICAgICAgICB9CiAgICAgICAgICAgIH0KICAgICAgICB9CiAgICAgICAgU3Rh
cnQtU2xlZXAgLVNlY29uZHMgJHBvbGxTZWNvbmRzCiAgICB9Cn0gZmluYWxseSB7CiAgICAkbXV0ZXguUmVsZWFzZU11dGV4KCkK
ICAgICRtdXRleC5EaXNwb3NlKCkKfQo=
`,
    "install-watcher.bat": `
QGVjaG8gb2ZmDQpSRU0gPT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09
DQpSRU0gIEFzdHJhbEh1YiBCcmlkZ2UgLSBpbnN0YWxhZG9yIGRvIHdhdGNoZXIgKGF1dG9jb250aWRvKQ0KUkVNICBFeHRyYWkg
byBhc3RyYWwtd2F0Y2hlci5wczEgZW1idXRpZG8gZW0gYmFzZTY0LCBncmF2YSBlbQ0KUkVNICBBcHBEYXRhLCBjcmlhIGF0YWxo
byBubyBTdGFydHVwIGRvIFdpbmRvd3MgZSBpbmljaWEgYWdvcmENClJFTSAgbWVzbW8gZW0gYmFja2dyb3VuZCAoamFuZWxhIGlu
dmlzaXZlbCkuDQpSRU0NClJFTSAgQSBwYXJ0aXIgZGVzc2UgbW9tZW50bywgcXVhbHF1ZXIgbXVkYW5jYSBubyBBc3RyYWxIdWIN
ClJFTSAgKG5vdmEgY29udGEsIG5vdm9zIG1vZGVsb3Mgb3UgY29tYm9zKSBhdHVhbGl6YSBvIG9wZW5jb2RlLmpzb24NClJFTSAg
YXV0b21hdGljYW1lbnRlIGEgY2FkYSAyMCBzZWd1bmRvcywgc2VtIHZvY2UgZmF6ZXIgbmFkYS4NClJFTSA9PT09PT09PT09PT09
PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT0NCg0Kc2V0bG9jYWwNCnRpdGxlIEFzdHJhbEh1
YiBCcmlkZ2UgLSBJbnN0YWxhZG9yIGRvIFdhdGNoZXINCg0Kc2V0ICJUQVJHRVRfRElSPSVMT0NBTEFQUERBVEElXEFzdHJhbEh1
YldhdGNoZXIiDQpzZXQgIldBVENIRVJfUFMxPSVUQVJHRVRfRElSJVxhc3RyYWwtd2F0Y2hlci5wczEiDQpzZXQgIlNUQVJUVVBf
RElSPSVBUFBEQVRBJVxNaWNyb3NvZnRcV2luZG93c1xTdGFydCBNZW51XFByb2dyYW1zXFN0YXJ0dXAiDQpzZXQgIlNUQVJUVVBf
TElOSz0lU1RBUlRVUF9ESVIlXEFzdHJhbEh1YldhdGNoZXIubG5rIg0Kc2V0ICJTRUxGX0JBVD0lfmYwIg0KDQplY2hvLg0KZWNo
byA9PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PQ0KZWNobyAgIEFzdHJhbEh1YiBCcmlkZ2Ug
LSBXYXRjaGVyIEluc3RhbGwNCmVjaG8gPT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT0NCmVj
aG8uDQplY2hvIFsxLzRdIENyaWFuZG8gcGFzdGEgZW0gJVRBUkdFVF9ESVIlDQppZiBub3QgZXhpc3QgIiVUQVJHRVRfRElSJSIg
bWtkaXIgIiVUQVJHRVRfRElSJSINCmlmIG5vdCBleGlzdCAiJVRBUkdFVF9ESVIlIiAoDQogICAgZWNobyAgICAgICBFUlJPOiBu
YW8gY29uc2VndWkgY3JpYXIgYSBwYXN0YS4NCiAgICBwYXVzZQ0KICAgIGV4aXQgL2IgMQ0KKQ0KZWNobyAgICAgICBPSy4NCg0K
ZWNoby4NCmVjaG8gWzIvNF0gRXh0cmFpbmRvIGFzdHJhbC13YXRjaGVyLnBzMSBlbWJ1dGlkbyBubyBpbnN0YWxhZG9yDQpzZXQg
IkVNQkVEREVEX1BTMV9UQVJHRVQ9JVdBVENIRVJfUFMxJSINCnBvd2Vyc2hlbGwgLU5vUHJvZmlsZSAtRXhlY3V0aW9uUG9saWN5
IEJ5cGFzcyAtQ29tbWFuZCAiJHQ9W0lPLkZpbGVdOjpSZWFkQWxsVGV4dCgkZW52OlNFTEZfQkFUKTsgJG09W3JlZ2V4XTo6TWF0
Y2goJHQsJyg/cykjX19BU1RSQUxfUFMxX0JFR0lOX19ccj9cbiguKj8pXHI/XG4jX19BU1RSQUxfUFMxX0VORF9fJyk7IGlmKC1u
b3QgJG0uU3VjY2Vzcyl7IGV4aXQgMSB9OyBbSU8uRmlsZV06OldyaXRlQWxsQnl0ZXMoJGVudjpFTUJFRERFRF9QUzFfVEFSR0VU
LFtDb252ZXJ0XTo6RnJvbUJhc2U2NFN0cmluZygoJG0uR3JvdXBzWzFdLlZhbHVlIC1yZXBsYWNlICdccycsJycpKSkiDQppZiBl
cnJvcmxldmVsIDEgKA0KICAgIGVjaG8gICAgICAgRVJSTzogbmFvIGNvbnNlZ3VpIGV4dHJhaXIgYXN0cmFsLXdhdGNoZXIucHMx
IGRvIGluc3RhbGFkb3IuDQogICAgcGF1c2UNCiAgICBleGl0IC9iIDENCikNCmlmIG5vdCBleGlzdCAiJVdBVENIRVJfUFMxJSIg
KA0KICAgIGVjaG8gICAgICAgRVJSTzogYXN0cmFsLXdhdGNoZXIucHMxIG5hbyBmb2kgZ3JhdmFkbyBlbSAlV0FUQ0hFUl9QUzEl
Lg0KICAgIHBhdXNlDQogICAgZXhpdCAvYiAxDQopDQplY2hvICAgICAgIE9LLg0KDQplY2hvLg0KZWNobyBbMy80XSBDcmlhbmRv
IGF0YWxobyBubyBTdGFydHVwIGRvIFdpbmRvd3MNCmlmIG5vdCBleGlzdCAiJVNUQVJUVVBfRElSJSIgbWtkaXIgIiVTVEFSVFVQ
X0RJUiUiDQpwb3dlcnNoZWxsIC1Ob1Byb2ZpbGUgLUV4ZWN1dGlvblBvbGljeSBCeXBhc3MgLUNvbW1hbmQgIiRzID0gTmV3LU9i
amVjdCAtQ29tT2JqZWN0IFdTY3JpcHQuU2hlbGw7ICRsID0gJHMuQ3JlYXRlU2hvcnRjdXQoJyVTVEFSVFVQX0xJTkslJyk7ICRs
LlRhcmdldFBhdGggPSAncG93ZXJzaGVsbC5leGUnOyAkbC5Bcmd1bWVudHMgPSAnLU5vUHJvZmlsZSAtV2luZG93U3R5bGUgSGlk
ZGVuIC1FeGVjdXRpb25Qb2xpY3kgQnlwYXNzIC1GaWxlIFwiJVdBVENIRVJfUFMxJVwiJzsgJGwuV29ya2luZ0RpcmVjdG9yeSA9
ICclVEFSR0VUX0RJUiUnOyAkbC5JY29uTG9jYXRpb24gPSAncG93ZXJzaGVsbC5leGUsMCc7ICRsLldpbmRvd1N0eWxlID0gNzsg
JGwuRGVzY3JpcHRpb24gPSAnQXN0cmFsSHViIFdhdGNoZXIgLSBzaW5jcm9uaXphIG1vZGVsb3MgZSBjb21ib3MgZG8gQXN0cmFs
SHViIGNvbSBvIG9wZW5jb2RlLmpzb24nOyAkbC5TYXZlKCkiDQppZiBub3QgZXhpc3QgIiVTVEFSVFVQX0xJTkslIiAoDQogICAg
ZWNobyAgICAgICBFUlJPOiBuYW8gY29uc2VndWkgY3JpYXIgbyBhdGFsaG8gbm8gU3RhcnR1cC4NCiAgICBwYXVzZQ0KICAgIGV4
aXQgL2IgMQ0KKQ0KZWNobyAgICAgICBPSyAtIHZhaSByb2RhciBhIGNhZGEgYm9vdCBkbyBXaW5kb3dzLg0KDQplY2hvLg0KZWNo
byBbNC80XSBJbmljaWFuZG8gbyB3YXRjaGVyIGFnb3JhIG1lc21vIChlbSBiYWNrZ3JvdW5kKQ0KUkVNIFZlcmlmaWNhIHNlIGph
IHRlbSB1bSByb2RhbmRvOyBzZSB0aXZlciwgbWF0YSBlbGUgYW50ZXMuDQpwb3dlcnNoZWxsIC1Ob1Byb2ZpbGUgLUV4ZWN1dGlv
blBvbGljeSBCeXBhc3MgLUNvbW1hbmQgIkdldC1DaW1JbnN0YW5jZSBXaW4zMl9Qcm9jZXNzIC1GaWx0ZXIgJ05hbWUgPSAnJ3Bv
d2Vyc2hlbGwuZXhlJycnIHwgV2hlcmUtT2JqZWN0IHsgJF8uUHJvY2Vzc0lkIC1uZSAkUElEIC1hbmQgJF8uQ29tbWFuZExpbmUg
LWxpa2UgJyphc3RyYWwtd2F0Y2hlci5wczEqJyB9IHwgRm9yRWFjaC1PYmplY3QgeyBTdG9wLVByb2Nlc3MgLUlkICRfLlByb2Nl
c3NJZCAtRm9yY2UgLUVycm9yQWN0aW9uIFNpbGVudGx5Q29udGludWUgfSINCnN0YXJ0ICIiIC9CIHBvd2Vyc2hlbGwuZXhlIC1O
b1Byb2ZpbGUgLVdpbmRvd1N0eWxlIEhpZGRlbiAtRXhlY3V0aW9uUG9saWN5IEJ5cGFzcyAtRmlsZSAiJVdBVENIRVJfUFMxJSIN
CmVjaG8gICAgICAgT0sgLSB3YXRjaGVyIHJvZGFuZG8gZW0gYmFja2dyb3VuZC4NCg0KZWNoby4NCmVjaG8gPT09PT09PT09PT09
PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT0NCmVjaG8gICBJbnN0YWxhZG8hDQplY2hvID09PT09PT09PT09PT09
PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09DQplY2hvLg0KZWNobyBBZ29yYSBlIGF1dG9tYXRpY286DQplY2hvICAg
LSBUb2RhIHZleiBxdWUgdm9jZSBhZGljaW9uYXIvcmVtb3ZlciBjb250YSBubyBBc3RyYWxIdWIsDQplY2hvICAgICBvIG9wZW5j
b2RlLmpzb24gZSBhdHVhbGl6YWRvIGVtIGF0ZSAyMCBzZWd1bmRvcy4NCmVjaG8gICAtIE1vZGVsb3MgaW5kaXZpZHVhaXMgZSBj
b21ib3MgKC9jb21ib3MvdjEpIGVudHJhbSBqdW50b3MuDQplY2hvICAgLSBOYW8gcHJlY2lzYSByb2RhciBuZW5odW0gc2NyaXB0
IGRlIG5vdm8uDQplY2hvICAgLSBMb2cgZW06ICVVU0VSUFJPRklMRSVcLmNvbmZpZ1xvcGVuY29kZVxhc3RyYWwtd2F0Y2hlci5s
b2cNCmVjaG8uDQplY2hvIFByYSBkZXNpbnN0YWxhcjogcm9kZSB1bmluc3RhbGwtd2F0Y2hlci5iYXQNCmVjaG8uDQpwYXVzZQ0K
ZW5kbG9jYWwgJiBleGl0IC9iIDANCg0KI19fQVNUUkFMX1BTMV9CRUdJTl9fDQpJeUJoYzNSeVlXd3RkMkYwWTJobGNpNXdjekVn
S0cxdlpHVnNiM01nYVc1a2FYWnBaSFZoYVhNZ0t5QmpiMjFpYjNNcENpTWdSbWxqWVNCbGJTQnNiMjl3SUdWdElHSmhZMnRuDQpj
bTkxYm1RZ1pTQmhkSFZoYkdsNllTQnZJRzl3Wlc1amIyUmxMbXB6YjI0Z1lYVjBiMjFoZEdsallXMWxiblJsQ2lNZ2NYVmhibVJ2
SUc4Z1FYTjBjbUZzU0hWaUlHZGhibWhoDQpMM0JsY21SbElHMXZaR1ZzYjNNZ2IzVWdZMjl0WW05ekxnb2pDaU1nU1c1emRHRnNZ
U0JqYjIwZ2FXNXpkR0ZzYkMxM1lYUmphR1Z5TG1KaGREc2djbTlrWVNCbGMyTnZibVJwDQpaRzhnZG1saElGTjBZWEowZFhBZ1pH
OGdWMmx1Wkc5M2N5NEtDaVJGY25KdmNrRmpkR2x2YmxCeVpXWmxjbVZ1WTJVZ1BTQW5RMjl1ZEdsdWRXVW5DZ29qSUMwdExTMGdj
Mmx1DQpaMnhsTFdsdWMzUmhibU5sSUdkMVlYSmtJQzB0TFMwS0pHMTFkR1Y0SUQwZ1RtVjNMVTlpYW1WamRDQlRlWE4wWlcwdVZH
aHlaV0ZrYVc1bkxrMTFkR1Y0S0NSbVlXeHpaU3dnDQpKMGRzYjJKaGJGeEJjM1J5WVd4SWRXSlhZWFJqYUdWeUp5a0thV1lnS0Mx
dWIzUWdKRzExZEdWNExsZGhhWFJQYm1Vb01Da3BJSHNLSUNBZ0lDTWdUM1YwY204Z2QyRjBZMmhsDQpjaUJxWVNCbGMzUmhJSEp2
WkdGdVpHOEtJQ0FnSUdWNGFYUWdNQXA5Q2dvaklDMHRMUzBnWTI5dVptbG5JQzB0TFMwS0pHRnpkSEpoYkNBZ0lDQWdJQ0E5SUNk
b2RIUndPaTh2DQpNVEkzTGpBdU1DNHhPalF6TVRrbkNpUmpabWRRWVhSb0lDQWdJQ0FnUFNCS2IybHVMVkJoZEdnZ0pFaFBUVVVn
Snk1amIyNW1hV2RjYjNCbGJtTnZaR1ZjYjNCbGJtTnZaR1V1DQphbk52YmljS0pHeHZaMUJoZEdnZ0lDQWdJQ0E5SUVwdmFXNHRV
R0YwYUNBa1NFOU5SU0FuTG1OdmJtWnBaMXh2Y0dWdVkyOWtaVnhoYzNSeVlXd3RkMkYwWTJobGNpNXNiMmNuDQpDaVJ3YjJ4c1Uy
VmpiMjVrY3lBZ1BTQXlNQW9rYkc5blRXRjRUR2x1WlhNZ0lEMGdOVEF3Q2lSc2IyZExaV1Z3VEdsdVpYTWdQU0F6TURBS0NpTWdM
UzB0TFNCb1pXeHdaWEp6DQpJQzB0TFMwS1puVnVZM1JwYjI0Z1YzSnBkR1V0VEc5bktDUnRjMmNwSUhzS0lDQWdJSFJ5ZVNCN0Np
QWdJQ0FnSUNBZ0pHeHBibVVnUFNBblczc3dmVjBnZXpGOUp5QXRaaUFvDQpSMlYwTFVSaGRHVWdMVVp2Y20xaGRDQW5lWGw1ZVMx
TlRTMWtaQ0JJU0RwdGJUcHpjeWNwTENBa2JYTm5DaUFnSUNBZ0lDQWdRV1JrTFVOdmJuUmxiblFnTFZCaGRHZ2dKR3h2DQpaMUJo
ZEdnZ0xWWmhiSFZsSUNSc2FXNWxJQzFGYm1OdlpHbHVaeUJWVkVZNElDMUZjbkp2Y2tGamRHbHZiaUJUYVd4bGJuUnNlVU52Ym5S
cGJuVmxDaUFnSUNBZ0lDQWdJeUJTDQpiM1JoWTJGdk9pQnpaU0J3WVhOemIzVWdaRzhnYldGNExDQnRZVzUwWlcwZ2MyOGdZWE1n
ZFd4MGFXMWhjeUJPSUd4cGJtaGhjd29nSUNBZ0lDQWdJR2xtSUNnb1ZHVnpkQzFRDQpZWFJvSUNSc2IyZFFZWFJvS1NBdFlXNWtJ
Q2dvUjJWMExVbDBaVzBnSkd4dloxQmhkR2dwTGt4bGJtZDBhQ0F0WjNRZ01qQXdNREF3S1NrZ2V3b2dJQ0FnSUNBZ0lDQWdJQ0Fr
DQpZV3hzSUQwZ1IyVjBMVU52Ym5SbGJuUWdKR3h2WjFCaGRHZ2dMVVZ5Y205eVFXTjBhVzl1SUZOcGJHVnVkR3g1UTI5dWRHbHVk
V1VLSUNBZ0lDQWdJQ0FnSUNBZ2FXWWdLQ1JoDQpiR3d1UTI5MWJuUWdMV2QwSUNSc2IyZE5ZWGhNYVc1bGN5a2dld29nSUNBZ0lD
QWdJQ0FnSUNBZ0lDQWdKR3RsY0hRZ1BTQWtZV3hzSUh3Z1UyVnNaV04wTFU5aWFtVmpkQ0F0DQpUR0Z6ZENBa2JHOW5TMlZsY0V4
cGJtVnpDaUFnSUNBZ0lDQWdJQ0FnSUNBZ0lDQlRaWFF0UTI5dWRHVnVkQ0F0VUdGMGFDQWtiRzluVUdGMGFDQXRWbUZzZFdVZ0pH
dGxjSFFnDQpMVVZ1WTI5a2FXNW5JRlZVUmpnS0lDQWdJQ0FnSUNBZ0lDQWdmUW9nSUNBZ0lDQWdJSDBLSUNBZ0lIMGdZMkYwWTJn
Z2UzMEtmUW9LWm5WdVkzUnBiMjRnUTI5dWRtVnlkRlJ2DQpMVTl5WkdWeVpXUklZWE5vZEdGaWJHVW9KRzhwSUhzS0lDQWdJR2xt
SUNna2JuVnNiQ0F0WlhFZ0pHOHBJSHNnY21WMGRYSnVJQ1J1ZFd4c0lIMEtJQ0FnSUdsbUlDZ2tieUF0DQphWE1nVzFONWMzUmxi
UzVEYjJ4c1pXTjBhVzl1Y3k1SlJHbGpkR2x2Ym1GeWVWMHBJSHNLSUNBZ0lDQWdJQ0FrYUNBOUlGdHZjbVJsY21Wa1hVQjdmUW9n
SUNBZ0lDQWdJR1p2DQpjbVZoWTJnZ0tDUnJJR2x1SUNSdkxrdGxlWE1wSUhzZ0pHaGJXM04wY21sdVoxMGthMTBnUFNCRGIyNTJa
WEowVkc4dFQzSmtaWEpsWkVoaGMyaDBZV0pzWlNBa2Ixc2thMTBnDQpmUW9nSUNBZ0lDQWdJSEpsZEhWeWJpQWthQW9nSUNBZ2ZR
b2dJQ0FnYVdZZ0tDUnZJQzFwY3lCYlUzbHpkR1Z0TGsxaGJtRm5aVzFsYm5RdVFYVjBiMjFoZEdsdmJpNVFVME4xDQpjM1J2YlU5
aWFtVmpkRjBwSUhzS0lDQWdJQ0FnSUNBa2FDQTlJRnR2Y21SbGNtVmtYVUI3ZlFvZ0lDQWdJQ0FnSUdadmNtVmhZMmdnS0NSd0lH
bHVJQ1J2TGxCVFQySnFaV04wDQpMbEJ5YjNCbGNuUnBaWE1wSUhzZ0pHaGJKSEF1VG1GdFpWMGdQU0JEYjI1MlpYSjBWRzh0VDNK
a1pYSmxaRWhoYzJoMFlXSnNaU0FrY0M1V1lXeDFaU0I5Q2lBZ0lDQWdJQ0FnDQpjbVYwZFhKdUlDUm9DaUFnSUNCOUNpQWdJQ0Jw
WmlBb0pHOGdMV2x6SUZ0VGVYTjBaVzB1UTI5c2JHVmpkR2x2Ym5NdVNVVnVkVzFsY21GaWJHVmRJQzFoYm1RZ0xXNXZkQ0FvDQpK
RzhnTFdseklGdHpkSEpwYm1kZEtTa2dld29nSUNBZ0lDQWdJQ1JzYVhOMElEMGdRQ2dwQ2lBZ0lDQWdJQ0FnWm05eVpXRmphQ0Fv
SkdrZ2FXNGdKRzhwSUhzZ0pHeHBjM1FnDQpLejBnTENBb1EyOXVkbVZ5ZEZSdkxVOXlaR1Z5WldSSVlYTm9kR0ZpYkdVZ0pHa3BJ
SDBLSUNBZ0lDQWdJQ0J5WlhSMWNtNGdKR3hwYzNRS0lDQWdJSDBLSUNBZ0lISmxkSFZ5DQpiaUFrYndwOUNncG1kVzVqZEdsdmJp
QkhaWFF0VW1GM1RXOWtaV3h6SUhzS0lDQWdJSFJ5ZVNCN0NpQWdJQ0FnSUNBZ0pISWdQU0JKYm5admEyVXRWMlZpVW1WeGRXVnpk
Q0F0DQpWWEpwSUNnaUpHRnpkSEpoYkM5Mk1TOXRiMlJsYkhNaUtTQXRWR2x0Wlc5MWRGTmxZeUExSUMxVmMyVkNZWE5wWTFCaGNu
TnBibWNLSUNBZ0lDQWdJQ0J5WlhSMWNtNGdKSEl1DQpRMjl1ZEdWdWRBb2dJQ0FnZlNCallYUmphQ0I3Q2lBZ0lDQWdJQ0FnY21W
MGRYSnVJQ1J1ZFd4c0NpQWdJQ0I5Q24wS0NtWjFibU4wYVc5dUlFZGxkQzFTWVhkRGIyMWliM01nDQpld29nSUNBZ0l5QlBJRUZ6
ZEhKaGJFaDFZaUJ5WlhOd2IyNWtaU0J2Y3lCa2IybHpJR05oYldsdWFHOXpPeUF2WTI5dFltOXpMM1l4TDIxdlpHVnNjeUJ6Wldk
MVpTQnZJSEJoDQpaSEpoYnlCUGNHVnVRVWt1Q2lBZ0lDQm1iM0psWVdOb0lDZ2taWEFnYVc0Z1FDZ2lKR0Z6ZEhKaGJDOWpiMjFp
YjNNdmRqRXZiVzlrWld4eklpd2dJaVJoYzNSeVlXd3ZZMjl0DQpZbTl6TDNZeElpa3BJSHNLSUNBZ0lDQWdJQ0IwY25rZ2V3b2dJ
Q0FnSUNBZ0lDQWdJQ0FrY2lBOUlFbHVkbTlyWlMxWFpXSlNaWEYxWlhOMElDMVZjbWtnSkdWd0lDMVVhVzFsDQpiM1YwVTJWaklE
VWdMVlZ6WlVKaGMybGpVR0Z5YzJsdVp3b2dJQ0FnSUNBZ0lDQWdJQ0JwWmlBb0pISXVRMjl1ZEdWdWRDa2dleUJ5WlhSMWNtNGdK
SEl1UTI5dWRHVnVkQ0I5DQpDaUFnSUNBZ0lDQWdmU0JqWVhSamFDQjdmUW9nSUNBZ2ZRb2dJQ0FnY21WMGRYSnVJQ1J1ZFd4c0Nu
MEtDbVoxYm1OMGFXOXVJRlZ3WkdGMFpTMVBjR1Z1WTI5a1pVTnZibVpwDQpaeWdrYlc5a1pXeHpVbUYzTENBa1kyOXRZbTl6VW1G
M0tTQjdDaUFnSUNBa2JHRmlaV3h6SUQwZ1FIc0tJQ0FnSUNBZ0lDQW5iblpwWkdsaEp5QWdJQ0FnSUQwZ0owNVdTVVJKDQpRU0JP
U1UwbkNpQWdJQ0FnSUNBZ0oyOXdaVzVqYjJSbEp5QWdJQ0E5SUNkUGNHVnVRMjlrWlNjS0lDQWdJQ0FnSUNBbmRHOXJaVzVvWVhK
aWIzSW5JRDBnSjFSdmEyVnVTR0Z5DQpZbTl5SndvZ0lDQWdJQ0FnSUNkellXNWtZbUZ6WlNjZ0lDQWdQU0FuVTJGdVpFSmhjMlVu
Q2lBZ0lDQWdJQ0FnSjNSdmEyVnVjbTkxZEdWeUp5QTlJQ2RVYjJ0bGJsSnZkWFJsDQpjaWNLSUNBZ0lDQWdJQ0FuYm5WdFpYTW5J
Q0FnSUNBZ0lEMGdKMDUxYldWekxtRnBKd29nSUNBZ0lDQWdJQ2RqWTI5a1pTY2dJQ0FnSUNBZ1BTQW5RME52WkdVbkNpQWdJQ0I5
DQpDZ29nSUNBZ2RISjVJSHNLSUNBZ0lDQWdJQ0FrYlc5a1pXeHpSR0YwWVNBOUlDUnRiMlJsYkhOU1lYY2dmQ0JEYjI1MlpYSjBS
bkp2YlMxS2MyOXVDaUFnSUNBZ0lDQWdKRzF2DQpaR1ZzY3lBOUlFQW9KRzF2WkdWc2MwUmhkR0V1WkdGMFlTa0tJQ0FnSUNBZ0lD
QnBaaUFvSkcxdlpHVnNjeTVEYjNWdWRDQXRaWEVnTUNrZ2V3b2dJQ0FnSUNBZ0lDQWdJQ0JYDQpjbWwwWlMxTWIyY2dKM05yYVhB
NklFRnpkSEpoYkVoMVlpQXZkakV2Ylc5a1pXeHpJSFpoZW1sdkp3b2dJQ0FnSUNBZ0lDQWdJQ0J5WlhSMWNtNGdKR1poYkhObENp
QWdJQ0FnDQpJQ0FnZlFvS0lDQWdJQ0FnSUNBaklFUmxaSFZ3YkdsallTQndiM0lnSjI1aGJXVW5JQ2hCYzNSeVlXeElkV0lnWlho
d2IyVWdZMkZrWVNCdGIyUmxiRzhnTW5nNklHbGtJR04xDQpjblJ2SUNzZ2FXUWdjSEpsWm1sNFlXUnZLUzRLSUNBZ0lDQWdJQ0Fq
SUUxaGJuUmxiU0J2SUdSbElHbGtJRzFoYVhNZ1kzVnlkRzhnS0cxaGFYTWdiR2x0Y0c4Z2JtOGdjMlZzDQpaWFJ2Y2lCa2J5QlBj
R1Z1UTI5a1pTa3VDaUFnSUNBZ0lDQWdKSE5sWlc1T1lXMWxJRDBnUUh0OUNpQWdJQ0FnSUNBZ0pHUmxaSFZ3WldRZ1BTQkFLQ2tL
SUNBZ0lDQWdJQ0FrDQpZbmxNWlc0Z1BTQWtiVzlrWld4eklId2dVMjl5ZEMxUFltcGxZM1FnZXlBb0pGOHVhV1FnTFdGeklGdHpk
SEpwYm1kZEtTNU1aVzVuZEdnZ2ZRb2dJQ0FnSUNBZ0lHWnZjbVZoDQpZMmdnS0NSdElHbHVJQ1JpZVV4bGJpa2dld29nSUNBZ0lD
QWdJQ0FnSUNCcFppQW9MVzV2ZENBa2JTNXBaQ2tnZXlCamIyNTBhVzUxWlNCOUNpQWdJQ0FnSUNBZ0lDQWdJQ1J1DQpZVzFsUzJW
NUlEMGdhV1lnS0NSdExtNWhiV1VwSUhzZ1czTjBjbWx1WjEwa2JTNXVZVzFsSUgwZ1pXeHpaU0I3SUZ0emRISnBibWRkSkcwdWFX
UWdmUW9nSUNBZ0lDQWdJQ0FnDQpJQ0JwWmlBb0pITmxaVzVPWVcxbExrTnZiblJoYVc1elMyVjVLQ1J1WVcxbFMyVjVLU2tnZXlC
amIyNTBhVzUxWlNCOUNpQWdJQ0FnSUNBZ0lDQWdJQ1J6WldWdVRtRnRaVnNrDQpibUZ0WlV0bGVWMGdQU0FrZEhKMVpRb2dJQ0Fn
SUNBZ0lDQWdJQ0FrWkdWa2RYQmxaQ0FyUFNBa2JRb2dJQ0FnSUNBZ0lIMEtDaUFnSUNBZ0lDQWdKRzF2WkdWc2MwaGhjMmdnDQpQ
U0JiYjNKa1pYSmxaRjFBZTMwS0lDQWdJQ0FnSUNCbWIzSmxZV05vSUNna2JTQnBiaUFrWkdWa2RYQmxaQ2tnZXdvZ0lDQWdJQ0Fn
SUNBZ0lDQWtZbUZ6WlU1aGJXVWdQU0JwDQpaaUFvSkcwdWJtRnRaU2tnZXlBa2JTNXVZVzFsSUgwZ1pXeHpaU0I3SUNSdExtbGtJ
SDBLSUNBZ0lDQWdJQ0FnSUNBZ0pHOTNibVZ5SUQwZ2FXWWdLQ1J0TG05M2JtVmtYMko1DQpLU0I3SUNSdExtOTNibVZrWDJKNUlI
MGdaV3h6WlNCN0lDUnRMbkJ5YjNacFpHVnlJSDBLSUNBZ0lDQWdJQ0FnSUNBZ0pHeGhZbVZzSUQwZ0pHNTFiR3dLSUNBZ0lDQWdJ
Q0FnDQpJQ0FnYVdZZ0tDUnZkMjVsY2lBdFlXNWtJQ1JzWVdKbGJITXVRMjl1ZEdGcGJuTkxaWGtvSkc5M2JtVnlLU2tnZXlBa2JH
RmlaV3dnUFNBa2JHRmlaV3h6V3lSdmQyNWxjbDBnDQpmUW9nSUNBZ0lDQWdJQ0FnSUNBa1pHbHpjR3hoZVU1aGJXVWdQU0JwWmlB
b0pHeGhZbVZzS1NCN0lDSWtZbUZ6WlU1aGJXVWdLQ1JzWVdKbGJDa2lJSDBnWld4elpTQjdJQ0lrDQpZbUZ6WlU1aGJXVWlJSDBL
SUNBZ0lDQWdJQ0FnSUNBZ0pHMXZaR1ZzYzBoaGMyaGJKRzB1YVdSZElEMGdRSHNnYm1GdFpTQTlJQ1JrYVhOd2JHRjVUbUZ0WlNC
OUNpQWdJQ0FnDQpJQ0FnZlFvS0lDQWdJQ0FnSUNBaklFTnZiV0p2Y3pvZ1IwVlVJQzlqYjIxaWIzTXZkakV2Ylc5a1pXeHpJQzAr
SUhzZ1pHRjBZVG9nVzNzZ2FXUTZJQ0k4Ym05dFpTQmtieUJqDQpiMjFpYno0aUxDQXVMaTRnZlYwZ2ZRb2dJQ0FnSUNBZ0lDUmpi
MjFpYjNOSVlYTm9JRDBnVzI5eVpHVnlaV1JkUUh0OUNpQWdJQ0FnSUNBZ2FXWWdLQ1J1ZFd4c0lDMXVaU0FrDQpZMjl0WW05elVt
RjNJQzFoYm1RZ0pHTnZiV0p2YzFKaGR5NVVjbWx0S0NrcElIc0tJQ0FnSUNBZ0lDQWdJQ0FnZEhKNUlIc0tJQ0FnSUNBZ0lDQWdJ
Q0FnSUNBZ0lDUmpSR0YwDQpZU0E5SUNSamIyMWliM05TWVhjZ2ZDQkRiMjUyWlhKMFJuSnZiUzFLYzI5dUNpQWdJQ0FnSUNBZ0lD
QWdJQ0FnSUNBa1kweHBjM1FnUFNCQUtDa0tJQ0FnSUNBZ0lDQWdJQ0FnDQpJQ0FnSUdsbUlDZ2tiblZzYkNBdGJtVWdKR05FWVhS
aExtUmhkR0VwSUhzZ0pHTk1hWE4wSUQwZ1FDZ2tZMFJoZEdFdVpHRjBZU2tnZlFvZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnDQpaV3h6
WldsbUlDZ2tiblZzYkNBdGJtVWdKR05FWVhSaExtTnZiV0p2Y3lrZ2V5QWtZMHhwYzNRZ1BTQkFLQ1JqUkdGMFlTNWpiMjFpYjNN
cElIMEtJQ0FnSUNBZ0lDQWdJQ0FnDQpJQ0FnSUdWc2MyVnBaaUFvSkdORVlYUmhJQzFwY3lCYlUzbHpkR1Z0TGtGeWNtRjVYU2tn
ZXlBa1kweHBjM1FnUFNCQUtDUmpSR0YwWVNrZ2ZRb0tJQ0FnSUNBZ0lDQWdJQ0FnDQpJQ0FnSUdadmNtVmhZMmdnS0NSaklHbHVJ
Q1JqVEdsemRDa2dld29nSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnSUNSamFXUWdQU0FrYm5Wc2JBb2dJQ0FnSUNBZ0lDQWdJQ0Fn
DQpJQ0FnSUNBZ0lHbG1JQ2drWXlBdGFYTWdXM04wY21sdVoxMHBJSHNnSkdOcFpDQTlJQ1JqSUgwS0lDQWdJQ0FnSUNBZ0lDQWdJ
Q0FnSUNBZ0lDQmxiSE5sYVdZZ0tDUmpMbWxrDQpLU0I3SUNSamFXUWdQU0JiYzNSeWFXNW5YU1JqTG1sa0lIMEtJQ0FnSUNBZ0lD
QWdJQ0FnSUNBZ0lDQWdJQ0JsYkhObGFXWWdLQ1JqTG01aGJXVXBJSHNnSkdOcFpDQTlJRnR6DQpkSEpwYm1kZEpHTXVibUZ0WlNC
OUNpQWdJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdhV1lnS0MxdWIzUWdKR05wWkNrZ2V5QmpiMjUwYVc1MVpTQjlDaUFnSUNBZ0lD
QWdJQ0FnDQpJQ0FnSUNBZ0lDQWdKR051WVcxbElEMGdhV1lnS0Nna1l5QXRhWE51YjNRZ1czTjBjbWx1WjEwcElDMWhibVFnSkdN
dWJtRnRaU2tnZXlCYmMzUnlhVzVuWFNSakxtNWhiV1VnDQpmU0JsYkhObElIc2dKR05wWkNCOUNpQWdJQ0FnSUNBZ0lDQWdJQ0Fn
SUNBZ0lDQWdKR052YldKdmMwaGhjMmhiSkdOcFpGMGdQU0JBZXlCdVlXMWxJRDBnSkdOdVlXMWxJSDBLDQpJQ0FnSUNBZ0lDQWdJ
Q0FnSUNBZ0lIMEtJQ0FnSUNBZ0lDQWdJQ0FnZlNCallYUmphQ0I3Q2lBZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0JYY21sMFpTMU1iMmNn
SW5kaGNtNDZJR1poDQpiR2hoSUdGdklHeGxjaUJqYjIxaWIzTTZJQ1JmSWdvZ0lDQWdJQ0FnSUNBZ0lDQjlDaUFnSUNBZ0lDQWdm
UW9LSUNBZ0lDQWdJQ0FrWTJabklEMGdXMjl5WkdWeVpXUmRRSHQ5DQpDaUFnSUNBZ0lDQWdhV1lnS0ZSbGMzUXRVR0YwYUNBa1ky
Wm5VR0YwYUNrZ2V3b2dJQ0FnSUNBZ0lDQWdJQ0IwY25rZ2V3b2dJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ0pISmhkeUE5DQpJRWRsZEMx
RGIyNTBaVzUwSUNSalptZFFZWFJvSUMxU1lYY2dMVVZ1WTI5a2FXNW5JRlZVUmpnS0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnSUdsbUlD
Z2tjbUYzTGxSeWFXMG9LU2tnDQpld29nSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnSUNSd1lYSnpaV1FnUFNBa2NtRjNJSHdnUTI5
dWRtVnlkRVp5YjIwdFNuTnZiZ29nSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnDQpJQ1JqWm1jZ1BTQkRiMjUyWlhKMFZHOHRUM0pr
WlhKbFpFaGhjMmgwWVdKc1pTQWtjR0Z5YzJWa0NpQWdJQ0FnSUNBZ0lDQWdJQ0FnSUNCOUNpQWdJQ0FnSUNBZ0lDQWdJSDBnDQpZ
MkYwWTJnZ2V3b2dJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ1YzSnBkR1V0VEc5bklDSjNZWEp1T2lCdmNHVnVZMjlrWlM1cWMyOXVJR052
YlNCS1UwOU9JR2x1ZG1Gc2FXUnZMQ0J5DQpaV055YVdGdVpHODZJQ1JmSWdvZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnSkdObVp5QTlJ
RnR2Y21SbGNtVmtYVUI3ZlFvZ0lDQWdJQ0FnSUNBZ0lDQjlDaUFnSUNBZ0lDQWdmUW9nDQpJQ0FnSUNBZ0lHbG1JQ2d0Ym05MElD
UmpabWN1UTI5dWRHRnBibk1vSjNCeWIzWnBaR1Z5Y3ljcElDMXZjaUFrWTJabld5ZHdjbTkyYVdSbGNuTW5YU0F0YVhOdWIzUWdX
MU41DQpjM1JsYlM1RGIyeHNaV04wYVc5dWN5NUpSR2xqZEdsdmJtRnllVjBwSUhzS0lDQWdJQ0FnSUNBZ0lDQWdKR05tWjFzbmNI
SnZkbWxrWlhKekoxMGdQU0JiYjNKa1pYSmxaRjFBDQplMzBLSUNBZ0lDQWdJQ0I5Q2lBZ0lDQWdJQ0FnSkdWNGFYTjBhVzVuUzJW
NUlEMGdKMkZ6ZEhKaGJDMXNiMk5oYkNjS0lDQWdJQ0FnSUNCcFppQW9KR05tWjFzbmNISnZkbWxrDQpaWEp6SjEwdVEyOXVkR0Zw
Ym5Nb0oyRnpkSEpoYkdoMVlpY3BLU0I3Q2lBZ0lDQWdJQ0FnSUNBZ0lDUndjbVYySUQwZ0pHTm1aMXNuY0hKdmRtbGtaWEp6SjEx
YkoyRnpkSEpoDQpiR2gxWWlkZENpQWdJQ0FnSUNBZ0lDQWdJR2xtSUNna2NISmxkaUF0YVhNZ1cxTjVjM1JsYlM1RGIyeHNaV04w
YVc5dWN5NUpSR2xqZEdsdmJtRnllVjBnTFdGdVpDQWtjSEpsDQpkaTVEYjI1MFlXbHVjeWduYzJWMGRHbHVaM01uS1NBdFlXNWtJ
Q1J3Y21WMld5ZHpaWFIwYVc1bmN5ZGRMa052Ym5SaGFXNXpLQ2RoY0dsTFpYa25LU2tnZXdvZ0lDQWdJQ0FnDQpJQ0FnSUNBZ0lD
QWdKR3NnUFNCYmMzUnlhVzVuWFNSd2NtVjJXeWR6WlhSMGFXNW5jeWRkV3lkaGNHbExaWGtuWFFvZ0lDQWdJQ0FnSUNBZ0lDQWdJ
Q0FnYVdZZ0tDUnJMbFJ5DQphVzBvS1NrZ2V5QWtaWGhwYzNScGJtZExaWGtnUFNBa2F5QjlDaUFnSUNBZ0lDQWdJQ0FnSUgwS0lD
QWdJQ0FnSUNCOUNnb2dJQ0FnSUNBZ0lDUmpabWRiSjNCeWIzWnBaR1Z5DQpjeWRkV3lkaGMzUnlZV3hvZFdJblhTQTlJRnR2Y21S
bGNtVmtYVUI3Q2lBZ0lDQWdJQ0FnSUNBZ0lHNWhiV1VnSUNBZ0lEMGdKMEZ6ZEhKaGJFaDFZaUFvUzI5eVpTa25DaUFnDQpJQ0Fn
SUNBZ0lDQWdJSEJoWTJ0aFoyVWdJRDBnSjBCaGFTMXpaR3N2YjNCbGJtRnBMV052YlhCaGRHbGliR1VuQ2lBZ0lDQWdJQ0FnSUNB
Z0lITmxkSFJwYm1keklEMGdXMjl5DQpaR1Z5WldSZFFIc0tJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ0lHSmhjMlZWVWt3Z1BTQWlKR0Z6
ZEhKaGJDOTJNU0lLSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdJR0Z3YVV0bGVTQWdQU0FrDQpaWGhwYzNScGJtZExaWGtLSUNBZ0lDQWdJ
Q0FnSUNBZ2ZRb2dJQ0FnSUNBZ0lDQWdJQ0J0YjJSbGJITWdJQ0E5SUNSdGIyUmxiSE5JWVhOb0NpQWdJQ0FnSUNBZ2ZRb0tJQ0Fn
DQpJQ0FnSUNCcFppQW9KRzUxYkd3Z0xXVnhJQ1JqYjIxaWIzTlNZWGNwSUhzS0lDQWdJQ0FnSUNBZ0lDQWdJeUJPWVc4Z1kyOXVj
MlZuZFdsMUlHeGxjaUF2WTI5dFltOXpMM1l4DQpJRzVsYzNSbElHTnBZMnh2SUNoMGFXMWxiM1YwTDJWeWNtOHBPaUJ3Y21WelpY
SjJZU0J2SUdKc2IyTnZJR0YwZFdGc0xnb2dJQ0FnSUNBZ0lIMGdaV3h6WldsbUlDZ2tZMjl0DQpZbTl6U0dGemFDNURiM1Z1ZENB
dFozUWdNQ2tnZXdvZ0lDQWdJQ0FnSUNBZ0lDQWtZMlpuV3lkd2NtOTJhV1JsY25NblhWc25ZWE4wY21Gc2FIVmlMV052YldKdmN5
ZGRJRDBnDQpXMjl5WkdWeVpXUmRRSHNLSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdJRzVoYldVZ0lDQWdJRDBnSjBGemRISmhiRWgxWWlC
RGIyMWliM01uQ2lBZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0J3DQpZV05yWVdkbElDQTlJQ2RBWVdrdGMyUnJMMjl3Wlc1aGFTMWpiMjF3
WVhScFlteGxKd29nSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdjMlYwZEdsdVozTWdQU0JiYjNKa1pYSmxaRjFBDQpld29nSUNBZ0lDQWdJ
Q0FnSUNBZ0lDQWdJQ0FnSUdKaGMyVlZVa3dnUFNBaUpHRnpkSEpoYkM5amIyMWliM012ZGpFaUNpQWdJQ0FnSUNBZ0lDQWdJQ0Fn
SUNBZ0lDQWdZWEJwDQpTMlY1SUNBOUlDUmxlR2x6ZEdsdVowdGxlUW9nSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdmUW9nSUNBZ0lDQWdJ
Q0FnSUNBZ0lDQWdiVzlrWld4eklDQWdQU0FrWTI5dFltOXpTR0Z6DQphQW9nSUNBZ0lDQWdJQ0FnSUNCOUNpQWdJQ0FnSUNBZ2ZT
QmxiSE5sYVdZZ0tDUmpabWRiSjNCeWIzWnBaR1Z5Y3lkZExrTnZiblJoYVc1ektDZGhjM1J5WVd4b2RXSXRZMjl0DQpZbTl6Snlr
cElIc0tJQ0FnSUNBZ0lDQWdJQ0FnSXlCUElFRnpkSEpoYkVoMVlpQnlaWE53YjI1a1pYVWdaU0JoSUd4cGMzUmhJR1JsSUdOdmJX
SnZjeUJsYzNSaElIWmhlbWxoDQpPaUJ5WlcxdmRtVWdieUJpYkc5amJ5QmhiblJwWjI4dUNpQWdJQ0FnSUNBZ0lDQWdJQ1JqWm1k
YkozQnliM1pwWkdWeWN5ZGRMbEpsYlc5MlpTZ25ZWE4wY21Gc2FIVmlMV052DQpiV0p2Y3ljcENpQWdJQ0FnSUNBZ2ZRb0tJQ0Fn
SUNBZ0lDQWtZMlpuUkdseUlEMGdVM0JzYVhRdFVHRjBhQ0FrWTJablVHRjBhQ0F0VUdGeVpXNTBDaUFnSUNBZ0lDQWdhV1lnDQpL
QzF1YjNRZ0tGUmxjM1F0VUdGMGFDQWtZMlpuUkdseUtTa2dleUJPWlhjdFNYUmxiU0F0U1hSbGJWUjVjR1VnUkdseVpXTjBiM0o1
SUMxUVlYUm9JQ1JqWm1kRWFYSWdMVVp2DQpjbU5sSUh3Z1QzVjBMVTUxYkd3Z2ZRb2dJQ0FnSUNBZ0lDUnFjMjl1VDNWMElEMGdK
R05tWnlCOElFTnZiblpsY25SVWJ5MUtjMjl1SUMxRVpYQjBhQ0F5TUFvZ0lDQWdJQ0FnDQpJQ1IwYlhBZ1BTQWtZMlpuVUdGMGFD
QXJJQ2N1WVhOMGNtRnNMblJ0Y0NjS0lDQWdJQ0FnSUNBa2RYUm1PRTV2UW05dElEMGdUbVYzTFU5aWFtVmpkQ0JUZVhOMFpXMHVW
R1Y0DQpkQzVWVkVZNFJXNWpiMlJwYm1jZ0pHWmhiSE5sQ2lBZ0lDQWdJQ0FnVzFONWMzUmxiUzVKVHk1R2FXeGxYVG82VjNKcGRH
VkJiR3hVWlhoMEtDUjBiWEFzSUNScWMyOXVUM1YwDQpMQ0FrZFhSbU9FNXZRbTl0S1FvZ0lDQWdJQ0FnSUUxdmRtVXRTWFJsYlNB
dFVHRjBhQ0FrZEcxd0lDMUVaWE4wYVc1aGRHbHZiaUFrWTJablVHRjBhQ0F0Um05eVkyVUtJQ0FnDQpJQ0FnSUNCWGNtbDBaUzFN
YjJjZ0tDSnplVzVqT2lCN01IMGdiVzlrWld4dmN5QmxJSHN4ZlNCamIyMWliM01nWjNKaGRtRmtiM01pSUMxbUlDUnRiMlJsYkhO
SVlYTm9Ma052DQpkVzUwTENBa1kyOXRZbTl6U0dGemFDNURiM1Z1ZENrS0lDQWdJQ0FnSUNCeVpYUjFjbTRnSkhSeWRXVUtJQ0Fn
SUgwZ1kyRjBZMmdnZXdvZ0lDQWdJQ0FnSUZkeWFYUmxMVXh2DQpaeUFpWlhKeWJ5QnVieUJ6ZVc1ak9pQWtYeUlLSUNBZ0lDQWdJ
Q0J5WlhSMWNtNGdKR1poYkhObENpQWdJQ0I5Q24wS0NsZHlhWFJsTFV4dlp5QW5kMkYwWTJobGNpQnpkR0Z5DQpkR1ZrSUNodGIy
UmxiRzl6SUNzZ1kyOXRZbTl6S1NjS0pHeGhjM1JJWVhOb0lEMGdKeWNLQ25SeWVTQjdDaUFnSUNCM2FHbHNaU0FvSkhSeWRXVXBJ
SHNLSUNBZ0lDQWdJQ0FrDQpjbUYzSUQwZ1IyVjBMVkpoZDAxdlpHVnNjd29nSUNBZ0lDQWdJQ1JqYjIxaWIzTlNZWGNnUFNCSFpY
UXRVbUYzUTI5dFltOXpDaUFnSUNBZ0lDQWdhV1lnS0NSdWRXeHNJQzF1DQpaU0FrY21GM0tTQjdDaUFnSUNBZ0lDQWdJQ0FnSUNN
Z1NHRnphQ0JrYnlCamIyNTBaWFZrYnlCcWRXNTBieUFvYlc5a1pXeHZjeUFySUdOdmJXSnZjeWtnY0hKaElHUmxkR1ZqDQpkR0Z5
SUhGMVlXeHhkV1Z5SUcxMVpHRnVZMkVLSUNBZ0lDQWdJQ0FnSUNBZ0pHTnZiV0pwYm1Wa0lEMGdKSEpoZHlBcklDSmdiaTB0TFVO
UFRVSlBVeTB0TFdCdUlpQXJJQ2drDQpZMjl0WW05elVtRjNJQzFoY3lCYmMzUnlhVzVuWFNrS0lDQWdJQ0FnSUNBZ0lDQWdKRzFr
TlNBOUlGdFRlWE4wWlcwdVUyVmpkWEpwZEhrdVEzSjVjSFJ2WjNKaGNHaDVMazFFDQpOVjA2T2tOeVpXRjBaU2dwQ2lBZ0lDQWdJ
Q0FnSUNBZ0lDUm9ZWE5vSUQwZ1cxTjVjM1JsYlM1Q2FYUkRiMjUyWlhKMFpYSmRPanBVYjFOMGNtbHVaeWdrYldRMUxrTnZiWEIx
DQpkR1ZJWVhOb0tGdFRlWE4wWlcwdVZHVjRkQzVGYm1OdlpHbHVaMTA2T2xWVVJqZ3VSMlYwUW5sMFpYTW9KR052YldKcGJtVmtL
U2twTGxKbGNHeGhZMlVvSnkwbkxDQW5KeWtLDQpJQ0FnSUNBZ0lDQWdJQ0FnSkcxa05TNUVhWE53YjNObEtDa0tDaUFnSUNBZ0lD
QWdJQ0FnSUdsbUlDZ2thR0Z6YUNBdGJtVWdKR3hoYzNSSVlYTm9LU0I3Q2lBZ0lDQWdJQ0FnDQpJQ0FnSUNBZ0lDQWtiMnhrSUQw
Z0pHeGhjM1JJWVhOb0NpQWdJQ0FnSUNBZ0lDQWdJQ0FnSUNCcFppQW9WWEJrWVhSbExVOXdaVzVqYjJSbFEyOXVabWxuSUNSeVlY
Y2dKR052DQpiV0p2YzFKaGR5a2dld29nSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnSUNSc1lYTjBTR0Z6YUNBOUlDUm9ZWE5vQ2lB
Z0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ2FXWWdLQ1J2DQpiR1FnTFdWeElDY25LU0I3Q2lBZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0Fn
SUNBZ0lDQWdJRmR5YVhSbExVeHZaeUFuY0hKcGJXVnBjbThnYzNsdVl5QmhjRzl6SUdKdmIzUW5DaUFnDQpJQ0FnSUNBZ0lDQWdJ
Q0FnSUNBZ0lDQWdmU0JsYkhObElIc0tJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ1YzSnBkR1V0VEc5bklDZ2liVzlr
Wld4dmN5OWpiMjFpDQpiM01nYlhWa1lYSmhiVG9nYUdGemFDQjdNSDBnTFQ0Z2V6RjlJaUF0WmlBa2IyeGtMbE4xWW5OMGNtbHVa
eWd3TERncExDQWthR0Z6YUM1VGRXSnpkSEpwYm1jb01DdzRLU2tLDQpJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0I5Q2lBZ0lD
QWdJQ0FnSUNBZ0lDQWdJQ0I5Q2lBZ0lDQWdJQ0FnSUNBZ0lIMEtJQ0FnSUNBZ0lDQjlDaUFnSUNBZ0lDQWdVM1JoDQpjblF0VTJ4
bFpYQWdMVk5sWTI5dVpITWdKSEJ2Ykd4VFpXTnZibVJ6Q2lBZ0lDQjlDbjBnWm1sdVlXeHNlU0I3Q2lBZ0lDQWtiWFYwWlhndVVt
VnNaV0Z6WlUxMWRHVjRLQ2tLDQpJQ0FnSUNSdGRYUmxlQzVFYVhOd2IzTmxLQ2tLZlFvPQ0KI19fQVNUUkFMX1BTMV9FTkRfXw0K
`,
    "install.ps1": `
IyBBc3RyYWxIdWIgQnJpZGdlIC0gaW5zdGFsYWRvciAxLWNsaXF1ZSAobW9kZWxvcyBpbmRpdmlkdWFpcyArIGNvbWJvcykKIyBM
ZSAvdjEvbW9kZWxzIGUgL2NvbWJvcy92MS9tb2RlbHMgZG8gQXN0cmFsSHViIGUgbWVzY2xhIG9zIHByb3ZpZGVycwojICJhc3Ry
YWxodWIiIGUgImFzdHJhbGh1Yi1jb21ib3MiIG5vIG9wZW5jb2RlLmpzb24uCiMgQ29tcGFuaW9uIGRvIHBsdWdpbiBodHRwczov
L2dpdGh1Yi5jb20vaVRyaXN0YW9vL2tvcmUtYXN0cmFsaHViLXdpemFyZAoKJEVycm9yQWN0aW9uUHJlZmVyZW5jZSA9ICdTdG9w
JwoKJGFzdHJhbCAgPSAnaHR0cDovLzEyNy4wLjAuMTo0MzE5JwokY2ZnUGF0aCA9IEpvaW4tUGF0aCAkSE9NRSAnLmNvbmZpZ1xv
cGVuY29kZVxvcGVuY29kZS5qc29uJwoKV3JpdGUtSG9zdCAnJwpXcml0ZS1Ib3N0ICc9PT09PT09PT09PT09PT09PT09PT09PT09
PT09PT09PT09PT09PT09PT09PT09PScgLUZvcmVncm91bmRDb2xvciBDeWFuCldyaXRlLUhvc3QgJyAgQXN0cmFsSHViIEJyaWRn
ZSAtIEluc3RhbGFkb3InIC1Gb3JlZ3JvdW5kQ29sb3IgQ3lhbgpXcml0ZS1Ib3N0ICc9PT09PT09PT09PT09PT09PT09PT09PT09
PT09PT09PT09PT09PT09PT09PT09PScgLUZvcmVncm91bmRDb2xvciBDeWFuCldyaXRlLUhvc3QgJycKCiMgLS0tLSAxLiBDb25m
aXJtYSBxdWUgbyBBc3RyYWxIdWIgZXN0YSByb2RhbmRvIC0tLS0KV3JpdGUtSG9zdCAnWzEvNF0gVmVyaWZpY2FuZG8gQXN0cmFs
SHViIGVtIDEyNy4wLjAuMTo0MzE5Li4uJwp0cnkgewogICAgJGxpdmUgPSBJbnZva2UtV2ViUmVxdWVzdCAtVXJpICgiJGFzdHJh
bC9saXZlIikgLVRpbWVvdXRTZWMgMyAtVXNlQmFzaWNQYXJzaW5nCiAgICBpZiAoJGxpdmUuU3RhdHVzQ29kZSAtbmUgMjAwKSB7
IHRocm93ICdIVFRQICcgKyAkbGl2ZS5TdGF0dXNDb2RlIH0KICAgIFdyaXRlLUhvc3QgJyAgICAgIE9LIC0gQXN0cmFsSHViIGVz
dGEgcm9kYW5kby4nIC1Gb3JlZ3JvdW5kQ29sb3IgR3JlZW4KfQpjYXRjaCB7CiAgICBXcml0ZS1Ib3N0ICcgICAgICBFUlJPIC0g
QXN0cmFsSHViIG5hbyBlc3RhIHJvZGFuZG8hJyAtRm9yZWdyb3VuZENvbG9yIFJlZAogICAgV3JpdGUtSG9zdCAnICAgICAgQWJy
YSBvIEFzdHJhbEh1YiBwcmltZWlybyBlIHJvZGUgZXNzZSBpbnN0YWxhZG9yIGRlIG5vdm8uJyAtRm9yZWdyb3VuZENvbG9yIFll
bGxvdwogICAgZXhpdCAxCn0KCiMgLS0tLSAyLiBCYWl4YSBsaXN0YSBkZSBtb2RlbG9zIGUgY29tYm9zIC0tLS0KV3JpdGUtSG9z
dCAnJwpXcml0ZS1Ib3N0ICdbMi80XSBCYWl4YW5kbyBtb2RlbG9zIGUgY29tYm9zIGRvIEFzdHJhbEh1Yi4uLicKdHJ5IHsKICAg
ICRyID0gSW52b2tlLVdlYlJlcXVlc3QgLVVyaSAoIiRhc3RyYWwvdjEvbW9kZWxzIikgLVRpbWVvdXRTZWMgMTAgLVVzZUJhc2lj
UGFyc2luZwogICAgJG1vZGVsc0RhdGEgPSAkci5Db250ZW50IHwgQ29udmVydEZyb20tSnNvbgogICAgJG1vZGVscyA9IEAoJG1v
ZGVsc0RhdGEuZGF0YSkKICAgIGlmICgkbW9kZWxzLkNvdW50IC1lcSAwKSB7IHRocm93ICdsaXN0YSB2YXppYScgfQogICAgV3Jp
dGUtSG9zdCAoIiAgICAgIE9LIC0gezB9IG1vZGVsb3MgZGlzcG9uaXZlaXMuIiAtZiAkbW9kZWxzLkNvdW50KSAtRm9yZWdyb3Vu
ZENvbG9yIEdyZWVuCn0KY2F0Y2ggewogICAgV3JpdGUtSG9zdCAnICAgICAgRVJSTyAtIHNlbSBtb2RlbG9zIG5vIEFzdHJhbEh1
Yi4nIC1Gb3JlZ3JvdW5kQ29sb3IgUmVkCiAgICBXcml0ZS1Ib3N0ICcgICAgICBDcmllIHBlbG8gbWVub3MgMSBjb250YSBlbSBh
bGd1bSBwcm92aWRlciBubyBBc3RyYWxIdWIuJyAtRm9yZWdyb3VuZENvbG9yIFllbGxvdwogICAgZXhpdCAxCn0KCiRjb21ib3Mg
PSBAKCkKJGNvbWJvc0ZldGNoZWQgPSAkZmFsc2UKdHJ5IHsKICAgICRjb21ib3NSZXMgPSAkbnVsbAogICAgZm9yZWFjaCAoJGVw
IGluIEAoIiRhc3RyYWwvY29tYm9zL3YxL21vZGVscyIsICIkYXN0cmFsL2NvbWJvcy92MSIpKSB7CiAgICAgICAgdHJ5IHsKICAg
ICAgICAgICAgJGNvbWJvc1JlcyA9IEludm9rZS1XZWJSZXF1ZXN0IC1VcmkgJGVwIC1UaW1lb3V0U2VjIDEwIC1Vc2VCYXNpY1Bh
cnNpbmcKICAgICAgICAgICAgaWYgKCRjb21ib3NSZXMpIHsgYnJlYWsgfQogICAgICAgIH0gY2F0Y2gge30KICAgIH0KICAgIGlm
ICgkY29tYm9zUmVzKSB7CiAgICAgICAgJGNvbWJvc0ZldGNoZWQgPSAkdHJ1ZQogICAgICAgIGlmICgkY29tYm9zUmVzLkNvbnRl
bnQpIHsKICAgICAgICAgICAgJGNvbWJvc0RhdGEgPSAkY29tYm9zUmVzLkNvbnRlbnQgfCBDb252ZXJ0RnJvbS1Kc29uCiAgICAg
ICAgICAgIGlmICgkbnVsbCAtbmUgJGNvbWJvc0RhdGEuZGF0YSkgeyAkY29tYm9zID0gQCgkY29tYm9zRGF0YS5kYXRhKSB9CiAg
ICAgICAgICAgIGVsc2VpZiAoJG51bGwgLW5lICRjb21ib3NEYXRhLmNvbWJvcykgeyAkY29tYm9zID0gQCgkY29tYm9zRGF0YS5j
b21ib3MpIH0KICAgICAgICAgICAgZWxzZWlmICgkY29tYm9zRGF0YSAtaXMgW1N5c3RlbS5BcnJheV0pIHsgJGNvbWJvcyA9IEAo
JGNvbWJvc0RhdGEpIH0KICAgICAgICB9CiAgICAgICAgV3JpdGUtSG9zdCAoIiAgICAgIE9LIC0gezB9IGNvbWJvcyBkaXNwb25p
dmVpcy4iIC1mICRjb21ib3MuQ291bnQpIC1Gb3JlZ3JvdW5kQ29sb3IgR3JlZW4KICAgIH0KICAgIGVsc2UgewogICAgICAgIFdy
aXRlLUhvc3QgJyAgICAgIEFWSVNPIC0gbmFvIGNvbnNlZ3VpIGxlciBvcyBjb21ib3M7IGJsb2NvIGF0dWFsIChzZSBob3V2ZXIp
IHNlcmEgcHJlc2VydmFkby4nIC1Gb3JlZ3JvdW5kQ29sb3IgWWVsbG93CiAgICB9Cn0KY2F0Y2ggewogICAgV3JpdGUtSG9zdCAn
ICAgICAgQVZJU08gLSBuYW8gY29uc2VndWkgbGVyIG9zIGNvbWJvczsgYmxvY28gYXR1YWwgKHNlIGhvdXZlcikgc2VyYSBwcmVz
ZXJ2YWRvLicgLUZvcmVncm91bmRDb2xvciBZZWxsb3cKfQoKIyBSb3R1bG9zIGFtaWdhdmVpcyBkb3MgcHJvdmlkZXJzIHVwc3Ry
ZWFtCiRsYWJlbHMgPSBAewogICAgJ252aWRpYScgICAgICA9ICdOVklESUEgTklNJwogICAgJ29wZW5jb2RlJyAgICA9ICdPcGVu
Q29kZScKICAgICd0b2tlbmhhcmJvcicgPSAnVG9rZW5IYXJib3InCiAgICAnc2FuZGJhc2UnICAgID0gJ1NhbmRCYXNlJwogICAg
J3Rva2Vucm91dGVyJyA9ICdUb2tlblJvdXRlcicKICAgICdudW1lcycgICAgICAgPSAnTnVtZXMuYWknCiAgICAnY2NvZGUnICAg
ICAgID0gJ0NDb2RlJwp9CgojIERlZHVwbGljYSBwb3IgJ25hbWUnIChvIEFzdHJhbEh1YiBleHBvZSBjYWRhIG1vZGVsbyAyeDog
aWQgY3VydG8gJ2JpZy1waWNrbGUnCiMgZSBpZCBjb20gcHJlZml4byAnb3BlbmNvZGUvYmlnLXBpY2tsZScgLSBhbWJvcyBtZXNt
byBuYW1lKS4gTWFudGVtIG8gZGUgaWQgbWFpcyBjdXJ0by4KJHNlZW5OYW1lID0gQHt9CiRkZWR1cGVkID0gQCgpCiRieUxlbiA9
ICRtb2RlbHMgfCBTb3J0LU9iamVjdCB7ICgkXy5pZCAtYXMgW3N0cmluZ10pLkxlbmd0aCB9CmZvcmVhY2ggKCRtIGluICRieUxl
bikgewogICAgaWYgKC1ub3QgJG0uaWQpIHsgY29udGludWUgfQogICAgJG5hbWVLZXkgPSBpZiAoJG0ubmFtZSkgeyBbc3RyaW5n
XSRtLm5hbWUgfSBlbHNlIHsgW3N0cmluZ10kbS5pZCB9CiAgICBpZiAoJHNlZW5OYW1lLkNvbnRhaW5zS2V5KCRuYW1lS2V5KSkg
eyBjb250aW51ZSB9CiAgICAkc2Vlbk5hbWVbJG5hbWVLZXldID0gJHRydWUKICAgICRkZWR1cGVkICs9ICRtCn0KJHJlbW92ZWQg
PSAkbW9kZWxzLkNvdW50IC0gJGRlZHVwZWQuQ291bnQKaWYgKCRyZW1vdmVkIC1ndCAwKSB7IFdyaXRlLUhvc3QgKCIgICAgICBS
ZW1vdmlkb3MgezB9IG1vZGVsb3MgZHVwbGljYWRvcyAobWVzbW8gbmFtZSkuIiAtZiAkcmVtb3ZlZCkgLUZvcmVncm91bmRDb2xv
ciBEYXJrWWVsbG93IH0KCiMgTW9udGEgbyBtYXBhIGRlIG1vZGVscyBubyBmb3JtYXRvIHF1ZSBvIG9wZW5jb2RlLmpzb24gZXNw
ZXJhCiRtb2RlbHNIYXNoID0gW29yZGVyZWRdQHt9CmZvcmVhY2ggKCRtIGluICRkZWR1cGVkKSB7CiAgICAkYmFzZU5hbWUgPSBp
ZiAoJG0ubmFtZSkgeyAkbS5uYW1lIH0gZWxzZSB7ICRtLmlkIH0KICAgICRvd25lciA9IGlmICgkbS5vd25lZF9ieSkgeyAkbS5v
d25lZF9ieSB9IGVsc2UgeyAkbS5wcm92aWRlciB9CiAgICAkbGFiZWwgPSAkbnVsbAogICAgaWYgKCRvd25lciAtYW5kICRsYWJl
bHMuQ29udGFpbnNLZXkoJG93bmVyKSkgeyAkbGFiZWwgPSAkbGFiZWxzWyRvd25lcl0gfQogICAgJGRpc3BsYXlOYW1lID0gaWYg
KCRsYWJlbCkgeyAiJGJhc2VOYW1lICgkbGFiZWwpIiB9IGVsc2UgeyAiJGJhc2VOYW1lIiB9CiAgICAkbW9kZWxzSGFzaFskbS5p
ZF0gPSBAeyBuYW1lID0gJGRpc3BsYXlOYW1lIH0KfQoKJGNvbWJvc0hhc2ggPSBbb3JkZXJlZF1Ae30KZm9yZWFjaCAoJGMgaW4g
JGNvbWJvcykgewogICAgJGNpZCA9ICRudWxsCiAgICBpZiAoJGMgLWlzIFtzdHJpbmddKSB7ICRjaWQgPSAkYyB9CiAgICBlbHNl
aWYgKCRjLmlkKSB7ICRjaWQgPSBbc3RyaW5nXSRjLmlkIH0KICAgIGVsc2VpZiAoJGMubmFtZSkgeyAkY2lkID0gW3N0cmluZ10k
Yy5uYW1lIH0KICAgIGlmICgtbm90ICRjaWQpIHsgY29udGludWUgfQogICAgJGNuYW1lID0gaWYgKCgkYyAtaXNub3QgW3N0cmlu
Z10pIC1hbmQgJGMubmFtZSkgeyBbc3RyaW5nXSRjLm5hbWUgfSBlbHNlIHsgJGNpZCB9CiAgICAkY29tYm9zSGFzaFskY2lkXSA9
IEB7IG5hbWUgPSAkY25hbWUgfQp9CgojIENvbnZlcnRlIFBTQ3VzdG9tT2JqZWN0IHJlY3Vyc2l2YW1lbnRlIGVtIG9yZGVyZWQg
aGFzaHRhYmxlIChwcmEgcHJlc2VydmFyIG9yZGVtIG5vIENvbnZlcnRUby1Kc29uIGRlIHZvbHRhKQpmdW5jdGlvbiBDb252ZXJ0
VG8tT3JkZXJlZEhhc2h0YWJsZSgkbykgewogICAgaWYgKCRudWxsIC1lcSAkbykgeyByZXR1cm4gJG51bGwgfQogICAgaWYgKCRv
IC1pcyBbU3lzdGVtLkNvbGxlY3Rpb25zLklEaWN0aW9uYXJ5XSkgewogICAgICAgICRoID0gW29yZGVyZWRdQHt9CiAgICAgICAg
Zm9yZWFjaCAoJGsgaW4gJG8uS2V5cykgeyAkaFtbc3RyaW5nXSRrXSA9IENvbnZlcnRUby1PcmRlcmVkSGFzaHRhYmxlICRvWyRr
XSB9CiAgICAgICAgcmV0dXJuICRoCiAgICB9CiAgICBpZiAoJG8gLWlzIFtTeXN0ZW0uTWFuYWdlbWVudC5BdXRvbWF0aW9uLlBT
Q3VzdG9tT2JqZWN0XSkgewogICAgICAgICRoID0gW29yZGVyZWRdQHt9CiAgICAgICAgZm9yZWFjaCAoJHAgaW4gJG8uUFNPYmpl
Y3QuUHJvcGVydGllcykgeyAkaFskcC5OYW1lXSA9IENvbnZlcnRUby1PcmRlcmVkSGFzaHRhYmxlICRwLlZhbHVlIH0KICAgICAg
ICByZXR1cm4gJGgKICAgIH0KICAgIGlmICgkbyAtaXMgW1N5c3RlbS5Db2xsZWN0aW9ucy5JRW51bWVyYWJsZV0gLWFuZCAtbm90
ICgkbyAtaXMgW3N0cmluZ10pKSB7CiAgICAgICAgJGxpc3QgPSBAKCkKICAgICAgICBmb3JlYWNoICgkaSBpbiAkbykgeyAkbGlz
dCArPSAsIChDb252ZXJ0VG8tT3JkZXJlZEhhc2h0YWJsZSAkaSkgfQogICAgICAgIHJldHVybiAkbGlzdAogICAgfQogICAgcmV0
dXJuICRvCn0KCiMgLS0tLSAzLiBMZSBvcGVuY29kZS5qc29uIGF0dWFsIC0tLS0KV3JpdGUtSG9zdCAnJwpXcml0ZS1Ib3N0ICJb
My80XSBMZW5kbyAkY2ZnUGF0aCIKJGNmZyA9IFtvcmRlcmVkXUB7fQppZiAoVGVzdC1QYXRoICRjZmdQYXRoKSB7CiAgICB0cnkg
ewogICAgICAgICRyYXcgPSBHZXQtQ29udGVudCAkY2ZnUGF0aCAtUmF3IC1FbmNvZGluZyBVVEY4CiAgICAgICAgaWYgKCRyYXcu
VHJpbSgpKSB7CiAgICAgICAgICAgICRwYXJzZWQgPSAkcmF3IHwgQ29udmVydEZyb20tSnNvbgogICAgICAgICAgICAkY2ZnID0g
Q29udmVydFRvLU9yZGVyZWRIYXNodGFibGUgJHBhcnNlZAogICAgICAgIH0KICAgICAgICBXcml0ZS1Ib3N0ICcgICAgICBPSyAt
IGNvbmZpZyBhdHVhbCBjYXJyZWdhZGEuJyAtRm9yZWdyb3VuZENvbG9yIEdyZWVuCiAgICB9CiAgICBjYXRjaCB7CiAgICAgICAg
V3JpdGUtSG9zdCAnICAgICAgQVZJU08gLSBvcGVuY29kZS5qc29uIGNvbSBKU09OIGludmFsaWRvOyBjcmlhbmRvIHVtIG5vdm8u
JyAtRm9yZWdyb3VuZENvbG9yIFllbGxvdwogICAgICAgICRjZmcgPSBbb3JkZXJlZF1Ae30KICAgIH0KfQplbHNlIHsKICAgIFdy
aXRlLUhvc3QgJyAgICAgIFNlbSBjb25maWcgYXR1YWwgLSBjcmlhbmRvIHVtIG5vdm8uJwp9CgojIEdhcmFudGUgcXVlIHByb3Zp
ZGVycyBleGlzdGUgY29tbyBkaWNpb25hcmlvCmlmICgtbm90ICRjZmcuQ29udGFpbnMoJ3Byb3ZpZGVycycpIC1vciAkY2ZnWydw
cm92aWRlcnMnXSAtaXNub3QgW1N5c3RlbS5Db2xsZWN0aW9ucy5JRGljdGlvbmFyeV0pIHsKICAgICRjZmdbJ3Byb3ZpZGVycydd
ID0gW29yZGVyZWRdQHt9Cn0KCiMgUHJlc2VydmEgYXBpS2V5IGN1c3RvbWl6YWRhIHNlIGphIHRpdmVyCiRleGlzdGluZ0tleSA9
ICdhc3RyYWwtbG9jYWwnCmlmICgkY2ZnWydwcm92aWRlcnMnXS5Db250YWlucygnYXN0cmFsaHViJykpIHsKICAgICRwcmV2ID0g
JGNmZ1sncHJvdmlkZXJzJ11bJ2FzdHJhbGh1YiddCiAgICBpZiAoJHByZXYgLWlzIFtTeXN0ZW0uQ29sbGVjdGlvbnMuSURpY3Rp
b25hcnldIC1hbmQgJHByZXYuQ29udGFpbnMoJ3NldHRpbmdzJykgLWFuZCAkcHJldlsnc2V0dGluZ3MnXS5Db250YWlucygnYXBp
S2V5JykpIHsKICAgICAgICAkayA9IFtzdHJpbmddJHByZXZbJ3NldHRpbmdzJ11bJ2FwaUtleSddCiAgICAgICAgaWYgKCRrLlRy
aW0oKSkgeyAkZXhpc3RpbmdLZXkgPSAkayB9CiAgICB9Cn0KCiMgTW9udGEgbyBibG9jbyBhc3RyYWxodWIgY29tcGxldG8gKG1v
ZGVsb3MgaW5kaXZpZHVhaXMpCiRjZmdbJ3Byb3ZpZGVycyddWydhc3RyYWxodWInXSA9IFtvcmRlcmVkXUB7CiAgICBuYW1lICAg
ICA9ICdBc3RyYWxIdWIgKEtvcmUpJwogICAgcGFja2FnZSAgPSAnQGFpLXNkay9vcGVuYWktY29tcGF0aWJsZScKICAgIHNldHRp
bmdzID0gW29yZGVyZWRdQHsKICAgICAgICBiYXNlVVJMID0gIiRhc3RyYWwvdjEiCiAgICAgICAgYXBpS2V5ICA9ICRleGlzdGlu
Z0tleQogICAgfQogICAgbW9kZWxzICAgPSAkbW9kZWxzSGFzaAp9CgojIENvbWJvcyAobW9kZWxvIHZpcnR1YWwgcm90ZWFkbyBw
ZWxvIEFzdHJhbEh1YiBlbSAvY29tYm9zL3YxKQppZiAoLW5vdCAkY29tYm9zRmV0Y2hlZCkgewogICAgIyBMZWl0dXJhIGZhbGhv
dTogbmFvIGFwYWdhIHVtIGJsb2NvIGFzdHJhbGh1Yi1jb21ib3MgcXVlIGphIGVzdGl2ZXNzZSBjb25maWd1cmFkby4KfQplbHNl
aWYgKCRjb21ib3NIYXNoLkNvdW50IC1ndCAwKSB7CiAgICAkY2ZnWydwcm92aWRlcnMnXVsnYXN0cmFsaHViLWNvbWJvcyddID0g
W29yZGVyZWRdQHsKICAgICAgICBuYW1lICAgICA9ICdBc3RyYWxIdWIgQ29tYm9zJwogICAgICAgIHBhY2thZ2UgID0gJ0BhaS1z
ZGsvb3BlbmFpLWNvbXBhdGlibGUnCiAgICAgICAgc2V0dGluZ3MgPSBbb3JkZXJlZF1AewogICAgICAgICAgICBiYXNlVVJMID0g
IiRhc3RyYWwvY29tYm9zL3YxIgogICAgICAgICAgICBhcGlLZXkgID0gJGV4aXN0aW5nS2V5CiAgICAgICAgfQogICAgICAgIG1v
ZGVscyAgID0gJGNvbWJvc0hhc2gKICAgIH0KfQplbHNlaWYgKCRjZmdbJ3Byb3ZpZGVycyddLkNvbnRhaW5zKCdhc3RyYWxodWIt
Y29tYm9zJykpIHsKICAgICRjZmdbJ3Byb3ZpZGVycyddLlJlbW92ZSgnYXN0cmFsaHViLWNvbWJvcycpCn0KCiMgLS0tLSA0LiBH
cmF2YSBhdG9taWNvIC0tLS0KV3JpdGUtSG9zdCAnJwpXcml0ZS1Ib3N0ICdbNC80XSBTYWx2YW5kbyBvcGVuY29kZS5qc29uLi4u
JwokY2ZnRGlyID0gU3BsaXQtUGF0aCAkY2ZnUGF0aCAtUGFyZW50CmlmICgtbm90IChUZXN0LVBhdGggJGNmZ0RpcikpIHsgTmV3
LUl0ZW0gLUl0ZW1UeXBlIERpcmVjdG9yeSAtUGF0aCAkY2ZnRGlyIC1Gb3JjZSB8IE91dC1OdWxsIH0KCiRqc29uT3V0ID0gJGNm
ZyB8IENvbnZlcnRUby1Kc29uIC1EZXB0aCAyMAokdG1wID0gJGNmZ1BhdGggKyAnLmFzdHJhbC50bXAnCiR1dGY4Tm9Cb20gPSBO
ZXctT2JqZWN0IFN5c3RlbS5UZXh0LlVURjhFbmNvZGluZyAkZmFsc2UKW1N5c3RlbS5JTy5GaWxlXTo6V3JpdGVBbGxUZXh0KCR0
bXAsICRqc29uT3V0LCAkdXRmOE5vQm9tKQpNb3ZlLUl0ZW0gLVBhdGggJHRtcCAtRGVzdGluYXRpb24gJGNmZ1BhdGggLUZvcmNl
CldyaXRlLUhvc3QgJyAgICAgIE9LIC0gZ3JhdmFkbyAoYXRvbWljIHJlbmFtZSwgVVRGLTggc2VtIEJPTSkuJyAtRm9yZWdyb3Vu
ZENvbG9yIEdyZWVuCgpXcml0ZS1Ib3N0ICcnCldyaXRlLUhvc3QgJz09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09
PT09PT09PT09PT09JyAtRm9yZWdyb3VuZENvbG9yIEN5YW4KV3JpdGUtSG9zdCAoIiAgSW5zdGFsYWRvISB7MH0gbW9kZWxvcyBl
IHsxfSBjb21ib3MgYXRpdm9zLiIgLWYgJG1vZGVsc0hhc2guQ291bnQsICRjb21ib3NIYXNoLkNvdW50KSAtRm9yZWdyb3VuZENv
bG9yIEdyZWVuCldyaXRlLUhvc3QgJz09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09JyAtRm9y
ZWdyb3VuZENvbG9yIEN5YW4KV3JpdGUtSG9zdCAnJwpXcml0ZS1Ib3N0ICdQcm94aW1vIHBhc3NvOicgLUZvcmVncm91bmRDb2xv
ciBZZWxsb3cKV3JpdGUtSG9zdCAnICAxLiBBYnJhIHVtYSBDT05WRVJTQSBOT1ZBIG5vIE9wZW5Db2RlIChvdSBmZWNoZSBlIGFi
cmEgZGUgbm92byknCldyaXRlLUhvc3QgJyAgMi4gQ2xpcXVlIG5vIHNlbGV0b3IgZGUgbW9kZWxvIChCdWlsZCA+IC4uLiknCldy
aXRlLUhvc3QgJyAgMy4gUHJvY3VyZSBvcyBncnVwb3MgIkFzdHJhbEh1YiAoS29yZSkiIGUgIkFzdHJhbEh1YiBDb21ib3MiJwpX
cml0ZS1Ib3N0ICcnCg==
`,
    "install.bat": `
QGVjaG8gb2ZmDQpSRU0gPT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09
DQpSRU0gQXN0cmFsSHViIEJyaWRnZSAtIGluc3RhbGFkb3IgMS1jbGlxdWUgKGF1dG9jb250aWRvKQ0KUkVNIEV4dHJhaSBvIGlu
c3RhbGwucHMxIGVtYnV0aWRvIGVtIGJhc2U2NCBlIHJvZGEuIEVsZSBtZXNjbGEgb3MNClJFTSBwcm92aWRlcnMgImFzdHJhbGh1
YiIgKG1vZGVsb3MgaW5kaXZpZHVhaXMpIGUgImFzdHJhbGh1Yi1jb21ib3MiDQpSRU0gKGNvbWJvcyBlbSAvY29tYm9zL3YxKSBu
byBvcGVuY29kZS5qc29uIGNvbSB0dWRvIG8gcXVlIG8NClJFTSBBc3RyYWxIdWIgKGh0dHA6Ly8xMjcuMC4wLjE6NDMxOSkgZXhw
b2UuDQpSRU0NClJFTSBDb21wYW5pb24gZG8gcGx1Z2luIGh0dHBzOi8vZ2l0aHViLmNvbS9pVHJpc3Rhb28va29yZS1hc3RyYWxo
dWItd2l6YXJkDQpSRU0gPT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09
DQoNCnNldGxvY2FsDQp0aXRsZSBBc3RyYWxIdWIgQnJpZGdlIC0gSW5zdGFsYWRvcg0KDQpzZXQgIlNFTEZfQkFUPSV+ZjAiDQpz
ZXQgIklOU1RBTExfUFMxPSVURU1QJVxhc3RyYWxodWItaW5zdGFsbC0lUkFORE9NJS0lUkFORE9NJS5wczEiDQpzZXQgIkVNQkVE
REVEX1BTMV9UQVJHRVQ9JUlOU1RBTExfUFMxJSINCnBvd2Vyc2hlbGwgLU5vUHJvZmlsZSAtRXhlY3V0aW9uUG9saWN5IEJ5cGFz
cyAtQ29tbWFuZCAiJHQ9W0lPLkZpbGVdOjpSZWFkQWxsVGV4dCgkZW52OlNFTEZfQkFUKTsgJG09W3JlZ2V4XTo6TWF0Y2goJHQs
Jyg/cykjX19BU1RSQUxfUFMxX0JFR0lOX19ccj9cbiguKj8pXHI/XG4jX19BU1RSQUxfUFMxX0VORF9fJyk7IGlmKC1ub3QgJG0u
U3VjY2Vzcyl7IGV4aXQgMSB9OyBbSU8uRmlsZV06OldyaXRlQWxsQnl0ZXMoJGVudjpFTUJFRERFRF9QUzFfVEFSR0VULFtDb252
ZXJ0XTo6RnJvbUJhc2U2NFN0cmluZygoJG0uR3JvdXBzWzFdLlZhbHVlIC1yZXBsYWNlICdccycsJycpKSkiDQppZiBlcnJvcmxl
dmVsIDEgKA0KICAgIGVjaG8uDQogICAgZWNobyBFUlJPOiBuYW8gY29uc2VndWkgZXh0cmFpciBpbnN0YWxsLnBzMSBkbyBpbnN0
YWxhZG9yLg0KICAgIHBhdXNlDQogICAgZXhpdCAvYiAxDQopDQoNCnBvd2Vyc2hlbGwgLU5vUHJvZmlsZSAtRXhlY3V0aW9uUG9s
aWN5IEJ5cGFzcyAtRmlsZSAiJUlOU1RBTExfUFMxJSINCnNldCAiUkM9JUVSUk9STEVWRUwlIg0KaWYgZXhpc3QgIiVJTlNUQUxM
X1BTMSUiIGRlbCAvRiAvUSAiJUlOU1RBTExfUFMxJSIgPm51bCAyPm51bA0KDQplY2hvLg0KcGF1c2UNCmVuZGxvY2FsICYgZXhp
dCAvYiAlUkMlDQoNCiNfX0FTVFJBTF9QUzFfQkVHSU5fXw0KSXlCQmMzUnlZV3hJZFdJZ1FuSnBaR2RsSUMwZ2FXNXpkR0ZzWVdS
dmNpQXhMV05zYVhGMVpTQW9iVzlrWld4dmN5QnBibVJwZG1sa2RXRnBjeUFySUdOdmJXSnZjeWtLSXlCTQ0KWlNBdmRqRXZiVzlr
Wld4eklHVWdMMk52YldKdmN5OTJNUzl0YjJSbGJITWdaRzhnUVhOMGNtRnNTSFZpSUdVZ2JXVnpZMnhoSUc5eklIQnliM1pwWkdW
eWN3b2pJQ0poYzNSeQ0KWVd4b2RXSWlJR1VnSW1GemRISmhiR2gxWWkxamIyMWliM01pSUc1dklHOXdaVzVqYjJSbExtcHpiMjR1
Q2lNZ1EyOXRjR0Z1YVc5dUlHUnZJSEJzZFdkcGJpQm9kSFJ3Y3pvdg0KTDJkcGRHaDFZaTVqYjIwdmFWUnlhWE4wWVc5dkwydHZj
bVV0WVhOMGNtRnNhSFZpTFhkcGVtRnlaQW9LSkVWeWNtOXlRV04wYVc5dVVISmxabVZ5Wlc1alpTQTlJQ2RUZEc5dw0KSndvS0pH
RnpkSEpoYkNBZ1BTQW5hSFIwY0Rvdkx6RXlOeTR3TGpBdU1UbzBNekU1Sndva1kyWm5VR0YwYUNBOUlFcHZhVzR0VUdGMGFDQWtT
RTlOUlNBbkxtTnZibVpwWjF4dg0KY0dWdVkyOWtaVnh2Y0dWdVkyOWtaUzVxYzI5dUp3b0tWM0pwZEdVdFNHOXpkQ0FuSndwWGNt
bDBaUzFJYjNOMElDYzlQVDA5UFQwOVBUMDlQVDA5UFQwOVBUMDlQVDA5UFQwOQ0KUFQwOVBUMDlQVDA5UFQwOVBUMDlQVDA5UFQw
OVBTY2dMVVp2Y21WbmNtOTFibVJEYjJ4dmNpQkRlV0Z1Q2xkeWFYUmxMVWh2YzNRZ0p5QWdRWE4wY21Gc1NIVmlJRUp5YVdSbg0K
WlNBdElFbHVjM1JoYkdGa2IzSW5JQzFHYjNKbFozSnZkVzVrUTI5c2IzSWdRM2xoYmdwWGNtbDBaUzFJYjNOMElDYzlQVDA5UFQw
OVBUMDlQVDA5UFQwOVBUMDlQVDA5UFQwOQ0KUFQwOVBUMDlQVDA5UFQwOVBUMDlQVDA5UFQwOVBTY2dMVVp2Y21WbmNtOTFibVJE
YjJ4dmNpQkRlV0Z1Q2xkeWFYUmxMVWh2YzNRZ0p5Y0tDaU1nTFMwdExTQXhMaUJEYjI1bQ0KYVhKdFlTQnhkV1VnYnlCQmMzUnlZ
V3hJZFdJZ1pYTjBZU0J5YjJSaGJtUnZJQzB0TFMwS1YzSnBkR1V0U0c5emRDQW5XekV2TkYwZ1ZtVnlhV1pwWTJGdVpHOGdRWE4w
Y21Gcw0KU0hWaUlHVnRJREV5Tnk0d0xqQXVNVG8wTXpFNUxpNHVKd3AwY25rZ2V3b2dJQ0FnSkd4cGRtVWdQU0JKYm5admEyVXRW
MlZpVW1WeGRXVnpkQ0F0VlhKcElDZ2lKR0Z6ZEhKaA0KYkM5c2FYWmxJaWtnTFZScGJXVnZkWFJUWldNZ015QXRWWE5sUW1GemFX
TlFZWEp6YVc1bkNpQWdJQ0JwWmlBb0pHeHBkbVV1VTNSaGRIVnpRMjlrWlNBdGJtVWdNakF3S1NCNw0KSUhSb2NtOTNJQ2RJVkZS
UUlDY2dLeUFrYkdsMlpTNVRkR0YwZFhORGIyUmxJSDBLSUNBZ0lGZHlhWFJsTFVodmMzUWdKeUFnSUNBZ0lFOUxJQzBnUVhOMGNt
RnNTSFZpSUdWeg0KZEdFZ2NtOWtZVzVrYnk0bklDMUdiM0psWjNKdmRXNWtRMjlzYjNJZ1IzSmxaVzRLZlFwallYUmphQ0I3Q2lB
Z0lDQlhjbWwwWlMxSWIzTjBJQ2NnSUNBZ0lDQkZVbEpQSUMwZw0KUVhOMGNtRnNTSFZpSUc1aGJ5QmxjM1JoSUhKdlpHRnVaRzho
SnlBdFJtOXlaV2R5YjNWdVpFTnZiRzl5SUZKbFpBb2dJQ0FnVjNKcGRHVXRTRzl6ZENBbklDQWdJQ0FnUVdKeQ0KWVNCdklFRnpk
SEpoYkVoMVlpQndjbWx0WldseWJ5QmxJSEp2WkdVZ1pYTnpaU0JwYm5OMFlXeGhaRzl5SUdSbElHNXZkbTh1SnlBdFJtOXlaV2R5
YjNWdVpFTnZiRzl5SUZsbA0KYkd4dmR3b2dJQ0FnWlhocGRDQXhDbjBLQ2lNZ0xTMHRMU0F5TGlCQ1lXbDRZU0JzYVhOMFlTQmta
U0J0YjJSbGJHOXpJR1VnWTI5dFltOXpJQzB0TFMwS1YzSnBkR1V0U0c5eg0KZENBbkp3cFhjbWwwWlMxSWIzTjBJQ2RiTWk4MFhT
QkNZV2w0WVc1a2J5QnRiMlJsYkc5eklHVWdZMjl0WW05eklHUnZJRUZ6ZEhKaGJFaDFZaTR1TGljS2RISjVJSHNLSUNBZw0KSUNS
eUlEMGdTVzUyYjJ0bExWZGxZbEpsY1hWbGMzUWdMVlZ5YVNBb0lpUmhjM1J5WVd3dmRqRXZiVzlrWld4eklpa2dMVlJwYldWdmRY
UlRaV01nTVRBZ0xWVnpaVUpoYzJsag0KVUdGeWMybHVad29nSUNBZ0pHMXZaR1ZzYzBSaGRHRWdQU0FrY2k1RGIyNTBaVzUwSUh3
Z1EyOXVkbVZ5ZEVaeWIyMHRTbk52YmdvZ0lDQWdKRzF2WkdWc2N5QTlJRUFvSkcxdg0KWkdWc2MwUmhkR0V1WkdGMFlTa0tJQ0Fn
SUdsbUlDZ2tiVzlrWld4ekxrTnZkVzUwSUMxbGNTQXdLU0I3SUhSb2NtOTNJQ2RzYVhOMFlTQjJZWHBwWVNjZ2ZRb2dJQ0FnVjNK
cA0KZEdVdFNHOXpkQ0FvSWlBZ0lDQWdJRTlMSUMwZ2V6QjlJRzF2WkdWc2IzTWdaR2x6Y0c5dWFYWmxhWE11SWlBdFppQWtiVzlr
Wld4ekxrTnZkVzUwS1NBdFJtOXlaV2R5YjNWdQ0KWkVOdmJHOXlJRWR5WldWdUNuMEtZMkYwWTJnZ2V3b2dJQ0FnVjNKcGRHVXRT
Rzl6ZENBbklDQWdJQ0FnUlZKU1R5QXRJSE5sYlNCdGIyUmxiRzl6SUc1dklFRnpkSEpoYkVoMQ0KWWk0bklDMUdiM0psWjNKdmRX
NWtRMjlzYjNJZ1VtVmtDaUFnSUNCWGNtbDBaUzFJYjNOMElDY2dJQ0FnSUNCRGNtbGxJSEJsYkc4Z2JXVnViM01nTVNCamIyNTBZ
U0JsYlNCaA0KYkdkMWJTQndjbTkyYVdSbGNpQnVieUJCYzNSeVlXeElkV0l1SnlBdFJtOXlaV2R5YjNWdVpFTnZiRzl5SUZsbGJH
eHZkd29nSUNBZ1pYaHBkQ0F4Q24wS0NpUmpiMjFpYjNNZw0KUFNCQUtDa0tKR052YldKdmMwWmxkR05vWldRZ1BTQWtabUZzYzJV
S2RISjVJSHNLSUNBZ0lDUmpiMjFpYjNOU1pYTWdQU0FrYm5Wc2JBb2dJQ0FnWm05eVpXRmphQ0FvSkdWdw0KSUdsdUlFQW9JaVJo
YzNSeVlXd3ZZMjl0WW05ekwzWXhMMjF2WkdWc2N5SXNJQ0lrWVhOMGNtRnNMMk52YldKdmN5OTJNU0lwS1NCN0NpQWdJQ0FnSUNB
Z2RISjVJSHNLSUNBZw0KSUNBZ0lDQWdJQ0FnSkdOdmJXSnZjMUpsY3lBOUlFbHVkbTlyWlMxWFpXSlNaWEYxWlhOMElDMVZjbWtn
SkdWd0lDMVVhVzFsYjNWMFUyVmpJREV3SUMxVmMyVkNZWE5wWTFCaA0KY25OcGJtY0tJQ0FnSUNBZ0lDQWdJQ0FnYVdZZ0tDUmpi
MjFpYjNOU1pYTXBJSHNnWW5KbFlXc2dmUW9nSUNBZ0lDQWdJSDBnWTJGMFkyZ2dlMzBLSUNBZ0lIMEtJQ0FnSUdsbQ0KSUNna1ky
OXRZbTl6VW1WektTQjdDaUFnSUNBZ0lDQWdKR052YldKdmMwWmxkR05vWldRZ1BTQWtkSEoxWlFvZ0lDQWdJQ0FnSUdsbUlDZ2tZ
Mjl0WW05elVtVnpMa052Ym5SbA0KYm5RcElIc0tJQ0FnSUNBZ0lDQWdJQ0FnSkdOdmJXSnZjMFJoZEdFZ1BTQWtZMjl0WW05elVt
VnpMa052Ym5SbGJuUWdmQ0JEYjI1MlpYSjBSbkp2YlMxS2MyOXVDaUFnSUNBZw0KSUNBZ0lDQWdJR2xtSUNna2JuVnNiQ0F0Ym1V
Z0pHTnZiV0p2YzBSaGRHRXVaR0YwWVNrZ2V5QWtZMjl0WW05eklEMGdRQ2drWTI5dFltOXpSR0YwWVM1a1lYUmhLU0I5Q2lBZw0K
SUNBZ0lDQWdJQ0FnSUdWc2MyVnBaaUFvSkc1MWJHd2dMVzVsSUNSamIyMWliM05FWVhSaExtTnZiV0p2Y3lrZ2V5QWtZMjl0WW05
eklEMGdRQ2drWTI5dFltOXpSR0YwWVM1ag0KYjIxaWIzTXBJSDBLSUNBZ0lDQWdJQ0FnSUNBZ1pXeHpaV2xtSUNna1kyOXRZbTl6
UkdGMFlTQXRhWE1nVzFONWMzUmxiUzVCY25KaGVWMHBJSHNnSkdOdmJXSnZjeUE5SUVBbw0KSkdOdmJXSnZjMFJoZEdFcElIMEtJ
Q0FnSUNBZ0lDQjlDaUFnSUNBZ0lDQWdWM0pwZEdVdFNHOXpkQ0FvSWlBZ0lDQWdJRTlMSUMwZ2V6QjlJR052YldKdmN5QmthWE53
YjI1cA0KZG1WcGN5NGlJQzFtSUNSamIyMWliM011UTI5MWJuUXBJQzFHYjNKbFozSnZkVzVrUTI5c2IzSWdSM0psWlc0S0lDQWdJ
SDBLSUNBZ0lHVnNjMlVnZXdvZ0lDQWdJQ0FnSUZkeQ0KYVhSbExVaHZjM1FnSnlBZ0lDQWdJRUZXU1ZOUElDMGdibUZ2SUdOdmJu
TmxaM1ZwSUd4bGNpQnZjeUJqYjIxaWIzTTdJR0pzYjJOdklHRjBkV0ZzSUNoelpTQm9iM1YyWlhJcA0KSUhObGNtRWdjSEpsYzJW
eWRtRmtieTRuSUMxR2IzSmxaM0p2ZFc1a1EyOXNiM0lnV1dWc2JHOTNDaUFnSUNCOUNuMEtZMkYwWTJnZ2V3b2dJQ0FnVjNKcGRH
VXRTRzl6ZENBbg0KSUNBZ0lDQWdRVlpKVTA4Z0xTQnVZVzhnWTI5dWMyVm5kV2tnYkdWeUlHOXpJR052YldKdmN6c2dZbXh2WTI4
Z1lYUjFZV3dnS0hObElHaHZkWFpsY2lrZ2MyVnlZU0J3Y21Weg0KWlhKMllXUnZMaWNnTFVadmNtVm5jbTkxYm1SRGIyeHZjaUJa
Wld4c2IzY0tmUW9LSXlCU2IzUjFiRzl6SUdGdGFXZGhkbVZwY3lCa2IzTWdjSEp2ZG1sa1pYSnpJSFZ3YzNSeQ0KWldGdENpUnNZ
V0psYkhNZ1BTQkFld29nSUNBZ0oyNTJhV1JwWVNjZ0lDQWdJQ0E5SUNkT1ZrbEVTVUVnVGtsTkp3b2dJQ0FnSjI5d1pXNWpiMlJs
SnlBZ0lDQTlJQ2RQY0dWdQ0KUTI5a1pTY0tJQ0FnSUNkMGIydGxibWhoY21KdmNpY2dQU0FuVkc5clpXNUlZWEppYjNJbkNpQWdJ
Q0FuYzJGdVpHSmhjMlVuSUNBZ0lEMGdKMU5oYm1SQ1lYTmxKd29nSUNBZw0KSjNSdmEyVnVjbTkxZEdWeUp5QTlJQ2RVYjJ0bGJs
SnZkWFJsY2ljS0lDQWdJQ2R1ZFcxbGN5Y2dJQ0FnSUNBZ1BTQW5UblZ0WlhNdVlXa25DaUFnSUNBblkyTnZaR1VuSUNBZw0KSUNB
Z0lEMGdKME5EYjJSbEp3cDlDZ29qSUVSbFpIVndiR2xqWVNCd2IzSWdKMjVoYldVbklDaHZJRUZ6ZEhKaGJFaDFZaUJsZUhCdlpT
QmpZV1JoSUcxdlpHVnNieUF5ZURvZw0KYVdRZ1kzVnlkRzhnSjJKcFp5MXdhV05yYkdVbkNpTWdaU0JwWkNCamIyMGdjSEpsWm1s
NGJ5QW5iM0JsYm1OdlpHVXZZbWxuTFhCcFkydHNaU2NnTFNCaGJXSnZjeUJ0WlhOdA0KYnlCdVlXMWxLUzRnVFdGdWRHVnRJRzhn
WkdVZ2FXUWdiV0ZwY3lCamRYSjBieTRLSkhObFpXNU9ZVzFsSUQwZ1FIdDlDaVJrWldSMWNHVmtJRDBnUUNncENpUmllVXhsYmlB
OQ0KSUNSdGIyUmxiSE1nZkNCVGIzSjBMVTlpYW1WamRDQjdJQ2drWHk1cFpDQXRZWE1nVzNOMGNtbHVaMTBwTGt4bGJtZDBhQ0I5
Q21admNtVmhZMmdnS0NSdElHbHVJQ1JpZVV4bA0KYmlrZ2V3b2dJQ0FnYVdZZ0tDMXViM1FnSkcwdWFXUXBJSHNnWTI5dWRHbHVk
V1VnZlFvZ0lDQWdKRzVoYldWTFpYa2dQU0JwWmlBb0pHMHVibUZ0WlNrZ2V5QmJjM1J5YVc1bg0KWFNSdExtNWhiV1VnZlNCbGJI
TmxJSHNnVzNOMGNtbHVaMTBrYlM1cFpDQjlDaUFnSUNCcFppQW9KSE5sWlc1T1lXMWxMa052Ym5SaGFXNXpTMlY1S0NSdVlXMWxT
MlY1S1NrZw0KZXlCamIyNTBhVzUxWlNCOUNpQWdJQ0FrYzJWbGJrNWhiV1ZiSkc1aGJXVkxaWGxkSUQwZ0pIUnlkV1VLSUNBZ0lD
UmtaV1IxY0dWa0lDczlJQ1J0Q24wS0pISmxiVzkyWldRZw0KUFNBa2JXOWtaV3h6TGtOdmRXNTBJQzBnSkdSbFpIVndaV1F1UTI5
MWJuUUthV1lnS0NSeVpXMXZkbVZrSUMxbmRDQXdLU0I3SUZkeWFYUmxMVWh2YzNRZ0tDSWdJQ0FnSUNCUw0KWlcxdmRtbGtiM01n
ZXpCOUlHMXZaR1ZzYjNNZ1pIVndiR2xqWVdSdmN5QW9iV1Z6Ylc4Z2JtRnRaU2t1SWlBdFppQWtjbVZ0YjNabFpDa2dMVVp2Y21W
bmNtOTFibVJEYjJ4dg0KY2lCRVlYSnJXV1ZzYkc5M0lIMEtDaU1nVFc5dWRHRWdieUJ0WVhCaElHUmxJRzF2WkdWc2N5QnVieUJt
YjNKdFlYUnZJSEYxWlNCdklHOXdaVzVqYjJSbExtcHpiMjRnWlhOdw0KWlhKaENpUnRiMlJsYkhOSVlYTm9JRDBnVzI5eVpHVnla
V1JkUUh0OUNtWnZjbVZoWTJnZ0tDUnRJR2x1SUNSa1pXUjFjR1ZrS1NCN0NpQWdJQ0FrWW1GelpVNWhiV1VnUFNCcA0KWmlBb0pH
MHVibUZ0WlNrZ2V5QWtiUzV1WVcxbElIMGdaV3h6WlNCN0lDUnRMbWxrSUgwS0lDQWdJQ1J2ZDI1bGNpQTlJR2xtSUNna2JTNXZk
MjVsWkY5aWVTa2dleUFrYlM1dg0KZDI1bFpGOWllU0I5SUdWc2MyVWdleUFrYlM1d2NtOTJhV1JsY2lCOUNpQWdJQ0FrYkdGaVpX
d2dQU0FrYm5Wc2JBb2dJQ0FnYVdZZ0tDUnZkMjVsY2lBdFlXNWtJQ1JzWVdKbA0KYkhNdVEyOXVkR0ZwYm5OTFpYa29KRzkzYm1W
eUtTa2dleUFrYkdGaVpXd2dQU0FrYkdGaVpXeHpXeVJ2ZDI1bGNsMGdmUW9nSUNBZ0pHUnBjM0JzWVhsT1lXMWxJRDBnYVdZZw0K
S0NSc1lXSmxiQ2tnZXlBaUpHSmhjMlZPWVcxbElDZ2tiR0ZpWld3cElpQjlJR1ZzYzJVZ2V5QWlKR0poYzJWT1lXMWxJaUI5Q2lB
Z0lDQWtiVzlrWld4elNHRnphRnNrYlM1cA0KWkYwZ1BTQkFleUJ1WVcxbElEMGdKR1JwYzNCc1lYbE9ZVzFsSUgwS2ZRb0tKR052
YldKdmMwaGhjMmdnUFNCYmIzSmtaWEpsWkYxQWUzMEtabTl5WldGamFDQW9KR01nYVc0Zw0KSkdOdmJXSnZjeWtnZXdvZ0lDQWdK
R05wWkNBOUlDUnVkV3hzQ2lBZ0lDQnBaaUFvSkdNZ0xXbHpJRnR6ZEhKcGJtZGRLU0I3SUNSamFXUWdQU0FrWXlCOUNpQWdJQ0Js
YkhObA0KYVdZZ0tDUmpMbWxrS1NCN0lDUmphV1FnUFNCYmMzUnlhVzVuWFNSakxtbGtJSDBLSUNBZ0lHVnNjMlZwWmlBb0pHTXVi
bUZ0WlNrZ2V5QWtZMmxrSUQwZ1czTjBjbWx1WjEwaw0KWXk1dVlXMWxJSDBLSUNBZ0lHbG1JQ2d0Ym05MElDUmphV1FwSUhzZ1ky
OXVkR2x1ZFdVZ2ZRb2dJQ0FnSkdOdVlXMWxJRDBnYVdZZ0tDZ2tZeUF0YVhOdWIzUWdXM04wY21sdQ0KWjEwcElDMWhibVFnSkdN
dWJtRnRaU2tnZXlCYmMzUnlhVzVuWFNSakxtNWhiV1VnZlNCbGJITmxJSHNnSkdOcFpDQjlDaUFnSUNBa1kyOXRZbTl6U0dGemFG
c2tZMmxrWFNBOQ0KSUVCN0lHNWhiV1VnUFNBa1kyNWhiV1VnZlFwOUNnb2pJRU52Ym5abGNuUmxJRkJUUTNWemRHOXRUMkpxWldO
MElISmxZM1Z5YzJsMllXMWxiblJsSUdWdElHOXlaR1Z5WldRZw0KYUdGemFIUmhZbXhsSUNod2NtRWdjSEpsYzJWeWRtRnlJRzl5
WkdWdElHNXZJRU52Ym5abGNuUlVieTFLYzI5dUlHUmxJSFp2YkhSaEtRcG1kVzVqZEdsdmJpQkRiMjUyWlhKMA0KVkc4dFQzSmta
WEpsWkVoaGMyaDBZV0pzWlNna2J5a2dld29nSUNBZ2FXWWdLQ1J1ZFd4c0lDMWxjU0FrYnlrZ2V5QnlaWFIxY200Z0pHNTFiR3dn
ZlFvZ0lDQWdhV1lnS0NSdg0KSUMxcGN5QmJVM2x6ZEdWdExrTnZiR3hsWTNScGIyNXpMa2xFYVdOMGFXOXVZWEo1WFNrZ2V3b2dJ
Q0FnSUNBZ0lDUm9JRDBnVzI5eVpHVnlaV1JkUUh0OUNpQWdJQ0FnSUNBZw0KWm05eVpXRmphQ0FvSkdzZ2FXNGdKRzh1UzJWNWN5
a2dleUFrYUZ0YmMzUnlhVzVuWFNSclhTQTlJRU52Ym5abGNuUlVieTFQY21SbGNtVmtTR0Z6YUhSaFlteGxJQ1J2V3lScg0KWFNC
OUNpQWdJQ0FnSUNBZ2NtVjBkWEp1SUNSb0NpQWdJQ0I5Q2lBZ0lDQnBaaUFvSkc4Z0xXbHpJRnRUZVhOMFpXMHVUV0Z1WVdkbGJX
VnVkQzVCZFhSdmJXRjBhVzl1TGxCVA0KUTNWemRHOXRUMkpxWldOMFhTa2dld29nSUNBZ0lDQWdJQ1JvSUQwZ1cyOXlaR1Z5WldS
ZFFIdDlDaUFnSUNBZ0lDQWdabTl5WldGamFDQW9KSEFnYVc0Z0pHOHVVRk5QWW1wbA0KWTNRdVVISnZjR1Z5ZEdsbGN5a2dleUFr
YUZza2NDNU9ZVzFsWFNBOUlFTnZiblpsY25SVWJ5MVBjbVJsY21Wa1NHRnphSFJoWW14bElDUndMbFpoYkhWbElIMEtJQ0FnSUNB
Zw0KSUNCeVpYUjFjbTRnSkdnS0lDQWdJSDBLSUNBZ0lHbG1JQ2drYnlBdGFYTWdXMU41YzNSbGJTNURiMnhzWldOMGFXOXVjeTVK
Ulc1MWJXVnlZV0pzWlYwZ0xXRnVaQ0F0Ym05MA0KSUNna2J5QXRhWE1nVzNOMGNtbHVaMTBwS1NCN0NpQWdJQ0FnSUNBZ0pHeHBj
M1FnUFNCQUtDa0tJQ0FnSUNBZ0lDQm1iM0psWVdOb0lDZ2thU0JwYmlBa2J5a2dleUFrYkdseg0KZENBclBTQXNJQ2hEYjI1MlpY
SjBWRzh0VDNKa1pYSmxaRWhoYzJoMFlXSnNaU0FrYVNrZ2ZRb2dJQ0FnSUNBZ0lISmxkSFZ5YmlBa2JHbHpkQW9nSUNBZ2ZRb2dJ
Q0FnY21WMA0KZFhKdUlDUnZDbjBLQ2lNZ0xTMHRMU0F6TGlCTVpTQnZjR1Z1WTI5a1pTNXFjMjl1SUdGMGRXRnNJQzB0TFMwS1Yz
SnBkR1V0U0c5emRDQW5Kd3BYY21sMFpTMUliM04wSUNKYg0KTXk4MFhTQk1aVzVrYnlBa1kyWm5VR0YwYUNJS0pHTm1aeUE5SUZ0
dmNtUmxjbVZrWFVCN2ZRcHBaaUFvVkdWemRDMVFZWFJvSUNSalptZFFZWFJvS1NCN0NpQWdJQ0IwY25rZw0KZXdvZ0lDQWdJQ0Fn
SUNSeVlYY2dQU0JIWlhRdFEyOXVkR1Z1ZENBa1kyWm5VR0YwYUNBdFVtRjNJQzFGYm1OdlpHbHVaeUJWVkVZNENpQWdJQ0FnSUNB
Z2FXWWdLQ1J5WVhjdQ0KVkhKcGJTZ3BLU0I3Q2lBZ0lDQWdJQ0FnSUNBZ0lDUndZWEp6WldRZ1BTQWtjbUYzSUh3Z1EyOXVkbVZ5
ZEVaeWIyMHRTbk52YmdvZ0lDQWdJQ0FnSUNBZ0lDQWtZMlpuSUQwZw0KUTI5dWRtVnlkRlJ2TFU5eVpHVnlaV1JJWVhOb2RHRmli
R1VnSkhCaGNuTmxaQW9nSUNBZ0lDQWdJSDBLSUNBZ0lDQWdJQ0JYY21sMFpTMUliM04wSUNjZ0lDQWdJQ0JQU3lBdA0KSUdOdmJt
WnBaeUJoZEhWaGJDQmpZWEp5WldkaFpHRXVKeUF0Um05eVpXZHliM1Z1WkVOdmJHOXlJRWR5WldWdUNpQWdJQ0I5Q2lBZ0lDQmpZ
WFJqYUNCN0NpQWdJQ0FnSUNBZw0KVjNKcGRHVXRTRzl6ZENBbklDQWdJQ0FnUVZaSlUwOGdMU0J2Y0dWdVkyOWtaUzVxYzI5dUlH
TnZiU0JLVTA5T0lHbHVkbUZzYVdSdk95QmpjbWxoYm1SdklIVnRJRzV2ZG04dQ0KSnlBdFJtOXlaV2R5YjNWdVpFTnZiRzl5SUZs
bGJHeHZkd29nSUNBZ0lDQWdJQ1JqWm1jZ1BTQmJiM0prWlhKbFpGMUFlMzBLSUNBZ0lIMEtmUXBsYkhObElIc0tJQ0FnSUZkeQ0K
YVhSbExVaHZjM1FnSnlBZ0lDQWdJRk5sYlNCamIyNW1hV2NnWVhSMVlXd2dMU0JqY21saGJtUnZJSFZ0SUc1dmRtOHVKd3A5Q2dv
aklFZGhjbUZ1ZEdVZ2NYVmxJSEJ5YjNacA0KWkdWeWN5QmxlR2x6ZEdVZ1kyOXRieUJrYVdOcGIyNWhjbWx2Q21sbUlDZ3RibTkw
SUNSalptY3VRMjl1ZEdGcGJuTW9KM0J5YjNacFpHVnljeWNwSUMxdmNpQWtZMlpuV3lkdw0KY205MmFXUmxjbk1uWFNBdGFYTnVi
M1FnVzFONWMzUmxiUzVEYjJ4c1pXTjBhVzl1Y3k1SlJHbGpkR2x2Ym1GeWVWMHBJSHNLSUNBZ0lDUmpabWRiSjNCeWIzWnBaR1Z5
Y3lkZA0KSUQwZ1cyOXlaR1Z5WldSZFFIdDlDbjBLQ2lNZ1VISmxjMlZ5ZG1FZ1lYQnBTMlY1SUdOMWMzUnZiV2w2WVdSaElITmxJ
R3BoSUhScGRtVnlDaVJsZUdsemRHbHVaMHRsZVNBOQ0KSUNkaGMzUnlZV3d0Ykc5allXd25DbWxtSUNna1kyWm5XeWR3Y205MmFX
Umxjbk1uWFM1RGIyNTBZV2x1Y3lnbllYTjBjbUZzYUhWaUp5a3BJSHNLSUNBZ0lDUndjbVYySUQwZw0KSkdObVoxc25jSEp2ZG1s
a1pYSnpKMTFiSjJGemRISmhiR2gxWWlkZENpQWdJQ0JwWmlBb0pIQnlaWFlnTFdseklGdFRlWE4wWlcwdVEyOXNiR1ZqZEdsdmJu
TXVTVVJwWTNScA0KYjI1aGNubGRJQzFoYm1RZ0pIQnlaWFl1UTI5dWRHRnBibk1vSjNObGRIUnBibWR6SnlrZ0xXRnVaQ0FrY0hK
bGRsc25jMlYwZEdsdVozTW5YUzVEYjI1MFlXbHVjeWduWVhCcA0KUzJWNUp5a3BJSHNLSUNBZ0lDQWdJQ0FrYXlBOUlGdHpkSEpw
Ym1kZEpIQnlaWFpiSjNObGRIUnBibWR6SjExYkoyRndhVXRsZVNkZENpQWdJQ0FnSUNBZ2FXWWdLQ1JyTGxSeQ0KYVcwb0tTa2dl
eUFrWlhocGMzUnBibWRMWlhrZ1BTQWtheUI5Q2lBZ0lDQjlDbjBLQ2lNZ1RXOXVkR0VnYnlCaWJHOWpieUJoYzNSeVlXeG9kV0ln
WTI5dGNHeGxkRzhnS0cxdg0KWkdWc2IzTWdhVzVrYVhacFpIVmhhWE1wQ2lSalptZGJKM0J5YjNacFpHVnljeWRkV3lkaGMzUnlZ
V3hvZFdJblhTQTlJRnR2Y21SbGNtVmtYVUI3Q2lBZ0lDQnVZVzFsSUNBZw0KSUNBOUlDZEJjM1J5WVd4SWRXSWdLRXR2Y21VcEp3
b2dJQ0FnY0dGamEyRm5aU0FnUFNBblFHRnBMWE5rYXk5dmNHVnVZV2t0WTI5dGNHRjBhV0pzWlNjS0lDQWdJSE5sZEhScA0KYm1k
eklEMGdXMjl5WkdWeVpXUmRRSHNLSUNBZ0lDQWdJQ0JpWVhObFZWSk1JRDBnSWlSaGMzUnlZV3d2ZGpFaUNpQWdJQ0FnSUNBZ1lY
QnBTMlY1SUNBOUlDUmxlR2x6ZEdsdQ0KWjB0bGVRb2dJQ0FnZlFvZ0lDQWdiVzlrWld4eklDQWdQU0FrYlc5a1pXeHpTR0Z6YUFw
OUNnb2pJRU52YldKdmN5QW9iVzlrWld4dklIWnBjblIxWVd3Z2NtOTBaV0ZrYnlCdw0KWld4dklFRnpkSEpoYkVoMVlpQmxiU0F2
WTI5dFltOXpMM1l4S1FwcFppQW9MVzV2ZENBa1kyOXRZbTl6Um1WMFkyaGxaQ2tnZXdvZ0lDQWdJeUJNWldsMGRYSmhJR1poYkdo
dg0KZFRvZ2JtRnZJR0Z3WVdkaElIVnRJR0pzYjJOdklHRnpkSEpoYkdoMVlpMWpiMjFpYjNNZ2NYVmxJR3BoSUdWemRHbDJaWE56
WlNCamIyNW1hV2QxY21Ga2J5NEtmUXBsYkhObA0KYVdZZ0tDUmpiMjFpYjNOSVlYTm9Ma052ZFc1MElDMW5kQ0F3S1NCN0NpQWdJ
Q0FrWTJabld5ZHdjbTkyYVdSbGNuTW5YVnNuWVhOMGNtRnNhSFZpTFdOdmJXSnZjeWRkSUQwZw0KVzI5eVpHVnlaV1JkUUhzS0lD
QWdJQ0FnSUNCdVlXMWxJQ0FnSUNBOUlDZEJjM1J5WVd4SWRXSWdRMjl0WW05ekp3b2dJQ0FnSUNBZ0lIQmhZMnRoWjJVZ0lEMGdK
MEJoYVMxeg0KWkdzdmIzQmxibUZwTFdOdmJYQmhkR2xpYkdVbkNpQWdJQ0FnSUNBZ2MyVjBkR2x1WjNNZ1BTQmJiM0prWlhKbFpG
MUFld29nSUNBZ0lDQWdJQ0FnSUNCaVlYTmxWVkpNSUQwZw0KSWlSaGMzUnlZV3d2WTI5dFltOXpMM1l4SWdvZ0lDQWdJQ0FnSUNB
Z0lDQmhjR2xMWlhrZ0lEMGdKR1Y0YVhOMGFXNW5TMlY1Q2lBZ0lDQWdJQ0FnZlFvZ0lDQWdJQ0FnSUcxdg0KWkdWc2N5QWdJRDBn
SkdOdmJXSnZjMGhoYzJnS0lDQWdJSDBLZlFwbGJITmxhV1lnS0NSalptZGJKM0J5YjNacFpHVnljeWRkTGtOdmJuUmhhVzV6S0Nk
aGMzUnlZV3hvZFdJdA0KWTI5dFltOXpKeWtwSUhzS0lDQWdJQ1JqWm1kYkozQnliM1pwWkdWeWN5ZGRMbEpsYlc5MlpTZ25ZWE4w
Y21Gc2FIVmlMV052YldKdmN5Y3BDbjBLQ2lNZ0xTMHRMU0EwTGlCSA0KY21GMllTQmhkRzl0YVdOdklDMHRMUzBLVjNKcGRHVXRT
Rzl6ZENBbkp3cFhjbWwwWlMxSWIzTjBJQ2RiTkM4MFhTQlRZV3gyWVc1a2J5QnZjR1Z1WTI5a1pTNXFjMjl1TGk0dQ0KSndva1ky
Wm5SR2x5SUQwZ1UzQnNhWFF0VUdGMGFDQWtZMlpuVUdGMGFDQXRVR0Z5Wlc1MENtbG1JQ2d0Ym05MElDaFVaWE4wTFZCaGRHZ2dK
R05tWjBScGNpa3BJSHNnVG1WMw0KTFVsMFpXMGdMVWwwWlcxVWVYQmxJRVJwY21WamRHOXllU0F0VUdGMGFDQWtZMlpuUkdseUlD
MUdiM0pqWlNCOElFOTFkQzFPZFd4c0lIMEtDaVJxYzI5dVQzVjBJRDBnSkdObQ0KWnlCOElFTnZiblpsY25SVWJ5MUtjMjl1SUMx
RVpYQjBhQ0F5TUFva2RHMXdJRDBnSkdObVoxQmhkR2dnS3lBbkxtRnpkSEpoYkM1MGJYQW5DaVIxZEdZNFRtOUNiMjBnUFNCTw0K
WlhjdFQySnFaV04wSUZONWMzUmxiUzVVWlhoMExsVlVSamhGYm1OdlpHbHVaeUFrWm1Gc2MyVUtXMU41YzNSbGJTNUpUeTVHYVd4
bFhUbzZWM0pwZEdWQmJHeFVaWGgwS0NSMA0KYlhBc0lDUnFjMjl1VDNWMExDQWtkWFJtT0U1dlFtOXRLUXBOYjNabExVbDBaVzBn
TFZCaGRHZ2dKSFJ0Y0NBdFJHVnpkR2x1WVhScGIyNGdKR05tWjFCaGRHZ2dMVVp2Y21ObA0KQ2xkeWFYUmxMVWh2YzNRZ0p5QWdJ
Q0FnSUU5TElDMGdaM0poZG1Ga2J5QW9ZWFJ2YldsaklISmxibUZ0WlN3Z1ZWUkdMVGdnYzJWdElFSlBUU2t1SnlBdFJtOXlaV2R5
YjNWdQ0KWkVOdmJHOXlJRWR5WldWdUNncFhjbWwwWlMxSWIzTjBJQ2NuQ2xkeWFYUmxMVWh2YzNRZ0p6MDlQVDA5UFQwOVBUMDlQ
VDA5UFQwOVBUMDlQVDA5UFQwOVBUMDlQVDA5UFQwOQ0KUFQwOVBUMDlQVDA5UFQwOUp5QXRSbTl5WldkeWIzVnVaRU52Ykc5eUlF
TjVZVzRLVjNKcGRHVXRTRzl6ZENBb0lpQWdTVzV6ZEdGc1lXUnZJU0I3TUgwZ2JXOWtaV3h2Y3lCbA0KSUhzeGZTQmpiMjFpYjNN
Z1lYUnBkbTl6TGlJZ0xXWWdKRzF2WkdWc2MwaGhjMmd1UTI5MWJuUXNJQ1JqYjIxaWIzTklZWE5vTGtOdmRXNTBLU0F0Um05eVpX
ZHliM1Z1WkVOdg0KYkc5eUlFZHlaV1Z1Q2xkeWFYUmxMVWh2YzNRZ0p6MDlQVDA5UFQwOVBUMDlQVDA5UFQwOVBUMDlQVDA5UFQw
OVBUMDlQVDA5UFQwOVBUMDlQVDA5UFQwOVBUMDlKeUF0Um05eQ0KWldkeWIzVnVaRU52Ykc5eUlFTjVZVzRLVjNKcGRHVXRTRzl6
ZENBbkp3cFhjbWwwWlMxSWIzTjBJQ2RRY205NGFXMXZJSEJoYzNOdk9pY2dMVVp2Y21WbmNtOTFibVJEYjJ4dg0KY2lCWlpXeHNi
M2NLVjNKcGRHVXRTRzl6ZENBbklDQXhMaUJCWW5KaElIVnRZU0JEVDA1V1JWSlRRU0JPVDFaQklHNXZJRTl3Wlc1RGIyUmxJQ2h2
ZFNCbVpXTm9aU0JsSUdGaQ0KY21FZ1pHVWdibTkyYnlrbkNsZHlhWFJsTFVodmMzUWdKeUFnTWk0Z1EyeHBjWFZsSUc1dklITmxi
R1YwYjNJZ1pHVWdiVzlrWld4dklDaENkV2xzWkNBK0lDNHVMaWtuQ2xkeQ0KYVhSbExVaHZjM1FnSnlBZ015NGdVSEp2WTNWeVpT
QnZjeUJuY25Wd2IzTWdJa0Z6ZEhKaGJFaDFZaUFvUzI5eVpTa2lJR1VnSWtGemRISmhiRWgxWWlCRGIyMWliM01pSndwWA0KY21s
MFpTMUliM04wSUNjbkNnPT0NCiNfX0FTVFJBTF9QUzFfRU5EX18NCg==
`,
    "uninstall-watcher.bat": `
QGVjaG8gb2ZmClJFTSA9PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT0K
UkVNICBBc3RyYWxIdWIgQnJpZGdlIC0gZGVzaW5zdGFsYWRvciBkbyB3YXRjaGVyClJFTSAgUGFyYSBvIHByb2Nlc3NvLCByZW1v
dmUgbyBhdGFsaG8gZG8gU3RhcnR1cCBlIGFwYWdhIGEgcGFzdGEuClJFTSAgKE8gb3BlbmNvZGUuanNvbiBxdWUgbyB3YXRjaGVy
IGdyYXZvdSBOQU8gZSByZW1vdmlkby4pClJFTSA9PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09
PT09PT09PT09PT09PT0KCnNldGxvY2FsCnRpdGxlIEFzdHJhbEh1YiBCcmlkZ2UgLSBVbmluc3RhbGwgV2F0Y2hlcgoKc2V0ICJU
QVJHRVRfRElSPSVMT0NBTEFQUERBVEElXEFzdHJhbEh1YldhdGNoZXIiCnNldCAiU1RBUlRVUF9MSU5LPSVBUFBEQVRBJVxNaWNy
b3NvZnRcV2luZG93c1xTdGFydCBNZW51XFByb2dyYW1zXFN0YXJ0dXBcQXN0cmFsSHViV2F0Y2hlci5sbmsiCgplY2hvLgplY2hv
ID09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09CmVjaG8gICBBc3RyYWxIdWIgQnJpZGdlIC0g
V2F0Y2hlciBVbmluc3RhbGwKZWNobyA9PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PQplY2hv
LgplY2hvIFsxLzNdIFBhcmFuZG8gbyB3YXRjaGVyLi4uCnBvd2Vyc2hlbGwgLU5vUHJvZmlsZSAtRXhlY3V0aW9uUG9saWN5IEJ5
cGFzcyAtQ29tbWFuZCAiR2V0LUNpbUluc3RhbmNlIFdpbjMyX1Byb2Nlc3MgLUZpbHRlciAnTmFtZSA9ICcncG93ZXJzaGVsbC5l
eGUnJycgfCBXaGVyZS1PYmplY3QgeyAkXy5Qcm9jZXNzSWQgLW5lICRQSUQgLWFuZCAkXy5Db21tYW5kTGluZSAtbGlrZSAnKmFz
dHJhbC13YXRjaGVyLnBzMSonIH0gfCBGb3JFYWNoLU9iamVjdCB7IFN0b3AtUHJvY2VzcyAtSWQgJF8uUHJvY2Vzc0lkIC1Gb3Jj
ZSAtRXJyb3JBY3Rpb24gU2lsZW50bHlDb250aW51ZSB9IgplY2hvICAgICAgIE9LLgoKZWNoby4KZWNobyBbMi8zXSBSZW1vdmVu
ZG8gYXRhbGhvIGRvIFN0YXJ0dXAKaWYgZXhpc3QgIiVTVEFSVFVQX0xJTkslIiAoCiAgICBkZWwgL0YgL1EgIiVTVEFSVFVQX0xJ
TkslIgogICAgZWNobyAgICAgICBPSy4KKSBlbHNlICgKICAgIGVjaG8gICAgICAgamEgbmFvIGV4aXN0aWEuCikKCmVjaG8uCmVj
aG8gWzMvM10gQXBhZ2FuZG8gcGFzdGEgJVRBUkdFVF9ESVIlCmlmIGV4aXN0ICIlVEFSR0VUX0RJUiUiICgKICAgIHJtZGlyIC9T
IC9RICIlVEFSR0VUX0RJUiUiCiAgICBlY2hvICAgICAgIE9LLgopIGVsc2UgKAogICAgZWNobyAgICAgICBqYSBuYW8gZXhpc3Rp
YS4KKQoKZWNoby4KZWNobyA9PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PQplY2hvICAgRGVz
aW5zdGFsYWRvLgplY2hvID09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09CmVjaG8uCmVjaG8g
TyBvcGVuY29kZS5qc29uIG5hbyBmb2kgbW9kaWZpY2FkbyAtIG9zIG1vZGVsb3MgcXVlIGphIGVzdGFvCmVjaG8gbGEgY29udGlu
dWFtIGZ1bmNpb25hbmRvIGF0ZSB2b2NlIHJvZGFyIG8gaW5zdGFsbC5iYXQgZGUgbm92bwplY2hvIG91IGVkaXRhciBtYW51YWxt
ZW50ZS4KZWNoby4KcGF1c2UKZW5kbG9jYWwK
`,
  };

  function decodeBundledFile(name) {
    const raw = BUNDLED_FILES[name];
    if (!raw) throw new Error("Arquivo não encontrado no pacote do plugin: " + name);
    const clean = raw.replace(/\s+/g, "");
    const bin = atob(clean);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return { text: new TextDecoder("utf-8").decode(bytes), size: bytes.length };
  }

  function saveBundledFile(name) {
    const raw = BUNDLED_FILES[name];
    const file = decodeBundledFile(name);
    const blob = new Blob([file.text], { type: "application/octet-stream" });
    let href = "";
    let objectUrl = false;
    try {
      href = URL.createObjectURL(blob);
      objectUrl = true;
    } catch (e) {
      href = "data:application/octet-stream;base64," + raw.replace(/\s+/g, "");
    }
    const a = document.createElement("a");
    a.href = href;
    a.download = name;
    a.rel = "noopener";
    a.style.display = "none";
    (document.body || document.documentElement).appendChild(a);
    try {
      a.click();
    } finally {
      setTimeout(() => {
        try { a.remove(); } catch (e) {}
        if (objectUrl) { try { URL.revokeObjectURL(href); } catch (e) {} }
      }, 4000);
    }
    return file.size;
  }

  function saveBundledFiles(names) {
    let total = 0;
    for (const name of names) total += saveBundledFile(name);
    return total;
  }

  // ---- Instalar (aba principal) ----
  function renderInstall() {
    if (!state.online) return renderOffline();
    return `
      <div class="astral-card">
        <div class="astral-card-head">
          <h3>Antes de instalar</h3>
          <span class="astral-tag astral-tag-ghost">leia primeiro</span>
        </div>
        <p class="astral-sub">
          O plugin só conecta o AstralHub ao OpenCode — <strong>ele não traz cota pronta</strong>.
          Para os modelos aparecerem no seletor do Kore/OpenCode, você precisa:
        </p>
        <ol class="astral-guide-ol">
          <li><strong>Criar as contas nos provedores</strong> (OpenCode, TokenHarbor, NVIDIA, SandBase, TokenRouter, Numes, CCode) — o método de cadastro de cada um está na aba <strong>Guia</strong>.</li>
          <li><strong>Adicionar cada conta no AstralHub — ou direto na aba Contas deste plugin</strong> — e atribuir a estratégia (round-robin/fallback) e a rota de requisição (Direta ou WARP 1–5).</li>
          <li><strong>Manter o AstralHub aberto</strong> em <code>127.0.0.1:4319</code> sempre que for usar — sem ele o plugin fica offline e as requisições falham.</li>
        </ol>
        <div class="astral-row">
          <button class="astral-btn primary" data-action="go-accounts">Abrir aba Contas</button>
          <button class="astral-btn" data-action="go-guide">Abrir o Guia de contas e rotas</button>
        </div>
      </div>

      <div class="astral-card">
        <div class="astral-card-head">
          <h3>Auto-sync</h3>
          <span class="astral-tag">recomendado</span>
        </div>
        <p class="astral-sub">
          Um processo fica em background verificando o AstralHub a cada 20 segundos.
          Quando detecta mudança, grava os ${state.models.length} modelos e os combos no
          <code>opencode.json</code> preservando o resto. Conectou conta nova ou criou um combo?
          Em 20 segundos tá lá. Instala uma vez, acabou.
        </p>
        <div class="astral-row">
          <button class="astral-btn primary" data-action="download-watcher">Baixar auto-sync</button>
          <button class="astral-btn" data-action="download-watcher-uninstall">Desinstalar</button>
          <a href="#" data-action="view-watcher-source" class="astral-link-right">ver código fonte ${ICONS.external}</a>
        </div>
        <div id="astral-install-feedback" class="astral-sub" style="margin-top:4px"></div>
      </div>

      <div class="astral-card">
        <div class="astral-card-head">
          <h3>Instalador de uma vez</h3>
        </div>
        <p class="astral-sub">
          Alternativa manual — você roda o <code>install.bat</code> cada vez que quiser atualizar
          (o <code>install.ps1</code> vai embutido no <code>.bat</code>; o botão baixa os dois).
          Mesma lógica de modelos e combos, sem o watcher em background.
        </p>
        <div class="astral-row">
          <button class="astral-btn" data-action="download-installer">Baixar install.bat</button>
          <a href="#" data-action="view-source" class="astral-link-right">ver código fonte ${ICONS.external}</a>
        </div>
      </div>

      <div class="astral-card">
        <div class="astral-card-head">
          <h3>Contas & WARP</h3>
        </div>
        <p class="astral-sub">
          Adicionar, editar, testar, ativar/desativar contas e definir a estratégia (fallback/round-robin)
          de cada provedor dá pra fazer na aba <strong>Contas</strong> aqui do plugin. Criar contas nos
          sites, rotacionar WARP e montar <strong>Combos</strong> continua sendo dentro do AstralHub.
        </p>
        <div class="astral-row">
          <button class="astral-btn primary" data-action="go-accounts">Abrir aba Contas</button>
          <button class="astral-btn" data-action="open-astralhub">Abrir AstralHub no GitHub ${ICONS.external}</button>
          <button class="astral-btn" data-action="refresh">Atualizar status</button>
        </div>
      </div>
    `;
  }

  function bindInstallActions() {
    const fb = bodyEl.querySelector("#astral-install-feedback");

    const goGuide = bodyEl.querySelector('[data-action="go-guide"]');
    if (goGuide) goGuide.onclick = () => { activeTab = "guide"; render(); };

    const goAccounts = bodyEl.querySelector('[data-action="go-accounts"]');
    if (goAccounts) goAccounts.onclick = () => { openAccountsTab(); };

    // Os dois arquivos vão embutidos no plugin e são salvos com <a download>
    // (Blob) direto no Downloads — nada de abrir URL raw do GitHub no browser.
    const dlWatcher = bodyEl.querySelector('[data-action="download-watcher"]');
    if (dlWatcher) dlWatcher.onclick = () => {
      dlWatcher.disabled = true;
      const old = dlWatcher.textContent;
      try {
        saveBundledFiles(["astral-watcher.ps1", "install-watcher.bat"]);
        if (fb) fb.innerHTML = `<span class="astral-good">2 arquivos baixados.</span> Abra a pasta Downloads e dê duplo-clique no <code>install-watcher.bat</code> — ele extrai o <code>astral-watcher.ps1</code> embutido e instala sozinho.`;
        toast("2 arquivos baixados — rode o install-watcher.bat", 6000);
        dlWatcher.textContent = "Baixado";
        setTimeout(() => { dlWatcher.textContent = old; dlWatcher.disabled = false; }, 3000);
      } catch (e) {
        if (fb) fb.innerHTML = `<span class="astral-bad">${escapeHtml(e.message || "Erro no download.")}</span>`;
        dlWatcher.disabled = false;
      }
    };

    const dlUninstall = bodyEl.querySelector('[data-action="download-watcher-uninstall"]');
    if (dlUninstall) dlUninstall.onclick = () => {
      dlUninstall.disabled = true;
      const old = dlUninstall.textContent;
      try {
        saveBundledFile("uninstall-watcher.bat");
        if (fb) fb.innerHTML = `<span class="astral-good">Arquivo baixado.</span> Abra Downloads e dê duplo-clique no <code>uninstall-watcher.bat</code>.`;
        toast("uninstall-watcher.bat baixado", 4000);
        dlUninstall.textContent = "Baixado";
        setTimeout(() => { dlUninstall.textContent = old; dlUninstall.disabled = false; }, 3000);
      } catch (e) {
        if (fb) fb.innerHTML = `<span class="astral-bad">${escapeHtml(e.message || "Erro no download.")}</span>`;
        dlUninstall.disabled = false;
      }
    };

    const dl = bodyEl.querySelector('[data-action="download-installer"]');
    if (dl) dl.onclick = async () => {
      dl.disabled = true;
      const old = dl.textContent;
      dl.textContent = "Baixando…";
      // Primeiro tenta o caminho auto (opencode:// se tiver — raramente funciona em release,
      // mas é silencioso quando falha).
      const auto = await tryAutoInstall();
      if (auto) {
        if (fb) fb.innerHTML = `<span class="astral-good">Instalado automático em <code>${escapeHtml(auto.path)}</code> com ${auto.modelsCount} modelos.</span> Abra conversa nova no OpenCode.`;
        toast(`AstralHub integrado · ${auto.modelsCount} modelos`, 5000);
        dl.textContent = "Instalado";
        await refreshState();
        updateFabStatus();
        setTimeout(() => { dl.textContent = old; dl.disabled = false; }, 2500);
        return;
      }
      try {
        saveBundledFiles(["install.ps1", "install.bat"]);
        if (fb) fb.innerHTML = `<span class="astral-good">2 arquivos baixados.</span> Abra Downloads e dê duplo-clique no <code>install.bat</code> — ele extrai o <code>install.ps1</code> embutido e roda sozinho.`;
        toast("install.bat + install.ps1 baixados", 5000);
        dl.textContent = "Baixado";
      } catch (e) {
        if (fb) fb.innerHTML = `<span class="astral-bad">${escapeHtml(e.message || "Erro no download.")}</span>`;
      } finally {
        setTimeout(() => { dl.textContent = old; dl.disabled = false; }, 3000);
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

    const viewSrc = bodyEl.querySelector('[data-action="view-source"]');
    if (viewSrc) viewSrc.onclick = (e) => { e.preventDefault(); openExternal(INSTALLER_SOURCE_URL); };

    const viewWatcherSrc = bodyEl.querySelector('[data-action="view-watcher-source"]');
    if (viewWatcherSrc) viewWatcherSrc.onclick = (e) => { e.preventDefault(); openExternal(WATCHER_SOURCE_URL); };
  }

  // ---- Modelos ----
  function renderModels() {
    if (!state.models.length) {
      return `
        <div class="astral-card">
          <div class="astral-card-title">Nenhum modelo disponível</div>
          <div class="astral-hint">
            O AstralHub respondeu <code>/v1/models</code> vazio. Adicione contas na aba
            <strong>Contas</strong> (ou na UI/CLI do AstralHub) pra ver modelos aqui.
          </div>
          <div class="astral-row" style="margin-top:10px">
            <button class="astral-btn primary" data-action="go-accounts">Abrir aba Contas</button>
            <button class="astral-btn" data-action="refresh-models">Recarregar</button>
          </div>
        </div>
      `;
    }
    const grouped = modelsByProvider();
    // Deduplica por name (AstralHub expoe cada modelo 2x: id curto + id com prefixo)
    const dedupeGroup = (items) => {
      const seen = new Map();
      for (const m of items.sort((a, b) => (a.id || "").length - (b.id || "").length)) {
        const key = m.name || m.id;
        if (!seen.has(key)) seen.set(key, m);
      }
      return Array.from(seen.values());
    };
    return `
      <div class="astral-card">
        <div class="astral-card-head">
          <h3>Catálogo do AstralHub</h3>
          <span class="astral-tag">${state.models.length} modelos · ${grouped.length} providers</span>
        </div>
        <p class="astral-sub">
          Lista ao vivo de <code>/v1/models</code> no <code>${ASTRAL_BASE}</code>.
          Instale o auto-sync pra o OpenCode acompanhar automaticamente.
        </p>
        <div class="astral-row">
          <button class="astral-btn" data-action="refresh-models">Recarregar</button>
        </div>
      </div>
      ${grouped.map(([owner, items]) => {
        const deduped = dedupeGroup(items);
        return `
        <div class="astral-card">
          <div class="astral-card-head">
            <h3>${escapeHtml(PROVIDER_LABEL[owner] || owner)}</h3>
            <span class="astral-tag astral-tag-ghost">${deduped.length}${deduped.length !== items.length ? ` <span class="astral-sub">(${items.length} com alias)</span>` : ""}</span>
          </div>
          <div class="astral-model-list">
            ${deduped.map(m => `
              <div class="astral-model">
                <div class="astral-model-name">${escapeHtml(m.name || m.id)}</div>
                <div class="astral-model-meta">
                  <code class="astral-mono">${escapeHtml(m.id)}</code>${m.context_window ? ` · ctx ${formatNum(m.context_window)}` : ""}${m.max_output_tokens ? ` · out ${formatNum(m.max_output_tokens)}` : ""}
                </div>
              </div>
            `).join("")}
          </div>
        </div>
      `;}).join("")}
    `;
  }

  function bindModelsActions() {
    const r = bodyEl.querySelector('[data-action="refresh-models"]');
    if (r) r.onclick = async () => { r.disabled = true; r.textContent = "…"; await refreshState(); render(); };
    const goAccounts = bodyEl.querySelector('[data-action="go-accounts"]');
    if (goAccounts) goAccounts.onclick = () => { openAccountsTab(); };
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
    const warpUp = warp.filter(w => w && w.enabled).length;

    return `
      <div class="astral-card">
        <div class="astral-card-head">
          <h3>AstralHub</h3>
          ${h.version ? `<span class="astral-tag">v${escapeHtml(h.version)}</span>` : ""}
        </div>
        <div class="astral-grid-3">
          ${statTile("Conexão", "Online", "good")}
          ${statTile("Bridge TLS", bridgeUp ? "Up" : "Down", bridgeUp ? "good" : "warn")}
          ${statTile("Uptime", uptime != null ? formatUptime(uptime) : "—")}
        </div>
        <div class="astral-grid-3">
          ${statTile("Modelos", String(state.models.length))}
          ${statTile("Contas", `${accEnabled}<span class="astral-sub"> / ${accTotal}</span>`)}
          ${statTile("Providers", String(providers.length))}
        </div>
        <div class="astral-grid-3">
          ${statTile("WARP ativos", `${warpUp}<span class="astral-sub"> / ${warp.length}</span>`)}
          ${statTile("Endpoint", `<code class="astral-mono">${ASTRAL_BASE}</code>`)}
          ${statTile("Config", h.configPath ? `<code class="astral-mono">${escapeHtml(String(h.configPath).split(/[\\/]/).pop() || "")}</code>` : "—")}
        </div>
      </div>

      <div class="astral-card">
        <div class="astral-card-head">
          <h3>OpenCode</h3>
          <span class="astral-tag astral-tag-ghost">via watcher</span>
        </div>
        <p class="astral-sub">
          A UI nativa do OpenCode no release do Kore não expõe a API de config pro plugin,
          então não dá pra ler o <code>opencode.json</code> daqui pra confirmar o estado do provider.
          Se você rodou o <code>install.bat</code> ou instalou o auto-sync, os blocos <code>astralhub</code>
          e <code>astralhub-combos</code> tão lá — só ver abrindo uma conversa nova no OpenCode.
        </p>
        <div class="astral-row">
          <button class="astral-btn" data-action="refresh">Atualizar</button>
        </div>
      </div>
    `;
  }

  // Mini status card fixo na sidebar — sempre visível em qualquer aba.
  function renderSideStatus() {
    const el = backdropEl && backdropEl.querySelector("#astral-side-status");
    if (!el) return;
    const h = state.health || {};
    const accEnabled = (h.accounts && h.accounts.enabled) || 0;
    const providers = Array.isArray(h.providers) ? h.providers.length : 0;

    if (!state.online) {
      el.innerHTML = `
        <div class="astral-side-card astral-side-card-offline">
          <div class="astral-side-card-head">
            <span class="astral-side-dot"></span>
            <span class="astral-side-card-title">Offline</span>
          </div>
          <div class="astral-side-card-sub">
            AstralHub não respondeu em <code class="astral-mono">:4319</code>
          </div>
          <button class="astral-btn astral-side-btn-full" data-action="side-retry" type="button">
            Tentar de novo
          </button>
        </div>
      `;
      const btn = el.querySelector('[data-action="side-retry"]');
      if (btn) btn.onclick = async () => { await refreshState(); updateFabStatus(); render(); };
      return;
    }

    el.innerHTML = `
      <div class="astral-side-card">
        <div class="astral-side-card-head">
          <span class="astral-side-dot astral-side-dot-ok"></span>
          <span class="astral-side-card-title">Online</span>
          ${h.version ? `<span class="astral-side-card-ver">v${escapeHtml(h.version)}</span>` : ""}
        </div>
        <div class="astral-side-metrics">
          <div class="astral-side-metric">
            <div class="astral-side-metric-label">Modelos</div>
            <div class="astral-side-metric-value">${state.models.length}</div>
          </div>
          <div class="astral-side-metric">
            <div class="astral-side-metric-label">Contas</div>
            <div class="astral-side-metric-value">${accEnabled}</div>
          </div>
          <div class="astral-side-metric">
            <div class="astral-side-metric-label">Providers</div>
            <div class="astral-side-metric-value">${providers}</div>
          </div>
        </div>
      </div>
      <button class="astral-btn primary astral-side-btn-full" data-action="side-install" type="button">
        Baixar auto-sync
      </button>
    `;
    const inst = el.querySelector('[data-action="side-install"]');
    if (inst) inst.onclick = async () => { activeTab = "install"; render(); };
  }

  function statTile(label, valueHtml, state) {
    const cls = state ? ` astral-stat-${state}` : "";
    return `
      <div class="astral-stat-card">
        <div class="astral-stat-label">${escapeHtml(label)}</div>
        <div class="astral-stat${cls}">${valueHtml}</div>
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

  // O poll de 20s não pode re-renderizar a aba Contas por cima de um input em
  // edição, de um form aberto, de uma confirmação de exclusão ou de um login
  // em andamento — nesses casos o próprio handler atualiza a tela.
  function accountsPollBlocked() {
    if (state.acctDirty || state.editingId || state.confirmDeleteId || state.loginTimer) return true;
    const ae = document && document.activeElement;
    if (ae && bodyEl && typeof bodyEl.contains === "function" && bodyEl.contains(ae)) {
      const tag = String(ae.tagName || "").toUpperCase();
      if (tag === "INPUT" || tag === "SELECT" || tag === "TEXTAREA") return true;
    }
    return false;
  }

  function boot() {
    mountFab();
    refreshState().then(updateFabStatus);
    state.pollTimer = setInterval(() => refreshState().then(async () => {
      updateFabStatus();
      if (!bodyEl) return;
      if (activeTab === "accounts") {
        if (accountsPollBlocked()) return;
        await loadAccounts();
        if (bodyEl && activeTab === "accounts" && !accountsPollBlocked()) render();
        return;
      }
      render();
    }), POLL_INTERVAL);
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", boot, { once: true });
  } else {
    boot();
  }
})();
