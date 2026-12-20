# AstralHub Bridge

Plugin do Kore que **instala o AstralHub como provider do OpenCode** e mantém a lista de modelos sincronizada. Depois de configurado, todos os modelos do AstralHub (NVIDIA Nemotron, Kimi K3.1, DeepSeek V4.1, Minimax, Step 5, etc.) aparecem no seletor de modelos do OpenCode (**Build > …**) junto com os outros providers que você já tem.

O plugin também traz o **Guia em PT-BR** completo — contas, rotas de requisição, estratégias, combos e as perguntas frequentes do guia oficial do AstralHub (`docs/FULL-GUIDELINE.md`).

## O que o plugin NÃO faz

- **Não fornece cota.** A cota vem das contas dos provedores configuradas **dentro do AstralHub**. Sem contas configuradas, `/v1/models` fica vazio e nada aparece no OpenCode.
- **Não cria contas** em OpenCode, TokenHarbor, NVIDIA, SandBase, TokenRouter, Numes ou CCode.
- **Não rotaciona WARP nem edita combos** — isso é feito na UI do AstralHub.
- **Não substitui o AstralHub.** O app precisa estar instalado e **em execução** em `127.0.0.1:4319`.

Motivo técnico: a API admin do AstralHub (`/api/*`) rejeita request cross-origin com `403 cross-origin admin request rejected` — só aceita Origin `http://localhost` ou `http://127.0.0.1`, e o plugin roda com Origin `https://opencode.ai`. O que passa sem check de Origin é `GET /live`, `GET /health`, `GET /v1/models` e `POST /v1/chat/completions`.

## O que acontece no clique

1. O plugin lê seu `opencode.json` via `opencode:///api/config` (protocolo interno do Kore, já autenticado)
2. Puxa todos os modelos do AstralHub via `GET http://127.0.0.1:4319/v1/models`
3. Monta o bloco `astralhub` com `baseURL` apontando pro gateway OpenAI-compatible e todos os modelos agrupados
4. Escreve o `opencode.json` modificado via `POST opencode:///api/experimental/fs/write`
5. Se o canal interno não estiver disponível no release (caso comum), cai no **auto-sync** ou no `install.bat`

## Auto-sync (recomendado)

Um processo em background verifica o AstralHub a cada 20 segundos e regrava o `opencode.json` quando os modelos mudam, preservando o resto do arquivo e a `apiKey` customizada. Conectou conta nova? Em até 20 segundos está lá.

- `install-watcher.bat` copia o watcher para `%LOCALAPPDATA%\AstralHubWatcher`, cria atalho no Startup e inicia escondido
- `astral-watcher.ps1` é o loop (mutex de instância única, hash do `/v1/models`, escrita atômica, log em `~/.config/opencode/astral-watcher.log`)
- `uninstall-watcher.bat` para o processo, remove o atalho e apaga a pasta (o `opencode.json` fica como está)

Alternativa manual: `install.bat` roda `install.ps1` uma vez e faz o mesmo merge.

## Guia (aba do plugin)

- **FAQ** baseado no guia oficial atualizado: para que serve o plugin, como configurar contas, como aumentar o tempo de uso com Combos, se o uso é infinito, se precisa do AstralHub instalado e se precisa do app da Cloudflare para o WARP
- **Endpoints locais**: global (`/v1`), por provider (`/<provider>/v1`) e combos (`/combos/v1`)
- **7 provedores** com método de cadastro, estratégia (round-robin/fallback), mapa de rotas (Direta + WARP 1–5), contas recomendadas/máximas e quota
- **Combos** com as duas estratégias explicadas na prática
- **Passo-a-passo**, **regras de ouro** do guia oficial e **problemas comuns**

## Instalação

**No Kore** → `Plugins (Vercel)` → busque por `AstralHub Bridge` → `Instalar`. O botão flutuante aparece no canto inferior direito.

## Permissões usadas

- `ui.inject` — injeta o botão flutuante e o modal
- `ui.network` — fala com AstralHub (`127.0.0.1:4319`), com o Kore daemon (`127.0.0.1:41990/api/open-url`) e com o OpenCode in-process via `opencode://`
- `storage.read` — declarada no manifesto; o código atual não lê storage (mantida para compatibilidade de manifesto)

## Créditos

- [Kore / OpenNexus](https://github.com/RyanNXZ9/Kore) — RyanNXZ9
- [AstralHub](https://github.com/saimuelbr/astralhub) — saimuelbr

## Licença

MIT.
