(function () {
  "use strict";

  const STATUS_LABEL = {
    na_fila: "Na fila", executando: "Executando", concluida: "Concluída",
    erro: "Erro", interrompida: "Interrompida",
  };

  const btnBuscar = document.getElementById("btn-buscar");
  const instancesWrap = document.getElementById("instances-wrap");
  const instanceList = document.getElementById("instance-list");
  const btnExportar = document.getElementById("btn-exportar");
  const newJobError = document.getElementById("new-job-error");
  const jobsBody = document.getElementById("jobs-body");
  const noJobs = document.getElementById("no-jobs");

  // paginação da lista de exportações
  const pager = document.getElementById("jobs-pager");
  const pageInfo = document.getElementById("page-info");
  const btnPrev = document.getElementById("btn-prev");
  const btnNext = document.getElementById("btn-next");
  const pageSizeSel = document.getElementById("page-size");
  let currentPage = 1;
  let pageSize = 10;

  function showError(container, msg) {
    container.innerHTML = msg ? `<div class="error-box">${escapeHtml(msg)}</div>` : "";
  }
  function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, (c) => ({
      "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
    }[c]));
  }
  function formatBytes(bytes) {
    const n = Number(bytes || 0);
    if (!n) return "0 B";
    const units = ["B", "KB", "MB", "GB", "TB"];
    const exponent = Math.min(Math.floor(Math.log(n) / Math.log(1024)), units.length - 1);
    const value = n / (1024 ** exponent);
    const digits = value >= 10 || exponent === 0 ? 0 : 1;
    return `${value.toLocaleString("pt-BR", { minimumFractionDigits: digits, maximumFractionDigits: digits })} ${units[exponent]}`;
  }

  if (btnBuscar) {
    btnBuscar.addEventListener("click", async () => {
      showError(newJobError, "");
      btnBuscar.disabled = true;
      btnBuscar.textContent = "Carregando...";
      try {
        const res = await fetch("/api/instances");
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || "Falha ao carregar instâncias.");
        renderInstances(data.instances || []);
      } catch (e) {
        showError(newJobError, e.message);
      } finally {
        btnBuscar.disabled = false;
        btnBuscar.textContent = "Carregar instâncias para exportação total";
      }
    });
  }

  function renderInstances(instances) {
    instanceList.innerHTML = "";
    const allLabel = document.createElement("label");
    allLabel.innerHTML = `<input type="checkbox" id="inst-all" checked /> <strong>Todas as instâncias</strong>`;
    instanceList.appendChild(allLabel);

    const individualWrap = document.createElement("div");
    individualWrap.style.marginTop = "6px";
    individualWrap.style.paddingLeft = "20px";
    instances.forEach((inst) => {
      const label = document.createElement("label");
      label.innerHTML = `<input type="checkbox" class="inst-item" value="${escapeHtml(inst.id)}" data-name="${escapeHtml(inst.name)}" disabled /> ${escapeHtml(inst.name)}`;
      individualWrap.appendChild(label);
    });
    instanceList.appendChild(individualWrap);

    const allCheckbox = document.getElementById("inst-all");
    const itemCheckboxes = individualWrap.querySelectorAll(".inst-item");
    allCheckbox.addEventListener("change", () => {
      itemCheckboxes.forEach((cb) => { cb.disabled = allCheckbox.checked; if (allCheckbox.checked) cb.checked = false; });
    });

    instancesWrap.style.display = "";
  }

  if (btnExportar) {
    btnExportar.addEventListener("click", async () => {
      showError(newJobError, "");
      const allCheckbox = document.getElementById("inst-all");
      const all = !!(allCheckbox && allCheckbox.checked);
      let instanceIds = [];
      let instanceLabel = "Todas as instâncias";
      if (!all) {
        const checked = [...document.querySelectorAll(".inst-item:checked")];
        instanceIds = checked.map((cb) => cb.value);
        instanceLabel = checked.map((cb) => cb.dataset.name).join(", ") || "Nenhuma";
        if (instanceIds.length === 0) return showError(newJobError, "Escolha ao menos uma instância, ou marque \"Todas as instâncias\".");
      }

      btnExportar.disabled = true;
      btnExportar.textContent = "Iniciando...";
      try {
        const bulkDownloadCb = document.getElementById("bulk-download-attachments");
        const downloadAttachments = !bulkDownloadCb || bulkDownloadCb.checked;
        const res = await fetch("/api/jobs", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ all, instanceIds, instanceLabel, downloadAttachments }),
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || "Falha ao iniciar exportação.");
        instancesWrap.style.display = "none";
        currentPage = 1;
        await refreshJobs();
      } catch (e) {
        showError(newJobError, e.message);
      } finally {
        btnExportar.disabled = false;
        btnExportar.textContent = "Iniciar exportação total";
      }
    });
  }

  function actionsHtml(job) {
    // Em andamento/na fila: só dá pra interromper (não baixar/excluir ainda).
    if (job.status === "executando" || job.status === "na_fila") {
      return `<button type="button" class="btn small secondary btn-cancel" data-job-id="${job.id}">Interromper</button>`;
    }
    const parts = [];
    if (job.status === "concluida" && job.zipReady) {
      parts.push(`<a class="btn small" href="/jobs/${job.id}/download">Baixar .zip</a>`);
    }
    if (job.status === "erro" || job.status === "interrompida") {
      parts.push(`<button type="button" class="btn small secondary btn-resume" data-job-id="${job.id}">Continuar</button>`);
    }
    parts.push(`<button type="button" class="btn small danger btn-delete" data-job-id="${job.id}">Excluir</button>`);
    return parts.join(" ");
  }

  function jobRowHtml(job) {
    const pct = job.total ? Math.round((100 * job.done) / job.total) : 0;
    let rows = `<tr data-job-id="${job.id}">
      <td>${escapeHtml(job.instanceLabel)}</td>
      <td><span class="badge ${job.status}">${STATUS_LABEL[job.status] || job.status}</span></td>
      <td>
        <div class="progress-track"><div class="progress-fill" style="width:${pct}%"></div></div>
        <span class="muted">${job.done}/${job.total} (ok=${job.ok} pulados=${job.skipped} erros=${job.fail})</span>
      </td>
      <td class="muted job-size">${formatBytes(job.sizeBytes)}</td>
      <td class="muted">${new Date(job.createdAt).toLocaleString("pt-BR")}</td>
      <td class="job-actions">${actionsHtml(job)}</td>
    </tr>`;
    if (job.error) {
      rows += `<tr class="job-error-row" data-job-error-for="${job.id}"><td colspan="6"><div class="error-box">${escapeHtml(job.error)}</div></td></tr>`;
    }
    return rows;
  }

  function renderPagination(data) {
    if (!pager) return;
    if (!data.total) { pager.style.display = "none"; return; }
    pager.style.display = "flex";
    pageInfo.textContent = `Página ${data.page} de ${data.totalPages} (${data.total} no total)`;
    btnPrev.disabled = data.page <= 1;
    btnNext.disabled = data.page >= data.totalPages;
  }

  async function refreshJobs() {
    const res = await fetch(`/api/jobs?page=${currentPage}&pageSize=${pageSize}`);
    if (!res.ok) return;
    const data = await res.json();
    // a página pode ter mudado no servidor (ex.: última exportação excluída)
    if (data.page && data.page !== currentPage) currentPage = data.page;
    const jobs = data.jobs || [];
    noJobs.style.display = data.total ? "none" : "";
    jobsBody.innerHTML = jobs.map(jobRowHtml).join("");
    renderPagination(data);
  }

  if (pageSizeSel) {
    pageSizeSel.addEventListener("change", () => {
      pageSize = Number(pageSizeSel.value) || 10;
      currentPage = 1;
      refreshJobs();
    });
  }
  if (btnPrev) btnPrev.addEventListener("click", () => { if (currentPage > 1) { currentPage--; refreshJobs(); } });
  if (btnNext) btnNext.addEventListener("click", () => { currentPage++; refreshJobs(); });

  jobsBody.addEventListener("click", async (ev) => {
    const resumeBtn = ev.target.closest(".btn-resume");
    const cancelBtn = ev.target.closest(".btn-cancel");
    const deleteBtn = ev.target.closest(".btn-delete");

    if (resumeBtn) {
      resumeBtn.disabled = true;
      resumeBtn.textContent = "Retomando...";
      try {
        const res = await fetch(`/api/jobs/${resumeBtn.dataset.jobId}/resume`, { method: "POST" });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || "Falha ao continuar exportação.");
      } catch (e) { alert(e.message); }
      await refreshJobs();
    } else if (cancelBtn) {
      if (!confirm("Interromper esta exportação?\n\nVocê poderá continuar depois, de onde parou.")) return;
      cancelBtn.disabled = true;
      cancelBtn.textContent = "Interrompendo...";
      try {
        const res = await fetch(`/api/jobs/${cancelBtn.dataset.jobId}/cancel`, { method: "POST" });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || "Falha ao interromper.");
      } catch (e) { alert(e.message); }
      await refreshJobs();
    } else if (deleteBtn) {
      if (!confirm("Excluir esta exportação do servidor?\n\nEsta ação é IRREVERSÍVEL: os PDFs, anexos e o .zip serão apagados do servidor e não poderão ser recuperados.")) return;
      deleteBtn.disabled = true;
      try {
        const res = await fetch(`/api/jobs/${deleteBtn.dataset.jobId}`, { method: "DELETE" });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || "Falha ao excluir.");
      } catch (e) { alert(e.message); }
      await refreshJobs();
    }
  });

  refreshJobs();
  setInterval(refreshJobs, 4000);
  
