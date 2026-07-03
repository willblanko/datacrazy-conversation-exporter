// =============================================================================
// Caminhos e configurações centrais do app, lidos de variáveis de ambiente
// com defaults sensatos para desenvolvimento local.
// =============================================================================

import fs from "node:fs";
import path from "node:path";
import bcrypt from "bcryptjs";

const IS_PROD = process.env.NODE_ENV === "production";

// Nome exibido no topo, no login e no título das páginas.
export const APP_NAME = process.env.DCEXPORT_APP_NAME || "Exportador DataCrazy";

export const DATA_DIR = process.env.DCEXPORT_DATA_DIR || path.resolve("./.data");
export const CONFIG_DIR = process.env.DCEXPORT_CONFIG_DIR || path.resolve(DATA_DIR, "..", "config");

// Arquivo de contas (formato .htpasswd) que o app gerencia. Por padrão fica na
// pasta de config do próprio app. Se você já tem um .htpasswd de outra
// aplicação e quer COMPARTILHAR as contas, aponte DCEXPORT_HTPASSWD para ele
// (veja docs/DEPLOY.md, seção "Compartilhar contas com outro app").
export const HTPASSWD_PATH = process.env.DCEXPORT_HTPASSWD || path.join(CONFIG_DIR, "htpasswd");

// Papéis (admin/user) — camada só deste app.
export const ROLES_PATH = process.env.DCEXPORT_ROLES_FILE || path.join(CONFIG_DIR, "roles.json");

// Chave DataCrazy única, compartilhada por todos os usuários (só admin
// configura; usuários nunca veem).
export const TOKEN_PATH = process.env.DCEXPORT_TOKEN_FILE || path.join(CONFIG_DIR, "datacrazy-token");

// Admins de bootstrap: garantem que exista ao menos um admin antes de
// qualquer coisa ser configurada. Ex: DCEXPORT_ADMINS="admin".
export const ADMIN_BOOTSTRAP = (process.env.DCEXPORT_ADMINS || "")
  .split(",").map((s) => s.trim()).filter(Boolean);

// Formato de hash ao criar/alterar senhas. "bcrypt" (padrão, forte) ou "apr1"
// (mais fraco, mas com suporte nativo garantido em qualquer nginx — útil se
// você compartilha o .htpasswd com outra app servida por um nginx antigo).
export const HTPASSWD_FORMAT = (process.env.DCEXPORT_HTPASSWD_FORMAT || "bcrypt").toLowerCase();

// Logo opcional. Se o arquivo existir, aparece no topo do site e no topo de
// cada PDF exportado. Se não existir, o app mostra o nome (APP_NAME) em texto.
// Coloque um PNG em web/public/brand/logo.png ou aponte DCEXPORT_LOGO_PATH.
export const LOGO_PATH = process.env.DCEXPORT_LOGO_PATH || path.resolve("./web/public/brand/logo.png");
export const HAS_LOGO = fs.existsSync(LOGO_PATH);

fs.mkdirSync(CONFIG_DIR, { recursive: true });

// --- seed de desenvolvimento ---
// Fora de produção, se não houver arquivo de contas ainda, cria um admin de
// teste (dev/dev) para dar pra usar o app na hora. NUNCA roda em produção.
if (!IS_PROD && !process.env.DCEXPORT_HTPASSWD && !fs.existsSync(HTPASSWD_PATH)) {
  const devUser = process.env.DCEXPORT_DEV_USER || "dev";
  const devPass = process.env.DCEXPORT_DEV_PASS || "dev";
  fs.writeFileSync(HTPASSWD_PATH, `${devUser}:${bcrypt.hashSync(devPass, 10)}\n`, { mode: 0o640 });
  fs.writeFileSync(ROLES_PATH, JSON.stringify({ [devUser]: "admin" }, null, 2), { mode: 0o640 });
  console.log(`[dev] Conta de teste criada em ${HTPASSWD_PATH}: usuário "${devUser}" senha "${devPass}" (admin).`);
}
