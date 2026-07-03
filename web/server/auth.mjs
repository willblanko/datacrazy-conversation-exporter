// =============================================================================
// Autenticação e gerência de contas.
//
// As contas ficam num arquivo no formato .htpasswd (o mesmo do Apache/nginx),
// gerido pelo próprio app: a tela de admin cria/remove/troca senha, gravando
// nesse arquivo. Por padrão ele fica na pasta de config do app; opcionalmente
// você pode apontar para um .htpasswd já existente de outra aplicação para
// compartilhar as contas (ver config.mjs / docs/DEPLOY.md).
//
// Por cima das contas há uma camada de PAPÉIS (admin/user) guardada num
// arquivo à parte (roles.json), que só vale para este app. "user" pode
// exportar conversas; "admin" também gerencia contas e configura a chave
// DataCrazy.
//
// O app roda como um usuário de sistema sem privilégios; ele só precisa de
// permissão de leitura/escrita no arquivo .htpasswd e na pasta de config.
// Não usa root, PAM nem sudo.
// =============================================================================

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import bcrypt from "bcryptjs";
import apacheMd5 from "apache-md5";

const USERNAME_RE = /^[a-zA-Z0-9._@-]{1,64}$/;

// Caminhos configuráveis (ver web/server/config.mjs para os defaults).
import { HTPASSWD_PATH, ROLES_PATH, ADMIN_BOOTSTRAP, HTPASSWD_FORMAT } from "./config.mjs";

// Serializa escritas no htpasswd/roles para não corromper em concorrência.
let writeChain = Promise.resolve();
function withWriteLock(fn) {
  const run = writeChain.then(fn, fn);
  // não deixa uma rejeição travar a corrente para as próximas escritas
  writeChain = run.then(() => {}, () => {});
  return run;
}

// ---------- htpasswd ----------
function readHtpasswdRaw() {
  try {
    return fs.readFileSync(HTPASSWD_PATH, "utf8");
  } catch (e) {
    if (e.code === "ENOENT") return "";
    throw e;
  }
}

// Retorna Map<username, hash>. Ignora linhas em branco/comentário.
export function parseHtpasswd() {
  const map = new Map();
  for (const line of readHtpasswdRaw().split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const idx = trimmed.indexOf(":");
    if (idx <= 0) continue;
    const user = trimmed.slice(0, idx);
    const hash = trimmed.slice(idx + 1);
    map.set(user, hash);
  }
  return map;
}

function writeHtpasswd(map) {
  const lines = [...map.entries()].map(([u, h]) => `${u}:${h}`);
  const content = lines.join("\n") + (lines.length ? "\n" : "");
  // Grava NO LUGAR (mesmo inode), de propósito. Se você apontar
  // DCEXPORT_HTPASSWD para um .htpasswd já usado por outra app (ex: um nginx
  // com Basic Auth), esse arquivo tem um dono/grupo/permissão que aquele
  // serviço precisa para lê-lo. Um rename atômico criaria um arquivo novo com
  // o dono/permissão do usuário do app, e o outro serviço perderia a leitura.
  // Escrevendo no mesmo inode, dono e permissões são preservados. O conteúdo
  // é montado inteiro em memória antes, então a escrita é única e rápida; e
  // withWriteLock() serializa as escritas para não haver concorrência.
  fs.writeFileSync(HTPASSWD_PATH, content);
}

// Gera um hash de senha para o .htpasswd. bcrypt por padrão; apr1 é uma opção
// para máxima compatibilidade com nginx antigos (ver config.mjs).
function hashPassword(password) {
  if (HTPASSWD_FORMAT === "apr1") {
    return apacheMd5(password); // $apr1$... (suporte nativo do nginx)
  }
  return bcrypt.hashSync(password, 10); // $2b$... (nginx 1.24 + Ubuntu moderno)
}

// Verifica a senha contra um hash de htpasswd, detectando o formato.
function verifyHash(password, hash) {
  if (!hash) return false;
  try {
    if (hash.startsWith("$2y$") || hash.startsWith("$2a$") || hash.startsWith("$2b$")) {
      // bcryptjs entende $2y$ como $2a$; normaliza para não recusar hashes do htpasswd
      const normalized = hash.startsWith("$2y$") ? "$2a$" + hash.slice(4) : hash;
      return bcrypt.compareSync(password, normalized);
    }
    if (hash.startsWith("$apr1$")) {
      return apacheMd5(password, hash) === hash;
    }
    if (hash.startsWith("{SHA}")) {
      const digest = crypto.createHash("sha1").update(password).digest("base64");
      return `{SHA}${digest}` === hash;
    }
    // formato desconhecido (crypt DES legado etc.): não arriscamos aceitar
    return false;
  } catch {
    return false;
  }
}