// ---------- Buscar pessoa ----------
  const searchInput = document.getElementById("search-input");
  const btnSearch = document.getElementById("btn-search");
  const searchStatus = document.getElementById("search-status");
  const searchOpenWindow = document.getElementById("search-open-window");
  const searchInstance = document.getElementById("search-instance");
  const searchAttendant = document.getElementById("search-attendant");
  const searchDepartment = document.getElementById("search-department");
  const departmentHint = document.getElementById("department-hint");
  const searchResults = document.getElementById("search-results");
  const searchError = document.getElementById("search-error");
  const personExportWrap = document.getElementById("person-export-wrap");
  const personSelectedLabel = document.getElementById("person-selected-label");
  const personDateFrom = document.getElementById("person-date-from");
  const personDateTo = document.getElementById("person-date-to");
  const btnExportPerson = document.getElementById("btn-export-person");
  const btnCancelPerson = document.getElementById("btn-cancel-person");

  let selectedPerson = null;
  const departmentOptions = new Map();

  function optionHtml(value, label) {
    return `<option value="${escapeHtml(value)}">${escapeHtml(label)}</option>`;
  }

  function fillSelect(select, rows, fallbackLabel) {
    if (!select) return;
    const options = [optionHtml("", fallbackLabel)];
    rows.forEach((row) => options.push(optionHtml(row.id, row.name)));
    select.innerHTML = options.join("");
  }

  async function loadSearchOptions() {
    if (!searchInstance || searchInstance.disabled) return;
    try {
      const res = await fetch("/api/search-options");
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Falha ao carregar filtros.");
      fillSelect(searchInstance, data.instances || [], "Todas");
      fillSelect(searchAttendant, data.attendants || [], "Todos");
    } catch (e) {
      showError(searchError, e.message);
    }
  }

  function selectedFilterValue(select) {
    return select && select.value ? select.value : "";
  }

  function searchUrl(q) {
    const params = new URLSearchParams({ q });
    const status = selectedFilterValue(searchStatus);
    const openWindow = selectedFilterValue(searchOpenWindow) || "all";
    const instanceId = selectedFilterValue(searchInstance);
    const attendantId = selectedFilterValue(searchAttendant);
    const departmentId = selectedFilterValue(searchDepartment);
    if (status) params.set("status", status);
    params.set("openWindow", openWindow);
    if (instanceId) params.set("instanceIds", instanceId);
    if (attendantId) params.set("attendantIds", attendantId);
    if (departmentId) params.set("departmentIds", departmentId);
    return `/api/search?${params.toString()}`;
  }

  function updateDepartmentOptions(departments) {
    if (!searchDepartment) return;
    (departments || []).forEach((dept) => {
      if (dept?.id && !departmentOptions.has(dept.id)) departmentOptions.set(dept.id, dept.name || dept.id);
    });
    const current = searchDepartment.value;
    const rows = [...departmentOptions].map(([id, name]) => ({ id, name }));
    fillSelect(searchDepartment, rows, "Todos encontrados");
    searchDepartment.disabled = rows.length === 0;
    if (current && departmentOptions.has(current)) searchDepartment.value = current;
    if (departmentHint) {
      departmentHint.textContent = rows.length
        ? "Departamento derivado dos resultados já encontrados nesta busca."
        : "O filtro de departamento aparece depois da primeira busca, com os departamentos encontrados.";
    }
  }

  async function runSearch() {
    const q = (searchInput.value || "").trim();
    showError(searchError, "");
    searchResults.innerHTML = "";
    personExportWrap.style.display = "none";
    selectedPerson = null;
    if (q.length < 2) return showError(searchError, "Digite ao menos 2 caracteres.");
    btnSearch.disabled = true;
    btnSearch.textContent = "Buscando...";
    try {
      const res = await fetch(searchUrl(q));
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Falha ao buscar.");
      updateDepartmentOptions(data.departments || []);
      renderSearchResults(data.results || []);
    } catch (e) {
      showError(searchError, e.message);
    } finally {
      btnSearch.disabled = false;
      btnSearch.textContent = "Buscar";
    }
  }

  const SEARCH_STATUS_LABEL = {
    unstarted: "Sem atendimento",
    waiting: "Aguardando",
    opened: "Aberta",
    automation: "Automação",
    finished: "Finalizada",
    error: "Erro",
  };

  function renderSearchResults(results) {
    if (results.length === 0) {
      searchResults.innerHTML = `<p class="muted">Nenhum resultado encontrado.</p>`;
      return;
    }
    const list = document.createElement("div");
    results.forEach((r) => {
      const item = document.createElement("div");
      item.className = "search-result";
      const meta = [
        r.phone || "sem telefone",
        r.instanceName,
        SEARCH_STATUS_LABEL[r.status] || (r.finished ? "Finalizada" : ""),
        r.department?.name ? `Depto: ${r.department.name}` : "",
        r.threadCode ? `#${r.threadCode}` : "",
      ].filter(Boolean).join(" - ");
      const date = r.lastMessageDate ? new Date(r.lastMessageDate).toLocaleString("pt-BR") : "";
      item.innerHTML = `<strong>${escapeHtml(r.name)}</strong>` +
        `<span class="muted">${escapeHtml(meta)}</span>` +
        (date ? `<span class="muted">Última mensagem: ${escapeHtml(date)}</span>` : "");
      item.addEventListener("click", () => selectPerson(r));
      list.appendChild(item);
    });
    searchResults.innerHTML = "";
    searchResults.appendChild(list);
  }

  function selectPerson(r) {
    selectedPerson = r;
    personSelectedLabel.textContent = `Selecionado: ${r.name}${r.phone ? " (" + r.phone + ")" : ""} — ${r.instanceName}`;
    personDateFrom.value = "";
    personDateTo.value = "";
    personExportWrap.style.display = "";
  }

  if (btnSearch) {
    loadSearchOptions();
    btnSearch.addEventListener("click", runSearch);
    searchInput.addEventListener("keydown", (ev) => {
      if (ev.key === "Enter") { ev.preventDefault(); runSearch(); }
    });
    [searchStatus, searchOpenWindow, searchInstance, searchAttendant, searchDepartment]
      .filter(Boolean)
      .forEach((select) => select.addEventListener("change", () => {
        if ((searchInput.value || "").trim().length >= 2) runSearch();
      }));
  }

  if (btnCancelPerson) {
    btnCancelPerson.addEventListener("click", () => {
      selectedPerson = null;
      personExportWrap.style.display = "none";
    });
  }

  if (btnExportPerson) {
    btnExportPerson.addEventListener("click", async () => {
      if (!selectedPerson) return;
      showError(searchError, "");
      btnExportPerson.disabled = true;
      btnExportPerson.textContent = "Iniciando...";
      try {
        const res = await fetch("/api/jobs", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            person: {
              conversationId: selectedPerson.id,
              conversationName: selectedPerson.name,
              instanceId: selectedPerson.instanceId,
              instanceName: selectedPerson.instanceName,
              phone: selectedPerson.phone,
              dateFrom: personDateFrom.value || null,
              dateTo: personDateTo.value || null,
              downloadAttachments: document.getElementById("person-download-attachments").checked,
            },
          }),
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || "Falha ao iniciar exportação.");
        personExportWrap.style.display = "none";
        searchResults.innerHTML = "";
        searchInput.value = "";
        currentPage = 1;
        await refreshJobs();
      } catch (e) {
        showError(searchError, e.message);
      } finally {
        btnExportPerson.disabled = false;
        btnExportPerson.textContent = "Exportar conversa desta pessoa";
      }
    });
  }
})();
