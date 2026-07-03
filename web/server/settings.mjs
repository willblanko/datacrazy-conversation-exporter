// =============================================================================
// Chave DataCrazy única, compartilhada por todos os usuários.
//
// Guardada num arquivo do servidor (permissão 600), configurada só pelo
// admin. Os usuários comuns nunca veem nem digitam a chave — o servidor a usa
// em nome deles ao exportar. Assim uma única chave da conta DataCrazy atende
// todos os usuários da instalação.
// =============================================================================

import fs from "node:fs";
import path from "node:path";
import { TOKEN_PATH } from "./config.mjs";

export function getToken() {
  try {
    const t = fs.readFileSync(TOKEN_PATH, "utf8").trim();
    return t || null;
  } catch {
    return null;
  }
}

export function hasToken() {
  return !!getToken();
}

export function setToken(token) {
  const t = String(token || "").trim();
  if (!t) throw new Error("Token vazio.");
  fs.mkdirSync(path.dirname(TOKEN_PATH), { recursive: true });
  const tmp = TOKEN_PATH + ".tmp";
  fs.writeFileSync(tmp, t, { mode: 0o600 });
  fs.renameSync(tmp, TOKEN_PATH);
}

export function clearToken() {
  try { fs.unlinkSync(TOKEN_PATH); } catch { /* já não existe */ }
}

// Uma "dica" segura para o admin conferir que configurou a chave certa, sem
// revelar a chave inteira (mostra só os últimos 4 caracteres).
export function tokenHint() {
  const t = getToken();
  if (!t) return null;
  const tail = t.slice(-4);
  return `••••${tail}`;
}
