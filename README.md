# Exportador de Conversas DataCrazy

Exporta conversas do CRM **DataCrazy** (WhatsApp/Instagram) para **PDF**, com
os anexos (áudios, imagens, documentos) baixados e referenciados — pensado
para arquivar conversas ou usá-las como prova. Cada conversa vira um PDF; um
manifesto com hash **SHA-256** de cada arquivo é gerado para conferência de
integridade.

Duas formas de usar:

- **Script de terminal** — roda no seu computador, exporta e pronto. Simples,
  sem servidor. Veja [docs/TERMINAL.md](docs/TERMINAL.md).
- **App web multiusuário** — vários usuários com login, painel de admin e uma
  única chave DataCrazy compartilhada (os usuários não precisam ter chave
  própria). Veja [docs/DEPLOY.md](docs/DEPLOY.md).

> Projeto independente, **não** oficial da DataCrazy. Usa a API pública
> documentada em https://docs.datacrazy.io/. Você precisa de uma conta
> DataCrazy e de uma chave de API (Chaves de API → Gerar nova chave).

---

## Recursos

- PDF por conversa, com **imagens embutidas** e **áudios/vídeos/documentos**
  baixados e linkados (ou, opcionalmente, só o link direto de cada arquivo).
- Emojis das mensagens preservados no PDF como imagens.
- **Buscar pessoa** por nome/telefone e exportar só aquela conversa, com
  **período opcional** (data inicial/final).
- Exportar por **instância** (conexão) — todas ou selecionadas.
- Manifesto `_integridade.csv` com **SHA-256** de cada PDF e anexo.
- Respeita o **limite de requisições** da API (auto-throttle) e **retoma** sem
  duplicar se parar no meio.
- App web: **login** próprio (papéis admin/user), exportações **em segundo
  plano** isoladas por usuário, download em `.zip`, e **uma chave DataCrazy**
  compartilhada guardada no servidor (invisível para usuários comuns).
- Marca personalizável (nome e logo) via variáveis de ambiente.

---

## Requisitos

- **Node.js 18+** (recomendado 20 LTS).
- Uma **chave de API do DataCrazy**.

---

## Início rápido (script de terminal)

```bash
npm install
node datacrazy-export-pdf.mjs
```

Ele pergunta a chave, as instâncias e a pasta de destino, e gera os PDFs.
Detalhes em [docs/TERMINAL.md](docs/TERMINAL.md).

## Início rápido (app web, local)

```bash
npm install
npm run dev      # abre em http://localhost:3000
```

Em modo dev, cria uma conta de teste **`dev` / `dev`** (admin). Faça login,
vá em **Administração**, cole uma chave DataCrazy e comece a exportar.

Para colocar em um servidor com HTTPS e login, veja
[docs/DEPLOY.md](docs/DEPLOY.md).

---

## Como funciona (app web)

```
Navegador (HTTPS) -> nginx (proxy) -> app Node/Express (127.0.0.1)
  - Login validado contra um arquivo .htpasswd gerido pelo app
  - Papéis admin/user (roles.json)
  - 1 chave DataCrazy guardada no servidor (arquivo 600), usada por todos
  - Exportações em background, isoladas por usuário, baixáveis em .zip
```

- **Contas**: guardadas num `.htpasswd` (formato Apache/nginx). O admin
  cria/remove/troca senha pela tela de Administração, ou pelo CLI
  `node bin/manage-users.mjs`.
- **Papéis**: `admin` gerencia contas e a chave; `user` só exporta.
- **Chave DataCrazy**: uma só, configurada pelo admin, nunca exposta aos
  usuários comuns.

---

## Estrutura

```
datacrazy-export-pdf.mjs   Script de terminal (PDF + anexos + hashes)
lib/datacrazy-core.mjs     Núcleo: API DataCrazy, geração de PDF, anexos, hashes
bin/manage-users.mjs       CLI de contas (criar admin inicial, etc.)
web/
  server/                  App Express (login, exportação, busca, admin)
  views/                   Páginas (login, dashboard, admin)
  public/                  CSS, JS e marca (logo opcional, fontes)
deploy/                    setup.sh, systemd, nginx
docs/                      DEPLOY.md, TERMINAL.md
```

---

## Personalização da marca

- **Nome**: variável `DCEXPORT_APP_NAME` (padrão "Exportador DataCrazy").
- **Logo**: coloque um PNG em `web/public/brand/logo.png` (ou aponte
  `DCEXPORT_LOGO_PATH`). Se existir, aparece no topo do site e de cada PDF; se
  não, o app mostra o nome em texto. Nenhum logo é incluído neste repositório.