// ---------- papéis (roles.json) ----------
function readRoles() {
  try {
    return JSON.parse(fs.readFileSync(ROLES_PATH, "utf8"));
  } catch {
    return {};
  }
}
function writeRoles(roles) {
  fs.mkdirSync(path.dirname(ROLES_PATH), { recursive: true });
  const tmp = ROLES_PATH + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(roles, null, 2), { mode: 0o640 });
  fs.renameSync(tmp, ROLES_PATH);
}

// Papel efetivo: roles.json manda; senão, se estiver na lista de bootstrap
// (env DCEXPORT_ADMINS) é admin; senão, "user".
export function roleOf(username) {
  const roles = readRoles();
  if (roles[username] === "admin" || roles[username] === "user") return roles[username];
  if (ADMIN_BOOTSTRAP.includes(username)) return "admin";
  return "user";
}

export function isAdmin(username) {
  return roleOf(username) === "admin";
}

// Lista usuários (do htpasswd) com o papel de cada um.
export function listUsers() {
  const users = [...parseHtpasswd().keys()];
  // inclui também quem está no bootstrap mas por acaso ainda não tem senha
  for (const a of ADMIN_BOOTSTRAP) if (!users.includes(a)) users.push(a);
  return users.sort().map((username) => ({ username, role: roleOf(username), hasPassword: parseHtpasswd().has(username) }));
}

function countAdmins() {
  return listUsers().filter((u) => u.role === "admin").length;
}

// ---------- validação de login ----------
export function checkCredentials(username, password) {
  if (!username || !password || !USERNAME_RE.test(username)) return false;
  const hash = parseHtpasswd().get(username);
  return verifyHash(password, hash);
}

// ---------- operações de admin ----------
export function createUser(username, password, role = "user") {
  if (!USERNAME_RE.test(username)) throw new Error("Nome de usuário inválido (use letras, números, . _ -, até 32).");
  if (!password || password.length < 6) throw new Error("A senha precisa ter ao menos 6 caracteres.");
  if (role !== "admin" && role !== "user") throw new Error("Papel inválido.");
  return withWriteLock(() => {
    const map = parseHtpasswd();
    if (map.has(username)) throw new Error("Já existe um usuário com esse nome.");
    map.set(username, hashPassword(password));
    writeHtpasswd(map);
    const roles = readRoles();
    roles[username] = role;
    writeRoles(roles);
  });
}

export function setPassword(username, password) {
  if (!password || password.length < 6) throw new Error("A senha precisa ter ao menos 6 caracteres.");
  return withWriteLock(() => {
    const map = parseHtpasswd();
    if (!map.has(username)) throw new Error("Usuário não encontrado.");
    map.set(username, hashPassword(password));
    writeHtpasswd(map);
  });
}

export function setRole(username, role, actingUser) {
  if (role !== "admin" && role !== "user") throw new Error("Papel inválido.");
  return withWriteLock(() => {
    // não deixa remover o último admin (senão ninguém mais gerencia)
    if (role === "user" && roleOf(username) === "admin" && countAdmins() <= 1) {
      throw new Error("Não é possível rebaixar o último administrador.");
    }
    const roles = readRoles();
    roles[username] = role;
    writeRoles(roles);
  });
}

export function deleteUser(username, actingUser) {
  if (username === actingUser) throw new Error("Você não pode remover a própria conta.");
  return withWriteLock(() => {
    if (roleOf(username) === "admin" && countAdmins() <= 1) {
      throw new Error("Não é possível remover o último administrador.");
    }
    const map = parseHtpasswd();
    map.delete(username);
    writeHtpasswd(map);
    const roles = readRoles();
    delete roles[username];
    writeRoles(roles);
  });
}

// ---------- middlewares ----------
export function requireAuth(req, res, next) {
  if (req.session?.username) return next();
  if (req.path.startsWith("/api/")) return res.status(401).json({ error: "Não autenticado." });
  return res.redirect("/login");
}

export function requireAdmin(req, res, next) {
  if (req.session?.username && isAdmin(req.session.username)) return next();
  if (req.path.startsWith("/api/")) return res.status(403).json({ error: "Acesso restrito a administradores." });
  return res.status(403).send("Acesso restrito a administradores.");
}
