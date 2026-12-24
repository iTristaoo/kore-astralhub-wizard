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
// e provedores passam por um proxy loopback com allowlist: o do daemon do Kore
// (/api/astral/*), quando o build em execução tem a rota, ou o proxy local do
// próprio plugin (astral-admin-proxy.ps1 em 127.0.0.1:41991), instalado junto
// com o auto-sync. Nenhum dos dois depende de D:\Kore\source.

(() => {
  "use strict";

  const PLUGIN_ID = "kore-astralhub-wizard";
  const ASTRAL_BASE = "http://127.0.0.1:4319";
  const OPENCODE_BASE = "opencode:///api";
  const POLL_INTERVAL = 20000;
  const PROVIDER_ID = "astralhub";
  const LOCAL_PROXY_BASE = "http://127.0.0.1:41991";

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
    accounts: [],            // GET /api/astral/accounts (proxy do daemon ou proxy local)
    providers: [],           // GET /api/astral/providers (proxy do daemon ou proxy local)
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
          <div class="astral-brand-ver">v1.8.2</div>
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
          <li><strong>Aba Contas offline ou "proxy ausente"</strong>: o AstralHub precisa estar aberto em <code>127.0.0.1:4319</code>. A aba Contas usa o proxy <code>/api/astral/*</code> do daemon do Kore quando o build tem a rota; se não tiver, usa o proxy local do plugin em <code>127.0.0.1:41991</code>, instalado pelo <code>install-watcher.bat</code> / <code>install.bat</code> e iniciado junto com o Windows. Se o erro citar o proxy local, rode o instalador de novo na aba Instalar.</li>
          <li><strong>Resposta muito lenta</strong>: o WARP tem overhead; se a conta direta não tem problema de rate-limit, use ela em rota direta pra latência menor.</li>
        </ul>
      </div>
    `;
  }

  // ========================================================================
  // Contas: proxy loopback com allowlist (/api/astral/* -> 127.0.0.1:4319/api/*)
  // 1) daemon do Kore (base do Kore); 2) fallback no proxy local do plugin em
  // 127.0.0.1:41991, instalado pelo install-watcher.bat / install.bat.
  // ========================================================================

  async function astralProxyCall(base, path, init) {
    const res = await fetch(base + "/api/astral" + path, init);
    const marker = res.headers.get("X-Kore-Astral-Proxy") || "";
    const text = await res.text().catch(() => "");
    let data = null;
    if (text) { try { data = JSON.parse(text); } catch { data = null; } }
    const via = marker === "local" ? "local" : "daemon";
    if (res.ok) {
      return { definitive: true, result: { ok: true, status: res.status, data, via } };
    }
    const errObj = data && typeof data.error === "object" && data.error ? data.error : null;
    const message = (errObj && errObj.message)
      || (typeof (data && data.error) === "string" ? data.error : "")
      || (data && data.message)
      || ("HTTP " + res.status);
    const code = (errObj && errObj.code) || (data && data.code) || ("http_" + res.status);
    if (marker) return { definitive: true, result: { ok: false, status: res.status, code, message, via } };
    if (res.status === 404) {
      return {
        definitive: false,
        result: {
          ok: false, status: 404, code: "proxy_missing", via,
          message: "O daemon do Kore em execução não tem o proxy /api/astral/* e o proxy local do plugin não respondeu.",
        },
      };
    }
    // 403 sem marcador = o daemon recusou a rota (ex.: token); tenta o proxy local.
    if (res.status === 403) return { definitive: false, result: { ok: false, status: 403, code, message, via } };
    return { definitive: true, result: { ok: false, status: res.status, code, message, via } };
  }

  async function astralProxy(method, path, body) {
    const daemonBase = (kore && kore.apiBase) || "http://127.0.0.1:41990";
    const init = { method, headers: {} };
    if (body !== undefined) {
      init.headers["Content-Type"] = "application/json";
      init.body = JSON.stringify(body);
    }
    try {
      const daemon = await astralProxyCall(daemonBase, path, init);
      if (daemon.definitive) return daemon.result;
    } catch {
      // daemon fora do ar ou rota inacessível: cai no proxy local
    }
    try {
      const local = await astralProxyCall(LOCAL_PROXY_BASE, path, init);
      return local.result;
    } catch {
      return {
        ok: false, status: 0, code: "proxy_missing",
        message: "A aba Contas não achou o proxy /api/astral/* no Kore em " + daemonBase
          + " nem o proxy local do plugin em " + LOCAL_PROXY_BASE + ". Na aba Instalar, clique em Baixar auto-sync "
          + "e rode o install-watcher.bat (ou baixe e rode o install.bat) uma vez: ele instala o proxy local e o watcher, "
          + "sem precisar do código-fonte do Kore nem de recompilar o Kore.exe.",
      };
    }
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
          <div class="astral-hint">Carregando contas e provedores pelo proxy loopback (daemon do Kore ou proxy local do plugin).</div>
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
            O painel de contas fala com o AstralHub por um proxy loopback
            (<code>/api/astral/*</code> → <code>127.0.0.1:4319/api/*</code>): o do daemon do Kore quando o build
            tem a rota, ou o proxy local do plugin em <code>127.0.0.1:41991</code>. Confira se o AstralHub está
            aberto; se o erro citar o proxy local, rode o <code>install-watcher.bat</code> (ou o <code>install.bat</code>)
            baixado na aba Instalar uma vez.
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
  const PROXY_SOURCE_URL = "https://github.com/iTristaoo/kore-astralhub-wizard/blob/main/astral-admin-proxy.ps1";

  // Arquivos do instalador embutidos no plugin (base64 dos bytes de cada arquivo).
  // Ficam no proprio index.js pra download depender so do renderer: o botao
  // salva via Blob + <a download> em vez de abrir raw.githubusercontent.com
  // (que responde text/plain e o Chrome mostrava como codigo em vez de baixar).
  // Fonte: astral-watcher.ps1, install-watcher.bat, install.ps1, install.bat,
  // uninstall-watcher.bat neste repositorio.
  const BUNDLED_FILES = {
    "astral-admin-proxy.ps1": `
IyBhc3RyYWwtYWRtaW4tcHJveHkucHMxIChwcm94eSBsb2NhbCBkYSBhYmEgQ29udGFzIGRvIHBsdWdpbiBrb3JlLWFzdHJhbGh1
Yi13aXphcmQpCiMgRXNjdXRhIGVtIDEyNy4wLjAuMTo0MTk5MSBlIHJlcGFzc2EgYSBhbGxvd2xpc3QgL2FwaS9hc3RyYWwvKiBw
YXJhIG8gYWRtaW4gZG8KIyBBc3RyYWxIdWIgZW0gMTI3LjAuMC4xOjQzMTkgY29tIE9yaWdpbiBsb29wYmFjayAobyBhZG1pbiBy
ZWplaXRhIG8gT3JpZ2luIGRvCiMgcmVuZGVyZXIgZG8gS29yZSkuIE5hbyBkZXBlbmRlIGRvIGRhZW1vbiBkbyBLb3JlIG5lbSBk
ZSBEOlxLb3JlXHNvdXJjZToKIyBmdW5jaW9uYSBjb20gcXVhbHF1ZXIgS29yZSAxLjAuMjArIHNlbSByZWNvbXBpbGFyIG8gS29y
ZS5leGUuCiMKIyBJbnN0YWxhZG8gcGVsbyBpbnN0YWxsLXdhdGNoZXIuYmF0IC8gaW5zdGFsbC5iYXQgZW0gJUxPQ0FMQVBQREFU
QSVcQXN0cmFsSHViV2F0Y2hlcgojIGUgaW5pY2lhZG8gbm8gbG9nb24gcGVsbyBhdGFsaG8gQXN0cmFsSHViQWRtaW5Qcm94eS5s
bmsgbm8gU3RhcnR1cC4KIyBNZXNtYSBwb2xpdGljYSBkbyBwcm94eSBkbyBkYWVtb246IEhvc3QgbG9vcGJhY2ssIE9yaWdpbiBw
ZXJtaXRpZG8gKG51bGwsCiMgZmlsZTovLywgYXBwOi8vLCBvYzovLywgb3BlbmNvZGU6Ly8sIHRhdXJpOi8vIG91IGh0dHAgbG9v
cGJhY2spLCBhbGxvd2xpc3QKIyBlc3RyaXRhIGRlIHJvdGFzIGUgdG9rZW4gYWRtaW4gKEFTVFJBTF9BRE1JTl9UT0tFTikgc28g
bm8gdXBzdHJlYW0uCiMKIyBWYXJpYXZlaXMgZGUgYW1iaWVudGUgb3BjaW9uYWlzICh0ZXN0ZS9kZXB1cmFjYW8pOgojICAgQVNU
UkFMX1BST1hZX1BPUlQgKDQxOTkxKSwgQVNUUkFMX0FETUlOX1BPUlQgKDQzMTkpLCBBU1RSQUxfQURNSU5fVE9LRU4sCiMgICBB
U1RSQUxfUFJPWFlfREVCVUc9MS4KCiRFcnJvckFjdGlvblByZWZlcmVuY2UgPSAnU3RvcCcKCiRwb3J0ID0gNDE5OTEKJHVwc3Ry
ZWFtID0gNDMxOQppZiAoJGVudjpBU1RSQUxfUFJPWFlfUE9SVCAtbWF0Y2ggJ15cZCskJykgeyAkcG9ydCA9IFtpbnRdJGVudjpB
U1RSQUxfUFJPWFlfUE9SVCB9CmlmICgkZW52OkFTVFJBTF9BRE1JTl9QT1JUIC1tYXRjaCAnXlxkKyQnKSB7ICR1cHN0cmVhbSA9
IFtpbnRdJGVudjpBU1RSQUxfQURNSU5fUE9SVCB9CiRkZWJ1ZyA9ICgkZW52OkFTVFJBTF9QUk9YWV9ERUJVRyAtZXEgJzEnKQoK
JGxvZ0RpciA9IEpvaW4tUGF0aCAkZW52OkxPQ0FMQVBQREFUQSAnQXN0cmFsSHViV2F0Y2hlcicKaWYgKC1ub3QgJGVudjpMT0NB
TEFQUERBVEEpIHsgJGxvZ0RpciA9IEpvaW4tUGF0aCAkZW52OlRFTVAgJ0FzdHJhbEh1YldhdGNoZXInIH0KdHJ5IHsgaWYgKC1u
b3QgKFRlc3QtUGF0aCAkbG9nRGlyKSkgeyBOZXctSXRlbSAtSXRlbVR5cGUgRGlyZWN0b3J5IC1QYXRoICRsb2dEaXIgLUZvcmNl
IHwgT3V0LU51bGwgfSB9IGNhdGNoIHt9CiRsb2dQYXRoID0gSm9pbi1QYXRoICRsb2dEaXIgJ2FzdHJhbC1hZG1pbi1wcm94eS5s
b2cnCgokc291cmNlID0gQCcKdXNpbmcgU3lzdGVtOwp1c2luZyBTeXN0ZW0uQ29sbGVjdGlvbnMuR2VuZXJpYzsKdXNpbmcgU3lz
dGVtLkdsb2JhbGl6YXRpb247CnVzaW5nIFN5c3RlbS5JTzsKdXNpbmcgU3lzdGVtLk5ldDsKdXNpbmcgU3lzdGVtLk5ldC5Tb2Nr
ZXRzOwp1c2luZyBTeXN0ZW0uVGV4dDsKdXNpbmcgU3lzdGVtLlRocmVhZGluZzsKdXNpbmcgU3lzdGVtLldlYi5TY3JpcHQuU2Vy
aWFsaXphdGlvbjsKCm5hbWVzcGFjZSBBc3RyYWxMb2NhbFByb3h5CnsKICAgIHB1YmxpYyBzdGF0aWMgY2xhc3MgU2VydmVyCiAg
ICB7CiAgICAgICAgc3RhdGljIHJlYWRvbmx5IHN0cmluZ1tdIFByb3ZpZGVycyA9IG5ldyBzdHJpbmdbXSB7CiAgICAgICAgICAg
ICJvcGVuY29kZSIsICJ0b2tlbmhhcmJvciIsICJudmlkaWEiLCAic2FuZGJhc2UiLCAidG9rZW5yb3V0ZXIiLCAibnVtZXMiLCAi
Y2NvZGUiCiAgICAgICAgfTsKICAgICAgICBjb25zdCBpbnQgTWF4Qm9keSA9IDI1NiAqIDEwMjQ7CiAgICAgICAgY29uc3QgaW50
IE1heFJlc3BvbnNlID0gNCAqIDEwMjQgKiAxMDI0OwogICAgICAgIGNvbnN0IGludCBQcm94eVRpbWVvdXRNcyA9IDE1MDAwOwog
ICAgICAgIGNvbnN0IGludCBMb2dpblRpbWVvdXRNcyA9IDQwMDAwOwoKICAgICAgICBzdGF0aWMgaW50IHVwc3RyZWFtUG9ydCA9
IDQzMTk7CiAgICAgICAgc3RhdGljIHN0cmluZyBsb2dQYXRoID0gIiI7CiAgICAgICAgc3RhdGljIGJvb2wgZGVidWcgPSBmYWxz
ZTsKICAgICAgICBzdGF0aWMgcmVhZG9ubHkgb2JqZWN0IGxvZ0xvY2sgPSBuZXcgb2JqZWN0KCk7CgogICAgICAgIHN0YXRpYyB2
b2lkIExvZyhzdHJpbmcgbXNnKQogICAgICAgIHsKICAgICAgICAgICAgaWYgKHN0cmluZy5Jc051bGxPckVtcHR5KGxvZ1BhdGgp
KSByZXR1cm47CiAgICAgICAgICAgIHRyeQogICAgICAgICAgICB7CiAgICAgICAgICAgICAgICBsb2NrIChsb2dMb2NrKQogICAg
ICAgICAgICAgICAgewogICAgICAgICAgICAgICAgICAgIEZpbGUuQXBwZW5kQWxsVGV4dChsb2dQYXRoLAogICAgICAgICAgICAg
ICAgICAgICAgICAiWyIgKyBEYXRlVGltZS5Ob3cuVG9TdHJpbmcoInl5eXktTU0tZGQgSEg6bW06c3MiKSArICJdICIgKyBtc2cg
KyAiXHJcbiIsCiAgICAgICAgICAgICAgICAgICAgICAgIG5ldyBVVEY4RW5jb2RpbmcoZmFsc2UpKTsKICAgICAgICAgICAgICAg
IH0KICAgICAgICAgICAgfQogICAgICAgICAgICBjYXRjaCB7IH0KICAgICAgICB9CgogICAgICAgIHB1YmxpYyBzdGF0aWMgaW50
IFJ1bihpbnQgcG9ydCwgaW50IHVwc3RyZWFtLCBzdHJpbmcgbG9nRmlsZSwgYm9vbCBkZWJ1Z0xvZykKICAgICAgICB7CiAgICAg
ICAgICAgIHVwc3RyZWFtUG9ydCA9IHVwc3RyZWFtOwogICAgICAgICAgICBsb2dQYXRoID0gbG9nRmlsZTsKICAgICAgICAgICAg
ZGVidWcgPSBkZWJ1Z0xvZzsKCiAgICAgICAgICAgIGJvb2wgY3JlYXRlZCA9IGZhbHNlOwogICAgICAgICAgICBNdXRleCBtdXRl
eCA9IG5ldyBNdXRleCh0cnVlLCAiR2xvYmFsXFxBc3RyYWxIdWJBZG1pblByb3h5LSIgKyBwb3J0LlRvU3RyaW5nKEN1bHR1cmVJ
bmZvLkludmFyaWFudEN1bHR1cmUpLCBvdXQgY3JlYXRlZCk7CiAgICAgICAgICAgIGlmICghY3JlYXRlZCkKICAgICAgICAgICAg
ewogICAgICAgICAgICAgICAgcmV0dXJuIDA7CiAgICAgICAgICAgIH0KICAgICAgICAgICAgVGNwTGlzdGVuZXIgbGlzdGVuZXIg
PSBudWxsOwogICAgICAgICAgICB0cnkKICAgICAgICAgICAgewogICAgICAgICAgICAgICAgbGlzdGVuZXIgPSBuZXcgVGNwTGlz
dGVuZXIoSVBBZGRyZXNzLkxvb3BiYWNrLCBwb3J0KTsKICAgICAgICAgICAgICAgIGxpc3RlbmVyLlN0YXJ0KCk7CiAgICAgICAg
ICAgICAgICBMb2coImxpc3RlbmluZyBvbiAxMjcuMC4wLjE6IiArIHBvcnQgKyAiIC0+IDEyNy4wLjAuMToiICsgdXBzdHJlYW0p
OwogICAgICAgICAgICAgICAgd2hpbGUgKHRydWUpCiAgICAgICAgICAgICAgICB7CiAgICAgICAgICAgICAgICAgICAgVGNwQ2xp
ZW50IGNsaWVudCA9IGxpc3RlbmVyLkFjY2VwdFRjcENsaWVudCgpOwogICAgICAgICAgICAgICAgICAgIFRocmVhZFBvb2wuUXVl
dWVVc2VyV29ya0l0ZW0oSGFuZGxlQ2xpZW50LCBjbGllbnQpOwogICAgICAgICAgICAgICAgfQogICAgICAgICAgICB9CiAgICAg
ICAgICAgIGNhdGNoIChFeGNlcHRpb24gZXgpCiAgICAgICAgICAgIHsKICAgICAgICAgICAgICAgIExvZygiZmF0YWw6ICIgKyBl
eC5NZXNzYWdlKTsKICAgICAgICAgICAgICAgIHRyeSB7IGlmIChsaXN0ZW5lciAhPSBudWxsKSBsaXN0ZW5lci5TdG9wKCk7IH0g
Y2F0Y2ggeyB9CiAgICAgICAgICAgICAgICByZXR1cm4gMjsKICAgICAgICAgICAgfQogICAgICAgIH0KCiAgICAgICAgc3RhdGlj
IGJvb2wgSXNBbGxvd2VkSG9zdChzdHJpbmcgaG9zdCkKICAgICAgICB7CiAgICAgICAgICAgIGlmIChzdHJpbmcuSXNOdWxsT3JF
bXB0eShob3N0KSkgcmV0dXJuIHRydWU7CiAgICAgICAgICAgIHN0cmluZyBsb3cgPSBob3N0LlRyaW0oKS5Ub0xvd2VySW52YXJp
YW50KCk7CiAgICAgICAgICAgIGludCBjb2xvbiA9IGxvdy5JbmRleE9mKCc6Jyk7CiAgICAgICAgICAgIHN0cmluZyBuYW1lID0g
Y29sb24gPj0gMCA/IGxvdy5TdWJzdHJpbmcoMCwgY29sb24pIDogbG93OwogICAgICAgICAgICBpZiAobmFtZSAhPSAiMTI3LjAu
MC4xIiAmJiBuYW1lICE9ICJsb2NhbGhvc3QiKSByZXR1cm4gZmFsc2U7CiAgICAgICAgICAgIGlmIChjb2xvbiA+PSAwKQogICAg
ICAgICAgICB7CiAgICAgICAgICAgICAgICBzdHJpbmcgcCA9IGxvdy5TdWJzdHJpbmcoY29sb24gKyAxKTsKICAgICAgICAgICAg
ICAgIGlmIChwLkxlbmd0aCA8IDEgfHwgcC5MZW5ndGggPiA1KSByZXR1cm4gZmFsc2U7CiAgICAgICAgICAgICAgICBmb3IgKGlu
dCBpID0gMDsgaSA8IHAuTGVuZ3RoOyBpKyspCiAgICAgICAgICAgICAgICB7CiAgICAgICAgICAgICAgICAgICAgaWYgKHBbaV0g
PCAnMCcgfHwgcFtpXSA+ICc5JykgcmV0dXJuIGZhbHNlOwogICAgICAgICAgICAgICAgfQogICAgICAgICAgICB9CiAgICAgICAg
ICAgIHJldHVybiB0cnVlOwogICAgICAgIH0KCiAgICAgICAgc3RhdGljIGJvb2wgSXNBbGxvd2VkT3JpZ2luKHN0cmluZyBvcmln
aW4pCiAgICAgICAgewogICAgICAgICAgICBpZiAoc3RyaW5nLklzTnVsbE9yRW1wdHkob3JpZ2luKSkgcmV0dXJuIHRydWU7CiAg
ICAgICAgICAgIHN0cmluZyBsb3cgPSBvcmlnaW4uVHJpbSgpLlRvTG93ZXJJbnZhcmlhbnQoKTsKICAgICAgICAgICAgaWYgKGxv
dyA9PSAibnVsbCIpIHJldHVybiB0cnVlOwogICAgICAgICAgICBpZiAobG93LlN0YXJ0c1dpdGgoImZpbGU6Ly8iLCBTdHJpbmdD
b21wYXJpc29uLk9yZGluYWwpKSByZXR1cm4gdHJ1ZTsKICAgICAgICAgICAgaWYgKGxvdy5TdGFydHNXaXRoKCJhcHA6Ly8iLCBT
dHJpbmdDb21wYXJpc29uLk9yZGluYWwpKSByZXR1cm4gdHJ1ZTsKICAgICAgICAgICAgaWYgKGxvdy5TdGFydHNXaXRoKCJvYzov
LyIsIFN0cmluZ0NvbXBhcmlzb24uT3JkaW5hbCkpIHJldHVybiB0cnVlOwogICAgICAgICAgICBpZiAobG93LlN0YXJ0c1dpdGgo
Im9wZW5jb2RlOi8vIiwgU3RyaW5nQ29tcGFyaXNvbi5PcmRpbmFsKSkgcmV0dXJuIHRydWU7CiAgICAgICAgICAgIGlmIChsb3cu
U3RhcnRzV2l0aCgidGF1cmk6Ly8iLCBTdHJpbmdDb21wYXJpc29uLk9yZGluYWwpKSByZXR1cm4gdHJ1ZTsKICAgICAgICAgICAg
aWYgKGxvdy5TdGFydHNXaXRoKCJodHRwOi8vMTI3LjAuMC4xOiIsIFN0cmluZ0NvbXBhcmlzb24uT3JkaW5hbCkgfHwgbG93LlN0
YXJ0c1dpdGgoImh0dHA6Ly9sb2NhbGhvc3Q6IiwgU3RyaW5nQ29tcGFyaXNvbi5PcmRpbmFsKSkKICAgICAgICAgICAgewogICAg
ICAgICAgICAgICAgc3RyaW5nIHJlc3QgPSBsb3cuU3Vic3RyaW5nKGxvdy5JbmRleE9mKCI6Ly8iLCBTdHJpbmdDb21wYXJpc29u
Lk9yZGluYWwpICsgMyk7CiAgICAgICAgICAgICAgICBpbnQgY29sb24gPSByZXN0LkluZGV4T2YoJzonKTsKICAgICAgICAgICAg
ICAgIGlmIChjb2xvbiA8PSAwIHx8IGNvbG9uICE9IHJlc3QuTGFzdEluZGV4T2YoJzonKSkgcmV0dXJuIGZhbHNlOwogICAgICAg
ICAgICAgICAgc3RyaW5nIGhvc3RQYXJ0ID0gcmVzdC5TdWJzdHJpbmcoMCwgY29sb24pOwogICAgICAgICAgICAgICAgaWYgKGhv
c3RQYXJ0ICE9ICIxMjcuMC4wLjEiICYmIGhvc3RQYXJ0ICE9ICJsb2NhbGhvc3QiKSByZXR1cm4gZmFsc2U7CiAgICAgICAgICAg
ICAgICBzdHJpbmcgcCA9IHJlc3QuU3Vic3RyaW5nKGNvbG9uICsgMSk7CiAgICAgICAgICAgICAgICBpZiAocC5MZW5ndGggPCAx
IHx8IHAuTGVuZ3RoID4gNSkgcmV0dXJuIGZhbHNlOwogICAgICAgICAgICAgICAgZm9yIChpbnQgaSA9IDA7IGkgPCBwLkxlbmd0
aDsgaSsrKQogICAgICAgICAgICAgICAgewogICAgICAgICAgICAgICAgICAgIGlmIChwW2ldIDwgJzAnIHx8IHBbaV0gPiAnOScp
IHJldHVybiBmYWxzZTsKICAgICAgICAgICAgICAgIH0KICAgICAgICAgICAgICAgIHJldHVybiB0cnVlOwogICAgICAgICAgICB9
CiAgICAgICAgICAgIHJldHVybiBmYWxzZTsKICAgICAgICB9CgogICAgICAgIHN0YXRpYyB2b2lkIEhhbmRsZUNsaWVudChvYmpl
Y3Qgc3RhdGUpCiAgICAgICAgewogICAgICAgICAgICBUY3BDbGllbnQgY2xpZW50ID0gKFRjcENsaWVudClzdGF0ZTsKICAgICAg
ICAgICAgdHJ5CiAgICAgICAgICAgIHsKICAgICAgICAgICAgICAgIGNsaWVudC5Ob0RlbGF5ID0gdHJ1ZTsKICAgICAgICAgICAg
ICAgIGNsaWVudC5SZWNlaXZlVGltZW91dCA9IDE1MDAwOwogICAgICAgICAgICAgICAgY2xpZW50LlNlbmRUaW1lb3V0ID0gMTUw
MDA7CiAgICAgICAgICAgICAgICBOZXR3b3JrU3RyZWFtIG5zID0gY2xpZW50LkdldFN0cmVhbSgpOwoKICAgICAgICAgICAgICAg
IGJ5dGVbXSBoZWFkOwogICAgICAgICAgICAgICAgYnl0ZVtdIGxlZnRvdmVyOwogICAgICAgICAgICAgICAgaWYgKCFSZWFkSGVh
ZChucywgb3V0IGhlYWQsIG91dCBsZWZ0b3ZlcikpIHJldHVybjsKCiAgICAgICAgICAgICAgICBzdHJpbmcgaGVhZFRleHQgPSBF
bmNvZGluZy5BU0NJSS5HZXRTdHJpbmcoaGVhZCk7CiAgICAgICAgICAgICAgICBzdHJpbmdbXSBsaW5lcyA9IGhlYWRUZXh0LlNw
bGl0KG5ldyBzdHJpbmdbXSB7ICJcclxuIiB9LCBTdHJpbmdTcGxpdE9wdGlvbnMuTm9uZSk7CiAgICAgICAgICAgICAgICBpZiAo
bGluZXMuTGVuZ3RoID09IDApIHJldHVybjsKICAgICAgICAgICAgICAgIHN0cmluZ1tdIHJsID0gbGluZXNbMF0uU3BsaXQoJyAn
KTsKICAgICAgICAgICAgICAgIGlmIChybC5MZW5ndGggPCAzKQogICAgICAgICAgICAgICAgewogICAgICAgICAgICAgICAgICAg
IFNlbmRKc29uKG5zLCA0MDAsIEVycm9ySnNvbigiUmVxdWlzaWNhbyBpbnZhbGlkYS4iLCAiaW52YWxpZF9yZXF1ZXN0IiksIG51
bGwpOwogICAgICAgICAgICAgICAgICAgIHJldHVybjsKICAgICAgICAgICAgICAgIH0KICAgICAgICAgICAgICAgIHN0cmluZyBt
ZXRob2QgPSBybFswXS5Ub1VwcGVySW52YXJpYW50KCk7CiAgICAgICAgICAgICAgICBzdHJpbmcgdGFyZ2V0ID0gcmxbMV07Cgog
ICAgICAgICAgICAgICAgaW50IGNvbnRlbnRMZW5ndGggPSAtMTsKICAgICAgICAgICAgICAgIGJvb2wgYmFkTGVuZ3RoID0gZmFs
c2U7CiAgICAgICAgICAgICAgICBzdHJpbmcgaG9zdCA9IG51bGw7CiAgICAgICAgICAgICAgICBzdHJpbmcgb3JpZ2luID0gbnVs
bDsKICAgICAgICAgICAgICAgIGZvciAoaW50IGkgPSAxOyBpIDwgbGluZXMuTGVuZ3RoOyBpKyspCiAgICAgICAgICAgICAgICB7
CiAgICAgICAgICAgICAgICAgICAgaWYgKGxpbmVzW2ldLkxlbmd0aCA9PSAwKSBjb250aW51ZTsKICAgICAgICAgICAgICAgICAg
ICBpbnQgY29sb24gPSBsaW5lc1tpXS5JbmRleE9mKCc6Jyk7CiAgICAgICAgICAgICAgICAgICAgaWYgKGNvbG9uIDw9IDApIGNv
bnRpbnVlOwogICAgICAgICAgICAgICAgICAgIHN0cmluZyBobiA9IGxpbmVzW2ldLlN1YnN0cmluZygwLCBjb2xvbikuVHJpbSgp
OwogICAgICAgICAgICAgICAgICAgIHN0cmluZyBodiA9IGxpbmVzW2ldLlN1YnN0cmluZyhjb2xvbiArIDEpLlRyaW0oKTsKICAg
ICAgICAgICAgICAgICAgICBpZiAoaG4uRXF1YWxzKCJDb250ZW50LUxlbmd0aCIsIFN0cmluZ0NvbXBhcmlzb24uT3JkaW5hbEln
bm9yZUNhc2UpKQogICAgICAgICAgICAgICAgICAgIHsKICAgICAgICAgICAgICAgICAgICAgICAgaW50IHBhcnNlZDsKICAgICAg
ICAgICAgICAgICAgICAgICAgaWYgKCFpbnQuVHJ5UGFyc2UoaHYsIE51bWJlclN0eWxlcy5Ob25lLCBDdWx0dXJlSW5mby5JbnZh
cmlhbnRDdWx0dXJlLCBvdXQgcGFyc2VkKSB8fCBwYXJzZWQgPCAwKSBiYWRMZW5ndGggPSB0cnVlOwogICAgICAgICAgICAgICAg
ICAgICAgICBlbHNlIGNvbnRlbnRMZW5ndGggPSBwYXJzZWQ7CiAgICAgICAgICAgICAgICAgICAgfQogICAgICAgICAgICAgICAg
ICAgIGVsc2UgaWYgKGhuLkVxdWFscygiSG9zdCIsIFN0cmluZ0NvbXBhcmlzb24uT3JkaW5hbElnbm9yZUNhc2UpKSBob3N0ID0g
aHY7CiAgICAgICAgICAgICAgICAgICAgZWxzZSBpZiAoaG4uRXF1YWxzKCJPcmlnaW4iLCBTdHJpbmdDb21wYXJpc29uLk9yZGlu
YWxJZ25vcmVDYXNlKSkgb3JpZ2luID0gaHY7CiAgICAgICAgICAgICAgICB9CiAgICAgICAgICAgICAgICBzdHJpbmcgY29yc09y
aWdpbiA9IHN0cmluZy5Jc051bGxPckVtcHR5KG9yaWdpbikgPyBudWxsIDogb3JpZ2luOwogICAgICAgICAgICAgICAgaWYgKCFJ
c0FsbG93ZWRIb3N0KGhvc3QpIHx8ICFJc0FsbG93ZWRPcmlnaW4oY29yc09yaWdpbikpCiAgICAgICAgICAgICAgICB7CiAgICAg
ICAgICAgICAgICAgICAgTG9nKCJibG9ja2VkIG9yaWdpbi9ob3N0OiBvcmlnaW49IiArIChvcmlnaW4gPT0gbnVsbCA/ICItIiA6
IG9yaWdpbikgKyAiIGhvc3Q9IiArIChob3N0ID09IG51bGwgPyAiLSIgOiBob3N0KSk7CiAgICAgICAgICAgICAgICAgICAgU2Vu
ZEpzb24obnMsIDQwMywgRXJyb3JKc29uKCJPcmlnZW0gb3UgSG9zdCBuYW8gYXV0b3JpemFkby4iLCAiZm9yYmlkZGVuX29yaWdp
biIpLCBudWxsKTsKICAgICAgICAgICAgICAgICAgICByZXR1cm47CiAgICAgICAgICAgICAgICB9CgogICAgICAgICAgICAgICAg
aWYgKG1ldGhvZCA9PSAiT1BUSU9OUyIpCiAgICAgICAgICAgICAgICB7CiAgICAgICAgICAgICAgICAgICAgU2VuZFByZWZsaWdo
dChucywgY29yc09yaWdpbik7CiAgICAgICAgICAgICAgICAgICAgcmV0dXJuOwogICAgICAgICAgICAgICAgfQoKICAgICAgICAg
ICAgICAgIGlmIChiYWRMZW5ndGgpCiAgICAgICAgICAgICAgICB7CiAgICAgICAgICAgICAgICAgICAgU2VuZEpzb24obnMsIDQw
MCwgRXJyb3JKc29uKCJDb250ZW50LUxlbmd0aCBpbnZhbGlkby4iLCAiaW52YWxpZF9yZXF1ZXN0IiksIGNvcnNPcmlnaW4pOwog
ICAgICAgICAgICAgICAgICAgIHJldHVybjsKICAgICAgICAgICAgICAgIH0KICAgICAgICAgICAgICAgIGlmIChjb250ZW50TGVu
Z3RoIDwgMCkgY29udGVudExlbmd0aCA9IDA7CiAgICAgICAgICAgICAgICBpZiAoY29udGVudExlbmd0aCA+IE1heEJvZHkpCiAg
ICAgICAgICAgICAgICB7CiAgICAgICAgICAgICAgICAgICAgU2VuZEpzb24obnMsIDQxMywgRXJyb3JKc29uKCJDb3JwbyBncmFu
ZGUgZGVtYWlzIHBhcmEgbyBwcm94eSBBc3RyYWxIdWIuIiwgInBheWxvYWRfdG9vX2xhcmdlIiksIGNvcnNPcmlnaW4pOwogICAg
ICAgICAgICAgICAgICAgIHJldHVybjsKICAgICAgICAgICAgICAgIH0KICAgICAgICAgICAgICAgIGJ5dGVbXSBib2R5Qnl0ZXMg
PSBSZWFkQm9keShucywgbGVmdG92ZXIsIGNvbnRlbnRMZW5ndGgpOwogICAgICAgICAgICAgICAgaWYgKGJvZHlCeXRlcyA9PSBu
dWxsKSByZXR1cm47CgogICAgICAgICAgICAgICAgc3RyaW5nIHBhdGggPSB0YXJnZXQ7CiAgICAgICAgICAgICAgICBpbnQgcSA9
IHBhdGguSW5kZXhPZignPycpOwogICAgICAgICAgICAgICAgaWYgKHEgPj0gMCkgcGF0aCA9IHBhdGguU3Vic3RyaW5nKDAsIHEp
OwoKICAgICAgICAgICAgICAgIHN0cmluZyB1cHN0cmVhbVBhdGg7CiAgICAgICAgICAgICAgICBpbnQgZXJyU3RhdHVzOwogICAg
ICAgICAgICAgICAgc3RyaW5nIGVyckNvZGU7CiAgICAgICAgICAgICAgICBzdHJpbmcgZXJyTXNnOwogICAgICAgICAgICAgICAg
aWYgKCFNYXBQYXRoKG1ldGhvZCwgcGF0aCwgb3V0IHVwc3RyZWFtUGF0aCwgb3V0IGVyclN0YXR1cywgb3V0IGVyckNvZGUsIG91
dCBlcnJNc2cpKQogICAgICAgICAgICAgICAgewogICAgICAgICAgICAgICAgICAgIFNlbmRKc29uKG5zLCBlcnJTdGF0dXMsIEVy
cm9ySnNvbihlcnJNc2csIGVyckNvZGUpLCBjb3JzT3JpZ2luKTsKICAgICAgICAgICAgICAgICAgICByZXR1cm47CiAgICAgICAg
ICAgICAgICB9CgogICAgICAgICAgICAgICAgYnl0ZVtdIHVwc3RyZWFtQm9keSA9IG51bGw7CiAgICAgICAgICAgICAgICBpZiAo
bWV0aG9kID09ICJQT1NUIiB8fCBtZXRob2QgPT0gIlBBVENIIiB8fCBtZXRob2QgPT0gIkRFTEVURSIpCiAgICAgICAgICAgICAg
ICB7CiAgICAgICAgICAgICAgICAgICAgaWYgKG1ldGhvZCA9PSAiREVMRVRFIikKICAgICAgICAgICAgICAgICAgICB7CiAgICAg
ICAgICAgICAgICAgICAgICAgIGlmIChib2R5Qnl0ZXMuTGVuZ3RoID4gMCkgdXBzdHJlYW1Cb2R5ID0gYm9keUJ5dGVzOwogICAg
ICAgICAgICAgICAgICAgIH0KICAgICAgICAgICAgICAgICAgICBlbHNlIGlmIChib2R5Qnl0ZXMuTGVuZ3RoID09IDApCiAgICAg
ICAgICAgICAgICAgICAgewogICAgICAgICAgICAgICAgICAgICAgICB1cHN0cmVhbUJvZHkgPSBFbmNvZGluZy5VVEY4LkdldEJ5
dGVzKCJ7fSIpOwogICAgICAgICAgICAgICAgICAgIH0KICAgICAgICAgICAgICAgICAgICBlbHNlCiAgICAgICAgICAgICAgICAg
ICAgewogICAgICAgICAgICAgICAgICAgICAgICBpZiAoIUlzSnNvbk9iamVjdChib2R5Qnl0ZXMpKQogICAgICAgICAgICAgICAg
ICAgICAgICB7CiAgICAgICAgICAgICAgICAgICAgICAgICAgICBTZW5kSnNvbihucywgNDAwLCBFcnJvckpzb24oIkpTT04gaW52
YWxpZG8uIiwgImludmFsaWRfcmVxdWVzdCIpLCBjb3JzT3JpZ2luKTsKICAgICAgICAgICAgICAgICAgICAgICAgICAgIHJldHVy
bjsKICAgICAgICAgICAgICAgICAgICAgICAgfQogICAgICAgICAgICAgICAgICAgICAgICB1cHN0cmVhbUJvZHkgPSBib2R5Qnl0
ZXM7CiAgICAgICAgICAgICAgICAgICAgfQogICAgICAgICAgICAgICAgfQoKICAgICAgICAgICAgICAgIGlmIChkZWJ1ZykgTG9n
KG1ldGhvZCArICIgIiArIHBhdGggKyAiIC0+ICIgKyB1cHN0cmVhbVBhdGggKyAiIGJvZHk9IiArICh1cHN0cmVhbUJvZHkgPT0g
bnVsbCA/IDAgOiB1cHN0cmVhbUJvZHkuTGVuZ3RoKSk7CiAgICAgICAgICAgICAgICBGb3J3YXJkKG5zLCBtZXRob2QsIHVwc3Ry
ZWFtUGF0aCwgdXBzdHJlYW1Cb2R5LCBjb3JzT3JpZ2luKTsKICAgICAgICAgICAgfQogICAgICAgICAgICBjYXRjaCAoRXhjZXB0
aW9uIGV4KQogICAgICAgICAgICB7CiAgICAgICAgICAgICAgICBMb2coImhhbmRsZTogIiArIGV4Lk1lc3NhZ2UpOwogICAgICAg
ICAgICB9CiAgICAgICAgICAgIGZpbmFsbHkKICAgICAgICAgICAgewogICAgICAgICAgICAgICAgdHJ5IHsgY2xpZW50LkNsb3Nl
KCk7IH0gY2F0Y2ggeyB9CiAgICAgICAgICAgIH0KICAgICAgICB9CgogICAgICAgIHN0YXRpYyBib29sIFJlYWRIZWFkKE5ldHdv
cmtTdHJlYW0gbnMsIG91dCBieXRlW10gaGVhZCwgb3V0IGJ5dGVbXSBsZWZ0b3ZlcikKICAgICAgICB7CiAgICAgICAgICAgIGhl
YWQgPSBudWxsOwogICAgICAgICAgICBsZWZ0b3ZlciA9IG51bGw7CiAgICAgICAgICAgIE1lbW9yeVN0cmVhbSBtcyA9IG5ldyBN
ZW1vcnlTdHJlYW0oKTsKICAgICAgICAgICAgYnl0ZVtdIGJ1ZiA9IG5ldyBieXRlWzQwOTZdOwogICAgICAgICAgICBpbnQgc3Rh
dGUgPSAwOwogICAgICAgICAgICB3aGlsZSAobXMuTGVuZ3RoIDwgMzI3NjgpCiAgICAgICAgICAgIHsKICAgICAgICAgICAgICAg
IGludCBuOwogICAgICAgICAgICAgICAgdHJ5IHsgbiA9IG5zLlJlYWQoYnVmLCAwLCBidWYuTGVuZ3RoKTsgfQogICAgICAgICAg
ICAgICAgY2F0Y2ggeyByZXR1cm4gZmFsc2U7IH0KICAgICAgICAgICAgICAgIGlmIChuIDw9IDApIHJldHVybiBmYWxzZTsKICAg
ICAgICAgICAgICAgIGZvciAoaW50IGkgPSAwOyBpIDwgbjsgaSsrKQogICAgICAgICAgICAgICAgewogICAgICAgICAgICAgICAg
ICAgIGJ5dGUgYiA9IGJ1ZltpXTsKICAgICAgICAgICAgICAgICAgICBtcy5Xcml0ZUJ5dGUoYik7CiAgICAgICAgICAgICAgICAg
ICAgaWYgKHN0YXRlID09IDApIHsgaWYgKGIgPT0gMTMpIHN0YXRlID0gMTsgfQogICAgICAgICAgICAgICAgICAgIGVsc2UgaWYg
KHN0YXRlID09IDEpIHsgaWYgKGIgPT0gMTApIHN0YXRlID0gMjsgZWxzZSBpZiAoYiA9PSAxMykgc3RhdGUgPSAxOyBlbHNlIHN0
YXRlID0gMDsgfQogICAgICAgICAgICAgICAgICAgIGVsc2UgaWYgKHN0YXRlID09IDIpIHsgaWYgKGIgPT0gMTMpIHN0YXRlID0g
MzsgZWxzZSBzdGF0ZSA9IDA7IH0KICAgICAgICAgICAgICAgICAgICBlbHNlIGlmIChzdGF0ZSA9PSAzKSB7IGlmIChiID09IDEw
KSBzdGF0ZSA9IDQ7IGVsc2UgaWYgKGIgPT0gMTMpIHN0YXRlID0gMzsgZWxzZSBzdGF0ZSA9IDA7IH0KICAgICAgICAgICAgICAg
ICAgICBpZiAoc3RhdGUgPT0gNCkKICAgICAgICAgICAgICAgICAgICB7CiAgICAgICAgICAgICAgICAgICAgICAgIGJ5dGVbXSBh
bGwgPSBtcy5Ub0FycmF5KCk7CiAgICAgICAgICAgICAgICAgICAgICAgIGludCBoZWFkTGVuID0gYWxsLkxlbmd0aCAtIDQ7CiAg
ICAgICAgICAgICAgICAgICAgICAgIGhlYWQgPSBuZXcgYnl0ZVtoZWFkTGVuXTsKICAgICAgICAgICAgICAgICAgICAgICAgQnVm
ZmVyLkJsb2NrQ29weShhbGwsIDAsIGhlYWQsIDAsIGhlYWRMZW4pOwogICAgICAgICAgICAgICAgICAgICAgICBpbnQgcmVtID0g
biAtIGkgLSAxOwogICAgICAgICAgICAgICAgICAgICAgICBsZWZ0b3ZlciA9IG5ldyBieXRlW3JlbV07CiAgICAgICAgICAgICAg
ICAgICAgICAgIGlmIChyZW0gPiAwKSBCdWZmZXIuQmxvY2tDb3B5KGJ1ZiwgaSArIDEsIGxlZnRvdmVyLCAwLCByZW0pOwogICAg
ICAgICAgICAgICAgICAgICAgICByZXR1cm4gdHJ1ZTsKICAgICAgICAgICAgICAgICAgICB9CiAgICAgICAgICAgICAgICB9CiAg
ICAgICAgICAgIH0KICAgICAgICAgICAgcmV0dXJuIGZhbHNlOwogICAgICAgIH0KCiAgICAgICAgc3RhdGljIGJ5dGVbXSBSZWFk
Qm9keShOZXR3b3JrU3RyZWFtIG5zLCBieXRlW10gbGVmdG92ZXIsIGludCBsZW4pCiAgICAgICAgewogICAgICAgICAgICBpZiAo
bGVuID09IDApIHJldHVybiBuZXcgYnl0ZVswXTsKICAgICAgICAgICAgYnl0ZVtdIGJvZHkgPSBuZXcgYnl0ZVtsZW5dOwogICAg
ICAgICAgICBpbnQgaGF2ZSA9IE1hdGguTWluKGxlZnRvdmVyLkxlbmd0aCwgbGVuKTsKICAgICAgICAgICAgaWYgKGhhdmUgPiAw
KSBCdWZmZXIuQmxvY2tDb3B5KGxlZnRvdmVyLCAwLCBib2R5LCAwLCBoYXZlKTsKICAgICAgICAgICAgd2hpbGUgKGhhdmUgPCBs
ZW4pCiAgICAgICAgICAgIHsKICAgICAgICAgICAgICAgIGludCBuOwogICAgICAgICAgICAgICAgdHJ5IHsgbiA9IG5zLlJlYWQo
Ym9keSwgaGF2ZSwgbGVuIC0gaGF2ZSk7IH0KICAgICAgICAgICAgICAgIGNhdGNoIHsgcmV0dXJuIG51bGw7IH0KICAgICAgICAg
ICAgICAgIGlmIChuIDw9IDApIHJldHVybiBudWxsOwogICAgICAgICAgICAgICAgaGF2ZSArPSBuOwogICAgICAgICAgICB9CiAg
ICAgICAgICAgIHJldHVybiBib2R5OwogICAgICAgIH0KCiAgICAgICAgc3RhdGljIGJvb2wgSXNTZWdtZW50KHN0cmluZyBzKQog
ICAgICAgIHsKICAgICAgICAgICAgaWYgKHMuTGVuZ3RoIDwgMSB8fCBzLkxlbmd0aCA+IDgwKSByZXR1cm4gZmFsc2U7CiAgICAg
ICAgICAgIGZvciAoaW50IGkgPSAwOyBpIDwgcy5MZW5ndGg7IGkrKykKICAgICAgICAgICAgewogICAgICAgICAgICAgICAgY2hh
ciBjID0gc1tpXTsKICAgICAgICAgICAgICAgIGJvb2wgb2sgPSAoYyA+PSAnYScgJiYgYyA8PSAneicpIHx8IChjID49ICdBJyAm
JiBjIDw9ICdaJykgfHwgKGMgPj0gJzAnICYmIGMgPD0gJzknKQogICAgICAgICAgICAgICAgICAgIHx8IGMgPT0gJ18nIHx8IGMg
PT0gJy4nIHx8IGMgPT0gJ0AnIHx8IGMgPT0gJy0nOwogICAgICAgICAgICAgICAgaWYgKCFvaykgcmV0dXJuIGZhbHNlOwogICAg
ICAgICAgICB9CiAgICAgICAgICAgIHJldHVybiB0cnVlOwogICAgICAgIH0KCiAgICAgICAgc3RhdGljIGJvb2wgTWFwUGF0aChz
dHJpbmcgbWV0aG9kLCBzdHJpbmcgcGF0aCwgb3V0IHN0cmluZyB1cCwgb3V0IGludCBzdGF0dXMsIG91dCBzdHJpbmcgY29kZSwg
b3V0IHN0cmluZyBtc2cpCiAgICAgICAgewogICAgICAgICAgICB1cCA9IG51bGw7CiAgICAgICAgICAgIHN0YXR1cyA9IDQwNDsK
ICAgICAgICAgICAgY29kZSA9ICJhc3RyYWxfcm91dGVfdW5rbm93biI7CiAgICAgICAgICAgIG1zZyA9ICJSb3RhIGRvIHByb3h5
IEFzdHJhbEh1YiBkZXNjb25oZWNpZGEuIjsKICAgICAgICAgICAgY29uc3Qgc3RyaW5nIHByZWZpeCA9ICIvYXBpL2FzdHJhbC8i
OwogICAgICAgICAgICBpZiAoIXBhdGguU3RhcnRzV2l0aChwcmVmaXgsIFN0cmluZ0NvbXBhcmlzb24uT3JkaW5hbCkpIHJldHVy
biBmYWxzZTsKICAgICAgICAgICAgc3RyaW5nIHJlc3QgPSBwYXRoLlN1YnN0cmluZyhwcmVmaXguTGVuZ3RoKTsKICAgICAgICAg
ICAgaWYgKHJlc3QuTGVuZ3RoID09IDAgfHwgcmVzdC5JbmRleE9mKCdcXCcpID49IDAgfHwgcmVzdC5JbmRleE9mKCIvLyIsIFN0
cmluZ0NvbXBhcmlzb24uT3JkaW5hbCkgPj0gMCkKICAgICAgICAgICAgewogICAgICAgICAgICAgICAgc3RhdHVzID0gNDAwOyBj
b2RlID0gImludmFsaWRfcmVxdWVzdCI7IG1zZyA9ICJDYW1pbmhvIGRvIHByb3h5IEFzdHJhbEh1YiBpbnZhbGlkby4iOwogICAg
ICAgICAgICAgICAgcmV0dXJuIGZhbHNlOwogICAgICAgICAgICB9CiAgICAgICAgICAgIHN0cmluZ1tdIHBhcnRzID0gcmVzdC5T
cGxpdCgnLycpOwogICAgICAgICAgICBmb3IgKGludCBpID0gMDsgaSA8IHBhcnRzLkxlbmd0aDsgaSsrKQogICAgICAgICAgICB7
CiAgICAgICAgICAgICAgICBpZiAocGFydHNbaV0uTGVuZ3RoID09IDAgfHwgcGFydHNbaV0gPT0gIi4iIHx8IHBhcnRzW2ldID09
ICIuLiIpCiAgICAgICAgICAgICAgICB7CiAgICAgICAgICAgICAgICAgICAgc3RhdHVzID0gNDAwOyBjb2RlID0gImludmFsaWRf
cmVxdWVzdCI7IG1zZyA9ICJDYW1pbmhvIGRvIHByb3h5IEFzdHJhbEh1YiBpbnZhbGlkby4iOwogICAgICAgICAgICAgICAgICAg
IHJldHVybiBmYWxzZTsKICAgICAgICAgICAgICAgIH0KICAgICAgICAgICAgfQogICAgICAgICAgICBzdHJpbmcgaGVhZCA9IHBh
cnRzWzBdOwogICAgICAgICAgICBpZiAoaGVhZCA9PSAiYWNjb3VudHMiKQogICAgICAgICAgICB7CiAgICAgICAgICAgICAgICBp
ZiAocGFydHMuTGVuZ3RoID09IDEpCiAgICAgICAgICAgICAgICB7CiAgICAgICAgICAgICAgICAgICAgaWYgKG1ldGhvZCA9PSAi
R0VUIiB8fCBtZXRob2QgPT0gIlBPU1QiKSB7IHVwID0gIi9hcGkvYWNjb3VudHMiOyByZXR1cm4gdHJ1ZTsgfQogICAgICAgICAg
ICAgICAgICAgIHN0YXR1cyA9IDQwNTsgY29kZSA9ICJtZXRob2Rfbm90X2FsbG93ZWQiOyBtc2cgPSAiTWV0b2RvIG5hbyBwZXJt
aXRpZG8gZW0gL2FwaS9hY2NvdW50cy4iOwogICAgICAgICAgICAgICAgICAgIHJldHVybiBmYWxzZTsKICAgICAgICAgICAgICAg
IH0KICAgICAgICAgICAgICAgIGlmICghSXNTZWdtZW50KHBhcnRzWzFdKSkKICAgICAgICAgICAgICAgIHsKICAgICAgICAgICAg
ICAgICAgICBzdGF0dXMgPSA0MDA7IGNvZGUgPSAiaW52YWxpZF9yZXF1ZXN0IjsgbXNnID0gIklEIGRlIGNvbnRhIGludmFsaWRv
LiI7CiAgICAgICAgICAgICAgICAgICAgcmV0dXJuIGZhbHNlOwogICAgICAgICAgICAgICAgfQogICAgICAgICAgICAgICAgc3Ry
aW5nIGlkID0gcGFydHNbMV07CiAgICAgICAgICAgICAgICBpZiAocGFydHMuTGVuZ3RoID09IDIpCiAgICAgICAgICAgICAgICB7
CiAgICAgICAgICAgICAgICAgICAgaWYgKG1ldGhvZCA9PSAiUEFUQ0giIHx8IG1ldGhvZCA9PSAiREVMRVRFIikgeyB1cCA9ICIv
YXBpL2FjY291bnRzLyIgKyBpZDsgcmV0dXJuIHRydWU7IH0KICAgICAgICAgICAgICAgICAgICBzdGF0dXMgPSA0MDU7IGNvZGUg
PSAibWV0aG9kX25vdF9hbGxvd2VkIjsgbXNnID0gIk1ldG9kbyBuYW8gcGVybWl0aWRvIGVtIC9hcGkvYWNjb3VudHMvOmlkLiI7
CiAgICAgICAgICAgICAgICAgICAgcmV0dXJuIGZhbHNlOwogICAgICAgICAgICAgICAgfQogICAgICAgICAgICAgICAgaWYgKHBh
cnRzLkxlbmd0aCA9PSAzICYmIChwYXJ0c1syXSA9PSAidGVzdCIgfHwgcGFydHNbMl0gPT0gInN1c3BlbmQiKSkKICAgICAgICAg
ICAgICAgIHsKICAgICAgICAgICAgICAgICAgICBpZiAobWV0aG9kID09ICJQT1NUIikgeyB1cCA9ICIvYXBpL2FjY291bnRzLyIg
KyBpZCArICIvIiArIHBhcnRzWzJdOyByZXR1cm4gdHJ1ZTsgfQogICAgICAgICAgICAgICAgICAgIHN0YXR1cyA9IDQwNTsgY29k
ZSA9ICJtZXRob2Rfbm90X2FsbG93ZWQiOyBtc2cgPSAiTWV0b2RvIG5hbyBwZXJtaXRpZG8gZW0gL2FwaS9hY2NvdW50cy86aWQv
IiArIHBhcnRzWzJdICsgIi4iOwogICAgICAgICAgICAgICAgICAgIHJldHVybiBmYWxzZTsKICAgICAgICAgICAgICAgIH0KICAg
ICAgICAgICAgICAgIHJldHVybiBmYWxzZTsKICAgICAgICAgICAgfQogICAgICAgICAgICBpZiAoaGVhZCA9PSAicHJvdmlkZXJz
IikKICAgICAgICAgICAgewogICAgICAgICAgICAgICAgaWYgKHBhcnRzLkxlbmd0aCA9PSAxKQogICAgICAgICAgICAgICAgewog
ICAgICAgICAgICAgICAgICAgIGlmIChtZXRob2QgPT0gIkdFVCIpIHsgdXAgPSAiL2FwaS9wcm92aWRlcnMiOyByZXR1cm4gdHJ1
ZTsgfQogICAgICAgICAgICAgICAgICAgIHN0YXR1cyA9IDQwNTsgY29kZSA9ICJtZXRob2Rfbm90X2FsbG93ZWQiOyBtc2cgPSAi
TWV0b2RvIG5hbyBwZXJtaXRpZG8gZW0gL2FwaS9wcm92aWRlcnMuIjsKICAgICAgICAgICAgICAgICAgICByZXR1cm4gZmFsc2U7
CiAgICAgICAgICAgICAgICB9CiAgICAgICAgICAgICAgICBpZiAocGFydHMuTGVuZ3RoID09IDIgJiYgQXJyYXkuSW5kZXhPZihQ
cm92aWRlcnMsIHBhcnRzWzFdKSA+PSAwKQogICAgICAgICAgICAgICAgewogICAgICAgICAgICAgICAgICAgIGlmIChtZXRob2Qg
PT0gIlBBVENIIikgeyB1cCA9ICIvYXBpL3Byb3ZpZGVycy8iICsgcGFydHNbMV07IHJldHVybiB0cnVlOyB9CiAgICAgICAgICAg
ICAgICAgICAgc3RhdHVzID0gNDA1OyBjb2RlID0gIm1ldGhvZF9ub3RfYWxsb3dlZCI7IG1zZyA9ICJNZXRvZG8gbmFvIHBlcm1p
dGlkbyBlbSAvYXBpL3Byb3ZpZGVycy86cHJvdmlkZXIuIjsKICAgICAgICAgICAgICAgICAgICByZXR1cm4gZmFsc2U7CiAgICAg
ICAgICAgICAgICB9CiAgICAgICAgICAgICAgICByZXR1cm4gZmFsc2U7CiAgICAgICAgICAgIH0KICAgICAgICAgICAgaWYgKGhl
YWQgPT0gImxvZ2luIiAmJiBwYXJ0cy5MZW5ndGggPT0gMyAmJiBwYXJ0c1sxXSA9PSAib3BlbmNvZGUiKQogICAgICAgICAgICB7
CiAgICAgICAgICAgICAgICBzdHJpbmcgYWN0aW9uID0gcGFydHNbMl07CiAgICAgICAgICAgICAgICBpZiAoYWN0aW9uID09ICJz
dGFydCIpIHsgaWYgKG1ldGhvZCA9PSAiUE9TVCIpIHsgdXAgPSAiL2FwaS9sb2dpbi9vcGVuY29kZS9zdGFydCI7IHJldHVybiB0
cnVlOyB9IH0KICAgICAgICAgICAgICAgIGVsc2UgaWYgKGFjdGlvbiA9PSAic3RhdGUiKSB7IGlmIChtZXRob2QgPT0gIkdFVCIp
IHsgdXAgPSAiL2FwaS9sb2dpbi9vcGVuY29kZS9zdGF0ZSI7IHJldHVybiB0cnVlOyB9IH0KICAgICAgICAgICAgICAgIGVsc2Ug
aWYgKGFjdGlvbiA9PSAiY2FuY2VsIikgeyBpZiAobWV0aG9kID09ICJQT1NUIikgeyB1cCA9ICIvYXBpL2xvZ2luL29wZW5jb2Rl
L2NhbmNlbCI7IHJldHVybiB0cnVlOyB9IH0KICAgICAgICAgICAgICAgIGVsc2UgcmV0dXJuIGZhbHNlOwogICAgICAgICAgICAg
ICAgc3RhdHVzID0gNDA1OyBjb2RlID0gIm1ldGhvZF9ub3RfYWxsb3dlZCI7IG1zZyA9ICJNZXRvZG8gbmFvIHBlcm1pdGlkbyBu
byBsb2dpbiBPcGVuQ29kZS4iOwogICAgICAgICAgICAgICAgcmV0dXJuIGZhbHNlOwogICAgICAgICAgICB9CiAgICAgICAgICAg
IHJldHVybiBmYWxzZTsKICAgICAgICB9CgogICAgICAgIHN0YXRpYyBib29sIElzSnNvbk9iamVjdChieXRlW10gcmF3KQogICAg
ICAgIHsKICAgICAgICAgICAgdHJ5CiAgICAgICAgICAgIHsKICAgICAgICAgICAgICAgIHN0cmluZyB0ZXh0ID0gRW5jb2Rpbmcu
VVRGOC5HZXRTdHJpbmcocmF3KTsKICAgICAgICAgICAgICAgIEphdmFTY3JpcHRTZXJpYWxpemVyIHNlciA9IG5ldyBKYXZhU2Ny
aXB0U2VyaWFsaXplcigpOwogICAgICAgICAgICAgICAgc2VyLk1heEpzb25MZW5ndGggPSBNYXhCb2R5OwogICAgICAgICAgICAg
ICAgb2JqZWN0IG9iaiA9IHNlci5EZXNlcmlhbGl6ZU9iamVjdCh0ZXh0KTsKICAgICAgICAgICAgICAgIHJldHVybiBvYmogaXMg
RGljdGlvbmFyeTxzdHJpbmcsIG9iamVjdD47CiAgICAgICAgICAgIH0KICAgICAgICAgICAgY2F0Y2gKICAgICAgICAgICAgewog
ICAgICAgICAgICAgICAgcmV0dXJuIGZhbHNlOwogICAgICAgICAgICB9CiAgICAgICAgfQoKICAgICAgICBzdGF0aWMgc3RyaW5n
IEVycm9ySnNvbihzdHJpbmcgbWVzc2FnZSwgc3RyaW5nIGNvZGUpCiAgICAgICAgewogICAgICAgICAgICBKYXZhU2NyaXB0U2Vy
aWFsaXplciBzZXIgPSBuZXcgSmF2YVNjcmlwdFNlcmlhbGl6ZXIoKTsKICAgICAgICAgICAgRGljdGlvbmFyeTxzdHJpbmcsIG9i
amVjdD4gb2JqID0gbmV3IERpY3Rpb25hcnk8c3RyaW5nLCBvYmplY3Q+KCk7CiAgICAgICAgICAgIG9ialsib2siXSA9IGZhbHNl
OwogICAgICAgICAgICBvYmpbImVycm9yIl0gPSBtZXNzYWdlOwogICAgICAgICAgICBvYmpbImNvZGUiXSA9IGNvZGU7CiAgICAg
ICAgICAgIHJldHVybiBzZXIuU2VyaWFsaXplKG9iaik7CiAgICAgICAgfQoKICAgICAgICBzdGF0aWMgdm9pZCBBcHBlbmRDb3Jz
KFN0cmluZ0J1aWxkZXIgc2IsIHN0cmluZyBvcmlnaW4pCiAgICAgICAgewogICAgICAgICAgICBpZiAoIXN0cmluZy5Jc051bGxP
ckVtcHR5KG9yaWdpbikpCiAgICAgICAgICAgIHsKICAgICAgICAgICAgICAgIHNiLkFwcGVuZCgiQWNjZXNzLUNvbnRyb2wtQWxs
b3ctT3JpZ2luOiAiKS5BcHBlbmQob3JpZ2luKS5BcHBlbmQoIlxyXG4iKTsKICAgICAgICAgICAgICAgIHNiLkFwcGVuZCgiVmFy
eTogT3JpZ2luXHJcbiIpOwogICAgICAgICAgICB9CiAgICAgICAgICAgIHNiLkFwcGVuZCgiQWNjZXNzLUNvbnRyb2wtQWxsb3ct
TWV0aG9kczogR0VULCBQT1NULCBQQVRDSCwgREVMRVRFLCBPUFRJT05TXHJcbiIpOwogICAgICAgICAgICBzYi5BcHBlbmQoIkFj
Y2Vzcy1Db250cm9sLUFsbG93LUhlYWRlcnM6IENvbnRlbnQtVHlwZSwgWC1PcGVuTmV4dXMsIFgtS29yZSwgWC1Lb3JlLVRva2Vu
XHJcbiIpOwogICAgICAgICAgICBzYi5BcHBlbmQoIkFjY2Vzcy1Db250cm9sLUV4cG9zZS1IZWFkZXJzOiBYLUtvcmUtQXN0cmFs
LVByb3h5XHJcbiIpOwogICAgICAgICAgICBzYi5BcHBlbmQoIlgtS29yZS1Bc3RyYWwtUHJveHk6IGxvY2FsXHJcbiIpOwogICAg
ICAgIH0KCiAgICAgICAgc3RhdGljIHZvaWQgU2VuZEpzb24oTmV0d29ya1N0cmVhbSBucywgaW50IHN0YXR1cywgc3RyaW5nIGpz
b24sIHN0cmluZyBvcmlnaW4pCiAgICAgICAgewogICAgICAgICAgICBieXRlW10gYm9keSA9IEVuY29kaW5nLlVURjguR2V0Qnl0
ZXMoanNvbik7CiAgICAgICAgICAgIFN0cmluZ0J1aWxkZXIgc2IgPSBuZXcgU3RyaW5nQnVpbGRlcigpOwogICAgICAgICAgICBz
Yi5BcHBlbmQoIkhUVFAvMS4xICIpLkFwcGVuZChzdGF0dXMuVG9TdHJpbmcoQ3VsdHVyZUluZm8uSW52YXJpYW50Q3VsdHVyZSkp
LkFwcGVuZCgnICcpLkFwcGVuZChSZWFzb24oc3RhdHVzKSkuQXBwZW5kKCJcclxuIik7CiAgICAgICAgICAgIHNiLkFwcGVuZCgi
Q29udGVudC1UeXBlOiBhcHBsaWNhdGlvbi9qc29uOyBjaGFyc2V0PXV0Zi04XHJcbiIpOwogICAgICAgICAgICBBcHBlbmRDb3Jz
KHNiLCBvcmlnaW4pOwogICAgICAgICAgICBzYi5BcHBlbmQoIkNhY2hlLUNvbnRyb2w6IG5vLXN0b3JlXHJcbiIpOwogICAgICAg
ICAgICBzYi5BcHBlbmQoIkNvbnRlbnQtTGVuZ3RoOiAiKS5BcHBlbmQoYm9keS5MZW5ndGguVG9TdHJpbmcoQ3VsdHVyZUluZm8u
SW52YXJpYW50Q3VsdHVyZSkpLkFwcGVuZCgiXHJcbiIpOwogICAgICAgICAgICBzYi5BcHBlbmQoIkNvbm5lY3Rpb246IGNsb3Nl
XHJcblxyXG4iKTsKICAgICAgICAgICAgYnl0ZVtdIGhlYWQgPSBFbmNvZGluZy5BU0NJSS5HZXRCeXRlcyhzYi5Ub1N0cmluZygp
KTsKICAgICAgICAgICAgdHJ5CiAgICAgICAgICAgIHsKICAgICAgICAgICAgICAgIG5zLldyaXRlKGhlYWQsIDAsIGhlYWQuTGVu
Z3RoKTsKICAgICAgICAgICAgICAgIGlmIChib2R5Lkxlbmd0aCA+IDApIG5zLldyaXRlKGJvZHksIDAsIGJvZHkuTGVuZ3RoKTsK
ICAgICAgICAgICAgICAgIG5zLkZsdXNoKCk7CiAgICAgICAgICAgIH0KICAgICAgICAgICAgY2F0Y2ggeyB9CiAgICAgICAgfQoK
ICAgICAgICBzdGF0aWMgdm9pZCBTZW5kUHJlZmxpZ2h0KE5ldHdvcmtTdHJlYW0gbnMsIHN0cmluZyBvcmlnaW4pCiAgICAgICAg
ewogICAgICAgICAgICBTdHJpbmdCdWlsZGVyIHNiID0gbmV3IFN0cmluZ0J1aWxkZXIoKTsKICAgICAgICAgICAgc2IuQXBwZW5k
KCJIVFRQLzEuMSAyMDQgTm8gQ29udGVudFxyXG4iKTsKICAgICAgICAgICAgQXBwZW5kQ29ycyhzYiwgb3JpZ2luKTsKICAgICAg
ICAgICAgc2IuQXBwZW5kKCJBY2Nlc3MtQ29udHJvbC1NYXgtQWdlOiA2MDBcclxuIik7CiAgICAgICAgICAgIHNiLkFwcGVuZCgi
Q2FjaGUtQ29udHJvbDogbm8tc3RvcmVcclxuIik7CiAgICAgICAgICAgIHNiLkFwcGVuZCgiQ29ubmVjdGlvbjogY2xvc2Vcclxu
XHJcbiIpOwogICAgICAgICAgICBieXRlW10gaGVhZCA9IEVuY29kaW5nLkFTQ0lJLkdldEJ5dGVzKHNiLlRvU3RyaW5nKCkpOwog
ICAgICAgICAgICB0cnkgeyBucy5Xcml0ZShoZWFkLCAwLCBoZWFkLkxlbmd0aCk7IG5zLkZsdXNoKCk7IH0gY2F0Y2ggeyB9CiAg
ICAgICAgfQoKICAgICAgICBzdGF0aWMgc3RyaW5nIFJlYXNvbihpbnQgc3RhdHVzKQogICAgICAgIHsKICAgICAgICAgICAgc3dp
dGNoIChzdGF0dXMpCiAgICAgICAgICAgIHsKICAgICAgICAgICAgICAgIGNhc2UgMjAwOiByZXR1cm4gIk9LIjsKICAgICAgICAg
ICAgICAgIGNhc2UgMjAxOiByZXR1cm4gIkNyZWF0ZWQiOwogICAgICAgICAgICAgICAgY2FzZSAyMDI6IHJldHVybiAiQWNjZXB0
ZWQiOwogICAgICAgICAgICAgICAgY2FzZSAyMDQ6IHJldHVybiAiTm8gQ29udGVudCI7CiAgICAgICAgICAgICAgICBjYXNlIDMw
NDogcmV0dXJuICJOb3QgTW9kaWZpZWQiOwogICAgICAgICAgICAgICAgY2FzZSA0MDA6IHJldHVybiAiQmFkIFJlcXVlc3QiOwog
ICAgICAgICAgICAgICAgY2FzZSA0MDE6IHJldHVybiAiVW5hdXRob3JpemVkIjsKICAgICAgICAgICAgICAgIGNhc2UgNDAzOiBy
ZXR1cm4gIkZvcmJpZGRlbiI7CiAgICAgICAgICAgICAgICBjYXNlIDQwNDogcmV0dXJuICJOb3QgRm91bmQiOwogICAgICAgICAg
ICAgICAgY2FzZSA0MDU6IHJldHVybiAiTWV0aG9kIE5vdCBBbGxvd2VkIjsKICAgICAgICAgICAgICAgIGNhc2UgNDA5OiByZXR1
cm4gIkNvbmZsaWN0IjsKICAgICAgICAgICAgICAgIGNhc2UgNDEzOiByZXR1cm4gIlBheWxvYWQgVG9vIExhcmdlIjsKICAgICAg
ICAgICAgICAgIGNhc2UgNDIyOiByZXR1cm4gIlVucHJvY2Vzc2FibGUgRW50aXR5IjsKICAgICAgICAgICAgICAgIGNhc2UgNDI5
OiByZXR1cm4gIlRvbyBNYW55IFJlcXVlc3RzIjsKICAgICAgICAgICAgICAgIGNhc2UgNTAwOiByZXR1cm4gIkludGVybmFsIFNl
cnZlciBFcnJvciI7CiAgICAgICAgICAgICAgICBjYXNlIDUwMjogcmV0dXJuICJCYWQgR2F0ZXdheSI7CiAgICAgICAgICAgICAg
ICBjYXNlIDUwMzogcmV0dXJuICJTZXJ2aWNlIFVuYXZhaWxhYmxlIjsKICAgICAgICAgICAgICAgIGNhc2UgNTA0OiByZXR1cm4g
IkdhdGV3YXkgVGltZW91dCI7CiAgICAgICAgICAgICAgICBkZWZhdWx0OiByZXR1cm4gIlN0YXR1cyI7CiAgICAgICAgICAgIH0K
ICAgICAgICB9CgogICAgICAgIHN0YXRpYyB2b2lkIEZvcndhcmQoTmV0d29ya1N0cmVhbSBjbGllbnRTdHJlYW0sIHN0cmluZyBt
ZXRob2QsIHN0cmluZyB1cHN0cmVhbVBhdGgsIGJ5dGVbXSBib2R5LCBzdHJpbmcgb3JpZ2luKQogICAgICAgIHsKICAgICAgICAg
ICAgc3RyaW5nIGFkbWluVG9rZW4gPSBFbnZpcm9ubWVudC5HZXRFbnZpcm9ubWVudFZhcmlhYmxlKCJBU1RSQUxfQURNSU5fVE9L
RU4iKTsKICAgICAgICAgICAgaW50IHRpbWVvdXRNcyA9IHVwc3RyZWFtUGF0aC5TdGFydHNXaXRoKCIvYXBpL2xvZ2luL29wZW5j
b2RlLyIsIFN0cmluZ0NvbXBhcmlzb24uT3JkaW5hbCkgPyBMb2dpblRpbWVvdXRNcyA6IFByb3h5VGltZW91dE1zOwogICAgICAg
ICAgICBUY3BDbGllbnQgdXAgPSBuZXcgVGNwQ2xpZW50KCk7CiAgICAgICAgICAgIHRyeQogICAgICAgICAgICB7CiAgICAgICAg
ICAgICAgICBJQXN5bmNSZXN1bHQgYXIgPSB1cC5CZWdpbkNvbm5lY3QoIjEyNy4wLjAuMSIsIHVwc3RyZWFtUG9ydCwgbnVsbCwg
bnVsbCk7CiAgICAgICAgICAgICAgICBpZiAoIWFyLkFzeW5jV2FpdEhhbmRsZS5XYWl0T25lKDMwMDAsIGZhbHNlKSkKICAgICAg
ICAgICAgICAgIHsKICAgICAgICAgICAgICAgICAgICBTZW5kSnNvbihjbGllbnRTdHJlYW0sIDUwMywgRXJyb3JKc29uKCJBc3Ry
YWxIdWIgb2ZmbGluZSBvdSBpbmFjZXNzaXZlbCBlbSAxMjcuMC4wLjE6IiArIHVwc3RyZWFtUG9ydCArICIuIiwgImFzdHJhbF9v
ZmZsaW5lIiksIG9yaWdpbik7CiAgICAgICAgICAgICAgICAgICAgcmV0dXJuOwogICAgICAgICAgICAgICAgfQogICAgICAgICAg
ICAgICAgdHJ5IHsgdXAuRW5kQ29ubmVjdChhcik7IH0KICAgICAgICAgICAgICAgIGNhdGNoIChFeGNlcHRpb24gZXgpCiAgICAg
ICAgICAgICAgICB7CiAgICAgICAgICAgICAgICAgICAgU2VuZEpzb24oY2xpZW50U3RyZWFtLCA1MDMsIEVycm9ySnNvbigiQXN0
cmFsSHViIG9mZmxpbmUgb3UgaW5hY2Vzc2l2ZWwgZW0gMTI3LjAuMC4xOiIgKyB1cHN0cmVhbVBvcnQgKyAiLiAiICsgZXguTWVz
c2FnZSwgImFzdHJhbF9vZmZsaW5lIiksIG9yaWdpbik7CiAgICAgICAgICAgICAgICAgICAgcmV0dXJuOwogICAgICAgICAgICAg
ICAgfQogICAgICAgICAgICAgICAgdXAuUmVjZWl2ZVRpbWVvdXQgPSB0aW1lb3V0TXM7CiAgICAgICAgICAgICAgICB1cC5TZW5k
VGltZW91dCA9IHRpbWVvdXRNczsKICAgICAgICAgICAgICAgIE5ldHdvcmtTdHJlYW0gdXMgPSB1cC5HZXRTdHJlYW0oKTsKCiAg
ICAgICAgICAgICAgICBTdHJpbmdCdWlsZGVyIHJlcSA9IG5ldyBTdHJpbmdCdWlsZGVyKCk7CiAgICAgICAgICAgICAgICByZXEu
QXBwZW5kKG1ldGhvZCkuQXBwZW5kKCcgJykuQXBwZW5kKHVwc3RyZWFtUGF0aCkuQXBwZW5kKCIgSFRUUC8xLjFcclxuIik7CiAg
ICAgICAgICAgICAgICByZXEuQXBwZW5kKCJIb3N0OiAxMjcuMC4wLjE6IikuQXBwZW5kKHVwc3RyZWFtUG9ydC5Ub1N0cmluZyhD
dWx0dXJlSW5mby5JbnZhcmlhbnRDdWx0dXJlKSkuQXBwZW5kKCJcclxuIik7CiAgICAgICAgICAgICAgICByZXEuQXBwZW5kKCJB
Y2NlcHQ6IGFwcGxpY2F0aW9uL2pzb25cclxuIik7CiAgICAgICAgICAgICAgICByZXEuQXBwZW5kKCJPcmlnaW46IGh0dHA6Ly8x
MjcuMC4wLjE6IikuQXBwZW5kKHVwc3RyZWFtUG9ydC5Ub1N0cmluZyhDdWx0dXJlSW5mby5JbnZhcmlhbnRDdWx0dXJlKSkuQXBw
ZW5kKCJcclxuIik7CiAgICAgICAgICAgICAgICByZXEuQXBwZW5kKCJVc2VyLUFnZW50OiBLb3JlLUFzdHJhbExvY2FsUHJveHkv
MVxyXG4iKTsKICAgICAgICAgICAgICAgIHJlcS5BcHBlbmQoIkNvbm5lY3Rpb246IGNsb3NlXHJcbiIpOwogICAgICAgICAgICAg
ICAgaWYgKCFzdHJpbmcuSXNOdWxsT3JFbXB0eShhZG1pblRva2VuKSkgcmVxLkFwcGVuZCgiQXV0aG9yaXphdGlvbjogQmVhcmVy
ICIpLkFwcGVuZChhZG1pblRva2VuKS5BcHBlbmQoIlxyXG4iKTsKICAgICAgICAgICAgICAgIGlmIChib2R5ICE9IG51bGwpCiAg
ICAgICAgICAgICAgICB7CiAgICAgICAgICAgICAgICAgICAgcmVxLkFwcGVuZCgiQ29udGVudC1UeXBlOiBhcHBsaWNhdGlvbi9q
c29uXHJcbiIpOwogICAgICAgICAgICAgICAgICAgIHJlcS5BcHBlbmQoIkNvbnRlbnQtTGVuZ3RoOiAiKS5BcHBlbmQoYm9keS5M
ZW5ndGguVG9TdHJpbmcoQ3VsdHVyZUluZm8uSW52YXJpYW50Q3VsdHVyZSkpLkFwcGVuZCgiXHJcbiIpOwogICAgICAgICAgICAg
ICAgfQogICAgICAgICAgICAgICAgcmVxLkFwcGVuZCgiXHJcbiIpOwogICAgICAgICAgICAgICAgYnl0ZVtdIHJlcUhlYWQgPSBF
bmNvZGluZy5BU0NJSS5HZXRCeXRlcyhyZXEuVG9TdHJpbmcoKSk7CiAgICAgICAgICAgICAgICB1cy5Xcml0ZShyZXFIZWFkLCAw
LCByZXFIZWFkLkxlbmd0aCk7CiAgICAgICAgICAgICAgICBpZiAoYm9keSAhPSBudWxsICYmIGJvZHkuTGVuZ3RoID4gMCkgdXMu
V3JpdGUoYm9keSwgMCwgYm9keS5MZW5ndGgpOwogICAgICAgICAgICAgICAgdXMuRmx1c2goKTsKCiAgICAgICAgICAgICAgICAv
LyBMZSBhIGNhYmVjYWxobyBkYSByZXNwb3N0YSBhdGUgXHJcblxyXG4uCiAgICAgICAgICAgICAgICBNZW1vcnlTdHJlYW0gcmVz
cEJ1ZiA9IG5ldyBNZW1vcnlTdHJlYW0oKTsKICAgICAgICAgICAgICAgIGJ5dGVbXSBidWYgPSBuZXcgYnl0ZVsxNjM4NF07CiAg
ICAgICAgICAgICAgICBpbnQgaGVhZEVuZCA9IC0xOwogICAgICAgICAgICAgICAgd2hpbGUgKGhlYWRFbmQgPCAwKQogICAgICAg
ICAgICAgICAgewogICAgICAgICAgICAgICAgICAgIGludCBuOwogICAgICAgICAgICAgICAgICAgIHRyeSB7IG4gPSB1cy5SZWFk
KGJ1ZiwgMCwgYnVmLkxlbmd0aCk7IH0KICAgICAgICAgICAgICAgICAgICBjYXRjaCAoSU9FeGNlcHRpb24gZXgpCiAgICAgICAg
ICAgICAgICAgICAgewogICAgICAgICAgICAgICAgICAgICAgICBTZW5kSnNvbihjbGllbnRTdHJlYW0sIDUwNCwgRXJyb3JKc29u
KCJBc3RyYWxIdWIgbmFvIHJlc3BvbmRldSBhIHRlbXBvIGVtIDEyNy4wLjAuMToiICsgdXBzdHJlYW1Qb3J0ICsgIi4gIiArIGV4
Lk1lc3NhZ2UsICJhc3RyYWxfdGltZW91dCIpLCBvcmlnaW4pOwogICAgICAgICAgICAgICAgICAgICAgICByZXR1cm47CiAgICAg
ICAgICAgICAgICAgICAgfQogICAgICAgICAgICAgICAgICAgIGlmIChuIDw9IDApIGJyZWFrOwogICAgICAgICAgICAgICAgICAg
IGlmIChyZXNwQnVmLkxlbmd0aCArIG4gPiA2NTUzNikKICAgICAgICAgICAgICAgICAgICB7CiAgICAgICAgICAgICAgICAgICAg
ICAgIFNlbmRKc29uKGNsaWVudFN0cmVhbSwgNTAyLCBFcnJvckpzb24oIlJlc3Bvc3RhIGludmFsaWRhIGRvIEFzdHJhbEh1Yi4i
LCAiYXN0cmFsX2JhZF9yZXNwb25zZSIpLCBvcmlnaW4pOwogICAgICAgICAgICAgICAgICAgICAgICByZXR1cm47CiAgICAgICAg
ICAgICAgICAgICAgfQogICAgICAgICAgICAgICAgICAgIHJlc3BCdWYuV3JpdGUoYnVmLCAwLCBuKTsKICAgICAgICAgICAgICAg
ICAgICBoZWFkRW5kID0gRmluZEhlYWRlckVuZChyZXNwQnVmLkdldEJ1ZmZlcigpLCAoaW50KXJlc3BCdWYuTGVuZ3RoKTsKICAg
ICAgICAgICAgICAgIH0KICAgICAgICAgICAgICAgIGlmIChoZWFkRW5kIDwgMCkKICAgICAgICAgICAgICAgIHsKICAgICAgICAg
ICAgICAgICAgICBTZW5kSnNvbihjbGllbnRTdHJlYW0sIDUwMiwgRXJyb3JKc29uKCJSZXNwb3N0YSBpbnZhbGlkYSBkbyBBc3Ry
YWxIdWIuIiwgImFzdHJhbF9iYWRfcmVzcG9uc2UiKSwgb3JpZ2luKTsKICAgICAgICAgICAgICAgICAgICByZXR1cm47CiAgICAg
ICAgICAgICAgICB9CgogICAgICAgICAgICAgICAgYnl0ZVtdIHBhcnRpYWwgPSByZXNwQnVmLlRvQXJyYXkoKTsKICAgICAgICAg
ICAgICAgIHN0cmluZyByZXNwSGVhZCA9IEVuY29kaW5nLkFTQ0lJLkdldFN0cmluZyhwYXJ0aWFsLCAwLCBoZWFkRW5kKTsKICAg
ICAgICAgICAgICAgIHN0cmluZ1tdIGhsID0gcmVzcEhlYWQuU3BsaXQobmV3IHN0cmluZ1tdIHsgIlxyXG4iIH0sIFN0cmluZ1Nw
bGl0T3B0aW9ucy5Ob25lKTsKICAgICAgICAgICAgICAgIGludCBzdGF0dXMgPSA1MDI7CiAgICAgICAgICAgICAgICBzdHJpbmcg
c3RhdHVzVGV4dCA9ICJCYWQgR2F0ZXdheSI7CiAgICAgICAgICAgICAgICBpZiAoaGwuTGVuZ3RoID4gMCkKICAgICAgICAgICAg
ICAgIHsKICAgICAgICAgICAgICAgICAgICBzdHJpbmdbXSBzbCA9IGhsWzBdLlNwbGl0KCcgJyk7CiAgICAgICAgICAgICAgICAg
ICAgaWYgKHNsLkxlbmd0aCA+PSAyKSBpbnQuVHJ5UGFyc2Uoc2xbMV0sIE51bWJlclN0eWxlcy5Ob25lLCBDdWx0dXJlSW5mby5J
bnZhcmlhbnRDdWx0dXJlLCBvdXQgc3RhdHVzKTsKICAgICAgICAgICAgICAgICAgICBpZiAoc2wuTGVuZ3RoID49IDMpIHN0YXR1
c1RleHQgPSBzdHJpbmcuSm9pbigiICIsIHNsLCAyLCBzbC5MZW5ndGggLSAyKTsKICAgICAgICAgICAgICAgIH0KICAgICAgICAg
ICAgICAgIHN0cmluZyBjdHlwZSA9ICJhcHBsaWNhdGlvbi9qc29uOyBjaGFyc2V0PXV0Zi04IjsKICAgICAgICAgICAgICAgIGxv
bmcgcmVzcENvbnRlbnRMZW5ndGggPSAtMTsKICAgICAgICAgICAgICAgIGJvb2wgY2h1bmtlZCA9IGZhbHNlOwogICAgICAgICAg
ICAgICAgZm9yIChpbnQgaSA9IDE7IGkgPCBobC5MZW5ndGg7IGkrKykKICAgICAgICAgICAgICAgIHsKICAgICAgICAgICAgICAg
ICAgICBpbnQgYyA9IGhsW2ldLkluZGV4T2YoJzonKTsKICAgICAgICAgICAgICAgICAgICBpZiAoYyA8PSAwKSBjb250aW51ZTsK
ICAgICAgICAgICAgICAgICAgICBzdHJpbmcgaG4gPSBobFtpXS5TdWJzdHJpbmcoMCwgYykuVHJpbSgpLlRvTG93ZXJJbnZhcmlh
bnQoKTsKICAgICAgICAgICAgICAgICAgICBzdHJpbmcgaHYgPSBobFtpXS5TdWJzdHJpbmcoYyArIDEpLlRyaW0oKTsKICAgICAg
ICAgICAgICAgICAgICBpZiAoaG4gPT0gImNvbnRlbnQtdHlwZSIgJiYgaHYuTGVuZ3RoID4gMCkKICAgICAgICAgICAgICAgICAg
ICB7CiAgICAgICAgICAgICAgICAgICAgICAgIGN0eXBlID0gaHYuVG9Mb3dlckludmFyaWFudCgpLlN0YXJ0c1dpdGgoImFwcGxp
Y2F0aW9uL2pzb24iKSA/IGh2IDogImFwcGxpY2F0aW9uL2pzb247IGNoYXJzZXQ9dXRmLTgiOwogICAgICAgICAgICAgICAgICAg
IH0KICAgICAgICAgICAgICAgICAgICBlbHNlIGlmIChobiA9PSAiY29udGVudC1sZW5ndGgiKQogICAgICAgICAgICAgICAgICAg
IHsKICAgICAgICAgICAgICAgICAgICAgICAgbG9uZyBwYXJzZWQ7CiAgICAgICAgICAgICAgICAgICAgICAgIGlmIChsb25nLlRy
eVBhcnNlKGh2LCBOdW1iZXJTdHlsZXMuTm9uZSwgQ3VsdHVyZUluZm8uSW52YXJpYW50Q3VsdHVyZSwgb3V0IHBhcnNlZCkgJiYg
cGFyc2VkID49IDApIHJlc3BDb250ZW50TGVuZ3RoID0gcGFyc2VkOwogICAgICAgICAgICAgICAgICAgIH0KICAgICAgICAgICAg
ICAgICAgICBlbHNlIGlmIChobiA9PSAidHJhbnNmZXItZW5jb2RpbmciICYmIGh2LlRvTG93ZXJJbnZhcmlhbnQoKS5JbmRleE9m
KCJjaHVua2VkIiwgU3RyaW5nQ29tcGFyaXNvbi5PcmRpbmFsKSA+PSAwKQogICAgICAgICAgICAgICAgICAgIHsKICAgICAgICAg
ICAgICAgICAgICAgICAgY2h1bmtlZCA9IHRydWU7CiAgICAgICAgICAgICAgICAgICAgfQogICAgICAgICAgICAgICAgfQogICAg
ICAgICAgICAgICAgaWYgKHN0YXR1cyA9PSAyMDQgfHwgc3RhdHVzID09IDMwNCkgcmVzcENvbnRlbnRMZW5ndGggPSAwOwogICAg
ICAgICAgICAgICAgaWYgKHJlc3BDb250ZW50TGVuZ3RoID4gTWF4UmVzcG9uc2UpCiAgICAgICAgICAgICAgICB7CiAgICAgICAg
ICAgICAgICAgICAgU2VuZEpzb24oY2xpZW50U3RyZWFtLCA1MDIsIEVycm9ySnNvbigiUmVzcG9zdGEgZG8gQXN0cmFsSHViIGdy
YW5kZSBkZW1haXMuIiwgImFzdHJhbF9yZXNwb25zZV90b29fbGFyZ2UiKSwgb3JpZ2luKTsKICAgICAgICAgICAgICAgICAgICBy
ZXR1cm47CiAgICAgICAgICAgICAgICB9CiAgICAgICAgICAgICAgICBpZiAoY2h1bmtlZCkKICAgICAgICAgICAgICAgIHsKICAg
ICAgICAgICAgICAgICAgICAvLyBSZXBhc3NhIG8gY29ycG8gY2h1bmtlZCBjcnU7IGxlIGF0ZSBvIHVwc3RyZWFtIGZlY2hhci4K
ICAgICAgICAgICAgICAgICAgICB3aGlsZSAodHJ1ZSkKICAgICAgICAgICAgICAgICAgICB7CiAgICAgICAgICAgICAgICAgICAg
ICAgIGludCBuOwogICAgICAgICAgICAgICAgICAgICAgICB0cnkgeyBuID0gdXMuUmVhZChidWYsIDAsIGJ1Zi5MZW5ndGgpOyB9
CiAgICAgICAgICAgICAgICAgICAgICAgIGNhdGNoIChJT0V4Y2VwdGlvbikKICAgICAgICAgICAgICAgICAgICAgICAgewogICAg
ICAgICAgICAgICAgICAgICAgICAgICAgYnJlYWs7CiAgICAgICAgICAgICAgICAgICAgICAgIH0KICAgICAgICAgICAgICAgICAg
ICAgICAgaWYgKG4gPD0gMCkgYnJlYWs7CiAgICAgICAgICAgICAgICAgICAgICAgIGlmIChyZXNwQnVmLkxlbmd0aCArIG4gPiBN
YXhSZXNwb25zZSArIDY1NTM2KQogICAgICAgICAgICAgICAgICAgICAgICB7CiAgICAgICAgICAgICAgICAgICAgICAgICAgICBT
ZW5kSnNvbihjbGllbnRTdHJlYW0sIDUwMiwgRXJyb3JKc29uKCJSZXNwb3N0YSBkbyBBc3RyYWxIdWIgZ3JhbmRlIGRlbWFpcy4i
LCAiYXN0cmFsX3Jlc3BvbnNlX3Rvb19sYXJnZSIpLCBvcmlnaW4pOwogICAgICAgICAgICAgICAgICAgICAgICAgICAgcmV0dXJu
OwogICAgICAgICAgICAgICAgICAgICAgICB9CiAgICAgICAgICAgICAgICAgICAgICAgIHJlc3BCdWYuV3JpdGUoYnVmLCAwLCBu
KTsKICAgICAgICAgICAgICAgICAgICB9CiAgICAgICAgICAgICAgICB9CiAgICAgICAgICAgICAgICBlbHNlIGlmIChyZXNwQ29u
dGVudExlbmd0aCA+PSAwKQogICAgICAgICAgICAgICAgewogICAgICAgICAgICAgICAgICAgIHdoaWxlIChyZXNwQnVmLkxlbmd0
aCAtIChoZWFkRW5kICsgNCkgPCByZXNwQ29udGVudExlbmd0aCkKICAgICAgICAgICAgICAgICAgICB7CiAgICAgICAgICAgICAg
ICAgICAgICAgIGludCBuOwogICAgICAgICAgICAgICAgICAgICAgICB0cnkgeyBuID0gdXMuUmVhZChidWYsIDAsIGJ1Zi5MZW5n
dGgpOyB9CiAgICAgICAgICAgICAgICAgICAgICAgIGNhdGNoIChJT0V4Y2VwdGlvbiBleCkKICAgICAgICAgICAgICAgICAgICAg
ICAgewogICAgICAgICAgICAgICAgICAgICAgICAgICAgU2VuZEpzb24oY2xpZW50U3RyZWFtLCA1MDQsIEVycm9ySnNvbigiQXN0
cmFsSHViIG5hbyByZXNwb25kZXUgYSB0ZW1wbyBlbSAxMjcuMC4wLjE6IiArIHVwc3RyZWFtUG9ydCArICIuICIgKyBleC5NZXNz
YWdlLCAiYXN0cmFsX3RpbWVvdXQiKSwgb3JpZ2luKTsKICAgICAgICAgICAgICAgICAgICAgICAgICAgIHJldHVybjsKICAgICAg
ICAgICAgICAgICAgICAgICAgfQogICAgICAgICAgICAgICAgICAgICAgICBpZiAobiA8PSAwKSBicmVhazsKICAgICAgICAgICAg
ICAgICAgICAgICAgaWYgKHJlc3BCdWYuTGVuZ3RoIC0gKGhlYWRFbmQgKyA0KSArIG4gPiByZXNwQ29udGVudExlbmd0aCArIDY1
NTM2KQogICAgICAgICAgICAgICAgICAgICAgICB7CiAgICAgICAgICAgICAgICAgICAgICAgICAgICBTZW5kSnNvbihjbGllbnRT
dHJlYW0sIDUwMiwgRXJyb3JKc29uKCJSZXNwb3N0YSBpbnZhbGlkYSBkbyBBc3RyYWxIdWIuIiwgImFzdHJhbF9iYWRfcmVzcG9u
c2UiKSwgb3JpZ2luKTsKICAgICAgICAgICAgICAgICAgICAgICAgICAgIHJldHVybjsKICAgICAgICAgICAgICAgICAgICAgICAg
fQogICAgICAgICAgICAgICAgICAgICAgICByZXNwQnVmLldyaXRlKGJ1ZiwgMCwgbik7CiAgICAgICAgICAgICAgICAgICAgfQog
ICAgICAgICAgICAgICAgfQogICAgICAgICAgICAgICAgZWxzZQogICAgICAgICAgICAgICAgewogICAgICAgICAgICAgICAgICAg
IC8vIFNlbSBDb250ZW50LUxlbmd0aDogbGUgYXRlIG8gdXBzdHJlYW0gZmVjaGFyLgogICAgICAgICAgICAgICAgICAgIHdoaWxl
ICh0cnVlKQogICAgICAgICAgICAgICAgICAgIHsKICAgICAgICAgICAgICAgICAgICAgICAgaW50IG47CiAgICAgICAgICAgICAg
ICAgICAgICAgIHRyeSB7IG4gPSB1cy5SZWFkKGJ1ZiwgMCwgYnVmLkxlbmd0aCk7IH0KICAgICAgICAgICAgICAgICAgICAgICAg
Y2F0Y2ggKElPRXhjZXB0aW9uKQogICAgICAgICAgICAgICAgICAgICAgICB7CiAgICAgICAgICAgICAgICAgICAgICAgICAgICBi
cmVhazsKICAgICAgICAgICAgICAgICAgICAgICAgfQogICAgICAgICAgICAgICAgICAgICAgICBpZiAobiA8PSAwKSBicmVhazsK
ICAgICAgICAgICAgICAgICAgICAgICAgaWYgKHJlc3BCdWYuTGVuZ3RoICsgbiA+IE1heFJlc3BvbnNlICsgNjU1MzYpCiAgICAg
ICAgICAgICAgICAgICAgICAgIHsKICAgICAgICAgICAgICAgICAgICAgICAgICAgIFNlbmRKc29uKGNsaWVudFN0cmVhbSwgNTAy
LCBFcnJvckpzb24oIlJlc3Bvc3RhIGRvIEFzdHJhbEh1YiBncmFuZGUgZGVtYWlzLiIsICJhc3RyYWxfcmVzcG9uc2VfdG9vX2xh
cmdlIiksIG9yaWdpbik7CiAgICAgICAgICAgICAgICAgICAgICAgICAgICByZXR1cm47CiAgICAgICAgICAgICAgICAgICAgICAg
IH0KICAgICAgICAgICAgICAgICAgICAgICAgcmVzcEJ1Zi5Xcml0ZShidWYsIDAsIG4pOwogICAgICAgICAgICAgICAgICAgIH0K
ICAgICAgICAgICAgICAgIH0KCiAgICAgICAgICAgICAgICBieXRlW10gZnVsbCA9IHJlc3BCdWYuVG9BcnJheSgpOwogICAgICAg
ICAgICAgICAgaW50IGJvZHlTdGFydCA9IGhlYWRFbmQgKyA0OwogICAgICAgICAgICAgICAgaW50IGF2YWlsYWJsZSA9IGZ1bGwu
TGVuZ3RoIC0gYm9keVN0YXJ0OwogICAgICAgICAgICAgICAgaW50IGJvZHlMZW4gPSBhdmFpbGFibGU7CiAgICAgICAgICAgICAg
ICBpZiAocmVzcENvbnRlbnRMZW5ndGggPj0gMCAmJiBib2R5TGVuID4gcmVzcENvbnRlbnRMZW5ndGgpIGJvZHlMZW4gPSAoaW50
KXJlc3BDb250ZW50TGVuZ3RoOwogICAgICAgICAgICAgICAgaWYgKGJvZHlMZW4gPCAwKSBib2R5TGVuID0gMDsKICAgICAgICAg
ICAgICAgIGlmIChib2R5TGVuID4gTWF4UmVzcG9uc2UpCiAgICAgICAgICAgICAgICB7CiAgICAgICAgICAgICAgICAgICAgU2Vu
ZEpzb24oY2xpZW50U3RyZWFtLCA1MDIsIEVycm9ySnNvbigiUmVzcG9zdGEgZG8gQXN0cmFsSHViIGdyYW5kZSBkZW1haXMuIiwg
ImFzdHJhbF9yZXNwb25zZV90b29fbGFyZ2UiKSwgb3JpZ2luKTsKICAgICAgICAgICAgICAgICAgICByZXR1cm47CiAgICAgICAg
ICAgICAgICB9CgogICAgICAgICAgICAgICAgU3RyaW5nQnVpbGRlciBvdXRIID0gbmV3IFN0cmluZ0J1aWxkZXIoKTsKICAgICAg
ICAgICAgICAgIG91dEguQXBwZW5kKCJIVFRQLzEuMSAiKS5BcHBlbmQoc3RhdHVzLlRvU3RyaW5nKEN1bHR1cmVJbmZvLkludmFy
aWFudEN1bHR1cmUpKS5BcHBlbmQoJyAnKS5BcHBlbmQoc3RhdHVzVGV4dCkuQXBwZW5kKCJcclxuIik7CiAgICAgICAgICAgICAg
ICBvdXRILkFwcGVuZCgiQ29udGVudC1UeXBlOiAiKS5BcHBlbmQoY3R5cGUpLkFwcGVuZCgiXHJcbiIpOwogICAgICAgICAgICAg
ICAgQXBwZW5kQ29ycyhvdXRILCBvcmlnaW4pOwogICAgICAgICAgICAgICAgb3V0SC5BcHBlbmQoIkNhY2hlLUNvbnRyb2w6IG5v
LXN0b3JlXHJcbiIpOwogICAgICAgICAgICAgICAgaWYgKGNodW5rZWQpIG91dEguQXBwZW5kKCJUcmFuc2Zlci1FbmNvZGluZzog
Y2h1bmtlZFxyXG4iKTsKICAgICAgICAgICAgICAgIGVsc2UgaWYgKHN0YXR1cyAhPSAyMDQgJiYgc3RhdHVzICE9IDMwNCkgb3V0
SC5BcHBlbmQoIkNvbnRlbnQtTGVuZ3RoOiAiKS5BcHBlbmQoYm9keUxlbi5Ub1N0cmluZyhDdWx0dXJlSW5mby5JbnZhcmlhbnRD
dWx0dXJlKSkuQXBwZW5kKCJcclxuIik7CiAgICAgICAgICAgICAgICBvdXRILkFwcGVuZCgiQ29ubmVjdGlvbjogY2xvc2Vcclxu
XHJcbiIpOwogICAgICAgICAgICAgICAgYnl0ZVtdIG91dEhlYWQgPSBFbmNvZGluZy5BU0NJSS5HZXRCeXRlcyhvdXRILlRvU3Ry
aW5nKCkpOwogICAgICAgICAgICAgICAgdHJ5CiAgICAgICAgICAgICAgICB7CiAgICAgICAgICAgICAgICAgICAgY2xpZW50U3Ry
ZWFtLldyaXRlKG91dEhlYWQsIDAsIG91dEhlYWQuTGVuZ3RoKTsKICAgICAgICAgICAgICAgICAgICBpZiAoYm9keUxlbiA+IDAg
JiYgc3RhdHVzICE9IDIwNCAmJiBzdGF0dXMgIT0gMzA0KQogICAgICAgICAgICAgICAgICAgIHsKICAgICAgICAgICAgICAgICAg
ICAgICAgY2xpZW50U3RyZWFtLldyaXRlKGZ1bGwsIGJvZHlTdGFydCwgYm9keUxlbik7CiAgICAgICAgICAgICAgICAgICAgfQog
ICAgICAgICAgICAgICAgICAgIGNsaWVudFN0cmVhbS5GbHVzaCgpOwogICAgICAgICAgICAgICAgfQogICAgICAgICAgICAgICAg
Y2F0Y2ggeyB9CiAgICAgICAgICAgIH0KICAgICAgICAgICAgY2F0Y2ggKEV4Y2VwdGlvbiBleCkKICAgICAgICAgICAgewogICAg
ICAgICAgICAgICAgdHJ5IHsgU2VuZEpzb24oY2xpZW50U3RyZWFtLCA1MDMsIEVycm9ySnNvbigiQXN0cmFsSHViIG9mZmxpbmUg
b3UgaW5hY2Vzc2l2ZWwgZW0gMTI3LjAuMC4xOiIgKyB1cHN0cmVhbVBvcnQgKyAiLiAiICsgZXguTWVzc2FnZSwgImFzdHJhbF9v
ZmZsaW5lIiksIG9yaWdpbik7IH0KICAgICAgICAgICAgICAgIGNhdGNoIHsgfQogICAgICAgICAgICB9CiAgICAgICAgICAgIGZp
bmFsbHkKICAgICAgICAgICAgewogICAgICAgICAgICAgICAgdHJ5IHsgdXAuQ2xvc2UoKTsgfSBjYXRjaCB7IH0KICAgICAgICAg
ICAgfQogICAgICAgIH0KCiAgICAgICAgc3RhdGljIGludCBGaW5kSGVhZGVyRW5kKGJ5dGVbXSBkYXRhLCBpbnQgbGVuZ3RoKQog
ICAgICAgIHsKICAgICAgICAgICAgZm9yIChpbnQgaSA9IDA7IGkgKyAzIDwgbGVuZ3RoOyBpKyspCiAgICAgICAgICAgIHsKICAg
ICAgICAgICAgICAgIGlmIChkYXRhW2ldID09IDEzICYmIGRhdGFbaSArIDFdID09IDEwICYmIGRhdGFbaSArIDJdID09IDEzICYm
IGRhdGFbaSArIDNdID09IDEwKSByZXR1cm4gaTsKICAgICAgICAgICAgfQogICAgICAgICAgICByZXR1cm4gLTE7CiAgICAgICAg
fQogICAgfQp9CidACgpBZGQtVHlwZSAtVHlwZURlZmluaXRpb24gJHNvdXJjZSAtUmVmZXJlbmNlZEFzc2VtYmxpZXMgJ1N5c3Rl
bS5XZWIuRXh0ZW5zaW9ucycgLUxhbmd1YWdlIENTaGFycApbQXN0cmFsTG9jYWxQcm94eS5TZXJ2ZXJdOjpSdW4oJHBvcnQsICR1
cHN0cmVhbSwgJGxvZ1BhdGgsICRkZWJ1ZykK
`,
    "astral-watcher.ps1": `
IyBhc3RyYWwtd2F0Y2hlci5wczEgKG1vZGVsb3MgaW5kaXZpZHVhaXMgKyBjb21ib3MpCiMgRmljYSBlbSBsb29wIGVtIGJhY2tn
cm91bmQgZSBhdHVhbGl6YSBvIG9wZW5jb2RlLmpzb24gYXV0b21hdGljYW1lbnRlCiMgcXVhbmRvIG8gQXN0cmFsSHViIGdhbmhh
L3BlcmRlIG1vZGVsb3Mgb3UgY29tYm9zLgojCiMgSW5zdGFsYSBjb20gaW5zdGFsbC13YXRjaGVyLmJhdDsgcm9kYSBlc2NvbmRp
ZG8gdmlhIFN0YXJ0dXAgZG8gV2luZG93cy4KCiRFcnJvckFjdGlvblByZWZlcmVuY2UgPSAnQ29udGludWUnCgojIC0tLS0gc2lu
Z2xlLWluc3RhbmNlIGd1YXJkIC0tLS0KJG11dGV4ID0gTmV3LU9iamVjdCBTeXN0ZW0uVGhyZWFkaW5nLk11dGV4KCRmYWxzZSwg
J0dsb2JhbFxBc3RyYWxIdWJXYXRjaGVyJykKaWYgKC1ub3QgJG11dGV4LldhaXRPbmUoMCkpIHsKICAgICMgT3V0cm8gd2F0Y2hl
ciBqYSBlc3RhIHJvZGFuZG8KICAgIGV4aXQgMAp9CgojIC0tLS0gY29uZmlnIC0tLS0KJGFzdHJhbCAgICAgICA9ICdodHRwOi8v
MTI3LjAuMC4xOjQzMTknCmlmICgkZW52OkFTVFJBTF9IVUJfVVJMKSB7ICRhc3RyYWwgPSAkZW52OkFTVFJBTF9IVUJfVVJMLlRy
aW1FbmQoJy8nKSB9CiRjZmdQYXRoICAgICAgPSBKb2luLVBhdGggJEhPTUUgJy5jb25maWdcb3BlbmNvZGVcb3BlbmNvZGUuanNv
bicKJGxvZ1BhdGggICAgICA9IEpvaW4tUGF0aCAkSE9NRSAnLmNvbmZpZ1xvcGVuY29kZVxhc3RyYWwtd2F0Y2hlci5sb2cnCiRw
b2xsU2Vjb25kcyAgPSAyMAokbG9nTWF4TGluZXMgID0gNTAwCiRsb2dLZWVwTGluZXMgPSAzMDAKCiMgLS0tLSBoZWxwZXJzIC0t
LS0KZnVuY3Rpb24gV3JpdGUtTG9nKCRtc2cpIHsKICAgIHRyeSB7CiAgICAgICAgJGxpbmUgPSAnW3swfV0gezF9JyAtZiAoR2V0
LURhdGUgLUZvcm1hdCAneXl5eS1NTS1kZCBISDptbTpzcycpLCAkbXNnCiAgICAgICAgQWRkLUNvbnRlbnQgLVBhdGggJGxvZ1Bh
dGggLVZhbHVlICRsaW5lIC1FbmNvZGluZyBVVEY4IC1FcnJvckFjdGlvbiBTaWxlbnRseUNvbnRpbnVlCiAgICAgICAgIyBSb3Rh
Y2FvOiBzZSBwYXNzb3UgZG8gbWF4LCBtYW50ZW0gc28gYXMgdWx0aW1hcyBOIGxpbmhhcwogICAgICAgIGlmICgoVGVzdC1QYXRo
ICRsb2dQYXRoKSAtYW5kICgoR2V0LUl0ZW0gJGxvZ1BhdGgpLkxlbmd0aCAtZ3QgMjAwMDAwKSkgewogICAgICAgICAgICAkYWxs
ID0gR2V0LUNvbnRlbnQgJGxvZ1BhdGggLUVycm9yQWN0aW9uIFNpbGVudGx5Q29udGludWUKICAgICAgICAgICAgaWYgKCRhbGwu
Q291bnQgLWd0ICRsb2dNYXhMaW5lcykgewogICAgICAgICAgICAgICAgJGtlcHQgPSAkYWxsIHwgU2VsZWN0LU9iamVjdCAtTGFz
dCAkbG9nS2VlcExpbmVzCiAgICAgICAgICAgICAgICBTZXQtQ29udGVudCAtUGF0aCAkbG9nUGF0aCAtVmFsdWUgJGtlcHQgLUVu
Y29kaW5nIFVURjgKICAgICAgICAgICAgfQogICAgICAgIH0KICAgIH0gY2F0Y2gge30KfQoKZnVuY3Rpb24gQ29udmVydFRvLU9y
ZGVyZWRIYXNodGFibGUoJG8pIHsKICAgIGlmICgkbnVsbCAtZXEgJG8pIHsgcmV0dXJuICRudWxsIH0KICAgIGlmICgkbyAtaXMg
W1N5c3RlbS5Db2xsZWN0aW9ucy5JRGljdGlvbmFyeV0pIHsKICAgICAgICAkaCA9IFtvcmRlcmVkXUB7fQogICAgICAgIGZvcmVh
Y2ggKCRrIGluICRvLktleXMpIHsgJGhbW3N0cmluZ10ka10gPSBDb252ZXJ0VG8tT3JkZXJlZEhhc2h0YWJsZSAkb1ska10gfQog
ICAgICAgIHJldHVybiAkaAogICAgfQogICAgaWYgKCRvIC1pcyBbU3lzdGVtLk1hbmFnZW1lbnQuQXV0b21hdGlvbi5QU0N1c3Rv
bU9iamVjdF0pIHsKICAgICAgICAkaCA9IFtvcmRlcmVkXUB7fQogICAgICAgIGZvcmVhY2ggKCRwIGluICRvLlBTT2JqZWN0LlBy
b3BlcnRpZXMpIHsgJGhbJHAuTmFtZV0gPSBDb252ZXJ0VG8tT3JkZXJlZEhhc2h0YWJsZSAkcC5WYWx1ZSB9CiAgICAgICAgcmV0
dXJuICRoCiAgICB9CiAgICBpZiAoJG8gLWlzIFtTeXN0ZW0uQ29sbGVjdGlvbnMuSUVudW1lcmFibGVdIC1hbmQgLW5vdCAoJG8g
LWlzIFtzdHJpbmddKSkgewogICAgICAgICRsaXN0ID0gQCgpCiAgICAgICAgZm9yZWFjaCAoJGkgaW4gJG8pIHsgJGxpc3QgKz0g
LCAoQ29udmVydFRvLU9yZGVyZWRIYXNodGFibGUgJGkpIH0KICAgICAgICByZXR1cm4gJGxpc3QKICAgIH0KICAgIHJldHVybiAk
bwp9CgpmdW5jdGlvbiBHZXQtUmF3TW9kZWxzIHsKICAgIHRyeSB7CiAgICAgICAgJHIgPSBJbnZva2UtV2ViUmVxdWVzdCAtVXJp
ICgiJGFzdHJhbC92MS9tb2RlbHMiKSAtVGltZW91dFNlYyA1IC1Vc2VCYXNpY1BhcnNpbmcKICAgICAgICByZXR1cm4gJHIuQ29u
dGVudAogICAgfSBjYXRjaCB7CiAgICAgICAgcmV0dXJuICRudWxsCiAgICB9Cn0KCmZ1bmN0aW9uIEdldC1SYXdDb21ib3Mgewog
ICAgIyBPIEFzdHJhbEh1YiByZXNwb25kZSBvcyBkb2lzIGNhbWluaG9zOyAvY29tYm9zL3YxL21vZGVscyBzZWd1ZSBvIHBhZHJh
byBPcGVuQUkuCiAgICBmb3JlYWNoICgkZXAgaW4gQCgiJGFzdHJhbC9jb21ib3MvdjEvbW9kZWxzIiwgIiRhc3RyYWwvY29tYm9z
L3YxIikpIHsKICAgICAgICB0cnkgewogICAgICAgICAgICAkciA9IEludm9rZS1XZWJSZXF1ZXN0IC1VcmkgJGVwIC1UaW1lb3V0
U2VjIDUgLVVzZUJhc2ljUGFyc2luZwogICAgICAgICAgICBpZiAoJHIuQ29udGVudCkgeyByZXR1cm4gJHIuQ29udGVudCB9CiAg
ICAgICAgfSBjYXRjaCB7fQogICAgfQogICAgcmV0dXJuICRudWxsCn0KCmZ1bmN0aW9uIFVwZGF0ZS1PcGVuY29kZUNvbmZpZygk
bW9kZWxzUmF3LCAkY29tYm9zUmF3KSB7CiAgICAkbGFiZWxzID0gQHsKICAgICAgICAnbnZpZGlhJyAgICAgID0gJ05WSURJQSBO
SU0nCiAgICAgICAgJ29wZW5jb2RlJyAgICA9ICdPcGVuQ29kZScKICAgICAgICAndG9rZW5oYXJib3InID0gJ1Rva2VuSGFyYm9y
JwogICAgICAgICdzYW5kYmFzZScgICAgPSAnU2FuZEJhc2UnCiAgICAgICAgJ3Rva2Vucm91dGVyJyA9ICdUb2tlblJvdXRlcicK
ICAgICAgICAnbnVtZXMnICAgICAgID0gJ051bWVzLmFpJwogICAgICAgICdjY29kZScgICAgICAgPSAnQ0NvZGUnCiAgICB9Cgog
ICAgdHJ5IHsKICAgICAgICAkbW9kZWxzRGF0YSA9ICRtb2RlbHNSYXcgfCBDb252ZXJ0RnJvbS1Kc29uCiAgICAgICAgJG1vZGVs
cyA9IEAoJG1vZGVsc0RhdGEuZGF0YSkKICAgICAgICBpZiAoJG1vZGVscy5Db3VudCAtZXEgMCkgewogICAgICAgICAgICBXcml0
ZS1Mb2cgJ3NraXA6IEFzdHJhbEh1YiAvdjEvbW9kZWxzIHZhemlvJwogICAgICAgICAgICByZXR1cm4gJGZhbHNlCiAgICAgICAg
fQoKICAgICAgICAjIERlZHVwbGljYSBwb3IgJ25hbWUnIChBc3RyYWxIdWIgZXhwb2UgY2FkYSBtb2RlbG8gMng6IGlkIGN1cnRv
ICsgaWQgcHJlZml4YWRvKS4KICAgICAgICAjIE1hbnRlbSBvIGRlIGlkIG1haXMgY3VydG8gKG1haXMgbGltcG8gbm8gc2VsZXRv
ciBkbyBPcGVuQ29kZSkuCiAgICAgICAgJHNlZW5OYW1lID0gQHt9CiAgICAgICAgJGRlZHVwZWQgPSBAKCkKICAgICAgICAkYnlM
ZW4gPSAkbW9kZWxzIHwgU29ydC1PYmplY3QgeyAoJF8uaWQgLWFzIFtzdHJpbmddKS5MZW5ndGggfQogICAgICAgIGZvcmVhY2gg
KCRtIGluICRieUxlbikgewogICAgICAgICAgICBpZiAoLW5vdCAkbS5pZCkgeyBjb250aW51ZSB9CiAgICAgICAgICAgICRuYW1l
S2V5ID0gaWYgKCRtLm5hbWUpIHsgW3N0cmluZ10kbS5uYW1lIH0gZWxzZSB7IFtzdHJpbmddJG0uaWQgfQogICAgICAgICAgICBp
ZiAoJHNlZW5OYW1lLkNvbnRhaW5zS2V5KCRuYW1lS2V5KSkgeyBjb250aW51ZSB9CiAgICAgICAgICAgICRzZWVuTmFtZVskbmFt
ZUtleV0gPSAkdHJ1ZQogICAgICAgICAgICAkZGVkdXBlZCArPSAkbQogICAgICAgIH0KCiAgICAgICAgJG1vZGVsc0hhc2ggPSBb
b3JkZXJlZF1Ae30KICAgICAgICBmb3JlYWNoICgkbSBpbiAkZGVkdXBlZCkgewogICAgICAgICAgICAkYmFzZU5hbWUgPSBpZiAo
JG0ubmFtZSkgeyAkbS5uYW1lIH0gZWxzZSB7ICRtLmlkIH0KICAgICAgICAgICAgJG93bmVyID0gaWYgKCRtLm93bmVkX2J5KSB7
ICRtLm93bmVkX2J5IH0gZWxzZSB7ICRtLnByb3ZpZGVyIH0KICAgICAgICAgICAgJGxhYmVsID0gJG51bGwKICAgICAgICAgICAg
aWYgKCRvd25lciAtYW5kICRsYWJlbHMuQ29udGFpbnNLZXkoJG93bmVyKSkgeyAkbGFiZWwgPSAkbGFiZWxzWyRvd25lcl0gfQog
ICAgICAgICAgICAkZGlzcGxheU5hbWUgPSBpZiAoJGxhYmVsKSB7ICIkYmFzZU5hbWUgKCRsYWJlbCkiIH0gZWxzZSB7ICIkYmFz
ZU5hbWUiIH0KICAgICAgICAgICAgJG1vZGVsc0hhc2hbJG0uaWRdID0gQHsgbmFtZSA9ICRkaXNwbGF5TmFtZSB9CiAgICAgICAg
fQoKICAgICAgICAjIENvbWJvczogR0VUIC9jb21ib3MvdjEvbW9kZWxzIC0+IHsgZGF0YTogW3sgaWQ6ICI8bm9tZSBkbyBjb21i
bz4iLCAuLi4gfV0gfQogICAgICAgICRjb21ib3NIYXNoID0gW29yZGVyZWRdQHt9CiAgICAgICAgaWYgKCRudWxsIC1uZSAkY29t
Ym9zUmF3IC1hbmQgJGNvbWJvc1Jhdy5UcmltKCkpIHsKICAgICAgICAgICAgdHJ5IHsKICAgICAgICAgICAgICAgICRjRGF0YSA9
ICRjb21ib3NSYXcgfCBDb252ZXJ0RnJvbS1Kc29uCiAgICAgICAgICAgICAgICAkY0xpc3QgPSBAKCkKICAgICAgICAgICAgICAg
IGlmICgkbnVsbCAtbmUgJGNEYXRhLmRhdGEpIHsgJGNMaXN0ID0gQCgkY0RhdGEuZGF0YSkgfQogICAgICAgICAgICAgICAgZWxz
ZWlmICgkbnVsbCAtbmUgJGNEYXRhLmNvbWJvcykgeyAkY0xpc3QgPSBAKCRjRGF0YS5jb21ib3MpIH0KICAgICAgICAgICAgICAg
IGVsc2VpZiAoJGNEYXRhIC1pcyBbU3lzdGVtLkFycmF5XSkgeyAkY0xpc3QgPSBAKCRjRGF0YSkgfQoKICAgICAgICAgICAgICAg
IGZvcmVhY2ggKCRjIGluICRjTGlzdCkgewogICAgICAgICAgICAgICAgICAgICRjaWQgPSAkbnVsbAogICAgICAgICAgICAgICAg
ICAgIGlmICgkYyAtaXMgW3N0cmluZ10pIHsgJGNpZCA9ICRjIH0KICAgICAgICAgICAgICAgICAgICBlbHNlaWYgKCRjLmlkKSB7
ICRjaWQgPSBbc3RyaW5nXSRjLmlkIH0KICAgICAgICAgICAgICAgICAgICBlbHNlaWYgKCRjLm5hbWUpIHsgJGNpZCA9IFtzdHJp
bmddJGMubmFtZSB9CiAgICAgICAgICAgICAgICAgICAgaWYgKC1ub3QgJGNpZCkgeyBjb250aW51ZSB9CiAgICAgICAgICAgICAg
ICAgICAgJGNuYW1lID0gaWYgKCgkYyAtaXNub3QgW3N0cmluZ10pIC1hbmQgJGMubmFtZSkgeyBbc3RyaW5nXSRjLm5hbWUgfSBl
bHNlIHsgJGNpZCB9CiAgICAgICAgICAgICAgICAgICAgJGNvbWJvc0hhc2hbJGNpZF0gPSBAeyBuYW1lID0gJGNuYW1lIH0KICAg
ICAgICAgICAgICAgIH0KICAgICAgICAgICAgfSBjYXRjaCB7CiAgICAgICAgICAgICAgICBXcml0ZS1Mb2cgIndhcm46IGZhbGhh
IGFvIGxlciBjb21ib3M6ICRfIgogICAgICAgICAgICB9CiAgICAgICAgfQoKICAgICAgICAkY2ZnID0gW29yZGVyZWRdQHt9CiAg
ICAgICAgaWYgKFRlc3QtUGF0aCAkY2ZnUGF0aCkgewogICAgICAgICAgICB0cnkgewogICAgICAgICAgICAgICAgJHJhdyA9IEdl
dC1Db250ZW50ICRjZmdQYXRoIC1SYXcgLUVuY29kaW5nIFVURjgKICAgICAgICAgICAgICAgIGlmICgkcmF3LlRyaW0oKSkgewog
ICAgICAgICAgICAgICAgICAgICRwYXJzZWQgPSAkcmF3IHwgQ29udmVydEZyb20tSnNvbgogICAgICAgICAgICAgICAgICAgICRj
ZmcgPSBDb252ZXJ0VG8tT3JkZXJlZEhhc2h0YWJsZSAkcGFyc2VkCiAgICAgICAgICAgICAgICB9CiAgICAgICAgICAgIH0gY2F0
Y2ggewogICAgICAgICAgICAgICAgV3JpdGUtTG9nICJ3YXJuOiBvcGVuY29kZS5qc29uIGNvbSBKU09OIGludmFsaWRvLCByZWNy
aWFuZG86ICRfIgogICAgICAgICAgICAgICAgJGNmZyA9IFtvcmRlcmVkXUB7fQogICAgICAgICAgICB9CiAgICAgICAgfQogICAg
ICAgIGlmICgtbm90ICRjZmcuQ29udGFpbnMoJ3Byb3ZpZGVycycpIC1vciAkY2ZnWydwcm92aWRlcnMnXSAtaXNub3QgW1N5c3Rl
bS5Db2xsZWN0aW9ucy5JRGljdGlvbmFyeV0pIHsKICAgICAgICAgICAgJGNmZ1sncHJvdmlkZXJzJ10gPSBbb3JkZXJlZF1Ae30K
ICAgICAgICB9CiAgICAgICAgJGV4aXN0aW5nS2V5ID0gJ2FzdHJhbC1sb2NhbCcKICAgICAgICBpZiAoJGNmZ1sncHJvdmlkZXJz
J10uQ29udGFpbnMoJ2FzdHJhbGh1YicpKSB7CiAgICAgICAgICAgICRwcmV2ID0gJGNmZ1sncHJvdmlkZXJzJ11bJ2FzdHJhbGh1
YiddCiAgICAgICAgICAgIGlmICgkcHJldiAtaXMgW1N5c3RlbS5Db2xsZWN0aW9ucy5JRGljdGlvbmFyeV0gLWFuZCAkcHJldi5D
b250YWlucygnc2V0dGluZ3MnKSAtYW5kICRwcmV2WydzZXR0aW5ncyddLkNvbnRhaW5zKCdhcGlLZXknKSkgewogICAgICAgICAg
ICAgICAgJGsgPSBbc3RyaW5nXSRwcmV2WydzZXR0aW5ncyddWydhcGlLZXknXQogICAgICAgICAgICAgICAgaWYgKCRrLlRyaW0o
KSkgeyAkZXhpc3RpbmdLZXkgPSAkayB9CiAgICAgICAgICAgIH0KICAgICAgICB9CgogICAgICAgICRjZmdbJ3Byb3ZpZGVycydd
Wydhc3RyYWxodWInXSA9IFtvcmRlcmVkXUB7CiAgICAgICAgICAgIG5hbWUgICAgID0gJ0FzdHJhbEh1YiAoS29yZSknCiAgICAg
ICAgICAgIHBhY2thZ2UgID0gJ0BhaS1zZGsvb3BlbmFpLWNvbXBhdGlibGUnCiAgICAgICAgICAgIHNldHRpbmdzID0gW29yZGVy
ZWRdQHsKICAgICAgICAgICAgICAgIGJhc2VVUkwgPSAiJGFzdHJhbC92MSIKICAgICAgICAgICAgICAgIGFwaUtleSAgPSAkZXhp
c3RpbmdLZXkKICAgICAgICAgICAgfQogICAgICAgICAgICBtb2RlbHMgICA9ICRtb2RlbHNIYXNoCiAgICAgICAgfQoKICAgICAg
ICBpZiAoJG51bGwgLWVxICRjb21ib3NSYXcpIHsKICAgICAgICAgICAgIyBOYW8gY29uc2VndWl1IGxlciAvY29tYm9zL3YxIG5l
c3RlIGNpY2xvICh0aW1lb3V0L2Vycm8pOiBwcmVzZXJ2YSBvIGJsb2NvIGF0dWFsLgogICAgICAgIH0gZWxzZWlmICgkY29tYm9z
SGFzaC5Db3VudCAtZ3QgMCkgewogICAgICAgICAgICAkY2ZnWydwcm92aWRlcnMnXVsnYXN0cmFsaHViLWNvbWJvcyddID0gW29y
ZGVyZWRdQHsKICAgICAgICAgICAgICAgIG5hbWUgICAgID0gJ0FzdHJhbEh1YiBDb21ib3MnCiAgICAgICAgICAgICAgICBwYWNr
YWdlICA9ICdAYWktc2RrL29wZW5haS1jb21wYXRpYmxlJwogICAgICAgICAgICAgICAgc2V0dGluZ3MgPSBbb3JkZXJlZF1Aewog
ICAgICAgICAgICAgICAgICAgIGJhc2VVUkwgPSAiJGFzdHJhbC9jb21ib3MvdjEiCiAgICAgICAgICAgICAgICAgICAgYXBpS2V5
ICA9ICRleGlzdGluZ0tleQogICAgICAgICAgICAgICAgfQogICAgICAgICAgICAgICAgbW9kZWxzICAgPSAkY29tYm9zSGFzaAog
ICAgICAgICAgICB9CiAgICAgICAgfSBlbHNlaWYgKCRjZmdbJ3Byb3ZpZGVycyddLkNvbnRhaW5zKCdhc3RyYWxodWItY29tYm9z
JykpIHsKICAgICAgICAgICAgIyBPIEFzdHJhbEh1YiByZXNwb25kZXUgZSBhIGxpc3RhIGRlIGNvbWJvcyBlc3RhIHZhemlhOiBy
ZW1vdmUgbyBibG9jbyBhbnRpZ28uCiAgICAgICAgICAgICRjZmdbJ3Byb3ZpZGVycyddLlJlbW92ZSgnYXN0cmFsaHViLWNvbWJv
cycpCiAgICAgICAgfQoKICAgICAgICAkY2ZnRGlyID0gU3BsaXQtUGF0aCAkY2ZnUGF0aCAtUGFyZW50CiAgICAgICAgaWYgKC1u
b3QgKFRlc3QtUGF0aCAkY2ZnRGlyKSkgeyBOZXctSXRlbSAtSXRlbVR5cGUgRGlyZWN0b3J5IC1QYXRoICRjZmdEaXIgLUZvcmNl
IHwgT3V0LU51bGwgfQogICAgICAgICRqc29uT3V0ID0gJGNmZyB8IENvbnZlcnRUby1Kc29uIC1EZXB0aCAyMAogICAgICAgICR0
bXAgPSAkY2ZnUGF0aCArICcuYXN0cmFsLnRtcCcKICAgICAgICAkdXRmOE5vQm9tID0gTmV3LU9iamVjdCBTeXN0ZW0uVGV4dC5V
VEY4RW5jb2RpbmcgJGZhbHNlCiAgICAgICAgW1N5c3RlbS5JTy5GaWxlXTo6V3JpdGVBbGxUZXh0KCR0bXAsICRqc29uT3V0LCAk
dXRmOE5vQm9tKQogICAgICAgIE1vdmUtSXRlbSAtUGF0aCAkdG1wIC1EZXN0aW5hdGlvbiAkY2ZnUGF0aCAtRm9yY2UKICAgICAg
ICBXcml0ZS1Mb2cgKCJzeW5jOiB7MH0gbW9kZWxvcyBlIHsxfSBjb21ib3MgZ3JhdmFkb3MiIC1mICRtb2RlbHNIYXNoLkNvdW50
LCAkY29tYm9zSGFzaC5Db3VudCkKICAgICAgICByZXR1cm4gJHRydWUKICAgIH0gY2F0Y2ggewogICAgICAgIFdyaXRlLUxvZyAi
ZXJybyBubyBzeW5jOiAkXyIKICAgICAgICByZXR1cm4gJGZhbHNlCiAgICB9Cn0KCldyaXRlLUxvZyAnd2F0Y2hlciBzdGFydGVk
IChtb2RlbG9zICsgY29tYm9zKScKJGxhc3RIYXNoID0gJycKCnRyeSB7CiAgICB3aGlsZSAoJHRydWUpIHsKICAgICAgICAkcmF3
ID0gR2V0LVJhd01vZGVscwogICAgICAgICRjb21ib3NSYXcgPSBHZXQtUmF3Q29tYm9zCiAgICAgICAgaWYgKCRudWxsIC1uZSAk
cmF3KSB7CiAgICAgICAgICAgICMgSGFzaCBkbyBjb250ZXVkbyBqdW50byAobW9kZWxvcyArIGNvbWJvcykgcHJhIGRldGVjdGFy
IHF1YWxxdWVyIG11ZGFuY2EKICAgICAgICAgICAgJGNvbWJpbmVkID0gJHJhdyArICJgbi0tLUNPTUJPUy0tLWBuIiArICgkY29t
Ym9zUmF3IC1hcyBbc3RyaW5nXSkKICAgICAgICAgICAgJG1kNSA9IFtTeXN0ZW0uU2VjdXJpdHkuQ3J5cHRvZ3JhcGh5Lk1ENV06
OkNyZWF0ZSgpCiAgICAgICAgICAgICRoYXNoID0gW1N5c3RlbS5CaXRDb252ZXJ0ZXJdOjpUb1N0cmluZygkbWQ1LkNvbXB1dGVI
YXNoKFtTeXN0ZW0uVGV4dC5FbmNvZGluZ106OlVURjguR2V0Qnl0ZXMoJGNvbWJpbmVkKSkpLlJlcGxhY2UoJy0nLCAnJykKICAg
ICAgICAgICAgJG1kNS5EaXNwb3NlKCkKCiAgICAgICAgICAgIGlmICgkaGFzaCAtbmUgJGxhc3RIYXNoKSB7CiAgICAgICAgICAg
ICAgICAkb2xkID0gJGxhc3RIYXNoCiAgICAgICAgICAgICAgICBpZiAoVXBkYXRlLU9wZW5jb2RlQ29uZmlnICRyYXcgJGNvbWJv
c1JhdykgewogICAgICAgICAgICAgICAgICAgICRsYXN0SGFzaCA9ICRoYXNoCiAgICAgICAgICAgICAgICAgICAgaWYgKCRvbGQg
LWVxICcnKSB7CiAgICAgICAgICAgICAgICAgICAgICAgIFdyaXRlLUxvZyAncHJpbWVpcm8gc3luYyBhcG9zIGJvb3QnCiAgICAg
ICAgICAgICAgICAgICAgfSBlbHNlIHsKICAgICAgICAgICAgICAgICAgICAgICAgV3JpdGUtTG9nICgibW9kZWxvcy9jb21ib3Mg
bXVkYXJhbTogaGFzaCB7MH0gLT4gezF9IiAtZiAkb2xkLlN1YnN0cmluZygwLDgpLCAkaGFzaC5TdWJzdHJpbmcoMCw4KSkKICAg
ICAgICAgICAgICAgICAgICB9CiAgICAgICAgICAgICAgICB9CiAgICAgICAgICAgIH0KICAgICAgICB9CiAgICAgICAgU3RhcnQt
U2xlZXAgLVNlY29uZHMgJHBvbGxTZWNvbmRzCiAgICB9Cn0gZmluYWxseSB7CiAgICAkbXV0ZXguUmVsZWFzZU11dGV4KCkKICAg
ICRtdXRleC5EaXNwb3NlKCkKfQo=
`,
    "install-watcher.bat": `
QGVjaG8gb2ZmDQpSRU0gPT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09
DQpSRU0gIEFzdHJhbEh1YiBCcmlkZ2UgLSBpbnN0YWxhZG9yIGRvIHdhdGNoZXIgKGF1dG9jb250aWRvKQ0KUkVNICBFeHRyYWkg
YXN0cmFsLXdhdGNoZXIucHMxIGUgYXN0cmFsLWFkbWluLXByb3h5LnBzMSBlbWJ1dGlkb3MNClJFTSAgZW0gYmFzZTY0LCBncmF2
YSBlbSBBcHBEYXRhLCBjcmlhIGF0YWxob3Mgbm8gU3RhcnR1cCBkbyBXaW5kb3dzDQpSRU0gIGUgaW5pY2lhIG9zIGRvaXMgYWdv
cmEgbWVzbW8gZW0gYmFja2dyb3VuZCAoamFuZWxhIGludmlzaXZlbCkuDQpSRU0NClJFTSAgTyBhc3RyYWwtd2F0Y2hlci5wczEg
c2luY3Jvbml6YSBtb2RlbG9zIGUgY29tYm9zIGRvIEFzdHJhbEh1Yg0KUkVNICBjb20gbyBvcGVuY29kZS5qc29uIGEgY2FkYSAy
MCBzZWd1bmRvcy4gTyBhc3RyYWwtYWRtaW4tcHJveHkucHMxDQpSRU0gIGUgbyBwcm94eSBsb2NhbCBkYSBhYmEgQ29udGFzIGRv
IHBsdWdpbiAoMTI3LjAuMC4xOjQxOTkxKSwgcXVlDQpSRU0gIG5hbyBkZXBlbmRlIGRvIGRhZW1vbiBkbyBLb3JlIG5lbSBkbyBy
ZXBvc2l0b3JpbyBEOlxLb3JlXHNvdXJjZS4NClJFTSA9PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09
PT09PT09PT09PT09PT09PT0NCg0Kc2V0bG9jYWwNCnRpdGxlIEFzdHJhbEh1YiBCcmlkZ2UgLSBJbnN0YWxhZG9yIGRvIFdhdGNo
ZXINCg0Kc2V0ICJUQVJHRVRfRElSPSVMT0NBTEFQUERBVEElXEFzdHJhbEh1YldhdGNoZXIiDQpzZXQgIldBVENIRVJfUFMxPSVU
QVJHRVRfRElSJVxhc3RyYWwtd2F0Y2hlci5wczEiDQpzZXQgIkFETUlOX1BST1hZX1BTMT0lVEFSR0VUX0RJUiVcYXN0cmFsLWFk
bWluLXByb3h5LnBzMSINCnNldCAiU1RBUlRVUF9ESVI9JUFQUERBVEElXE1pY3Jvc29mdFxXaW5kb3dzXFN0YXJ0IE1lbnVcUHJv
Z3JhbXNcU3RhcnR1cCINCnNldCAiU1RBUlRVUF9MSU5LPSVTVEFSVFVQX0RJUiVcQXN0cmFsSHViV2F0Y2hlci5sbmsiDQpzZXQg
IkFETUlOX1BST1hZX0xJTks9JVNUQVJUVVBfRElSJVxBc3RyYWxIdWJBZG1pblByb3h5LmxuayINCnNldCAiU0VMRl9CQVQ9JX5m
MCINCg0KZWNoby4NCmVjaG8gPT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT0NCmVjaG8gICBB
c3RyYWxIdWIgQnJpZGdlIC0gV2F0Y2hlciBJbnN0YWxsDQplY2hvID09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09
PT09PT09PT09PT09DQplY2hvLg0KZWNobyBbMS81XSBDcmlhbmRvIHBhc3RhIGVtICVUQVJHRVRfRElSJQ0KaWYgbm90IGV4aXN0
ICIlVEFSR0VUX0RJUiUiIG1rZGlyICIlVEFSR0VUX0RJUiUiDQppZiBub3QgZXhpc3QgIiVUQVJHRVRfRElSJSIgZ290byBmYWls
DQplY2hvICAgICAgIE9LLg0KDQplY2hvLg0KZWNobyBbMi81XSBFeHRyYWluZG8gYXN0cmFsLXdhdGNoZXIucHMxIGUgYXN0cmFs
LWFkbWluLXByb3h5LnBzMSBlbWJ1dGlkb3Mgbm8gaW5zdGFsYWRvcg0Kc2V0ICJFTUJFRERFRF9QUzFfVEFSR0VUPSVXQVRDSEVS
X1BTMSUiDQpwb3dlcnNoZWxsIC1Ob1Byb2ZpbGUgLUV4ZWN1dGlvblBvbGljeSBCeXBhc3MgLUNvbW1hbmQgIiR0PVtJTy5GaWxl
XTo6UmVhZEFsbFRleHQoJGVudjpTRUxGX0JBVCk7ICRtPVtyZWdleF06Ok1hdGNoKCR0LCcoP3MpI19fQVNUUkFMX1BTMV9CRUdJ
Tl9fXHI/XG4oLio/KVxyP1xuI19fQVNUUkFMX1BTMV9FTkRfXycpOyBpZigtbm90ICRtLlN1Y2Nlc3MpeyBleGl0IDEgfTsgW0lP
LkZpbGVdOjpXcml0ZUFsbEJ5dGVzKCRlbnY6RU1CRURERURfUFMxX1RBUkdFVCxbQ29udmVydF06OkZyb21CYXNlNjRTdHJpbmco
KCRtLkdyb3Vwc1sxXS5WYWx1ZSAtcmVwbGFjZSAnXHMnLCcnKSkpIg0KaWYgZXJyb3JsZXZlbCAxIGdvdG8gZmFpbA0KaWYgbm90
IGV4aXN0ICIlV0FUQ0hFUl9QUzElIiBnb3RvIGZhaWwNCnNldCAiRU1CRURERURfUFMxX1RBUkdFVD0lQURNSU5fUFJPWFlfUFMx
JSINCnBvd2Vyc2hlbGwgLU5vUHJvZmlsZSAtRXhlY3V0aW9uUG9saWN5IEJ5cGFzcyAtQ29tbWFuZCAiJHQ9W0lPLkZpbGVdOjpS
ZWFkQWxsVGV4dCgkZW52OlNFTEZfQkFUKTsgJG09W3JlZ2V4XTo6TWF0Y2goJHQsJyg/cykjX19BU1RSQUxfQURNSU5fUFJPWFlf
QkVHSU5fX1xyP1xuKC4qPylccj9cbiNfX0FTVFJBTF9BRE1JTl9QUk9YWV9FTkRfXycpOyBpZigtbm90ICRtLlN1Y2Nlc3MpeyBl
eGl0IDEgfTsgW0lPLkZpbGVdOjpXcml0ZUFsbEJ5dGVzKCRlbnY6RU1CRURERURfUFMxX1RBUkdFVCxbQ29udmVydF06OkZyb21C
YXNlNjRTdHJpbmcoKCRtLkdyb3Vwc1sxXS5WYWx1ZSAtcmVwbGFjZSAnXHMnLCcnKSkpIg0KaWYgZXJyb3JsZXZlbCAxIGdvdG8g
ZmFpbA0KaWYgbm90IGV4aXN0ICIlQURNSU5fUFJPWFlfUFMxJSIgZ290byBmYWlsDQplY2hvICAgICAgIE9LLg0KDQplY2hvLg0K
ZWNobyBbMy81XSBDcmlhbmRvIGF0YWxob3Mgbm8gU3RhcnR1cCBkbyBXaW5kb3dzICh3YXRjaGVyICsgcHJveHkgZGEgYWJhIENv
bnRhcykNCmlmIG5vdCBleGlzdCAiJVNUQVJUVVBfRElSJSIgbWtkaXIgIiVTVEFSVFVQX0RJUiUiDQpwb3dlcnNoZWxsIC1Ob1By
b2ZpbGUgLUV4ZWN1dGlvblBvbGljeSBCeXBhc3MgLUNvbW1hbmQgIiRzID0gTmV3LU9iamVjdCAtQ29tT2JqZWN0IFdTY3JpcHQu
U2hlbGw7ICRsID0gJHMuQ3JlYXRlU2hvcnRjdXQoJyVTVEFSVFVQX0xJTkslJyk7ICRsLlRhcmdldFBhdGggPSAncG93ZXJzaGVs
bC5leGUnOyAkbC5Bcmd1bWVudHMgPSAnLU5vUHJvZmlsZSAtV2luZG93U3R5bGUgSGlkZGVuIC1FeGVjdXRpb25Qb2xpY3kgQnlw
YXNzIC1GaWxlIFwiJVdBVENIRVJfUFMxJVwiJzsgJGwuV29ya2luZ0RpcmVjdG9yeSA9ICclVEFSR0VUX0RJUiUnOyAkbC5JY29u
TG9jYXRpb24gPSAncG93ZXJzaGVsbC5leGUsMCc7ICRsLldpbmRvd1N0eWxlID0gNzsgJGwuRGVzY3JpcHRpb24gPSAnQXN0cmFs
SHViIFdhdGNoZXIgLSBzaW5jcm9uaXphIG1vZGVsb3MgZSBjb21ib3MgZG8gQXN0cmFsSHViIGNvbSBvIG9wZW5jb2RlLmpzb24n
OyAkbC5TYXZlKCkiDQppZiBub3QgZXhpc3QgIiVTVEFSVFVQX0xJTkslIiBnb3RvIGZhaWwNCnBvd2Vyc2hlbGwgLU5vUHJvZmls
ZSAtRXhlY3V0aW9uUG9saWN5IEJ5cGFzcyAtQ29tbWFuZCAiJHMgPSBOZXctT2JqZWN0IC1Db21PYmplY3QgV1NjcmlwdC5TaGVs
bDsgJGwgPSAkcy5DcmVhdGVTaG9ydGN1dCgnJUFETUlOX1BST1hZX0xJTkslJyk7ICRsLlRhcmdldFBhdGggPSAncG93ZXJzaGVs
bC5leGUnOyAkbC5Bcmd1bWVudHMgPSAnLU5vUHJvZmlsZSAtV2luZG93U3R5bGUgSGlkZGVuIC1FeGVjdXRpb25Qb2xpY3kgQnlw
YXNzIC1GaWxlIFwiJUFETUlOX1BST1hZX1BTMSVcIic7ICRsLldvcmtpbmdEaXJlY3RvcnkgPSAnJVRBUkdFVF9ESVIlJzsgJGwu
SWNvbkxvY2F0aW9uID0gJ3Bvd2Vyc2hlbGwuZXhlLDAnOyAkbC5XaW5kb3dTdHlsZSA9IDc7ICRsLkRlc2NyaXB0aW9uID0gJ0Fz
dHJhbEh1YiBBZG1pbiBQcm94eSAtIHByb3h5IGxvY2FsIGRhIGFiYSBDb250YXMgKDEyNy4wLjAuMTo0MTk5MSknOyAkbC5TYXZl
KCkiDQppZiBub3QgZXhpc3QgIiVBRE1JTl9QUk9YWV9MSU5LJSIgZ290byBmYWlsDQplY2hvICAgICAgIE9LIC0gdmFvIHJvZGFy
IGEgY2FkYSBib290IGRvIFdpbmRvd3MuDQoNCmVjaG8uDQplY2hvIFs0LzVdIEluaWNpYW5kbyBvIHByb3h5IGxvY2FsIGRhIGFi
YSBDb250YXMgKDEyNy4wLjAuMTo0MTk5MSkNCnBvd2Vyc2hlbGwgLU5vUHJvZmlsZSAtRXhlY3V0aW9uUG9saWN5IEJ5cGFzcyAt
Q29tbWFuZCAiR2V0LUNpbUluc3RhbmNlIFdpbjMyX1Byb2Nlc3MgLUZpbHRlciAnTmFtZSA9ICcncG93ZXJzaGVsbC5leGUnJycg
fCBXaGVyZS1PYmplY3QgeyAkXy5Qcm9jZXNzSWQgLW5lICRQSUQgLWFuZCAkXy5Db21tYW5kTGluZSAtbGlrZSAnKiVBRE1JTl9Q
Uk9YWV9QUzElKicgfSB8IEZvckVhY2gtT2JqZWN0IHsgU3RvcC1Qcm9jZXNzIC1JZCAkXy5Qcm9jZXNzSWQgLUZvcmNlIC1FcnJv
ckFjdGlvbiBTaWxlbnRseUNvbnRpbnVlIH0iDQpzdGFydCAiIiAvQiBwb3dlcnNoZWxsLmV4ZSAtTm9Qcm9maWxlIC1XaW5kb3dT
dHlsZSBIaWRkZW4gLUV4ZWN1dGlvblBvbGljeSBCeXBhc3MgLUZpbGUgIiVBRE1JTl9QUk9YWV9QUzElIg0KcG93ZXJzaGVsbCAt
Tm9Qcm9maWxlIC1FeGVjdXRpb25Qb2xpY3kgQnlwYXNzIC1Db21tYW5kICIkcCA9IDQxOTkxOyBpZiAoJGVudjpBU1RSQUxfUFJP
WFlfUE9SVCAtbWF0Y2ggJ15cZCskJykgeyAkcCA9IFtpbnRdJGVudjpBU1RSQUxfUFJPWFlfUE9SVCB9OyAkb2sgPSAkZmFsc2U7
IGZvciAoJGkgPSAwOyAkaSAtbHQgODA7ICRpKyspIHsgdHJ5IHsgJGMgPSBOZXctT2JqZWN0IE5ldC5Tb2NrZXRzLlRjcENsaWVu
dDsgJGMuQ29ubmVjdCgnMTI3LjAuMC4xJywgJHApOyAkYy5DbG9zZSgpOyAkb2sgPSAkdHJ1ZTsgYnJlYWsgfSBjYXRjaCB7IFN0
YXJ0LVNsZWVwIC1NaWxsaXNlY29uZHMgMjUwIH0gfTsgaWYgKC1ub3QgJG9rKSB7IGV4aXQgMSB9Ig0KaWYgZXJyb3JsZXZlbCAx
IGdvdG8gZmFpbF9wcm94eQ0KZWNobyAgICAgICBPSyAtIHByb3h5IGxvY2FsIHJvZGFuZG8uDQoNCmVjaG8uDQplY2hvIFs1LzVd
IEluaWNpYW5kbyBvIHdhdGNoZXIgYWdvcmEgbWVzbW8gKGVtIGJhY2tncm91bmQpDQpSRU0gVmVyaWZpY2Egc2UgamEgdGVtIHVt
IHJvZGFuZG87IHNlIHRpdmVyLCBtYXRhIGVsZSBhbnRlcy4NCnBvd2Vyc2hlbGwgLU5vUHJvZmlsZSAtRXhlY3V0aW9uUG9saWN5
IEJ5cGFzcyAtQ29tbWFuZCAiR2V0LUNpbUluc3RhbmNlIFdpbjMyX1Byb2Nlc3MgLUZpbHRlciAnTmFtZSA9ICcncG93ZXJzaGVs
bC5leGUnJycgfCBXaGVyZS1PYmplY3QgeyAkXy5Qcm9jZXNzSWQgLW5lICRQSUQgLWFuZCAkXy5Db21tYW5kTGluZSAtbGlrZSAn
KiVXQVRDSEVSX1BTMSUqJyB9IHwgRm9yRWFjaC1PYmplY3QgeyBTdG9wLVByb2Nlc3MgLUlkICRfLlByb2Nlc3NJZCAtRm9yY2Ug
LUVycm9yQWN0aW9uIFNpbGVudGx5Q29udGludWUgfSINCnN0YXJ0ICIiIC9CIHBvd2Vyc2hlbGwuZXhlIC1Ob1Byb2ZpbGUgLVdp
bmRvd1N0eWxlIEhpZGRlbiAtRXhlY3V0aW9uUG9saWN5IEJ5cGFzcyAtRmlsZSAiJVdBVENIRVJfUFMxJSINCmVjaG8gICAgICAg
T0sgLSB3YXRjaGVyIHJvZGFuZG8gZW0gYmFja2dyb3VuZC4NCg0KZWNoby4NCmVjaG8gPT09PT09PT09PT09PT09PT09PT09PT09
PT09PT09PT09PT09PT09PT09PT09PT0NCmVjaG8gICBJbnN0YWxhZG8hDQplY2hvID09PT09PT09PT09PT09PT09PT09PT09PT09
PT09PT09PT09PT09PT09PT09PT09DQplY2hvLg0KZWNobyBBZ29yYSBlIGF1dG9tYXRpY286DQplY2hvICAgLSBUb2RhIHZleiBx
dWUgdm9jZSBhZGljaW9uYXIvcmVtb3ZlciBjb250YSBubyBBc3RyYWxIdWIsDQplY2hvICAgICBvIG9wZW5jb2RlLmpzb24gZSBh
dHVhbGl6YWRvIGVtIGF0ZSAyMCBzZWd1bmRvcy4NCmVjaG8gICAtIE1vZGVsb3MgaW5kaXZpZHVhaXMgZSBjb21ib3MgKC9jb21i
b3MvdjEpIGVudHJhbSBqdW50b3MuDQplY2hvICAgLSBBIGFiYSBDb250YXMgZG8gcGx1Z2luIHVzYSBvIHByb3h5IGxvY2FsIDEy
Ny4wLjAuMTo0MTk5MQ0KZWNobyAgICAgKG5hbyBwcmVjaXNhIGRvIGRhZW1vbiBkbyBLb3JlIHRlciBhIHJvdGEgL2FwaS9hc3Ry
YWwvKikuDQplY2hvICAgLSBOYW8gcHJlY2lzYSByb2RhciBuZW5odW0gc2NyaXB0IGRlIG5vdm8uDQplY2hvICAgLSBMb2cgZG8g
d2F0Y2hlcjogJVVTRVJQUk9GSUxFJVwuY29uZmlnXG9wZW5jb2RlXGFzdHJhbC13YXRjaGVyLmxvZw0KZWNobyAgIC0gTG9nIGRv
IHByb3h5OiAgICVUQVJHRVRfRElSJVxhc3RyYWwtYWRtaW4tcHJveHkubG9nDQplY2hvLg0KZWNobyBQcmEgZGVzaW5zdGFsYXIg
dHVkbzogcm9kZSB1bmluc3RhbGwtd2F0Y2hlci5iYXQNCmVjaG8uDQpwYXVzZQ0KZW5kbG9jYWwgJiBleGl0IC9iIDANCg0KOmZh
aWxfcHJveHkNCmVjaG8gICAgICAgRVJSTzogbyBwcm94eSBsb2NhbCBuYW8gYWJyaXUgYSBwb3J0YSA0MTk5MS4NCmVjaG8gICAg
ICAgVmVqYSBvIGxvZyBlbSAlVEFSR0VUX0RJUiVcYXN0cmFsLWFkbWluLXByb3h5LmxvZy4NCmdvdG8gZmFpbA0KOmZhaWwNCmVj
aG8uDQplY2hvIEVSUk8gbmEgaW5zdGFsYWNhby4gUm9kZSBkZSBub3ZvIGNvbW8gdXN1YXJpbyBub3JtYWwgb3UgY29uZmlyYSBh
cyBwZXJtaXNzb2VzIGVtICVMT0NBTEFQUERBVEElLg0KcGF1c2UNCmVuZGxvY2FsICYgZXhpdCAvYiAxDQoNCiNfX0FTVFJBTF9Q
UzFfQkVHSU5fXw0KSXlCaGMzUnlZV3d0ZDJGMFkyaGxjaTV3Y3pFZ0tHMXZaR1ZzYjNNZ2FXNWthWFpwWkhWaGFYTWdLeUJqYjIx
aWIzTXBDaU1nUm1sallTQmxiU0JzYjI5d0lHVnRJR0poWTJ0bg0KY205MWJtUWdaU0JoZEhWaGJHbDZZU0J2SUc5d1pXNWpiMlJs
TG1wemIyNGdZWFYwYjIxaGRHbGpZVzFsYm5SbENpTWdjWFZoYm1SdklHOGdRWE4wY21Gc1NIVmlJR2RoYm1oaA0KTDNCbGNtUmxJ
RzF2WkdWc2IzTWdiM1VnWTI5dFltOXpMZ29qQ2lNZ1NXNXpkR0ZzWVNCamIyMGdhVzV6ZEdGc2JDMTNZWFJqYUdWeUxtSmhkRHNn
Y205a1lTQmxjMk52Ym1ScA0KWkc4Z2RtbGhJRk4wWVhKMGRYQWdaRzhnVjJsdVpHOTNjeTRLQ2lSRmNuSnZja0ZqZEdsdmJsQnla
V1psY21WdVkyVWdQU0FuUTI5dWRHbHVkV1VuQ2dvaklDMHRMUzBnYzJsdQ0KWjJ4bExXbHVjM1JoYm1ObElHZDFZWEprSUMwdExT
MEtKRzExZEdWNElEMGdUbVYzTFU5aWFtVmpkQ0JUZVhOMFpXMHVWR2h5WldGa2FXNW5MazExZEdWNEtDUm1ZV3h6WlN3Zw0KSjBk
c2IySmhiRnhCYzNSeVlXeElkV0pYWVhSamFHVnlKeWtLYVdZZ0tDMXViM1FnSkcxMWRHVjRMbGRoYVhSUGJtVW9NQ2twSUhzS0lD
QWdJQ01nVDNWMGNtOGdkMkYwWTJobA0KY2lCcVlTQmxjM1JoSUhKdlpHRnVaRzhLSUNBZ0lHVjRhWFFnTUFwOUNnb2pJQzB0TFMw
Z1kyOXVabWxuSUMwdExTMEtKR0Z6ZEhKaGJDQWdJQ0FnSUNBOUlDZG9kSFJ3T2k4dg0KTVRJM0xqQXVNQzR4T2pRek1Ua25DbWxt
SUNna1pXNTJPa0ZUVkZKQlRGOUlWVUpmVlZKTUtTQjdJQ1JoYzNSeVlXd2dQU0FrWlc1Mk9rRlRWRkpCVEY5SVZVSmZWVkpNTGxS
eQ0KYVcxRmJtUW9KeThuS1NCOUNpUmpabWRRWVhSb0lDQWdJQ0FnUFNCS2IybHVMVkJoZEdnZ0pFaFBUVVVnSnk1amIyNW1hV2Rj
YjNCbGJtTnZaR1ZjYjNCbGJtTnZaR1V1YW5Odg0KYmljS0pHeHZaMUJoZEdnZ0lDQWdJQ0E5SUVwdmFXNHRVR0YwYUNBa1NFOU5S
U0FuTG1OdmJtWnBaMXh2Y0dWdVkyOWtaVnhoYzNSeVlXd3RkMkYwWTJobGNpNXNiMmNuQ2lSdw0KYjJ4c1UyVmpiMjVrY3lBZ1BT
QXlNQW9rYkc5blRXRjRUR2x1WlhNZ0lEMGdOVEF3Q2lSc2IyZExaV1Z3VEdsdVpYTWdQU0F6TURBS0NpTWdMUzB0TFNCb1pXeHda
WEp6SUMwdA0KTFMwS1puVnVZM1JwYjI0Z1YzSnBkR1V0VEc5bktDUnRjMmNwSUhzS0lDQWdJSFJ5ZVNCN0NpQWdJQ0FnSUNBZ0pH
eHBibVVnUFNBblczc3dmVjBnZXpGOUp5QXRaaUFvUjJWMA0KTFVSaGRHVWdMVVp2Y20xaGRDQW5lWGw1ZVMxTlRTMWtaQ0JJU0Rw
dGJUcHpjeWNwTENBa2JYTm5DaUFnSUNBZ0lDQWdRV1JrTFVOdmJuUmxiblFnTFZCaGRHZ2dKR3h2WjFCaA0KZEdnZ0xWWmhiSFZs
SUNSc2FXNWxJQzFGYm1OdlpHbHVaeUJWVkVZNElDMUZjbkp2Y2tGamRHbHZiaUJUYVd4bGJuUnNlVU52Ym5ScGJuVmxDaUFnSUNB
Z0lDQWdJeUJTYjNSaA0KWTJGdk9pQnpaU0J3WVhOemIzVWdaRzhnYldGNExDQnRZVzUwWlcwZ2MyOGdZWE1nZFd4MGFXMWhjeUJP
SUd4cGJtaGhjd29nSUNBZ0lDQWdJR2xtSUNnb1ZHVnpkQzFRWVhSbw0KSUNSc2IyZFFZWFJvS1NBdFlXNWtJQ2dvUjJWMExVbDBa
VzBnSkd4dloxQmhkR2dwTGt4bGJtZDBhQ0F0WjNRZ01qQXdNREF3S1NrZ2V3b2dJQ0FnSUNBZ0lDQWdJQ0FrWVd4cw0KSUQwZ1Iy
VjBMVU52Ym5SbGJuUWdKR3h2WjFCaGRHZ2dMVVZ5Y205eVFXTjBhVzl1SUZOcGJHVnVkR3g1UTI5dWRHbHVkV1VLSUNBZ0lDQWdJ
Q0FnSUNBZ2FXWWdLQ1JoYkd3dQ0KUTI5MWJuUWdMV2QwSUNSc2IyZE5ZWGhNYVc1bGN5a2dld29nSUNBZ0lDQWdJQ0FnSUNBZ0lD
QWdKR3RsY0hRZ1BTQWtZV3hzSUh3Z1UyVnNaV04wTFU5aWFtVmpkQ0F0VEdGeg0KZENBa2JHOW5TMlZsY0V4cGJtVnpDaUFnSUNB
Z0lDQWdJQ0FnSUNBZ0lDQlRaWFF0UTI5dWRHVnVkQ0F0VUdGMGFDQWtiRzluVUdGMGFDQXRWbUZzZFdVZ0pHdGxjSFFnTFVWdQ0K
WTI5a2FXNW5JRlZVUmpnS0lDQWdJQ0FnSUNBZ0lDQWdmUW9nSUNBZ0lDQWdJSDBLSUNBZ0lIMGdZMkYwWTJnZ2UzMEtmUW9LWm5W
dVkzUnBiMjRnUTI5dWRtVnlkRlJ2TFU5eQ0KWkdWeVpXUklZWE5vZEdGaWJHVW9KRzhwSUhzS0lDQWdJR2xtSUNna2JuVnNiQ0F0
WlhFZ0pHOHBJSHNnY21WMGRYSnVJQ1J1ZFd4c0lIMEtJQ0FnSUdsbUlDZ2tieUF0YVhNZw0KVzFONWMzUmxiUzVEYjJ4c1pXTjBh
Vzl1Y3k1SlJHbGpkR2x2Ym1GeWVWMHBJSHNLSUNBZ0lDQWdJQ0FrYUNBOUlGdHZjbVJsY21Wa1hVQjdmUW9nSUNBZ0lDQWdJR1p2
Y21WaA0KWTJnZ0tDUnJJR2x1SUNSdkxrdGxlWE1wSUhzZ0pHaGJXM04wY21sdVoxMGthMTBnUFNCRGIyNTJaWEowVkc4dFQzSmta
WEpsWkVoaGMyaDBZV0pzWlNBa2Ixc2thMTBnZlFvZw0KSUNBZ0lDQWdJSEpsZEhWeWJpQWthQW9nSUNBZ2ZRb2dJQ0FnYVdZZ0tD
UnZJQzFwY3lCYlUzbHpkR1Z0TGsxaGJtRm5aVzFsYm5RdVFYVjBiMjFoZEdsdmJpNVFVME4xYzNSdg0KYlU5aWFtVmpkRjBwSUhz
S0lDQWdJQ0FnSUNBa2FDQTlJRnR2Y21SbGNtVmtYVUI3ZlFvZ0lDQWdJQ0FnSUdadmNtVmhZMmdnS0NSd0lHbHVJQ1J2TGxCVFQy
SnFaV04wTGxCeQ0KYjNCbGNuUnBaWE1wSUhzZ0pHaGJKSEF1VG1GdFpWMGdQU0JEYjI1MlpYSjBWRzh0VDNKa1pYSmxaRWhoYzJo
MFlXSnNaU0FrY0M1V1lXeDFaU0I5Q2lBZ0lDQWdJQ0FnY21WMA0KZFhKdUlDUm9DaUFnSUNCOUNpQWdJQ0JwWmlBb0pHOGdMV2x6
SUZ0VGVYTjBaVzB1UTI5c2JHVmpkR2x2Ym5NdVNVVnVkVzFsY21GaWJHVmRJQzFoYm1RZ0xXNXZkQ0FvSkc4Zw0KTFdseklGdHpk
SEpwYm1kZEtTa2dld29nSUNBZ0lDQWdJQ1JzYVhOMElEMGdRQ2dwQ2lBZ0lDQWdJQ0FnWm05eVpXRmphQ0FvSkdrZ2FXNGdKRzhw
SUhzZ0pHeHBjM1FnS3owZw0KTENBb1EyOXVkbVZ5ZEZSdkxVOXlaR1Z5WldSSVlYTm9kR0ZpYkdVZ0pHa3BJSDBLSUNBZ0lDQWdJ
Q0J5WlhSMWNtNGdKR3hwYzNRS0lDQWdJSDBLSUNBZ0lISmxkSFZ5YmlBaw0KYndwOUNncG1kVzVqZEdsdmJpQkhaWFF0VW1GM1RX
OWtaV3h6SUhzS0lDQWdJSFJ5ZVNCN0NpQWdJQ0FnSUNBZ0pISWdQU0JKYm5admEyVXRWMlZpVW1WeGRXVnpkQ0F0VlhKcA0KSUNn
aUpHRnpkSEpoYkM5Mk1TOXRiMlJsYkhNaUtTQXRWR2x0Wlc5MWRGTmxZeUExSUMxVmMyVkNZWE5wWTFCaGNuTnBibWNLSUNBZ0lD
QWdJQ0J5WlhSMWNtNGdKSEl1UTI5dQ0KZEdWdWRBb2dJQ0FnZlNCallYUmphQ0I3Q2lBZ0lDQWdJQ0FnY21WMGRYSnVJQ1J1ZFd4
c0NpQWdJQ0I5Q24wS0NtWjFibU4wYVc5dUlFZGxkQzFTWVhkRGIyMWliM01nZXdvZw0KSUNBZ0l5QlBJRUZ6ZEhKaGJFaDFZaUJ5
WlhOd2IyNWtaU0J2Y3lCa2IybHpJR05oYldsdWFHOXpPeUF2WTI5dFltOXpMM1l4TDIxdlpHVnNjeUJ6WldkMVpTQnZJSEJoWkhK
aA0KYnlCUGNHVnVRVWt1Q2lBZ0lDQm1iM0psWVdOb0lDZ2taWEFnYVc0Z1FDZ2lKR0Z6ZEhKaGJDOWpiMjFpYjNNdmRqRXZiVzlr
Wld4eklpd2dJaVJoYzNSeVlXd3ZZMjl0WW05eg0KTDNZeElpa3BJSHNLSUNBZ0lDQWdJQ0IwY25rZ2V3b2dJQ0FnSUNBZ0lDQWdJ
Q0FrY2lBOUlFbHVkbTlyWlMxWFpXSlNaWEYxWlhOMElDMVZjbWtnSkdWd0lDMVVhVzFsYjNWMA0KVTJWaklEVWdMVlZ6WlVKaGMy
bGpVR0Z5YzJsdVp3b2dJQ0FnSUNBZ0lDQWdJQ0JwWmlBb0pISXVRMjl1ZEdWdWRDa2dleUJ5WlhSMWNtNGdKSEl1UTI5dWRHVnVk
Q0I5Q2lBZw0KSUNBZ0lDQWdmU0JqWVhSamFDQjdmUW9nSUNBZ2ZRb2dJQ0FnY21WMGRYSnVJQ1J1ZFd4c0NuMEtDbVoxYm1OMGFX
OXVJRlZ3WkdGMFpTMVBjR1Z1WTI5a1pVTnZibVpwWnlnaw0KYlc5a1pXeHpVbUYzTENBa1kyOXRZbTl6VW1GM0tTQjdDaUFnSUNB
a2JHRmlaV3h6SUQwZ1FIc0tJQ0FnSUNBZ0lDQW5iblpwWkdsaEp5QWdJQ0FnSUQwZ0owNVdTVVJKUVNCTw0KU1UwbkNpQWdJQ0Fn
SUNBZ0oyOXdaVzVqYjJSbEp5QWdJQ0E5SUNkUGNHVnVRMjlrWlNjS0lDQWdJQ0FnSUNBbmRHOXJaVzVvWVhKaWIzSW5JRDBnSjFS
dmEyVnVTR0Z5WW05eQ0KSndvZ0lDQWdJQ0FnSUNkellXNWtZbUZ6WlNjZ0lDQWdQU0FuVTJGdVpFSmhjMlVuQ2lBZ0lDQWdJQ0Fn
SjNSdmEyVnVjbTkxZEdWeUp5QTlJQ2RVYjJ0bGJsSnZkWFJsY2ljSw0KSUNBZ0lDQWdJQ0FuYm5WdFpYTW5JQ0FnSUNBZ0lEMGdK
MDUxYldWekxtRnBKd29nSUNBZ0lDQWdJQ2RqWTI5a1pTY2dJQ0FnSUNBZ1BTQW5RME52WkdVbkNpQWdJQ0I5Q2dvZw0KSUNBZ2RI
SjVJSHNLSUNBZ0lDQWdJQ0FrYlc5a1pXeHpSR0YwWVNBOUlDUnRiMlJsYkhOU1lYY2dmQ0JEYjI1MlpYSjBSbkp2YlMxS2MyOXVD
aUFnSUNBZ0lDQWdKRzF2WkdWcw0KY3lBOUlFQW9KRzF2WkdWc2MwUmhkR0V1WkdGMFlTa0tJQ0FnSUNBZ0lDQnBaaUFvSkcxdlpH
VnNjeTVEYjNWdWRDQXRaWEVnTUNrZ2V3b2dJQ0FnSUNBZ0lDQWdJQ0JYY21sMA0KWlMxTWIyY2dKM05yYVhBNklFRnpkSEpoYkVo
MVlpQXZkakV2Ylc5a1pXeHpJSFpoZW1sdkp3b2dJQ0FnSUNBZ0lDQWdJQ0J5WlhSMWNtNGdKR1poYkhObENpQWdJQ0FnSUNBZw0K
ZlFvS0lDQWdJQ0FnSUNBaklFUmxaSFZ3YkdsallTQndiM0lnSjI1aGJXVW5JQ2hCYzNSeVlXeElkV0lnWlhod2IyVWdZMkZrWVNC
dGIyUmxiRzhnTW5nNklHbGtJR04xY25Sdg0KSUNzZ2FXUWdjSEpsWm1sNFlXUnZLUzRLSUNBZ0lDQWdJQ0FqSUUxaGJuUmxiU0J2
SUdSbElHbGtJRzFoYVhNZ1kzVnlkRzhnS0cxaGFYTWdiR2x0Y0c4Z2JtOGdjMlZzWlhSdg0KY2lCa2J5QlBjR1Z1UTI5a1pTa3VD
aUFnSUNBZ0lDQWdKSE5sWlc1T1lXMWxJRDBnUUh0OUNpQWdJQ0FnSUNBZ0pHUmxaSFZ3WldRZ1BTQkFLQ2tLSUNBZ0lDQWdJQ0Fr
WW5sTQ0KWlc0Z1BTQWtiVzlrWld4eklId2dVMjl5ZEMxUFltcGxZM1FnZXlBb0pGOHVhV1FnTFdGeklGdHpkSEpwYm1kZEtTNU1a
VzVuZEdnZ2ZRb2dJQ0FnSUNBZ0lHWnZjbVZoWTJnZw0KS0NSdElHbHVJQ1JpZVV4bGJpa2dld29nSUNBZ0lDQWdJQ0FnSUNCcFpp
QW9MVzV2ZENBa2JTNXBaQ2tnZXlCamIyNTBhVzUxWlNCOUNpQWdJQ0FnSUNBZ0lDQWdJQ1J1WVcxbA0KUzJWNUlEMGdhV1lnS0NS
dExtNWhiV1VwSUhzZ1czTjBjbWx1WjEwa2JTNXVZVzFsSUgwZ1pXeHpaU0I3SUZ0emRISnBibWRkSkcwdWFXUWdmUW9nSUNBZ0lD
QWdJQ0FnSUNCcA0KWmlBb0pITmxaVzVPWVcxbExrTnZiblJoYVc1elMyVjVLQ1J1WVcxbFMyVjVLU2tnZXlCamIyNTBhVzUxWlNC
OUNpQWdJQ0FnSUNBZ0lDQWdJQ1J6WldWdVRtRnRaVnNrYm1GdA0KWlV0bGVWMGdQU0FrZEhKMVpRb2dJQ0FnSUNBZ0lDQWdJQ0Fr
WkdWa2RYQmxaQ0FyUFNBa2JRb2dJQ0FnSUNBZ0lIMEtDaUFnSUNBZ0lDQWdKRzF2WkdWc2MwaGhjMmdnUFNCYg0KYjNKa1pYSmxa
RjFBZTMwS0lDQWdJQ0FnSUNCbWIzSmxZV05vSUNna2JTQnBiaUFrWkdWa2RYQmxaQ2tnZXdvZ0lDQWdJQ0FnSUNBZ0lDQWtZbUZ6
WlU1aGJXVWdQU0JwWmlBbw0KSkcwdWJtRnRaU2tnZXlBa2JTNXVZVzFsSUgwZ1pXeHpaU0I3SUNSdExtbGtJSDBLSUNBZ0lDQWdJ
Q0FnSUNBZ0pHOTNibVZ5SUQwZ2FXWWdLQ1J0TG05M2JtVmtYMko1S1NCNw0KSUNSdExtOTNibVZrWDJKNUlIMGdaV3h6WlNCN0lD
UnRMbkJ5YjNacFpHVnlJSDBLSUNBZ0lDQWdJQ0FnSUNBZ0pHeGhZbVZzSUQwZ0pHNTFiR3dLSUNBZ0lDQWdJQ0FnSUNBZw0KYVdZ
Z0tDUnZkMjVsY2lBdFlXNWtJQ1JzWVdKbGJITXVRMjl1ZEdGcGJuTkxaWGtvSkc5M2JtVnlLU2tnZXlBa2JHRmlaV3dnUFNBa2JH
RmlaV3h6V3lSdmQyNWxjbDBnZlFvZw0KSUNBZ0lDQWdJQ0FnSUNBa1pHbHpjR3hoZVU1aGJXVWdQU0JwWmlBb0pHeGhZbVZzS1NC
N0lDSWtZbUZ6WlU1aGJXVWdLQ1JzWVdKbGJDa2lJSDBnWld4elpTQjdJQ0lrWW1Geg0KWlU1aGJXVWlJSDBLSUNBZ0lDQWdJQ0Fn
SUNBZ0pHMXZaR1ZzYzBoaGMyaGJKRzB1YVdSZElEMGdRSHNnYm1GdFpTQTlJQ1JrYVhOd2JHRjVUbUZ0WlNCOUNpQWdJQ0FnSUNB
Zw0KZlFvS0lDQWdJQ0FnSUNBaklFTnZiV0p2Y3pvZ1IwVlVJQzlqYjIxaWIzTXZkakV2Ylc5a1pXeHpJQzArSUhzZ1pHRjBZVG9n
VzNzZ2FXUTZJQ0k4Ym05dFpTQmtieUJqYjIxaQ0KYno0aUxDQXVMaTRnZlYwZ2ZRb2dJQ0FnSUNBZ0lDUmpiMjFpYjNOSVlYTm9J
RDBnVzI5eVpHVnlaV1JkUUh0OUNpQWdJQ0FnSUNBZ2FXWWdLQ1J1ZFd4c0lDMXVaU0FrWTI5dA0KWW05elVtRjNJQzFoYm1RZ0pH
TnZiV0p2YzFKaGR5NVVjbWx0S0NrcElIc0tJQ0FnSUNBZ0lDQWdJQ0FnZEhKNUlIc0tJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ0lDUmpS
R0YwWVNBOQ0KSUNSamIyMWliM05TWVhjZ2ZDQkRiMjUyWlhKMFJuSnZiUzFLYzI5dUNpQWdJQ0FnSUNBZ0lDQWdJQ0FnSUNBa1kw
eHBjM1FnUFNCQUtDa0tJQ0FnSUNBZ0lDQWdJQ0FnSUNBZw0KSUdsbUlDZ2tiblZzYkNBdGJtVWdKR05FWVhSaExtUmhkR0VwSUhz
Z0pHTk1hWE4wSUQwZ1FDZ2tZMFJoZEdFdVpHRjBZU2tnZlFvZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnWld4eg0KWldsbUlDZ2tiblZz
YkNBdGJtVWdKR05FWVhSaExtTnZiV0p2Y3lrZ2V5QWtZMHhwYzNRZ1BTQkFLQ1JqUkdGMFlTNWpiMjFpYjNNcElIMEtJQ0FnSUNB
Z0lDQWdJQ0FnSUNBZw0KSUdWc2MyVnBaaUFvSkdORVlYUmhJQzFwY3lCYlUzbHpkR1Z0TGtGeWNtRjVYU2tnZXlBa1kweHBjM1Fn
UFNCQUtDUmpSR0YwWVNrZ2ZRb0tJQ0FnSUNBZ0lDQWdJQ0FnSUNBZw0KSUdadmNtVmhZMmdnS0NSaklHbHVJQ1JqVEdsemRDa2dl
d29nSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnSUNSamFXUWdQU0FrYm5Wc2JBb2dJQ0FnSUNBZ0lDQWdJQ0FnSUNBZw0KSUNBZ0lH
bG1JQ2drWXlBdGFYTWdXM04wY21sdVoxMHBJSHNnSkdOcFpDQTlJQ1JqSUgwS0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ0lDQmxi
SE5sYVdZZ0tDUmpMbWxrS1NCNw0KSUNSamFXUWdQU0JiYzNSeWFXNW5YU1JqTG1sa0lIMEtJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ0lD
QWdJQ0JsYkhObGFXWWdLQ1JqTG01aGJXVXBJSHNnSkdOcFpDQTlJRnR6ZEhKcA0KYm1kZEpHTXVibUZ0WlNCOUNpQWdJQ0FnSUNB
Z0lDQWdJQ0FnSUNBZ0lDQWdhV1lnS0MxdWIzUWdKR05wWkNrZ2V5QmpiMjUwYVc1MVpTQjlDaUFnSUNBZ0lDQWdJQ0FnSUNBZw0K
SUNBZ0lDQWdKR051WVcxbElEMGdhV1lnS0Nna1l5QXRhWE51YjNRZ1czTjBjbWx1WjEwcElDMWhibVFnSkdNdWJtRnRaU2tnZXlC
YmMzUnlhVzVuWFNSakxtNWhiV1VnZlNCbA0KYkhObElIc2dKR05wWkNCOUNpQWdJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdKR052
YldKdmMwaGhjMmhiSkdOcFpGMGdQU0JBZXlCdVlXMWxJRDBnSkdOdVlXMWxJSDBLSUNBZw0KSUNBZ0lDQWdJQ0FnSUNBZ0lIMEtJ
Q0FnSUNBZ0lDQWdJQ0FnZlNCallYUmphQ0I3Q2lBZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0JYY21sMFpTMU1iMmNnSW5kaGNtNDZJR1po
YkdoaA0KSUdGdklHeGxjaUJqYjIxaWIzTTZJQ1JmSWdvZ0lDQWdJQ0FnSUNBZ0lDQjlDaUFnSUNBZ0lDQWdmUW9LSUNBZ0lDQWdJ
Q0FrWTJabklEMGdXMjl5WkdWeVpXUmRRSHQ5Q2lBZw0KSUNBZ0lDQWdhV1lnS0ZSbGMzUXRVR0YwYUNBa1kyWm5VR0YwYUNrZ2V3
b2dJQ0FnSUNBZ0lDQWdJQ0IwY25rZ2V3b2dJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ0pISmhkeUE5SUVkbA0KZEMxRGIyNTBaVzUwSUNS
alptZFFZWFJvSUMxU1lYY2dMVVZ1WTI5a2FXNW5JRlZVUmpnS0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnSUdsbUlDZ2tjbUYzTGxSeWFX
MG9LU2tnZXdvZw0KSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnSUNSd1lYSnpaV1FnUFNBa2NtRjNJSHdnUTI5dWRtVnlkRVp5YjIw
dFNuTnZiZ29nSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnSUNSag0KWm1jZ1BTQkRiMjUyWlhKMFZHOHRUM0prWlhKbFpFaGhjMmgw
WVdKc1pTQWtjR0Z5YzJWa0NpQWdJQ0FnSUNBZ0lDQWdJQ0FnSUNCOUNpQWdJQ0FnSUNBZ0lDQWdJSDBnWTJGMA0KWTJnZ2V3b2dJ
Q0FnSUNBZ0lDQWdJQ0FnSUNBZ1YzSnBkR1V0VEc5bklDSjNZWEp1T2lCdmNHVnVZMjlrWlM1cWMyOXVJR052YlNCS1UwOU9JR2x1
ZG1Gc2FXUnZMQ0J5WldOeQ0KYVdGdVpHODZJQ1JmSWdvZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnSkdObVp5QTlJRnR2Y21SbGNtVmtY
VUI3ZlFvZ0lDQWdJQ0FnSUNBZ0lDQjlDaUFnSUNBZ0lDQWdmUW9nSUNBZw0KSUNBZ0lHbG1JQ2d0Ym05MElDUmpabWN1UTI5dWRH
RnBibk1vSjNCeWIzWnBaR1Z5Y3ljcElDMXZjaUFrWTJabld5ZHdjbTkyYVdSbGNuTW5YU0F0YVhOdWIzUWdXMU41YzNSbA0KYlM1
RGIyeHNaV04wYVc5dWN5NUpSR2xqZEdsdmJtRnllVjBwSUhzS0lDQWdJQ0FnSUNBZ0lDQWdKR05tWjFzbmNISnZkbWxrWlhKekox
MGdQU0JiYjNKa1pYSmxaRjFBZTMwSw0KSUNBZ0lDQWdJQ0I5Q2lBZ0lDQWdJQ0FnSkdWNGFYTjBhVzVuUzJWNUlEMGdKMkZ6ZEhK
aGJDMXNiMk5oYkNjS0lDQWdJQ0FnSUNCcFppQW9KR05tWjFzbmNISnZkbWxrWlhKeg0KSjEwdVEyOXVkR0ZwYm5Nb0oyRnpkSEpo
YkdoMVlpY3BLU0I3Q2lBZ0lDQWdJQ0FnSUNBZ0lDUndjbVYySUQwZ0pHTm1aMXNuY0hKdmRtbGtaWEp6SjExYkoyRnpkSEpoYkdo
MQ0KWWlkZENpQWdJQ0FnSUNBZ0lDQWdJR2xtSUNna2NISmxkaUF0YVhNZ1cxTjVjM1JsYlM1RGIyeHNaV04wYVc5dWN5NUpSR2xq
ZEdsdmJtRnllVjBnTFdGdVpDQWtjSEpsZGk1RA0KYjI1MFlXbHVjeWduYzJWMGRHbHVaM01uS1NBdFlXNWtJQ1J3Y21WMld5ZHpa
WFIwYVc1bmN5ZGRMa052Ym5SaGFXNXpLQ2RoY0dsTFpYa25LU2tnZXdvZ0lDQWdJQ0FnSUNBZw0KSUNBZ0lDQWdKR3NnUFNCYmMz
UnlhVzVuWFNSd2NtVjJXeWR6WlhSMGFXNW5jeWRkV3lkaGNHbExaWGtuWFFvZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnYVdZZ0tDUnJM
bFJ5YVcwbw0KS1NrZ2V5QWtaWGhwYzNScGJtZExaWGtnUFNBa2F5QjlDaUFnSUNBZ0lDQWdJQ0FnSUgwS0lDQWdJQ0FnSUNCOUNn
b2dJQ0FnSUNBZ0lDUmpabWRiSjNCeWIzWnBaR1Z5Y3lkZA0KV3lkaGMzUnlZV3hvZFdJblhTQTlJRnR2Y21SbGNtVmtYVUI3Q2lB
Z0lDQWdJQ0FnSUNBZ0lHNWhiV1VnSUNBZ0lEMGdKMEZ6ZEhKaGJFaDFZaUFvUzI5eVpTa25DaUFnSUNBZw0KSUNBZ0lDQWdJSEJo
WTJ0aFoyVWdJRDBnSjBCaGFTMXpaR3N2YjNCbGJtRnBMV052YlhCaGRHbGliR1VuQ2lBZ0lDQWdJQ0FnSUNBZ0lITmxkSFJwYm1k
eklEMGdXMjl5WkdWeQ0KWldSZFFIc0tJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ0lHSmhjMlZWVWt3Z1BTQWlKR0Z6ZEhKaGJDOTJNU0lL
SUNBZ0lDQWdJQ0FnSUNBZ0lDQWdJR0Z3YVV0bGVTQWdQU0FrWlhocA0KYzNScGJtZExaWGtLSUNBZ0lDQWdJQ0FnSUNBZ2ZRb2dJ
Q0FnSUNBZ0lDQWdJQ0J0YjJSbGJITWdJQ0E5SUNSdGIyUmxiSE5JWVhOb0NpQWdJQ0FnSUNBZ2ZRb0tJQ0FnSUNBZw0KSUNCcFpp
QW9KRzUxYkd3Z0xXVnhJQ1JqYjIxaWIzTlNZWGNwSUhzS0lDQWdJQ0FnSUNBZ0lDQWdJeUJPWVc4Z1kyOXVjMlZuZFdsMUlHeGxj
aUF2WTI5dFltOXpMM1l4SUc1bA0KYzNSbElHTnBZMnh2SUNoMGFXMWxiM1YwTDJWeWNtOHBPaUJ3Y21WelpYSjJZU0J2SUdKc2Iy
TnZJR0YwZFdGc0xnb2dJQ0FnSUNBZ0lIMGdaV3h6WldsbUlDZ2tZMjl0WW05eg0KU0dGemFDNURiM1Z1ZENBdFozUWdNQ2tnZXdv
Z0lDQWdJQ0FnSUNBZ0lDQWtZMlpuV3lkd2NtOTJhV1JsY25NblhWc25ZWE4wY21Gc2FIVmlMV052YldKdmN5ZGRJRDBnVzI5eQ0K
WkdWeVpXUmRRSHNLSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdJRzVoYldVZ0lDQWdJRDBnSjBGemRISmhiRWgxWWlCRGIyMWliM01uQ2lB
Z0lDQWdJQ0FnSUNBZ0lDQWdJQ0J3WVdOcg0KWVdkbElDQTlJQ2RBWVdrdGMyUnJMMjl3Wlc1aGFTMWpiMjF3WVhScFlteGxKd29n
SUNBZ0lDQWdJQ0FnSUNBZ0lDQWdjMlYwZEdsdVozTWdQU0JiYjNKa1pYSmxaRjFBZXdvZw0KSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdJ
Q0FnSUdKaGMyVlZVa3dnUFNBaUpHRnpkSEpoYkM5amIyMWliM012ZGpFaUNpQWdJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdZWEJw
UzJWNQ0KSUNBOUlDUmxlR2x6ZEdsdVowdGxlUW9nSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdmUW9nSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdi
VzlrWld4eklDQWdQU0FrWTI5dFltOXpTR0Z6YUFvZw0KSUNBZ0lDQWdJQ0FnSUNCOUNpQWdJQ0FnSUNBZ2ZTQmxiSE5sYVdZZ0tD
UmpabWRiSjNCeWIzWnBaR1Z5Y3lkZExrTnZiblJoYVc1ektDZGhjM1J5WVd4b2RXSXRZMjl0WW05eg0KSnlrcElIc0tJQ0FnSUNB
Z0lDQWdJQ0FnSXlCUElFRnpkSEpoYkVoMVlpQnlaWE53YjI1a1pYVWdaU0JoSUd4cGMzUmhJR1JsSUdOdmJXSnZjeUJsYzNSaElI
WmhlbWxoT2lCeQ0KWlcxdmRtVWdieUJpYkc5amJ5QmhiblJwWjI4dUNpQWdJQ0FnSUNBZ0lDQWdJQ1JqWm1kYkozQnliM1pwWkdW
eWN5ZGRMbEpsYlc5MlpTZ25ZWE4wY21Gc2FIVmlMV052YldKdg0KY3ljcENpQWdJQ0FnSUNBZ2ZRb0tJQ0FnSUNBZ0lDQWtZMlpu
UkdseUlEMGdVM0JzYVhRdFVHRjBhQ0FrWTJablVHRjBhQ0F0VUdGeVpXNTBDaUFnSUNBZ0lDQWdhV1lnS0MxdQ0KYjNRZ0tGUmxj
M1F0VUdGMGFDQWtZMlpuUkdseUtTa2dleUJPWlhjdFNYUmxiU0F0U1hSbGJWUjVjR1VnUkdseVpXTjBiM0o1SUMxUVlYUm9JQ1Jq
Wm1kRWFYSWdMVVp2Y21ObA0KSUh3Z1QzVjBMVTUxYkd3Z2ZRb2dJQ0FnSUNBZ0lDUnFjMjl1VDNWMElEMGdKR05tWnlCOElFTnZi
blpsY25SVWJ5MUtjMjl1SUMxRVpYQjBhQ0F5TUFvZ0lDQWdJQ0FnSUNSMA0KYlhBZ1BTQWtZMlpuVUdGMGFDQXJJQ2N1WVhOMGNt
RnNMblJ0Y0NjS0lDQWdJQ0FnSUNBa2RYUm1PRTV2UW05dElEMGdUbVYzTFU5aWFtVmpkQ0JUZVhOMFpXMHVWR1Y0ZEM1Vg0KVkVZ
NFJXNWpiMlJwYm1jZ0pHWmhiSE5sQ2lBZ0lDQWdJQ0FnVzFONWMzUmxiUzVKVHk1R2FXeGxYVG82VjNKcGRHVkJiR3hVWlhoMEtD
UjBiWEFzSUNScWMyOXVUM1YwTENBaw0KZFhSbU9FNXZRbTl0S1FvZ0lDQWdJQ0FnSUUxdmRtVXRTWFJsYlNBdFVHRjBhQ0FrZEcx
d0lDMUVaWE4wYVc1aGRHbHZiaUFrWTJablVHRjBhQ0F0Um05eVkyVUtJQ0FnSUNBZw0KSUNCWGNtbDBaUzFNYjJjZ0tDSnplVzVq
T2lCN01IMGdiVzlrWld4dmN5QmxJSHN4ZlNCamIyMWliM01nWjNKaGRtRmtiM01pSUMxbUlDUnRiMlJsYkhOSVlYTm9Ma052ZFc1
MA0KTENBa1kyOXRZbTl6U0dGemFDNURiM1Z1ZENrS0lDQWdJQ0FnSUNCeVpYUjFjbTRnSkhSeWRXVUtJQ0FnSUgwZ1kyRjBZMmdn
ZXdvZ0lDQWdJQ0FnSUZkeWFYUmxMVXh2WnlBaQ0KWlhKeWJ5QnVieUJ6ZVc1ak9pQWtYeUlLSUNBZ0lDQWdJQ0J5WlhSMWNtNGdK
R1poYkhObENpQWdJQ0I5Q24wS0NsZHlhWFJsTFV4dlp5QW5kMkYwWTJobGNpQnpkR0Z5ZEdWaw0KSUNodGIyUmxiRzl6SUNzZ1ky
OXRZbTl6S1NjS0pHeGhjM1JJWVhOb0lEMGdKeWNLQ25SeWVTQjdDaUFnSUNCM2FHbHNaU0FvSkhSeWRXVXBJSHNLSUNBZ0lDQWdJ
Q0FrY21GMw0KSUQwZ1IyVjBMVkpoZDAxdlpHVnNjd29nSUNBZ0lDQWdJQ1JqYjIxaWIzTlNZWGNnUFNCSFpYUXRVbUYzUTI5dFlt
OXpDaUFnSUNBZ0lDQWdhV1lnS0NSdWRXeHNJQzF1WlNBaw0KY21GM0tTQjdDaUFnSUNBZ0lDQWdJQ0FnSUNNZ1NHRnphQ0JrYnlC
amIyNTBaWFZrYnlCcWRXNTBieUFvYlc5a1pXeHZjeUFySUdOdmJXSnZjeWtnY0hKaElHUmxkR1ZqZEdGeQ0KSUhGMVlXeHhkV1Z5
SUcxMVpHRnVZMkVLSUNBZ0lDQWdJQ0FnSUNBZ0pHTnZiV0pwYm1Wa0lEMGdKSEpoZHlBcklDSmdiaTB0TFVOUFRVSlBVeTB0TFdC
dUlpQXJJQ2drWTI5dA0KWW05elVtRjNJQzFoY3lCYmMzUnlhVzVuWFNrS0lDQWdJQ0FnSUNBZ0lDQWdKRzFrTlNBOUlGdFRlWE4w
WlcwdVUyVmpkWEpwZEhrdVEzSjVjSFJ2WjNKaGNHaDVMazFFTlYwNg0KT2tOeVpXRjBaU2dwQ2lBZ0lDQWdJQ0FnSUNBZ0lDUm9Z
WE5vSUQwZ1cxTjVjM1JsYlM1Q2FYUkRiMjUyWlhKMFpYSmRPanBVYjFOMGNtbHVaeWdrYldRMUxrTnZiWEIxZEdWSQ0KWVhOb0tG
dFRlWE4wWlcwdVZHVjRkQzVGYm1OdlpHbHVaMTA2T2xWVVJqZ3VSMlYwUW5sMFpYTW9KR052YldKcGJtVmtLU2twTGxKbGNHeGhZ
MlVvSnkwbkxDQW5KeWtLSUNBZw0KSUNBZ0lDQWdJQ0FnSkcxa05TNUVhWE53YjNObEtDa0tDaUFnSUNBZ0lDQWdJQ0FnSUdsbUlD
Z2thR0Z6YUNBdGJtVWdKR3hoYzNSSVlYTm9LU0I3Q2lBZ0lDQWdJQ0FnSUNBZw0KSUNBZ0lDQWtiMnhrSUQwZ0pHeGhjM1JJWVhO
b0NpQWdJQ0FnSUNBZ0lDQWdJQ0FnSUNCcFppQW9WWEJrWVhSbExVOXdaVzVqYjJSbFEyOXVabWxuSUNSeVlYY2dKR052YldKdg0K
YzFKaGR5a2dld29nSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnSUNSc1lYTjBTR0Z6YUNBOUlDUm9ZWE5vQ2lBZ0lDQWdJQ0FnSUNB
Z0lDQWdJQ0FnSUNBZ2FXWWdLQ1J2YkdRZw0KTFdWeElDY25LU0I3Q2lBZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdJRmR5
YVhSbExVeHZaeUFuY0hKcGJXVnBjbThnYzNsdVl5QmhjRzl6SUdKdmIzUW5DaUFnSUNBZw0KSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdm
U0JsYkhObElIc0tJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ1YzSnBkR1V0VEc5bklDZ2liVzlrWld4dmN5OWpiMjFp
YjNNZw0KYlhWa1lYSmhiVG9nYUdGemFDQjdNSDBnTFQ0Z2V6RjlJaUF0WmlBa2IyeGtMbE4xWW5OMGNtbHVaeWd3TERncExDQWth
R0Z6YUM1VGRXSnpkSEpwYm1jb01DdzRLU2tLSUNBZw0KSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0I5Q2lBZ0lDQWdJQ0FnSUNBZ0lD
QWdJQ0I5Q2lBZ0lDQWdJQ0FnSUNBZ0lIMEtJQ0FnSUNBZ0lDQjlDaUFnSUNBZ0lDQWdVM1JoY25RdA0KVTJ4bFpYQWdMVk5sWTI5
dVpITWdKSEJ2Ykd4VFpXTnZibVJ6Q2lBZ0lDQjlDbjBnWm1sdVlXeHNlU0I3Q2lBZ0lDQWtiWFYwWlhndVVtVnNaV0Z6WlUxMWRH
VjRLQ2tLSUNBZw0KSUNSdGRYUmxlQzVFYVhOd2IzTmxLQ2tLZlFvPQ0KI19fQVNUUkFMX1BTMV9FTkRfXw0KDQojX19BU1RSQUxf
QURNSU5fUFJPWFlfQkVHSU5fXw0KSXlCaGMzUnlZV3d0WVdSdGFXNHRjSEp2ZUhrdWNITXhJQ2h3Y205NGVTQnNiMk5oYkNCa1lT
QmhZbUVnUTI5dWRHRnpJR1J2SUhCc2RXZHBiaUJyYjNKbExXRnpkSEpoYkdoMQ0KWWkxM2FYcGhjbVFwQ2lNZ1JYTmpkWFJoSUdW
dElERXlOeTR3TGpBdU1UbzBNVGs1TVNCbElISmxjR0Z6YzJFZ1lTQmhiR3h2ZDJ4cGMzUWdMMkZ3YVM5aGMzUnlZV3d2S2lCdw0K
WVhKaElHOGdZV1J0YVc0Z1pHOEtJeUJCYzNSeVlXeElkV0lnWlcwZ01USTNMakF1TUM0eE9qUXpNVGtnWTI5dElFOXlhV2RwYmlC
c2IyOXdZbUZqYXlBb2J5QmhaRzFwYmlCeQ0KWldwbGFYUmhJRzhnVDNKcFoybHVJR1J2Q2lNZ2NtVnVaR1Z5WlhJZ1pHOGdTMjl5
WlNrdUlFNWhieUJrWlhCbGJtUmxJR1J2SUdSaFpXMXZiaUJrYnlCTGIzSmxJRzVsYlNCaw0KWlNCRU9seExiM0psWEhOdmRYSmpa
VG9LSXlCbWRXNWphVzl1WVNCamIyMGdjWFZoYkhGMVpYSWdTMjl5WlNBeExqQXVNakFySUhObGJTQnlaV052YlhCcGJHRnlJRzhn
UzI5eQ0KWlM1bGVHVXVDaU1LSXlCSmJuTjBZV3hoWkc4Z2NHVnNieUJwYm5OMFlXeHNMWGRoZEdOb1pYSXVZbUYwSUM4Z2FXNXpk
R0ZzYkM1aVlYUWdaVzBnSlV4UFEwRk1RVkJRUkVGVQ0KUVNWY1FYTjBjbUZzU0hWaVYyRjBZMmhsY2dvaklHVWdhVzVwWTJsaFpH
OGdibThnYkc5bmIyNGdjR1ZzYnlCaGRHRnNhRzhnUVhOMGNtRnNTSFZpUVdSdGFXNVFjbTk0ZVM1cw0KYm1zZ2JtOGdVM1JoY25S
MWNDNEtJeUJOWlhOdFlTQndiMnhwZEdsallTQmtieUJ3Y205NGVTQmtieUJrWVdWdGIyNDZJRWh2YzNRZ2JHOXZjR0poWTJzc0lF
OXlhV2RwYmlCdw0KWlhKdGFYUnBaRzhnS0c1MWJHd3NDaU1nWm1sc1pUb3ZMeXdnWVhCd09pOHZMQ0J2WXpvdkx5d2diM0JsYm1O
dlpHVTZMeThzSUhSaGRYSnBPaTh2SUc5MUlHaDBkSEFnYkc5dg0KY0dKaFkyc3BMQ0JoYkd4dmQyeHBjM1FLSXlCbGMzUnlhWFJo
SUdSbElISnZkR0Z6SUdVZ2RHOXJaVzRnWVdSdGFXNGdLRUZUVkZKQlRGOUJSRTFKVGw5VVQwdEZUaWtnYzI4Zw0KYm04Z2RYQnpk
SEpsWVcwdUNpTUtJeUJXWVhKcFlYWmxhWE1nWkdVZ1lXMWlhV1Z1ZEdVZ2IzQmphVzl1WVdseklDaDBaWE4wWlM5a1pYQjFjbUZq
WVc4cE9nb2pJQ0FnUVZOVQ0KVWtGTVgxQlNUMWhaWDFCUFVsUWdLRFF4T1RreEtTd2dRVk5VVWtGTVgwRkVUVWxPWDFCUFVsUWdL
RFF6TVRrcExDQkJVMVJTUVV4ZlFVUk5TVTVmVkU5TFJVNHNDaU1nSUNCQg0KVTFSU1FVeGZVRkpQV0ZsZlJFVkNWVWM5TVM0S0Np
UkZjbkp2Y2tGamRHbHZibEJ5WldabGNtVnVZMlVnUFNBblUzUnZjQ2NLQ2lSd2IzSjBJRDBnTkRFNU9URUtKSFZ3YzNSeQ0KWldG
dElEMGdORE14T1FwcFppQW9KR1Z1ZGpwQlUxUlNRVXhmVUZKUFdGbGZVRTlTVkNBdGJXRjBZMmdnSjE1Y1pDc2tKeWtnZXlBa2NH
OXlkQ0E5SUZ0cGJuUmRKR1Z1ZGpwQg0KVTFSU1FVeGZVRkpQV0ZsZlVFOVNWQ0I5Q21sbUlDZ2taVzUyT2tGVFZGSkJURjlCUkUx
SlRsOVFUMUpVSUMxdFlYUmphQ0FuWGx4a0t5UW5LU0I3SUNSMWNITjBjbVZoYlNBOQ0KSUZ0cGJuUmRKR1Z1ZGpwQlUxUlNRVXhm
UVVSTlNVNWZVRTlTVkNCOUNpUmtaV0oxWnlBOUlDZ2taVzUyT2tGVFZGSkJURjlRVWs5WVdWOUVSVUpWUnlBdFpYRWdKekVuS1Fv
Sw0KSkd4dlowUnBjaUE5SUVwdmFXNHRVR0YwYUNBa1pXNTJPa3hQUTBGTVFWQlFSRUZVUVNBblFYTjBjbUZzU0hWaVYyRjBZMmhs
Y2ljS2FXWWdLQzF1YjNRZ0pHVnVkanBNVDBOQg0KVEVGUVVFUkJWRUVwSUhzZ0pHeHZaMFJwY2lBOUlFcHZhVzR0VUdGMGFDQWta
VzUyT2xSRlRWQWdKMEZ6ZEhKaGJFaDFZbGRoZEdOb1pYSW5JSDBLZEhKNUlIc2dhV1lnS0MxdQ0KYjNRZ0tGUmxjM1F0VUdGMGFD
QWtiRzluUkdseUtTa2dleUJPWlhjdFNYUmxiU0F0U1hSbGJWUjVjR1VnUkdseVpXTjBiM0o1SUMxUVlYUm9JQ1JzYjJkRWFYSWdM
VVp2Y21ObA0KSUh3Z1QzVjBMVTUxYkd3Z2ZTQjlJR05oZEdOb0lIdDlDaVJzYjJkUVlYUm9JRDBnU205cGJpMVFZWFJvSUNSc2Iy
ZEVhWElnSjJGemRISmhiQzFoWkcxcGJpMXdjbTk0ZVM1cw0KYjJjbkNnb2tjMjkxY21ObElEMGdRQ2NLZFhOcGJtY2dVM2x6ZEdW
dE93cDFjMmx1WnlCVGVYTjBaVzB1UTI5c2JHVmpkR2x2Ym5NdVIyVnVaWEpwWXpzS2RYTnBibWNnVTNseg0KZEdWdExrZHNiMkpo
YkdsNllYUnBiMjQ3Q25WemFXNW5JRk41YzNSbGJTNUpUenNLZFhOcGJtY2dVM2x6ZEdWdExrNWxkRHNLZFhOcGJtY2dVM2x6ZEdW
dExrNWxkQzVUYjJOcg0KWlhSek93cDFjMmx1WnlCVGVYTjBaVzB1VkdWNGREc0tkWE5wYm1jZ1UzbHpkR1Z0TGxSb2NtVmhaR2x1
WnpzS2RYTnBibWNnVTNsemRHVnRMbGRsWWk1VFkzSnBjSFF1VTJWeQ0KYVdGc2FYcGhkR2x2YmpzS0NtNWhiV1Z6Y0dGalpTQkJj
M1J5WVd4TWIyTmhiRkJ5YjNoNUNuc0tJQ0FnSUhCMVlteHBZeUJ6ZEdGMGFXTWdZMnhoYzNNZ1UyVnlkbVZ5Q2lBZw0KSUNCN0Np
QWdJQ0FnSUNBZ2MzUmhkR2xqSUhKbFlXUnZibXg1SUhOMGNtbHVaMXRkSUZCeWIzWnBaR1Z5Y3lBOUlHNWxkeUJ6ZEhKcGJtZGJY
U0I3Q2lBZ0lDQWdJQ0FnSUNBZw0KSUNKdmNHVnVZMjlrWlNJc0lDSjBiMnRsYm1oaGNtSnZjaUlzSUNKdWRtbGthV0VpTENBaWMy
RnVaR0poYzJVaUxDQWlkRzlyWlc1eWIzVjBaWElpTENBaWJuVnRaWE1pTENBaQ0KWTJOdlpHVWlDaUFnSUNBZ0lDQWdmVHNLSUNB
Z0lDQWdJQ0JqYjI1emRDQnBiblFnVFdGNFFtOWtlU0E5SURJMU5pQXFJREV3TWpRN0NpQWdJQ0FnSUNBZ1kyOXVjM1FnYVc1MA0K
SUUxaGVGSmxjM0J2Ym5ObElEMGdOQ0FxSURFd01qUWdLaUF4TURJME93b2dJQ0FnSUNBZ0lHTnZibk4wSUdsdWRDQlFjbTk0ZVZS
cGJXVnZkWFJOY3lBOUlERTFNREF3T3dvZw0KSUNBZ0lDQWdJR052Ym5OMElHbHVkQ0JNYjJkcGJsUnBiV1Z2ZFhSTmN5QTlJRFF3
TURBd093b0tJQ0FnSUNBZ0lDQnpkR0YwYVdNZ2FXNTBJSFZ3YzNSeVpXRnRVRzl5ZENBOQ0KSURRek1UazdDaUFnSUNBZ0lDQWdj
M1JoZEdsaklITjBjbWx1WnlCc2IyZFFZWFJvSUQwZ0lpSTdDaUFnSUNBZ0lDQWdjM1JoZEdsaklHSnZiMndnWkdWaWRXY2dQU0Jt
WVd4eg0KWlRzS0lDQWdJQ0FnSUNCemRHRjBhV01nY21WaFpHOXViSGtnYjJKcVpXTjBJR3h2WjB4dlkyc2dQU0J1WlhjZ2IySnFa
V04wS0NrN0Nnb2dJQ0FnSUNBZ0lITjBZWFJwWXlCMg0KYjJsa0lFeHZaeWh6ZEhKcGJtY2diWE5uS1FvZ0lDQWdJQ0FnSUhzS0lD
QWdJQ0FnSUNBZ0lDQWdhV1lnS0hOMGNtbHVaeTVKYzA1MWJHeFBja1Z0Y0hSNUtHeHZaMUJoZEdncA0KS1NCeVpYUjFjbTQ3Q2lB
Z0lDQWdJQ0FnSUNBZ0lIUnllUW9nSUNBZ0lDQWdJQ0FnSUNCN0NpQWdJQ0FnSUNBZ0lDQWdJQ0FnSUNCc2IyTnJJQ2hzYjJkTWIy
TnJLUW9nSUNBZw0KSUNBZ0lDQWdJQ0FnSUNBZ2V3b2dJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdJRVpwYkdVdVFYQndaVzVrUVd4
c1ZHVjRkQ2hzYjJkUVlYUm9MQW9nSUNBZ0lDQWdJQ0FnSUNBZw0KSUNBZ0lDQWdJQ0FnSUNBaVd5SWdLeUJFWVhSbFZHbHRaUzVP
YjNjdVZHOVRkSEpwYm1jb0lubDVlWGt0VFUwdFpHUWdTRWc2YlcwNmMzTWlLU0FySUNKZElDSWdLeUJ0YzJjZw0KS3lBaVhISmNi
aUlzQ2lBZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdJRzVsZHlCVlZFWTRSVzVqYjJScGJtY29abUZzYzJVcEtUc0tJQ0Fn
SUNBZ0lDQWdJQ0FnSUNBZw0KSUgwS0lDQWdJQ0FnSUNBZ0lDQWdmUW9nSUNBZ0lDQWdJQ0FnSUNCallYUmphQ0I3SUgwS0lDQWdJ
Q0FnSUNCOUNnb2dJQ0FnSUNBZ0lIQjFZbXhwWXlCemRHRjBhV01nYVc1MA0KSUZKMWJpaHBiblFnY0c5eWRDd2dhVzUwSUhWd2Mz
UnlaV0Z0TENCemRISnBibWNnYkc5blJtbHNaU3dnWW05dmJDQmtaV0oxWjB4dlp5a0tJQ0FnSUNBZ0lDQjdDaUFnSUNBZw0KSUNB
Z0lDQWdJSFZ3YzNSeVpXRnRVRzl5ZENBOUlIVndjM1J5WldGdE93b2dJQ0FnSUNBZ0lDQWdJQ0JzYjJkUVlYUm9JRDBnYkc5blJt
bHNaVHNLSUNBZ0lDQWdJQ0FnSUNBZw0KWkdWaWRXY2dQU0JrWldKMVoweHZaenNLQ2lBZ0lDQWdJQ0FnSUNBZ0lHSnZiMndnWTNK
bFlYUmxaQ0E5SUdaaGJITmxPd29nSUNBZ0lDQWdJQ0FnSUNCTmRYUmxlQ0J0ZFhSbA0KZUNBOUlHNWxkeUJOZFhSbGVDaDBjblZs
TENBaVIyeHZZbUZzWEZ4QmMzUnlZV3hJZFdKQlpHMXBibEJ5YjNoNUxTSWdLeUJ3YjNKMExsUnZVM1J5YVc1bktFTjFiSFIxY21W
Sg0KYm1adkxrbHVkbUZ5YVdGdWRFTjFiSFIxY21VcExDQnZkWFFnWTNKbFlYUmxaQ2s3Q2lBZ0lDQWdJQ0FnSUNBZ0lHbG1JQ2do
WTNKbFlYUmxaQ2tLSUNBZ0lDQWdJQ0FnSUNBZw0KZXdvZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnY21WMGRYSnVJREE3Q2lBZ0lDQWdJ
Q0FnSUNBZ0lIMEtJQ0FnSUNBZ0lDQWdJQ0FnVkdOd1RHbHpkR1Z1WlhJZ2JHbHpkR1Z1WlhJZw0KUFNCdWRXeHNPd29nSUNBZ0lD
QWdJQ0FnSUNCMGNua0tJQ0FnSUNBZ0lDQWdJQ0FnZXdvZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnYkdsemRHVnVaWElnUFNCdVpYY2dW
R053VEdseg0KZEdWdVpYSW9TVkJCWkdSeVpYTnpMa3h2YjNCaVlXTnJMQ0J3YjNKMEtUc0tJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ0lH
eHBjM1JsYm1WeUxsTjBZWEowS0NrN0NpQWdJQ0FnSUNBZw0KSUNBZ0lDQWdJQ0JNYjJjb0lteHBjM1JsYm1sdVp5QnZiaUF4TWpj
dU1DNHdMakU2SWlBcklIQnZjblFnS3lBaUlDMCtJREV5Tnk0d0xqQXVNVG9pSUNzZ2RYQnpkSEpsWVcwcA0KT3dvZ0lDQWdJQ0Fn
SUNBZ0lDQWdJQ0FnZDJocGJHVWdLSFJ5ZFdVcENpQWdJQ0FnSUNBZ0lDQWdJQ0FnSUNCN0NpQWdJQ0FnSUNBZ0lDQWdJQ0FnSUNB
Z0lDQWdWR053UTJ4cA0KWlc1MElHTnNhV1Z1ZENBOUlHeHBjM1JsYm1WeUxrRmpZMlZ3ZEZSamNFTnNhV1Z1ZENncE93b2dJQ0Fn
SUNBZ0lDQWdJQ0FnSUNBZ0lDQWdJRlJvY21WaFpGQnZiMnd1VVhWbA0KZFdWVmMyVnlWMjl5YTBsMFpXMG9TR0Z1Wkd4bFEyeHBa
VzUwTENCamJHbGxiblFwT3dvZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnZlFvZ0lDQWdJQ0FnSUNBZ0lDQjlDaUFnSUNBZw0KSUNBZ0lD
QWdJR05oZEdOb0lDaEZlR05sY0hScGIyNGdaWGdwQ2lBZ0lDQWdJQ0FnSUNBZ0lIc0tJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ0lFeHZa
eWdpWm1GMFlXdzZJQ0lnS3lCbA0KZUM1TlpYTnpZV2RsS1RzS0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnSUhSeWVTQjdJR2xtSUNoc2FY
TjBaVzVsY2lBaFBTQnVkV3hzS1NCc2FYTjBaVzVsY2k1VGRHOXdLQ2s3SUgwZw0KWTJGMFkyZ2dleUI5Q2lBZ0lDQWdJQ0FnSUNB
Z0lDQWdJQ0J5WlhSMWNtNGdNanNLSUNBZ0lDQWdJQ0FnSUNBZ2ZRb2dJQ0FnSUNBZ0lIMEtDaUFnSUNBZ0lDQWdjM1JoZEdsag0K
SUdKdmIyd2dTWE5CYkd4dmQyVmtTRzl6ZENoemRISnBibWNnYUc5emRDa0tJQ0FnSUNBZ0lDQjdDaUFnSUNBZ0lDQWdJQ0FnSUds
bUlDaHpkSEpwYm1jdVNYTk9kV3hzVDNKRg0KYlhCMGVTaG9iM04wS1NrZ2NtVjBkWEp1SUhSeWRXVTdDaUFnSUNBZ0lDQWdJQ0Fn
SUhOMGNtbHVaeUJzYjNjZ1BTQm9iM04wTGxSeWFXMG9LUzVVYjB4dmQyVnlTVzUyWVhKcA0KWVc1MEtDazdDaUFnSUNBZ0lDQWdJ
Q0FnSUdsdWRDQmpiMnh2YmlBOUlHeHZkeTVKYm1SbGVFOW1LQ2M2SnlrN0NpQWdJQ0FnSUNBZ0lDQWdJSE4wY21sdVp5QnVZVzFs
SUQwZw0KWTI5c2IyNGdQajBnTUNBL0lHeHZkeTVUZFdKemRISnBibWNvTUN3Z1kyOXNiMjRwSURvZ2JHOTNPd29nSUNBZ0lDQWdJ
Q0FnSUNCcFppQW9ibUZ0WlNBaFBTQWlNVEkzTGpBdQ0KTUM0eElpQW1KaUJ1WVcxbElDRTlJQ0pzYjJOaGJHaHZjM1FpS1NCeVpY
UjFjbTRnWm1Gc2MyVTdDaUFnSUNBZ0lDQWdJQ0FnSUdsbUlDaGpiMnh2YmlBK1BTQXdLUW9nSUNBZw0KSUNBZ0lDQWdJQ0I3Q2lB
Z0lDQWdJQ0FnSUNBZ0lDQWdJQ0J6ZEhKcGJtY2djQ0E5SUd4dmR5NVRkV0p6ZEhKcGJtY29ZMjlzYjI0Z0t5QXhLVHNLSUNBZ0lD
QWdJQ0FnSUNBZw0KSUNBZ0lHbG1JQ2h3TGt4bGJtZDBhQ0E4SURFZ2ZId2djQzVNWlc1bmRHZ2dQaUExS1NCeVpYUjFjbTRnWm1G
c2MyVTdDaUFnSUNBZ0lDQWdJQ0FnSUNBZ0lDQm1iM0lnS0dsdQ0KZENCcElEMGdNRHNnYVNBOElIQXVUR1Z1WjNSb095QnBLeXNw
Q2lBZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0I3Q2lBZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ2FXWWdLSEJiYVYwZw0KUENBbk1DY2dm
SHdnY0Z0cFhTQStJQ2M1SnlrZ2NtVjBkWEp1SUdaaGJITmxPd29nSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdmUW9nSUNBZ0lDQWdJQ0Fn
SUNCOUNpQWdJQ0FnSUNBZw0KSUNBZ0lISmxkSFZ5YmlCMGNuVmxPd29nSUNBZ0lDQWdJSDBLQ2lBZ0lDQWdJQ0FnYzNSaGRHbGpJ
R0p2YjJ3Z1NYTkJiR3h2ZDJWa1QzSnBaMmx1S0hOMGNtbHVaeUJ2Y21sbg0KYVc0cENpQWdJQ0FnSUNBZ2V3b2dJQ0FnSUNBZ0lD
QWdJQ0JwWmlBb2MzUnlhVzVuTGtselRuVnNiRTl5Ulcxd2RIa29iM0pwWjJsdUtTa2djbVYwZFhKdUlIUnlkV1U3Q2lBZw0KSUNB
Z0lDQWdJQ0FnSUhOMGNtbHVaeUJzYjNjZ1BTQnZjbWxuYVc0dVZISnBiU2dwTGxSdlRHOTNaWEpKYm5aaGNtbGhiblFvS1RzS0lD
QWdJQ0FnSUNBZ0lDQWdhV1lnS0d4dg0KZHlBOVBTQWliblZzYkNJcElISmxkSFZ5YmlCMGNuVmxPd29nSUNBZ0lDQWdJQ0FnSUNC
cFppQW9iRzkzTGxOMFlYSjBjMWRwZEdnb0ltWnBiR1U2THk4aUxDQlRkSEpwYm1kRA0KYjIxd1lYSnBjMjl1TGs5eVpHbHVZV3dw
S1NCeVpYUjFjbTRnZEhKMVpUc0tJQ0FnSUNBZ0lDQWdJQ0FnYVdZZ0tHeHZkeTVUZEdGeWRITlhhWFJvS0NKaGNIQTZMeThpTENC
VA0KZEhKcGJtZERiMjF3WVhKcGMyOXVMazl5WkdsdVlXd3BLU0J5WlhSMWNtNGdkSEoxWlRzS0lDQWdJQ0FnSUNBZ0lDQWdhV1ln
S0d4dmR5NVRkR0Z5ZEhOWGFYUm9LQ0p2WXpvdg0KTHlJc0lGTjBjbWx1WjBOdmJYQmhjbWx6YjI0dVQzSmthVzVoYkNrcElISmxk
SFZ5YmlCMGNuVmxPd29nSUNBZ0lDQWdJQ0FnSUNCcFppQW9iRzkzTGxOMFlYSjBjMWRwZEdnbw0KSW05d1pXNWpiMlJsT2k4dklp
d2dVM1J5YVc1blEyOXRjR0Z5YVhOdmJpNVBjbVJwYm1Gc0tTa2djbVYwZFhKdUlIUnlkV1U3Q2lBZ0lDQWdJQ0FnSUNBZ0lHbG1J
Q2hzYjNjdQ0KVTNSaGNuUnpWMmwwYUNnaWRHRjFjbWs2THk4aUxDQlRkSEpwYm1kRGIyMXdZWEpwYzI5dUxrOXlaR2x1WVd3cEtT
QnlaWFIxY200Z2RISjFaVHNLSUNBZ0lDQWdJQ0FnSUNBZw0KYVdZZ0tHeHZkeTVUZEdGeWRITlhhWFJvS0NKb2RIUndPaTh2TVRJ
M0xqQXVNQzR4T2lJc0lGTjBjbWx1WjBOdmJYQmhjbWx6YjI0dVQzSmthVzVoYkNrZ2ZId2diRzkzTGxOMA0KWVhKMGMxZHBkR2dv
SW1oMGRIQTZMeTlzYjJOaGJHaHZjM1E2SWl3Z1UzUnlhVzVuUTI5dGNHRnlhWE52Ymk1UGNtUnBibUZzS1NrS0lDQWdJQ0FnSUNB
Z0lDQWdld29nSUNBZw0KSUNBZ0lDQWdJQ0FnSUNBZ2MzUnlhVzVuSUhKbGMzUWdQU0JzYjNjdVUzVmljM1J5YVc1bktHeHZkeTVK
Ym1SbGVFOW1LQ0k2THk4aUxDQlRkSEpwYm1kRGIyMXdZWEpwYzI5dQ0KTGs5eVpHbHVZV3dwSUNzZ015azdDaUFnSUNBZ0lDQWdJ
Q0FnSUNBZ0lDQnBiblFnWTI5c2IyNGdQU0J5WlhOMExrbHVaR1Y0VDJZb0p6b25LVHNLSUNBZ0lDQWdJQ0FnSUNBZw0KSUNBZ0lH
bG1JQ2hqYjJ4dmJpQThQU0F3SUh4OElHTnZiRzl1SUNFOUlISmxjM1F1VEdGemRFbHVaR1Y0VDJZb0p6b25LU2tnY21WMGRYSnVJ
R1poYkhObE93b2dJQ0FnSUNBZw0KSUNBZ0lDQWdJQ0FnYzNSeWFXNW5JR2h2YzNSUVlYSjBJRDBnY21WemRDNVRkV0p6ZEhKcGJt
Y29NQ3dnWTI5c2IyNHBPd29nSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdhV1lnS0dodg0KYzNSUVlYSjBJQ0U5SUNJeE1qY3VNQzR3TGpF
aUlDWW1JR2h2YzNSUVlYSjBJQ0U5SUNKc2IyTmhiR2h2YzNRaUtTQnlaWFIxY200Z1ptRnNjMlU3Q2lBZ0lDQWdJQ0FnSUNBZw0K
SUNBZ0lDQnpkSEpwYm1jZ2NDQTlJSEpsYzNRdVUzVmljM1J5YVc1bktHTnZiRzl1SUNzZ01TazdDaUFnSUNBZ0lDQWdJQ0FnSUNB
Z0lDQnBaaUFvY0M1TVpXNW5kR2dnUENBeA0KSUh4OElIQXVUR1Z1WjNSb0lENGdOU2tnY21WMGRYSnVJR1poYkhObE93b2dJQ0Fn
SUNBZ0lDQWdJQ0FnSUNBZ1ptOXlJQ2hwYm5RZ2FTQTlJREE3SUdrZ1BDQndMa3hsYm1kMA0KYURzZ2FTc3JLUW9nSUNBZ0lDQWdJ
Q0FnSUNBZ0lDQWdld29nSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnSUdsbUlDaHdXMmxkSUR3Z0p6QW5JSHg4SUhCYmFWMGdQaUFu
T1NjcA0KSUhKbGRIVnliaUJtWVd4elpUc0tJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ0lIMEtJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ0lISmxk
SFZ5YmlCMGNuVmxPd29nSUNBZ0lDQWdJQ0FnSUNCOQ0KQ2lBZ0lDQWdJQ0FnSUNBZ0lISmxkSFZ5YmlCbVlXeHpaVHNLSUNBZ0lD
QWdJQ0I5Q2dvZ0lDQWdJQ0FnSUhOMFlYUnBZeUIyYjJsa0lFaGhibVJzWlVOc2FXVnVkQ2h2WW1wbA0KWTNRZ2MzUmhkR1VwQ2lB
Z0lDQWdJQ0FnZXdvZ0lDQWdJQ0FnSUNBZ0lDQlVZM0JEYkdsbGJuUWdZMnhwWlc1MElEMGdLRlJqY0VOc2FXVnVkQ2x6ZEdGMFpU
c0tJQ0FnSUNBZw0KSUNBZ0lDQWdkSEo1Q2lBZ0lDQWdJQ0FnSUNBZ0lIc0tJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ0lHTnNhV1Z1ZEM1
T2IwUmxiR0Y1SUQwZ2RISjFaVHNLSUNBZ0lDQWdJQ0FnSUNBZw0KSUNBZ0lHTnNhV1Z1ZEM1U1pXTmxhWFpsVkdsdFpXOTFkQ0E5
SURFMU1EQXdPd29nSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdZMnhwWlc1MExsTmxibVJVYVcxbGIzVjBJRDBnTVRVdw0KTURBN0NpQWdJ
Q0FnSUNBZ0lDQWdJQ0FnSUNCT1pYUjNiM0pyVTNSeVpXRnRJRzV6SUQwZ1kyeHBaVzUwTGtkbGRGTjBjbVZoYlNncE93b0tJQ0Fn
SUNBZ0lDQWdJQ0FnSUNBZw0KSUdKNWRHVmJYU0JvWldGa093b2dJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ1lubDBaVnRkSUd4bFpuUnZk
bVZ5T3dvZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnYVdZZ0tDRlNaV0ZrU0dWaA0KWkNodWN5d2diM1YwSUdobFlXUXNJRzkxZENCc1pX
WjBiM1psY2lrcElISmxkSFZ5YmpzS0NpQWdJQ0FnSUNBZ0lDQWdJQ0FnSUNCemRISnBibWNnYUdWaFpGUmxlSFFnUFNCRg0KYm1O
dlpHbHVaeTVCVTBOSlNTNUhaWFJUZEhKcGJtY29hR1ZoWkNrN0NpQWdJQ0FnSUNBZ0lDQWdJQ0FnSUNCemRISnBibWRiWFNCc2FX
NWxjeUE5SUdobFlXUlVaWGgwTGxOdw0KYkdsMEtHNWxkeUJ6ZEhKcGJtZGJYU0I3SUNKY2NseHVJaUI5TENCVGRISnBibWRUY0d4
cGRFOXdkR2x2Ym5NdVRtOXVaU2s3Q2lBZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0JwWmlBbw0KYkdsdVpYTXVUR1Z1WjNSb0lEMDlJREFw
SUhKbGRIVnlianNLSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdJSE4wY21sdVoxdGRJSEpzSUQwZ2JHbHVaWE5iTUYwdVUzQnNhWFFvSnlB
bg0KS1RzS0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnSUdsbUlDaHliQzVNWlc1bmRHZ2dQQ0F6S1FvZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0Fn
ZXdvZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnSUNBZw0KSUZObGJtUktjMjl1S0c1ekxDQTBNREFzSUVWeWNtOXlTbk52YmlnaVVtVnhk
V2x6YVdOaGJ5QnBiblpoYkdsa1lTNGlMQ0FpYVc1MllXeHBaRjl5WlhGMVpYTjBJaWtzSUc1MQ0KYkd3cE93b2dJQ0FnSUNBZ0lD
QWdJQ0FnSUNBZ0lDQWdJSEpsZEhWeWJqc0tJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ0lIMEtJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ0lITjBj
bWx1WnlCdA0KWlhSb2IyUWdQU0J5YkZzd1hTNVViMVZ3Y0dWeVNXNTJZWEpwWVc1MEtDazdDaUFnSUNBZ0lDQWdJQ0FnSUNBZ0lD
QnpkSEpwYm1jZ2RHRnlaMlYwSUQwZ2NteGJNVjA3Q2dvZw0KSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdhVzUwSUdOdmJuUmxiblJNWlc1
bmRHZ2dQU0F0TVRzS0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnSUdKdmIyd2dZbUZrVEdWdVozUm9JRDBnWm1Gcw0KYzJVN0NpQWdJQ0Fn
SUNBZ0lDQWdJQ0FnSUNCemRISnBibWNnYUc5emRDQTlJRzUxYkd3N0NpQWdJQ0FnSUNBZ0lDQWdJQ0FnSUNCemRISnBibWNnYjNK
cFoybHVJRDBnYm5Wcw0KYkRzS0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnSUdadmNpQW9hVzUwSUdrZ1BTQXhPeUJwSUR3Z2JHbHVaWE11
VEdWdVozUm9PeUJwS3lzcENpQWdJQ0FnSUNBZ0lDQWdJQ0FnSUNCNw0KQ2lBZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ2FXWWdL
R3hwYm1WelcybGRMa3hsYm1kMGFDQTlQU0F3S1NCamIyNTBhVzUxWlRzS0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnSUNBZw0KSUNCcGJu
UWdZMjlzYjI0Z1BTQnNhVzVsYzF0cFhTNUpibVJsZUU5bUtDYzZKeWs3Q2lBZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ2FXWWdL
R052Ykc5dUlEdzlJREFwSUdOdg0KYm5ScGJuVmxPd29nSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnSUhOMGNtbHVaeUJvYmlBOUlH
eHBibVZ6VzJsZExsTjFZbk4wY21sdVp5Z3dMQ0JqYjJ4dmJpa3VWSEpwYlNncA0KT3dvZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnSUNB
Z0lITjBjbWx1WnlCb2RpQTlJR3hwYm1WelcybGRMbE4xWW5OMGNtbHVaeWhqYjJ4dmJpQXJJREVwTGxSeWFXMG9LVHNLSUNBZw0K
SUNBZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0JwWmlBb2FHNHVSWEYxWVd4ektDSkRiMjUwWlc1MExVeGxibWQwYUNJc0lGTjBjbWx1WjBO
dmJYQmhjbWx6YjI0dVQzSmthVzVoYkVsbg0KYm05eVpVTmhjMlVwS1FvZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ0lIc0tJQ0Fn
SUNBZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ2FXNTBJSEJoY25ObFpEc0tJQ0FnSUNBZw0KSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdJ
Q0FnYVdZZ0tDRnBiblF1VkhKNVVHRnljMlVvYUhZc0lFNTFiV0psY2xOMGVXeGxjeTVPYjI1bExDQkRkV3gwZFhKbFNXNW1ieTVK
Ym5aaA0KY21saGJuUkRkV3gwZFhKbExDQnZkWFFnY0dGeWMyVmtLU0I4ZkNCd1lYSnpaV1FnUENBd0tTQmlZV1JNWlc1bmRHZ2dQ
U0IwY25WbE93b2dJQ0FnSUNBZ0lDQWdJQ0FnSUNBZw0KSUNBZ0lDQWdJQ0JsYkhObElHTnZiblJsYm5STVpXNW5kR2dnUFNCd1lY
SnpaV1E3Q2lBZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ2ZRb2dJQ0FnSUNBZ0lDQWdJQ0FnSUNBZw0KSUNBZ0lHVnNjMlVnYVdZ
Z0tHaHVMa1Z4ZFdGc2N5Z2lTRzl6ZENJc0lGTjBjbWx1WjBOdmJYQmhjbWx6YjI0dVQzSmthVzVoYkVsbmJtOXlaVU5oYzJVcEtT
Qm9iM04wSUQwZw0KYUhZN0NpQWdJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdaV3h6WlNCcFppQW9hRzR1UlhGMVlXeHpLQ0pQY21s
bmFXNGlMQ0JUZEhKcGJtZERiMjF3WVhKcGMyOXVMazl5WkdsdQ0KWVd4SloyNXZjbVZEWVhObEtTa2diM0pwWjJsdUlEMGdhSFk3
Q2lBZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0I5Q2lBZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0J6ZEhKcGJtY2dZMjl5YzA5eQ0KYVdkcGJpQTlJ
SE4wY21sdVp5NUpjMDUxYkd4UGNrVnRjSFI1S0c5eWFXZHBiaWtnUHlCdWRXeHNJRG9nYjNKcFoybHVPd29nSUNBZ0lDQWdJQ0Fn
SUNBZ0lDQWdhV1lnS0NGSg0KYzBGc2JHOTNaV1JJYjNOMEtHaHZjM1FwSUh4OElDRkpjMEZzYkc5M1pXUlBjbWxuYVc0b1kyOXlj
MDl5YVdkcGJpa3BDaUFnSUNBZ0lDQWdJQ0FnSUNBZ0lDQjdDaUFnSUNBZw0KSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdURzluS0NKaWJH
OWphMlZrSUc5eWFXZHBiaTlvYjNOME9pQnZjbWxuYVc0OUlpQXJJQ2h2Y21sbmFXNGdQVDBnYm5Wc2JDQS9JQ0l0SWlBNg0KSUc5
eWFXZHBiaWtnS3lBaUlHaHZjM1E5SWlBcklDaG9iM04wSUQwOUlHNTFiR3dnUHlBaUxTSWdPaUJvYjNOMEtTazdDaUFnSUNBZ0lD
QWdJQ0FnSUNBZ0lDQWdJQ0FnVTJWdQ0KWkVwemIyNG9ibk1zSURRd015d2dSWEp5YjNKS2MyOXVLQ0pQY21sblpXMGdiM1VnU0c5
emRDQnVZVzhnWVhWMGIzSnBlbUZrYnk0aUxDQWlabTl5WW1sa1pHVnVYMjl5YVdkcA0KYmlJcExDQnVkV3hzS1RzS0lDQWdJQ0Fn
SUNBZ0lDQWdJQ0FnSUNBZ0lDQnlaWFIxY200N0NpQWdJQ0FnSUNBZ0lDQWdJQ0FnSUNCOUNnb2dJQ0FnSUNBZ0lDQWdJQ0FnSUNB
Zw0KYVdZZ0tHMWxkR2h2WkNBOVBTQWlUMUJVU1U5T1V5SXBDaUFnSUNBZ0lDQWdJQ0FnSUNBZ0lDQjdDaUFnSUNBZ0lDQWdJQ0Fn
SUNBZ0lDQWdJQ0FnVTJWdVpGQnlaV1pzYVdkbw0KZENodWN5d2dZMjl5YzA5eWFXZHBiaWs3Q2lBZ0lDQWdJQ0FnSUNBZ0lDQWdJ
Q0FnSUNBZ2NtVjBkWEp1T3dvZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnZlFvS0lDQWdJQ0FnSUNBZw0KSUNBZ0lDQWdJR2xtSUNoaVlX
Uk1aVzVuZEdncENpQWdJQ0FnSUNBZ0lDQWdJQ0FnSUNCN0NpQWdJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdVMlZ1WkVwemIyNG9i
bk1zSURRdw0KTUN3Z1JYSnliM0pLYzI5dUtDSkRiMjUwWlc1MExVeGxibWQwYUNCcGJuWmhiR2xrYnk0aUxDQWlhVzUyWVd4cFpG
OXlaWEYxWlhOMElpa3NJR052Y25OUGNtbG5hVzRwT3dvZw0KSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnSUhKbGRIVnlianNLSUNB
Z0lDQWdJQ0FnSUNBZ0lDQWdJSDBLSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdJR2xtSUNoamIyNTBaVzUwVEdWdQ0KWjNSb0lEd2dNQ2tn
WTI5dWRHVnVkRXhsYm1kMGFDQTlJREE3Q2lBZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0JwWmlBb1kyOXVkR1Z1ZEV4bGJtZDBhQ0ErSUUx
aGVFSnZaSGtwQ2lBZw0KSUNBZ0lDQWdJQ0FnSUNBZ0lDQjdDaUFnSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnVTJWdVpFcHpiMjRv
Ym5Nc0lEUXhNeXdnUlhKeWIzSktjMjl1S0NKRGIzSndieUJuY21GdQ0KWkdVZ1pHVnRZV2x6SUhCaGNtRWdieUJ3Y205NGVTQkJj
M1J5WVd4SWRXSXVJaXdnSW5CaGVXeHZZV1JmZEc5dlgyeGhjbWRsSWlrc0lHTnZjbk5QY21sbmFXNHBPd29nSUNBZw0KSUNBZ0lD
QWdJQ0FnSUNBZ0lDQWdJSEpsZEhWeWJqc0tJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ0lIMEtJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ0lHSjVk
R1ZiWFNCaWIyUjVRbmwwWlhNZw0KUFNCU1pXRmtRbTlrZVNodWN5d2diR1ZtZEc5MlpYSXNJR052Ym5SbGJuUk1aVzVuZEdncE93
b2dJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ2FXWWdLR0p2WkhsQ2VYUmxjeUE5UFNCdQ0KZFd4c0tTQnlaWFIxY200N0Nnb2dJQ0FnSUNB
Z0lDQWdJQ0FnSUNBZ2MzUnlhVzVuSUhCaGRHZ2dQU0IwWVhKblpYUTdDaUFnSUNBZ0lDQWdJQ0FnSUNBZ0lDQnBiblFnY1NBOQ0K
SUhCaGRHZ3VTVzVrWlhoUFppZ25QeWNwT3dvZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnYVdZZ0tIRWdQajBnTUNrZ2NHRjBhQ0E5SUhC
aGRHZ3VVM1ZpYzNSeWFXNW5LREFzSUhFcA0KT3dvS0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnSUhOMGNtbHVaeUIxY0hOMGNtVmhiVkJo
ZEdnN0NpQWdJQ0FnSUNBZ0lDQWdJQ0FnSUNCcGJuUWdaWEp5VTNSaGRIVnpPd29nSUNBZw0KSUNBZ0lDQWdJQ0FnSUNBZ2MzUnlh
VzVuSUdWeWNrTnZaR1U3Q2lBZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0J6ZEhKcGJtY2daWEp5VFhObk93b2dJQ0FnSUNBZ0lDQWdJQ0Fn
SUNBZw0KYVdZZ0tDRk5ZWEJRWVhSb0tHMWxkR2h2WkN3Z2NHRjBhQ3dnYjNWMElIVndjM1J5WldGdFVHRjBhQ3dnYjNWMElHVnlj
bE4wWVhSMWN5d2diM1YwSUdWeWNrTnZaR1VzSUc5MQ0KZENCbGNuSk5jMmNwS1FvZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnZXdvZ0lD
QWdJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ0lGTmxibVJLYzI5dUtHNXpMQ0JsY25KVGRHRjBkWE1zSUVWeQ0KY205eVNuTnZiaWhsY25K
TmMyY3NJR1Z5Y2tOdlpHVXBMQ0JqYjNKelQzSnBaMmx1S1RzS0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ0lDQnlaWFIxY200N0Np
QWdJQ0FnSUNBZw0KSUNBZ0lDQWdJQ0I5Q2dvZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnWW5sMFpWdGRJSFZ3YzNSeVpXRnRRbTlrZVNB
OUlHNTFiR3c3Q2lBZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0JwWmlBbw0KYldWMGFHOWtJRDA5SUNKUVQxTlVJaUI4ZkNCdFpYUm9iMlFn
UFQwZ0lsQkJWRU5JSWlCOGZDQnRaWFJvYjJRZ1BUMGdJa1JGVEVWVVJTSXBDaUFnSUNBZ0lDQWdJQ0FnSUNBZw0KSUNCN0NpQWdJ
Q0FnSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdhV1lnS0cxbGRHaHZaQ0E5UFNBaVJFVk1SVlJGSWlrS0lDQWdJQ0FnSUNBZ0lDQWdJQ0Fn
SUNBZ0lDQjdDaUFnSUNBZw0KSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnSUdsbUlDaGliMlI1UW5sMFpYTXVUR1Z1WjNSb0lENGdN
Q2tnZFhCemRISmxZVzFDYjJSNUlEMGdZbTlrZVVKNWRHVnpPd29nSUNBZw0KSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdJSDBLSUNBZ0lD
QWdJQ0FnSUNBZ0lDQWdJQ0FnSUNCbGJITmxJR2xtSUNoaWIyUjVRbmwwWlhNdVRHVnVaM1JvSUQwOUlEQXBDaUFnSUNBZw0KSUNB
Z0lDQWdJQ0FnSUNBZ0lDQWdld29nSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ0lDQjFjSE4wY21WaGJVSnZaSGtnUFNCRmJt
TnZaR2x1Wnk1VlZFWTRMa2RsZEVKNQ0KZEdWektDSjdmU0lwT3dvZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ0lIMEtJQ0FnSUNB
Z0lDQWdJQ0FnSUNBZ0lDQWdJQ0JsYkhObENpQWdJQ0FnSUNBZ0lDQWdJQ0FnSUNBZw0KSUNBZ2V3b2dJQ0FnSUNBZ0lDQWdJQ0Fn
SUNBZ0lDQWdJQ0FnSUNCcFppQW9JVWx6U25OdmJrOWlhbVZqZENoaWIyUjVRbmwwWlhNcEtRb2dJQ0FnSUNBZ0lDQWdJQ0FnSUNB
Zw0KSUNBZ0lDQWdJQ0I3Q2lBZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnSUNCVFpXNWtTbk52YmlodWN5d2dOREF3
TENCRmNuSnZja3B6YjI0b0lrcFRUMDRnYVc1Mg0KWVd4cFpHOHVJaXdnSW1sdWRtRnNhV1JmY21WeGRXVnpkQ0lwTENCamIzSnpU
M0pwWjJsdUtUc0tJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdJSEpsZEhWeQ0KYmpzS0lDQWdJQ0FnSUNBZ0lD
QWdJQ0FnSUNBZ0lDQWdJQ0FnZlFvZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0IxY0hOMGNtVmhiVUp2WkhrZ1BTQmli
MlI1UW5sMA0KWlhNN0NpQWdJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdmUW9nSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdmUW9LSUNBZ0lD
QWdJQ0FnSUNBZ0lDQWdJR2xtSUNoa1pXSjFaeWtnVEc5bg0KS0cxbGRHaHZaQ0FySUNJZ0lpQXJJSEJoZEdnZ0t5QWlJQzArSUNJ
Z0t5QjFjSE4wY21WaGJWQmhkR2dnS3lBaUlHSnZaSGs5SWlBcklDaDFjSE4wY21WaGJVSnZaSGtnUFQwZw0KYm5Wc2JDQS9JREFn
T2lCMWNITjBjbVZoYlVKdlpIa3VUR1Z1WjNSb0tTazdDaUFnSUNBZ0lDQWdJQ0FnSUNBZ0lDQkdiM0ozWVhKa0tHNXpMQ0J0WlhS
b2IyUXNJSFZ3YzNSeQ0KWldGdFVHRjBhQ3dnZFhCemRISmxZVzFDYjJSNUxDQmpiM0p6VDNKcFoybHVLVHNLSUNBZ0lDQWdJQ0Fn
SUNBZ2ZRb2dJQ0FnSUNBZ0lDQWdJQ0JqWVhSamFDQW9SWGhqWlhCMA0KYVc5dUlHVjRLUW9nSUNBZ0lDQWdJQ0FnSUNCN0NpQWdJ
Q0FnSUNBZ0lDQWdJQ0FnSUNCTWIyY29JbWhoYm1Sc1pUb2dJaUFySUdWNExrMWxjM05oWjJVcE93b2dJQ0FnSUNBZw0KSUNBZ0lD
QjlDaUFnSUNBZ0lDQWdJQ0FnSUdacGJtRnNiSGtLSUNBZ0lDQWdJQ0FnSUNBZ2V3b2dJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ2RISjVJ
SHNnWTJ4cFpXNTBMa05zYjNObA0KS0NrN0lIMGdZMkYwWTJnZ2V5QjlDaUFnSUNBZ0lDQWdJQ0FnSUgwS0lDQWdJQ0FnSUNCOUNn
b2dJQ0FnSUNBZ0lITjBZWFJwWXlCaWIyOXNJRkpsWVdSSVpXRmtLRTVsZEhkdg0KY210VGRISmxZVzBnYm5Nc0lHOTFkQ0JpZVhS
bFcxMGdhR1ZoWkN3Z2IzVjBJR0o1ZEdWYlhTQnNaV1owYjNabGNpa0tJQ0FnSUNBZ0lDQjdDaUFnSUNBZ0lDQWdJQ0FnSUdobA0K
WVdRZ1BTQnVkV3hzT3dvZ0lDQWdJQ0FnSUNBZ0lDQnNaV1owYjNabGNpQTlJRzUxYkd3N0NpQWdJQ0FnSUNBZ0lDQWdJRTFsYlc5
eWVWTjBjbVZoYlNCdGN5QTlJRzVsZHlCTg0KWlcxdmNubFRkSEpsWVcwb0tUc0tJQ0FnSUNBZ0lDQWdJQ0FnWW5sMFpWdGRJR0ox
WmlBOUlHNWxkeUJpZVhSbFd6UXdPVFpkT3dvZ0lDQWdJQ0FnSUNBZ0lDQnBiblFnYzNSaA0KZEdVZ1BTQXdPd29nSUNBZ0lDQWdJ
Q0FnSUNCM2FHbHNaU0FvYlhNdVRHVnVaM1JvSUR3Z016STNOamdwQ2lBZ0lDQWdJQ0FnSUNBZ0lIc0tJQ0FnSUNBZ0lDQWdJQ0Fn
SUNBZw0KSUdsdWRDQnVPd29nSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdkSEo1SUhzZ2JpQTlJRzV6TGxKbFlXUW9ZblZtTENBd0xDQmlk
V1l1VEdWdVozUm9LVHNnZlFvZ0lDQWdJQ0FnSUNBZw0KSUNBZ0lDQWdZMkYwWTJnZ2V5QnlaWFIxY200Z1ptRnNjMlU3SUgwS0lD
QWdJQ0FnSUNBZ0lDQWdJQ0FnSUdsbUlDaHVJRHc5SURBcElISmxkSFZ5YmlCbVlXeHpaVHNLSUNBZw0KSUNBZ0lDQWdJQ0FnSUNB
Z0lHWnZjaUFvYVc1MElHa2dQU0F3T3lCcElEd2dianNnYVNzcktRb2dJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ2V3b2dJQ0FnSUNBZ0lD
QWdJQ0FnSUNBZw0KSUNBZ0lHSjVkR1VnWWlBOUlHSjFabHRwWFRzS0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ0lDQnRjeTVYY21s
MFpVSjVkR1VvWWlrN0NpQWdJQ0FnSUNBZ0lDQWdJQ0FnSUNBZw0KSUNBZ2FXWWdLSE4wWVhSbElEMDlJREFwSUhzZ2FXWWdLR0ln
UFQwZ01UTXBJSE4wWVhSbElEMGdNVHNnZlFvZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ0lHVnNjMlVnYVdZZw0KS0hOMFlYUmxJ
RDA5SURFcElIc2dhV1lnS0dJZ1BUMGdNVEFwSUhOMFlYUmxJRDBnTWpzZ1pXeHpaU0JwWmlBb1lpQTlQU0F4TXlrZ2MzUmhkR1Vn
UFNBeE95QmxiSE5sSUhOMA0KWVhSbElEMGdNRHNnZlFvZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ0lHVnNjMlVnYVdZZ0tITjBZ
WFJsSUQwOUlESXBJSHNnYVdZZ0tHSWdQVDBnTVRNcElITjBZWFJsSUQwZw0KTXpzZ1pXeHpaU0J6ZEdGMFpTQTlJREE3SUgwS0lD
QWdJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ0lDQmxiSE5sSUdsbUlDaHpkR0YwWlNBOVBTQXpLU0I3SUdsbUlDaGlJRDA5SURFdw0KS1NC
emRHRjBaU0E5SURRN0lHVnNjMlVnYVdZZ0tHSWdQVDBnTVRNcElITjBZWFJsSUQwZ016c2daV3h6WlNCemRHRjBaU0E5SURBN0lI
MEtJQ0FnSUNBZ0lDQWdJQ0FnSUNBZw0KSUNBZ0lDQnBaaUFvYzNSaGRHVWdQVDBnTkNrS0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnSUNB
Z0lDQjdDaUFnSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ0lHSjVkR1ZiWFNCaA0KYkd3Z1BTQnRjeTVVYjBGeWNtRjVLQ2s3
Q2lBZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdJR2x1ZENCb1pXRmtUR1Z1SUQwZ1lXeHNMa3hsYm1kMGFDQXRJRFE3Q2lB
Zw0KSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ0lHaGxZV1FnUFNCdVpYY2dZbmwwWlZ0b1pXRmtUR1Z1WFRzS0lDQWdJQ0Fn
SUNBZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnUW5WbQ0KWm1WeUxrSnNiMk5yUTI5d2VTaGhiR3dzSURBc0lHaGxZV1FzSURBc0lHaGxZ
V1JNWlc0cE93b2dJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnSUNCcGJuUWdjbVZ0SUQwZw0KYmlBdElHa2dMU0F4T3dvZ0lD
QWdJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0JzWldaMGIzWmxjaUE5SUc1bGR5QmllWFJsVzNKbGJWMDdDaUFnSUNBZ0lDQWdJ
Q0FnSUNBZw0KSUNBZ0lDQWdJQ0FnSUdsbUlDaHlaVzBnUGlBd0tTQkNkV1ptWlhJdVFteHZZMnREYjNCNUtHSjFaaXdnYVNBcklE
RXNJR3hsWm5SdmRtVnlMQ0F3TENCeVpXMHBPd29nSUNBZw0KSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnSUNCeVpYUjFjbTRnZEhK
MVpUc0tJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0I5Q2lBZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0I5Q2lBZw0KSUNBZ0lDQWdJQ0Fn
SUgwS0lDQWdJQ0FnSUNBZ0lDQWdjbVYwZFhKdUlHWmhiSE5sT3dvZ0lDQWdJQ0FnSUgwS0NpQWdJQ0FnSUNBZ2MzUmhkR2xqSUdK
NWRHVmJYU0JTWldGaw0KUW05a2VTaE9aWFIzYjNKclUzUnlaV0Z0SUc1ekxDQmllWFJsVzEwZ2JHVm1kRzkyWlhJc0lHbHVkQ0Jz
Wlc0cENpQWdJQ0FnSUNBZ2V3b2dJQ0FnSUNBZ0lDQWdJQ0JwWmlBbw0KYkdWdUlEMDlJREFwSUhKbGRIVnliaUJ1WlhjZ1lubDBa
VnN3WFRzS0lDQWdJQ0FnSUNBZ0lDQWdZbmwwWlZ0ZElHSnZaSGtnUFNCdVpYY2dZbmwwWlZ0c1pXNWRPd29nSUNBZw0KSUNBZ0lD
QWdJQ0JwYm5RZ2FHRjJaU0E5SUUxaGRHZ3VUV2x1S0d4bFpuUnZkbVZ5TGt4bGJtZDBhQ3dnYkdWdUtUc0tJQ0FnSUNBZ0lDQWdJ
Q0FnYVdZZ0tHaGhkbVVnUGlBdw0KS1NCQ2RXWm1aWEl1UW14dlkydERiM0I1S0d4bFpuUnZkbVZ5TENBd0xDQmliMlI1TENBd0xD
Qm9ZWFpsS1RzS0lDQWdJQ0FnSUNBZ0lDQWdkMmhwYkdVZ0tHaGhkbVVnUENCcw0KWlc0cENpQWdJQ0FnSUNBZ0lDQWdJSHNLSUNB
Z0lDQWdJQ0FnSUNBZ0lDQWdJR2x1ZENCdU93b2dJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ2RISjVJSHNnYmlBOUlHNXpMbEpsWVdRbw0K
WW05a2VTd2dhR0YyWlN3Z2JHVnVJQzBnYUdGMlpTazdJSDBLSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdJR05oZEdOb0lIc2djbVYwZFhK
dUlHNTFiR3c3SUgwS0lDQWdJQ0FnSUNBZw0KSUNBZ0lDQWdJR2xtSUNodUlEdzlJREFwSUhKbGRIVnliaUJ1ZFd4c093b2dJQ0Fn
SUNBZ0lDQWdJQ0FnSUNBZ2FHRjJaU0FyUFNCdU93b2dJQ0FnSUNBZ0lDQWdJQ0I5Q2lBZw0KSUNBZ0lDQWdJQ0FnSUhKbGRIVnli
aUJpYjJSNU93b2dJQ0FnSUNBZ0lIMEtDaUFnSUNBZ0lDQWdjM1JoZEdsaklHSnZiMndnU1hOVFpXZHRaVzUwS0hOMGNtbHVaeUJ6
S1FvZw0KSUNBZ0lDQWdJSHNLSUNBZ0lDQWdJQ0FnSUNBZ2FXWWdLSE11VEdWdVozUm9JRHdnTVNCOGZDQnpMa3hsYm1kMGFDQStJ
RGd3S1NCeVpYUjFjbTRnWm1Gc2MyVTdDaUFnSUNBZw0KSUNBZ0lDQWdJR1p2Y2lBb2FXNTBJR2tnUFNBd095QnBJRHdnY3k1TVpX
NW5kR2c3SUdrckt5a0tJQ0FnSUNBZ0lDQWdJQ0FnZXdvZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnWTJoaA0KY2lCaklEMGdjMXRwWFRz
S0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnSUdKdmIyd2diMnNnUFNBb1l5QStQU0FuWVNjZ0ppWWdZeUE4UFNBbmVpY3BJSHg4SUNoaklE
NDlJQ2RCSnlBbQ0KSmlCaklEdzlJQ2RhSnlrZ2ZId2dLR01nUGowZ0p6QW5JQ1ltSUdNZ1BEMGdKemtuS1FvZ0lDQWdJQ0FnSUNB
Z0lDQWdJQ0FnSUNBZ0lIeDhJR01nUFQwZ0oxOG5JSHg4SUdNZw0KUFQwZ0p5NG5JSHg4SUdNZ1BUMGdKMEFuSUh4OElHTWdQVDBn
Snkwbk93b2dJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ2FXWWdLQ0Z2YXlrZ2NtVjBkWEp1SUdaaGJITmxPd29nSUNBZw0KSUNBZ0lDQWdJ
Q0I5Q2lBZ0lDQWdJQ0FnSUNBZ0lISmxkSFZ5YmlCMGNuVmxPd29nSUNBZ0lDQWdJSDBLQ2lBZ0lDQWdJQ0FnYzNSaGRHbGpJR0p2
YjJ3Z1RXRndVR0YwYUNoeg0KZEhKcGJtY2diV1YwYUc5a0xDQnpkSEpwYm1jZ2NHRjBhQ3dnYjNWMElITjBjbWx1WnlCMWNDd2di
M1YwSUdsdWRDQnpkR0YwZFhNc0lHOTFkQ0J6ZEhKcGJtY2dZMjlrWlN3Zw0KYjNWMElITjBjbWx1WnlCdGMyY3BDaUFnSUNBZ0lD
QWdld29nSUNBZ0lDQWdJQ0FnSUNCMWNDQTlJRzUxYkd3N0NpQWdJQ0FnSUNBZ0lDQWdJSE4wWVhSMWN5QTlJRFF3TkRzSw0KSUNB
Z0lDQWdJQ0FnSUNBZ1kyOWtaU0E5SUNKaGMzUnlZV3hmY205MWRHVmZkVzVyYm05M2JpSTdDaUFnSUNBZ0lDQWdJQ0FnSUcxelp5
QTlJQ0pTYjNSaElHUnZJSEJ5YjNoNQ0KSUVGemRISmhiRWgxWWlCa1pYTmpiMjVvWldOcFpHRXVJanNLSUNBZ0lDQWdJQ0FnSUNB
Z1kyOXVjM1FnYzNSeWFXNW5JSEJ5WldacGVDQTlJQ0l2WVhCcEwyRnpkSEpoYkM4aQ0KT3dvZ0lDQWdJQ0FnSUNBZ0lDQnBaaUFv
SVhCaGRHZ3VVM1JoY25SelYybDBhQ2h3Y21WbWFYZ3NJRk4wY21sdVowTnZiWEJoY21semIyNHVUM0prYVc1aGJDa3BJSEpsZEhW
eQ0KYmlCbVlXeHpaVHNLSUNBZ0lDQWdJQ0FnSUNBZ2MzUnlhVzVuSUhKbGMzUWdQU0J3WVhSb0xsTjFZbk4wY21sdVp5aHdjbVZt
YVhndVRHVnVaM1JvS1RzS0lDQWdJQ0FnSUNBZw0KSUNBZ2FXWWdLSEpsYzNRdVRHVnVaM1JvSUQwOUlEQWdmSHdnY21WemRDNUpi
bVJsZUU5bUtDZGNYQ2NwSUQ0OUlEQWdmSHdnY21WemRDNUpibVJsZUU5bUtDSXZMeUlzSUZOMA0KY21sdVowTnZiWEJoY21semIy
NHVUM0prYVc1aGJDa2dQajBnTUNrS0lDQWdJQ0FnSUNBZ0lDQWdld29nSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdjM1JoZEhWeklEMGdO
REF3T3lCag0KYjJSbElEMGdJbWx1ZG1Gc2FXUmZjbVZ4ZFdWemRDSTdJRzF6WnlBOUlDSkRZVzFwYm1odklHUnZJSEJ5YjNoNUlF
RnpkSEpoYkVoMVlpQnBiblpoYkdsa2J5NGlPd29nSUNBZw0KSUNBZ0lDQWdJQ0FnSUNBZ2NtVjBkWEp1SUdaaGJITmxPd29nSUNB
Z0lDQWdJQ0FnSUNCOUNpQWdJQ0FnSUNBZ0lDQWdJSE4wY21sdVoxdGRJSEJoY25SeklEMGdjbVZ6ZEM1VA0KY0d4cGRDZ25MeWNw
T3dvZ0lDQWdJQ0FnSUNBZ0lDQm1iM0lnS0dsdWRDQnBJRDBnTURzZ2FTQThJSEJoY25SekxreGxibWQwYURzZ2FTc3JLUW9nSUNB
Z0lDQWdJQ0FnSUNCNw0KQ2lBZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0JwWmlBb2NHRnlkSE5iYVYwdVRHVnVaM1JvSUQwOUlEQWdmSHdn
Y0dGeWRITmJhVjBnUFQwZ0lpNGlJSHg4SUhCaGNuUnpXMmxkSUQwOQ0KSUNJdUxpSXBDaUFnSUNBZ0lDQWdJQ0FnSUNBZ0lDQjdD
aUFnSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnYzNSaGRIVnpJRDBnTkRBd095QmpiMlJsSUQwZ0ltbHVkbUZzYVdSZg0KY21WeGRX
VnpkQ0k3SUcxelp5QTlJQ0pEWVcxcGJtaHZJR1J2SUhCeWIzaDVJRUZ6ZEhKaGJFaDFZaUJwYm5aaGJHbGtieTRpT3dvZ0lDQWdJ
Q0FnSUNBZ0lDQWdJQ0FnSUNBZw0KSUhKbGRIVnliaUJtWVd4elpUc0tJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ0lIMEtJQ0FnSUNBZ0lD
QWdJQ0FnZlFvZ0lDQWdJQ0FnSUNBZ0lDQnpkSEpwYm1jZ2FHVmhaQ0E5SUhCaA0KY25Seld6QmRPd29nSUNBZ0lDQWdJQ0FnSUNC
cFppQW9hR1ZoWkNBOVBTQWlZV05qYjNWdWRITWlLUW9nSUNBZ0lDQWdJQ0FnSUNCN0NpQWdJQ0FnSUNBZ0lDQWdJQ0FnSUNCcA0K
WmlBb2NHRnlkSE11VEdWdVozUm9JRDA5SURFcENpQWdJQ0FnSUNBZ0lDQWdJQ0FnSUNCN0NpQWdJQ0FnSUNBZ0lDQWdJQ0FnSUNB
Z0lDQWdhV1lnS0cxbGRHaHZaQ0E5UFNBaQ0KUjBWVUlpQjhmQ0J0WlhSb2IyUWdQVDBnSWxCUFUxUWlLU0I3SUhWd0lEMGdJaTlo
Y0drdllXTmpiM1Z1ZEhNaU95QnlaWFIxY200Z2RISjFaVHNnZlFvZ0lDQWdJQ0FnSUNBZw0KSUNBZ0lDQWdJQ0FnSUhOMFlYUjFj
eUE5SURRd05Uc2dZMjlrWlNBOUlDSnRaWFJvYjJSZmJtOTBYMkZzYkc5M1pXUWlPeUJ0YzJjZ1BTQWlUV1YwYjJSdklHNWhieUJ3
WlhKdA0KYVhScFpHOGdaVzBnTDJGd2FTOWhZMk52ZFc1MGN5NGlPd29nSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnSUhKbGRIVnli
aUJtWVd4elpUc0tJQ0FnSUNBZ0lDQWdJQ0FnSUNBZw0KSUgwS0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnSUdsbUlDZ2hTWE5UWldkdFpX
NTBLSEJoY25Seld6RmRLU2tLSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdJSHNLSUNBZ0lDQWdJQ0FnSUNBZw0KSUNBZ0lDQWdJQ0J6ZEdG
MGRYTWdQU0EwTURBN0lHTnZaR1VnUFNBaWFXNTJZV3hwWkY5eVpYRjFaWE4wSWpzZ2JYTm5JRDBnSWtsRUlHUmxJR052Ym5SaElH
bHVkbUZzYVdSdg0KTGlJN0NpQWdJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdjbVYwZFhKdUlHWmhiSE5sT3dvZ0lDQWdJQ0FnSUNB
Z0lDQWdJQ0FnZlFvZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnYzNSeQ0KYVc1bklHbGtJRDBnY0dGeWRITmJNVjA3Q2lBZ0lDQWdJQ0Fn
SUNBZ0lDQWdJQ0JwWmlBb2NHRnlkSE11VEdWdVozUm9JRDA5SURJcENpQWdJQ0FnSUNBZ0lDQWdJQ0FnSUNCNw0KQ2lBZ0lDQWdJ
Q0FnSUNBZ0lDQWdJQ0FnSUNBZ2FXWWdLRzFsZEdodlpDQTlQU0FpVUVGVVEwZ2lJSHg4SUcxbGRHaHZaQ0E5UFNBaVJFVk1SVlJG
SWlrZ2V5QjFjQ0E5SUNJdg0KWVhCcEwyRmpZMjkxYm5Sekx5SWdLeUJwWkRzZ2NtVjBkWEp1SUhSeWRXVTdJSDBLSUNBZ0lDQWdJ
Q0FnSUNBZ0lDQWdJQ0FnSUNCemRHRjBkWE1nUFNBME1EVTdJR052WkdVZw0KUFNBaWJXVjBhRzlrWDI1dmRGOWhiR3h2ZDJWa0lq
c2diWE5uSUQwZ0lrMWxkRzlrYnlCdVlXOGdjR1Z5YldsMGFXUnZJR1Z0SUM5aGNHa3ZZV05qYjNWdWRITXZPbWxrTGlJNw0KQ2lB
Z0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ2NtVjBkWEp1SUdaaGJITmxPd29nSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdmUW9nSUNBZ0lD
QWdJQ0FnSUNBZ0lDQWdhV1lnS0hCaA0KY25SekxreGxibWQwYUNBOVBTQXpJQ1ltSUNod1lYSjBjMXN5WFNBOVBTQWlkR1Z6ZENJ
Z2ZId2djR0Z5ZEhOYk1sMGdQVDBnSW5OMWMzQmxibVFpS1NrS0lDQWdJQ0FnSUNBZw0KSUNBZ0lDQWdJSHNLSUNBZ0lDQWdJQ0Fn
SUNBZ0lDQWdJQ0FnSUNCcFppQW9iV1YwYUc5a0lEMDlJQ0pRVDFOVUlpa2dleUIxY0NBOUlDSXZZWEJwTDJGalkyOTFiblJ6THlJ
Zw0KS3lCcFpDQXJJQ0l2SWlBcklIQmhjblJ6V3pKZE95QnlaWFIxY200Z2RISjFaVHNnZlFvZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0Fn
SUNBZ0lITjBZWFIxY3lBOUlEUXdOVHNnWTI5aw0KWlNBOUlDSnRaWFJvYjJSZmJtOTBYMkZzYkc5M1pXUWlPeUJ0YzJjZ1BTQWlU
V1YwYjJSdklHNWhieUJ3WlhKdGFYUnBaRzhnWlcwZ0wyRndhUzloWTJOdmRXNTBjeTg2YVdRdg0KSWlBcklIQmhjblJ6V3pKZElD
c2dJaTRpT3dvZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ0lISmxkSFZ5YmlCbVlXeHpaVHNLSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdJ
SDBLSUNBZw0KSUNBZ0lDQWdJQ0FnSUNBZ0lISmxkSFZ5YmlCbVlXeHpaVHNLSUNBZ0lDQWdJQ0FnSUNBZ2ZRb2dJQ0FnSUNBZ0lD
QWdJQ0JwWmlBb2FHVmhaQ0E5UFNBaWNISnZkbWxrWlhKeg0KSWlrS0lDQWdJQ0FnSUNBZ0lDQWdld29nSUNBZ0lDQWdJQ0FnSUNB
Z0lDQWdhV1lnS0hCaGNuUnpMa3hsYm1kMGFDQTlQU0F4S1FvZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnZXdvZw0KSUNBZ0lDQWdJQ0Fn
SUNBZ0lDQWdJQ0FnSUdsbUlDaHRaWFJvYjJRZ1BUMGdJa2RGVkNJcElIc2dkWEFnUFNBaUwyRndhUzl3Y205MmFXUmxjbk1pT3lC
eVpYUjFjbTRnZEhKMQ0KWlRzZ2ZRb2dJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdJSE4wWVhSMWN5QTlJRFF3TlRzZ1kyOWtaU0E5
SUNKdFpYUm9iMlJmYm05MFgyRnNiRzkzWldRaU95QnRjMmNnUFNBaQ0KVFdWMGIyUnZJRzVoYnlCd1pYSnRhWFJwWkc4Z1pXMGdM
MkZ3YVM5d2NtOTJhV1JsY25NdUlqc0tJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0J5WlhSMWNtNGdabUZzYzJVNw0KQ2lBZ0lD
QWdJQ0FnSUNBZ0lDQWdJQ0I5Q2lBZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0JwWmlBb2NHRnlkSE11VEdWdVozUm9JRDA5SURJZ0ppWWdR
WEp5WVhrdVNXNWtaWGhQWmloUQ0KY205MmFXUmxjbk1zSUhCaGNuUnpXekZkS1NBK1BTQXdLUW9nSUNBZ0lDQWdJQ0FnSUNBZ0lD
QWdld29nSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnSUdsbUlDaHRaWFJvYjJRZw0KUFQwZ0lsQkJWRU5JSWlrZ2V5QjFjQ0E5SUNJ
dllYQnBMM0J5YjNacFpHVnljeThpSUNzZ2NHRnlkSE5iTVYwN0lISmxkSFZ5YmlCMGNuVmxPeUI5Q2lBZ0lDQWdJQ0FnSUNBZw0K
SUNBZ0lDQWdJQ0FnYzNSaGRIVnpJRDBnTkRBMU95QmpiMlJsSUQwZ0ltMWxkR2h2WkY5dWIzUmZZV3hzYjNkbFpDSTdJRzF6WnlB
OUlDSk5aWFJ2Wkc4Z2JtRnZJSEJsY20xcA0KZEdsa2J5QmxiU0F2WVhCcEwzQnliM1pwWkdWeWN5ODZjSEp2ZG1sa1pYSXVJanNL
SUNBZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnSUNCeVpYUjFjbTRnWm1Gc2MyVTdDaUFnSUNBZw0KSUNBZ0lDQWdJQ0FnSUNCOUNpQWdJ
Q0FnSUNBZ0lDQWdJQ0FnSUNCeVpYUjFjbTRnWm1Gc2MyVTdDaUFnSUNBZ0lDQWdJQ0FnSUgwS0lDQWdJQ0FnSUNBZ0lDQWdhV1ln
S0dobA0KWVdRZ1BUMGdJbXh2WjJsdUlpQW1KaUJ3WVhKMGN5NU1aVzVuZEdnZ1BUMGdNeUFtSmlCd1lYSjBjMXN4WFNBOVBTQWli
M0JsYm1OdlpHVWlLUW9nSUNBZ0lDQWdJQ0FnSUNCNw0KQ2lBZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0J6ZEhKcGJtY2dZV04wYVc5dUlE
MGdjR0Z5ZEhOYk1sMDdDaUFnSUNBZ0lDQWdJQ0FnSUNBZ0lDQnBaaUFvWVdOMGFXOXVJRDA5SUNKeg0KZEdGeWRDSXBJSHNnYVdZ
Z0tHMWxkR2h2WkNBOVBTQWlVRTlUVkNJcElIc2dkWEFnUFNBaUwyRndhUzlzYjJkcGJpOXZjR1Z1WTI5a1pTOXpkR0Z5ZENJN0lI
SmxkSFZ5YmlCMA0KY25WbE95QjlJSDBLSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdJR1ZzYzJVZ2FXWWdLR0ZqZEdsdmJpQTlQU0FpYzNS
aGRHVWlLU0I3SUdsbUlDaHRaWFJvYjJRZ1BUMGdJa2RGVkNJcA0KSUhzZ2RYQWdQU0FpTDJGd2FTOXNiMmRwYmk5dmNHVnVZMjlr
WlM5emRHRjBaU0k3SUhKbGRIVnliaUIwY25WbE95QjlJSDBLSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdJR1ZzYzJVZw0KYVdZZ0tHRmpk
R2x2YmlBOVBTQWlZMkZ1WTJWc0lpa2dleUJwWmlBb2JXVjBhRzlrSUQwOUlDSlFUMU5VSWlrZ2V5QjFjQ0E5SUNJdllYQnBMMnh2
WjJsdUwyOXdaVzVqYjJSbA0KTDJOaGJtTmxiQ0k3SUhKbGRIVnliaUIwY25WbE95QjlJSDBLSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdJ
R1ZzYzJVZ2NtVjBkWEp1SUdaaGJITmxPd29nSUNBZ0lDQWdJQ0FnSUNBZw0KSUNBZ2MzUmhkSFZ6SUQwZ05EQTFPeUJqYjJSbElE
MGdJbTFsZEdodlpGOXViM1JmWVd4c2IzZGxaQ0k3SUcxelp5QTlJQ0pOWlhSdlpHOGdibUZ2SUhCbGNtMXBkR2xrYnlCdQ0KYnlC
c2IyZHBiaUJQY0dWdVEyOWtaUzRpT3dvZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnY21WMGRYSnVJR1poYkhObE93b2dJQ0FnSUNBZ0lD
QWdJQ0I5Q2lBZ0lDQWdJQ0FnSUNBZw0KSUhKbGRIVnliaUJtWVd4elpUc0tJQ0FnSUNBZ0lDQjlDZ29nSUNBZ0lDQWdJSE4wWVhS
cFl5QmliMjlzSUVselNuTnZiazlpYW1WamRDaGllWFJsVzEwZ2NtRjNLUW9nSUNBZw0KSUNBZ0lIc0tJQ0FnSUNBZ0lDQWdJQ0Fn
ZEhKNUNpQWdJQ0FnSUNBZ0lDQWdJSHNLSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdJSE4wY21sdVp5QjBaWGgwSUQwZ1JXNWpiMlJwYm1j
dQ0KVlZSR09DNUhaWFJUZEhKcGJtY29jbUYzS1RzS0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnSUVwaGRtRlRZM0pwY0hSVFpYSnBZV3hw
ZW1WeUlITmxjaUE5SUc1bGR5QktZWFpoVTJOeQ0KYVhCMFUyVnlhV0ZzYVhwbGNpZ3BPd29nSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdj
MlZ5TGsxaGVFcHpiMjVNWlc1bmRHZ2dQU0JOWVhoQ2IyUjVPd29nSUNBZ0lDQWdJQ0FnSUNBZw0KSUNBZ2IySnFaV04wSUc5aWFp
QTlJSE5sY2k1RVpYTmxjbWxoYkdsNlpVOWlhbVZqZENoMFpYaDBLVHNLSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdJSEpsZEhWeWJpQnZZ
bW9nYVhNZw0KUkdsamRHbHZibUZ5ZVR4emRISnBibWNzSUc5aWFtVmpkRDQ3Q2lBZ0lDQWdJQ0FnSUNBZ0lIMEtJQ0FnSUNBZ0lD
QWdJQ0FnWTJGMFkyZ0tJQ0FnSUNBZ0lDQWdJQ0FnZXdvZw0KSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdjbVYwZFhKdUlHWmhiSE5sT3dv
Z0lDQWdJQ0FnSUNBZ0lDQjlDaUFnSUNBZ0lDQWdmUW9LSUNBZ0lDQWdJQ0J6ZEdGMGFXTWdjM1J5YVc1bg0KSUVWeWNtOXlTbk52
YmloemRISnBibWNnYldWemMyRm5aU3dnYzNSeWFXNW5JR052WkdVcENpQWdJQ0FnSUNBZ2V3b2dJQ0FnSUNBZ0lDQWdJQ0JLWVha
aFUyTnlhWEIwVTJWeQ0KYVdGc2FYcGxjaUJ6WlhJZ1BTQnVaWGNnU21GMllWTmpjbWx3ZEZObGNtbGhiR2w2WlhJb0tUc0tJQ0Fn
SUNBZ0lDQWdJQ0FnUkdsamRHbHZibUZ5ZVR4emRISnBibWNzSUc5aQ0KYW1WamRENGdiMkpxSUQwZ2JtVjNJRVJwWTNScGIyNWhj
bms4YzNSeWFXNW5MQ0J2WW1wbFkzUStLQ2s3Q2lBZ0lDQWdJQ0FnSUNBZ0lHOWlhbHNpYjJzaVhTQTlJR1poYkhObA0KT3dvZ0lD
QWdJQ0FnSUNBZ0lDQnZZbXBiSW1WeWNtOXlJbDBnUFNCdFpYTnpZV2RsT3dvZ0lDQWdJQ0FnSUNBZ0lDQnZZbXBiSW1OdlpHVWlY
U0E5SUdOdlpHVTdDaUFnSUNBZw0KSUNBZ0lDQWdJSEpsZEhWeWJpQnpaWEl1VTJWeWFXRnNhWHBsS0c5aWFpazdDaUFnSUNBZ0lD
QWdmUW9LSUNBZ0lDQWdJQ0J6ZEdGMGFXTWdkbTlwWkNCQmNIQmxibVJEYjNKeg0KS0ZOMGNtbHVaMEoxYVd4a1pYSWdjMklzSUhO
MGNtbHVaeUJ2Y21sbmFXNHBDaUFnSUNBZ0lDQWdld29nSUNBZ0lDQWdJQ0FnSUNCcFppQW9JWE4wY21sdVp5NUpjMDUxYkd4UA0K
Y2tWdGNIUjVLRzl5YVdkcGJpa3BDaUFnSUNBZ0lDQWdJQ0FnSUhzS0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnSUhOaUxrRndjR1Z1WkNn
aVFXTmpaWE56TFVOdmJuUnliMnd0UVd4cw0KYjNjdFQzSnBaMmx1T2lBaUtTNUJjSEJsYm1Rb2IzSnBaMmx1S1M1QmNIQmxibVFv
SWx4eVhHNGlLVHNLSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdJSE5pTGtGd2NHVnVaQ2dpVm1GeQ0KZVRvZ1QzSnBaMmx1WEhKY2JpSXBP
d29nSUNBZ0lDQWdJQ0FnSUNCOUNpQWdJQ0FnSUNBZ0lDQWdJSE5pTGtGd2NHVnVaQ2dpUVdOalpYTnpMVU52Ym5SeWIyd3RRV3hz
YjNjdA0KVFdWMGFHOWtjem9nUjBWVUxDQlFUMU5VTENCUVFWUkRTQ3dnUkVWTVJWUkZMQ0JQVUZSSlQwNVRYSEpjYmlJcE93b2dJ
Q0FnSUNBZ0lDQWdJQ0J6WWk1QmNIQmxibVFvSWtGag0KWTJWemN5MURiMjUwY205c0xVRnNiRzkzTFVobFlXUmxjbk02SUVOdmJu
UmxiblF0Vkhsd1pTd2dXQzFQY0dWdVRtVjRkWE1zSUZndFMyOXlaU3dnV0MxTGIzSmxMVlJ2YTJWdQ0KWEhKY2JpSXBPd29nSUNB
Z0lDQWdJQ0FnSUNCellpNUJjSEJsYm1Rb0lrRmpZMlZ6Y3kxRGIyNTBjbTlzTFVWNGNHOXpaUzFJWldGa1pYSnpPaUJZTFV0dmNt
VXRRWE4wY21Gcw0KTFZCeWIzaDVYSEpjYmlJcE93b2dJQ0FnSUNBZ0lDQWdJQ0J6WWk1QmNIQmxibVFvSWxndFMyOXlaUzFCYzNS
eVlXd3RVSEp2ZUhrNklHeHZZMkZzWEhKY2JpSXBPd29nSUNBZw0KSUNBZ0lIMEtDaUFnSUNBZ0lDQWdjM1JoZEdsaklIWnZhV1Fn
VTJWdVpFcHpiMjRvVG1WMGQyOXlhMU4wY21WaGJTQnVjeXdnYVc1MElITjBZWFIxY3l3Z2MzUnlhVzVuSUdweg0KYjI0c0lITjBj
bWx1WnlCdmNtbG5hVzRwQ2lBZ0lDQWdJQ0FnZXdvZ0lDQWdJQ0FnSUNBZ0lDQmllWFJsVzEwZ1ltOWtlU0E5SUVWdVkyOWthVzVu
TGxWVVJqZ3VSMlYwUW5sMA0KWlhNb2FuTnZiaWs3Q2lBZ0lDQWdJQ0FnSUNBZ0lGTjBjbWx1WjBKMWFXeGtaWElnYzJJZ1BTQnVa
WGNnVTNSeWFXNW5RblZwYkdSbGNpZ3BPd29nSUNBZ0lDQWdJQ0FnSUNCeg0KWWk1QmNIQmxibVFvSWtoVVZGQXZNUzR4SUNJcExr
RndjR1Z1WkNoemRHRjBkWE11Vkc5VGRISnBibWNvUTNWc2RIVnlaVWx1Wm04dVNXNTJZWEpwWVc1MFEzVnNkSFZ5WlNrcA0KTGtG
d2NHVnVaQ2duSUNjcExrRndjR1Z1WkNoU1pXRnpiMjRvYzNSaGRIVnpLU2t1UVhCd1pXNWtLQ0pjY2x4dUlpazdDaUFnSUNBZ0lD
QWdJQ0FnSUhOaUxrRndjR1Z1WkNnaQ0KUTI5dWRHVnVkQzFVZVhCbE9pQmhjSEJzYVdOaGRHbHZiaTlxYzI5dU95QmphR0Z5YzJW
MFBYVjBaaTA0WEhKY2JpSXBPd29nSUNBZ0lDQWdJQ0FnSUNCQmNIQmxibVJEYjNKeg0KS0hOaUxDQnZjbWxuYVc0cE93b2dJQ0Fn
SUNBZ0lDQWdJQ0J6WWk1QmNIQmxibVFvSWtOaFkyaGxMVU52Ym5SeWIydzZJRzV2TFhOMGIzSmxYSEpjYmlJcE93b2dJQ0FnSUNB
Zw0KSUNBZ0lDQnpZaTVCY0hCbGJtUW9Ja052Ym5SbGJuUXRUR1Z1WjNSb09pQWlLUzVCY0hCbGJtUW9ZbTlrZVM1TVpXNW5kR2d1
Vkc5VGRISnBibWNvUTNWc2RIVnlaVWx1Wm04dQ0KU1c1MllYSnBZVzUwUTNWc2RIVnlaU2twTGtGd2NHVnVaQ2dpWEhKY2JpSXBP
d29nSUNBZ0lDQWdJQ0FnSUNCellpNUJjSEJsYm1Rb0lrTnZibTVsWTNScGIyNDZJR05zYjNObA0KWEhKY2JseHlYRzRpS1RzS0lD
QWdJQ0FnSUNBZ0lDQWdZbmwwWlZ0ZElHaGxZV1FnUFNCRmJtTnZaR2x1Wnk1QlUwTkpTUzVIWlhSQ2VYUmxjeWh6WWk1VWIxTjBj
bWx1WnlncA0KS1RzS0lDQWdJQ0FnSUNBZ0lDQWdkSEo1Q2lBZ0lDQWdJQ0FnSUNBZ0lIc0tJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ0lH
NXpMbGR5YVhSbEtHaGxZV1FzSURBc0lHaGxZV1F1VEdWdQ0KWjNSb0tUc0tJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ0lHbG1JQ2hpYjJS
NUxreGxibWQwYUNBK0lEQXBJRzV6TGxkeWFYUmxLR0p2Wkhrc0lEQXNJR0p2WkhrdVRHVnVaM1JvS1RzSw0KSUNBZ0lDQWdJQ0Fn
SUNBZ0lDQWdJRzV6TGtac2RYTm9LQ2s3Q2lBZ0lDQWdJQ0FnSUNBZ0lIMEtJQ0FnSUNBZ0lDQWdJQ0FnWTJGMFkyZ2dleUI5Q2lB
Z0lDQWdJQ0FnZlFvSw0KSUNBZ0lDQWdJQ0J6ZEdGMGFXTWdkbTlwWkNCVFpXNWtVSEpsWm14cFoyaDBLRTVsZEhkdmNtdFRkSEps
WVcwZ2JuTXNJSE4wY21sdVp5QnZjbWxuYVc0cENpQWdJQ0FnSUNBZw0KZXdvZ0lDQWdJQ0FnSUNBZ0lDQlRkSEpwYm1kQ2RXbHNa
R1Z5SUhOaUlEMGdibVYzSUZOMGNtbHVaMEoxYVd4a1pYSW9LVHNLSUNBZ0lDQWdJQ0FnSUNBZ2MySXVRWEJ3Wlc1aw0KS0NKSVZG
UlFMekV1TVNBeU1EUWdUbThnUTI5dWRHVnVkRnh5WEc0aUtUc0tJQ0FnSUNBZ0lDQWdJQ0FnUVhCd1pXNWtRMjl5Y3loellpd2di
M0pwWjJsdUtUc0tJQ0FnSUNBZw0KSUNBZ0lDQWdjMkl1UVhCd1pXNWtLQ0pCWTJObGMzTXRRMjl1ZEhKdmJDMU5ZWGd0UVdkbE9p
QTJNREJjY2x4dUlpazdDaUFnSUNBZ0lDQWdJQ0FnSUhOaUxrRndjR1Z1WkNnaQ0KUTJGamFHVXRRMjl1ZEhKdmJEb2dibTh0YzNS
dmNtVmNjbHh1SWlrN0NpQWdJQ0FnSUNBZ0lDQWdJSE5pTGtGd2NHVnVaQ2dpUTI5dWJtVmpkR2x2YmpvZ1kyeHZjMlZjY2x4dQ0K
WEhKY2JpSXBPd29nSUNBZ0lDQWdJQ0FnSUNCaWVYUmxXMTBnYUdWaFpDQTlJRVZ1WTI5a2FXNW5Ma0ZUUTBsSkxrZGxkRUo1ZEdW
ektITmlMbFJ2VTNSeWFXNW5LQ2twT3dvZw0KSUNBZ0lDQWdJQ0FnSUNCMGNua2dleUJ1Y3k1WGNtbDBaU2hvWldGa0xDQXdMQ0Jv
WldGa0xreGxibWQwYUNrN0lHNXpMa1pzZFhOb0tDazdJSDBnWTJGMFkyZ2dleUI5Q2lBZw0KSUNBZ0lDQWdmUW9LSUNBZ0lDQWdJ
Q0J6ZEdGMGFXTWdjM1J5YVc1bklGSmxZWE52YmlocGJuUWdjM1JoZEhWektRb2dJQ0FnSUNBZ0lIc0tJQ0FnSUNBZ0lDQWdJQ0Fn
YzNkcA0KZEdOb0lDaHpkR0YwZFhNcENpQWdJQ0FnSUNBZ0lDQWdJSHNLSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdJR05oYzJVZ01qQXdP
aUJ5WlhSMWNtNGdJazlMSWpzS0lDQWdJQ0FnSUNBZw0KSUNBZ0lDQWdJR05oYzJVZ01qQXhPaUJ5WlhSMWNtNGdJa055WldGMFpX
UWlPd29nSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdZMkZ6WlNBeU1ESTZJSEpsZEhWeWJpQWlRV05qWlhCMA0KWldRaU93b2dJQ0FnSUNB
Z0lDQWdJQ0FnSUNBZ1kyRnpaU0F5TURRNklISmxkSFZ5YmlBaVRtOGdRMjl1ZEdWdWRDSTdDaUFnSUNBZ0lDQWdJQ0FnSUNBZ0lD
QmpZWE5sSURNdw0KTkRvZ2NtVjBkWEp1SUNKT2IzUWdUVzlrYVdacFpXUWlPd29nSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdZMkZ6WlNB
ME1EQTZJSEpsZEhWeWJpQWlRbUZrSUZKbGNYVmxjM1FpT3dvZw0KSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdZMkZ6WlNBME1ERTZJSEps
ZEhWeWJpQWlWVzVoZFhSb2IzSnBlbVZrSWpzS0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnSUdOaGMyVWdOREF6T2lCeQ0KWlhSMWNtNGdJ
a1p2Y21KcFpHUmxiaUk3Q2lBZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0JqWVhObElEUXdORG9nY21WMGRYSnVJQ0pPYjNRZ1JtOTFibVFp
T3dvZ0lDQWdJQ0FnSUNBZw0KSUNBZ0lDQWdZMkZ6WlNBME1EVTZJSEpsZEhWeWJpQWlUV1YwYUc5a0lFNXZkQ0JCYkd4dmQyVmtJ
anNLSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdJR05oYzJVZ05EQTVPaUJ5WlhSMQ0KY200Z0lrTnZibVpzYVdOMElqc0tJQ0FnSUNBZ0lD
QWdJQ0FnSUNBZ0lHTmhjMlVnTkRFek9pQnlaWFIxY200Z0lsQmhlV3h2WVdRZ1ZHOXZJRXhoY21kbElqc0tJQ0FnSUNBZw0KSUNB
Z0lDQWdJQ0FnSUdOaGMyVWdOREl5T2lCeVpYUjFjbTRnSWxWdWNISnZZMlZ6YzJGaWJHVWdSVzUwYVhSNUlqc0tJQ0FnSUNBZ0lD
QWdJQ0FnSUNBZ0lHTmhjMlVnTkRJNQ0KT2lCeVpYUjFjbTRnSWxSdmJ5Qk5ZVzU1SUZKbGNYVmxjM1J6SWpzS0lDQWdJQ0FnSUNB
Z0lDQWdJQ0FnSUdOaGMyVWdOVEF3T2lCeVpYUjFjbTRnSWtsdWRHVnlibUZzSUZObA0KY25abGNpQkZjbkp2Y2lJN0NpQWdJQ0Fn
SUNBZ0lDQWdJQ0FnSUNCallYTmxJRFV3TWpvZ2NtVjBkWEp1SUNKQ1lXUWdSMkYwWlhkaGVTSTdDaUFnSUNBZ0lDQWdJQ0FnSUNB
Zw0KSUNCallYTmxJRFV3TXpvZ2NtVjBkWEp1SUNKVFpYSjJhV05sSUZWdVlYWmhhV3hoWW14bElqc0tJQ0FnSUNBZ0lDQWdJQ0Fn
SUNBZ0lHTmhjMlVnTlRBME9pQnlaWFIxY200Zw0KSWtkaGRHVjNZWGtnVkdsdFpXOTFkQ0k3Q2lBZ0lDQWdJQ0FnSUNBZ0lDQWdJ
Q0JrWldaaGRXeDBPaUJ5WlhSMWNtNGdJbE4wWVhSMWN5STdDaUFnSUNBZ0lDQWdJQ0FnSUgwSw0KSUNBZ0lDQWdJQ0I5Q2dvZ0lD
QWdJQ0FnSUhOMFlYUnBZeUIyYjJsa0lFWnZjbmRoY21Rb1RtVjBkMjl5YTFOMGNtVmhiU0JqYkdsbGJuUlRkSEpsWVcwc0lITjBj
bWx1WnlCdA0KWlhSb2IyUXNJSE4wY21sdVp5QjFjSE4wY21WaGJWQmhkR2dzSUdKNWRHVmJYU0JpYjJSNUxDQnpkSEpwYm1jZ2Iz
SnBaMmx1S1FvZ0lDQWdJQ0FnSUhzS0lDQWdJQ0FnSUNBZw0KSUNBZ2MzUnlhVzVuSUdGa2JXbHVWRzlyWlc0Z1BTQkZiblpwY205
dWJXVnVkQzVIWlhSRmJuWnBjbTl1YldWdWRGWmhjbWxoWW14bEtDSkJVMVJTUVV4ZlFVUk5TVTVmVkU5TA0KUlU0aUtUc0tJQ0Fn
SUNBZ0lDQWdJQ0FnYVc1MElIUnBiV1Z2ZFhSTmN5QTlJSFZ3YzNSeVpXRnRVR0YwYUM1VGRHRnlkSE5YYVhSb0tDSXZZWEJwTDJ4
dloybHVMMjl3Wlc1ag0KYjJSbEx5SXNJRk4wY21sdVowTnZiWEJoY21semIyNHVUM0prYVc1aGJDa2dQeUJNYjJkcGJsUnBiV1Z2
ZFhSTmN5QTZJRkJ5YjNoNVZHbHRaVzkxZEUxek93b2dJQ0FnSUNBZw0KSUNBZ0lDQlVZM0JEYkdsbGJuUWdkWEFnUFNCdVpYY2dW
R053UTJ4cFpXNTBLQ2s3Q2lBZ0lDQWdJQ0FnSUNBZ0lIUnllUW9nSUNBZ0lDQWdJQ0FnSUNCN0NpQWdJQ0FnSUNBZw0KSUNBZ0lD
QWdJQ0JKUVhONWJtTlNaWE4xYkhRZ1lYSWdQU0IxY0M1Q1pXZHBia052Ym01bFkzUW9JakV5Tnk0d0xqQXVNU0lzSUhWd2MzUnla
V0Z0VUc5eWRDd2diblZzYkN3Zw0KYm5Wc2JDazdDaUFnSUNBZ0lDQWdJQ0FnSUNBZ0lDQnBaaUFvSVdGeUxrRnplVzVqVjJGcGRF
aGhibVJzWlM1WFlXbDBUMjVsS0RNd01EQXNJR1poYkhObEtTa0tJQ0FnSUNBZw0KSUNBZ0lDQWdJQ0FnSUhzS0lDQWdJQ0FnSUNB
Z0lDQWdJQ0FnSUNBZ0lDQlRaVzVrU25OdmJpaGpiR2xsYm5SVGRISmxZVzBzSURVd015d2dSWEp5YjNKS2MyOXVLQ0pCYzNSeQ0K
WVd4SWRXSWdiMlptYkdsdVpTQnZkU0JwYm1GalpYTnphWFpsYkNCbGJTQXhNamN1TUM0d0xqRTZJaUFySUhWd2MzUnlaV0Z0VUc5
eWRDQXJJQ0l1SWl3Z0ltRnpkSEpoYkY5dg0KWm1ac2FXNWxJaWtzSUc5eWFXZHBiaWs3Q2lBZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0Fn
SUNBZ2NtVjBkWEp1T3dvZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnZlFvZ0lDQWdJQ0FnSUNBZw0KSUNBZ0lDQWdkSEo1SUhzZ2RYQXVS
VzVrUTI5dWJtVmpkQ2hoY2lrN0lIMEtJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ0lHTmhkR05vSUNoRmVHTmxjSFJwYjI0Z1pYZ3BDaUFn
SUNBZw0KSUNBZ0lDQWdJQ0FnSUNCN0NpQWdJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdVMlZ1WkVwemIyNG9ZMnhwWlc1MFUzUnla
V0Z0TENBMU1ETXNJRVZ5Y205eVNuTnZiaWdpUVhOMA0KY21Gc1NIVmlJRzltWm14cGJtVWdiM1VnYVc1aFkyVnpjMmwyWld3Z1pX
MGdNVEkzTGpBdU1DNHhPaUlnS3lCMWNITjBjbVZoYlZCdmNuUWdLeUFpTGlBaUlDc2daWGd1VFdWeg0KYzJGblpTd2dJbUZ6ZEhK
aGJGOXZabVpzYVc1bElpa3NJRzl5YVdkcGJpazdDaUFnSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnY21WMGRYSnVPd29nSUNBZ0lD
QWdJQ0FnSUNBZw0KSUNBZ2ZRb2dJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ2RYQXVVbVZqWldsMlpWUnBiV1Z2ZFhRZ1BTQjBhVzFsYjNW
MFRYTTdDaUFnSUNBZ0lDQWdJQ0FnSUNBZ0lDQjFjQzVUWlc1aw0KVkdsdFpXOTFkQ0E5SUhScGJXVnZkWFJOY3pzS0lDQWdJQ0Fn
SUNBZ0lDQWdJQ0FnSUU1bGRIZHZjbXRUZEhKbFlXMGdkWE1nUFNCMWNDNUhaWFJUZEhKbFlXMG9LVHNLQ2lBZw0KSUNBZ0lDQWdJ
Q0FnSUNBZ0lDQlRkSEpwYm1kQ2RXbHNaR1Z5SUhKbGNTQTlJRzVsZHlCVGRISnBibWRDZFdsc1pHVnlLQ2s3Q2lBZ0lDQWdJQ0Fn
SUNBZ0lDQWdJQ0J5WlhFdQ0KUVhCd1pXNWtLRzFsZEdodlpDa3VRWEJ3Wlc1a0tDY2dKeWt1UVhCd1pXNWtLSFZ3YzNSeVpXRnRV
R0YwYUNrdVFYQndaVzVrS0NJZ1NGUlVVQzh4TGpGY2NseHVJaWs3Q2lBZw0KSUNBZ0lDQWdJQ0FnSUNBZ0lDQnlaWEV1UVhCd1pX
NWtLQ0pJYjNOME9pQXhNamN1TUM0d0xqRTZJaWt1UVhCd1pXNWtLSFZ3YzNSeVpXRnRVRzl5ZEM1VWIxTjBjbWx1WnloRA0KZFd4
MGRYSmxTVzVtYnk1SmJuWmhjbWxoYm5SRGRXeDBkWEpsS1NrdVFYQndaVzVrS0NKY2NseHVJaWs3Q2lBZ0lDQWdJQ0FnSUNBZ0lD
QWdJQ0J5WlhFdVFYQndaVzVrS0NKQg0KWTJObGNIUTZJR0Z3Y0d4cFkyRjBhVzl1TDJwemIyNWNjbHh1SWlrN0NpQWdJQ0FnSUNB
Z0lDQWdJQ0FnSUNCeVpYRXVRWEJ3Wlc1a0tDSlBjbWxuYVc0NklHaDBkSEE2THk4eA0KTWpjdU1DNHdMakU2SWlrdVFYQndaVzVr
S0hWd2MzUnlaV0Z0VUc5eWRDNVViMU4wY21sdVp5aERkV3gwZFhKbFNXNW1ieTVKYm5aaGNtbGhiblJEZFd4MGRYSmxLU2t1UVhC
dw0KWlc1a0tDSmNjbHh1SWlrN0NpQWdJQ0FnSUNBZ0lDQWdJQ0FnSUNCeVpYRXVRWEJ3Wlc1a0tDSlZjMlZ5TFVGblpXNTBPaUJM
YjNKbExVRnpkSEpoYkV4dlkyRnNVSEp2ZUhrdg0KTVZ4eVhHNGlLVHNLSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdJSEpsY1M1QmNIQmxi
bVFvSWtOdmJtNWxZM1JwYjI0NklHTnNiM05sWEhKY2JpSXBPd29nSUNBZ0lDQWdJQ0FnSUNBZw0KSUNBZ2FXWWdLQ0Z6ZEhKcGJt
Y3VTWE5PZFd4c1QzSkZiWEIwZVNoaFpHMXBibFJ2YTJWdUtTa2djbVZ4TGtGd2NHVnVaQ2dpUVhWMGFHOXlhWHBoZEdsdmJqb2dR
bVZoY21WeQ0KSUNJcExrRndjR1Z1WkNoaFpHMXBibFJ2YTJWdUtTNUJjSEJsYm1Rb0lseHlYRzRpS1RzS0lDQWdJQ0FnSUNBZ0lD
QWdJQ0FnSUdsbUlDaGliMlI1SUNFOUlHNTFiR3dwQ2lBZw0KSUNBZ0lDQWdJQ0FnSUNBZ0lDQjdDaUFnSUNBZ0lDQWdJQ0FnSUNB
Z0lDQWdJQ0FnY21WeExrRndjR1Z1WkNnaVEyOXVkR1Z1ZEMxVWVYQmxPaUJoY0hCc2FXTmhkR2x2Ymk5cQ0KYzI5dVhISmNiaUlw
T3dvZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ0lISmxjUzVCY0hCbGJtUW9Ja052Ym5SbGJuUXRUR1Z1WjNSb09pQWlLUzVCY0hC
bGJtUW9ZbTlrZVM1TQ0KWlc1bmRHZ3VWRzlUZEhKcGJtY29RM1ZzZEhWeVpVbHVabTh1U1c1MllYSnBZVzUwUTNWc2RIVnlaU2tw
TGtGd2NHVnVaQ2dpWEhKY2JpSXBPd29nSUNBZ0lDQWdJQ0FnSUNBZw0KSUNBZ2ZRb2dJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ2NtVnhM
a0Z3Y0dWdVpDZ2lYSEpjYmlJcE93b2dJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ1lubDBaVnRkSUhKbGNVaGxZV1FnUFNCRg0KYm1OdlpH
bHVaeTVCVTBOSlNTNUhaWFJDZVhSbGN5aHlaWEV1Vkc5VGRISnBibWNvS1NrN0NpQWdJQ0FnSUNBZ0lDQWdJQ0FnSUNCMWN5NVhj
bWwwWlNoeVpYRklaV0ZrTENBdw0KTENCeVpYRklaV0ZrTGt4bGJtZDBhQ2s3Q2lBZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0JwWmlBb1lt
OWtlU0FoUFNCdWRXeHNJQ1ltSUdKdlpIa3VUR1Z1WjNSb0lENGdNQ2tnZFhNdQ0KVjNKcGRHVW9ZbTlrZVN3Z01Dd2dZbTlrZVM1
TVpXNW5kR2dwT3dvZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnZFhNdVJteDFjMmdvS1RzS0NpQWdJQ0FnSUNBZ0lDQWdJQ0FnSUNBdg0K
THlCTVpTQmhJR05oWW1WallXeG9ieUJrWVNCeVpYTndiM04wWVNCaGRHVWdYSEpjYmx4eVhHNHVDaUFnSUNBZ0lDQWdJQ0FnSUNB
Z0lDQk5aVzF2Y25sVGRISmxZVzBnY21Weg0KY0VKMVppQTlJRzVsZHlCTlpXMXZjbmxUZEhKbFlXMG9LVHNLSUNBZ0lDQWdJQ0Fn
SUNBZ0lDQWdJR0o1ZEdWYlhTQmlkV1lnUFNCdVpYY2dZbmwwWlZzeE5qTTRORjA3Q2lBZw0KSUNBZ0lDQWdJQ0FnSUNBZ0lDQnBi
blFnYUdWaFpFVnVaQ0E5SUMweE93b2dJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ2QyaHBiR1VnS0dobFlXUkZibVFnUENBd0tRb2dJQ0Fn
SUNBZw0KSUNBZ0lDQWdJQ0FnZXdvZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ0lHbHVkQ0J1T3dvZ0lDQWdJQ0FnSUNBZ0lDQWdJ
Q0FnSUNBZ0lIUnllU0I3SUc0Z1BTQjFjeTVTWldGaw0KS0dKMVppd2dNQ3dnWW5WbUxreGxibWQwYUNrN0lIMEtJQ0FnSUNBZ0lD
QWdJQ0FnSUNBZ0lDQWdJQ0JqWVhSamFDQW9TVTlGZUdObGNIUnBiMjRnWlhncENpQWdJQ0FnSUNBZw0KSUNBZ0lDQWdJQ0FnSUNB
Z2V3b2dJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnSUNCVFpXNWtTbk52YmloamJHbGxiblJUZEhKbFlXMHNJRFV3TkN3Z1JY
SnliM0pLYzI5dQ0KS0NKQmMzUnlZV3hJZFdJZ2JtRnZJSEpsYzNCdmJtUmxkU0JoSUhSbGJYQnZJR1Z0SURFeU55NHdMakF1TVRv
aUlDc2dkWEJ6ZEhKbFlXMVFiM0owSUNzZ0lpNGdJaUFySUdWNA0KTGsxbGMzTmhaMlVzSUNKaGMzUnlZV3hmZEdsdFpXOTFkQ0lw
TENCdmNtbG5hVzRwT3dvZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0J5WlhSMWNtNDdDaUFnSUNBZw0KSUNBZ0lDQWdJ
Q0FnSUNBZ0lDQWdmUW9nSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnSUdsbUlDaHVJRHc5SURBcElHSnlaV0ZyT3dvZ0lDQWdJQ0Fn
SUNBZ0lDQWdJQ0FnSUNBZw0KSUdsbUlDaHlaWE53UW5WbUxreGxibWQwYUNBcklHNGdQaUEyTlRVek5pa0tJQ0FnSUNBZ0lDQWdJ
Q0FnSUNBZ0lDQWdJQ0I3Q2lBZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnSUNBZw0KSUNBZ0lGTmxibVJLYzI5dUtHTnNhV1Z1ZEZOMGNt
VmhiU3dnTlRBeUxDQkZjbkp2Y2twemIyNG9JbEpsYzNCdmMzUmhJR2x1ZG1Gc2FXUmhJR1J2SUVGemRISmhiRWgxWWk0aQ0KTENB
aVlYTjBjbUZzWDJKaFpGOXlaWE53YjI1elpTSXBMQ0J2Y21sbmFXNHBPd29nSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ0lD
QnlaWFIxY200N0NpQWdJQ0FnSUNBZw0KSUNBZ0lDQWdJQ0FnSUNBZ2ZRb2dJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdJSEpsYzNC
Q2RXWXVWM0pwZEdVb1luVm1MQ0F3TENCdUtUc0tJQ0FnSUNBZ0lDQWdJQ0FnSUNBZw0KSUNBZ0lDQm9aV0ZrUlc1a0lEMGdSbWx1
WkVobFlXUmxja1Z1WkNoeVpYTndRblZtTGtkbGRFSjFabVpsY2lncExDQW9hVzUwS1hKbGMzQkNkV1l1VEdWdVozUm9LVHNLSUNB
Zw0KSUNBZ0lDQWdJQ0FnSUNBZ0lIMEtJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ0lHbG1JQ2hvWldGa1JXNWtJRHdnTUNrS0lDQWdJQ0Fn
SUNBZ0lDQWdJQ0FnSUhzS0lDQWdJQ0FnSUNBZw0KSUNBZ0lDQWdJQ0FnSUNCVFpXNWtTbk52YmloamJHbGxiblJUZEhKbFlXMHNJ
RFV3TWl3Z1JYSnliM0pLYzI5dUtDSlNaWE53YjNOMFlTQnBiblpoYkdsa1lTQmtieUJCYzNSeQ0KWVd4SWRXSXVJaXdnSW1GemRI
SmhiRjlpWVdSZmNtVnpjRzl1YzJVaUtTd2diM0pwWjJsdUtUc0tJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0J5WlhSMWNtNDdD
aUFnSUNBZw0KSUNBZ0lDQWdJQ0FnSUNCOUNnb2dJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ1lubDBaVnRkSUhCaGNuUnBZV3dnUFNCeVpY
TndRblZtTGxSdlFYSnlZWGtvS1RzS0lDQWdJQ0FnSUNBZw0KSUNBZ0lDQWdJSE4wY21sdVp5QnlaWE53U0dWaFpDQTlJRVZ1WTI5
a2FXNW5Ma0ZUUTBsSkxrZGxkRk4wY21sdVp5aHdZWEowYVdGc0xDQXdMQ0JvWldGa1JXNWtLVHNLSUNBZw0KSUNBZ0lDQWdJQ0Fn
SUNBZ0lITjBjbWx1WjF0ZElHaHNJRDBnY21WemNFaGxZV1F1VTNCc2FYUW9ibVYzSUhOMGNtbHVaMXRkSUhzZ0lseHlYRzRpSUgw
c0lGTjBjbWx1WjFOdw0KYkdsMFQzQjBhVzl1Y3k1T2IyNWxLVHNLSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdJR2x1ZENCemRHRjBkWE1n
UFNBMU1ESTdDaUFnSUNBZ0lDQWdJQ0FnSUNBZ0lDQnpkSEpwYm1jZw0KYzNSaGRIVnpWR1Y0ZENBOUlDSkNZV1FnUjJGMFpYZGhl
U0k3Q2lBZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0JwWmlBb2FHd3VUR1Z1WjNSb0lENGdNQ2tLSUNBZ0lDQWdJQ0FnSUNBZw0KSUNBZ0lI
c0tJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0J6ZEhKcGJtZGJYU0J6YkNBOUlHaHNXekJkTGxOd2JHbDBLQ2NnSnlrN0NpQWdJ
Q0FnSUNBZ0lDQWdJQ0FnSUNBZw0KSUNBZ2FXWWdLSE5zTGt4bGJtZDBhQ0ErUFNBeUtTQnBiblF1VkhKNVVHRnljMlVvYzJ4Yk1W
MHNJRTUxYldKbGNsTjBlV3hsY3k1T2IyNWxMQ0JEZFd4MGRYSmxTVzVtYnk1Sg0KYm5aaGNtbGhiblJEZFd4MGRYSmxMQ0J2ZFhR
Z2MzUmhkSFZ6S1RzS0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ0lDQnBaaUFvYzJ3dVRHVnVaM1JvSUQ0OUlETXBJSE4wWVhSMQ0K
YzFSbGVIUWdQU0J6ZEhKcGJtY3VTbTlwYmlnaUlDSXNJSE5zTENBeUxDQnpiQzVNWlc1bmRHZ2dMU0F5S1RzS0lDQWdJQ0FnSUNB
Z0lDQWdJQ0FnSUgwS0lDQWdJQ0FnSUNBZw0KSUNBZ0lDQWdJSE4wY21sdVp5QmpkSGx3WlNBOUlDSmhjSEJzYVdOaGRHbHZiaTlx
YzI5dU95QmphR0Z5YzJWMFBYVjBaaTA0SWpzS0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnSUd4dg0KYm1jZ2NtVnpjRU52Ym5SbGJuUk1a
VzVuZEdnZ1BTQXRNVHNLSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdJR0p2YjJ3Z1kyaDFibXRsWkNBOUlHWmhiSE5sT3dvZ0lDQWdJQ0Fn
SUNBZw0KSUNBZ0lDQWdabTl5SUNocGJuUWdhU0E5SURFN0lHa2dQQ0JvYkM1TVpXNW5kR2c3SUdrckt5a0tJQ0FnSUNBZ0lDQWdJ
Q0FnSUNBZ0lIc0tJQ0FnSUNBZ0lDQWdJQ0FnSUNBZw0KSUNBZ0lDQnBiblFnWXlBOUlHaHNXMmxkTGtsdVpHVjRUMllvSnpvbktU
c0tJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0JwWmlBb1l5QThQU0F3S1NCamIyNTBhVzUxWlRzSw0KSUNBZ0lDQWdJQ0FnSUNB
Z0lDQWdJQ0FnSUNCemRISnBibWNnYUc0Z1BTQm9iRnRwWFM1VGRXSnpkSEpwYm1jb01Dd2dZeWt1VkhKcGJTZ3BMbFJ2VEc5M1pY
SkpiblpoY21saA0KYm5Rb0tUc0tJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0J6ZEhKcGJtY2dhSFlnUFNCb2JGdHBYUzVUZFdK
emRISnBibWNvWXlBcklERXBMbFJ5YVcwb0tUc0tJQ0FnSUNBZw0KSUNBZ0lDQWdJQ0FnSUNBZ0lDQnBaaUFvYUc0Z1BUMGdJbU52
Ym5SbGJuUXRkSGx3WlNJZ0ppWWdhSFl1VEdWdVozUm9JRDRnTUNrS0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnSUNBZw0KSUNCN0NpQWdJ
Q0FnSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnSUdOMGVYQmxJRDBnYUhZdVZHOU1iM2RsY2tsdWRtRnlhV0Z1ZENncExsTjBZWEow
YzFkcGRHZ29JbUZ3Y0d4cA0KWTJGMGFXOXVMMnB6YjI0aUtTQS9JR2gySURvZ0ltRndjR3hwWTJGMGFXOXVMMnB6YjI0N0lHTm9Z
WEp6WlhROWRYUm1MVGdpT3dvZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnSUNBZw0KSUgwS0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ0lD
QmxiSE5sSUdsbUlDaG9iaUE5UFNBaVkyOXVkR1Z1ZEMxc1pXNW5kR2dpS1FvZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnSUNBZw0KSUhz
S0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnYkc5dVp5QndZWEp6WldRN0NpQWdJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ0lD
QWdJQ0FnSUdsbUlDaHNiMjVuTGxSeQ0KZVZCaGNuTmxLR2gyTENCT2RXMWlaWEpUZEhsc1pYTXVUbTl1WlN3Z1EzVnNkSFZ5WlVs
dVptOHVTVzUyWVhKcFlXNTBRM1ZzZEhWeVpTd2diM1YwSUhCaGNuTmxaQ2tnSmlZZw0KY0dGeWMyVmtJRDQ5SURBcElISmxjM0JE
YjI1MFpXNTBUR1Z1WjNSb0lEMGdjR0Z5YzJWa093b2dJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdJSDBLSUNBZ0lDQWdJQ0FnSUNB
Zw0KSUNBZ0lDQWdJQ0JsYkhObElHbG1JQ2hvYmlBOVBTQWlkSEpoYm5ObVpYSXRaVzVqYjJScGJtY2lJQ1ltSUdoMkxsUnZURzkz
WlhKSmJuWmhjbWxoYm5Rb0tTNUpibVJsZUU5bQ0KS0NKamFIVnVhMlZrSWl3Z1UzUnlhVzVuUTI5dGNHRnlhWE52Ymk1UGNtUnBi
bUZzS1NBK1BTQXdLUW9nSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnSUhzS0lDQWdJQ0FnSUNBZw0KSUNBZ0lDQWdJQ0FnSUNBZ0lD
QWdZMmgxYm10bFpDQTlJSFJ5ZFdVN0NpQWdJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdmUW9nSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdm
UW9nSUNBZw0KSUNBZ0lDQWdJQ0FnSUNBZ2FXWWdLSE4wWVhSMWN5QTlQU0F5TURRZ2ZId2djM1JoZEhWeklEMDlJRE13TkNrZ2Nt
VnpjRU52Ym5SbGJuUk1aVzVuZEdnZ1BTQXdPd29nSUNBZw0KSUNBZ0lDQWdJQ0FnSUNBZ2FXWWdLSEpsYzNCRGIyNTBaVzUwVEdW
dVozUm9JRDRnVFdGNFVtVnpjRzl1YzJVcENpQWdJQ0FnSUNBZ0lDQWdJQ0FnSUNCN0NpQWdJQ0FnSUNBZw0KSUNBZ0lDQWdJQ0Fn
SUNBZ1UyVnVaRXB6YjI0b1kyeHBaVzUwVTNSeVpXRnRMQ0ExTURJc0lFVnljbTl5U25OdmJpZ2lVbVZ6Y0c5emRHRWdaRzhnUVhO
MGNtRnNTSFZpSUdkeQ0KWVc1a1pTQmtaVzFoYVhNdUlpd2dJbUZ6ZEhKaGJGOXlaWE53YjI1elpWOTBiMjlmYkdGeVoyVWlLU3dn
YjNKcFoybHVLVHNLSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnSUNCeQ0KWlhSMWNtNDdDaUFnSUNBZ0lDQWdJQ0FnSUNBZ0lDQjlD
aUFnSUNBZ0lDQWdJQ0FnSUNBZ0lDQnBaaUFvWTJoMWJtdGxaQ2tLSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdJSHNLSUNBZw0KSUNBZ0lD
QWdJQ0FnSUNBZ0lDQWdJQ0F2THlCU1pYQmhjM05oSUc4Z1kyOXljRzhnWTJoMWJtdGxaQ0JqY25VN0lHeGxJR0YwWlNCdklIVndj
M1J5WldGdElHWmxZMmhoY2k0Sw0KSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnSUNCM2FHbHNaU0FvZEhKMVpTa0tJQ0FnSUNBZ0lD
QWdJQ0FnSUNBZ0lDQWdJQ0I3Q2lBZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnSUNBZw0KSUNBZ0lHbHVkQ0J1T3dvZ0lDQWdJQ0FnSUNB
Z0lDQWdJQ0FnSUNBZ0lDQWdJQ0IwY25rZ2V5QnVJRDBnZFhNdVVtVmhaQ2hpZFdZc0lEQXNJR0oxWmk1TVpXNW5kR2dwT3lCOQ0K
Q2lBZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdJR05oZEdOb0lDaEpUMFY0WTJWd2RHbHZiaWtLSUNBZ0lDQWdJQ0FnSUNB
Z0lDQWdJQ0FnSUNBZ0lDQWdld29nSUNBZw0KSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdZbkpsWVdzN0NpQWdJQ0Fn
SUNBZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnSUgwS0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnSUNBZw0KSUNBZ0lDQWdhV1lnS0c0Z1BEMGdN
Q2tnWW5KbFlXczdDaUFnSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ0lHbG1JQ2h5WlhOd1FuVm1Ma3hsYm1kMGFDQXJJRzRn
UGlCTg0KWVhoU1pYTndiMjV6WlNBcklEWTFOVE0yS1FvZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0I3Q2lBZ0lDQWdJ
Q0FnSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnSUNCVA0KWlc1a1NuTnZiaWhqYkdsbGJuUlRkSEpsWVcwc0lEVXdNaXdnUlhKeWIz
SktjMjl1S0NKU1pYTndiM04wWVNCa2J5QkJjM1J5WVd4SWRXSWdaM0poYm1SbElHUmxiV0ZwY3k0aQ0KTENBaVlYTjBjbUZzWDNK
bGMzQnZibk5sWDNSdmIxOXNZWEpuWlNJcExDQnZjbWxuYVc0cE93b2dJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ0lD
QWdjbVYwZFhKdQ0KT3dvZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0I5Q2lBZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnSUNB
Z0lDQWdJSEpsYzNCQ2RXWXVWM0pwZEdVb1luVm1MQ0F3TENCdQ0KS1RzS0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ0lDQjlDaUFn
SUNBZ0lDQWdJQ0FnSUNBZ0lDQjlDaUFnSUNBZ0lDQWdJQ0FnSUNBZ0lDQmxiSE5sSUdsbUlDaHlaWE53UTI5dQ0KZEdWdWRFeGxi
bWQwYUNBK1BTQXdLUW9nSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdld29nSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnSUhkb2FXeGxJQ2h5
WlhOd1FuVm1Ma3hsYm1kMA0KYUNBdElDaG9aV0ZrUlc1a0lDc2dOQ2tnUENCeVpYTndRMjl1ZEdWdWRFeGxibWQwYUNrS0lDQWdJ
Q0FnSUNBZ0lDQWdJQ0FnSUNBZ0lDQjdDaUFnSUNBZ0lDQWdJQ0FnSUNBZw0KSUNBZ0lDQWdJQ0FnSUdsdWRDQnVPd29nSUNBZ0lD
QWdJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ0lDQjBjbmtnZXlCdUlEMGdkWE11VW1WaFpDaGlkV1lzSURBc0lHSjFaaTVNWlc1bg0KZEdn
cE95QjlDaUFnSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ0lHTmhkR05vSUNoSlQwVjRZMlZ3ZEdsdmJpQmxlQ2tLSUNBZ0lD
QWdJQ0FnSUNBZ0lDQWdJQ0FnSUNBZw0KSUNBZ2V3b2dJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdVMlZ1WkVw
emIyNG9ZMnhwWlc1MFUzUnlaV0Z0TENBMU1EUXNJRVZ5Y205eVNuTnZiaWdpUVhOMA0KY21Gc1NIVmlJRzVoYnlCeVpYTndiMjVr
WlhVZ1lTQjBaVzF3YnlCbGJTQXhNamN1TUM0d0xqRTZJaUFySUhWd2MzUnlaV0Z0VUc5eWRDQXJJQ0l1SUNJZ0t5QmxlQzVOWlhO
eg0KWVdkbExDQWlZWE4wY21Gc1gzUnBiV1Z2ZFhRaUtTd2diM0pwWjJsdUtUc0tJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0Fn
SUNBZ0lDQWdJSEpsZEhWeWJqc0tJQ0FnSUNBZw0KSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnZlFvZ0lDQWdJQ0FnSUNBZ0lDQWdJ
Q0FnSUNBZ0lDQWdJQ0JwWmlBb2JpQThQU0F3S1NCaWNtVmhhenNLSUNBZ0lDQWdJQ0FnSUNBZw0KSUNBZ0lDQWdJQ0FnSUNBZ2FX
WWdLSEpsYzNCQ2RXWXVUR1Z1WjNSb0lDMGdLR2hsWVdSRmJtUWdLeUEwS1NBcklHNGdQaUJ5WlhOd1EyOXVkR1Z1ZEV4bGJtZDBh
Q0FySURZMQ0KTlRNMktRb2dJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnSUNCN0NpQWdJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ0lD
QWdJQ0FnSUNBZ0lDQlRaVzVrU25OdmJpaGpiR2xsYm5SVA0KZEhKbFlXMHNJRFV3TWl3Z1JYSnliM0pLYzI5dUtDSlNaWE53YjNO
MFlTQnBiblpoYkdsa1lTQmtieUJCYzNSeVlXeElkV0l1SWl3Z0ltRnpkSEpoYkY5aVlXUmZjbVZ6Y0c5dQ0KYzJVaUtTd2diM0pw
WjJsdUtUc0tJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdJSEpsZEhWeWJqc0tJQ0FnSUNBZ0lDQWdJQ0FnSUNB
Z0lDQWdJQ0FnSUNBZw0KZlFvZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0J5WlhOd1FuVm1MbGR5YVhSbEtHSjFaaXdn
TUN3Z2JpazdDaUFnSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnZlFvZw0KSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdmUW9nSUNBZ0lDQWdJ
Q0FnSUNBZ0lDQWdaV3h6WlFvZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnZXdvZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnSUNBZw0KSUM4dklG
TmxiU0JEYjI1MFpXNTBMVXhsYm1kMGFEb2diR1VnWVhSbElHOGdkWEJ6ZEhKbFlXMGdabVZqYUdGeUxnb2dJQ0FnSUNBZ0lDQWdJ
Q0FnSUNBZ0lDQWdJSGRvYVd4bA0KSUNoMGNuVmxLUW9nSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnSUhzS0lDQWdJQ0FnSUNBZ0lD
QWdJQ0FnSUNBZ0lDQWdJQ0FnYVc1MElHNDdDaUFnSUNBZ0lDQWdJQ0FnSUNBZw0KSUNBZ0lDQWdJQ0FnSUhSeWVTQjdJRzRnUFNC
MWN5NVNaV0ZrS0dKMVppd2dNQ3dnWW5WbUxreGxibWQwYUNrN0lIMEtJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnSUNBZw0K
WTJGMFkyZ2dLRWxQUlhoalpYQjBhVzl1S1FvZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0I3Q2lBZ0lDQWdJQ0FnSUNB
Z0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnSUNCaQ0KY21WaGF6c0tJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ2ZRb2dJQ0Fn
SUNBZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnSUNCcFppQW9iaUE4UFNBd0tTQmljbVZoYXpzSw0KSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdJ
Q0FnSUNBZ0lDQWdhV1lnS0hKbGMzQkNkV1l1VEdWdVozUm9JQ3NnYmlBK0lFMWhlRkpsYzNCdmJuTmxJQ3NnTmpVMU16WXBDaUFn
SUNBZw0KSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnSUhzS0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ0lGTmxi
bVJLYzI5dUtHTnNhV1Z1ZEZOMGNtVmhiU3dnTlRBeQ0KTENCRmNuSnZja3B6YjI0b0lsSmxjM0J2YzNSaElHUnZJRUZ6ZEhKaGJF
aDFZaUJuY21GdVpHVWdaR1Z0WVdsekxpSXNJQ0poYzNSeVlXeGZjbVZ6Y0c5dWMyVmZkRzl2WDJ4aA0KY21kbElpa3NJRzl5YVdk
cGJpazdDaUFnSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0J5WlhSMWNtNDdDaUFnSUNBZ0lDQWdJQ0FnSUNBZ0lD
QWdJQ0FnSUNBZw0KSUgwS0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnY21WemNFSjFaaTVYY21sMFpTaGlkV1lzSURB
c0lHNHBPd29nSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnSUgwSw0KSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdJSDBLQ2lBZ0lDQWdJQ0Fn
SUNBZ0lDQWdJQ0JpZVhSbFcxMGdablZzYkNBOUlISmxjM0JDZFdZdVZHOUJjbkpoZVNncE93b2dJQ0FnSUNBZw0KSUNBZ0lDQWdJ
Q0FnYVc1MElHSnZaSGxUZEdGeWRDQTlJR2hsWVdSRmJtUWdLeUEwT3dvZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnYVc1MElHRjJZV2xz
WVdKc1pTQTlJR1oxYkd3dQ0KVEdWdVozUm9JQzBnWW05a2VWTjBZWEowT3dvZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnYVc1MElHSnZa
SGxNWlc0Z1BTQmhkbUZwYkdGaWJHVTdDaUFnSUNBZ0lDQWdJQ0FnSUNBZw0KSUNCcFppQW9jbVZ6Y0VOdmJuUmxiblJNWlc1bmRH
Z2dQajBnTUNBbUppQmliMlI1VEdWdUlENGdjbVZ6Y0VOdmJuUmxiblJNWlc1bmRHZ3BJR0p2WkhsTVpXNGdQU0FvYVc1MA0KS1hK
bGMzQkRiMjUwWlc1MFRHVnVaM1JvT3dvZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnYVdZZ0tHSnZaSGxNWlc0Z1BDQXdLU0JpYjJSNVRH
VnVJRDBnTURzS0lDQWdJQ0FnSUNBZw0KSUNBZ0lDQWdJR2xtSUNoaWIyUjVUR1Z1SUQ0Z1RXRjRVbVZ6Y0c5dWMyVXBDaUFnSUNB
Z0lDQWdJQ0FnSUNBZ0lDQjdDaUFnSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnVTJWdQ0KWkVwemIyNG9ZMnhwWlc1MFUzUnlaV0Z0
TENBMU1ESXNJRVZ5Y205eVNuTnZiaWdpVW1WemNHOXpkR0VnWkc4Z1FYTjBjbUZzU0hWaUlHZHlZVzVrWlNCa1pXMWhhWE11SWl3
Zw0KSW1GemRISmhiRjl5WlhOd2IyNXpaVjkwYjI5ZmJHRnlaMlVpS1N3Z2IzSnBaMmx1S1RzS0lDQWdJQ0FnSUNBZ0lDQWdJQ0Fn
SUNBZ0lDQnlaWFIxY200N0NpQWdJQ0FnSUNBZw0KSUNBZ0lDQWdJQ0I5Q2dvZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnVTNSeWFXNW5R
blZwYkdSbGNpQnZkWFJJSUQwZ2JtVjNJRk4wY21sdVowSjFhV3hrWlhJb0tUc0tJQ0FnSUNBZw0KSUNBZ0lDQWdJQ0FnSUc5MWRF
Z3VRWEJ3Wlc1a0tDSklWRlJRTHpFdU1TQWlLUzVCY0hCbGJtUW9jM1JoZEhWekxsUnZVM1J5YVc1bktFTjFiSFIxY21WSmJtWnZM
a2x1ZG1GeQ0KYVdGdWRFTjFiSFIxY21VcEtTNUJjSEJsYm1Rb0p5QW5LUzVCY0hCbGJtUW9jM1JoZEhWelZHVjRkQ2t1UVhCd1pX
NWtLQ0pjY2x4dUlpazdDaUFnSUNBZ0lDQWdJQ0FnSUNBZw0KSUNCdmRYUklMa0Z3Y0dWdVpDZ2lRMjl1ZEdWdWRDMVVlWEJsT2lB
aUtTNUJjSEJsYm1Rb1kzUjVjR1VwTGtGd2NHVnVaQ2dpWEhKY2JpSXBPd29nSUNBZ0lDQWdJQ0FnSUNBZw0KSUNBZ1FYQndaVzVr
UTI5eWN5aHZkWFJJTENCdmNtbG5hVzRwT3dvZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnYjNWMFNDNUJjSEJsYm1Rb0lrTmhZMmhsTFVO
dmJuUnliMnc2SUc1dg0KTFhOMGIzSmxYSEpjYmlJcE93b2dJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ2FXWWdLR05vZFc1clpXUXBJRzkx
ZEVndVFYQndaVzVrS0NKVWNtRnVjMlpsY2kxRmJtTnZaR2x1WnpvZw0KWTJoMWJtdGxaRnh5WEc0aUtUc0tJQ0FnSUNBZ0lDQWdJ
Q0FnSUNBZ0lHVnNjMlVnYVdZZ0tITjBZWFIxY3lBaFBTQXlNRFFnSmlZZ2MzUmhkSFZ6SUNFOUlETXdOQ2tnYjNWMA0KU0M1QmNI
QmxibVFvSWtOdmJuUmxiblF0VEdWdVozUm9PaUFpS1M1QmNIQmxibVFvWW05a2VVeGxiaTVVYjFOMGNtbHVaeWhEZFd4MGRYSmxT
VzVtYnk1SmJuWmhjbWxoYm5SRA0KZFd4MGRYSmxLU2t1UVhCd1pXNWtLQ0pjY2x4dUlpazdDaUFnSUNBZ0lDQWdJQ0FnSUNBZ0lD
QnZkWFJJTGtGd2NHVnVaQ2dpUTI5dWJtVmpkR2x2YmpvZ1kyeHZjMlZjY2x4dQ0KWEhKY2JpSXBPd29nSUNBZ0lDQWdJQ0FnSUNB
Z0lDQWdZbmwwWlZ0ZElHOTFkRWhsWVdRZ1BTQkZibU52WkdsdVp5NUJVME5KU1M1SFpYUkNlWFJsY3lodmRYUklMbFJ2VTNSeQ0K
YVc1bktDa3BPd29nSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdkSEo1Q2lBZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0I3Q2lBZ0lDQWdJQ0FnSUNB
Z0lDQWdJQ0FnSUNBZ1kyeHBaVzUwVTNSeQ0KWldGdExsZHlhWFJsS0c5MWRFaGxZV1FzSURBc0lHOTFkRWhsWVdRdVRHVnVaM1Jv
S1RzS0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ0lDQnBaaUFvWW05a2VVeGxiaUErSURBZw0KSmlZZ2MzUmhkSFZ6SUNFOUlESXdO
Q0FtSmlCemRHRjBkWE1nSVQwZ016QTBLUW9nSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnSUhzS0lDQWdJQ0FnSUNBZ0lDQWdJQ0Fn
SUNBZw0KSUNBZ0lDQWdZMnhwWlc1MFUzUnlaV0Z0TGxkeWFYUmxLR1oxYkd3c0lHSnZaSGxUZEdGeWRDd2dZbTlrZVV4bGJpazdD
aUFnSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnZlFvZw0KSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnSUdOc2FXVnVkRk4wY21WaGJT
NUdiSFZ6YUNncE93b2dJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ2ZRb2dJQ0FnSUNBZ0lDQWdJQ0FnSUNBZw0KWTJGMFkyZ2dleUI5Q2lB
Z0lDQWdJQ0FnSUNBZ0lIMEtJQ0FnSUNBZ0lDQWdJQ0FnWTJGMFkyZ2dLRVY0WTJWd2RHbHZiaUJsZUNrS0lDQWdJQ0FnSUNBZ0lD
QWdld29nSUNBZw0KSUNBZ0lDQWdJQ0FnSUNBZ2RISjVJSHNnVTJWdVpFcHpiMjRvWTJ4cFpXNTBVM1J5WldGdExDQTFNRE1zSUVW
eWNtOXlTbk52YmlnaVFYTjBjbUZzU0hWaUlHOW1abXhwYm1VZw0KYjNVZ2FXNWhZMlZ6YzJsMlpXd2daVzBnTVRJM0xqQXVNQzR4
T2lJZ0t5QjFjSE4wY21WaGJWQnZjblFnS3lBaUxpQWlJQ3NnWlhndVRXVnpjMkZuWlN3Z0ltRnpkSEpoYkY5dg0KWm1ac2FXNWxJ
aWtzSUc5eWFXZHBiaWs3SUgwS0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnSUdOaGRHTm9JSHNnZlFvZ0lDQWdJQ0FnSUNBZ0lDQjlDaUFn
SUNBZ0lDQWdJQ0FnSUdacA0KYm1Gc2JIa0tJQ0FnSUNBZ0lDQWdJQ0FnZXdvZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnZEhKNUlIc2dk
WEF1UTJ4dmMyVW9LVHNnZlNCallYUmphQ0I3SUgwS0lDQWdJQ0FnSUNBZw0KSUNBZ2ZRb2dJQ0FnSUNBZ0lIMEtDaUFnSUNBZ0lD
QWdjM1JoZEdsaklHbHVkQ0JHYVc1a1NHVmhaR1Z5Ulc1a0tHSjVkR1ZiWFNCa1lYUmhMQ0JwYm5RZ2JHVnVaM1JvS1FvZw0KSUNB
Z0lDQWdJSHNLSUNBZ0lDQWdJQ0FnSUNBZ1ptOXlJQ2hwYm5RZ2FTQTlJREE3SUdrZ0t5QXpJRHdnYkdWdVozUm9PeUJwS3lzcENp
QWdJQ0FnSUNBZ0lDQWdJSHNLSUNBZw0KSUNBZ0lDQWdJQ0FnSUNBZ0lHbG1JQ2hrWVhSaFcybGRJRDA5SURFeklDWW1JR1JoZEdG
YmFTQXJJREZkSUQwOUlERXdJQ1ltSUdSaGRHRmJhU0FySURKZElEMDlJREV6SUNZbQ0KSUdSaGRHRmJhU0FySUROZElEMDlJREV3
S1NCeVpYUjFjbTRnYVRzS0lDQWdJQ0FnSUNBZ0lDQWdmUW9nSUNBZ0lDQWdJQ0FnSUNCeVpYUjFjbTRnTFRFN0NpQWdJQ0FnSUNB
Zw0KZlFvZ0lDQWdmUXA5Q2lkQUNncEJaR1F0Vkhsd1pTQXRWSGx3WlVSbFptbHVhWFJwYjI0Z0pITnZkWEpqWlNBdFVtVm1aWEps
Ym1ObFpFRnpjMlZ0WW14cFpYTWdKMU41YzNSbA0KYlM1WFpXSXVSWGgwWlc1emFXOXVjeWNnTFV4aGJtZDFZV2RsSUVOVGFHRnlj
QXBiUVhOMGNtRnNURzlqWVd4UWNtOTRlUzVUWlhKMlpYSmRPanBTZFc0b0pIQnZjblFzSUNSMQ0KY0hOMGNtVmhiU3dnSkd4dlox
QmhkR2dzSUNSa1pXSjFaeWtLDQojX19BU1RSQUxfQURNSU5fUFJPWFlfRU5EX18NCg==
`,
    "install.ps1": `
IyBBc3RyYWxIdWIgQnJpZGdlIC0gaW5zdGFsYWRvciAxLWNsaXF1ZSAobW9kZWxvcyBpbmRpdmlkdWFpcyArIGNvbWJvcykKIyBM
ZSAvdjEvbW9kZWxzIGUgL2NvbWJvcy92MS9tb2RlbHMgZG8gQXN0cmFsSHViIGUgbWVzY2xhIG9zIHByb3ZpZGVycwojICJhc3Ry
YWxodWIiIGUgImFzdHJhbGh1Yi1jb21ib3MiIG5vIG9wZW5jb2RlLmpzb24uCiMgQ29tcGFuaW9uIGRvIHBsdWdpbiBodHRwczov
L2dpdGh1Yi5jb20vaVRyaXN0YW9vL2tvcmUtYXN0cmFsaHViLXdpemFyZAoKJEVycm9yQWN0aW9uUHJlZmVyZW5jZSA9ICdTdG9w
JwoKJGFzdHJhbCAgPSAnaHR0cDovLzEyNy4wLjAuMTo0MzE5JwppZiAoJGVudjpBU1RSQUxfSFVCX1VSTCkgeyAkYXN0cmFsID0g
JGVudjpBU1RSQUxfSFVCX1VSTC5UcmltRW5kKCcvJykgfQokY2ZnUGF0aCA9IEpvaW4tUGF0aCAkSE9NRSAnLmNvbmZpZ1xvcGVu
Y29kZVxvcGVuY29kZS5qc29uJwoKV3JpdGUtSG9zdCAnJwpXcml0ZS1Ib3N0ICc9PT09PT09PT09PT09PT09PT09PT09PT09PT09
PT09PT09PT09PT09PT09PT09PScgLUZvcmVncm91bmRDb2xvciBDeWFuCldyaXRlLUhvc3QgJyAgQXN0cmFsSHViIEJyaWRnZSAt
IEluc3RhbGFkb3InIC1Gb3JlZ3JvdW5kQ29sb3IgQ3lhbgpXcml0ZS1Ib3N0ICc9PT09PT09PT09PT09PT09PT09PT09PT09PT09
PT09PT09PT09PT09PT09PT09PScgLUZvcmVncm91bmRDb2xvciBDeWFuCldyaXRlLUhvc3QgJycKCiMgLS0tLSAxLiBDb25maXJt
YSBxdWUgbyBBc3RyYWxIdWIgZXN0YSByb2RhbmRvIC0tLS0KV3JpdGUtSG9zdCAiWzEvNF0gVmVyaWZpY2FuZG8gQXN0cmFsSHVi
IGVtICRhc3RyYWwuLi4iCnRyeSB7CiAgICAkbGl2ZSA9IEludm9rZS1XZWJSZXF1ZXN0IC1VcmkgKCIkYXN0cmFsL2xpdmUiKSAt
VGltZW91dFNlYyAzIC1Vc2VCYXNpY1BhcnNpbmcKICAgIGlmICgkbGl2ZS5TdGF0dXNDb2RlIC1uZSAyMDApIHsgdGhyb3cgJ0hU
VFAgJyArICRsaXZlLlN0YXR1c0NvZGUgfQogICAgV3JpdGUtSG9zdCAnICAgICAgT0sgLSBBc3RyYWxIdWIgZXN0YSByb2RhbmRv
LicgLUZvcmVncm91bmRDb2xvciBHcmVlbgp9CmNhdGNoIHsKICAgIFdyaXRlLUhvc3QgJyAgICAgIEVSUk8gLSBBc3RyYWxIdWIg
bmFvIGVzdGEgcm9kYW5kbyEnIC1Gb3JlZ3JvdW5kQ29sb3IgUmVkCiAgICBXcml0ZS1Ib3N0ICcgICAgICBBYnJhIG8gQXN0cmFs
SHViIHByaW1laXJvIGUgcm9kZSBlc3NlIGluc3RhbGFkb3IgZGUgbm92by4nIC1Gb3JlZ3JvdW5kQ29sb3IgWWVsbG93CiAgICBl
eGl0IDEKfQoKIyAtLS0tIDIuIEJhaXhhIGxpc3RhIGRlIG1vZGVsb3MgZSBjb21ib3MgLS0tLQpXcml0ZS1Ib3N0ICcnCldyaXRl
LUhvc3QgJ1syLzRdIEJhaXhhbmRvIG1vZGVsb3MgZSBjb21ib3MgZG8gQXN0cmFsSHViLi4uJwp0cnkgewogICAgJHIgPSBJbnZv
a2UtV2ViUmVxdWVzdCAtVXJpICgiJGFzdHJhbC92MS9tb2RlbHMiKSAtVGltZW91dFNlYyAxMCAtVXNlQmFzaWNQYXJzaW5nCiAg
ICAkbW9kZWxzRGF0YSA9ICRyLkNvbnRlbnQgfCBDb252ZXJ0RnJvbS1Kc29uCiAgICAkbW9kZWxzID0gQCgkbW9kZWxzRGF0YS5k
YXRhKQogICAgaWYgKCRtb2RlbHMuQ291bnQgLWVxIDApIHsgdGhyb3cgJ2xpc3RhIHZhemlhJyB9CiAgICBXcml0ZS1Ib3N0ICgi
ICAgICAgT0sgLSB7MH0gbW9kZWxvcyBkaXNwb25pdmVpcy4iIC1mICRtb2RlbHMuQ291bnQpIC1Gb3JlZ3JvdW5kQ29sb3IgR3Jl
ZW4KfQpjYXRjaCB7CiAgICBXcml0ZS1Ib3N0ICcgICAgICBFUlJPIC0gc2VtIG1vZGVsb3Mgbm8gQXN0cmFsSHViLicgLUZvcmVn
cm91bmRDb2xvciBSZWQKICAgIFdyaXRlLUhvc3QgJyAgICAgIENyaWUgcGVsbyBtZW5vcyAxIGNvbnRhIGVtIGFsZ3VtIHByb3Zp
ZGVyIG5vIEFzdHJhbEh1Yi4nIC1Gb3JlZ3JvdW5kQ29sb3IgWWVsbG93CiAgICBleGl0IDEKfQoKJGNvbWJvcyA9IEAoKQokY29t
Ym9zRmV0Y2hlZCA9ICRmYWxzZQp0cnkgewogICAgJGNvbWJvc1JlcyA9ICRudWxsCiAgICBmb3JlYWNoICgkZXAgaW4gQCgiJGFz
dHJhbC9jb21ib3MvdjEvbW9kZWxzIiwgIiRhc3RyYWwvY29tYm9zL3YxIikpIHsKICAgICAgICB0cnkgewogICAgICAgICAgICAk
Y29tYm9zUmVzID0gSW52b2tlLVdlYlJlcXVlc3QgLVVyaSAkZXAgLVRpbWVvdXRTZWMgMTAgLVVzZUJhc2ljUGFyc2luZwogICAg
ICAgICAgICBpZiAoJGNvbWJvc1JlcykgeyBicmVhayB9CiAgICAgICAgfSBjYXRjaCB7fQogICAgfQogICAgaWYgKCRjb21ib3NS
ZXMpIHsKICAgICAgICAkY29tYm9zRmV0Y2hlZCA9ICR0cnVlCiAgICAgICAgaWYgKCRjb21ib3NSZXMuQ29udGVudCkgewogICAg
ICAgICAgICAkY29tYm9zRGF0YSA9ICRjb21ib3NSZXMuQ29udGVudCB8IENvbnZlcnRGcm9tLUpzb24KICAgICAgICAgICAgaWYg
KCRudWxsIC1uZSAkY29tYm9zRGF0YS5kYXRhKSB7ICRjb21ib3MgPSBAKCRjb21ib3NEYXRhLmRhdGEpIH0KICAgICAgICAgICAg
ZWxzZWlmICgkbnVsbCAtbmUgJGNvbWJvc0RhdGEuY29tYm9zKSB7ICRjb21ib3MgPSBAKCRjb21ib3NEYXRhLmNvbWJvcykgfQog
ICAgICAgICAgICBlbHNlaWYgKCRjb21ib3NEYXRhIC1pcyBbU3lzdGVtLkFycmF5XSkgeyAkY29tYm9zID0gQCgkY29tYm9zRGF0
YSkgfQogICAgICAgIH0KICAgICAgICBXcml0ZS1Ib3N0ICgiICAgICAgT0sgLSB7MH0gY29tYm9zIGRpc3Bvbml2ZWlzLiIgLWYg
JGNvbWJvcy5Db3VudCkgLUZvcmVncm91bmRDb2xvciBHcmVlbgogICAgfQogICAgZWxzZSB7CiAgICAgICAgV3JpdGUtSG9zdCAn
ICAgICAgQVZJU08gLSBuYW8gY29uc2VndWkgbGVyIG9zIGNvbWJvczsgYmxvY28gYXR1YWwgKHNlIGhvdXZlcikgc2VyYSBwcmVz
ZXJ2YWRvLicgLUZvcmVncm91bmRDb2xvciBZZWxsb3cKICAgIH0KfQpjYXRjaCB7CiAgICBXcml0ZS1Ib3N0ICcgICAgICBBVklT
TyAtIG5hbyBjb25zZWd1aSBsZXIgb3MgY29tYm9zOyBibG9jbyBhdHVhbCAoc2UgaG91dmVyKSBzZXJhIHByZXNlcnZhZG8uJyAt
Rm9yZWdyb3VuZENvbG9yIFllbGxvdwp9CgojIFJvdHVsb3MgYW1pZ2F2ZWlzIGRvcyBwcm92aWRlcnMgdXBzdHJlYW0KJGxhYmVs
cyA9IEB7CiAgICAnbnZpZGlhJyAgICAgID0gJ05WSURJQSBOSU0nCiAgICAnb3BlbmNvZGUnICAgID0gJ09wZW5Db2RlJwogICAg
J3Rva2VuaGFyYm9yJyA9ICdUb2tlbkhhcmJvcicKICAgICdzYW5kYmFzZScgICAgPSAnU2FuZEJhc2UnCiAgICAndG9rZW5yb3V0
ZXInID0gJ1Rva2VuUm91dGVyJwogICAgJ251bWVzJyAgICAgICA9ICdOdW1lcy5haScKICAgICdjY29kZScgICAgICAgPSAnQ0Nv
ZGUnCn0KCiMgRGVkdXBsaWNhIHBvciAnbmFtZScgKG8gQXN0cmFsSHViIGV4cG9lIGNhZGEgbW9kZWxvIDJ4OiBpZCBjdXJ0byAn
YmlnLXBpY2tsZScKIyBlIGlkIGNvbSBwcmVmaXhvICdvcGVuY29kZS9iaWctcGlja2xlJyAtIGFtYm9zIG1lc21vIG5hbWUpLiBN
YW50ZW0gbyBkZSBpZCBtYWlzIGN1cnRvLgokc2Vlbk5hbWUgPSBAe30KJGRlZHVwZWQgPSBAKCkKJGJ5TGVuID0gJG1vZGVscyB8
IFNvcnQtT2JqZWN0IHsgKCRfLmlkIC1hcyBbc3RyaW5nXSkuTGVuZ3RoIH0KZm9yZWFjaCAoJG0gaW4gJGJ5TGVuKSB7CiAgICBp
ZiAoLW5vdCAkbS5pZCkgeyBjb250aW51ZSB9CiAgICAkbmFtZUtleSA9IGlmICgkbS5uYW1lKSB7IFtzdHJpbmddJG0ubmFtZSB9
IGVsc2UgeyBbc3RyaW5nXSRtLmlkIH0KICAgIGlmICgkc2Vlbk5hbWUuQ29udGFpbnNLZXkoJG5hbWVLZXkpKSB7IGNvbnRpbnVl
IH0KICAgICRzZWVuTmFtZVskbmFtZUtleV0gPSAkdHJ1ZQogICAgJGRlZHVwZWQgKz0gJG0KfQokcmVtb3ZlZCA9ICRtb2RlbHMu
Q291bnQgLSAkZGVkdXBlZC5Db3VudAppZiAoJHJlbW92ZWQgLWd0IDApIHsgV3JpdGUtSG9zdCAoIiAgICAgIFJlbW92aWRvcyB7
MH0gbW9kZWxvcyBkdXBsaWNhZG9zIChtZXNtbyBuYW1lKS4iIC1mICRyZW1vdmVkKSAtRm9yZWdyb3VuZENvbG9yIERhcmtZZWxs
b3cgfQoKIyBNb250YSBvIG1hcGEgZGUgbW9kZWxzIG5vIGZvcm1hdG8gcXVlIG8gb3BlbmNvZGUuanNvbiBlc3BlcmEKJG1vZGVs
c0hhc2ggPSBbb3JkZXJlZF1Ae30KZm9yZWFjaCAoJG0gaW4gJGRlZHVwZWQpIHsKICAgICRiYXNlTmFtZSA9IGlmICgkbS5uYW1l
KSB7ICRtLm5hbWUgfSBlbHNlIHsgJG0uaWQgfQogICAgJG93bmVyID0gaWYgKCRtLm93bmVkX2J5KSB7ICRtLm93bmVkX2J5IH0g
ZWxzZSB7ICRtLnByb3ZpZGVyIH0KICAgICRsYWJlbCA9ICRudWxsCiAgICBpZiAoJG93bmVyIC1hbmQgJGxhYmVscy5Db250YWlu
c0tleSgkb3duZXIpKSB7ICRsYWJlbCA9ICRsYWJlbHNbJG93bmVyXSB9CiAgICAkZGlzcGxheU5hbWUgPSBpZiAoJGxhYmVsKSB7
ICIkYmFzZU5hbWUgKCRsYWJlbCkiIH0gZWxzZSB7ICIkYmFzZU5hbWUiIH0KICAgICRtb2RlbHNIYXNoWyRtLmlkXSA9IEB7IG5h
bWUgPSAkZGlzcGxheU5hbWUgfQp9CgokY29tYm9zSGFzaCA9IFtvcmRlcmVkXUB7fQpmb3JlYWNoICgkYyBpbiAkY29tYm9zKSB7
CiAgICAkY2lkID0gJG51bGwKICAgIGlmICgkYyAtaXMgW3N0cmluZ10pIHsgJGNpZCA9ICRjIH0KICAgIGVsc2VpZiAoJGMuaWQp
IHsgJGNpZCA9IFtzdHJpbmddJGMuaWQgfQogICAgZWxzZWlmICgkYy5uYW1lKSB7ICRjaWQgPSBbc3RyaW5nXSRjLm5hbWUgfQog
ICAgaWYgKC1ub3QgJGNpZCkgeyBjb250aW51ZSB9CiAgICAkY25hbWUgPSBpZiAoKCRjIC1pc25vdCBbc3RyaW5nXSkgLWFuZCAk
Yy5uYW1lKSB7IFtzdHJpbmddJGMubmFtZSB9IGVsc2UgeyAkY2lkIH0KICAgICRjb21ib3NIYXNoWyRjaWRdID0gQHsgbmFtZSA9
ICRjbmFtZSB9Cn0KCiMgQ29udmVydGUgUFNDdXN0b21PYmplY3QgcmVjdXJzaXZhbWVudGUgZW0gb3JkZXJlZCBoYXNodGFibGUg
KHByYSBwcmVzZXJ2YXIgb3JkZW0gbm8gQ29udmVydFRvLUpzb24gZGUgdm9sdGEpCmZ1bmN0aW9uIENvbnZlcnRUby1PcmRlcmVk
SGFzaHRhYmxlKCRvKSB7CiAgICBpZiAoJG51bGwgLWVxICRvKSB7IHJldHVybiAkbnVsbCB9CiAgICBpZiAoJG8gLWlzIFtTeXN0
ZW0uQ29sbGVjdGlvbnMuSURpY3Rpb25hcnldKSB7CiAgICAgICAgJGggPSBbb3JkZXJlZF1Ae30KICAgICAgICBmb3JlYWNoICgk
ayBpbiAkby5LZXlzKSB7ICRoW1tzdHJpbmddJGtdID0gQ29udmVydFRvLU9yZGVyZWRIYXNodGFibGUgJG9bJGtdIH0KICAgICAg
ICByZXR1cm4gJGgKICAgIH0KICAgIGlmICgkbyAtaXMgW1N5c3RlbS5NYW5hZ2VtZW50LkF1dG9tYXRpb24uUFNDdXN0b21PYmpl
Y3RdKSB7CiAgICAgICAgJGggPSBbb3JkZXJlZF1Ae30KICAgICAgICBmb3JlYWNoICgkcCBpbiAkby5QU09iamVjdC5Qcm9wZXJ0
aWVzKSB7ICRoWyRwLk5hbWVdID0gQ29udmVydFRvLU9yZGVyZWRIYXNodGFibGUgJHAuVmFsdWUgfQogICAgICAgIHJldHVybiAk
aAogICAgfQogICAgaWYgKCRvIC1pcyBbU3lzdGVtLkNvbGxlY3Rpb25zLklFbnVtZXJhYmxlXSAtYW5kIC1ub3QgKCRvIC1pcyBb
c3RyaW5nXSkpIHsKICAgICAgICAkbGlzdCA9IEAoKQogICAgICAgIGZvcmVhY2ggKCRpIGluICRvKSB7ICRsaXN0ICs9ICwgKENv
bnZlcnRUby1PcmRlcmVkSGFzaHRhYmxlICRpKSB9CiAgICAgICAgcmV0dXJuICRsaXN0CiAgICB9CiAgICByZXR1cm4gJG8KfQoK
IyAtLS0tIDMuIExlIG9wZW5jb2RlLmpzb24gYXR1YWwgLS0tLQpXcml0ZS1Ib3N0ICcnCldyaXRlLUhvc3QgIlszLzRdIExlbmRv
ICRjZmdQYXRoIgokY2ZnID0gW29yZGVyZWRdQHt9CmlmIChUZXN0LVBhdGggJGNmZ1BhdGgpIHsKICAgIHRyeSB7CiAgICAgICAg
JHJhdyA9IEdldC1Db250ZW50ICRjZmdQYXRoIC1SYXcgLUVuY29kaW5nIFVURjgKICAgICAgICBpZiAoJHJhdy5UcmltKCkpIHsK
ICAgICAgICAgICAgJHBhcnNlZCA9ICRyYXcgfCBDb252ZXJ0RnJvbS1Kc29uCiAgICAgICAgICAgICRjZmcgPSBDb252ZXJ0VG8t
T3JkZXJlZEhhc2h0YWJsZSAkcGFyc2VkCiAgICAgICAgfQogICAgICAgIFdyaXRlLUhvc3QgJyAgICAgIE9LIC0gY29uZmlnIGF0
dWFsIGNhcnJlZ2FkYS4nIC1Gb3JlZ3JvdW5kQ29sb3IgR3JlZW4KICAgIH0KICAgIGNhdGNoIHsKICAgICAgICBXcml0ZS1Ib3N0
ICcgICAgICBBVklTTyAtIG9wZW5jb2RlLmpzb24gY29tIEpTT04gaW52YWxpZG87IGNyaWFuZG8gdW0gbm92by4nIC1Gb3JlZ3Jv
dW5kQ29sb3IgWWVsbG93CiAgICAgICAgJGNmZyA9IFtvcmRlcmVkXUB7fQogICAgfQp9CmVsc2UgewogICAgV3JpdGUtSG9zdCAn
ICAgICAgU2VtIGNvbmZpZyBhdHVhbCAtIGNyaWFuZG8gdW0gbm92by4nCn0KCiMgR2FyYW50ZSBxdWUgcHJvdmlkZXJzIGV4aXN0
ZSBjb21vIGRpY2lvbmFyaW8KaWYgKC1ub3QgJGNmZy5Db250YWlucygncHJvdmlkZXJzJykgLW9yICRjZmdbJ3Byb3ZpZGVycydd
IC1pc25vdCBbU3lzdGVtLkNvbGxlY3Rpb25zLklEaWN0aW9uYXJ5XSkgewogICAgJGNmZ1sncHJvdmlkZXJzJ10gPSBbb3JkZXJl
ZF1Ae30KfQoKIyBQcmVzZXJ2YSBhcGlLZXkgY3VzdG9taXphZGEgc2UgamEgdGl2ZXIKJGV4aXN0aW5nS2V5ID0gJ2FzdHJhbC1s
b2NhbCcKaWYgKCRjZmdbJ3Byb3ZpZGVycyddLkNvbnRhaW5zKCdhc3RyYWxodWInKSkgewogICAgJHByZXYgPSAkY2ZnWydwcm92
aWRlcnMnXVsnYXN0cmFsaHViJ10KICAgIGlmICgkcHJldiAtaXMgW1N5c3RlbS5Db2xsZWN0aW9ucy5JRGljdGlvbmFyeV0gLWFu
ZCAkcHJldi5Db250YWlucygnc2V0dGluZ3MnKSAtYW5kICRwcmV2WydzZXR0aW5ncyddLkNvbnRhaW5zKCdhcGlLZXknKSkgewog
ICAgICAgICRrID0gW3N0cmluZ10kcHJldlsnc2V0dGluZ3MnXVsnYXBpS2V5J10KICAgICAgICBpZiAoJGsuVHJpbSgpKSB7ICRl
eGlzdGluZ0tleSA9ICRrIH0KICAgIH0KfQoKIyBNb250YSBvIGJsb2NvIGFzdHJhbGh1YiBjb21wbGV0byAobW9kZWxvcyBpbmRp
dmlkdWFpcykKJGNmZ1sncHJvdmlkZXJzJ11bJ2FzdHJhbGh1YiddID0gW29yZGVyZWRdQHsKICAgIG5hbWUgICAgID0gJ0FzdHJh
bEh1YiAoS29yZSknCiAgICBwYWNrYWdlICA9ICdAYWktc2RrL29wZW5haS1jb21wYXRpYmxlJwogICAgc2V0dGluZ3MgPSBbb3Jk
ZXJlZF1AewogICAgICAgIGJhc2VVUkwgPSAiJGFzdHJhbC92MSIKICAgICAgICBhcGlLZXkgID0gJGV4aXN0aW5nS2V5CiAgICB9
CiAgICBtb2RlbHMgICA9ICRtb2RlbHNIYXNoCn0KCiMgQ29tYm9zIChtb2RlbG8gdmlydHVhbCByb3RlYWRvIHBlbG8gQXN0cmFs
SHViIGVtIC9jb21ib3MvdjEpCmlmICgtbm90ICRjb21ib3NGZXRjaGVkKSB7CiAgICAjIExlaXR1cmEgZmFsaG91OiBuYW8gYXBh
Z2EgdW0gYmxvY28gYXN0cmFsaHViLWNvbWJvcyBxdWUgamEgZXN0aXZlc3NlIGNvbmZpZ3VyYWRvLgp9CmVsc2VpZiAoJGNvbWJv
c0hhc2guQ291bnQgLWd0IDApIHsKICAgICRjZmdbJ3Byb3ZpZGVycyddWydhc3RyYWxodWItY29tYm9zJ10gPSBbb3JkZXJlZF1A
ewogICAgICAgIG5hbWUgICAgID0gJ0FzdHJhbEh1YiBDb21ib3MnCiAgICAgICAgcGFja2FnZSAgPSAnQGFpLXNkay9vcGVuYWkt
Y29tcGF0aWJsZScKICAgICAgICBzZXR0aW5ncyA9IFtvcmRlcmVkXUB7CiAgICAgICAgICAgIGJhc2VVUkwgPSAiJGFzdHJhbC9j
b21ib3MvdjEiCiAgICAgICAgICAgIGFwaUtleSAgPSAkZXhpc3RpbmdLZXkKICAgICAgICB9CiAgICAgICAgbW9kZWxzICAgPSAk
Y29tYm9zSGFzaAogICAgfQp9CmVsc2VpZiAoJGNmZ1sncHJvdmlkZXJzJ10uQ29udGFpbnMoJ2FzdHJhbGh1Yi1jb21ib3MnKSkg
ewogICAgJGNmZ1sncHJvdmlkZXJzJ10uUmVtb3ZlKCdhc3RyYWxodWItY29tYm9zJykKfQoKIyAtLS0tIDQuIEdyYXZhIGF0b21p
Y28gLS0tLQpXcml0ZS1Ib3N0ICcnCldyaXRlLUhvc3QgJ1s0LzRdIFNhbHZhbmRvIG9wZW5jb2RlLmpzb24uLi4nCiRjZmdEaXIg
PSBTcGxpdC1QYXRoICRjZmdQYXRoIC1QYXJlbnQKaWYgKC1ub3QgKFRlc3QtUGF0aCAkY2ZnRGlyKSkgeyBOZXctSXRlbSAtSXRl
bVR5cGUgRGlyZWN0b3J5IC1QYXRoICRjZmdEaXIgLUZvcmNlIHwgT3V0LU51bGwgfQoKJGpzb25PdXQgPSAkY2ZnIHwgQ29udmVy
dFRvLUpzb24gLURlcHRoIDIwCiR0bXAgPSAkY2ZnUGF0aCArICcuYXN0cmFsLnRtcCcKJHV0ZjhOb0JvbSA9IE5ldy1PYmplY3Qg
U3lzdGVtLlRleHQuVVRGOEVuY29kaW5nICRmYWxzZQpbU3lzdGVtLklPLkZpbGVdOjpXcml0ZUFsbFRleHQoJHRtcCwgJGpzb25P
dXQsICR1dGY4Tm9Cb20pCk1vdmUtSXRlbSAtUGF0aCAkdG1wIC1EZXN0aW5hdGlvbiAkY2ZnUGF0aCAtRm9yY2UKV3JpdGUtSG9z
dCAnICAgICAgT0sgLSBncmF2YWRvIChhdG9taWMgcmVuYW1lLCBVVEYtOCBzZW0gQk9NKS4nIC1Gb3JlZ3JvdW5kQ29sb3IgR3Jl
ZW4KCldyaXRlLUhvc3QgJycKV3JpdGUtSG9zdCAnPT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09
PT0nIC1Gb3JlZ3JvdW5kQ29sb3IgQ3lhbgpXcml0ZS1Ib3N0ICgiICBJbnN0YWxhZG8hIHswfSBtb2RlbG9zIGUgezF9IGNvbWJv
cyBhdGl2b3MuIiAtZiAkbW9kZWxzSGFzaC5Db3VudCwgJGNvbWJvc0hhc2guQ291bnQpIC1Gb3JlZ3JvdW5kQ29sb3IgR3JlZW4K
V3JpdGUtSG9zdCAnPT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT0nIC1Gb3JlZ3JvdW5kQ29s
b3IgQ3lhbgpXcml0ZS1Ib3N0ICcnCldyaXRlLUhvc3QgJ1Byb3hpbW8gcGFzc286JyAtRm9yZWdyb3VuZENvbG9yIFllbGxvdwpX
cml0ZS1Ib3N0ICcgIDEuIEFicmEgdW1hIENPTlZFUlNBIE5PVkEgbm8gT3BlbkNvZGUgKG91IGZlY2hlIGUgYWJyYSBkZSBub3Zv
KScKV3JpdGUtSG9zdCAnICAyLiBDbGlxdWUgbm8gc2VsZXRvciBkZSBtb2RlbG8gKEJ1aWxkID4gLi4uKScKV3JpdGUtSG9zdCAn
ICAzLiBQcm9jdXJlIG9zIGdydXBvcyAiQXN0cmFsSHViIChLb3JlKSIgZSAiQXN0cmFsSHViIENvbWJvcyInCldyaXRlLUhvc3Qg
JycK
`,
    "install.bat": `
QGVjaG8gb2ZmDQpSRU0gPT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09
DQpSRU0gQXN0cmFsSHViIEJyaWRnZSAtIGluc3RhbGFkb3IgMS1jbGlxdWUgKGF1dG9jb250aWRvKQ0KUkVNIEV4dHJhaSBvIGlu
c3RhbGwucHMxIGVtYnV0aWRvIGVtIGJhc2U2NCBlIHJvZGEuIEVsZSBtZXNjbGEgb3MNClJFTSBwcm92aWRlcnMgImFzdHJhbGh1
YiIgKG1vZGVsb3MgaW5kaXZpZHVhaXMpIGUgImFzdHJhbGh1Yi1jb21ib3MiDQpSRU0gKGNvbWJvcyBlbSAvY29tYm9zL3YxKSBu
byBvcGVuY29kZS5qc29uIGNvbSB0dWRvIG8gcXVlIG8NClJFTSBBc3RyYWxIdWIgKGh0dHA6Ly8xMjcuMC4wLjE6NDMxOSkgZXhw
b2UuDQpSRU0NClJFTSBEZXBvaXMgaW5zdGFsYSBlIGluaWNpYSBvIGFzdHJhbC1hZG1pbi1wcm94eS5wczEgKHRhbWJlbSBlbWJ1
dGlkbw0KUkVNIGVtIGJhc2U2NCkgZW0gJUxPQ0FMQVBQREFUQSVcQXN0cmFsSHViV2F0Y2hlcjogZSBvIHByb3h5IGxvY2FsIGRh
DQpSRU0gYWJhIENvbnRhcyBkbyBwbHVnaW4gZW0gMTI3LjAuMC4xOjQxOTkxLCBjb20gYXRhbGhvIG5vIFN0YXJ0dXAuDQpSRU0g
TmFvIGRlcGVuZGUgZG8gZGFlbW9uIGRvIEtvcmUgbmVtIGRlIEQ6XEtvcmVcc291cmNlIHRlciBvIHByb3h5Lg0KUkVNDQpSRU0g
Q29tcGFuaW9uIGRvIHBsdWdpbiBodHRwczovL2dpdGh1Yi5jb20vaVRyaXN0YW9vL2tvcmUtYXN0cmFsaHViLXdpemFyZA0KUkVN
ID09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PQ0KDQpzZXRsb2NhbA0K
dGl0bGUgQXN0cmFsSHViIEJyaWRnZSAtIEluc3RhbGFkb3INCg0Kc2V0ICJTRUxGX0JBVD0lfmYwIg0Kc2V0ICJJTlNUQUxMX1BT
MT0lVEVNUCVcYXN0cmFsaHViLWluc3RhbGwtJVJBTkRPTSUtJVJBTkRPTSUucHMxIg0Kc2V0ICJUQVJHRVRfRElSPSVMT0NBTEFQ
UERBVEElXEFzdHJhbEh1YldhdGNoZXIiDQpzZXQgIkFETUlOX1BST1hZX1BTMT0lVEFSR0VUX0RJUiVcYXN0cmFsLWFkbWluLXBy
b3h5LnBzMSINCnNldCAiU1RBUlRVUF9ESVI9JUFQUERBVEElXE1pY3Jvc29mdFxXaW5kb3dzXFN0YXJ0IE1lbnVcUHJvZ3JhbXNc
U3RhcnR1cCINCnNldCAiQURNSU5fUFJPWFlfTElOSz0lU1RBUlRVUF9ESVIlXEFzdHJhbEh1YkFkbWluUHJveHkubG5rIg0KDQpl
Y2hvLg0KZWNobyBbMS80XSBJbnN0YWxhbmRvIG1vZGVsb3MgZSBjb21ib3Mgbm8gb3BlbmNvZGUuanNvbi4uLg0Kc2V0ICJFTUJF
RERFRF9QUzFfVEFSR0VUPSVJTlNUQUxMX1BTMSUiDQpwb3dlcnNoZWxsIC1Ob1Byb2ZpbGUgLUV4ZWN1dGlvblBvbGljeSBCeXBh
c3MgLUNvbW1hbmQgIiR0PVtJTy5GaWxlXTo6UmVhZEFsbFRleHQoJGVudjpTRUxGX0JBVCk7ICRtPVtyZWdleF06Ok1hdGNoKCR0
LCcoP3MpI19fQVNUUkFMX1BTMV9CRUdJTl9fXHI/XG4oLio/KVxyP1xuI19fQVNUUkFMX1BTMV9FTkRfXycpOyBpZigtbm90ICRt
LlN1Y2Nlc3MpeyBleGl0IDEgfTsgW0lPLkZpbGVdOjpXcml0ZUFsbEJ5dGVzKCRlbnY6RU1CRURERURfUFMxX1RBUkdFVCxbQ29u
dmVydF06OkZyb21CYXNlNjRTdHJpbmcoKCRtLkdyb3Vwc1sxXS5WYWx1ZSAtcmVwbGFjZSAnXHMnLCcnKSkpIg0KaWYgZXJyb3Js
ZXZlbCAxICgNCiAgICBlY2hvLg0KICAgIGVjaG8gRVJSTzogbmFvIGNvbnNlZ3VpIGV4dHJhaXIgaW5zdGFsbC5wczEgZG8gaW5z
dGFsYWRvci4NCiAgICBwYXVzZQ0KICAgIGVuZGxvY2FsICYgZXhpdCAvYiAxDQopDQoNCnBvd2Vyc2hlbGwgLU5vUHJvZmlsZSAt
RXhlY3V0aW9uUG9saWN5IEJ5cGFzcyAtRmlsZSAiJUlOU1RBTExfUFMxJSINCnNldCAiUkM9JUVSUk9STEVWRUwlIg0KaWYgZXhp
c3QgIiVJTlNUQUxMX1BTMSUiIGRlbCAvRiAvUSAiJUlOU1RBTExfUFMxJSIgPm51bCAyPm51bA0KDQplY2hvLg0KZWNobyBbMi80
XSBFeHRyYWluZG8gYXN0cmFsLWFkbWluLXByb3h5LnBzMSBlbWJ1dGlkbyBubyBpbnN0YWxhZG9yLi4uDQppZiBub3QgZXhpc3Qg
IiVUQVJHRVRfRElSJSIgbWtkaXIgIiVUQVJHRVRfRElSJSINCmlmIG5vdCBleGlzdCAiJVRBUkdFVF9ESVIlIiBnb3RvIHByb3h5
X2ZhaWwNCnNldCAiRU1CRURERURfUFMxX1RBUkdFVD0lQURNSU5fUFJPWFlfUFMxJSINCnBvd2Vyc2hlbGwgLU5vUHJvZmlsZSAt
RXhlY3V0aW9uUG9saWN5IEJ5cGFzcyAtQ29tbWFuZCAiJHQ9W0lPLkZpbGVdOjpSZWFkQWxsVGV4dCgkZW52OlNFTEZfQkFUKTsg
JG09W3JlZ2V4XTo6TWF0Y2goJHQsJyg/cykjX19BU1RSQUxfQURNSU5fUFJPWFlfQkVHSU5fX1xyP1xuKC4qPylccj9cbiNfX0FT
VFJBTF9BRE1JTl9QUk9YWV9FTkRfXycpOyBpZigtbm90ICRtLlN1Y2Nlc3MpeyBleGl0IDEgfTsgW0lPLkZpbGVdOjpXcml0ZUFs
bEJ5dGVzKCRlbnY6RU1CRURERURfUFMxX1RBUkdFVCxbQ29udmVydF06OkZyb21CYXNlNjRTdHJpbmcoKCRtLkdyb3Vwc1sxXS5W
YWx1ZSAtcmVwbGFjZSAnXHMnLCcnKSkpIg0KaWYgZXJyb3JsZXZlbCAxIGdvdG8gcHJveHlfZmFpbA0KaWYgbm90IGV4aXN0ICIl
QURNSU5fUFJPWFlfUFMxJSIgZ290byBwcm94eV9mYWlsDQplY2hvICAgICAgIE9LLg0KDQplY2hvLg0KZWNobyBbMy80XSBJbmlj
aWFuZG8gbyBwcm94eSBsb2NhbCBkYSBhYmEgQ29udGFzICgxMjcuMC4wLjE6NDE5OTEpLi4uDQpwb3dlcnNoZWxsIC1Ob1Byb2Zp
bGUgLUV4ZWN1dGlvblBvbGljeSBCeXBhc3MgLUNvbW1hbmQgIkdldC1DaW1JbnN0YW5jZSBXaW4zMl9Qcm9jZXNzIC1GaWx0ZXIg
J05hbWUgPSAnJ3Bvd2Vyc2hlbGwuZXhlJycnIHwgV2hlcmUtT2JqZWN0IHsgJF8uUHJvY2Vzc0lkIC1uZSAkUElEIC1hbmQgJF8u
Q29tbWFuZExpbmUgLWxpa2UgJyolQURNSU5fUFJPWFlfUFMxJSonIH0gfCBGb3JFYWNoLU9iamVjdCB7IFN0b3AtUHJvY2VzcyAt
SWQgJF8uUHJvY2Vzc0lkIC1Gb3JjZSAtRXJyb3JBY3Rpb24gU2lsZW50bHlDb250aW51ZSB9Ig0Kc3RhcnQgIiIgL0IgcG93ZXJz
aGVsbC5leGUgLU5vUHJvZmlsZSAtV2luZG93U3R5bGUgSGlkZGVuIC1FeGVjdXRpb25Qb2xpY3kgQnlwYXNzIC1GaWxlICIlQURN
SU5fUFJPWFlfUFMxJSINCnBvd2Vyc2hlbGwgLU5vUHJvZmlsZSAtRXhlY3V0aW9uUG9saWN5IEJ5cGFzcyAtQ29tbWFuZCAiJHAg
PSA0MTk5MTsgaWYgKCRlbnY6QVNUUkFMX1BST1hZX1BPUlQgLW1hdGNoICdeXGQrJCcpIHsgJHAgPSBbaW50XSRlbnY6QVNUUkFM
X1BST1hZX1BPUlQgfTsgJG9rID0gJGZhbHNlOyBmb3IgKCRpID0gMDsgJGkgLWx0IDgwOyAkaSsrKSB7IHRyeSB7ICRjID0gTmV3
LU9iamVjdCBOZXQuU29ja2V0cy5UY3BDbGllbnQ7ICRjLkNvbm5lY3QoJzEyNy4wLjAuMScsICRwKTsgJGMuQ2xvc2UoKTsgJG9r
ID0gJHRydWU7IGJyZWFrIH0gY2F0Y2ggeyBTdGFydC1TbGVlcCAtTWlsbGlzZWNvbmRzIDI1MCB9IH07IGlmICgtbm90ICRvaykg
eyBleGl0IDEgfSINCmlmIGVycm9ybGV2ZWwgMSBnb3RvIHByb3h5X2ZhaWwNCmVjaG8gICAgICAgT0sgLSBwcm94eSBsb2NhbCBy
b2RhbmRvLg0KDQplY2hvLg0KZWNobyBbNC80XSBDcmlhbmRvIGF0YWxobyBubyBTdGFydHVwIGRvIFdpbmRvd3MuLi4NCmlmIG5v
dCBleGlzdCAiJVNUQVJUVVBfRElSJSIgbWtkaXIgIiVTVEFSVFVQX0RJUiUiDQpwb3dlcnNoZWxsIC1Ob1Byb2ZpbGUgLUV4ZWN1
dGlvblBvbGljeSBCeXBhc3MgLUNvbW1hbmQgIiRzID0gTmV3LU9iamVjdCAtQ29tT2JqZWN0IFdTY3JpcHQuU2hlbGw7ICRsID0g
JHMuQ3JlYXRlU2hvcnRjdXQoJyVBRE1JTl9QUk9YWV9MSU5LJScpOyAkbC5UYXJnZXRQYXRoID0gJ3Bvd2Vyc2hlbGwuZXhlJzsg
JGwuQXJndW1lbnRzID0gJy1Ob1Byb2ZpbGUgLVdpbmRvd1N0eWxlIEhpZGRlbiAtRXhlY3V0aW9uUG9saWN5IEJ5cGFzcyAtRmls
ZSBcIiVBRE1JTl9QUk9YWV9QUzElXCInOyAkbC5Xb3JraW5nRGlyZWN0b3J5ID0gJyVUQVJHRVRfRElSJSc7ICRsLkljb25Mb2Nh
dGlvbiA9ICdwb3dlcnNoZWxsLmV4ZSwwJzsgJGwuV2luZG93U3R5bGUgPSA3OyAkbC5EZXNjcmlwdGlvbiA9ICdBc3RyYWxIdWIg
QWRtaW4gUHJveHkgLSBwcm94eSBsb2NhbCBkYSBhYmEgQ29udGFzICgxMjcuMC4wLjE6NDE5OTEpJzsgJGwuU2F2ZSgpIg0KaWYg
bm90IGV4aXN0ICIlQURNSU5fUFJPWFlfTElOSyUiIGdvdG8gcHJveHlfZmFpbA0KZWNobyAgICAgICBPSyAtIHZhaSByb2RhciBh
IGNhZGEgYm9vdCBkbyBXaW5kb3dzIChBc3RyYWxIdWJBZG1pblByb3h5LmxuaykuDQoNCmVjaG8uDQplY2hvID09PT09PT09PT09
PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09DQplY2hvICAgUHJvbnRvLg0KZWNobyA9PT09PT09PT09PT09PT09
PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PQ0KZWNoby4NCmVjaG8gTyBwcm94eSBsb2NhbCBkYSBhYmEgQ29udGFzIGZp
Y291IGVtIDEyNy4wLjAuMTo0MTk5MSBlIGluaWNpYSBubyBsb2dvbi4NCmVjaG8gUGFyYSBzeW5jIGF1dG9tYXRpY28gZGUgbW9k
ZWxvcyBlIGNvbWJvcyBlbSBiYWNrZ3JvdW5kLCB1c2Ugbw0KZWNobyBCYWl4YXIgYXV0by1zeW5jIChpbnN0YWxsLXdhdGNoZXIu
YmF0KSAtIGVsZSB0YW1iZW0gcmVhcHJvdmVpdGENCmVjaG8gZXN0ZSBwcm94eSBlIHJlZ3JhdmEgbyBvcGVuY29kZS5qc29uIGEg
Y2FkYSAyMCBzZWd1bmRvcy4NCmVjaG8uDQpwYXVzZQ0KZW5kbG9jYWwgJiBleGl0IC9iICVSQyUNCg0KOnByb3h5X2ZhaWwNCmVj
aG8gICAgICAgRVJSTzogbmFvIGNvbnNlZ3VpIGluc3RhbGFyIG91IGluaWNpYXIgbyBwcm94eSBsb2NhbCBlbSAlVEFSR0VUX0RJ
UiUuDQplY2hvICAgICAgIFZlamEgbyBsb2cgZW0gJVRBUkdFVF9ESVIlXGFzdHJhbC1hZG1pbi1wcm94eS5sb2cuDQplY2hvICAg
ICAgIE8gb3BlbmNvZGUuanNvbiAoc2UgbyBwYXNzbyAxIGZ1bmNpb25vdSkgZm9pIHByZXNlcnZhZG8uDQpwYXVzZQ0KZW5kbG9j
YWwgJiBleGl0IC9iIDENCg0KI19fQVNUUkFMX1BTMV9CRUdJTl9fDQpJeUJCYzNSeVlXeElkV0lnUW5KcFpHZGxJQzBnYVc1emRH
RnNZV1J2Y2lBeExXTnNhWEYxWlNBb2JXOWtaV3h2Y3lCcGJtUnBkbWxrZFdGcGN5QXJJR052YldKdmN5a0tJeUJNDQpaU0F2ZGpF
dmJXOWtaV3h6SUdVZ0wyTnZiV0p2Y3k5Mk1TOXRiMlJsYkhNZ1pHOGdRWE4wY21Gc1NIVmlJR1VnYldWelkyeGhJRzl6SUhCeWIz
WnBaR1Z5Y3dvaklDSmhjM1J5DQpZV3hvZFdJaUlHVWdJbUZ6ZEhKaGJHaDFZaTFqYjIxaWIzTWlJRzV2SUc5d1pXNWpiMlJsTG1w
emIyNHVDaU1nUTI5dGNHRnVhVzl1SUdSdklIQnNkV2RwYmlCb2RIUndjem92DQpMMmRwZEdoMVlpNWpiMjB2YVZSeWFYTjBZVzl2
TDJ0dmNtVXRZWE4wY21Gc2FIVmlMWGRwZW1GeVpBb0tKRVZ5Y205eVFXTjBhVzl1VUhKbFptVnlaVzVqWlNBOUlDZFRkRzl3DQpK
d29LSkdGemRISmhiQ0FnUFNBbmFIUjBjRG92THpFeU55NHdMakF1TVRvME16RTVKd3BwWmlBb0pHVnVkanBCVTFSU1FVeGZTRlZD
WDFWU1RDa2dleUFrWVhOMGNtRnNJRDBnDQpKR1Z1ZGpwQlUxUlNRVXhmU0ZWQ1gxVlNUQzVVY21sdFJXNWtLQ2N2SnlrZ2ZRb2tZ
MlpuVUdGMGFDQTlJRXB2YVc0dFVHRjBhQ0FrU0U5TlJTQW5MbU52Ym1acFoxeHZjR1Z1DQpZMjlrWlZ4dmNHVnVZMjlrWlM1cWMy
OXVKd29LVjNKcGRHVXRTRzl6ZENBbkp3cFhjbWwwWlMxSWIzTjBJQ2M5UFQwOVBUMDlQVDA5UFQwOVBUMDlQVDA5UFQwOVBUMDlQ
VDA5DQpQVDA5UFQwOVBUMDlQVDA5UFQwOVBUMDlQU2NnTFVadmNtVm5jbTkxYm1SRGIyeHZjaUJEZVdGdUNsZHlhWFJsTFVodmMz
UWdKeUFnUVhOMGNtRnNTSFZpSUVKeWFXUm5aU0F0DQpJRWx1YzNSaGJHRmtiM0luSUMxR2IzSmxaM0p2ZFc1a1EyOXNiM0lnUTNs
aGJncFhjbWwwWlMxSWIzTjBJQ2M5UFQwOVBUMDlQVDA5UFQwOVBUMDlQVDA5UFQwOVBUMDlQVDA5DQpQVDA5UFQwOVBUMDlQVDA5
UFQwOVBUMDlQU2NnTFVadmNtVm5jbTkxYm1SRGIyeHZjaUJEZVdGdUNsZHlhWFJsTFVodmMzUWdKeWNLQ2lNZ0xTMHRMU0F4TGlC
RGIyNW1hWEp0DQpZU0J4ZFdVZ2J5QkJjM1J5WVd4SWRXSWdaWE4wWVNCeWIyUmhibVJ2SUMwdExTMEtWM0pwZEdVdFNHOXpkQ0Fp
V3pFdk5GMGdWbVZ5YVdacFkyRnVaRzhnUVhOMGNtRnNTSFZpDQpJR1Z0SUNSaGMzUnlZV3d1TGk0aUNuUnllU0I3Q2lBZ0lDQWti
R2wyWlNBOUlFbHVkbTlyWlMxWFpXSlNaWEYxWlhOMElDMVZjbWtnS0NJa1lYTjBjbUZzTDJ4cGRtVWlLU0F0DQpWR2x0Wlc5MWRG
TmxZeUF6SUMxVmMyVkNZWE5wWTFCaGNuTnBibWNLSUNBZ0lHbG1JQ2drYkdsMlpTNVRkR0YwZFhORGIyUmxJQzF1WlNBeU1EQXBJ
SHNnZEdoeWIzY2dKMGhVDQpWRkFnSnlBcklDUnNhWFpsTGxOMFlYUjFjME52WkdVZ2ZRb2dJQ0FnVjNKcGRHVXRTRzl6ZENBbklD
QWdJQ0FnVDBzZ0xTQkJjM1J5WVd4SWRXSWdaWE4wWVNCeWIyUmhibVJ2DQpMaWNnTFVadmNtVm5jbTkxYm1SRGIyeHZjaUJIY21W
bGJncDlDbU5oZEdOb0lIc0tJQ0FnSUZkeWFYUmxMVWh2YzNRZ0p5QWdJQ0FnSUVWU1VrOGdMU0JCYzNSeVlXeElkV0lnDQpibUZ2
SUdWemRHRWdjbTlrWVc1a2J5RW5JQzFHYjNKbFozSnZkVzVrUTI5c2IzSWdVbVZrQ2lBZ0lDQlhjbWwwWlMxSWIzTjBJQ2NnSUNB
Z0lDQkJZbkpoSUc4Z1FYTjBjbUZzDQpTSFZpSUhCeWFXMWxhWEp2SUdVZ2NtOWtaU0JsYzNObElHbHVjM1JoYkdGa2IzSWdaR1Vn
Ym05MmJ5NG5JQzFHYjNKbFozSnZkVzVrUTI5c2IzSWdXV1ZzYkc5M0NpQWdJQ0JsDQplR2wwSURFS2ZRb0tJeUF0TFMwdElESXVJ
RUpoYVhoaElHeHBjM1JoSUdSbElHMXZaR1ZzYjNNZ1pTQmpiMjFpYjNNZ0xTMHRMUXBYY21sMFpTMUliM04wSUNjbkNsZHlhWFJs
DQpMVWh2YzNRZ0oxc3lMelJkSUVKaGFYaGhibVJ2SUcxdlpHVnNiM01nWlNCamIyMWliM01nWkc4Z1FYTjBjbUZzU0hWaUxpNHVK
d3AwY25rZ2V3b2dJQ0FnSkhJZ1BTQkpiblp2DQphMlV0VjJWaVVtVnhkV1Z6ZENBdFZYSnBJQ2dpSkdGemRISmhiQzkyTVM5dGIy
UmxiSE1pS1NBdFZHbHRaVzkxZEZObFl5QXhNQ0F0VlhObFFtRnphV05RWVhKemFXNW5DaUFnDQpJQ0FrYlc5a1pXeHpSR0YwWVNB
OUlDUnlMa052Ym5SbGJuUWdmQ0JEYjI1MlpYSjBSbkp2YlMxS2MyOXVDaUFnSUNBa2JXOWtaV3h6SUQwZ1FDZ2tiVzlrWld4elJH
RjBZUzVrDQpZWFJoS1FvZ0lDQWdhV1lnS0NSdGIyUmxiSE11UTI5MWJuUWdMV1Z4SURBcElIc2dkR2h5YjNjZ0oyeHBjM1JoSUha
aGVtbGhKeUI5Q2lBZ0lDQlhjbWwwWlMxSWIzTjBJQ2dpDQpJQ0FnSUNBZ1Qwc2dMU0I3TUgwZ2JXOWtaV3h2Y3lCa2FYTndiMjVw
ZG1WcGN5NGlJQzFtSUNSdGIyUmxiSE11UTI5MWJuUXBJQzFHYjNKbFozSnZkVzVrUTI5c2IzSWdSM0psDQpaVzRLZlFwallYUmph
Q0I3Q2lBZ0lDQlhjbWwwWlMxSWIzTjBJQ2NnSUNBZ0lDQkZVbEpQSUMwZ2MyVnRJRzF2WkdWc2IzTWdibThnUVhOMGNtRnNTSFZp
TGljZ0xVWnZjbVZuDQpjbTkxYm1SRGIyeHZjaUJTWldRS0lDQWdJRmR5YVhSbExVaHZjM1FnSnlBZ0lDQWdJRU55YVdVZ2NHVnNi
eUJ0Wlc1dmN5QXhJR052Ym5SaElHVnRJR0ZzWjNWdElIQnliM1pwDQpaR1Z5SUc1dklFRnpkSEpoYkVoMVlpNG5JQzFHYjNKbFoz
SnZkVzVrUTI5c2IzSWdXV1ZzYkc5M0NpQWdJQ0JsZUdsMElERUtmUW9LSkdOdmJXSnZjeUE5SUVBb0tRb2tZMjl0DQpZbTl6Um1W
MFkyaGxaQ0E5SUNSbVlXeHpaUXAwY25rZ2V3b2dJQ0FnSkdOdmJXSnZjMUpsY3lBOUlDUnVkV3hzQ2lBZ0lDQm1iM0psWVdOb0lD
Z2taWEFnYVc0Z1FDZ2lKR0Z6DQpkSEpoYkM5amIyMWliM012ZGpFdmJXOWtaV3h6SWl3Z0lpUmhjM1J5WVd3dlkyOXRZbTl6TDNZ
eElpa3BJSHNLSUNBZ0lDQWdJQ0IwY25rZ2V3b2dJQ0FnSUNBZ0lDQWdJQ0FrDQpZMjl0WW05elVtVnpJRDBnU1c1MmIydGxMVmRs
WWxKbGNYVmxjM1FnTFZWeWFTQWtaWEFnTFZScGJXVnZkWFJUWldNZ01UQWdMVlZ6WlVKaGMybGpVR0Z5YzJsdVp3b2dJQ0FnDQpJ
Q0FnSUNBZ0lDQnBaaUFvSkdOdmJXSnZjMUpsY3lrZ2V5QmljbVZoYXlCOUNpQWdJQ0FnSUNBZ2ZTQmpZWFJqYUNCN2ZRb2dJQ0Fn
ZlFvZ0lDQWdhV1lnS0NSamIyMWliM05TDQpaWE1wSUhzS0lDQWdJQ0FnSUNBa1kyOXRZbTl6Um1WMFkyaGxaQ0E5SUNSMGNuVmxD
aUFnSUNBZ0lDQWdhV1lnS0NSamIyMWliM05TWlhNdVEyOXVkR1Z1ZENrZ2V3b2dJQ0FnDQpJQ0FnSUNBZ0lDQWtZMjl0WW05elJH
RjBZU0E5SUNSamIyMWliM05TWlhNdVEyOXVkR1Z1ZENCOElFTnZiblpsY25SR2NtOXRMVXB6YjI0S0lDQWdJQ0FnSUNBZ0lDQWdh
V1lnDQpLQ1J1ZFd4c0lDMXVaU0FrWTI5dFltOXpSR0YwWVM1a1lYUmhLU0I3SUNSamIyMWliM01nUFNCQUtDUmpiMjFpYjNORVlY
UmhMbVJoZEdFcElIMEtJQ0FnSUNBZ0lDQWdJQ0FnDQpaV3h6WldsbUlDZ2tiblZzYkNBdGJtVWdKR052YldKdmMwUmhkR0V1WTI5
dFltOXpLU0I3SUNSamIyMWliM01nUFNCQUtDUmpiMjFpYjNORVlYUmhMbU52YldKdmN5a2dmUW9nDQpJQ0FnSUNBZ0lDQWdJQ0Js
YkhObGFXWWdLQ1JqYjIxaWIzTkVZWFJoSUMxcGN5QmJVM2x6ZEdWdExrRnljbUY1WFNrZ2V5QWtZMjl0WW05eklEMGdRQ2drWTI5
dFltOXpSR0YwDQpZU2tnZlFvZ0lDQWdJQ0FnSUgwS0lDQWdJQ0FnSUNCWGNtbDBaUzFJYjNOMElDZ2lJQ0FnSUNBZ1Qwc2dMU0I3
TUgwZ1kyOXRZbTl6SUdScGMzQnZibWwyWldsekxpSWdMV1lnDQpKR052YldKdmN5NURiM1Z1ZENrZ0xVWnZjbVZuY205MWJtUkRi
Mnh2Y2lCSGNtVmxiZ29nSUNBZ2ZRb2dJQ0FnWld4elpTQjdDaUFnSUNBZ0lDQWdWM0pwZEdVdFNHOXpkQ0FuDQpJQ0FnSUNBZ1FW
WkpVMDhnTFNCdVlXOGdZMjl1YzJWbmRXa2diR1Z5SUc5eklHTnZiV0p2Y3pzZ1lteHZZMjhnWVhSMVlXd2dLSE5sSUdodmRYWmxj
aWtnYzJWeVlTQndjbVZ6DQpaWEoyWVdSdkxpY2dMVVp2Y21WbmNtOTFibVJEYjJ4dmNpQlpaV3hzYjNjS0lDQWdJSDBLZlFwallY
UmphQ0I3Q2lBZ0lDQlhjbWwwWlMxSWIzTjBJQ2NnSUNBZ0lDQkJWa2xUDQpUeUF0SUc1aGJ5QmpiMjV6WldkMWFTQnNaWElnYjNN
Z1kyOXRZbTl6T3lCaWJHOWpieUJoZEhWaGJDQW9jMlVnYUc5MWRtVnlLU0J6WlhKaElIQnlaWE5sY25aaFpHOHVKeUF0DQpSbTl5
WldkeWIzVnVaRU52Ykc5eUlGbGxiR3h2ZHdwOUNnb2pJRkp2ZEhWc2IzTWdZVzFwWjJGMlpXbHpJR1J2Y3lCd2NtOTJhV1JsY25N
Z2RYQnpkSEpsWVcwS0pHeGhZbVZzDQpjeUE5SUVCN0NpQWdJQ0FuYm5acFpHbGhKeUFnSUNBZ0lEMGdKMDVXU1VSSlFTQk9TVTBu
Q2lBZ0lDQW5iM0JsYm1OdlpHVW5JQ0FnSUQwZ0owOXdaVzVEYjJSbEp3b2dJQ0FnDQpKM1J2YTJWdWFHRnlZbTl5SnlBOUlDZFVi
MnRsYmtoaGNtSnZjaWNLSUNBZ0lDZHpZVzVrWW1GelpTY2dJQ0FnUFNBblUyRnVaRUpoYzJVbkNpQWdJQ0FuZEc5clpXNXliM1Yw
DQpaWEluSUQwZ0oxUnZhMlZ1VW05MWRHVnlKd29nSUNBZ0oyNTFiV1Z6SnlBZ0lDQWdJQ0E5SUNkT2RXMWxjeTVoYVNjS0lDQWdJ
Q2RqWTI5a1pTY2dJQ0FnSUNBZ1BTQW5RME52DQpaR1VuQ24wS0NpTWdSR1ZrZFhCc2FXTmhJSEJ2Y2lBbmJtRnRaU2NnS0c4Z1FY
TjBjbUZzU0hWaUlHVjRjRzlsSUdOaFpHRWdiVzlrWld4dklESjRPaUJwWkNCamRYSjBieUFuDQpZbWxuTFhCcFkydHNaU2NLSXlC
bElHbGtJR052YlNCd2NtVm1hWGh2SUNkdmNHVnVZMjlrWlM5aWFXY3RjR2xqYTJ4bEp5QXRJR0Z0WW05eklHMWxjMjF2SUc1aGJX
VXBMaUJODQpZVzUwWlcwZ2J5QmtaU0JwWkNCdFlXbHpJR04xY25Sdkxnb2tjMlZsYms1aGJXVWdQU0JBZTMwS0pHUmxaSFZ3WldR
Z1BTQkFLQ2tLSkdKNVRHVnVJRDBnSkcxdlpHVnNjeUI4DQpJRk52Y25RdFQySnFaV04wSUhzZ0tDUmZMbWxrSUMxaGN5QmJjM1J5
YVc1blhTa3VUR1Z1WjNSb0lIMEtabTl5WldGamFDQW9KRzBnYVc0Z0pHSjVUR1Z1S1NCN0NpQWdJQ0JwDQpaaUFvTFc1dmRDQWti
UzVwWkNrZ2V5QmpiMjUwYVc1MVpTQjlDaUFnSUNBa2JtRnRaVXRsZVNBOUlHbG1JQ2drYlM1dVlXMWxLU0I3SUZ0emRISnBibWRk
SkcwdWJtRnRaU0I5DQpJR1ZzYzJVZ2V5QmJjM1J5YVc1blhTUnRMbWxrSUgwS0lDQWdJR2xtSUNna2MyVmxiazVoYldVdVEyOXVk
R0ZwYm5OTFpYa29KRzVoYldWTFpYa3BLU0I3SUdOdmJuUnBiblZsDQpJSDBLSUNBZ0lDUnpaV1Z1VG1GdFpWc2tibUZ0WlV0bGVW
MGdQU0FrZEhKMVpRb2dJQ0FnSkdSbFpIVndaV1FnS3owZ0pHMEtmUW9rY21WdGIzWmxaQ0E5SUNSdGIyUmxiSE11DQpRMjkxYm5R
Z0xTQWtaR1ZrZFhCbFpDNURiM1Z1ZEFwcFppQW9KSEpsYlc5MlpXUWdMV2QwSURBcElIc2dWM0pwZEdVdFNHOXpkQ0FvSWlBZ0lD
QWdJRkpsYlc5MmFXUnZjeUI3DQpNSDBnYlc5a1pXeHZjeUJrZFhCc2FXTmhaRzl6SUNodFpYTnRieUJ1WVcxbEtTNGlJQzFtSUNS
eVpXMXZkbVZrS1NBdFJtOXlaV2R5YjNWdVpFTnZiRzl5SUVSaGNtdFpaV3hzDQpiM2NnZlFvS0l5Qk5iMjUwWVNCdklHMWhjR0Vn
WkdVZ2JXOWtaV3h6SUc1dklHWnZjbTFoZEc4Z2NYVmxJRzhnYjNCbGJtTnZaR1V1YW5OdmJpQmxjM0JsY21FS0pHMXZaR1ZzDQpj
MGhoYzJnZ1BTQmJiM0prWlhKbFpGMUFlMzBLWm05eVpXRmphQ0FvSkcwZ2FXNGdKR1JsWkhWd1pXUXBJSHNLSUNBZ0lDUmlZWE5s
VG1GdFpTQTlJR2xtSUNna2JTNXVZVzFsDQpLU0I3SUNSdExtNWhiV1VnZlNCbGJITmxJSHNnSkcwdWFXUWdmUW9nSUNBZ0pHOTNi
bVZ5SUQwZ2FXWWdLQ1J0TG05M2JtVmtYMko1S1NCN0lDUnRMbTkzYm1Wa1gySjVJSDBnDQpaV3h6WlNCN0lDUnRMbkJ5YjNacFpH
VnlJSDBLSUNBZ0lDUnNZV0psYkNBOUlDUnVkV3hzQ2lBZ0lDQnBaaUFvSkc5M2JtVnlJQzFoYm1RZ0pHeGhZbVZzY3k1RGIyNTBZ
V2x1DQpjMHRsZVNna2IzZHVaWElwS1NCN0lDUnNZV0psYkNBOUlDUnNZV0psYkhOYkpHOTNibVZ5WFNCOUNpQWdJQ0FrWkdsemNH
eGhlVTVoYldVZ1BTQnBaaUFvSkd4aFltVnNLU0I3DQpJQ0lrWW1GelpVNWhiV1VnS0NSc1lXSmxiQ2tpSUgwZ1pXeHpaU0I3SUNJ
a1ltRnpaVTVoYldVaUlIMEtJQ0FnSUNSdGIyUmxiSE5JWVhOb1d5UnRMbWxrWFNBOUlFQjdJRzVoDQpiV1VnUFNBa1pHbHpjR3ho
ZVU1aGJXVWdmUXA5Q2dva1kyOXRZbTl6U0dGemFDQTlJRnR2Y21SbGNtVmtYVUI3ZlFwbWIzSmxZV05vSUNna1l5QnBiaUFrWTI5
dFltOXpLU0I3DQpDaUFnSUNBa1kybGtJRDBnSkc1MWJHd0tJQ0FnSUdsbUlDZ2tZeUF0YVhNZ1czTjBjbWx1WjEwcElIc2dKR05w
WkNBOUlDUmpJSDBLSUNBZ0lHVnNjMlZwWmlBb0pHTXVhV1FwDQpJSHNnSkdOcFpDQTlJRnR6ZEhKcGJtZGRKR011YVdRZ2ZRb2dJ
Q0FnWld4elpXbG1JQ2drWXk1dVlXMWxLU0I3SUNSamFXUWdQU0JiYzNSeWFXNW5YU1JqTG01aGJXVWdmUW9nDQpJQ0FnYVdZZ0tD
MXViM1FnSkdOcFpDa2dleUJqYjI1MGFXNTFaU0I5Q2lBZ0lDQWtZMjVoYldVZ1BTQnBaaUFvS0NSaklDMXBjMjV2ZENCYmMzUnlh
VzVuWFNrZ0xXRnVaQ0FrDQpZeTV1WVcxbEtTQjdJRnR6ZEhKcGJtZGRKR011Ym1GdFpTQjlJR1ZzYzJVZ2V5QWtZMmxrSUgwS0lD
QWdJQ1JqYjIxaWIzTklZWE5vV3lSamFXUmRJRDBnUUhzZ2JtRnRaU0E5DQpJQ1JqYm1GdFpTQjlDbjBLQ2lNZ1EyOXVkbVZ5ZEdV
Z1VGTkRkWE4wYjIxUFltcGxZM1FnY21WamRYSnphWFpoYldWdWRHVWdaVzBnYjNKa1pYSmxaQ0JvWVhOb2RHRmliR1VnDQpLSEJ5
WVNCd2NtVnpaWEoyWVhJZ2IzSmtaVzBnYm04Z1EyOXVkbVZ5ZEZSdkxVcHpiMjRnWkdVZ2RtOXNkR0VwQ21aMWJtTjBhVzl1SUVO
dmJuWmxjblJVYnkxUGNtUmxjbVZrDQpTR0Z6YUhSaFlteGxLQ1J2S1NCN0NpQWdJQ0JwWmlBb0pHNTFiR3dnTFdWeElDUnZLU0I3
SUhKbGRIVnliaUFrYm5Wc2JDQjlDaUFnSUNCcFppQW9KRzhnTFdseklGdFRlWE4wDQpaVzB1UTI5c2JHVmpkR2x2Ym5NdVNVUnBZ
M1JwYjI1aGNubGRLU0I3Q2lBZ0lDQWdJQ0FnSkdnZ1BTQmJiM0prWlhKbFpGMUFlMzBLSUNBZ0lDQWdJQ0JtYjNKbFlXTm9JQ2dr
DQpheUJwYmlBa2J5NUxaWGx6S1NCN0lDUm9XMXR6ZEhKcGJtZGRKR3RkSUQwZ1EyOXVkbVZ5ZEZSdkxVOXlaR1Z5WldSSVlYTm9k
R0ZpYkdVZ0pHOWJKR3RkSUgwS0lDQWdJQ0FnDQpJQ0J5WlhSMWNtNGdKR2dLSUNBZ0lIMEtJQ0FnSUdsbUlDZ2tieUF0YVhNZ1cx
TjVjM1JsYlM1TllXNWhaMlZ0Wlc1MExrRjFkRzl0WVhScGIyNHVVRk5EZFhOMGIyMVBZbXBsDQpZM1JkS1NCN0NpQWdJQ0FnSUNB
Z0pHZ2dQU0JiYjNKa1pYSmxaRjFBZTMwS0lDQWdJQ0FnSUNCbWIzSmxZV05vSUNna2NDQnBiaUFrYnk1UVUwOWlhbVZqZEM1UWNt
OXdaWEowDQphV1Z6S1NCN0lDUm9XeVJ3TGs1aGJXVmRJRDBnUTI5dWRtVnlkRlJ2TFU5eVpHVnlaV1JJWVhOb2RHRmliR1VnSkhB
dVZtRnNkV1VnZlFvZ0lDQWdJQ0FnSUhKbGRIVnliaUFrDQphQW9nSUNBZ2ZRb2dJQ0FnYVdZZ0tDUnZJQzFwY3lCYlUzbHpkR1Z0
TGtOdmJHeGxZM1JwYjI1ekxrbEZiblZ0WlhKaFlteGxYU0F0WVc1a0lDMXViM1FnS0NSdklDMXBjeUJiDQpjM1J5YVc1blhTa3BJ
SHNLSUNBZ0lDQWdJQ0FrYkdsemRDQTlJRUFvS1FvZ0lDQWdJQ0FnSUdadmNtVmhZMmdnS0NScElHbHVJQ1J2S1NCN0lDUnNhWE4w
SUNzOUlDd2dLRU52DQpiblpsY25SVWJ5MVBjbVJsY21Wa1NHRnphSFJoWW14bElDUnBLU0I5Q2lBZ0lDQWdJQ0FnY21WMGRYSnVJ
Q1JzYVhOMENpQWdJQ0I5Q2lBZ0lDQnlaWFIxY200Z0pHOEtmUW9LDQpJeUF0TFMwdElETXVJRXhsSUc5d1pXNWpiMlJsTG1wemIy
NGdZWFIxWVd3Z0xTMHRMUXBYY21sMFpTMUliM04wSUNjbkNsZHlhWFJsTFVodmMzUWdJbHN6THpSZElFeGxibVJ2DQpJQ1JqWm1k
UVlYUm9JZ29rWTJabklEMGdXMjl5WkdWeVpXUmRRSHQ5Q21sbUlDaFVaWE4wTFZCaGRHZ2dKR05tWjFCaGRHZ3BJSHNLSUNBZ0lI
UnllU0I3Q2lBZ0lDQWdJQ0FnDQpKSEpoZHlBOUlFZGxkQzFEYjI1MFpXNTBJQ1JqWm1kUVlYUm9JQzFTWVhjZ0xVVnVZMjlrYVc1
bklGVlVSamdLSUNBZ0lDQWdJQ0JwWmlBb0pISmhkeTVVY21sdEtDa3BJSHNLDQpJQ0FnSUNBZ0lDQWdJQ0FnSkhCaGNuTmxaQ0E5
SUNSeVlYY2dmQ0JEYjI1MlpYSjBSbkp2YlMxS2MyOXVDaUFnSUNBZ0lDQWdJQ0FnSUNSalptY2dQU0JEYjI1MlpYSjBWRzh0DQpU
M0prWlhKbFpFaGhjMmgwWVdKc1pTQWtjR0Z5YzJWa0NpQWdJQ0FnSUNBZ2ZRb2dJQ0FnSUNBZ0lGZHlhWFJsTFVodmMzUWdKeUFn
SUNBZ0lFOUxJQzBnWTI5dVptbG5JR0YwDQpkV0ZzSUdOaGNuSmxaMkZrWVM0bklDMUdiM0psWjNKdmRXNWtRMjlzYjNJZ1IzSmxa
VzRLSUNBZ0lIMEtJQ0FnSUdOaGRHTm9JSHNLSUNBZ0lDQWdJQ0JYY21sMFpTMUliM04wDQpJQ2NnSUNBZ0lDQkJWa2xUVHlBdElH
OXdaVzVqYjJSbExtcHpiMjRnWTI5dElFcFRUMDRnYVc1MllXeHBaRzg3SUdOeWFXRnVaRzhnZFcwZ2JtOTJieTRuSUMxR2IzSmxa
M0p2DQpkVzVrUTI5c2IzSWdXV1ZzYkc5M0NpQWdJQ0FnSUNBZ0pHTm1aeUE5SUZ0dmNtUmxjbVZrWFVCN2ZRb2dJQ0FnZlFwOUNt
VnNjMlVnZXdvZ0lDQWdWM0pwZEdVdFNHOXpkQ0FuDQpJQ0FnSUNBZ1UyVnRJR052Ym1acFp5QmhkSFZoYkNBdElHTnlhV0Z1Wkc4
Z2RXMGdibTkyYnk0bkNuMEtDaU1nUjJGeVlXNTBaU0J4ZFdVZ2NISnZkbWxrWlhKeklHVjRhWE4wDQpaU0JqYjIxdklHUnBZMmx2
Ym1GeWFXOEthV1lnS0MxdWIzUWdKR05tWnk1RGIyNTBZV2x1Y3lnbmNISnZkbWxrWlhKekp5a2dMVzl5SUNSalptZGJKM0J5YjNa
cFpHVnljeWRkDQpJQzFwYzI1dmRDQmJVM2x6ZEdWdExrTnZiR3hsWTNScGIyNXpMa2xFYVdOMGFXOXVZWEo1WFNrZ2V3b2dJQ0Fn
SkdObVoxc25jSEp2ZG1sa1pYSnpKMTBnUFNCYmIzSmtaWEpsDQpaRjFBZTMwS2ZRb0tJeUJRY21WelpYSjJZU0JoY0dsTFpYa2dZ
M1Z6ZEc5dGFYcGhaR0VnYzJVZ2FtRWdkR2wyWlhJS0pHVjRhWE4wYVc1blMyVjVJRDBnSjJGemRISmhiQzFzDQpiMk5oYkNjS2FX
WWdLQ1JqWm1kYkozQnliM1pwWkdWeWN5ZGRMa052Ym5SaGFXNXpLQ2RoYzNSeVlXeG9kV0luS1NrZ2V3b2dJQ0FnSkhCeVpYWWdQ
U0FrWTJabld5ZHdjbTkyDQphV1JsY25NblhWc25ZWE4wY21Gc2FIVmlKMTBLSUNBZ0lHbG1JQ2drY0hKbGRpQXRhWE1nVzFONWMz
UmxiUzVEYjJ4c1pXTjBhVzl1Y3k1SlJHbGpkR2x2Ym1GeWVWMGdMV0Z1DQpaQ0FrY0hKbGRpNURiMjUwWVdsdWN5Z25jMlYwZEds
dVozTW5LU0F0WVc1a0lDUndjbVYyV3lkelpYUjBhVzVuY3lkZExrTnZiblJoYVc1ektDZGhjR2xMWlhrbktTa2dld29nDQpJQ0Fn
SUNBZ0lDUnJJRDBnVzNOMGNtbHVaMTBrY0hKbGRsc25jMlYwZEdsdVozTW5YVnNuWVhCcFMyVjVKMTBLSUNBZ0lDQWdJQ0JwWmlB
b0pHc3VWSEpwYlNncEtTQjdJQ1JsDQplR2x6ZEdsdVowdGxlU0E5SUNScklIMEtJQ0FnSUgwS2ZRb0tJeUJOYjI1MFlTQnZJR0pz
YjJOdklHRnpkSEpoYkdoMVlpQmpiMjF3YkdWMGJ5QW9iVzlrWld4dmN5QnBibVJwDQpkbWxrZFdGcGN5a0tKR05tWjFzbmNISnZk
bWxrWlhKekoxMWJKMkZ6ZEhKaGJHaDFZaWRkSUQwZ1cyOXlaR1Z5WldSZFFIc0tJQ0FnSUc1aGJXVWdJQ0FnSUQwZ0owRnpkSEpo
DQpiRWgxWWlBb1MyOXlaU2tuQ2lBZ0lDQndZV05yWVdkbElDQTlJQ2RBWVdrdGMyUnJMMjl3Wlc1aGFTMWpiMjF3WVhScFlteGxK
d29nSUNBZ2MyVjBkR2x1WjNNZ1BTQmJiM0prDQpaWEpsWkYxQWV3b2dJQ0FnSUNBZ0lHSmhjMlZWVWt3Z1BTQWlKR0Z6ZEhKaGJD
OTJNU0lLSUNBZ0lDQWdJQ0JoY0dsTFpYa2dJRDBnSkdWNGFYTjBhVzVuUzJWNUNpQWdJQ0I5DQpDaUFnSUNCdGIyUmxiSE1nSUNB
OUlDUnRiMlJsYkhOSVlYTm9DbjBLQ2lNZ1EyOXRZbTl6SUNodGIyUmxiRzhnZG1seWRIVmhiQ0J5YjNSbFlXUnZJSEJsYkc4Z1FY
TjBjbUZzDQpTSFZpSUdWdElDOWpiMjFpYjNNdmRqRXBDbWxtSUNndGJtOTBJQ1JqYjIxaWIzTkdaWFJqYUdWa0tTQjdDaUFnSUNB
aklFeGxhWFIxY21FZ1ptRnNhRzkxT2lCdVlXOGdZWEJoDQpaMkVnZFcwZ1lteHZZMjhnWVhOMGNtRnNhSFZpTFdOdmJXSnZjeUJ4
ZFdVZ2FtRWdaWE4wYVhabGMzTmxJR052Ym1acFozVnlZV1J2TGdwOUNtVnNjMlZwWmlBb0pHTnZiV0p2DQpjMGhoYzJndVEyOTFi
blFnTFdkMElEQXBJSHNLSUNBZ0lDUmpabWRiSjNCeWIzWnBaR1Z5Y3lkZFd5ZGhjM1J5WVd4b2RXSXRZMjl0WW05ekoxMGdQU0Ji
YjNKa1pYSmxaRjFBDQpld29nSUNBZ0lDQWdJRzVoYldVZ0lDQWdJRDBnSjBGemRISmhiRWgxWWlCRGIyMWliM01uQ2lBZ0lDQWdJ
Q0FnY0dGamEyRm5aU0FnUFNBblFHRnBMWE5rYXk5dmNHVnVZV2t0DQpZMjl0Y0dGMGFXSnNaU2NLSUNBZ0lDQWdJQ0J6WlhSMGFX
NW5jeUE5SUZ0dmNtUmxjbVZrWFVCN0NpQWdJQ0FnSUNBZ0lDQWdJR0poYzJWVlVrd2dQU0FpSkdGemRISmhiQzlqDQpiMjFpYjNN
dmRqRWlDaUFnSUNBZ0lDQWdJQ0FnSUdGd2FVdGxlU0FnUFNBa1pYaHBjM1JwYm1kTFpYa0tJQ0FnSUNBZ0lDQjlDaUFnSUNBZ0lD
QWdiVzlrWld4eklDQWdQU0FrDQpZMjl0WW05elNHRnphQW9nSUNBZ2ZRcDlDbVZzYzJWcFppQW9KR05tWjFzbmNISnZkbWxrWlhK
ekoxMHVRMjl1ZEdGcGJuTW9KMkZ6ZEhKaGJHaDFZaTFqYjIxaWIzTW5LU2tnDQpld29nSUNBZ0pHTm1aMXNuY0hKdmRtbGtaWEp6
SjEwdVVtVnRiM1psS0NkaGMzUnlZV3hvZFdJdFkyOXRZbTl6SnlrS2ZRb0tJeUF0TFMwdElEUXVJRWR5WVhaaElHRjBiMjFwDQpZ
MjhnTFMwdExRcFhjbWwwWlMxSWIzTjBJQ2NuQ2xkeWFYUmxMVWh2YzNRZ0oxczBMelJkSUZOaGJIWmhibVJ2SUc5d1pXNWpiMlJs
TG1wemIyNHVMaTRuQ2lSalptZEVhWElnDQpQU0JUY0d4cGRDMVFZWFJvSUNSalptZFFZWFJvSUMxUVlYSmxiblFLYVdZZ0tDMXVi
M1FnS0ZSbGMzUXRVR0YwYUNBa1kyWm5SR2x5S1NrZ2V5Qk9aWGN0U1hSbGJTQXRTWFJsDQpiVlI1Y0dVZ1JHbHlaV04wYjNKNUlD
MVFZWFJvSUNSalptZEVhWElnTFVadmNtTmxJSHdnVDNWMExVNTFiR3dnZlFvS0pHcHpiMjVQZFhRZ1BTQWtZMlpuSUh3Z1EyOXVk
bVZ5DQpkRlJ2TFVwemIyNGdMVVJsY0hSb0lESXdDaVIwYlhBZ1BTQWtZMlpuVUdGMGFDQXJJQ2N1WVhOMGNtRnNMblJ0Y0NjS0pI
VjBaamhPYjBKdmJTQTlJRTVsZHkxUFltcGxZM1FnDQpVM2x6ZEdWdExsUmxlSFF1VlZSR09FVnVZMjlrYVc1bklDUm1ZV3h6WlFw
YlUzbHpkR1Z0TGtsUExrWnBiR1ZkT2pwWGNtbDBaVUZzYkZSbGVIUW9KSFJ0Y0N3Z0pHcHpiMjVQDQpkWFFzSUNSMWRHWTRUbTlD
YjIwcENrMXZkbVV0U1hSbGJTQXRVR0YwYUNBa2RHMXdJQzFFWlhOMGFXNWhkR2x2YmlBa1kyWm5VR0YwYUNBdFJtOXlZMlVLVjNK
cGRHVXRTRzl6DQpkQ0FuSUNBZ0lDQWdUMHNnTFNCbmNtRjJZV1J2SUNoaGRHOXRhV01nY21WdVlXMWxMQ0JWVkVZdE9DQnpaVzBn
UWs5TktTNG5JQzFHYjNKbFozSnZkVzVrUTI5c2IzSWdSM0psDQpaVzRLQ2xkeWFYUmxMVWh2YzNRZ0p5Y0tWM0pwZEdVdFNHOXpk
Q0FuUFQwOVBUMDlQVDA5UFQwOVBUMDlQVDA5UFQwOVBUMDlQVDA5UFQwOVBUMDlQVDA5UFQwOVBUMDlQVDA5DQpQVDBuSUMxR2Iz
SmxaM0p2ZFc1a1EyOXNiM0lnUTNsaGJncFhjbWwwWlMxSWIzTjBJQ2dpSUNCSmJuTjBZV3hoWkc4aElIc3dmU0J0YjJSbGJHOXpJ
R1VnZXpGOUlHTnZiV0p2DQpjeUJoZEdsMmIzTXVJaUF0WmlBa2JXOWtaV3h6U0dGemFDNURiM1Z1ZEN3Z0pHTnZiV0p2YzBoaGMy
Z3VRMjkxYm5RcElDMUdiM0psWjNKdmRXNWtRMjlzYjNJZ1IzSmxaVzRLDQpWM0pwZEdVdFNHOXpkQ0FuUFQwOVBUMDlQVDA5UFQw
OVBUMDlQVDA5UFQwOVBUMDlQVDA5UFQwOVBUMDlQVDA5UFQwOVBUMDlQVDA5UFQwbklDMUdiM0psWjNKdmRXNWtRMjlzDQpiM0ln
UTNsaGJncFhjbWwwWlMxSWIzTjBJQ2NuQ2xkeWFYUmxMVWh2YzNRZ0oxQnliM2hwYlc4Z2NHRnpjMjg2SnlBdFJtOXlaV2R5YjNW
dVpFTnZiRzl5SUZsbGJHeHZkd3BYDQpjbWwwWlMxSWIzTjBJQ2NnSURFdUlFRmljbUVnZFcxaElFTlBUbFpGVWxOQklFNVBWa0Vn
Ym04Z1QzQmxia052WkdVZ0tHOTFJR1psWTJobElHVWdZV0p5WVNCa1pTQnViM1p2DQpLU2NLVjNKcGRHVXRTRzl6ZENBbklDQXlM
aUJEYkdseGRXVWdibThnYzJWc1pYUnZjaUJrWlNCdGIyUmxiRzhnS0VKMWFXeGtJRDRnTGk0dUtTY0tWM0pwZEdVdFNHOXpkQ0Fu
DQpJQ0F6TGlCUWNtOWpkWEpsSUc5eklHZHlkWEJ2Y3lBaVFYTjBjbUZzU0hWaUlDaExiM0psS1NJZ1pTQWlRWE4wY21Gc1NIVmlJ
RU52YldKdmN5SW5DbGR5YVhSbExVaHZjM1FnDQpKeWNLDQojX19BU1RSQUxfUFMxX0VORF9fDQoNCiNfX0FTVFJBTF9BRE1JTl9Q
Uk9YWV9CRUdJTl9fDQpJeUJoYzNSeVlXd3RZV1J0YVc0dGNISnZlSGt1Y0hNeElDaHdjbTk0ZVNCc2IyTmhiQ0JrWVNCaFltRWdR
Mjl1ZEdGeklHUnZJSEJzZFdkcGJpQnJiM0psTFdGemRISmhiR2gxDQpZaTEzYVhwaGNtUXBDaU1nUlhOamRYUmhJR1Z0SURFeU55
NHdMakF1TVRvME1UazVNU0JsSUhKbGNHRnpjMkVnWVNCaGJHeHZkMnhwYzNRZ0wyRndhUzloYzNSeVlXd3ZLaUJ3DQpZWEpoSUc4
Z1lXUnRhVzRnWkc4S0l5QkJjM1J5WVd4SWRXSWdaVzBnTVRJM0xqQXVNQzR4T2pRek1Ua2dZMjl0SUU5eWFXZHBiaUJzYjI5d1lt
RmpheUFvYnlCaFpHMXBiaUJ5DQpaV3BsYVhSaElHOGdUM0pwWjJsdUlHUnZDaU1nY21WdVpHVnlaWElnWkc4Z1MyOXlaU2t1SUU1
aGJ5QmtaWEJsYm1SbElHUnZJR1JoWlcxdmJpQmtieUJMYjNKbElHNWxiU0JrDQpaU0JFT2x4TGIzSmxYSE52ZFhKalpUb0tJeUJt
ZFc1amFXOXVZU0JqYjIwZ2NYVmhiSEYxWlhJZ1MyOXlaU0F4TGpBdU1qQXJJSE5sYlNCeVpXTnZiWEJwYkdGeUlHOGdTMjl5DQpa
UzVsZUdVdUNpTUtJeUJKYm5OMFlXeGhaRzhnY0dWc2J5QnBibk4wWVd4c0xYZGhkR05vWlhJdVltRjBJQzhnYVc1emRHRnNiQzVp
WVhRZ1pXMGdKVXhQUTBGTVFWQlFSRUZVDQpRU1ZjUVhOMGNtRnNTSFZpVjJGMFkyaGxjZ29qSUdVZ2FXNXBZMmxoWkc4Z2JtOGdi
RzluYjI0Z2NHVnNieUJoZEdGc2FHOGdRWE4wY21Gc1NIVmlRV1J0YVc1UWNtOTRlUzVzDQpibXNnYm04Z1UzUmhjblIxY0M0S0l5
Qk5aWE50WVNCd2IyeHBkR2xqWVNCa2J5QndjbTk0ZVNCa2J5QmtZV1Z0YjI0NklFaHZjM1FnYkc5dmNHSmhZMnNzSUU5eWFXZHBi
aUJ3DQpaWEp0YVhScFpHOGdLRzUxYkd3c0NpTWdabWxzWlRvdkx5d2dZWEJ3T2k4dkxDQnZZem92THl3Z2IzQmxibU52WkdVNkx5
OHNJSFJoZFhKcE9pOHZJRzkxSUdoMGRIQWdiRzl2DQpjR0poWTJzcExDQmhiR3h2ZDJ4cGMzUUtJeUJsYzNSeWFYUmhJR1JsSUhK
dmRHRnpJR1VnZEc5clpXNGdZV1J0YVc0Z0tFRlRWRkpCVEY5QlJFMUpUbDlVVDB0RlRpa2djMjhnDQpibThnZFhCemRISmxZVzB1
Q2lNS0l5QldZWEpwWVhabGFYTWdaR1VnWVcxaWFXVnVkR1VnYjNCamFXOXVZV2x6SUNoMFpYTjBaUzlrWlhCMWNtRmpZVzhwT2dv
aklDQWdRVk5VDQpVa0ZNWDFCU1QxaFpYMUJQVWxRZ0tEUXhPVGt4S1N3Z1FWTlVVa0ZNWDBGRVRVbE9YMUJQVWxRZ0tEUXpNVGtw
TENCQlUxUlNRVXhmUVVSTlNVNWZWRTlMUlU0c0NpTWdJQ0JCDQpVMVJTUVV4ZlVGSlBXRmxmUkVWQ1ZVYzlNUzRLQ2lSRmNuSnZj
a0ZqZEdsdmJsQnlaV1psY21WdVkyVWdQU0FuVTNSdmNDY0tDaVJ3YjNKMElEMGdOREU1T1RFS0pIVndjM1J5DQpaV0Z0SUQwZ05E
TXhPUXBwWmlBb0pHVnVkanBCVTFSU1FVeGZVRkpQV0ZsZlVFOVNWQ0F0YldGMFkyZ2dKMTVjWkNza0p5a2dleUFrY0c5eWRDQTlJ
RnRwYm5SZEpHVnVkanBCDQpVMVJTUVV4ZlVGSlBXRmxmVUU5U1ZDQjlDbWxtSUNna1pXNTJPa0ZUVkZKQlRGOUJSRTFKVGw5UVQx
SlVJQzF0WVhSamFDQW5YbHhrS3lRbktTQjdJQ1IxY0hOMGNtVmhiU0E5DQpJRnRwYm5SZEpHVnVkanBCVTFSU1FVeGZRVVJOU1U1
ZlVFOVNWQ0I5Q2lSa1pXSjFaeUE5SUNna1pXNTJPa0ZUVkZKQlRGOVFVazlZV1Y5RVJVSlZSeUF0WlhFZ0p6RW5LUW9LDQpKR3h2
WjBScGNpQTlJRXB2YVc0dFVHRjBhQ0FrWlc1Mk9reFBRMEZNUVZCUVJFRlVRU0FuUVhOMGNtRnNTSFZpVjJGMFkyaGxjaWNLYVdZ
Z0tDMXViM1FnSkdWdWRqcE1UME5CDQpURUZRVUVSQlZFRXBJSHNnSkd4dlowUnBjaUE5SUVwdmFXNHRVR0YwYUNBa1pXNTJPbFJG
VFZBZ0owRnpkSEpoYkVoMVlsZGhkR05vWlhJbklIMEtkSEo1SUhzZ2FXWWdLQzF1DQpiM1FnS0ZSbGMzUXRVR0YwYUNBa2JHOW5S
R2x5S1NrZ2V5Qk9aWGN0U1hSbGJTQXRTWFJsYlZSNWNHVWdSR2x5WldOMGIzSjVJQzFRWVhSb0lDUnNiMmRFYVhJZ0xVWnZjbU5s
DQpJSHdnVDNWMExVNTFiR3dnZlNCOUlHTmhkR05vSUh0OUNpUnNiMmRRWVhSb0lEMGdTbTlwYmkxUVlYUm9JQ1JzYjJkRWFYSWdK
MkZ6ZEhKaGJDMWhaRzFwYmkxd2NtOTRlUzVzDQpiMmNuQ2dva2MyOTFjbU5sSUQwZ1FDY0tkWE5wYm1jZ1UzbHpkR1Z0T3dwMWMy
bHVaeUJUZVhOMFpXMHVRMjlzYkdWamRHbHZibk11UjJWdVpYSnBZenNLZFhOcGJtY2dVM2x6DQpkR1Z0TGtkc2IySmhiR2w2WVhS
cGIyNDdDblZ6YVc1bklGTjVjM1JsYlM1SlR6c0tkWE5wYm1jZ1UzbHpkR1Z0TGs1bGREc0tkWE5wYm1jZ1UzbHpkR1Z0TGs1bGRD
NVRiMk5yDQpaWFJ6T3dwMWMybHVaeUJUZVhOMFpXMHVWR1Y0ZERzS2RYTnBibWNnVTNsemRHVnRMbFJvY21WaFpHbHVaenNLZFhO
cGJtY2dVM2x6ZEdWdExsZGxZaTVUWTNKcGNIUXVVMlZ5DQphV0ZzYVhwaGRHbHZianNLQ201aGJXVnpjR0ZqWlNCQmMzUnlZV3hN
YjJOaGJGQnliM2g1Q25zS0lDQWdJSEIxWW14cFl5QnpkR0YwYVdNZ1kyeGhjM01nVTJWeWRtVnlDaUFnDQpJQ0I3Q2lBZ0lDQWdJ
Q0FnYzNSaGRHbGpJSEpsWVdSdmJteDVJSE4wY21sdVoxdGRJRkJ5YjNacFpHVnljeUE5SUc1bGR5QnpkSEpwYm1kYlhTQjdDaUFn
SUNBZ0lDQWdJQ0FnDQpJQ0p2Y0dWdVkyOWtaU0lzSUNKMGIydGxibWhoY21KdmNpSXNJQ0p1ZG1sa2FXRWlMQ0FpYzJGdVpHSmhj
MlVpTENBaWRHOXJaVzV5YjNWMFpYSWlMQ0FpYm5WdFpYTWlMQ0FpDQpZMk52WkdVaUNpQWdJQ0FnSUNBZ2ZUc0tJQ0FnSUNBZ0lD
QmpiMjV6ZENCcGJuUWdUV0Y0UW05a2VTQTlJREkxTmlBcUlERXdNalE3Q2lBZ0lDQWdJQ0FnWTI5dWMzUWdhVzUwDQpJRTFoZUZK
bGMzQnZibk5sSUQwZ05DQXFJREV3TWpRZ0tpQXhNREkwT3dvZ0lDQWdJQ0FnSUdOdmJuTjBJR2x1ZENCUWNtOTRlVlJwYldWdmRY
Uk5jeUE5SURFMU1EQXdPd29nDQpJQ0FnSUNBZ0lHTnZibk4wSUdsdWRDQk1iMmRwYmxScGJXVnZkWFJOY3lBOUlEUXdNREF3T3dv
S0lDQWdJQ0FnSUNCemRHRjBhV01nYVc1MElIVndjM1J5WldGdFVHOXlkQ0E5DQpJRFF6TVRrN0NpQWdJQ0FnSUNBZ2MzUmhkR2xq
SUhOMGNtbHVaeUJzYjJkUVlYUm9JRDBnSWlJN0NpQWdJQ0FnSUNBZ2MzUmhkR2xqSUdKdmIyd2daR1ZpZFdjZ1BTQm1ZV3h6DQpa
VHNLSUNBZ0lDQWdJQ0J6ZEdGMGFXTWdjbVZoWkc5dWJIa2diMkpxWldOMElHeHZaMHh2WTJzZ1BTQnVaWGNnYjJKcVpXTjBLQ2s3
Q2dvZ0lDQWdJQ0FnSUhOMFlYUnBZeUIyDQpiMmxrSUV4dlp5aHpkSEpwYm1jZ2JYTm5LUW9nSUNBZ0lDQWdJSHNLSUNBZ0lDQWdJ
Q0FnSUNBZ2FXWWdLSE4wY21sdVp5NUpjMDUxYkd4UGNrVnRjSFI1S0d4dloxQmhkR2dwDQpLU0J5WlhSMWNtNDdDaUFnSUNBZ0lD
QWdJQ0FnSUhSeWVRb2dJQ0FnSUNBZ0lDQWdJQ0I3Q2lBZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0JzYjJOcklDaHNiMmRNYjJOcktRb2dJ
Q0FnDQpJQ0FnSUNBZ0lDQWdJQ0FnZXdvZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ0lFWnBiR1V1UVhCd1pXNWtRV3hzVkdWNGRD
aHNiMmRRWVhSb0xBb2dJQ0FnSUNBZ0lDQWdJQ0FnDQpJQ0FnSUNBZ0lDQWdJQ0FpV3lJZ0t5QkVZWFJsVkdsdFpTNU9iM2N1Vkc5
VGRISnBibWNvSW5sNWVYa3RUVTB0WkdRZ1NFZzZiVzA2YzNNaUtTQXJJQ0pkSUNJZ0t5QnRjMmNnDQpLeUFpWEhKY2JpSXNDaUFn
SUNBZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ0lHNWxkeUJWVkVZNFJXNWpiMlJwYm1jb1ptRnNjMlVwS1RzS0lDQWdJQ0FnSUNB
Z0lDQWdJQ0FnDQpJSDBLSUNBZ0lDQWdJQ0FnSUNBZ2ZRb2dJQ0FnSUNBZ0lDQWdJQ0JqWVhSamFDQjdJSDBLSUNBZ0lDQWdJQ0I5
Q2dvZ0lDQWdJQ0FnSUhCMVlteHBZeUJ6ZEdGMGFXTWdhVzUwDQpJRkoxYmlocGJuUWdjRzl5ZEN3Z2FXNTBJSFZ3YzNSeVpXRnRM
Q0J6ZEhKcGJtY2diRzluUm1sc1pTd2dZbTl2YkNCa1pXSjFaMHh2WnlrS0lDQWdJQ0FnSUNCN0NpQWdJQ0FnDQpJQ0FnSUNBZ0lI
VndjM1J5WldGdFVHOXlkQ0E5SUhWd2MzUnlaV0Z0T3dvZ0lDQWdJQ0FnSUNBZ0lDQnNiMmRRWVhSb0lEMGdiRzluUm1sc1pUc0tJ
Q0FnSUNBZ0lDQWdJQ0FnDQpaR1ZpZFdjZ1BTQmtaV0oxWjB4dlp6c0tDaUFnSUNBZ0lDQWdJQ0FnSUdKdmIyd2dZM0psWVhSbFpD
QTlJR1poYkhObE93b2dJQ0FnSUNBZ0lDQWdJQ0JOZFhSbGVDQnRkWFJsDQplQ0E5SUc1bGR5Qk5kWFJsZUNoMGNuVmxMQ0FpUjJ4
dlltRnNYRnhCYzNSeVlXeElkV0pCWkcxcGJsQnliM2g1TFNJZ0t5QndiM0owTGxSdlUzUnlhVzVuS0VOMWJIUjFjbVZKDQpibVp2
TGtsdWRtRnlhV0Z1ZEVOMWJIUjFjbVVwTENCdmRYUWdZM0psWVhSbFpDazdDaUFnSUNBZ0lDQWdJQ0FnSUdsbUlDZ2hZM0psWVhS
bFpDa0tJQ0FnSUNBZ0lDQWdJQ0FnDQpld29nSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdjbVYwZFhKdUlEQTdDaUFnSUNBZ0lDQWdJQ0Fn
SUgwS0lDQWdJQ0FnSUNBZ0lDQWdWR053VEdsemRHVnVaWElnYkdsemRHVnVaWElnDQpQU0J1ZFd4c093b2dJQ0FnSUNBZ0lDQWdJ
Q0IwY25rS0lDQWdJQ0FnSUNBZ0lDQWdld29nSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdiR2x6ZEdWdVpYSWdQU0J1WlhjZ1ZHTndUR2x6
DQpkR1Z1WlhJb1NWQkJaR1J5WlhOekxreHZiM0JpWVdOckxDQndiM0owS1RzS0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnSUd4cGMzUmxi
bVZ5TGxOMFlYSjBLQ2s3Q2lBZ0lDQWdJQ0FnDQpJQ0FnSUNBZ0lDQk1iMmNvSW14cGMzUmxibWx1WnlCdmJpQXhNamN1TUM0d0xq
RTZJaUFySUhCdmNuUWdLeUFpSUMwK0lERXlOeTR3TGpBdU1Ub2lJQ3NnZFhCemRISmxZVzBwDQpPd29nSUNBZ0lDQWdJQ0FnSUNB
Z0lDQWdkMmhwYkdVZ0tIUnlkV1VwQ2lBZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0I3Q2lBZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ1ZH
TndRMnhwDQpaVzUwSUdOc2FXVnVkQ0E5SUd4cGMzUmxibVZ5TGtGalkyVndkRlJqY0VOc2FXVnVkQ2dwT3dvZ0lDQWdJQ0FnSUNB
Z0lDQWdJQ0FnSUNBZ0lGUm9jbVZoWkZCdmIyd3VVWFZsDQpkV1ZWYzJWeVYyOXlhMGwwWlcwb1NHRnVaR3hsUTJ4cFpXNTBMQ0Jq
YkdsbGJuUXBPd29nSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdmUW9nSUNBZ0lDQWdJQ0FnSUNCOUNpQWdJQ0FnDQpJQ0FnSUNBZ0lHTmhk
R05vSUNoRmVHTmxjSFJwYjI0Z1pYZ3BDaUFnSUNBZ0lDQWdJQ0FnSUhzS0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnSUV4dlp5Z2labUYw
WVd3NklDSWdLeUJsDQplQzVOWlhOellXZGxLVHNLSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdJSFJ5ZVNCN0lHbG1JQ2hzYVhOMFpXNWxj
aUFoUFNCdWRXeHNLU0JzYVhOMFpXNWxjaTVUZEc5d0tDazdJSDBnDQpZMkYwWTJnZ2V5QjlDaUFnSUNBZ0lDQWdJQ0FnSUNBZ0lD
QnlaWFIxY200Z01qc0tJQ0FnSUNBZ0lDQWdJQ0FnZlFvZ0lDQWdJQ0FnSUgwS0NpQWdJQ0FnSUNBZ2MzUmhkR2xqDQpJR0p2YjJ3
Z1NYTkJiR3h2ZDJWa1NHOXpkQ2h6ZEhKcGJtY2dhRzl6ZENrS0lDQWdJQ0FnSUNCN0NpQWdJQ0FnSUNBZ0lDQWdJR2xtSUNoemRI
SnBibWN1U1hOT2RXeHNUM0pGDQpiWEIwZVNob2IzTjBLU2tnY21WMGRYSnVJSFJ5ZFdVN0NpQWdJQ0FnSUNBZ0lDQWdJSE4wY21s
dVp5QnNiM2NnUFNCb2IzTjBMbFJ5YVcwb0tTNVViMHh2ZDJWeVNXNTJZWEpwDQpZVzUwS0NrN0NpQWdJQ0FnSUNBZ0lDQWdJR2x1
ZENCamIyeHZiaUE5SUd4dmR5NUpibVJsZUU5bUtDYzZKeWs3Q2lBZ0lDQWdJQ0FnSUNBZ0lITjBjbWx1WnlCdVlXMWxJRDBnDQpZ
MjlzYjI0Z1BqMGdNQ0EvSUd4dmR5NVRkV0p6ZEhKcGJtY29NQ3dnWTI5c2IyNHBJRG9nYkc5M093b2dJQ0FnSUNBZ0lDQWdJQ0Jw
WmlBb2JtRnRaU0FoUFNBaU1USTNMakF1DQpNQzR4SWlBbUppQnVZVzFsSUNFOUlDSnNiMk5oYkdodmMzUWlLU0J5WlhSMWNtNGda
bUZzYzJVN0NpQWdJQ0FnSUNBZ0lDQWdJR2xtSUNoamIyeHZiaUErUFNBd0tRb2dJQ0FnDQpJQ0FnSUNBZ0lDQjdDaUFnSUNBZ0lD
QWdJQ0FnSUNBZ0lDQnpkSEpwYm1jZ2NDQTlJR3h2ZHk1VGRXSnpkSEpwYm1jb1kyOXNiMjRnS3lBeEtUc0tJQ0FnSUNBZ0lDQWdJ
Q0FnDQpJQ0FnSUdsbUlDaHdMa3hsYm1kMGFDQThJREVnZkh3Z2NDNU1aVzVuZEdnZ1BpQTFLU0J5WlhSMWNtNGdabUZzYzJVN0Np
QWdJQ0FnSUNBZ0lDQWdJQ0FnSUNCbWIzSWdLR2x1DQpkQ0JwSUQwZ01Ec2dhU0E4SUhBdVRHVnVaM1JvT3lCcEt5c3BDaUFnSUNB
Z0lDQWdJQ0FnSUNBZ0lDQjdDaUFnSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnYVdZZ0tIQmJhVjBnDQpQQ0FuTUNjZ2ZId2djRnRw
WFNBK0lDYzVKeWtnY21WMGRYSnVJR1poYkhObE93b2dJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ2ZRb2dJQ0FnSUNBZ0lDQWdJQ0I5Q2lB
Z0lDQWdJQ0FnDQpJQ0FnSUhKbGRIVnliaUIwY25WbE93b2dJQ0FnSUNBZ0lIMEtDaUFnSUNBZ0lDQWdjM1JoZEdsaklHSnZiMndn
U1hOQmJHeHZkMlZrVDNKcFoybHVLSE4wY21sdVp5QnZjbWxuDQphVzRwQ2lBZ0lDQWdJQ0FnZXdvZ0lDQWdJQ0FnSUNBZ0lDQnBa
aUFvYzNSeWFXNW5Ma2x6VG5Wc2JFOXlSVzF3ZEhrb2IzSnBaMmx1S1NrZ2NtVjBkWEp1SUhSeWRXVTdDaUFnDQpJQ0FnSUNBZ0lD
QWdJSE4wY21sdVp5QnNiM2NnUFNCdmNtbG5hVzR1VkhKcGJTZ3BMbFJ2VEc5M1pYSkpiblpoY21saGJuUW9LVHNLSUNBZ0lDQWdJ
Q0FnSUNBZ2FXWWdLR3h2DQpkeUE5UFNBaWJuVnNiQ0lwSUhKbGRIVnliaUIwY25WbE93b2dJQ0FnSUNBZ0lDQWdJQ0JwWmlBb2JH
OTNMbE4wWVhKMGMxZHBkR2dvSW1acGJHVTZMeThpTENCVGRISnBibWREDQpiMjF3WVhKcGMyOXVMazl5WkdsdVlXd3BLU0J5WlhS
MWNtNGdkSEoxWlRzS0lDQWdJQ0FnSUNBZ0lDQWdhV1lnS0d4dmR5NVRkR0Z5ZEhOWGFYUm9LQ0poY0hBNkx5OGlMQ0JUDQpkSEpw
Ym1kRGIyMXdZWEpwYzI5dUxrOXlaR2x1WVd3cEtTQnlaWFIxY200Z2RISjFaVHNLSUNBZ0lDQWdJQ0FnSUNBZ2FXWWdLR3h2ZHk1
VGRHRnlkSE5YYVhSb0tDSnZZem92DQpMeUlzSUZOMGNtbHVaME52YlhCaGNtbHpiMjR1VDNKa2FXNWhiQ2twSUhKbGRIVnliaUIw
Y25WbE93b2dJQ0FnSUNBZ0lDQWdJQ0JwWmlBb2JHOTNMbE4wWVhKMGMxZHBkR2dvDQpJbTl3Wlc1amIyUmxPaTh2SWl3Z1UzUnlh
VzVuUTI5dGNHRnlhWE52Ymk1UGNtUnBibUZzS1NrZ2NtVjBkWEp1SUhSeWRXVTdDaUFnSUNBZ0lDQWdJQ0FnSUdsbUlDaHNiM2N1
DQpVM1JoY25SelYybDBhQ2dpZEdGMWNtazZMeThpTENCVGRISnBibWREYjIxd1lYSnBjMjl1TGs5eVpHbHVZV3dwS1NCeVpYUjFj
bTRnZEhKMVpUc0tJQ0FnSUNBZ0lDQWdJQ0FnDQphV1lnS0d4dmR5NVRkR0Z5ZEhOWGFYUm9LQ0pvZEhSd09pOHZNVEkzTGpBdU1D
NHhPaUlzSUZOMGNtbHVaME52YlhCaGNtbHpiMjR1VDNKa2FXNWhiQ2tnZkh3Z2JHOTNMbE4wDQpZWEowYzFkcGRHZ29JbWgwZEhB
Nkx5OXNiMk5oYkdodmMzUTZJaXdnVTNSeWFXNW5RMjl0Y0dGeWFYTnZiaTVQY21ScGJtRnNLU2tLSUNBZ0lDQWdJQ0FnSUNBZ2V3
b2dJQ0FnDQpJQ0FnSUNBZ0lDQWdJQ0FnYzNSeWFXNW5JSEpsYzNRZ1BTQnNiM2N1VTNWaWMzUnlhVzVuS0d4dmR5NUpibVJsZUU5
bUtDSTZMeThpTENCVGRISnBibWREYjIxd1lYSnBjMjl1DQpMazl5WkdsdVlXd3BJQ3NnTXlrN0NpQWdJQ0FnSUNBZ0lDQWdJQ0Fn
SUNCcGJuUWdZMjlzYjI0Z1BTQnlaWE4wTGtsdVpHVjRUMllvSnpvbktUc0tJQ0FnSUNBZ0lDQWdJQ0FnDQpJQ0FnSUdsbUlDaGpi
Mnh2YmlBOFBTQXdJSHg4SUdOdmJHOXVJQ0U5SUhKbGMzUXVUR0Z6ZEVsdVpHVjRUMllvSnpvbktTa2djbVYwZFhKdUlHWmhiSE5s
T3dvZ0lDQWdJQ0FnDQpJQ0FnSUNBZ0lDQWdjM1J5YVc1bklHaHZjM1JRWVhKMElEMGdjbVZ6ZEM1VGRXSnpkSEpwYm1jb01Dd2dZ
MjlzYjI0cE93b2dJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ2FXWWdLR2h2DQpjM1JRWVhKMElDRTlJQ0l4TWpjdU1DNHdMakVpSUNZbUlH
aHZjM1JRWVhKMElDRTlJQ0pzYjJOaGJHaHZjM1FpS1NCeVpYUjFjbTRnWm1Gc2MyVTdDaUFnSUNBZ0lDQWdJQ0FnDQpJQ0FnSUNC
emRISnBibWNnY0NBOUlISmxjM1F1VTNWaWMzUnlhVzVuS0dOdmJHOXVJQ3NnTVNrN0NpQWdJQ0FnSUNBZ0lDQWdJQ0FnSUNCcFpp
QW9jQzVNWlc1bmRHZ2dQQ0F4DQpJSHg4SUhBdVRHVnVaM1JvSUQ0Z05Ta2djbVYwZFhKdUlHWmhiSE5sT3dvZ0lDQWdJQ0FnSUNB
Z0lDQWdJQ0FnWm05eUlDaHBiblFnYVNBOUlEQTdJR2tnUENCd0xreGxibWQwDQphRHNnYVNzcktRb2dJQ0FnSUNBZ0lDQWdJQ0Fn
SUNBZ2V3b2dJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdJR2xtSUNod1cybGRJRHdnSnpBbklIeDhJSEJiYVYwZ1BpQW5PU2NwDQpJ
SEpsZEhWeWJpQm1ZV3h6WlRzS0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnSUgwS0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnSUhKbGRIVnliaUIw
Y25WbE93b2dJQ0FnSUNBZ0lDQWdJQ0I5DQpDaUFnSUNBZ0lDQWdJQ0FnSUhKbGRIVnliaUJtWVd4elpUc0tJQ0FnSUNBZ0lDQjlD
Z29nSUNBZ0lDQWdJSE4wWVhScFl5QjJiMmxrSUVoaGJtUnNaVU5zYVdWdWRDaHZZbXBsDQpZM1FnYzNSaGRHVXBDaUFnSUNBZ0lD
QWdld29nSUNBZ0lDQWdJQ0FnSUNCVVkzQkRiR2xsYm5RZ1kyeHBaVzUwSUQwZ0tGUmpjRU5zYVdWdWRDbHpkR0YwWlRzS0lDQWdJ
Q0FnDQpJQ0FnSUNBZ2RISjVDaUFnSUNBZ0lDQWdJQ0FnSUhzS0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnSUdOc2FXVnVkQzVPYjBSbGJH
RjVJRDBnZEhKMVpUc0tJQ0FnSUNBZ0lDQWdJQ0FnDQpJQ0FnSUdOc2FXVnVkQzVTWldObGFYWmxWR2x0Wlc5MWRDQTlJREUxTURB
d093b2dJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ1kyeHBaVzUwTGxObGJtUlVhVzFsYjNWMElEMGdNVFV3DQpNREE3Q2lBZ0lDQWdJQ0Fn
SUNBZ0lDQWdJQ0JPWlhSM2IzSnJVM1J5WldGdElHNXpJRDBnWTJ4cFpXNTBMa2RsZEZOMGNtVmhiU2dwT3dvS0lDQWdJQ0FnSUNB
Z0lDQWdJQ0FnDQpJR0o1ZEdWYlhTQm9aV0ZrT3dvZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnWW5sMFpWdGRJR3hsWm5SdmRtVnlPd29n
SUNBZ0lDQWdJQ0FnSUNBZ0lDQWdhV1lnS0NGU1pXRmtTR1ZoDQpaQ2h1Y3l3Z2IzVjBJR2hsWVdRc0lHOTFkQ0JzWldaMGIzWmxj
aWtwSUhKbGRIVnlianNLQ2lBZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0J6ZEhKcGJtY2dhR1ZoWkZSbGVIUWdQU0JGDQpibU52WkdsdVp5
NUJVME5KU1M1SFpYUlRkSEpwYm1jb2FHVmhaQ2s3Q2lBZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0J6ZEhKcGJtZGJYU0JzYVc1bGN5QTlJ
R2hsWVdSVVpYaDBMbE53DQpiR2wwS0c1bGR5QnpkSEpwYm1kYlhTQjdJQ0pjY2x4dUlpQjlMQ0JUZEhKcGJtZFRjR3hwZEU5d2RH
bHZibk11VG05dVpTazdDaUFnSUNBZ0lDQWdJQ0FnSUNBZ0lDQnBaaUFvDQpiR2x1WlhNdVRHVnVaM1JvSUQwOUlEQXBJSEpsZEhW
eWJqc0tJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ0lITjBjbWx1WjF0ZElISnNJRDBnYkdsdVpYTmJNRjB1VTNCc2FYUW9KeUFuDQpLVHNL
SUNBZ0lDQWdJQ0FnSUNBZ0lDQWdJR2xtSUNoeWJDNU1aVzVuZEdnZ1BDQXpLUW9nSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdld29nSUNB
Z0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnDQpJRk5sYm1SS2MyOXVLRzV6TENBME1EQXNJRVZ5Y205eVNuTnZiaWdpVW1WeGRXbHphV05o
YnlCcGJuWmhiR2xrWVM0aUxDQWlhVzUyWVd4cFpGOXlaWEYxWlhOMElpa3NJRzUxDQpiR3dwT3dvZ0lDQWdJQ0FnSUNBZ0lDQWdJ
Q0FnSUNBZ0lISmxkSFZ5YmpzS0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnSUgwS0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnSUhOMGNtbHVaeUJ0
DQpaWFJvYjJRZ1BTQnliRnN3WFM1VWIxVndjR1Z5U1c1MllYSnBZVzUwS0NrN0NpQWdJQ0FnSUNBZ0lDQWdJQ0FnSUNCemRISnBi
bWNnZEdGeVoyVjBJRDBnY214Yk1WMDdDZ29nDQpJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ2FXNTBJR052Ym5SbGJuUk1aVzVuZEdnZ1BT
QXRNVHNLSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdJR0p2YjJ3Z1ltRmtUR1Z1WjNSb0lEMGdabUZzDQpjMlU3Q2lBZ0lDQWdJQ0FnSUNB
Z0lDQWdJQ0J6ZEhKcGJtY2dhRzl6ZENBOUlHNTFiR3c3Q2lBZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0J6ZEhKcGJtY2diM0pwWjJsdUlE
MGdiblZzDQpiRHNLSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdJR1p2Y2lBb2FXNTBJR2tnUFNBeE95QnBJRHdnYkdsdVpYTXVUR1Z1WjNS
b095QnBLeXNwQ2lBZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0I3DQpDaUFnSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnYVdZZ0tHeHBibVZ6
VzJsZExreGxibWQwYUNBOVBTQXdLU0JqYjI1MGFXNTFaVHNLSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnDQpJQ0JwYm5RZ1kyOXNi
MjRnUFNCc2FXNWxjMXRwWFM1SmJtUmxlRTltS0NjNkp5azdDaUFnSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnYVdZZ0tHTnZiRzl1
SUR3OUlEQXBJR052DQpiblJwYm5WbE93b2dJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdJSE4wY21sdVp5Qm9iaUE5SUd4cGJtVnpX
MmxkTGxOMVluTjBjbWx1Wnlnd0xDQmpiMnh2YmlrdVZISnBiU2dwDQpPd29nSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnSUhOMGNt
bHVaeUJvZGlBOUlHeHBibVZ6VzJsZExsTjFZbk4wY21sdVp5aGpiMnh2YmlBcklERXBMbFJ5YVcwb0tUc0tJQ0FnDQpJQ0FnSUNB
Z0lDQWdJQ0FnSUNBZ0lDQnBaaUFvYUc0dVJYRjFZV3h6S0NKRGIyNTBaVzUwTFV4bGJtZDBhQ0lzSUZOMGNtbHVaME52YlhCaGNt
bHpiMjR1VDNKa2FXNWhiRWxuDQpibTl5WlVOaGMyVXBLUW9nSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnSUhzS0lDQWdJQ0FnSUNB
Z0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnYVc1MElIQmhjbk5sWkRzS0lDQWdJQ0FnDQpJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdhV1ln
S0NGcGJuUXVWSEo1VUdGeWMyVW9hSFlzSUU1MWJXSmxjbE4wZVd4bGN5NU9iMjVsTENCRGRXeDBkWEpsU1c1bWJ5NUpiblpoDQpj
bWxoYm5SRGRXeDBkWEpsTENCdmRYUWdjR0Z5YzJWa0tTQjhmQ0J3WVhKelpXUWdQQ0F3S1NCaVlXUk1aVzVuZEdnZ1BTQjBjblZs
T3dvZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnDQpJQ0FnSUNBZ0lDQmxiSE5sSUdOdmJuUmxiblJNWlc1bmRHZ2dQU0J3WVhKelpXUTdD
aUFnSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnZlFvZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnDQpJQ0FnSUdWc2MyVWdhV1lnS0dodUxr
VnhkV0ZzY3lnaVNHOXpkQ0lzSUZOMGNtbHVaME52YlhCaGNtbHpiMjR1VDNKa2FXNWhiRWxuYm05eVpVTmhjMlVwS1NCb2IzTjBJ
RDBnDQphSFk3Q2lBZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ1pXeHpaU0JwWmlBb2FHNHVSWEYxWVd4ektDSlBjbWxuYVc0aUxD
QlRkSEpwYm1kRGIyMXdZWEpwYzI5dUxrOXlaR2x1DQpZV3hKWjI1dmNtVkRZWE5sS1NrZ2IzSnBaMmx1SUQwZ2FIWTdDaUFnSUNB
Z0lDQWdJQ0FnSUNBZ0lDQjlDaUFnSUNBZ0lDQWdJQ0FnSUNBZ0lDQnpkSEpwYm1jZ1kyOXljMDl5DQphV2RwYmlBOUlITjBjbWx1
Wnk1SmMwNTFiR3hQY2tWdGNIUjVLRzl5YVdkcGJpa2dQeUJ1ZFd4c0lEb2diM0pwWjJsdU93b2dJQ0FnSUNBZ0lDQWdJQ0FnSUNB
Z2FXWWdLQ0ZKDQpjMEZzYkc5M1pXUkliM04wS0dodmMzUXBJSHg4SUNGSmMwRnNiRzkzWldSUGNtbG5hVzRvWTI5eWMwOXlhV2Rw
YmlrcENpQWdJQ0FnSUNBZ0lDQWdJQ0FnSUNCN0NpQWdJQ0FnDQpJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ1RHOW5LQ0ppYkc5amEyVmtJ
Rzl5YVdkcGJpOW9iM04wT2lCdmNtbG5hVzQ5SWlBcklDaHZjbWxuYVc0Z1BUMGdiblZzYkNBL0lDSXRJaUE2DQpJRzl5YVdkcGJp
a2dLeUFpSUdodmMzUTlJaUFySUNob2IzTjBJRDA5SUc1MWJHd2dQeUFpTFNJZ09pQm9iM04wS1NrN0NpQWdJQ0FnSUNBZ0lDQWdJ
Q0FnSUNBZ0lDQWdVMlZ1DQpaRXB6YjI0b2JuTXNJRFF3TXl3Z1JYSnliM0pLYzI5dUtDSlBjbWxuWlcwZ2IzVWdTRzl6ZENCdVlX
OGdZWFYwYjNKcGVtRmtieTRpTENBaVptOXlZbWxrWkdWdVgyOXlhV2RwDQpiaUlwTENCdWRXeHNLVHNLSUNBZ0lDQWdJQ0FnSUNB
Z0lDQWdJQ0FnSUNCeVpYUjFjbTQ3Q2lBZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0I5Q2dvZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnDQphV1ln
S0cxbGRHaHZaQ0E5UFNBaVQxQlVTVTlPVXlJcENpQWdJQ0FnSUNBZ0lDQWdJQ0FnSUNCN0NpQWdJQ0FnSUNBZ0lDQWdJQ0FnSUNB
Z0lDQWdVMlZ1WkZCeVpXWnNhV2RvDQpkQ2h1Y3l3Z1kyOXljMDl5YVdkcGJpazdDaUFnSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0Fn
Y21WMGRYSnVPd29nSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdmUW9LSUNBZ0lDQWdJQ0FnDQpJQ0FnSUNBZ0lHbG1JQ2hpWVdSTVpXNW5k
R2dwQ2lBZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0I3Q2lBZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ1UyVnVaRXB6YjI0b2JuTXNJRFF3
DQpNQ3dnUlhKeWIzSktjMjl1S0NKRGIyNTBaVzUwTFV4bGJtZDBhQ0JwYm5aaGJHbGtieTRpTENBaWFXNTJZV3hwWkY5eVpYRjFa
WE4wSWlrc0lHTnZjbk5QY21sbmFXNHBPd29nDQpJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdJSEpsZEhWeWJqc0tJQ0FnSUNBZ0lD
QWdJQ0FnSUNBZ0lIMEtJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ0lHbG1JQ2hqYjI1MFpXNTBUR1Z1DQpaM1JvSUR3Z01Da2dZMjl1ZEdW
dWRFeGxibWQwYUNBOUlEQTdDaUFnSUNBZ0lDQWdJQ0FnSUNBZ0lDQnBaaUFvWTI5dWRHVnVkRXhsYm1kMGFDQStJRTFoZUVKdlpI
a3BDaUFnDQpJQ0FnSUNBZ0lDQWdJQ0FnSUNCN0NpQWdJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdVMlZ1WkVwemIyNG9ibk1zSURR
eE15d2dSWEp5YjNKS2MyOXVLQ0pEYjNKd2J5Qm5jbUZ1DQpaR1VnWkdWdFlXbHpJSEJoY21FZ2J5QndjbTk0ZVNCQmMzUnlZV3hJ
ZFdJdUlpd2dJbkJoZVd4dllXUmZkRzl2WDJ4aGNtZGxJaWtzSUdOdmNuTlBjbWxuYVc0cE93b2dJQ0FnDQpJQ0FnSUNBZ0lDQWdJ
Q0FnSUNBZ0lISmxkSFZ5YmpzS0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnSUgwS0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnSUdKNWRHVmJYU0Jp
YjJSNVFubDBaWE1nDQpQU0JTWldGa1FtOWtlU2h1Y3l3Z2JHVm1kRzkyWlhJc0lHTnZiblJsYm5STVpXNW5kR2dwT3dvZ0lDQWdJ
Q0FnSUNBZ0lDQWdJQ0FnYVdZZ0tHSnZaSGxDZVhSbGN5QTlQU0J1DQpkV3hzS1NCeVpYUjFjbTQ3Q2dvZ0lDQWdJQ0FnSUNBZ0lD
QWdJQ0FnYzNSeWFXNW5JSEJoZEdnZ1BTQjBZWEpuWlhRN0NpQWdJQ0FnSUNBZ0lDQWdJQ0FnSUNCcGJuUWdjU0E5DQpJSEJoZEdn
dVNXNWtaWGhQWmlnblB5Y3BPd29nSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdhV1lnS0hFZ1BqMGdNQ2tnY0dGMGFDQTlJSEJoZEdndVUz
VmljM1J5YVc1bktEQXNJSEVwDQpPd29LSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdJSE4wY21sdVp5QjFjSE4wY21WaGJWQmhkR2c3Q2lB
Z0lDQWdJQ0FnSUNBZ0lDQWdJQ0JwYm5RZ1pYSnlVM1JoZEhWek93b2dJQ0FnDQpJQ0FnSUNBZ0lDQWdJQ0FnYzNSeWFXNW5JR1Z5
Y2tOdlpHVTdDaUFnSUNBZ0lDQWdJQ0FnSUNBZ0lDQnpkSEpwYm1jZ1pYSnlUWE5uT3dvZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnDQph
V1lnS0NGTllYQlFZWFJvS0cxbGRHaHZaQ3dnY0dGMGFDd2diM1YwSUhWd2MzUnlaV0Z0VUdGMGFDd2diM1YwSUdWeWNsTjBZWFIx
Y3l3Z2IzVjBJR1Z5Y2tOdlpHVXNJRzkxDQpkQ0JsY25KTmMyY3BLUW9nSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdld29nSUNBZ0lDQWdJ
Q0FnSUNBZ0lDQWdJQ0FnSUZObGJtUktjMjl1S0c1ekxDQmxjbkpUZEdGMGRYTXNJRVZ5DQpjbTl5U25OdmJpaGxjbkpOYzJjc0lH
Vnlja052WkdVcExDQmpiM0p6VDNKcFoybHVLVHNLSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnSUNCeVpYUjFjbTQ3Q2lBZ0lDQWdJ
Q0FnDQpJQ0FnSUNBZ0lDQjlDZ29nSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdZbmwwWlZ0ZElIVndjM1J5WldGdFFtOWtlU0E5SUc1MWJH
dzdDaUFnSUNBZ0lDQWdJQ0FnSUNBZ0lDQnBaaUFvDQpiV1YwYUc5a0lEMDlJQ0pRVDFOVUlpQjhmQ0J0WlhSb2IyUWdQVDBnSWxC
QlZFTklJaUI4ZkNCdFpYUm9iMlFnUFQwZ0lrUkZURVZVUlNJcENpQWdJQ0FnSUNBZ0lDQWdJQ0FnDQpJQ0I3Q2lBZ0lDQWdJQ0Fn
SUNBZ0lDQWdJQ0FnSUNBZ2FXWWdLRzFsZEdodlpDQTlQU0FpUkVWTVJWUkZJaWtLSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnSUNC
N0NpQWdJQ0FnDQpJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdJR2xtSUNoaWIyUjVRbmwwWlhNdVRHVnVaM1JvSUQ0Z01Da2dkWEJ6
ZEhKbFlXMUNiMlI1SUQwZ1ltOWtlVUo1ZEdWek93b2dJQ0FnDQpJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ0lIMEtJQ0FnSUNBZ0lDQWdJ
Q0FnSUNBZ0lDQWdJQ0JsYkhObElHbG1JQ2hpYjJSNVFubDBaWE11VEdWdVozUm9JRDA5SURBcENpQWdJQ0FnDQpJQ0FnSUNBZ0lD
QWdJQ0FnSUNBZ2V3b2dJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnSUNCMWNITjBjbVZoYlVKdlpIa2dQU0JGYm1OdlpHbHVa
eTVWVkVZNExrZGxkRUo1DQpkR1Z6S0NKN2ZTSXBPd29nSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnSUgwS0lDQWdJQ0FnSUNBZ0lD
QWdJQ0FnSUNBZ0lDQmxiSE5sQ2lBZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnDQpJQ0FnZXdvZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnSUNB
Z0lDQWdJQ0JwWmlBb0lVbHpTbk52Yms5aWFtVmpkQ2hpYjJSNVFubDBaWE1wS1FvZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnDQpJQ0Fn
SUNBZ0lDQjdDaUFnSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0JUWlc1a1NuTnZiaWh1Y3l3Z05EQXdMQ0JGY25K
dmNrcHpiMjRvSWtwVFQwNGdhVzUyDQpZV3hwWkc4dUlpd2dJbWx1ZG1Gc2FXUmZjbVZ4ZFdWemRDSXBMQ0JqYjNKelQzSnBaMmx1
S1RzS0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ0lISmxkSFZ5DQpianNLSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdJ
Q0FnSUNBZ0lDQWdmUW9nSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ0lDQjFjSE4wY21WaGJVSnZaSGtnUFNCaWIyUjVRbmww
DQpaWE03Q2lBZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ2ZRb2dJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ2ZRb0tJQ0FnSUNBZ0lDQWdJ
Q0FnSUNBZ0lHbG1JQ2hrWldKMVp5a2dURzluDQpLRzFsZEdodlpDQXJJQ0lnSWlBcklIQmhkR2dnS3lBaUlDMCtJQ0lnS3lCMWNI
TjBjbVZoYlZCaGRHZ2dLeUFpSUdKdlpIazlJaUFySUNoMWNITjBjbVZoYlVKdlpIa2dQVDBnDQpiblZzYkNBL0lEQWdPaUIxY0hO
MGNtVmhiVUp2WkhrdVRHVnVaM1JvS1NrN0NpQWdJQ0FnSUNBZ0lDQWdJQ0FnSUNCR2IzSjNZWEprS0c1ekxDQnRaWFJvYjJRc0lI
VndjM1J5DQpaV0Z0VUdGMGFDd2dkWEJ6ZEhKbFlXMUNiMlI1TENCamIzSnpUM0pwWjJsdUtUc0tJQ0FnSUNBZ0lDQWdJQ0FnZlFv
Z0lDQWdJQ0FnSUNBZ0lDQmpZWFJqYUNBb1JYaGpaWEIwDQphVzl1SUdWNEtRb2dJQ0FnSUNBZ0lDQWdJQ0I3Q2lBZ0lDQWdJQ0Fn
SUNBZ0lDQWdJQ0JNYjJjb0ltaGhibVJzWlRvZ0lpQXJJR1Y0TGsxbGMzTmhaMlVwT3dvZ0lDQWdJQ0FnDQpJQ0FnSUNCOUNpQWdJ
Q0FnSUNBZ0lDQWdJR1pwYm1Gc2JIa0tJQ0FnSUNBZ0lDQWdJQ0FnZXdvZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnZEhKNUlIc2dZMnhw
Wlc1MExrTnNiM05sDQpLQ2s3SUgwZ1kyRjBZMmdnZXlCOUNpQWdJQ0FnSUNBZ0lDQWdJSDBLSUNBZ0lDQWdJQ0I5Q2dvZ0lDQWdJ
Q0FnSUhOMFlYUnBZeUJpYjI5c0lGSmxZV1JJWldGa0tFNWxkSGR2DQpjbXRUZEhKbFlXMGdibk1zSUc5MWRDQmllWFJsVzEwZ2FH
VmhaQ3dnYjNWMElHSjVkR1ZiWFNCc1pXWjBiM1psY2lrS0lDQWdJQ0FnSUNCN0NpQWdJQ0FnSUNBZ0lDQWdJR2hsDQpZV1FnUFNC
dWRXeHNPd29nSUNBZ0lDQWdJQ0FnSUNCc1pXWjBiM1psY2lBOUlHNTFiR3c3Q2lBZ0lDQWdJQ0FnSUNBZ0lFMWxiVzl5ZVZOMGNt
VmhiU0J0Y3lBOUlHNWxkeUJODQpaVzF2Y25sVGRISmxZVzBvS1RzS0lDQWdJQ0FnSUNBZ0lDQWdZbmwwWlZ0ZElHSjFaaUE5SUc1
bGR5QmllWFJsV3pRd09UWmRPd29nSUNBZ0lDQWdJQ0FnSUNCcGJuUWdjM1JoDQpkR1VnUFNBd093b2dJQ0FnSUNBZ0lDQWdJQ0Iz
YUdsc1pTQW9iWE11VEdWdVozUm9JRHdnTXpJM05qZ3BDaUFnSUNBZ0lDQWdJQ0FnSUhzS0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnDQpJ
R2x1ZENCdU93b2dJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ2RISjVJSHNnYmlBOUlHNXpMbEpsWVdRb1luVm1MQ0F3TENCaWRXWXVUR1Z1
WjNSb0tUc2dmUW9nSUNBZ0lDQWdJQ0FnDQpJQ0FnSUNBZ1kyRjBZMmdnZXlCeVpYUjFjbTRnWm1Gc2MyVTdJSDBLSUNBZ0lDQWdJ
Q0FnSUNBZ0lDQWdJR2xtSUNodUlEdzlJREFwSUhKbGRIVnliaUJtWVd4elpUc0tJQ0FnDQpJQ0FnSUNBZ0lDQWdJQ0FnSUdadmNp
QW9hVzUwSUdrZ1BTQXdPeUJwSUR3Z2Jqc2dhU3NyS1FvZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnZXdvZ0lDQWdJQ0FnSUNBZ0lDQWdJ
Q0FnDQpJQ0FnSUdKNWRHVWdZaUE5SUdKMVpsdHBYVHNLSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnSUNCdGN5NVhjbWwwWlVKNWRH
VW9ZaWs3Q2lBZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnDQpJQ0FnYVdZZ0tITjBZWFJsSUQwOUlEQXBJSHNnYVdZZ0tHSWdQVDBnTVRN
cElITjBZWFJsSUQwZ01Uc2dmUW9nSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnSUdWc2MyVWdhV1lnDQpLSE4wWVhSbElEMDlJREVw
SUhzZ2FXWWdLR0lnUFQwZ01UQXBJSE4wWVhSbElEMGdNanNnWld4elpTQnBaaUFvWWlBOVBTQXhNeWtnYzNSaGRHVWdQU0F4T3lC
bGJITmxJSE4wDQpZWFJsSUQwZ01Ec2dmUW9nSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnSUdWc2MyVWdhV1lnS0hOMFlYUmxJRDA5
SURJcElIc2dhV1lnS0dJZ1BUMGdNVE1wSUhOMFlYUmxJRDBnDQpNenNnWld4elpTQnpkR0YwWlNBOUlEQTdJSDBLSUNBZ0lDQWdJ
Q0FnSUNBZ0lDQWdJQ0FnSUNCbGJITmxJR2xtSUNoemRHRjBaU0E5UFNBektTQjdJR2xtSUNoaUlEMDlJREV3DQpLU0J6ZEdGMFpT
QTlJRFE3SUdWc2MyVWdhV1lnS0dJZ1BUMGdNVE1wSUhOMFlYUmxJRDBnTXpzZ1pXeHpaU0J6ZEdGMFpTQTlJREE3SUgwS0lDQWdJ
Q0FnSUNBZ0lDQWdJQ0FnDQpJQ0FnSUNCcFppQW9jM1JoZEdVZ1BUMGdOQ2tLSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnSUNCN0Np
QWdJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnSUdKNWRHVmJYU0JoDQpiR3dnUFNCdGN5NVViMEZ5Y21GNUtDazdDaUFnSUNB
Z0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ0lHbHVkQ0JvWldGa1RHVnVJRDBnWVd4c0xreGxibWQwYUNBdElEUTdDaUFnDQpJQ0Fn
SUNBZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnSUdobFlXUWdQU0J1WlhjZ1lubDBaVnRvWldGa1RHVnVYVHNLSUNBZ0lDQWdJQ0FnSUNB
Z0lDQWdJQ0FnSUNBZ0lDQWdRblZtDQpabVZ5TGtKc2IyTnJRMjl3ZVNoaGJHd3NJREFzSUdobFlXUXNJREFzSUdobFlXUk1aVzRw
T3dvZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0JwYm5RZ2NtVnRJRDBnDQpiaUF0SUdrZ0xTQXhPd29nSUNBZ0lDQWdJ
Q0FnSUNBZ0lDQWdJQ0FnSUNBZ0lDQnNaV1owYjNabGNpQTlJRzVsZHlCaWVYUmxXM0psYlYwN0NpQWdJQ0FnSUNBZ0lDQWdJQ0Fn
DQpJQ0FnSUNBZ0lDQWdJR2xtSUNoeVpXMGdQaUF3S1NCQ2RXWm1aWEl1UW14dlkydERiM0I1S0dKMVppd2dhU0FySURFc0lHeGxa
blJ2ZG1WeUxDQXdMQ0J5WlcwcE93b2dJQ0FnDQpJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0J5WlhSMWNtNGdkSEoxWlRzS0lD
QWdJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ0lDQjlDaUFnSUNBZ0lDQWdJQ0FnSUNBZ0lDQjlDaUFnDQpJQ0FnSUNBZ0lDQWdJSDBLSUNB
Z0lDQWdJQ0FnSUNBZ2NtVjBkWEp1SUdaaGJITmxPd29nSUNBZ0lDQWdJSDBLQ2lBZ0lDQWdJQ0FnYzNSaGRHbGpJR0o1ZEdWYlhT
QlNaV0ZrDQpRbTlrZVNoT1pYUjNiM0pyVTNSeVpXRnRJRzV6TENCaWVYUmxXMTBnYkdWbWRHOTJaWElzSUdsdWRDQnNaVzRwQ2lB
Z0lDQWdJQ0FnZXdvZ0lDQWdJQ0FnSUNBZ0lDQnBaaUFvDQpiR1Z1SUQwOUlEQXBJSEpsZEhWeWJpQnVaWGNnWW5sMFpWc3dYVHNL
SUNBZ0lDQWdJQ0FnSUNBZ1lubDBaVnRkSUdKdlpIa2dQU0J1WlhjZ1lubDBaVnRzWlc1ZE93b2dJQ0FnDQpJQ0FnSUNBZ0lDQnBi
blFnYUdGMlpTQTlJRTFoZEdndVRXbHVLR3hsWm5SdmRtVnlMa3hsYm1kMGFDd2diR1Z1S1RzS0lDQWdJQ0FnSUNBZ0lDQWdhV1ln
S0doaGRtVWdQaUF3DQpLU0JDZFdabVpYSXVRbXh2WTJ0RGIzQjVLR3hsWm5SdmRtVnlMQ0F3TENCaWIyUjVMQ0F3TENCb1lYWmxL
VHNLSUNBZ0lDQWdJQ0FnSUNBZ2QyaHBiR1VnS0doaGRtVWdQQ0JzDQpaVzRwQ2lBZ0lDQWdJQ0FnSUNBZ0lIc0tJQ0FnSUNBZ0lD
QWdJQ0FnSUNBZ0lHbHVkQ0J1T3dvZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnZEhKNUlIc2diaUE5SUc1ekxsSmxZV1FvDQpZbTlrZVN3
Z2FHRjJaU3dnYkdWdUlDMGdhR0YyWlNrN0lIMEtJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ0lHTmhkR05vSUhzZ2NtVjBkWEp1SUc1MWJH
dzdJSDBLSUNBZ0lDQWdJQ0FnDQpJQ0FnSUNBZ0lHbG1JQ2h1SUR3OUlEQXBJSEpsZEhWeWJpQnVkV3hzT3dvZ0lDQWdJQ0FnSUNB
Z0lDQWdJQ0FnYUdGMlpTQXJQU0J1T3dvZ0lDQWdJQ0FnSUNBZ0lDQjlDaUFnDQpJQ0FnSUNBZ0lDQWdJSEpsZEhWeWJpQmliMlI1
T3dvZ0lDQWdJQ0FnSUgwS0NpQWdJQ0FnSUNBZ2MzUmhkR2xqSUdKdmIyd2dTWE5UWldkdFpXNTBLSE4wY21sdVp5QnpLUW9nDQpJ
Q0FnSUNBZ0lIc0tJQ0FnSUNBZ0lDQWdJQ0FnYVdZZ0tITXVUR1Z1WjNSb0lEd2dNU0I4ZkNCekxreGxibWQwYUNBK0lEZ3dLU0J5
WlhSMWNtNGdabUZzYzJVN0NpQWdJQ0FnDQpJQ0FnSUNBZ0lHWnZjaUFvYVc1MElHa2dQU0F3T3lCcElEd2djeTVNWlc1bmRHZzdJ
R2tyS3lrS0lDQWdJQ0FnSUNBZ0lDQWdld29nSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdZMmhoDQpjaUJqSUQwZ2MxdHBYVHNLSUNBZ0lD
QWdJQ0FnSUNBZ0lDQWdJR0p2YjJ3Z2Iyc2dQU0FvWXlBK1BTQW5ZU2NnSmlZZ1l5QThQU0FuZWljcElIeDhJQ2hqSUQ0OUlDZEJK
eUFtDQpKaUJqSUR3OUlDZGFKeWtnZkh3Z0tHTWdQajBnSnpBbklDWW1JR01nUEQwZ0p6a25LUW9nSUNBZ0lDQWdJQ0FnSUNBZ0lD
QWdJQ0FnSUh4OElHTWdQVDBnSjE4bklIeDhJR01nDQpQVDBnSnk0bklIeDhJR01nUFQwZ0owQW5JSHg4SUdNZ1BUMGdKeTBuT3dv
Z0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnYVdZZ0tDRnZheWtnY21WMGRYSnVJR1poYkhObE93b2dJQ0FnDQpJQ0FnSUNBZ0lDQjlDaUFn
SUNBZ0lDQWdJQ0FnSUhKbGRIVnliaUIwY25WbE93b2dJQ0FnSUNBZ0lIMEtDaUFnSUNBZ0lDQWdjM1JoZEdsaklHSnZiMndnVFdG
d1VHRjBhQ2h6DQpkSEpwYm1jZ2JXVjBhRzlrTENCemRISnBibWNnY0dGMGFDd2diM1YwSUhOMGNtbHVaeUIxY0N3Z2IzVjBJR2x1
ZENCemRHRjBkWE1zSUc5MWRDQnpkSEpwYm1jZ1kyOWtaU3dnDQpiM1YwSUhOMGNtbHVaeUJ0YzJjcENpQWdJQ0FnSUNBZ2V3b2dJ
Q0FnSUNBZ0lDQWdJQ0IxY0NBOUlHNTFiR3c3Q2lBZ0lDQWdJQ0FnSUNBZ0lITjBZWFIxY3lBOUlEUXdORHNLDQpJQ0FnSUNBZ0lD
QWdJQ0FnWTI5a1pTQTlJQ0poYzNSeVlXeGZjbTkxZEdWZmRXNXJibTkzYmlJN0NpQWdJQ0FnSUNBZ0lDQWdJRzF6WnlBOUlDSlNi
M1JoSUdSdklIQnliM2g1DQpJRUZ6ZEhKaGJFaDFZaUJrWlhOamIyNW9aV05wWkdFdUlqc0tJQ0FnSUNBZ0lDQWdJQ0FnWTI5dWMz
UWdjM1J5YVc1bklIQnlaV1pwZUNBOUlDSXZZWEJwTDJGemRISmhiQzhpDQpPd29nSUNBZ0lDQWdJQ0FnSUNCcFppQW9JWEJoZEdn
dVUzUmhjblJ6VjJsMGFDaHdjbVZtYVhnc0lGTjBjbWx1WjBOdmJYQmhjbWx6YjI0dVQzSmthVzVoYkNrcElISmxkSFZ5DQpiaUJt
WVd4elpUc0tJQ0FnSUNBZ0lDQWdJQ0FnYzNSeWFXNW5JSEpsYzNRZ1BTQndZWFJvTGxOMVluTjBjbWx1Wnlod2NtVm1hWGd1VEdW
dVozUm9LVHNLSUNBZ0lDQWdJQ0FnDQpJQ0FnYVdZZ0tISmxjM1F1VEdWdVozUm9JRDA5SURBZ2ZId2djbVZ6ZEM1SmJtUmxlRTlt
S0NkY1hDY3BJRDQ5SURBZ2ZId2djbVZ6ZEM1SmJtUmxlRTltS0NJdkx5SXNJRk4wDQpjbWx1WjBOdmJYQmhjbWx6YjI0dVQzSmth
VzVoYkNrZ1BqMGdNQ2tLSUNBZ0lDQWdJQ0FnSUNBZ2V3b2dJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ2MzUmhkSFZ6SUQwZ05EQXdPeUJq
DQpiMlJsSUQwZ0ltbHVkbUZzYVdSZmNtVnhkV1Z6ZENJN0lHMXpaeUE5SUNKRFlXMXBibWh2SUdSdklIQnliM2g1SUVGemRISmhi
RWgxWWlCcGJuWmhiR2xrYnk0aU93b2dJQ0FnDQpJQ0FnSUNBZ0lDQWdJQ0FnY21WMGRYSnVJR1poYkhObE93b2dJQ0FnSUNBZ0lD
QWdJQ0I5Q2lBZ0lDQWdJQ0FnSUNBZ0lITjBjbWx1WjF0ZElIQmhjblJ6SUQwZ2NtVnpkQzVUDQpjR3hwZENnbkx5Y3BPd29nSUNB
Z0lDQWdJQ0FnSUNCbWIzSWdLR2x1ZENCcElEMGdNRHNnYVNBOElIQmhjblJ6TGt4bGJtZDBhRHNnYVNzcktRb2dJQ0FnSUNBZ0lD
QWdJQ0I3DQpDaUFnSUNBZ0lDQWdJQ0FnSUNBZ0lDQnBaaUFvY0dGeWRITmJhVjB1VEdWdVozUm9JRDA5SURBZ2ZId2djR0Z5ZEhO
YmFWMGdQVDBnSWk0aUlIeDhJSEJoY25SelcybGRJRDA5DQpJQ0l1TGlJcENpQWdJQ0FnSUNBZ0lDQWdJQ0FnSUNCN0NpQWdJQ0Fn
SUNBZ0lDQWdJQ0FnSUNBZ0lDQWdjM1JoZEhWeklEMGdOREF3T3lCamIyUmxJRDBnSW1sdWRtRnNhV1JmDQpjbVZ4ZFdWemRDSTdJ
RzF6WnlBOUlDSkRZVzFwYm1odklHUnZJSEJ5YjNoNUlFRnpkSEpoYkVoMVlpQnBiblpoYkdsa2J5NGlPd29nSUNBZ0lDQWdJQ0Fn
SUNBZ0lDQWdJQ0FnDQpJSEpsZEhWeWJpQm1ZV3h6WlRzS0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnSUgwS0lDQWdJQ0FnSUNBZ0lDQWdm
UW9nSUNBZ0lDQWdJQ0FnSUNCemRISnBibWNnYUdWaFpDQTlJSEJoDQpjblJ6V3pCZE93b2dJQ0FnSUNBZ0lDQWdJQ0JwWmlBb2FH
VmhaQ0E5UFNBaVlXTmpiM1Z1ZEhNaUtRb2dJQ0FnSUNBZ0lDQWdJQ0I3Q2lBZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0JwDQpaaUFvY0dG
eWRITXVUR1Z1WjNSb0lEMDlJREVwQ2lBZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0I3Q2lBZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ2FX
WWdLRzFsZEdodlpDQTlQU0FpDQpSMFZVSWlCOGZDQnRaWFJvYjJRZ1BUMGdJbEJQVTFRaUtTQjdJSFZ3SUQwZ0lpOWhjR2t2WVdO
amIzVnVkSE1pT3lCeVpYUjFjbTRnZEhKMVpUc2dmUW9nSUNBZ0lDQWdJQ0FnDQpJQ0FnSUNBZ0lDQWdJSE4wWVhSMWN5QTlJRFF3
TlRzZ1kyOWtaU0E5SUNKdFpYUm9iMlJmYm05MFgyRnNiRzkzWldRaU95QnRjMmNnUFNBaVRXVjBiMlJ2SUc1aGJ5QndaWEp0DQph
WFJwWkc4Z1pXMGdMMkZ3YVM5aFkyTnZkVzUwY3k0aU93b2dJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdJSEpsZEhWeWJpQm1ZV3h6
WlRzS0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnDQpJSDBLSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdJR2xtSUNnaFNYTlRaV2R0Wlc1MEtIQmhj
blJ6V3pGZEtTa0tJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ0lIc0tJQ0FnSUNBZ0lDQWdJQ0FnDQpJQ0FnSUNBZ0lDQnpkR0YwZFhNZ1BT
QTBNREE3SUdOdlpHVWdQU0FpYVc1MllXeHBaRjl5WlhGMVpYTjBJanNnYlhObklEMGdJa2xFSUdSbElHTnZiblJoSUdsdWRtRnNh
V1J2DQpMaUk3Q2lBZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ2NtVjBkWEp1SUdaaGJITmxPd29nSUNBZ0lDQWdJQ0FnSUNBZ0lD
QWdmUW9nSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdjM1J5DQphVzVuSUdsa0lEMGdjR0Z5ZEhOYk1WMDdDaUFnSUNBZ0lDQWdJQ0FnSUNB
Z0lDQnBaaUFvY0dGeWRITXVUR1Z1WjNSb0lEMDlJRElwQ2lBZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0I3DQpDaUFnSUNBZ0lDQWdJQ0Fn
SUNBZ0lDQWdJQ0FnYVdZZ0tHMWxkR2h2WkNBOVBTQWlVRUZVUTBnaUlIeDhJRzFsZEdodlpDQTlQU0FpUkVWTVJWUkZJaWtnZXlC
MWNDQTlJQ0l2DQpZWEJwTDJGalkyOTFiblJ6THlJZ0t5QnBaRHNnY21WMGRYSnVJSFJ5ZFdVN0lIMEtJQ0FnSUNBZ0lDQWdJQ0Fn
SUNBZ0lDQWdJQ0J6ZEdGMGRYTWdQU0EwTURVN0lHTnZaR1VnDQpQU0FpYldWMGFHOWtYMjV2ZEY5aGJHeHZkMlZrSWpzZ2JYTm5J
RDBnSWsxbGRHOWtieUJ1WVc4Z2NHVnliV2wwYVdSdklHVnRJQzloY0drdllXTmpiM1Z1ZEhNdk9tbGtMaUk3DQpDaUFnSUNBZ0lD
QWdJQ0FnSUNBZ0lDQWdJQ0FnY21WMGRYSnVJR1poYkhObE93b2dJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ2ZRb2dJQ0FnSUNBZ0lDQWdJ
Q0FnSUNBZ2FXWWdLSEJoDQpjblJ6TGt4bGJtZDBhQ0E5UFNBeklDWW1JQ2h3WVhKMGMxc3lYU0E5UFNBaWRHVnpkQ0lnZkh3Z2NH
RnlkSE5iTWwwZ1BUMGdJbk4xYzNCbGJtUWlLU2tLSUNBZ0lDQWdJQ0FnDQpJQ0FnSUNBZ0lIc0tJQ0FnSUNBZ0lDQWdJQ0FnSUNB
Z0lDQWdJQ0JwWmlBb2JXVjBhRzlrSUQwOUlDSlFUMU5VSWlrZ2V5QjFjQ0E5SUNJdllYQnBMMkZqWTI5MWJuUnpMeUlnDQpLeUJw
WkNBcklDSXZJaUFySUhCaGNuUnpXekpkT3lCeVpYUjFjbTRnZEhKMVpUc2dmUW9nSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnSUhO
MFlYUjFjeUE5SURRd05Uc2dZMjlrDQpaU0E5SUNKdFpYUm9iMlJmYm05MFgyRnNiRzkzWldRaU95QnRjMmNnUFNBaVRXVjBiMlJ2
SUc1aGJ5QndaWEp0YVhScFpHOGdaVzBnTDJGd2FTOWhZMk52ZFc1MGN5ODZhV1F2DQpJaUFySUhCaGNuUnpXekpkSUNzZ0lpNGlP
d29nSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnSUhKbGRIVnliaUJtWVd4elpUc0tJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ0lIMEtJQ0Fn
DQpJQ0FnSUNBZ0lDQWdJQ0FnSUhKbGRIVnliaUJtWVd4elpUc0tJQ0FnSUNBZ0lDQWdJQ0FnZlFvZ0lDQWdJQ0FnSUNBZ0lDQnBa
aUFvYUdWaFpDQTlQU0FpY0hKdmRtbGtaWEp6DQpJaWtLSUNBZ0lDQWdJQ0FnSUNBZ2V3b2dJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ2FX
WWdLSEJoY25SekxreGxibWQwYUNBOVBTQXhLUW9nSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdld29nDQpJQ0FnSUNBZ0lDQWdJQ0FnSUNB
Z0lDQWdJR2xtSUNodFpYUm9iMlFnUFQwZ0lrZEZWQ0lwSUhzZ2RYQWdQU0FpTDJGd2FTOXdjbTkyYVdSbGNuTWlPeUJ5WlhSMWNt
NGdkSEoxDQpaVHNnZlFvZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ0lITjBZWFIxY3lBOUlEUXdOVHNnWTI5a1pTQTlJQ0p0WlhS
b2IyUmZibTkwWDJGc2JHOTNaV1FpT3lCdGMyY2dQU0FpDQpUV1YwYjJSdklHNWhieUJ3WlhKdGFYUnBaRzhnWlcwZ0wyRndhUzl3
Y205MmFXUmxjbk11SWpzS0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ0lDQnlaWFIxY200Z1ptRnNjMlU3DQpDaUFnSUNBZ0lDQWdJ
Q0FnSUNBZ0lDQjlDaUFnSUNBZ0lDQWdJQ0FnSUNBZ0lDQnBaaUFvY0dGeWRITXVUR1Z1WjNSb0lEMDlJRElnSmlZZ1FYSnlZWGt1
U1c1a1pYaFBaaWhRDQpjbTkyYVdSbGNuTXNJSEJoY25Seld6RmRLU0ErUFNBd0tRb2dJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ2V3b2dJ
Q0FnSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdJR2xtSUNodFpYUm9iMlFnDQpQVDBnSWxCQlZFTklJaWtnZXlCMWNDQTlJQ0l2WVhCcEwz
QnliM1pwWkdWeWN5OGlJQ3NnY0dGeWRITmJNVjA3SUhKbGRIVnliaUIwY25WbE95QjlDaUFnSUNBZ0lDQWdJQ0FnDQpJQ0FnSUNB
Z0lDQWdjM1JoZEhWeklEMGdOREExT3lCamIyUmxJRDBnSW0xbGRHaHZaRjl1YjNSZllXeHNiM2RsWkNJN0lHMXpaeUE5SUNKTlpY
UnZaRzhnYm1GdklIQmxjbTFwDQpkR2xrYnlCbGJTQXZZWEJwTDNCeWIzWnBaR1Z5Y3k4NmNISnZkbWxrWlhJdUlqc0tJQ0FnSUNB
Z0lDQWdJQ0FnSUNBZ0lDQWdJQ0J5WlhSMWNtNGdabUZzYzJVN0NpQWdJQ0FnDQpJQ0FnSUNBZ0lDQWdJQ0I5Q2lBZ0lDQWdJQ0Fn
SUNBZ0lDQWdJQ0J5WlhSMWNtNGdabUZzYzJVN0NpQWdJQ0FnSUNBZ0lDQWdJSDBLSUNBZ0lDQWdJQ0FnSUNBZ2FXWWdLR2hsDQpZ
V1FnUFQwZ0lteHZaMmx1SWlBbUppQndZWEowY3k1TVpXNW5kR2dnUFQwZ015QW1KaUJ3WVhKMGMxc3hYU0E5UFNBaWIzQmxibU52
WkdVaUtRb2dJQ0FnSUNBZ0lDQWdJQ0I3DQpDaUFnSUNBZ0lDQWdJQ0FnSUNBZ0lDQnpkSEpwYm1jZ1lXTjBhVzl1SUQwZ2NHRnlk
SE5iTWwwN0NpQWdJQ0FnSUNBZ0lDQWdJQ0FnSUNCcFppQW9ZV04wYVc5dUlEMDlJQ0p6DQpkR0Z5ZENJcElIc2dhV1lnS0cxbGRH
aHZaQ0E5UFNBaVVFOVRWQ0lwSUhzZ2RYQWdQU0FpTDJGd2FTOXNiMmRwYmk5dmNHVnVZMjlrWlM5emRHRnlkQ0k3SUhKbGRIVnli
aUIwDQpjblZsT3lCOUlIMEtJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ0lHVnNjMlVnYVdZZ0tHRmpkR2x2YmlBOVBTQWljM1JoZEdVaUtT
QjdJR2xtSUNodFpYUm9iMlFnUFQwZ0lrZEZWQ0lwDQpJSHNnZFhBZ1BTQWlMMkZ3YVM5c2IyZHBiaTl2Y0dWdVkyOWtaUzl6ZEdG
MFpTSTdJSEpsZEhWeWJpQjBjblZsT3lCOUlIMEtJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ0lHVnNjMlVnDQphV1lnS0dGamRHbHZiaUE5
UFNBaVkyRnVZMlZzSWlrZ2V5QnBaaUFvYldWMGFHOWtJRDA5SUNKUVQxTlVJaWtnZXlCMWNDQTlJQ0l2WVhCcEwyeHZaMmx1TDI5
d1pXNWpiMlJsDQpMMk5oYm1ObGJDSTdJSEpsZEhWeWJpQjBjblZsT3lCOUlIMEtJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ0lHVnNjMlVn
Y21WMGRYSnVJR1poYkhObE93b2dJQ0FnSUNBZ0lDQWdJQ0FnDQpJQ0FnYzNSaGRIVnpJRDBnTkRBMU95QmpiMlJsSUQwZ0ltMWxk
R2h2WkY5dWIzUmZZV3hzYjNkbFpDSTdJRzF6WnlBOUlDSk5aWFJ2Wkc4Z2JtRnZJSEJsY20xcGRHbGtieUJ1DQpieUJzYjJkcGJp
QlBjR1Z1UTI5a1pTNGlPd29nSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdjbVYwZFhKdUlHWmhiSE5sT3dvZ0lDQWdJQ0FnSUNBZ0lDQjlD
aUFnSUNBZ0lDQWdJQ0FnDQpJSEpsZEhWeWJpQm1ZV3h6WlRzS0lDQWdJQ0FnSUNCOUNnb2dJQ0FnSUNBZ0lITjBZWFJwWXlCaWIy
OXNJRWx6U25OdmJrOWlhbVZqZENoaWVYUmxXMTBnY21GM0tRb2dJQ0FnDQpJQ0FnSUhzS0lDQWdJQ0FnSUNBZ0lDQWdkSEo1Q2lB
Z0lDQWdJQ0FnSUNBZ0lIc0tJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ0lITjBjbWx1WnlCMFpYaDBJRDBnUlc1amIyUnBibWN1DQpWVlJH
T0M1SFpYUlRkSEpwYm1jb2NtRjNLVHNLSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdJRXBoZG1GVFkzSnBjSFJUWlhKcFlXeHBlbVZ5SUhO
bGNpQTlJRzVsZHlCS1lYWmhVMk55DQphWEIwVTJWeWFXRnNhWHBsY2lncE93b2dJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ2MyVnlMazFo
ZUVwemIyNU1aVzVuZEdnZ1BTQk5ZWGhDYjJSNU93b2dJQ0FnSUNBZ0lDQWdJQ0FnDQpJQ0FnYjJKcVpXTjBJRzlpYWlBOUlITmxj
aTVFWlhObGNtbGhiR2w2WlU5aWFtVmpkQ2gwWlhoMEtUc0tJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ0lISmxkSFZ5YmlCdlltb2dhWE1n
DQpSR2xqZEdsdmJtRnllVHh6ZEhKcGJtY3NJRzlpYW1WamRENDdDaUFnSUNBZ0lDQWdJQ0FnSUgwS0lDQWdJQ0FnSUNBZ0lDQWdZ
MkYwWTJnS0lDQWdJQ0FnSUNBZ0lDQWdld29nDQpJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ2NtVjBkWEp1SUdaaGJITmxPd29nSUNBZ0lD
QWdJQ0FnSUNCOUNpQWdJQ0FnSUNBZ2ZRb0tJQ0FnSUNBZ0lDQnpkR0YwYVdNZ2MzUnlhVzVuDQpJRVZ5Y205eVNuTnZiaWh6ZEhK
cGJtY2diV1Z6YzJGblpTd2djM1J5YVc1bklHTnZaR1VwQ2lBZ0lDQWdJQ0FnZXdvZ0lDQWdJQ0FnSUNBZ0lDQktZWFpoVTJOeWFY
QjBVMlZ5DQphV0ZzYVhwbGNpQnpaWElnUFNCdVpYY2dTbUYyWVZOamNtbHdkRk5sY21saGJHbDZaWElvS1RzS0lDQWdJQ0FnSUNB
Z0lDQWdSR2xqZEdsdmJtRnllVHh6ZEhKcGJtY3NJRzlpDQphbVZqZEQ0Z2IySnFJRDBnYm1WM0lFUnBZM1JwYjI1aGNuazhjM1J5
YVc1bkxDQnZZbXBsWTNRK0tDazdDaUFnSUNBZ0lDQWdJQ0FnSUc5aWFsc2liMnNpWFNBOUlHWmhiSE5sDQpPd29nSUNBZ0lDQWdJ
Q0FnSUNCdlltcGJJbVZ5Y205eUlsMGdQU0J0WlhOellXZGxPd29nSUNBZ0lDQWdJQ0FnSUNCdlltcGJJbU52WkdVaVhTQTlJR052
WkdVN0NpQWdJQ0FnDQpJQ0FnSUNBZ0lISmxkSFZ5YmlCelpYSXVVMlZ5YVdGc2FYcGxLRzlpYWlrN0NpQWdJQ0FnSUNBZ2ZRb0tJ
Q0FnSUNBZ0lDQnpkR0YwYVdNZ2RtOXBaQ0JCY0hCbGJtUkRiM0p6DQpLRk4wY21sdVowSjFhV3hrWlhJZ2MySXNJSE4wY21sdVp5
QnZjbWxuYVc0cENpQWdJQ0FnSUNBZ2V3b2dJQ0FnSUNBZ0lDQWdJQ0JwWmlBb0lYTjBjbWx1Wnk1SmMwNTFiR3hQDQpja1Z0Y0hS
NUtHOXlhV2RwYmlrcENpQWdJQ0FnSUNBZ0lDQWdJSHNLSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdJSE5pTGtGd2NHVnVaQ2dpUVdOalpY
TnpMVU52Ym5SeWIyd3RRV3hzDQpiM2N0VDNKcFoybHVPaUFpS1M1QmNIQmxibVFvYjNKcFoybHVLUzVCY0hCbGJtUW9JbHh5WEc0
aUtUc0tJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ0lITmlMa0Z3Y0dWdVpDZ2lWbUZ5DQplVG9nVDNKcFoybHVYSEpjYmlJcE93b2dJQ0Fn
SUNBZ0lDQWdJQ0I5Q2lBZ0lDQWdJQ0FnSUNBZ0lITmlMa0Z3Y0dWdVpDZ2lRV05qWlhOekxVTnZiblJ5YjJ3dFFXeHNiM2N0DQpU
V1YwYUc5a2N6b2dSMFZVTENCUVQxTlVMQ0JRUVZSRFNDd2dSRVZNUlZSRkxDQlBVRlJKVDA1VFhISmNiaUlwT3dvZ0lDQWdJQ0Fn
SUNBZ0lDQnpZaTVCY0hCbGJtUW9Ja0ZqDQpZMlZ6Y3kxRGIyNTBjbTlzTFVGc2JHOTNMVWhsWVdSbGNuTTZJRU52Ym5SbGJuUXRW
SGx3WlN3Z1dDMVBjR1Z1VG1WNGRYTXNJRmd0UzI5eVpTd2dXQzFMYjNKbExWUnZhMlZ1DQpYSEpjYmlJcE93b2dJQ0FnSUNBZ0lD
QWdJQ0J6WWk1QmNIQmxibVFvSWtGalkyVnpjeTFEYjI1MGNtOXNMVVY0Y0c5elpTMUlaV0ZrWlhKek9pQllMVXR2Y21VdFFYTjBj
bUZzDQpMVkJ5YjNoNVhISmNiaUlwT3dvZ0lDQWdJQ0FnSUNBZ0lDQnpZaTVCY0hCbGJtUW9JbGd0UzI5eVpTMUJjM1J5WVd3dFVI
SnZlSGs2SUd4dlkyRnNYSEpjYmlJcE93b2dJQ0FnDQpJQ0FnSUgwS0NpQWdJQ0FnSUNBZ2MzUmhkR2xqSUhadmFXUWdVMlZ1WkVw
emIyNG9UbVYwZDI5eWExTjBjbVZoYlNCdWN5d2dhVzUwSUhOMFlYUjFjeXdnYzNSeWFXNW5JR3B6DQpiMjRzSUhOMGNtbHVaeUJ2
Y21sbmFXNHBDaUFnSUNBZ0lDQWdld29nSUNBZ0lDQWdJQ0FnSUNCaWVYUmxXMTBnWW05a2VTQTlJRVZ1WTI5a2FXNW5MbFZVUmpn
dVIyVjBRbmwwDQpaWE1vYW5OdmJpazdDaUFnSUNBZ0lDQWdJQ0FnSUZOMGNtbHVaMEoxYVd4a1pYSWdjMklnUFNCdVpYY2dVM1J5
YVc1blFuVnBiR1JsY2lncE93b2dJQ0FnSUNBZ0lDQWdJQ0J6DQpZaTVCY0hCbGJtUW9Ja2hVVkZBdk1TNHhJQ0lwTGtGd2NHVnVa
Q2h6ZEdGMGRYTXVWRzlUZEhKcGJtY29RM1ZzZEhWeVpVbHVabTh1U1c1MllYSnBZVzUwUTNWc2RIVnlaU2twDQpMa0Z3Y0dWdVpD
Z25JQ2NwTGtGd2NHVnVaQ2hTWldGemIyNG9jM1JoZEhWektTa3VRWEJ3Wlc1a0tDSmNjbHh1SWlrN0NpQWdJQ0FnSUNBZ0lDQWdJ
SE5pTGtGd2NHVnVaQ2dpDQpRMjl1ZEdWdWRDMVVlWEJsT2lCaGNIQnNhV05oZEdsdmJpOXFjMjl1T3lCamFHRnljMlYwUFhWMFpp
MDRYSEpjYmlJcE93b2dJQ0FnSUNBZ0lDQWdJQ0JCY0hCbGJtUkRiM0p6DQpLSE5pTENCdmNtbG5hVzRwT3dvZ0lDQWdJQ0FnSUNB
Z0lDQnpZaTVCY0hCbGJtUW9Ja05oWTJobExVTnZiblJ5YjJ3NklHNXZMWE4wYjNKbFhISmNiaUlwT3dvZ0lDQWdJQ0FnDQpJQ0Fn
SUNCellpNUJjSEJsYm1Rb0lrTnZiblJsYm5RdFRHVnVaM1JvT2lBaUtTNUJjSEJsYm1Rb1ltOWtlUzVNWlc1bmRHZ3VWRzlUZEhK
cGJtY29RM1ZzZEhWeVpVbHVabTh1DQpTVzUyWVhKcFlXNTBRM1ZzZEhWeVpTa3BMa0Z3Y0dWdVpDZ2lYSEpjYmlJcE93b2dJQ0Fn
SUNBZ0lDQWdJQ0J6WWk1QmNIQmxibVFvSWtOdmJtNWxZM1JwYjI0NklHTnNiM05sDQpYSEpjYmx4eVhHNGlLVHNLSUNBZ0lDQWdJ
Q0FnSUNBZ1lubDBaVnRkSUdobFlXUWdQU0JGYm1OdlpHbHVaeTVCVTBOSlNTNUhaWFJDZVhSbGN5aHpZaTVVYjFOMGNtbHVaeWdw
DQpLVHNLSUNBZ0lDQWdJQ0FnSUNBZ2RISjVDaUFnSUNBZ0lDQWdJQ0FnSUhzS0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnSUc1ekxsZHlh
WFJsS0dobFlXUXNJREFzSUdobFlXUXVUR1Z1DQpaM1JvS1RzS0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnSUdsbUlDaGliMlI1TGt4bGJt
ZDBhQ0ErSURBcElHNXpMbGR5YVhSbEtHSnZaSGtzSURBc0lHSnZaSGt1VEdWdVozUm9LVHNLDQpJQ0FnSUNBZ0lDQWdJQ0FnSUNB
Z0lHNXpMa1pzZFhOb0tDazdDaUFnSUNBZ0lDQWdJQ0FnSUgwS0lDQWdJQ0FnSUNBZ0lDQWdZMkYwWTJnZ2V5QjlDaUFnSUNBZ0lD
QWdmUW9LDQpJQ0FnSUNBZ0lDQnpkR0YwYVdNZ2RtOXBaQ0JUWlc1a1VISmxabXhwWjJoMEtFNWxkSGR2Y210VGRISmxZVzBnYm5N
c0lITjBjbWx1WnlCdmNtbG5hVzRwQ2lBZ0lDQWdJQ0FnDQpld29nSUNBZ0lDQWdJQ0FnSUNCVGRISnBibWRDZFdsc1pHVnlJSE5p
SUQwZ2JtVjNJRk4wY21sdVowSjFhV3hrWlhJb0tUc0tJQ0FnSUNBZ0lDQWdJQ0FnYzJJdVFYQndaVzVrDQpLQ0pJVkZSUUx6RXVN
U0F5TURRZ1RtOGdRMjl1ZEdWdWRGeHlYRzRpS1RzS0lDQWdJQ0FnSUNBZ0lDQWdRWEJ3Wlc1a1EyOXljeWh6WWl3Z2IzSnBaMmx1
S1RzS0lDQWdJQ0FnDQpJQ0FnSUNBZ2MySXVRWEJ3Wlc1a0tDSkJZMk5sYzNNdFEyOXVkSEp2YkMxTllYZ3RRV2RsT2lBMk1EQmNj
bHh1SWlrN0NpQWdJQ0FnSUNBZ0lDQWdJSE5pTGtGd2NHVnVaQ2dpDQpRMkZqYUdVdFEyOXVkSEp2YkRvZ2JtOHRjM1J2Y21WY2Ns
eHVJaWs3Q2lBZ0lDQWdJQ0FnSUNBZ0lITmlMa0Z3Y0dWdVpDZ2lRMjl1Ym1WamRHbHZiam9nWTJ4dmMyVmNjbHh1DQpYSEpjYmlJ
cE93b2dJQ0FnSUNBZ0lDQWdJQ0JpZVhSbFcxMGdhR1ZoWkNBOUlFVnVZMjlrYVc1bkxrRlRRMGxKTGtkbGRFSjVkR1Z6S0hOaUxs
UnZVM1J5YVc1bktDa3BPd29nDQpJQ0FnSUNBZ0lDQWdJQ0IwY25rZ2V5QnVjeTVYY21sMFpTaG9aV0ZrTENBd0xDQm9aV0ZrTGt4
bGJtZDBhQ2s3SUc1ekxrWnNkWE5vS0NrN0lIMGdZMkYwWTJnZ2V5QjlDaUFnDQpJQ0FnSUNBZ2ZRb0tJQ0FnSUNBZ0lDQnpkR0Yw
YVdNZ2MzUnlhVzVuSUZKbFlYTnZiaWhwYm5RZ2MzUmhkSFZ6S1FvZ0lDQWdJQ0FnSUhzS0lDQWdJQ0FnSUNBZ0lDQWdjM2RwDQpk
R05vSUNoemRHRjBkWE1wQ2lBZ0lDQWdJQ0FnSUNBZ0lIc0tJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ0lHTmhjMlVnTWpBd09pQnlaWFIx
Y200Z0lrOUxJanNLSUNBZ0lDQWdJQ0FnDQpJQ0FnSUNBZ0lHTmhjMlVnTWpBeE9pQnlaWFIxY200Z0lrTnlaV0YwWldRaU93b2dJ
Q0FnSUNBZ0lDQWdJQ0FnSUNBZ1kyRnpaU0F5TURJNklISmxkSFZ5YmlBaVFXTmpaWEIwDQpaV1FpT3dvZ0lDQWdJQ0FnSUNBZ0lD
QWdJQ0FnWTJGelpTQXlNRFE2SUhKbGRIVnliaUFpVG04Z1EyOXVkR1Z1ZENJN0NpQWdJQ0FnSUNBZ0lDQWdJQ0FnSUNCallYTmxJ
RE13DQpORG9nY21WMGRYSnVJQ0pPYjNRZ1RXOWthV1pwWldRaU93b2dJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ1kyRnpaU0EwTURBNklI
SmxkSFZ5YmlBaVFtRmtJRkpsY1hWbGMzUWlPd29nDQpJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ1kyRnpaU0EwTURFNklISmxkSFZ5YmlB
aVZXNWhkWFJvYjNKcGVtVmtJanNLSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdJR05oYzJVZ05EQXpPaUJ5DQpaWFIxY200Z0lrWnZjbUpw
WkdSbGJpSTdDaUFnSUNBZ0lDQWdJQ0FnSUNBZ0lDQmpZWE5sSURRd05Eb2djbVYwZFhKdUlDSk9iM1FnUm05MWJtUWlPd29nSUNB
Z0lDQWdJQ0FnDQpJQ0FnSUNBZ1kyRnpaU0EwTURVNklISmxkSFZ5YmlBaVRXVjBhRzlrSUU1dmRDQkJiR3h2ZDJWa0lqc0tJQ0Fn
SUNBZ0lDQWdJQ0FnSUNBZ0lHTmhjMlVnTkRBNU9pQnlaWFIxDQpjbTRnSWtOdmJtWnNhV04wSWpzS0lDQWdJQ0FnSUNBZ0lDQWdJ
Q0FnSUdOaGMyVWdOREV6T2lCeVpYUjFjbTRnSWxCaGVXeHZZV1FnVkc5dklFeGhjbWRsSWpzS0lDQWdJQ0FnDQpJQ0FnSUNBZ0lD
QWdJR05oYzJVZ05ESXlPaUJ5WlhSMWNtNGdJbFZ1Y0hKdlkyVnpjMkZpYkdVZ1JXNTBhWFI1SWpzS0lDQWdJQ0FnSUNBZ0lDQWdJ
Q0FnSUdOaGMyVWdOREk1DQpPaUJ5WlhSMWNtNGdJbFJ2YnlCTllXNTVJRkpsY1hWbGMzUnpJanNLSUNBZ0lDQWdJQ0FnSUNBZ0lD
QWdJR05oYzJVZ05UQXdPaUJ5WlhSMWNtNGdJa2x1ZEdWeWJtRnNJRk5sDQpjblpsY2lCRmNuSnZjaUk3Q2lBZ0lDQWdJQ0FnSUNB
Z0lDQWdJQ0JqWVhObElEVXdNam9nY21WMGRYSnVJQ0pDWVdRZ1IyRjBaWGRoZVNJN0NpQWdJQ0FnSUNBZ0lDQWdJQ0FnDQpJQ0Jq
WVhObElEVXdNem9nY21WMGRYSnVJQ0pUWlhKMmFXTmxJRlZ1WVhaaGFXeGhZbXhsSWpzS0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnSUdO
aGMyVWdOVEEwT2lCeVpYUjFjbTRnDQpJa2RoZEdWM1lYa2dWR2x0Wlc5MWRDSTdDaUFnSUNBZ0lDQWdJQ0FnSUNBZ0lDQmtaV1po
ZFd4ME9pQnlaWFIxY200Z0lsTjBZWFIxY3lJN0NpQWdJQ0FnSUNBZ0lDQWdJSDBLDQpJQ0FnSUNBZ0lDQjlDZ29nSUNBZ0lDQWdJ
SE4wWVhScFl5QjJiMmxrSUVadmNuZGhjbVFvVG1WMGQyOXlhMU4wY21WaGJTQmpiR2xsYm5SVGRISmxZVzBzSUhOMGNtbHVaeUJ0
DQpaWFJvYjJRc0lITjBjbWx1WnlCMWNITjBjbVZoYlZCaGRHZ3NJR0o1ZEdWYlhTQmliMlI1TENCemRISnBibWNnYjNKcFoybHVL
UW9nSUNBZ0lDQWdJSHNLSUNBZ0lDQWdJQ0FnDQpJQ0FnYzNSeWFXNW5JR0ZrYldsdVZHOXJaVzRnUFNCRmJuWnBjbTl1YldWdWRD
NUhaWFJGYm5acGNtOXViV1Z1ZEZaaGNtbGhZbXhsS0NKQlUxUlNRVXhmUVVSTlNVNWZWRTlMDQpSVTRpS1RzS0lDQWdJQ0FnSUNB
Z0lDQWdhVzUwSUhScGJXVnZkWFJOY3lBOUlIVndjM1J5WldGdFVHRjBhQzVUZEdGeWRITlhhWFJvS0NJdllYQnBMMnh2WjJsdUwy
OXdaVzVqDQpiMlJsTHlJc0lGTjBjbWx1WjBOdmJYQmhjbWx6YjI0dVQzSmthVzVoYkNrZ1B5Qk1iMmRwYmxScGJXVnZkWFJOY3lB
NklGQnliM2g1VkdsdFpXOTFkRTF6T3dvZ0lDQWdJQ0FnDQpJQ0FnSUNCVVkzQkRiR2xsYm5RZ2RYQWdQU0J1WlhjZ1ZHTndRMnhw
Wlc1MEtDazdDaUFnSUNBZ0lDQWdJQ0FnSUhSeWVRb2dJQ0FnSUNBZ0lDQWdJQ0I3Q2lBZ0lDQWdJQ0FnDQpJQ0FnSUNBZ0lDQkpR
WE41Ym1OU1pYTjFiSFFnWVhJZ1BTQjFjQzVDWldkcGJrTnZibTVsWTNRb0lqRXlOeTR3TGpBdU1TSXNJSFZ3YzNSeVpXRnRVRzl5
ZEN3Z2JuVnNiQ3dnDQpiblZzYkNrN0NpQWdJQ0FnSUNBZ0lDQWdJQ0FnSUNCcFppQW9JV0Z5TGtGemVXNWpWMkZwZEVoaGJtUnNa
UzVYWVdsMFQyNWxLRE13TURBc0lHWmhiSE5sS1NrS0lDQWdJQ0FnDQpJQ0FnSUNBZ0lDQWdJSHNLSUNBZ0lDQWdJQ0FnSUNBZ0lD
QWdJQ0FnSUNCVFpXNWtTbk52YmloamJHbGxiblJUZEhKbFlXMHNJRFV3TXl3Z1JYSnliM0pLYzI5dUtDSkJjM1J5DQpZV3hJZFdJ
Z2IyWm1iR2x1WlNCdmRTQnBibUZqWlhOemFYWmxiQ0JsYlNBeE1qY3VNQzR3TGpFNklpQXJJSFZ3YzNSeVpXRnRVRzl5ZENBcklD
SXVJaXdnSW1GemRISmhiRjl2DQpabVpzYVc1bElpa3NJRzl5YVdkcGJpazdDaUFnSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnY21W
MGRYSnVPd29nSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdmUW9nSUNBZ0lDQWdJQ0FnDQpJQ0FnSUNBZ2RISjVJSHNnZFhBdVJXNWtRMjl1
Ym1WamRDaGhjaWs3SUgwS0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnSUdOaGRHTm9JQ2hGZUdObGNIUnBiMjRnWlhncENpQWdJQ0FnDQpJ
Q0FnSUNBZ0lDQWdJQ0I3Q2lBZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ1UyVnVaRXB6YjI0b1kyeHBaVzUwVTNSeVpXRnRMQ0Ex
TURNc0lFVnljbTl5U25OdmJpZ2lRWE4wDQpjbUZzU0hWaUlHOW1abXhwYm1VZ2IzVWdhVzVoWTJWemMybDJaV3dnWlcwZ01USTNM
akF1TUM0eE9pSWdLeUIxY0hOMGNtVmhiVkJ2Y25RZ0t5QWlMaUFpSUNzZ1pYZ3VUV1Z6DQpjMkZuWlN3Z0ltRnpkSEpoYkY5dlpt
WnNhVzVsSWlrc0lHOXlhV2RwYmlrN0NpQWdJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdjbVYwZFhKdU93b2dJQ0FnSUNBZ0lDQWdJ
Q0FnDQpJQ0FnZlFvZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnZFhBdVVtVmpaV2wyWlZScGJXVnZkWFFnUFNCMGFXMWxiM1YwVFhNN0Np
QWdJQ0FnSUNBZ0lDQWdJQ0FnSUNCMWNDNVRaVzVrDQpWR2x0Wlc5MWRDQTlJSFJwYldWdmRYUk5jenNLSUNBZ0lDQWdJQ0FnSUNB
Z0lDQWdJRTVsZEhkdmNtdFRkSEpsWVcwZ2RYTWdQU0IxY0M1SFpYUlRkSEpsWVcwb0tUc0tDaUFnDQpJQ0FnSUNBZ0lDQWdJQ0Fn
SUNCVGRISnBibWRDZFdsc1pHVnlJSEpsY1NBOUlHNWxkeUJUZEhKcGJtZENkV2xzWkdWeUtDazdDaUFnSUNBZ0lDQWdJQ0FnSUNB
Z0lDQnlaWEV1DQpRWEJ3Wlc1a0tHMWxkR2h2WkNrdVFYQndaVzVrS0NjZ0p5a3VRWEJ3Wlc1a0tIVndjM1J5WldGdFVHRjBhQ2t1
UVhCd1pXNWtLQ0lnU0ZSVVVDOHhMakZjY2x4dUlpazdDaUFnDQpJQ0FnSUNBZ0lDQWdJQ0FnSUNCeVpYRXVRWEJ3Wlc1a0tDSkli
M04wT2lBeE1qY3VNQzR3TGpFNklpa3VRWEJ3Wlc1a0tIVndjM1J5WldGdFVHOXlkQzVVYjFOMGNtbHVaeWhEDQpkV3gwZFhKbFNX
NW1ieTVKYm5aaGNtbGhiblJEZFd4MGRYSmxLU2t1UVhCd1pXNWtLQ0pjY2x4dUlpazdDaUFnSUNBZ0lDQWdJQ0FnSUNBZ0lDQnla
WEV1UVhCd1pXNWtLQ0pCDQpZMk5sY0hRNklHRndjR3hwWTJGMGFXOXVMMnB6YjI1Y2NseHVJaWs3Q2lBZ0lDQWdJQ0FnSUNBZ0lD
QWdJQ0J5WlhFdVFYQndaVzVrS0NKUGNtbG5hVzQ2SUdoMGRIQTZMeTh4DQpNamN1TUM0d0xqRTZJaWt1UVhCd1pXNWtLSFZ3YzNS
eVpXRnRVRzl5ZEM1VWIxTjBjbWx1WnloRGRXeDBkWEpsU1c1bWJ5NUpiblpoY21saGJuUkRkV3gwZFhKbEtTa3VRWEJ3DQpaVzVr
S0NKY2NseHVJaWs3Q2lBZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0J5WlhFdVFYQndaVzVrS0NKVmMyVnlMVUZuWlc1ME9pQkxiM0psTFVG
emRISmhiRXh2WTJGc1VISnZlSGt2DQpNVnh5WEc0aUtUc0tJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ0lISmxjUzVCY0hCbGJtUW9Ja052
Ym01bFkzUnBiMjQ2SUdOc2IzTmxYSEpjYmlJcE93b2dJQ0FnSUNBZ0lDQWdJQ0FnDQpJQ0FnYVdZZ0tDRnpkSEpwYm1jdVNYTk9k
V3hzVDNKRmJYQjBlU2hoWkcxcGJsUnZhMlZ1S1NrZ2NtVnhMa0Z3Y0dWdVpDZ2lRWFYwYUc5eWFYcGhkR2x2YmpvZ1FtVmhjbVZ5
DQpJQ0lwTGtGd2NHVnVaQ2hoWkcxcGJsUnZhMlZ1S1M1QmNIQmxibVFvSWx4eVhHNGlLVHNLSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdJ
R2xtSUNoaWIyUjVJQ0U5SUc1MWJHd3BDaUFnDQpJQ0FnSUNBZ0lDQWdJQ0FnSUNCN0NpQWdJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ0lD
QWdjbVZ4TGtGd2NHVnVaQ2dpUTI5dWRHVnVkQzFVZVhCbE9pQmhjSEJzYVdOaGRHbHZiaTlxDQpjMjl1WEhKY2JpSXBPd29nSUNB
Z0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnSUhKbGNTNUJjSEJsYm1Rb0lrTnZiblJsYm5RdFRHVnVaM1JvT2lBaUtTNUJjSEJsYm1Rb1lt
OWtlUzVNDQpaVzVuZEdndVZHOVRkSEpwYm1jb1EzVnNkSFZ5WlVsdVptOHVTVzUyWVhKcFlXNTBRM1ZzZEhWeVpTa3BMa0Z3Y0dW
dVpDZ2lYSEpjYmlJcE93b2dJQ0FnSUNBZ0lDQWdJQ0FnDQpJQ0FnZlFvZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnY21WeExrRndjR1Z1
WkNnaVhISmNiaUlwT3dvZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnWW5sMFpWdGRJSEpsY1VobFlXUWdQU0JGDQpibU52WkdsdVp5NUJV
ME5KU1M1SFpYUkNlWFJsY3loeVpYRXVWRzlUZEhKcGJtY29LU2s3Q2lBZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0IxY3k1WGNtbDBaU2h5
WlhGSVpXRmtMQ0F3DQpMQ0J5WlhGSVpXRmtMa3hsYm1kMGFDazdDaUFnSUNBZ0lDQWdJQ0FnSUNBZ0lDQnBaaUFvWW05a2VTQWhQ
U0J1ZFd4c0lDWW1JR0p2WkhrdVRHVnVaM1JvSUQ0Z01Da2dkWE11DQpWM0pwZEdVb1ltOWtlU3dnTUN3Z1ltOWtlUzVNWlc1bmRH
Z3BPd29nSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdkWE11Um14MWMyZ29LVHNLQ2lBZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0F2DQpMeUJNWlNC
aElHTmhZbVZqWVd4b2J5QmtZU0J5WlhOd2IzTjBZU0JoZEdVZ1hISmNibHh5WEc0dUNpQWdJQ0FnSUNBZ0lDQWdJQ0FnSUNCTlpX
MXZjbmxUZEhKbFlXMGdjbVZ6DQpjRUoxWmlBOUlHNWxkeUJOWlcxdmNubFRkSEpsWVcwb0tUc0tJQ0FnSUNBZ0lDQWdJQ0FnSUNB
Z0lHSjVkR1ZiWFNCaWRXWWdQU0J1WlhjZ1lubDBaVnN4TmpNNE5GMDdDaUFnDQpJQ0FnSUNBZ0lDQWdJQ0FnSUNCcGJuUWdhR1Zo
WkVWdVpDQTlJQzB4T3dvZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnZDJocGJHVWdLR2hsWVdSRmJtUWdQQ0F3S1FvZ0lDQWdJQ0FnDQpJ
Q0FnSUNBZ0lDQWdld29nSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnSUdsdWRDQnVPd29nSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0Fn
SUhSeWVTQjdJRzRnUFNCMWN5NVNaV0ZrDQpLR0oxWml3Z01Dd2dZblZtTGt4bGJtZDBhQ2s3SUgwS0lDQWdJQ0FnSUNBZ0lDQWdJ
Q0FnSUNBZ0lDQmpZWFJqYUNBb1NVOUZlR05sY0hScGIyNGdaWGdwQ2lBZ0lDQWdJQ0FnDQpJQ0FnSUNBZ0lDQWdJQ0FnZXdvZ0lD
QWdJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0JUWlc1a1NuTnZiaWhqYkdsbGJuUlRkSEpsWVcwc0lEVXdOQ3dnUlhKeWIzSktj
Mjl1DQpLQ0pCYzNSeVlXeElkV0lnYm1GdklISmxjM0J2Ym1SbGRTQmhJSFJsYlhCdklHVnRJREV5Tnk0d0xqQXVNVG9pSUNzZ2RY
QnpkSEpsWVcxUWIzSjBJQ3NnSWk0Z0lpQXJJR1Y0DQpMazFsYzNOaFoyVXNJQ0poYzNSeVlXeGZkR2x0Wlc5MWRDSXBMQ0J2Y21s
bmFXNHBPd29nSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ0lDQnlaWFIxY200N0NpQWdJQ0FnDQpJQ0FnSUNBZ0lDQWdJQ0Fn
SUNBZ2ZRb2dJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdJR2xtSUNodUlEdzlJREFwSUdKeVpXRnJPd29nSUNBZ0lDQWdJQ0FnSUNB
Z0lDQWdJQ0FnDQpJR2xtSUNoeVpYTndRblZtTGt4bGJtZDBhQ0FySUc0Z1BpQTJOVFV6TmlrS0lDQWdJQ0FnSUNBZ0lDQWdJQ0Fn
SUNBZ0lDQjdDaUFnSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnDQpJQ0FnSUZObGJtUktjMjl1S0dOc2FXVnVkRk4wY21WaGJTd2dO
VEF5TENCRmNuSnZja3B6YjI0b0lsSmxjM0J2YzNSaElHbHVkbUZzYVdSaElHUnZJRUZ6ZEhKaGJFaDFZaTRpDQpMQ0FpWVhOMGNt
RnNYMkpoWkY5eVpYTndiMjV6WlNJcExDQnZjbWxuYVc0cE93b2dJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnSUNCeVpYUjFj
bTQ3Q2lBZ0lDQWdJQ0FnDQpJQ0FnSUNBZ0lDQWdJQ0FnZlFvZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ0lISmxjM0JDZFdZdVYz
SnBkR1VvWW5WbUxDQXdMQ0J1S1RzS0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnDQpJQ0FnSUNCb1pXRmtSVzVrSUQwZ1JtbHVaRWhsWVdS
bGNrVnVaQ2h5WlhOd1FuVm1Ma2RsZEVKMVptWmxjaWdwTENBb2FXNTBLWEpsYzNCQ2RXWXVUR1Z1WjNSb0tUc0tJQ0FnDQpJQ0Fn
SUNBZ0lDQWdJQ0FnSUgwS0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnSUdsbUlDaG9aV0ZrUlc1a0lEd2dNQ2tLSUNBZ0lDQWdJQ0FnSUNB
Z0lDQWdJSHNLSUNBZ0lDQWdJQ0FnDQpJQ0FnSUNBZ0lDQWdJQ0JUWlc1a1NuTnZiaWhqYkdsbGJuUlRkSEpsWVcwc0lEVXdNaXdn
UlhKeWIzSktjMjl1S0NKU1pYTndiM04wWVNCcGJuWmhiR2xrWVNCa2J5QkJjM1J5DQpZV3hJZFdJdUlpd2dJbUZ6ZEhKaGJGOWlZ
V1JmY21WemNHOXVjMlVpS1N3Z2IzSnBaMmx1S1RzS0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ0lDQnlaWFIxY200N0NpQWdJQ0Fn
DQpJQ0FnSUNBZ0lDQWdJQ0I5Q2dvZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnWW5sMFpWdGRJSEJoY25ScFlXd2dQU0J5WlhOd1FuVm1M
bFJ2UVhKeVlYa29LVHNLSUNBZ0lDQWdJQ0FnDQpJQ0FnSUNBZ0lITjBjbWx1WnlCeVpYTndTR1ZoWkNBOUlFVnVZMjlrYVc1bkxr
RlRRMGxKTGtkbGRGTjBjbWx1Wnlod1lYSjBhV0ZzTENBd0xDQm9aV0ZrUlc1a0tUc0tJQ0FnDQpJQ0FnSUNBZ0lDQWdJQ0FnSUhO
MGNtbHVaMXRkSUdoc0lEMGdjbVZ6Y0VobFlXUXVVM0JzYVhRb2JtVjNJSE4wY21sdVoxdGRJSHNnSWx4eVhHNGlJSDBzSUZOMGNt
bHVaMU53DQpiR2wwVDNCMGFXOXVjeTVPYjI1bEtUc0tJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ0lHbHVkQ0J6ZEdGMGRYTWdQU0ExTURJ
N0NpQWdJQ0FnSUNBZ0lDQWdJQ0FnSUNCemRISnBibWNnDQpjM1JoZEhWelZHVjRkQ0E5SUNKQ1lXUWdSMkYwWlhkaGVTSTdDaUFn
SUNBZ0lDQWdJQ0FnSUNBZ0lDQnBaaUFvYUd3dVRHVnVaM1JvSUQ0Z01Da0tJQ0FnSUNBZ0lDQWdJQ0FnDQpJQ0FnSUhzS0lDQWdJ
Q0FnSUNBZ0lDQWdJQ0FnSUNBZ0lDQnpkSEpwYm1kYlhTQnpiQ0E5SUdoc1d6QmRMbE53YkdsMEtDY2dKeWs3Q2lBZ0lDQWdJQ0Fn
SUNBZ0lDQWdJQ0FnDQpJQ0FnYVdZZ0tITnNMa3hsYm1kMGFDQStQU0F5S1NCcGJuUXVWSEo1VUdGeWMyVW9jMnhiTVYwc0lFNTFi
V0psY2xOMGVXeGxjeTVPYjI1bExDQkRkV3gwZFhKbFNXNW1ieTVKDQpiblpoY21saGJuUkRkV3gwZFhKbExDQnZkWFFnYzNSaGRI
VnpLVHNLSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnSUNCcFppQW9jMnd1VEdWdVozUm9JRDQ5SURNcElITjBZWFIxDQpjMVJsZUhR
Z1BTQnpkSEpwYm1jdVNtOXBiaWdpSUNJc0lITnNMQ0F5TENCemJDNU1aVzVuZEdnZ0xTQXlLVHNLSUNBZ0lDQWdJQ0FnSUNBZ0lD
QWdJSDBLSUNBZ0lDQWdJQ0FnDQpJQ0FnSUNBZ0lITjBjbWx1WnlCamRIbHdaU0E5SUNKaGNIQnNhV05oZEdsdmJpOXFjMjl1T3lC
amFHRnljMlYwUFhWMFppMDRJanNLSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdJR3h2DQpibWNnY21WemNFTnZiblJsYm5STVpXNW5kR2dn
UFNBdE1Uc0tJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ0lHSnZiMndnWTJoMWJtdGxaQ0E5SUdaaGJITmxPd29nSUNBZ0lDQWdJQ0FnDQpJ
Q0FnSUNBZ1ptOXlJQ2hwYm5RZ2FTQTlJREU3SUdrZ1BDQm9iQzVNWlc1bmRHZzdJR2tyS3lrS0lDQWdJQ0FnSUNBZ0lDQWdJQ0Fn
SUhzS0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnDQpJQ0FnSUNCcGJuUWdZeUE5SUdoc1cybGRMa2x1WkdWNFQyWW9Kem9uS1RzS0lDQWdJ
Q0FnSUNBZ0lDQWdJQ0FnSUNBZ0lDQnBaaUFvWXlBOFBTQXdLU0JqYjI1MGFXNTFaVHNLDQpJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ0lD
QWdJQ0J6ZEhKcGJtY2dhRzRnUFNCb2JGdHBYUzVUZFdKemRISnBibWNvTUN3Z1l5a3VWSEpwYlNncExsUnZURzkzWlhKSmJuWmhj
bWxoDQpiblFvS1RzS0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ0lDQnpkSEpwYm1jZ2FIWWdQU0JvYkZ0cFhTNVRkV0p6ZEhKcGJt
Y29ZeUFySURFcExsUnlhVzBvS1RzS0lDQWdJQ0FnDQpJQ0FnSUNBZ0lDQWdJQ0FnSUNCcFppQW9hRzRnUFQwZ0ltTnZiblJsYm5R
dGRIbHdaU0lnSmlZZ2FIWXVUR1Z1WjNSb0lENGdNQ2tLSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnDQpJQ0I3Q2lBZ0lDQWdJQ0Fn
SUNBZ0lDQWdJQ0FnSUNBZ0lDQWdJR04wZVhCbElEMGdhSFl1Vkc5TWIzZGxja2x1ZG1GeWFXRnVkQ2dwTGxOMFlYSjBjMWRwZEdn
b0ltRndjR3hwDQpZMkYwYVc5dUwycHpiMjRpS1NBL0lHaDJJRG9nSW1Gd2NHeHBZMkYwYVc5dUwycHpiMjQ3SUdOb1lYSnpaWFE5
ZFhSbUxUZ2lPd29nSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnDQpJSDBLSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnSUNCbGJITmxJ
R2xtSUNob2JpQTlQU0FpWTI5dWRHVnVkQzFzWlc1bmRHZ2lLUW9nSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnDQpJSHNLSUNBZ0lD
QWdJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdiRzl1WnlCd1lYSnpaV1E3Q2lBZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdJ
R2xtSUNoc2IyNW5MbFJ5DQplVkJoY25ObEtHaDJMQ0JPZFcxaVpYSlRkSGxzWlhNdVRtOXVaU3dnUTNWc2RIVnlaVWx1Wm04dVNX
NTJZWEpwWVc1MFEzVnNkSFZ5WlN3Z2IzVjBJSEJoY25ObFpDa2dKaVlnDQpjR0Z5YzJWa0lENDlJREFwSUhKbGMzQkRiMjUwWlc1
MFRHVnVaM1JvSUQwZ2NHRnljMlZrT3dvZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ0lIMEtJQ0FnSUNBZ0lDQWdJQ0FnDQpJQ0Fn
SUNBZ0lDQmxiSE5sSUdsbUlDaG9iaUE5UFNBaWRISmhibk5tWlhJdFpXNWpiMlJwYm1jaUlDWW1JR2gyTGxSdlRHOTNaWEpKYm5a
aGNtbGhiblFvS1M1SmJtUmxlRTltDQpLQ0pqYUhWdWEyVmtJaXdnVTNSeWFXNW5RMjl0Y0dGeWFYTnZiaTVQY21ScGJtRnNLU0Er
UFNBd0tRb2dJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdJSHNLSUNBZ0lDQWdJQ0FnDQpJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ1kyaDFi
bXRsWkNBOUlIUnlkV1U3Q2lBZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ2ZRb2dJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ2ZRb2dJQ0Fn
DQpJQ0FnSUNBZ0lDQWdJQ0FnYVdZZ0tITjBZWFIxY3lBOVBTQXlNRFFnZkh3Z2MzUmhkSFZ6SUQwOUlETXdOQ2tnY21WemNFTnZi
blJsYm5STVpXNW5kR2dnUFNBd093b2dJQ0FnDQpJQ0FnSUNBZ0lDQWdJQ0FnYVdZZ0tISmxjM0JEYjI1MFpXNTBUR1Z1WjNSb0lE
NGdUV0Y0VW1WemNHOXVjMlVwQ2lBZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0I3Q2lBZ0lDQWdJQ0FnDQpJQ0FnSUNBZ0lDQWdJQ0FnVTJW
dVpFcHpiMjRvWTJ4cFpXNTBVM1J5WldGdExDQTFNRElzSUVWeWNtOXlTbk52YmlnaVVtVnpjRzl6ZEdFZ1pHOGdRWE4wY21Gc1NI
VmlJR2R5DQpZVzVrWlNCa1pXMWhhWE11SWl3Z0ltRnpkSEpoYkY5eVpYTndiMjV6WlY5MGIyOWZiR0Z5WjJVaUtTd2diM0pwWjJs
dUtUc0tJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0J5DQpaWFIxY200N0NpQWdJQ0FnSUNBZ0lDQWdJQ0FnSUNCOUNpQWdJQ0Fn
SUNBZ0lDQWdJQ0FnSUNCcFppQW9ZMmgxYm10bFpDa0tJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ0lIc0tJQ0FnDQpJQ0FnSUNBZ0lDQWdJ
Q0FnSUNBZ0lDQXZMeUJTWlhCaGMzTmhJRzhnWTI5eWNHOGdZMmgxYm10bFpDQmpjblU3SUd4bElHRjBaU0J2SUhWd2MzUnlaV0Z0
SUdabFkyaGhjaTRLDQpJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0IzYUdsc1pTQW9kSEoxWlNrS0lDQWdJQ0FnSUNBZ0lDQWdJ
Q0FnSUNBZ0lDQjdDaUFnSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnDQpJQ0FnSUdsdWRDQnVPd29nSUNBZ0lDQWdJQ0FnSUNBZ0lD
QWdJQ0FnSUNBZ0lDQjBjbmtnZXlCdUlEMGdkWE11VW1WaFpDaGlkV1lzSURBc0lHSjFaaTVNWlc1bmRHZ3BPeUI5DQpDaUFnSUNB
Z0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ0lHTmhkR05vSUNoSlQwVjRZMlZ3ZEdsdmJpa0tJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ0lD
QWdJQ0FnSUNBZ2V3b2dJQ0FnDQpJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ1luSmxZV3M3Q2lBZ0lDQWdJQ0FnSUNB
Z0lDQWdJQ0FnSUNBZ0lDQWdJSDBLSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnDQpJQ0FnSUNBZ2FXWWdLRzRnUEQwZ01Da2dZbkps
WVdzN0NpQWdJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnSUdsbUlDaHlaWE53UW5WbUxreGxibWQwYUNBcklHNGdQaUJODQpZ
WGhTWlhOd2IyNXpaU0FySURZMU5UTTJLUW9nSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ0lDQjdDaUFnSUNBZ0lDQWdJQ0Fn
SUNBZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0JUDQpaVzVrU25OdmJpaGpiR2xsYm5SVGRISmxZVzBzSURVd01pd2dSWEp5YjNKS2MyOXVL
Q0pTWlhOd2IzTjBZU0JrYnlCQmMzUnlZV3hJZFdJZ1ozSmhibVJsSUdSbGJXRnBjeTRpDQpMQ0FpWVhOMGNtRnNYM0psYzNCdmJu
TmxYM1J2YjE5c1lYSm5aU0lwTENCdmNtbG5hVzRwT3dvZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ2NtVjBk
WEp1DQpPd29nSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ0lDQjlDaUFnSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ0lI
SmxjM0JDZFdZdVYzSnBkR1VvWW5WbUxDQXdMQ0J1DQpLVHNLSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnSUNCOUNpQWdJQ0FnSUNB
Z0lDQWdJQ0FnSUNCOUNpQWdJQ0FnSUNBZ0lDQWdJQ0FnSUNCbGJITmxJR2xtSUNoeVpYTndRMjl1DQpkR1Z1ZEV4bGJtZDBhQ0Er
UFNBd0tRb2dJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ2V3b2dJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdJSGRvYVd4bElDaHlaWE53UW5W
bUxreGxibWQwDQphQ0F0SUNob1pXRmtSVzVrSUNzZ05Da2dQQ0J5WlhOd1EyOXVkR1Z1ZEV4bGJtZDBhQ2tLSUNBZ0lDQWdJQ0Fn
SUNBZ0lDQWdJQ0FnSUNCN0NpQWdJQ0FnSUNBZ0lDQWdJQ0FnDQpJQ0FnSUNBZ0lDQWdJR2x1ZENCdU93b2dJQ0FnSUNBZ0lDQWdJ
Q0FnSUNBZ0lDQWdJQ0FnSUNCMGNua2dleUJ1SUQwZ2RYTXVVbVZoWkNoaWRXWXNJREFzSUdKMVppNU1aVzVuDQpkR2dwT3lCOUNp
QWdJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnSUdOaGRHTm9JQ2hKVDBWNFkyVndkR2x2YmlCbGVDa0tJQ0FnSUNBZ0lDQWdJ
Q0FnSUNBZ0lDQWdJQ0FnDQpJQ0FnZXdvZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ1UyVnVaRXB6YjI0b1ky
eHBaVzUwVTNSeVpXRnRMQ0ExTURRc0lFVnljbTl5U25OdmJpZ2lRWE4wDQpjbUZzU0hWaUlHNWhieUJ5WlhOd2IyNWtaWFVnWVNC
MFpXMXdieUJsYlNBeE1qY3VNQzR3TGpFNklpQXJJSFZ3YzNSeVpXRnRVRzl5ZENBcklDSXVJQ0lnS3lCbGVDNU5aWE56DQpZV2Rs
TENBaVlYTjBjbUZzWDNScGJXVnZkWFFpS1N3Z2IzSnBaMmx1S1RzS0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnSUNB
Z0lISmxkSFZ5YmpzS0lDQWdJQ0FnDQpJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdmUW9nSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0Fn
SUNBZ0lDQnBaaUFvYmlBOFBTQXdLU0JpY21WaGF6c0tJQ0FnSUNBZ0lDQWdJQ0FnDQpJQ0FnSUNBZ0lDQWdJQ0FnYVdZZ0tISmxj
M0JDZFdZdVRHVnVaM1JvSUMwZ0tHaGxZV1JGYm1RZ0t5QTBLU0FySUc0Z1BpQnlaWE53UTI5dWRHVnVkRXhsYm1kMGFDQXJJRFkx
DQpOVE0yS1FvZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0I3Q2lBZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdJ
Q0FnSUNCVFpXNWtTbk52YmloamJHbGxiblJUDQpkSEpsWVcwc0lEVXdNaXdnUlhKeWIzSktjMjl1S0NKU1pYTndiM04wWVNCcGJu
WmhiR2xrWVNCa2J5QkJjM1J5WVd4SWRXSXVJaXdnSW1GemRISmhiRjlpWVdSZmNtVnpjRzl1DQpjMlVpS1N3Z2IzSnBaMmx1S1Rz
S0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ0lISmxkSFZ5YmpzS0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ0lD
QWdJQ0FnDQpmUW9nSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ0lDQnlaWE53UW5WbUxsZHlhWFJsS0dKMVppd2dNQ3dnYmlr
N0NpQWdJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdmUW9nDQpJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ2ZRb2dJQ0FnSUNBZ0lDQWdJQ0Fn
SUNBZ1pXeHpaUW9nSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdld29nSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnDQpJQzh2SUZObGJTQkRi
MjUwWlc1MExVeGxibWQwYURvZ2JHVWdZWFJsSUc4Z2RYQnpkSEpsWVcwZ1ptVmphR0Z5TGdvZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0Fn
SUNBZ0lIZG9hV3hsDQpJQ2gwY25WbEtRb2dJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdJSHNLSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdJ
Q0FnSUNBZ0lDQWdhVzUwSUc0N0NpQWdJQ0FnSUNBZ0lDQWdJQ0FnDQpJQ0FnSUNBZ0lDQWdJSFJ5ZVNCN0lHNGdQU0IxY3k1U1pX
RmtLR0oxWml3Z01Dd2dZblZtTGt4bGJtZDBhQ2s3SUgwS0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnDQpZMkYwWTJn
Z0tFbFBSWGhqWlhCMGFXOXVLUW9nSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ0lDQjdDaUFnSUNBZ0lDQWdJQ0FnSUNBZ0lD
QWdJQ0FnSUNBZ0lDQWdJQ0JpDQpjbVZoYXpzS0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnZlFvZ0lDQWdJQ0FnSUNB
Z0lDQWdJQ0FnSUNBZ0lDQWdJQ0JwWmlBb2JpQThQU0F3S1NCaWNtVmhhenNLDQpJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0Fn
SUNBZ2FXWWdLSEpsYzNCQ2RXWXVUR1Z1WjNSb0lDc2diaUErSUUxaGVGSmxjM0J2Ym5ObElDc2dOalUxTXpZcENpQWdJQ0FnDQpJ
Q0FnSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdJSHNLSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnSUZObGJtUktjMjl1
S0dOc2FXVnVkRk4wY21WaGJTd2dOVEF5DQpMQ0JGY25KdmNrcHpiMjRvSWxKbGMzQnZjM1JoSUdSdklFRnpkSEpoYkVoMVlpQm5j
bUZ1WkdVZ1pHVnRZV2x6TGlJc0lDSmhjM1J5WVd4ZmNtVnpjRzl1YzJWZmRHOXZYMnhoDQpjbWRsSWlrc0lHOXlhV2RwYmlrN0Np
QWdJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ0lDQnlaWFIxY200N0NpQWdJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdJ
Q0FnDQpJSDBLSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdjbVZ6Y0VKMVppNVhjbWwwWlNoaWRXWXNJREFzSUc0cE93
b2dJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdJSDBLDQpJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ0lIMEtDaUFnSUNBZ0lDQWdJQ0FnSUNB
Z0lDQmllWFJsVzEwZ1puVnNiQ0E5SUhKbGMzQkNkV1l1Vkc5QmNuSmhlU2dwT3dvZ0lDQWdJQ0FnDQpJQ0FnSUNBZ0lDQWdhVzUw
SUdKdlpIbFRkR0Z5ZENBOUlHaGxZV1JGYm1RZ0t5QTBPd29nSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdhVzUwSUdGMllXbHNZV0pzWlNB
OUlHWjFiR3d1DQpUR1Z1WjNSb0lDMGdZbTlrZVZOMFlYSjBPd29nSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdhVzUwSUdKdlpIbE1aVzRn
UFNCaGRtRnBiR0ZpYkdVN0NpQWdJQ0FnSUNBZ0lDQWdJQ0FnDQpJQ0JwWmlBb2NtVnpjRU52Ym5SbGJuUk1aVzVuZEdnZ1BqMGdN
Q0FtSmlCaWIyUjVUR1Z1SUQ0Z2NtVnpjRU52Ym5SbGJuUk1aVzVuZEdncElHSnZaSGxNWlc0Z1BTQW9hVzUwDQpLWEpsYzNCRGIy
NTBaVzUwVEdWdVozUm9Pd29nSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdhV1lnS0dKdlpIbE1aVzRnUENBd0tTQmliMlI1VEdWdUlEMGdN
RHNLSUNBZ0lDQWdJQ0FnDQpJQ0FnSUNBZ0lHbG1JQ2hpYjJSNVRHVnVJRDRnVFdGNFVtVnpjRzl1YzJVcENpQWdJQ0FnSUNBZ0lD
QWdJQ0FnSUNCN0NpQWdJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdVMlZ1DQpaRXB6YjI0b1kyeHBaVzUwVTNSeVpXRnRMQ0ExTURJ
c0lFVnljbTl5U25OdmJpZ2lVbVZ6Y0c5emRHRWdaRzhnUVhOMGNtRnNTSFZpSUdkeVlXNWtaU0JrWlcxaGFYTXVJaXdnDQpJbUZ6
ZEhKaGJGOXlaWE53YjI1elpWOTBiMjlmYkdGeVoyVWlLU3dnYjNKcFoybHVLVHNLSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnSUNC
eVpYUjFjbTQ3Q2lBZ0lDQWdJQ0FnDQpJQ0FnSUNBZ0lDQjlDZ29nSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdVM1J5YVc1blFuVnBiR1Js
Y2lCdmRYUklJRDBnYm1WM0lGTjBjbWx1WjBKMWFXeGtaWElvS1RzS0lDQWdJQ0FnDQpJQ0FnSUNBZ0lDQWdJRzkxZEVndVFYQnda
VzVrS0NKSVZGUlFMekV1TVNBaUtTNUJjSEJsYm1Rb2MzUmhkSFZ6TGxSdlUzUnlhVzVuS0VOMWJIUjFjbVZKYm1adkxrbHVkbUZ5
DQphV0Z1ZEVOMWJIUjFjbVVwS1M1QmNIQmxibVFvSnlBbktTNUJjSEJsYm1Rb2MzUmhkSFZ6VkdWNGRDa3VRWEJ3Wlc1a0tDSmNj
bHh1SWlrN0NpQWdJQ0FnSUNBZ0lDQWdJQ0FnDQpJQ0J2ZFhSSUxrRndjR1Z1WkNnaVEyOXVkR1Z1ZEMxVWVYQmxPaUFpS1M1QmNI
QmxibVFvWTNSNWNHVXBMa0Z3Y0dWdVpDZ2lYSEpjYmlJcE93b2dJQ0FnSUNBZ0lDQWdJQ0FnDQpJQ0FnUVhCd1pXNWtRMjl5Y3lo
dmRYUklMQ0J2Y21sbmFXNHBPd29nSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdiM1YwU0M1QmNIQmxibVFvSWtOaFkyaGxMVU52Ym5SeWIy
dzZJRzV2DQpMWE4wYjNKbFhISmNiaUlwT3dvZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnYVdZZ0tHTm9kVzVyWldRcElHOTFkRWd1UVhC
d1pXNWtLQ0pVY21GdWMyWmxjaTFGYm1OdlpHbHVaem9nDQpZMmgxYm10bFpGeHlYRzRpS1RzS0lDQWdJQ0FnSUNBZ0lDQWdJQ0Fn
SUdWc2MyVWdhV1lnS0hOMFlYUjFjeUFoUFNBeU1EUWdKaVlnYzNSaGRIVnpJQ0U5SURNd05Da2diM1YwDQpTQzVCY0hCbGJtUW9J
a052Ym5SbGJuUXRUR1Z1WjNSb09pQWlLUzVCY0hCbGJtUW9ZbTlrZVV4bGJpNVViMU4wY21sdVp5aERkV3gwZFhKbFNXNW1ieTVK
Ym5aaGNtbGhiblJEDQpkV3gwZFhKbEtTa3VRWEJ3Wlc1a0tDSmNjbHh1SWlrN0NpQWdJQ0FnSUNBZ0lDQWdJQ0FnSUNCdmRYUklM
a0Z3Y0dWdVpDZ2lRMjl1Ym1WamRHbHZiam9nWTJ4dmMyVmNjbHh1DQpYSEpjYmlJcE93b2dJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ1lu
bDBaVnRkSUc5MWRFaGxZV1FnUFNCRmJtTnZaR2x1Wnk1QlUwTkpTUzVIWlhSQ2VYUmxjeWh2ZFhSSUxsUnZVM1J5DQphVzVuS0Nr
cE93b2dJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ2RISjVDaUFnSUNBZ0lDQWdJQ0FnSUNBZ0lDQjdDaUFnSUNBZ0lDQWdJQ0FnSUNBZ0lD
QWdJQ0FnWTJ4cFpXNTBVM1J5DQpaV0Z0TGxkeWFYUmxLRzkxZEVobFlXUXNJREFzSUc5MWRFaGxZV1F1VEdWdVozUm9LVHNLSUNB
Z0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnSUNCcFppQW9ZbTlrZVV4bGJpQStJREFnDQpKaVlnYzNSaGRIVnpJQ0U5SURJd05DQW1KaUJ6
ZEdGMGRYTWdJVDBnTXpBMEtRb2dJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdJSHNLSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnDQpJ
Q0FnSUNBZ1kyeHBaVzUwVTNSeVpXRnRMbGR5YVhSbEtHWjFiR3dzSUdKdlpIbFRkR0Z5ZEN3Z1ltOWtlVXhsYmlrN0NpQWdJQ0Fn
SUNBZ0lDQWdJQ0FnSUNBZ0lDQWdmUW9nDQpJQ0FnSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdJR05zYVdWdWRGTjBjbVZoYlM1R2JIVnph
Q2dwT3dvZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnZlFvZ0lDQWdJQ0FnSUNBZ0lDQWdJQ0FnDQpZMkYwWTJnZ2V5QjlDaUFnSUNBZ0lD
QWdJQ0FnSUgwS0lDQWdJQ0FnSUNBZ0lDQWdZMkYwWTJnZ0tFVjRZMlZ3ZEdsdmJpQmxlQ2tLSUNBZ0lDQWdJQ0FnSUNBZ2V3b2dJ
Q0FnDQpJQ0FnSUNBZ0lDQWdJQ0FnZEhKNUlIc2dVMlZ1WkVwemIyNG9ZMnhwWlc1MFUzUnlaV0Z0TENBMU1ETXNJRVZ5Y205eVNu
TnZiaWdpUVhOMGNtRnNTSFZpSUc5bVpteHBibVVnDQpiM1VnYVc1aFkyVnpjMmwyWld3Z1pXMGdNVEkzTGpBdU1DNHhPaUlnS3lC
MWNITjBjbVZoYlZCdmNuUWdLeUFpTGlBaUlDc2daWGd1VFdWemMyRm5aU3dnSW1GemRISmhiRjl2DQpabVpzYVc1bElpa3NJRzl5
YVdkcGJpazdJSDBLSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdJR05oZEdOb0lIc2dmUW9nSUNBZ0lDQWdJQ0FnSUNCOUNpQWdJQ0FnSUNB
Z0lDQWdJR1pwDQpibUZzYkhrS0lDQWdJQ0FnSUNBZ0lDQWdld29nSUNBZ0lDQWdJQ0FnSUNBZ0lDQWdkSEo1SUhzZ2RYQXVRMnh2
YzJVb0tUc2dmU0JqWVhSamFDQjdJSDBLSUNBZ0lDQWdJQ0FnDQpJQ0FnZlFvZ0lDQWdJQ0FnSUgwS0NpQWdJQ0FnSUNBZ2MzUmhk
R2xqSUdsdWRDQkdhVzVrU0dWaFpHVnlSVzVrS0dKNWRHVmJYU0JrWVhSaExDQnBiblFnYkdWdVozUm9LUW9nDQpJQ0FnSUNBZ0lI
c0tJQ0FnSUNBZ0lDQWdJQ0FnWm05eUlDaHBiblFnYVNBOUlEQTdJR2tnS3lBeklEd2diR1Z1WjNSb095QnBLeXNwQ2lBZ0lDQWdJ
Q0FnSUNBZ0lIc0tJQ0FnDQpJQ0FnSUNBZ0lDQWdJQ0FnSUdsbUlDaGtZWFJoVzJsZElEMDlJREV6SUNZbUlHUmhkR0ZiYVNBcklE
RmRJRDA5SURFd0lDWW1JR1JoZEdGYmFTQXJJREpkSUQwOUlERXpJQ1ltDQpJR1JoZEdGYmFTQXJJRE5kSUQwOUlERXdLU0J5WlhS
MWNtNGdhVHNLSUNBZ0lDQWdJQ0FnSUNBZ2ZRb2dJQ0FnSUNBZ0lDQWdJQ0J5WlhSMWNtNGdMVEU3Q2lBZ0lDQWdJQ0FnDQpmUW9n
SUNBZ2ZRcDlDaWRBQ2dwQlpHUXRWSGx3WlNBdFZIbHdaVVJsWm1sdWFYUnBiMjRnSkhOdmRYSmpaU0F0VW1WbVpYSmxibU5sWkVG
emMyVnRZbXhwWlhNZ0oxTjVjM1JsDQpiUzVYWldJdVJYaDBaVzV6YVc5dWN5Y2dMVXhoYm1kMVlXZGxJRU5UYUdGeWNBcGJRWE4w
Y21Gc1RHOWpZV3hRY205NGVTNVRaWEoyWlhKZE9qcFNkVzRvSkhCdmNuUXNJQ1IxDQpjSE4wY21WaGJTd2dKR3h2WjFCaGRHZ3NJ
Q1JrWldKMVp5a0sNCiNfX0FTVFJBTF9BRE1JTl9QUk9YWV9FTkRfXw0K
`,
    "uninstall-watcher.bat": `
QGVjaG8gb2ZmDQpSRU0gPT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09
DQpSRU0gIEFzdHJhbEh1YiBCcmlkZ2UgLSBkZXNpbnN0YWxhZG9yIGRvIHdhdGNoZXIgKyBwcm94eSBsb2NhbA0KUkVNICBQYXJh
IG8gd2F0Y2hlciBlIG8gcHJveHkgZGEgYWJhIENvbnRhcywgcmVtb3ZlIG9zIGF0YWxob3MgZG8NClJFTSAgU3RhcnR1cCBlIGFw
YWdhIGEgcGFzdGEuIChPIG9wZW5jb2RlLmpzb24gcXVlIG8gd2F0Y2hlciBncmF2b3UNClJFTSAgTkFPIGUgcmVtb3ZpZG8uKQ0K
UkVNID09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PQ0KDQpzZXRsb2Nh
bA0KdGl0bGUgQXN0cmFsSHViIEJyaWRnZSAtIFVuaW5zdGFsbCBXYXRjaGVyDQoNCnNldCAiVEFSR0VUX0RJUj0lTE9DQUxBUFBE
QVRBJVxBc3RyYWxIdWJXYXRjaGVyIg0Kc2V0ICJXQVRDSEVSX0xJTks9JUFQUERBVEElXE1pY3Jvc29mdFxXaW5kb3dzXFN0YXJ0
IE1lbnVcUHJvZ3JhbXNcU3RhcnR1cFxBc3RyYWxIdWJXYXRjaGVyLmxuayINCnNldCAiUFJPWFlfTElOSz0lQVBQREFUQSVcTWlj
cm9zb2Z0XFdpbmRvd3NcU3RhcnQgTWVudVxQcm9ncmFtc1xTdGFydHVwXEFzdHJhbEh1YkFkbWluUHJveHkubG5rIg0KDQplY2hv
Lg0KZWNobyA9PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PQ0KZWNobyAgIEFzdHJhbEh1YiBC
cmlkZ2UgLSBXYXRjaGVyIFVuaW5zdGFsbA0KZWNobyA9PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09
PT09PQ0KZWNoby4NCmVjaG8gWzEvNF0gUGFyYW5kbyBvIHdhdGNoZXIgZSBvIHByb3h5IGxvY2FsIGRhIGFiYSBDb250YXMuLi4N
CnBvd2Vyc2hlbGwgLU5vUHJvZmlsZSAtRXhlY3V0aW9uUG9saWN5IEJ5cGFzcyAtQ29tbWFuZCAiR2V0LUNpbUluc3RhbmNlIFdp
bjMyX1Byb2Nlc3MgLUZpbHRlciAnTmFtZSA9ICcncG93ZXJzaGVsbC5leGUnJycgfCBXaGVyZS1PYmplY3QgeyAkXy5Qcm9jZXNz
SWQgLW5lICRQSUQgLWFuZCAkXy5Db21tYW5kTGluZSAtbGlrZSAnKiVUQVJHRVRfRElSJSphc3RyYWwtd2F0Y2hlci5wczEqJyB9
IHwgRm9yRWFjaC1PYmplY3QgeyBTdG9wLVByb2Nlc3MgLUlkICRfLlByb2Nlc3NJZCAtRm9yY2UgLUVycm9yQWN0aW9uIFNpbGVu
dGx5Q29udGludWUgfSINCnBvd2Vyc2hlbGwgLU5vUHJvZmlsZSAtRXhlY3V0aW9uUG9saWN5IEJ5cGFzcyAtQ29tbWFuZCAiR2V0
LUNpbUluc3RhbmNlIFdpbjMyX1Byb2Nlc3MgLUZpbHRlciAnTmFtZSA9ICcncG93ZXJzaGVsbC5leGUnJycgfCBXaGVyZS1PYmpl
Y3QgeyAkXy5Qcm9jZXNzSWQgLW5lICRQSUQgLWFuZCAkXy5Db21tYW5kTGluZSAtbGlrZSAnKiVUQVJHRVRfRElSJSphc3RyYWwt
YWRtaW4tcHJveHkucHMxKicgfSB8IEZvckVhY2gtT2JqZWN0IHsgU3RvcC1Qcm9jZXNzIC1JZCAkXy5Qcm9jZXNzSWQgLUZvcmNl
IC1FcnJvckFjdGlvbiBTaWxlbnRseUNvbnRpbnVlIH0iDQplY2hvICAgICAgIE9LLg0KDQplY2hvLg0KZWNobyBbMi80XSBSZW1v
dmVuZG8gYXRhbGhvcyBkbyBTdGFydHVwDQppZiBleGlzdCAiJVdBVENIRVJfTElOSyUiICgNCiAgICBkZWwgL0YgL1EgIiVXQVRD
SEVSX0xJTkslIg0KICAgIGVjaG8gICAgICAgT0sgLSBBc3RyYWxIdWJXYXRjaGVyLmxuayByZW1vdmlkby4NCikgZWxzZSAoDQog
ICAgZWNobyAgICAgICBBc3RyYWxIdWJXYXRjaGVyLmxuayBqYSBuYW8gZXhpc3RpYS4NCikNCmlmIGV4aXN0ICIlUFJPWFlfTElO
SyUiICgNCiAgICBkZWwgL0YgL1EgIiVQUk9YWV9MSU5LJSINCiAgICBlY2hvICAgICAgIE9LIC0gQXN0cmFsSHViQWRtaW5Qcm94
eS5sbmsgcmVtb3ZpZG8uDQopIGVsc2UgKA0KICAgIGVjaG8gICAgICAgQXN0cmFsSHViQWRtaW5Qcm94eS5sbmsgamEgbmFvIGV4
aXN0aWEuDQopDQoNCmVjaG8uDQplY2hvIFszLzRdIEFwYWdhbmRvIHBhc3RhICVUQVJHRVRfRElSJQ0KaWYgZXhpc3QgIiVUQVJH
RVRfRElSJSIgKA0KICAgIHJtZGlyIC9TIC9RICIlVEFSR0VUX0RJUiUiDQogICAgZWNobyAgICAgICBPSy4NCikgZWxzZSAoDQog
ICAgZWNobyAgICAgICBqYSBuYW8gZXhpc3RpYS4NCikNCg0KZWNoby4NCmVjaG8gPT09PT09PT09PT09PT09PT09PT09PT09PT09
PT09PT09PT09PT09PT09PT09PT0NCmVjaG8gICBEZXNpbnN0YWxhZG8uDQplY2hvID09PT09PT09PT09PT09PT09PT09PT09PT09
PT09PT09PT09PT09PT09PT09PT09DQplY2hvLg0KZWNobyBPIG9wZW5jb2RlLmpzb24gbmFvIGZvaSBtb2RpZmljYWRvIC0gb3Mg
bW9kZWxvcyBxdWUgamEgZXN0YW8NCmVjaG8gbGEgY29udGludWFtIGZ1bmNpb25hbmRvIGF0ZSB2b2NlIHJvZGFyIG8gaW5zdGFs
bC5iYXQgZGUgbm92bw0KZWNobyBvdSBlZGl0YXIgbWFudWFsbWVudGUuIEEgYWJhIENvbnRhcyBkbyBwbHVnaW4gKHByb3h5IGxv
Y2FsDQplY2hvIDEyNy4wLjAuMTo0MTk5MSkgdGFtYmVtIHBhcmEgZGUgcmVzcG9uZGVyIGF0ZSB2b2NlIHJvZGFyIG8NCmVjaG8g
aW5zdGFsbC5iYXQgb3UgbyBpbnN0YWxsLXdhdGNoZXIuYmF0IG91dHJhIHZlei4NCmVjaG8uDQpwYXVzZQ0KZW5kbG9jYWwNCg==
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
          <code>opencode.json</code> preservando o resto. O instalador também sobe o
          <strong>proxy local de contas</strong> (<code>127.0.0.1:41991</code>) usado pela aba Contas quando o
          daemon do Kore não tem o proxy <code>/api/astral/*</code> - sem precisar do código-fonte do Kore.
          Conectou conta nova ou criou um combo? Em 20 segundos tá lá. Instala uma vez, acabou.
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
          (o <code>install.ps1</code> e o <code>astral-admin-proxy.ps1</code> vão embutidos no <code>.bat</code>; o botão baixa o <code>install.ps1</code> e o <code>install.bat</code>).
          Mesma lógica de modelos e combos, sem o watcher em background, e também instala o proxy local de contas
          (<code>127.0.0.1:41991</code>) com atalho no Startup.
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
          <a href="#" data-action="view-proxy-source" class="astral-link-right">ver código do proxy local ${ICONS.external}</a>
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
        if (fb) fb.innerHTML = `<span class="astral-good">2 arquivos baixados.</span> Abra a pasta Downloads e dê duplo-clique no <code>install-watcher.bat</code> — ele extrai o <code>astral-watcher.ps1</code> e o <code>astral-admin-proxy.ps1</code> embutidos, instala o watcher e o proxy local de contas e inicia os dois sozinho.`;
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
        if (fb) fb.innerHTML = `<span class="astral-good">2 arquivos baixados.</span> Abra Downloads e dê duplo-clique no <code>install.bat</code> - ele extrai o <code>install.ps1</code> e o <code>astral-admin-proxy.ps1</code> embutidos, instala o proxy local de contas e roda sozinho.`;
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

    const viewProxySrc = bodyEl.querySelector('[data-action="view-proxy-source"]');
    if (viewProxySrc) viewProxySrc.onclick = (e) => { e.preventDefault(); openExternal(PROXY_SOURCE_URL); };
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
