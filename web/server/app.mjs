// =============================================================================
// App web do Exportador DataCrazy -> PDF.
//
// Fica atrás de um nginx com TLS (ver deploy/). Este processo Node NÃO deve
// ficar exposto direto na internet: escuta só em 127.0.0.1.
//
// Login: valida contra um arquivo .htpasswd gerido pelo app (ver
// web/server/auth.mjs). Papéis admin/user. Uma única chave DataCrazy fica
// guardada no servidor (web/server/settings.mjs) e é usada em nome dos
// usuários — eles nunca a veem.
// =============================================================================

import express from "express";
import session from "express-session";
import rateLimit from "express-rate-limit";
import path from "node:path";
import { fileURLToPath } from "node:url";
import fs from "node:fs";

import {
  checkCredentials, requireAuth, requireAdmin, roleOf, isAdmin,
  listUsers, createUser, setPassword, setRole, deleteUser,
} from "./auth.mjs";
import { getToken, hasToken, setToken, tokenHint } from "./settings.mjs";
import {
  createJob, runJob, listJobsPage, getJob, cancelJob, deleteJob,
  loadJobsFromDisk, zipPathFor,
} from "./jobs.mjs";
import { createDcClient, listInstances, listMultiAttendants, searchConversations } from "../../lib/datacrazy-core.mjs";
import { APP_NAME, HAS_LOGO } from "./config.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || "127.0.0.1";
const IS_PROD = process.env.NODE_ENV === "production";

const SESSION_SECRET = process.env.DCEXPORT_SESSION_SECRET;
if (IS_PROD && !SESSION_SECRET) {
  console.error("DCEXPORT_SESSION_SECRET não definido. Configure essa variável de ambiente antes de rodar em produção.");
  process.exit(1);
}

loadJobsFromDisk();

const app = express();
app.set("view engine", "ejs");
app.set("views", path.join(__dirname, "..", "views"));
app.set("trust proxy", 1); // atrás do nginx

app.use(express.json({ limit: "100kb" }));
app.use(express.urlencoded({ extended: false, limit: "100kb" }));
app.use(express.static(path.join(__dirname, "..", "public")));

app.use(session({
  name: "dcexport.sid",
  secret: SESSION_SECRET || "dev-secret-nao-use-em-producao",
  resave: false,
  saveUninitialized: false,
  cookie: {
    httpOnly: true,
    sameSite: "lax",
    secure: IS_PROD,
    maxAge: 8 * 60 * 60 * 1000, // 8h
  },
}));

// Deixa dados do usuário logado disponíveis para as views.
app.use((req, res, next) => {
  res.locals.appName = APP_NAME;
  res.locals.hasLogo = HAS_LOGO;
  res.locals.username = req.session?.username || null;
  res.locals.isAdmin = req.session?.username ? isAdmin(req.session.username) : false;
  next();
});

// Freio contra tentativa de força bruta nas senhas via este formulário.
const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 15,
  standardHeaders: true,
  legacyHeaders: false,
  message: "Muitas tentativas de login. Aguarde alguns minutos e tente novamente.",
});

// ---------- login ----------
app.get("/login", (req, res) => {
  if (req.session?.username) return res.redirect("/");
  res.render("login", { error: null });
});

app.post("/login", loginLimiter, (req, res) => {
  const { username, password } = req.body || {};
  const ok = checkCredentials(String(username || ""), String(password || ""));
  if (!ok) {
    return res.status(401).render("login", { error: "Usuário ou senha inválidos." });
  }
  req.session.regenerate((err) => {
    if (err) return res.status(500).render("login", { error: "Erro interno. Tente novamente." });
    req.session.username = String(username);
    res.redirect("/");
  });
});

app.post("/logout", (req, res) => {
  req.session.destroy(() => res.redirect("/login"));
});

// ---------- dashboard ----------
app.get("/", requireAuth, (req, res) => {
  res.render("dashboard", { tokenConfigured: hasToken() });
});

// ---------- API (usuário) ----------

