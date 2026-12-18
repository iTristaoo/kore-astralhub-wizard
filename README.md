# AstralHub Wizard · Plugin Kore

Conecta o **Kore** ao **AstralHub** e agiliza a criação de contas nos 7 providers upstream (OpenCode, TokenHarbor, NVIDIA NIM, SandBase, TokenRouter, Numes, CCode).

## O que ele faz

- **Detecta automaticamente** o AstralHub rodando em `127.0.0.1:4319`
- **Dashboard de status** · providers configurados, contas ativas, sandboxes WARP, modelos no catálogo
- **Signup Wizard** passo-a-passo pra cada provider:
  1. Rotaciona as sandboxes WARP do AstralHub antes do signup (IP novo pra cada conta)
  2. Abre a página de signup do provider em nova aba
  3. Você faz o cadastro (captcha + email confirm) e copia a API key
  4. O plugin valida a key via `POST /api/accounts/{id}/test` e insere no AstralHub
- **Rotação automática diária** opcional
- **Criar combo round-robin** com todos os providers configurados em 1 clique

## Requisitos

- **Kore** 1.0.18 ou superior
- **AstralHub** rodando localmente — baixe em [github.com/saimuelbr/astralhub](https://github.com/saimuelbr/astralhub/releases)

## Como instalar

### Opção 1 · Direto do Kore (quando o plugin estiver no registry)

1. Abra o Kore → aba **Plugins**
2. Clique em **Instalar** no card "AstralHub Wizard"

### Opção 2 · Manual via URL do GitHub

1. Abra o Kore → aba **Plugins** → **Instalar do GitHub**
2. Cole: `https://github.com/SEU_USUARIO/kore-astralhub-wizard`
3. Clique em **Instalar**

## Como usar

Depois de instalar, um botão **AstralHub** flutuante aparece no canto inferior direito do Kore.

- Bolinha **verde** = AstralHub online
- Bolinha **vermelha** = AstralHub não detectado (abra o AstralHub)

Clique no botão pra abrir o modal com 3 abas:

| Aba | Pra quê |
|---|---|
| **Status** | Ver quantas contas tem por provider, estado das WARP sandboxes, botão de rotação manual |
| **Signup Wizard** | Adicionar contas novas num fluxo guiado |
| **Configuração** | Criar combo padrão, ativar rotação diária |

## Permissões usadas

- `ui.inject` — injeta botão e modal na UI do Kore
- `ui.network` — fetch pra `http://127.0.0.1:4319` (Admin API do AstralHub)
- `storage.read` — lê prefs do plugin (toggle de rotação diária)

## Como publicar (se você forkar)

1. Fork deste repo no seu GitHub
2. Edite `kore.json` — troque `author` e `repo` pelos seus
3. Acesse [kore-plugins.vercel.app/?publish=1](https://kore-plugins.vercel.app/?publish=1)
4. Entre com Discord → **Publicar plugin** → cole a URL do seu repo

## Licença

MIT. Partes referentes à Admin API do AstralHub seguem a licença do projeto upstream ([PolyForm Noncommercial 1.0.0](https://github.com/saimuelbr/astralhub/blob/main/LICENSE)) — este plugin apenas consome a API, não redistribui código.

## Créditos

- [Kore](https://github.com/RyanNXZ9/Kore) by RyanNXZ9
- [AstralHub](https://github.com/saimuelbr/astralhub) by saimuelbr