---

## Principais variáveis de ambiente

Há um [`.env.example`](.env.example) com todas as variáveis comentadas. Copie
para `.env` e ajuste (`cp .env.example .env`).

| Variável | Padrão | Para quê |
|---|---|---|
| `PORT` / `HOST` | `3000` / `127.0.0.1` | Porta/endereço do app |
| `DCEXPORT_APP_NAME` | `Exportador DataCrazy` | Nome exibido |
| `DCEXPORT_DATA_DIR` | `./.data` | Onde ficam as exportações |
| `DCEXPORT_CONFIG_DIR` | `<data>/../config` | Contas, papéis, chave |
| `DCEXPORT_HTPASSWD` | `<config>/htpasswd` | Arquivo de contas |
| `DCEXPORT_ADMINS` | — | Admin(s) de bootstrap (csv) |
| `DCEXPORT_SESSION_SECRET` | — | **Obrigatório em produção** |
| `DCEXPORT_LOGO_PATH` | `web/public/brand/logo.png` | Logo opcional |
| `DCEXPORT_HTPASSWD_FORMAT` | `bcrypt` | `bcrypt` ou `apr1` |

---

## Como contribuir

Contribuições são muito bem-vindas — este projeto foi aberto justamente para a
comunidade **DataCrazy** ajudar a melhorá-lo.

1. Faça um **fork** e crie um branch a partir do `main`.
2. Rode localmente (`npm install` e `npm run dev`) e valide sua mudança.
3. Abra um **Pull Request** descrevendo o que mudou e por quê.

Para reportar um problema ou sugerir algo, abra uma **Issue**.

### Histórico completo de mensagens (resolvido ✅)

Por um bom tempo este foi o principal ponto em aberto. A rota **pública** de
mensagens (`GET /api/v1/conversations/{id}/messages`) devolve no máximo as **20
mensagens mais recentes** e ignora `skip`/`take`/`page`/`limit`/`cursor` — o que
foi confirmado empiricamente (15 conversas + ~30 variações de parâmetro, todas
retornando exatamente as mesmas 20).

A solução: o mesmo backend expõe um **host interno** — o próprio que o CRM web
usa — que aceita paginação de verdade e devolve o histórico completo,
autenticando com a **mesma chave** `dc_`:

```
GET https://messaging.g1.datacrazy.io/api/messaging/conversations/{id}/messages?skip=X&take=Y
```

O exportador agora pagina essa rota em lotes de 100 até o fim (veja
`fetchAllMessages` em `lib/datacrazy-core.mjs`), de modo que **cada PDF sai com a
conversa inteira**, e não só as últimas 20. Em uma conversa de teste isso passou
de 20 para 295 mensagens exportadas.

> A rota interna não é documentada oficialmente pela DataCrazy; foi descoberta
> observando as chamadas do próprio CRM web. Pode mudar sem aviso — se um dia
> parar de responder, verifique se o host/caminho continuam os mesmos.

---

## Aviso

Projeto **independente**, sem vínculo oficial com a DataCrazy. Use de acordo
com os termos da sua conta e com a legislação aplicável (LGPD etc.),
especialmente ao exportar dados de terceiros.

---

## Licença

[MIT](LICENSE). As fontes Lato incluídas em `web/public/brand/fonts/` são da
Google/Łukasz Dziedzic sob a SIL Open Font License.

## Atualização (nov/2026) — rota de mensagens

A DataCrazy passou a exigir **requisição assinada** no host interno
`messaging.g1.datacrazy.io`. O exportador usava esse host para paginar o
histórico, e a mudança quebrou todas as exportações com
`HTTP 401 "Request not authorized or datetime is invalid"`.

Ao mesmo tempo, a **API pública oficial** voltou a respeitar `skip`/`take`:

    GET https://api.g1.datacrazy.io/api/v1/conversations/{id}/messages?skip=0&take=100

Agora ela devolve o histórico completo, paginado, com a mesma chave de API.
Por isso o `fetchAllMessages` voltou a usar a rota pública e **não depende
mais do host interno**. Se um dia a pública voltar a limitar, confira o
formato da resposta (hoje: `{ "messages": [...], "histories": [...] }`).

Mensagens internas (`isInternal`) agora saem destacadas no PDF (bolha âmbar
com o rótulo "MENSAGEM INTERNA - nao enviada ao cliente"), para não se
confundirem com o que foi efetivamente enviado ao cliente.