// Lista as instâncias usando a chave DataCrazy compartilhada. Qualquer
// usuário logado pode ver a lista para escolher o que exportar.
app.get("/api/instances", requireAuth, async (req, res) => {
  const token = getToken();
  if (!token) return res.status(409).json({ error: "A chave DataCrazy ainda não foi configurada. Peça a um administrador." });
  try {
    const dc = createDcClient(token);
    const instances = await listInstances(dc);
    res.json({ instances });
  } catch (e) {
    res.status(502).json({ error: `Não foi possível buscar as instâncias: ${e.message}` });
  }
});

app.get("/api/search-options", requireAuth, async (req, res) => {
  const token = getToken();
  if (!token) return res.status(409).json({ error: "A chave DataCrazy ainda não foi configurada. Peça a um administrador." });
  try {
    const dc = createDcClient(token);
    const [instances, attendants] = await Promise.all([
      listInstances(dc),
      listMultiAttendants(dc),
    ]);
    res.json({ instances, attendants });
  } catch (e) {
    res.status(502).json({ error: `Não foi possível carregar os filtros: ${e.message}` });
  }
});

function commaParam(value) {
  return String(value || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

// Busca conversas por nome ou telefone (tela "Buscar pessoa").
app.get("/api/search", requireAuth, async (req, res) => {
  const token = getToken();
  if (!token) return res.status(409).json({ error: "A chave DataCrazy ainda não foi configurada. Peça a um administrador." });
  const q = String(req.query.q || "").trim();
  if (q.length < 2) return res.status(400).json({ error: "Digite ao menos 2 caracteres para buscar." });
  const allowedStatuses = new Set(["", "unstarted", "waiting", "opened", "automation", "finished", "error"]);
  const status = String(req.query.status || "").trim();
  const openWindow = String(req.query.openWindow || "all").trim();
  if (!allowedStatuses.has(status)) return res.status(400).json({ error: "Filtro de status inválido." });
  if (openWindow !== "all" && openWindow !== "last24h") return res.status(400).json({ error: "Filtro de janela inválido." });
  try {
    const dc = createDcClient(token);
    const results = await searchConversations(dc, {
      search: q,
      status,
      openWindow,
      instanceIds: commaParam(req.query.instanceIds),
      attendantIds: commaParam(req.query.attendantIds),
      departmentIds: commaParam(req.query.departmentIds),
    });
    const departments = [];
    const seenDepartments = new Set();
    for (const result of results) {
      const dept = result.department;
      if (!dept?.id || seenDepartments.has(dept.id)) continue;
      seenDepartments.add(dept.id);
      departments.push(dept);
    }
    res.json({ results, departments });
  } catch (e) {
    res.status(502).json({ error: `Não foi possível buscar: ${e.message}` });
  }
});

app.get("/api/jobs", requireAuth, (req, res) => {
  const page = Number(req.query.page || 1);
  const pageSize = Number(req.query.pageSize || 10);
  res.json(listJobsPage(req.session.username, page, pageSize));
});

app.post("/api/jobs", requireAuth, (req, res) => {
  const token = getToken();
  if (!token) return res.status(409).json({ error: "A chave DataCrazy ainda não foi configurada. Peça a um administrador." });

  const person = req.body?.person;
  if (person && person.conversationId) {
    const label = `${person.conversationName || "Pessoa"}${person.phone ? " (" + person.phone + ")" : ""}`;
    const job = createJob({
      username: req.session.username,
      instanceSelection: {
        type: "conversation",
        conversationId: String(person.conversationId),
        conversationName: String(person.conversationName || ""),
        instanceId: String(person.instanceId || ""),
        instanceName: String(person.instanceName || ""),
        phone: String(person.phone || ""),
        dateFrom: person.dateFrom ? String(person.dateFrom) : null,
        dateTo: person.dateTo ? String(person.dateTo) : null,
      },
      instanceLabel: label,
      downloadAttachments: person.downloadAttachments !== false,
    });
    runJob(job, token);
    return res.status(201).json({ job });
  }

  const all = !!req.body?.all;
  const ids = Array.isArray(req.body?.instanceIds) ? req.body.instanceIds.map(String) : [];
  const instanceLabel = String(req.body?.instanceLabel || (all ? "Todas as instâncias" : `${ids.length} instância(s)`));

  if (!all && ids.length === 0) return res.status(400).json({ error: "Escolha ao menos uma instância." });

  const job = createJob({
    username: req.session.username,
    instanceSelection: all ? { all: true } : { ids },
    instanceLabel,
    downloadAttachments: req.body?.downloadAttachments !== false,
  });
  runJob(job, token);
  res.status(201).json({ job });
});

app.post("/api/jobs/:id/resume", requireAuth, (req, res) => {
  const job = getJob(req.session.username, req.params.id);
  if (!job) return res.status(404).json({ error: "Exportação não encontrada." });
  if (job.status !== "erro" && job.status !== "interrompida") {
    return res.status(409).json({ error: "Essa exportação não pode ser retomada no estado atual." });
  }
  const token = getToken();
  if (!token) return res.status(409).json({ error: "A chave DataCrazy ainda não foi configurada. Peça a um administrador." });
  runJob(job, token);
  res.json({ job });
});

app.post("/api/jobs/:id/cancel", requireAuth, (req, res) => {
  const job = getJob(req.session.username, req.params.id);
  if (!job) return res.status(404).json({ error: "Exportação não encontrada." });
  try {
    cancelJob(job);
    res.json({ job });
  } catch (e) {
    res.status(409).json({ error: e.message });
  }
});

app.delete("/api/jobs/:id", requireAuth, (req, res) => {
  const job = getJob(req.session.username, req.params.id);
  if (!job) return res.status(404).json({ error: "Exportação não encontrada." });
  try {
    deleteJob(job);
    res.json({ ok: true });
  } catch (e) {
    res.status(409).json({ error: e.message });
  }
});

app.get("/jobs/:id/download", requireAuth, (req, res) => {
  const job = getJob(req.session.username, req.params.id);
  if (!job) return res.status(404).send("Exportação não encontrada.");
  const zipPath = zipPathFor(job);
  if (!job.zipReady || !fs.existsSync(zipPath)) {
    return res.status(409).send("O arquivo ainda não está pronto.");
  }
  const downloadName = `conversas-datacrazy_${job.instanceLabel.replace(/[^a-zA-Z0-9-_]+/g, "_")}_${job.id.slice(0, 8)}.zip`;
  res.download(zipPath, downloadName);
});

// ---------- painel de admin ----------
app.get("/admin", requireAuth, requireAdmin, (req, res) => {
  res.render("admin", {
    users: listUsers(),
    tokenConfigured: hasToken(),
    tokenHint: tokenHint(),
  });
});

app.post("/api/admin/token", requireAuth, requireAdmin, async (req, res) => {
  const token = String(req.body?.token || "").trim();
  if (!token) return res.status(400).json({ error: "Cole a chave DataCrazy." });
  // valida a chave contra a API antes de salvar, para não guardar algo errado
  try {
    const dc = createDcClient(token);
    await listInstances(dc);
  } catch (e) {
    return res.status(502).json({ error: `A chave não foi aceita pela DataCrazy: ${e.message}` });
  }
  try {
    setToken(token);
    res.json({ ok: true, tokenHint: tokenHint() });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.get("/api/admin/users", requireAuth, requireAdmin, (req, res) => {
  res.json({ users: listUsers() });
});

app.post("/api/admin/users", requireAuth, requireAdmin, async (req, res) => {
  const username = String(req.body?.username || "").trim();
  const password = String(req.body?.password || "");
  const role = req.body?.role === "admin" ? "admin" : "user";
  try {
    await createUser(username, password, role);
    res.status(201).json({ ok: true });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

app.post("/api/admin/users/:username/password", requireAuth, requireAdmin, async (req, res) => {
  const password = String(req.body?.password || "");
  try {
    await setPassword(req.params.username, password);
    res.json({ ok: true });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

app.post("/api/admin/users/:username/role", requireAuth, requireAdmin, async (req, res) => {
  const role = req.body?.role === "admin" ? "admin" : "user";
  try {
    await setRole(req.params.username, role, req.session.username);
    res.json({ ok: true });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

app.delete("/api/admin/users/:username", requireAuth, requireAdmin, async (req, res) => {
  try {
    await deleteUser(req.params.username, req.session.username);
    res.json({ ok: true });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

app.listen(PORT, HOST, () => {
  console.log(`Exportador DataCrazy (web) rodando em http://${HOST}:${PORT}`);
});
