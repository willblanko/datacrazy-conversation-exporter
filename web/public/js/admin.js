(function () {
  "use strict";

  const ME = window.__ME__;

  function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, (c) => ({
      "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
    }[c]));
  }
  function msg(el, text, ok) {
    el.innerHTML = text ? `<div class="${ok ? "ok-box" : "error-box"}">${escapeHtml(text)}</div>` : "";
  }

  // ---------- token ----------
  const tokenInput = document.getElementById("token");
  const btnSalvarToken = document.getElementById("btn-salvar-token");
  const tokenMsg = document.getElementById("token-msg");
  const tokenStatus = document.getElementById("token-status");

  btnSalvarToken.addEventListener("click", async () => {
    const token = tokenInput.value.trim();
    msg(tokenMsg, "");
    if (!token) return msg(tokenMsg, "Cole a chave antes de salvar.", false);
    btnSalvarToken.disabled = true;
    btnSalvarToken.textContent = "Validando com a DataCrazy...";
    try {
      const res = await fetch("/api/admin/token", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Falha ao salvar a chave.");
      tokenInput.value = "";
      msg(tokenMsg, "Chave validada e salva com sucesso.", true);
      tokenStatus.innerHTML = `Status: <strong style="color:var(--ok)">configurada</strong> (${escapeHtml(data.tokenHint || "")}). Para trocar, cole uma nova chave abaixo.`;
    } catch (e) {
      msg(tokenMsg, e.message, false);
    } finally {
      btnSalvarToken.disabled = false;
      btnSalvarToken.textContent = "Validar e salvar chave";
    }
  });

  // ---------- usuários ----------
  const usersBody = document.getElementById("users-body");
  const usersMsg = document.getElementById("users-msg");

  function userRow(u) {
    const isMe = u.username === ME;
    const roleLabel = u.role === "admin" ? "Administrador" : "Usuário";
    const toggleRole = u.role === "admin" ? "user" : "admin";
    const toggleLabel = u.role === "admin" ? "Tornar usuário" : "Tornar admin";
    return `<tr data-user="${escapeHtml(u.username)}">
      <td><strong>${escapeHtml(u.username)}</strong>${isMe ? ' <span class="muted">(você)</span>' : ""}</td>
      <td><span class="badge ${u.role === "admin" ? "concluida" : "na_fila"}">${roleLabel}</span></td>
      <td>
        <button type="button" class="btn small secondary act-role" data-role="${toggleRole}">${toggleLabel}</button>
        <button type="button" class="btn small secondary act-pass">Trocar senha</button>
        <button type="button" class="btn small act-del" ${isMe ? "disabled" : ""}>Remover</button>
      </td>
    </tr>`;
  }

  async function loadUsers() {
    const res = await fetch("/api/admin/users");
    if (!res.ok) return;
    const data = await res.json();
    usersBody.innerHTML = (data.users || []).map(userRow).join("");
  }

  usersBody.addEventListener("click", async (ev) => {
    const tr = ev.target.closest("tr[data-user]");
    if (!tr) return;
    const username = tr.dataset.user;
    msg(usersMsg, "");

    if (ev.target.classList.contains("act-role")) {
      const role = ev.target.dataset.role;
      await apiUser(`/api/admin/users/${encodeURIComponent(username)}/role`, "POST", { role });
    } else if (ev.target.classList.contains("act-pass")) {
      const password = prompt(`Nova senha para "${username}" (mínimo 6 caracteres):`);
      if (password == null) return;
      await apiUser(`/api/admin/users/${encodeURIComponent(username)}/password`, "POST", { password });
    } else if (ev.target.classList.contains("act-del")) {
      if (!confirm(`Remover o usuário "${username}"? Ele perderá o acesso ao exportador.`)) return;
      await apiUser(`/api/admin/users/${encodeURIComponent(username)}`, "DELETE");
    }
  });

  async function apiUser(url, method, body) {
    try {
      const res = await fetch(url, {
        method,
        headers: body ? { "Content-Type": "application/json" } : undefined,
        body: body ? JSON.stringify(body) : undefined,
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Falha na operação.");
      msg(usersMsg, "Feito.", true);
      await loadUsers();
    } catch (e) {
      msg(usersMsg, e.message, false);
    }
  }

  // ---------- criar usuário ----------
  const btnCriar = document.getElementById("btn-criar-usuario");
  const createMsg = document.getElementById("create-msg");

  btnCriar.addEventListener("click", async () => {
    msg(createMsg, "");
    const username = document.getElementById("new-username").value.trim();
    const password = document.getElementById("new-password").value;
    const role = document.getElementById("new-role").value;
    if (!username || !password) return msg(createMsg, "Preencha usuário e senha.", false);
    btnCriar.disabled = true;
    try {
      const res = await fetch("/api/admin/users", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ username, password, role }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Falha ao criar usuário.");
      document.getElementById("new-username").value = "";
      document.getElementById("new-password").value = "";
      msg(createMsg, `Usuário "${username}" criado.`, true);
      await loadUsers();
    } catch (e) {
      msg(createMsg, e.message, false);
    } finally {
      btnCriar.disabled = false;
    }
  });

  loadUsers();
})();
