(() => {
  'use strict';

  // Keep session token strictly in memory (never in localStorage or sessionStorage)
  let sessionToken = null;
  let currentUser = null;
  let currentRoleView = 'user'; // 'user' | 'admin' (admin only available for the 2 owners)
  let currentView = 'comandos';
  let myBotsCache = [];
  let connectedBotsCache = [];
  let selectedGroupId = null;
  let currentGroupsData = [];
  let toastTimer = null;

  const $ = (s) => document.querySelector(s);
  const $$ = (s) => Array.from(document.querySelectorAll(s));

  const escapeHtml = (str) =>
    String(str ?? '').replace(/[&<>"']/g, (ch) => ({
      '&': '&amp;',
      '<': '&lt;',
      '>': '&gt;',
      '"': '&quot;',
      "'": '&#39;'
    }[ch]));

  const safeImgSrc = (raw) => {
    const str = String(raw || '').trim();
    if (!str) return '';
    if (/^data:image\/(png|jpeg|jpg|webp);base64,[A-Za-z0-9+/=]+$/i.test(str)) return str;
    try {
      const u = new URL(str);
      return u.protocol === 'https:' || u.protocol === 'http:' ? u.toString() : '';
    } catch {
      return '';
    }
  };

  const formatDate = (iso) => {
    if (!iso) return '—';
    try {
      return new Date(iso).toLocaleDateString('es-ES', {
        day: '2-digit',
        month: 'short',
        year: 'numeric'
      });
    } catch {
      return '—';
    }
  };

  function showToast(msg) {
    const el = $('#toast');
    if (!el) return;
    el.textContent = msg;
    el.classList.add('is-open');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.remove('is-open'), 2800);
  }

  function showAuthAlert(msg, type = 'error') {
    const el = $('#authAlert');
    if (!el) return;
    el.hidden = !msg;
    el.textContent = msg || '';
    el.className = `auth-alert ${type === 'success' ? 'is-success' : 'is-error'}`;
  }

  function showGlobalAlert(msg, type = 'success') {
    const el = $('#globalAlert');
    if (!el) return;
    el.hidden = !msg;
    el.textContent = msg || '';
    el.className = `inline-alert ${type === 'error' ? 'is-error' : 'is-success'}`;
    if (msg) {
      setTimeout(() => {
        if (el.textContent === msg) el.hidden = true;
      }, 4500);
    }
  }

  async function api(path, options = {}) {
    const headers = {
      ...(options.body ? { 'Content-Type': 'application/json' } : {}),
      ...(sessionToken ? { Authorization: `Bearer ${sessionToken}` } : {}),
      ...(options.headers || {})
    };
    const res = await fetch(path, {
      ...options,
      headers,
      body: options.body && typeof options.body !== 'string' ? JSON.stringify(options.body) : options.body
    });
    const text = await res.text();
    let data = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = { error: text };
    }
    if (!res.ok) {
      const err = new Error(data?.error || `Error ${res.status}`);
      err.status = res.status;
      throw err;
    }
    return data;
  }

  function fileToDataUrl(file) {
    return new Promise((resolve, reject) => {
      if (!file) return resolve('');
      if (!['image/png', 'image/jpeg', 'image/webp'].includes(file.type)) {
        return reject(new Error('Solo se permiten imágenes PNG, JPG o WEBP.'));
      }
      if (file.size > 400 * 1024) {
        return reject(new Error('La imagen debe pesar máximo 400 KB.'));
      }
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result || ''));
      reader.onerror = () => reject(new Error('No se pudo leer el archivo.'));
      reader.readAsDataURL(file);
    });
  }

  // ---------- AUTH FLOW ----------
  async function bootApp() {
    try {
      const status = await api('/api/drix/auth/status');
      const needsSetup = Boolean(status.needsOwnerSetup);
      $('#bootstrapForm').hidden = !needsSetup;
      $('#standardAuthWrap').hidden = needsSetup;
    } catch (err) {
      showAuthAlert(err.message || 'No se pudo conectar con el servidor.', 'error');
    }
  }

  function enterPortal(user) {
    currentUser = user;
    currentRoleView = 'user';
    $('#authScreen').hidden = true;
    $('#portalShell').hidden = false;
    $('#sidebarUserName').textContent = user.name;
    $('#sidebarUserRole').textContent = user.role === 'owner' ? 'Owner principal' : 'Usuario';
    $('#ownerModeSwitch').hidden = user.role !== 'owner';
    setRoleView('user');
    appendConsoleMsg('bot', `Hola ${user.name}. Estás dentro de DRIX. Escribe #menu o #zeusxp para empezar.`);
  }

  function leavePortal() {
    sessionToken = null;
    currentUser = null;
    myBotsCache = [];
    connectedBotsCache = [];
    $('#consoleLog').innerHTML = '';
    $('#portalShell').hidden = true;
    $('#authScreen').hidden = false;
    showAuthAlert('');
    bootApp();
  }

  function setRoleView(roleView) {
    if (roleView === 'admin' && currentUser?.role !== 'owner') return;
    currentRoleView = roleView;
    const isAdmin = roleView === 'admin';
    $('#userNav').hidden = isAdmin;
    $('#adminNav').hidden = !isAdmin;
    $$('[data-role-view]').forEach((b) => {
      b.classList.toggle('is-active', b.dataset.roleView === roleView);
    });
    switchView(isAdmin ? 'admin-resumen' : 'comandos');
  }

  const VIEW_TITLES = {
    comandos: 'Comandos de DRIX',
    conectados: 'Bots conectados',
    mibot: 'Mi propio bot',
    grupos: 'Grupos y usuarios de mi bot',
    'admin-resumen': 'Resumen de administración',
    'admin-oficial': 'Configurar bot oficial DRIX',
    'admin-usuarios': 'Usuarios y bots del servidor',
    'admin-pagos': 'Pagos y renovaciones'
  };

  async function switchView(viewId) {
    currentView = viewId;
    $$('.view').forEach((v) => {
      const active = v.id === `view-${viewId}`;
      v.hidden = !active;
      v.classList.toggle('is-active', active);
    });
    $$('.nav-item').forEach((n) => n.classList.toggle('is-active', n.dataset.view === viewId));
    $('#topbarTitle').textContent = VIEW_TITLES[viewId] || 'DRIX';
    $('#sidebar').classList.remove('is-open');

    const topBtn = $('#topbarActionBtn');
    if (currentRoleView === 'admin') {
      topBtn.textContent = 'Reiniciar oficial';
    } else {
      topBtn.textContent = 'Conectar mi bot';
    }

    try {
      if (viewId === 'comandos') await loadCommandBots();
      if (viewId === 'conectados') await loadConnected();
      if (viewId === 'mibot') await loadMyBots();
      if (viewId === 'grupos') await loadGroupsView();
      if (viewId === 'admin-resumen') await loadAdminOverview();
      if (viewId === 'admin-oficial') await loadAdminConfig();
      if (viewId === 'admin-usuarios') await loadAdminUsersAndBots();
      if (viewId === 'admin-pagos') await loadAdminPayments();
    } catch (err) {
      if (err.status === 401) {
        leavePortal();
      } else {
        showGlobalAlert(err.message || 'Ocurrió un error al cargar.', 'error');
      }
    }
  }

  // ---------- CONSOLE ----------
  function appendConsoleMsg(who, text) {
    const log = $('#consoleLog');
    const div = document.createElement('div');
    div.className = `msg-bubble ${who === 'user' ? 'is-user' : 'is-bot'}`;
    div.textContent = text;
    log.appendChild(div);
    log.scrollTop = log.scrollHeight;
  }

  async function loadCommandBots() {
    const [conn, mine] = await Promise.all([api('/api/drix/connected'), api('/api/drix/my-bots')]);
    connectedBotsCache = conn.bots || [];
    myBotsCache = mine.bots || [];
    const select = $('#cmdBotSelect');
    const options = [
      ...connectedBotsCache.filter((b) => b.is_official).map((b) => ({ id: b.id, label: `${b.bot_name} (Oficial)` })),
      ...myBotsCache.map((b) => ({ id: b.id, label: `${b.bot_name} (Mi bot)` }))
    ];
    select.innerHTML = options.map((o) => `<option value="${o.id}">${escapeHtml(o.label)}</option>`).join('');
  }

  async function sendCommand(raw) {
    const text = String(raw || '').trim();
    if (!text) return;
    appendConsoleMsg('user', text);
    $('#cmdInput').value = '';
    const botId = Number($('#cmdBotSelect').value || 0);
    try {
      const res = await api('/api/drix/bot/command', {
        method: 'POST',
        body: { text, botId }
      });
      const replies = Array.isArray(res.replies) ? res.replies : [];
      if (replies.length === 0) {
        appendConsoleMsg('bot', 'Comando procesado.');
      } else {
        replies.forEach((r) => appendConsoleMsg('bot', r));
      }
    } catch (err) {
      appendConsoleMsg('bot', err.message || 'No se pudo ejecutar el comando.');
    }
  }

  // ---------- CONNECTED BOTS ----------
  async function loadConnected() {
    const data = await api('/api/drix/connected');
    const bots = data.bots || [];
    connectedBotsCache = bots;
    $('#statOnline').textContent = String(data.totalConnected || 0);
    $('#statTotalBots').textContent = String(data.totalBots || 0);
    $('#statTotalGroups').textContent = String(bots.reduce((a, b) => a + Number(b.group_count || 0), 0));

    const body = $('#connectedTableBody');
    if (!bots.length) {
      body.innerHTML = `<tr><td colspan="6" class="empty-msg">Todavía no hay bots conectados.</td></tr>`;
      return;
    }

    body.innerHTML = bots.map((b) => {
      const img = safeImgSrc(b.avatar_data);
      const avatar = img
        ? `<img src="${escapeHtml(img)}" alt="" class="bot-avatar-sm" referrerpolicy="no-referrer" />`
        : `<span class="bot-avatar-sm">${escapeHtml(b.bot_name.slice(0, 1).toUpperCase())}</span>`;
      return `
        <tr>
          <td><span class="bot-cell">${avatar}<strong>${escapeHtml(b.bot_name)}</strong></span></td>
          <td>${b.is_official ? '<span class="state-text is-owner">Oficial</span>' : 'Usuario'}</td>
          <td><span class="state-text ${b.status === 'online' ? 'is-online' : 'is-offline'}">${b.status === 'online' ? 'En línea' : 'Apagado'}</span></td>
          <td>${escapeHtml(b.owner_label)}</td>
          <td class="num tabular-nums">${Number(b.group_count || 0)}</td>
          <td class="num">${formatDate(b.connected_at)}</td>
        </tr>
      `;
    }).join('');
  }

  // ---------- MY BOTS ----------
  async function loadMyBots() {
    const data = await api('/api/drix/my-bots');
    myBotsCache = data.bots || [];
    const list = $('#myBotsList');
    if (!myBotsCache.length) {
      list.innerHTML = `<div class="panel"><p class="empty-msg">Todavía no has conectado ningún bot propio. Usa el formulario de arriba para crear y vincular el tuyo.</p></div>`;
      return;
    }

    list.innerHTML = myBotsCache.map((b) => {
      const avatarSrc = safeImgSrc(b.avatar_data);
      const bannerSrc = safeImgSrc(b.menu_banner_data);
      const avatarHtml = avatarSrc
        ? `<img src="${escapeHtml(avatarSrc)}" alt="Foto de ${escapeHtml(b.bot_name)}" class="bot-avatar-lg" referrerpolicy="no-referrer" />`
        : `<span class="bot-avatar-lg">${escapeHtml(b.bot_name.slice(0, 1).toUpperCase())}</span>`;

      return `
        <article class="bot-card" data-bot-card="${b.id}">
          <div class="bot-card-head">
            <div class="bot-card-id">
              ${avatarHtml}
              <div>
                <h3>${escapeHtml(b.bot_name)}</h3>
                <p class="bot-meta-line">
                  <span class="state-text ${b.status === 'online' ? 'is-online' : 'is-offline'}">${b.status === 'online' ? 'En línea' : 'Apagado'}</span>
                  · Número ${escapeHtml(b.phone_number)}
                  · Código ${escapeHtml(b.pairing_code || '—')}
                  · ${Number(b.group_count || 0)} grupos
                  · Plan vigente hasta ${formatDate(b.paid_until)}
                </p>
              </div>
            </div>

            <div class="bot-card-actions">
              <button type="button" class="btn btn-secondary btn-sm" data-action="restart" data-id="${b.id}">Reiniciar</button>
              <button type="button" class="btn btn-primary btn-sm" data-action="pay" data-id="${b.id}" data-name="${escapeHtml(b.bot_name)}">Pagar / Renovar</button>
              <button type="button" class="btn btn-secondary btn-sm" data-action="groups" data-id="${b.id}">Ver grupos</button>
              <button type="button" class="btn btn-danger btn-sm" data-action="delete" data-id="${b.id}">Desconectar</button>
            </div>
          </div>

          ${bannerSrc ? `<img src="${escapeHtml(bannerSrc)}" alt="Banner del menú de ${escapeHtml(b.bot_name)}" class="bot-banner-preview" referrerpolicy="no-referrer" />` : ''}

          <form class="bot-edit-grid" data-edit-bot="${b.id}">
            <label class="field">
              <span>Nombre de tu bot</span>
              <input class="input" type="text" name="bot_name" value="${escapeHtml(b.bot_name)}" minlength="2" maxlength="48" required />
            </label>
            <label class="field">
              <span>Foto del bot (URL o archivo)</span>
              <input class="input" type="url" name="avatar_url" placeholder="https://..." value="${avatarSrc && !avatarSrc.startsWith('data:') ? escapeHtml(avatarSrc) : ''}" />
              <input class="file-input" type="file" name="avatar_file" accept="image/png,image/jpeg,image/webp" />
            </label>
            <label class="field">
              <span>Foto del menú (URL o archivo)</span>
              <input class="input" type="url" name="banner_url" placeholder="https://..." value="${bannerSrc && !bannerSrc.startsWith('data:') ? escapeHtml(bannerSrc) : ''}" />
              <input class="file-input" type="file" name="banner_file" accept="image/png,image/jpeg,image/webp" />
            </label>
            <div style="grid-column:1 / -1;display:flex;justify-content:flex-end">
              <button type="submit" class="btn btn-primary btn-sm">Guardar cambios de mi bot</button>
            </div>
          </form>
        </article>
      `;
    }).join('');

    list.querySelectorAll('[data-action]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const id = Number(btn.dataset.id);
        const action = btn.dataset.action;
        try {
          if (action === 'restart') {
            const res = await api(`/api/drix/my-bots/${id}/restart`, { method: 'POST' });
            showToast(res.message || 'Bot reiniciado');
            await loadMyBots();
          } else if (action === 'pay') {
            $('#payBotId').value = String(id);
            $('#payModalBotName').textContent = `Bot: ${btn.dataset.name}`;
            $('#payModal').hidden = false;
          } else if (action === 'groups') {
            selectedGroupId = null;
            await switchView('grupos');
            $('#groupsBotSelect').value = String(id);
            await loadGroupsForSelectedBot();
          } else if (action === 'delete') {
            await api(`/api/drix/my-bots/${id}`, { method: 'DELETE' });
            showToast('Bot desconectado');
            await loadMyBots();
          }
        } catch (err) {
          showGlobalAlert(err.message, 'error');
        }
      });
    });

    list.querySelectorAll('[data-edit-bot]').forEach((form) => {
      form.addEventListener('submit', async (e) => {
        e.preventDefault();
        const id = Number(form.dataset.editBot);
        try {
          const payload = { bot_name: form.bot_name.value.trim() };
          const avatarFile = form.avatar_file.files?.[0];
          const bannerFile = form.banner_file.files?.[0];

          if (avatarFile) {
            payload.avatar_data = await fileToDataUrl(avatarFile);
          } else if (form.avatar_url.value.trim()) {
            payload.avatar_data = form.avatar_url.value.trim();
          }

          if (bannerFile) {
            payload.menu_banner_data = await fileToDataUrl(bannerFile);
          } else if (form.banner_url.value.trim()) {
            payload.menu_banner_data = form.banner_url.value.trim();
          }

          await api(`/api/drix/my-bots/${id}`, { method: 'PATCH', body: payload });
          showToast('Tu bot fue actualizado');
          await loadMyBots();
        } catch (err) {
          showGlobalAlert(err.message, 'error');
        }
      });
    });
  }

  // ---------- GROUPS & MEMBERS ----------
  async function loadGroupsView() {
    const mine = await api('/api/drix/my-bots');
    myBotsCache = mine.bots || [];
    const options = [...myBotsCache];
    if (currentUser?.role === 'owner') {
      const conn = await api('/api/drix/connected');
      const official = (conn.bots || []).find((b) => b.is_official);
      if (official) options.unshift({ ...official, bot_name: `${official.bot_name} (Oficial)` });
    }

    const sel = $('#groupsBotSelect');
    if (!options.length) {
      sel.innerHTML = `<option value="">Sin bots conectados</option>`;
      $('#gStatCount').textContent = '0';
      $('#gStatMembers').textContent = '0';
      $('#gStatName').textContent = '—';
      $('#groupList').innerHTML = `<p class="empty-msg">Conecta primero tu bot en "Mi bot" para ver sus grupos.</p>`;
      $('#groupDetailContent').innerHTML = `<p class="empty-msg">No hay grupo seleccionado.</p>`;
      return;
    }

    const prev = sel.value;
    sel.innerHTML = options.map((b) => `<option value="${b.id}">${escapeHtml(b.bot_name)}</option>`).join('');
    if (prev && options.some((b) => String(b.id) === prev)) sel.value = prev;
    await loadGroupsForSelectedBot();
  }

  async function loadGroupsForSelectedBot() {
    const botId = Number($('#groupsBotSelect').value || 0);
    if (!botId) return;
    const data = await api(`/api/drix/my-bots/${botId}/groups`);
    currentGroupsData = data.groups || [];
    $('#gStatCount').textContent = String(data.group_count || 0);
    const totalMembers = currentGroupsData.reduce((a, g) => a + Number(g.member_count || 0), 0);
    $('#gStatMembers').textContent = String(totalMembers);
    $('#gStatName').textContent = data.bot?.bot_name || '—';

    renderGroupList();
  }

  function renderGroupList() {
    const q = ($('#groupSearchInput').value || '').trim().toLowerCase();
    const filtered = currentGroupsData.filter((g) => g.group_name.toLowerCase().includes(q));
    const list = $('#groupList');
    if (!filtered.length) {
      list.innerHTML = `<p class="empty-msg">No hay grupos que coincidan.</p>`;
      $('#groupDetailContent').innerHTML = `<p class="empty-msg">Agrega o selecciona un grupo.</p>`;
      return;
    }
    if (!filtered.some((g) => g.id === selectedGroupId)) {
      selectedGroupId = filtered[0].id;
    }

    list.innerHTML = filtered.map((g) => `
      <button type="button" class="group-item-btn ${g.id === selectedGroupId ? 'is-active' : ''}" data-gid="${g.id}">
        <strong>${escapeHtml(g.group_name)}</strong>
        <span>${Number(g.member_count || 0)} usuarios</span>
      </button>
    `).join('');

    list.querySelectorAll('[data-gid]').forEach((btn) => {
      btn.addEventListener('click', () => {
        selectedGroupId = Number(btn.dataset.gid);
        renderGroupList();
      });
    });

    const active = filtered.find((g) => g.id === selectedGroupId);
    renderGroupDetail(active);
  }

  function renderGroupDetail(group) {
    const wrap = $('#groupDetailContent');
    if (!group) {
      wrap.innerHTML = `<p class="empty-msg">Selecciona un grupo.</p>`;
      return;
    }
    const membersHtml = (group.members || []).length
      ? group.members.map((m) => `
          <div class="member-row">
            <div>
              <strong>${escapeHtml(m.member_name)}</strong>
              <span class="tabular-nums" style="color:var(--text-muted);font-size:0.8rem"> · ${escapeHtml(m.member_number)}</span>
            </div>
            <span class="member-role">${m.member_role === 'owner' ? 'Owner' : m.member_role === 'admin' ? 'Admin' : 'Miembro'}</span>
          </div>
        `).join('')
      : `<p class="empty-msg">Este grupo aún no tiene usuarios registrados.</p>`;

    wrap.innerHTML = `
      <div style="display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;margin-bottom:12px">
        <div>
          <h3>${escapeHtml(group.group_name)}</h3>
          <p class="bot-meta-line">${Number(group.member_count || 0)} usuarios en el grupo</p>
        </div>
        <button type="button" class="btn btn-danger btn-sm" id="delGroupBtn">Quitar grupo</button>
      </div>
      <form class="form-grid-3" id="addMemberForm" style="margin-bottom:14px">
        <input class="input" type="text" id="memName" placeholder="Nombre del usuario" maxlength="40" required />
        <input class="input" type="tel" id="memNumber" placeholder="Número (con país)" required />
        <button type="submit" class="btn btn-secondary">Agregar</button>
      </form>
      <div>${membersHtml}</div>
    `;

    $('#delGroupBtn')?.addEventListener('click', async () => {
      const botId = Number($('#groupsBotSelect').value || 0);
      await api(`/api/drix/my-bots/${botId}/groups/${group.id}`, { method: 'DELETE' });
      showToast('Grupo eliminado');
      selectedGroupId = null;
      await loadGroupsForSelectedBot();
    });

    $('#addMemberForm')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      const botId = Number($('#groupsBotSelect').value || 0);
      try {
        await api(`/api/drix/my-bots/${botId}/groups/${group.id}/members`, {
          method: 'POST',
          body: {
            member_name: $('#memName').value.trim(),
            member_number: $('#memNumber').value.trim(),
            member_role: 'miembro'
          }
        });
        showToast('Usuario agregado al grupo');
        await loadGroupsForSelectedBot();
      } catch (err) {
        showGlobalAlert(err.message, 'error');
      }
    });
  }

  // ---------- ADMIN (2 OWNERS ONLY) ----------
  async function loadAdminOverview() {
    const data = await api('/api/drix/admin/overview');
    $('#admUsersCount').textContent = String(data.stats.totalUsers || 0);
    $('#admBotsCount').textContent = String(data.stats.totalBots || 0);
    $('#admGroupsCount').textContent = String(data.stats.totalGroups || 0);
    $('#admPaymentsTotal').textContent = `$${Number(data.stats.totalPayments || 0).toFixed(2)}`;

    const off = data.officialBot;
    if (off) {
      const avatar = safeImgSrc(off.avatar_data);
      $('#admOfficialPreview').innerHTML = `
        ${avatar ? `<img src="${escapeHtml(avatar)}" alt="" class="bot-avatar-lg" referrerpolicy="no-referrer" />` : `<span class="bot-avatar-lg">D</span>`}
        <div>
          <h4>${escapeHtml(off.bot_name)}</h4>
          <p class="bot-meta-line">
            <span class="state-text ${off.status === 'online' ? 'is-online' : 'is-offline'}">${off.status === 'online' ? 'En línea' : 'Apagado'}</span>
            · ${Number(off.group_count || 0)} grupos · Último reinicio: ${formatDate(off.last_restart_at)}
          </p>
        </div>
      `;
    }
  }

  async function loadAdminConfig() {
    const data = await api('/api/drix/admin/overview');
    const off = data.officialBot || {};
    const s = data.settings || {};
    $('#offBotName').value = off.bot_name || 'DRIX 🌤';
    $('#offBotStatus').value = off.status === 'offline' ? 'offline' : 'online';
    const av = safeImgSrc(off.avatar_data);
    const bn = safeImgSrc(off.menu_banner_data);
    $('#offBotAvatarUrl').value = av && !av.startsWith('data:') ? av : '';
    $('#offBotBannerUrl').value = bn && !bn.startsWith('data:') ? bn : '';

    $('#setPrefix').value = s.prefix || '#';
    $('#setMaxSubbots').value = s.max_subbots_per_user || '3';
    $('#setMonthlyPrice').value = s.monthly_price_usd || '5';
    $('#setAntiSpam').value = s.anti_spam_enabled === 'false' ? 'false' : 'true';
    $('#setAllowReg').value = s.allow_registrations === 'false' ? 'false' : 'true';
    $('#setMaint').value = s.maintenance_mode === 'true' ? 'true' : 'false';
    $('#setWelcome').value = s.welcome_message || '';
    $('#setBio').value = s.official_bio || '';
  }

  async function loadAdminUsersAndBots() {
    const [uData, bData] = await Promise.all([api('/api/drix/admin/users'), api('/api/drix/admin/all-bots')]);
    $('#admUsersBody').innerHTML = (uData.users || []).map((u) => `
      <tr>
        <td><strong>${escapeHtml(u.name)}</strong></td>
        <td>${u.role === 'owner' ? '<span class="state-text is-owner">Owner principal</span>' : 'Usuario'}</td>
        <td>${u.status === 'active' ? '<span class="state-text is-online">Activo</span>' : '<span class="state-text is-offline">Suspendido</span>'}</td>
        <td class="num tabular-nums">${Number(u.bot_count || 0)}</td>
        <td class="num">
          ${u.role === 'owner'
            ? '<span style="font-size:0.78rem;color:var(--text-muted)">Protegido</span>'
            : `<button type="button" class="btn btn-secondary btn-sm" data-toggle-user="${u.id}" data-next="${u.status === 'active' ? 'suspended' : 'active'}">${u.status === 'active' ? 'Suspender' : 'Activar'}</button>`
          }
        </td>
      </tr>
    `).join('');

    $('#admUsersBody').querySelectorAll('[data-toggle-user]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        await api(`/api/drix/admin/users/${btn.dataset.toggleUser}`, {
          method: 'PATCH',
          body: { status: btn.dataset.next }
        });
        showToast('Estado de usuario actualizado');
        await loadAdminUsersAndBots();
      });
    });

    $('#admBotsBody').innerHTML = (bData.bots || []).map((b) => `
      <tr>
        <td><strong>${escapeHtml(b.bot_name)}</strong>${b.is_official ? ' <span class="state-text is-owner">(Oficial)</span>' : ''}</td>
        <td>${escapeHtml(b.owner_label)}</td>
        <td>${escapeHtml(b.plan_label || '—')}</td>
        <td><span class="state-text ${b.status === 'online' ? 'is-online' : 'is-offline'}">${b.status === 'online' ? 'En línea' : 'Apagado'}</span></td>
        <td class="num tabular-nums">${Number(b.group_count || 0)}</td>
        <td class="num">
          <button type="button" class="btn btn-secondary btn-sm" data-adm-restart="${b.id}">Reiniciar</button>
        </td>
      </tr>
    `).join('');

    $('#admBotsBody').querySelectorAll('[data-adm-restart]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const res = await api(`/api/drix/my-bots/${btn.dataset.admRestart}/restart`, { method: 'POST' });
        showToast(res.message || 'Bot reiniciado');
        await loadAdminUsersAndBots();
      });
    });
  }

  async function loadAdminPayments() {
    const data = await api('/api/drix/admin/payments');
    const rows = data.payments || [];
    const body = $('#admPaymentsBody');
    if (!rows.length) {
      body.innerHTML = `<tr><td colspan="6" class="empty-msg">Aún no hay pagos registrados.</td></tr>`;
      return;
    }
    body.innerHTML = rows.map((p) => `
      <tr>
        <td>${formatDate(p.created_at)}</td>
        <td>${escapeHtml(p.user_name)}</td>
        <td>${escapeHtml(p.bot_name)}</td>
        <td>${escapeHtml(p.plan_label)}</td>
        <td>${escapeHtml(p.method)}</td>
        <td class="num tabular-nums">$${Number(p.amount_usd || 0).toFixed(2)}</td>
      </tr>
    `).join('');
  }

  // ---------- EVENTS ----------
  $('#tabLogin').addEventListener('click', () => {
    $('#tabLogin').classList.add('is-active');
    $('#tabRegister').classList.remove('is-active');
    $('#loginForm').hidden = false;
    $('#registerForm').hidden = true;
    showAuthAlert('');
  });

  $('#tabRegister').addEventListener('click', () => {
    $('#tabRegister').classList.add('is-active');
    $('#tabLogin').classList.remove('is-active');
    $('#registerForm').hidden = false;
    $('#loginForm').hidden = true;
    showAuthAlert('');
  });

  $('#bootstrapForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    showAuthAlert('');
    try {
      const res = await api('/api/drix/auth/bootstrap', {
        method: 'POST',
        body: {
          owner1: { name: $('#bName1').value.trim(), email: $('#bEmail1').value.trim(), password: $('#bPass1').value },
          owner2: { name: $('#bName2').value.trim(), email: $('#bEmail2').value.trim(), password: $('#bPass2').value }
        }
      });
      sessionToken = res.token;
      enterPortal(res.user);
      showToast('Owners principales configurados de forma segura');
    } catch (err) {
      showAuthAlert(err.message, 'error');
    }
  });

  $('#loginForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    showAuthAlert('');
    const btn = $('#loginBtn');
    btn.disabled = true;
    try {
      const res = await api('/api/drix/auth/login', {
        method: 'POST',
        body: { email: $('#loginEmail').value.trim(), password: $('#loginPassword').value }
      });
      sessionToken = res.token;
      enterPortal(res.user);
    } catch (err) {
      showAuthAlert(err.message, 'error');
    } finally {
      btn.disabled = false;
    }
  });

  $('#registerForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    showAuthAlert('');
    const btn = $('#regBtn');
    btn.disabled = true;
    try {
      const res = await api('/api/drix/auth/register', {
        method: 'POST',
        body: {
          name: $('#regName').value.trim(),
          email: $('#regEmail').value.trim(),
          password: $('#regPassword').value
        }
      });
      sessionToken = res.token;
      enterPortal(res.user);
      showToast('Cuenta creada con éxito');
    } catch (err) {
      showAuthAlert(err.message, 'error');
    } finally {
      btn.disabled = false;
    }
  });

  $('#logoutBtn').addEventListener('click', () => {
    api('/api/drix/auth/logout', { method: 'POST' }).catch(() => {});
    leavePortal();
  });

  $$('[data-role-view]').forEach((b) => {
    b.addEventListener('click', () => setRoleView(b.dataset.roleView));
  });

  $$('.nav-item').forEach((btn) => {
    btn.addEventListener('click', () => switchView(btn.dataset.view));
  });

  $('#openSidebarBtn').addEventListener('click', () => $('#sidebar').classList.add('is-open'));
  $('#closeSidebarBtn').addEventListener('click', () => $('#sidebar').classList.remove('is-open'));

  $('#topbarActionBtn').addEventListener('click', async () => {
    if (currentRoleView === 'admin') {
      const res = await api('/api/drix/admin/official-bot/restart', { method: 'POST' });
      showToast(res.message || 'Bot oficial reiniciado');
      if (currentView === 'admin-resumen') await loadAdminOverview();
    } else {
      await switchView('mibot');
    }
  });

  $('#cmdForm').addEventListener('submit', (e) => {
    e.preventDefault();
    sendCommand($('#cmdInput').value);
  });

  $$('[data-cmd]').forEach((btn) => {
    btn.addEventListener('click', () => sendCommand(btn.dataset.cmd));
  });

  $('#refreshConnectedBtn').addEventListener('click', () => loadConnected().then(() => showToast('Lista actualizada')));

  $('#connectBotForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      const res = await api('/api/drix/my-bots/connect', {
        method: 'POST',
        body: {
          bot_name: $('#newBotName').value.trim(),
          phone_number: $('#newBotPhone').value.trim()
        }
      });
      $('#newBotName').value = '';
      $('#newBotPhone').value = '';
      showToast(`Bot conectado. Código: ${res.bot.pairing_code}`);
      await loadMyBots();
    } catch (err) {
      showGlobalAlert(err.message, 'error');
    }
  });

  $('#groupsBotSelect').addEventListener('change', () => {
    selectedGroupId = null;
    loadGroupsForSelectedBot();
  });

  $('#groupSearchInput').addEventListener('input', renderGroupList);

  $('#addGroupForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const botId = Number($('#groupsBotSelect').value || 0);
    if (!botId) {
      showGlobalAlert('Conecta primero un bot propio.', 'error');
      return;
    }
    try {
      await api(`/api/drix/my-bots/${botId}/groups`, {
        method: 'POST',
        body: {
          group_name: $('#newGroupName').value.trim(),
          group_jid: $('#newGroupJid').value.trim()
        }
      });
      $('#newGroupName').value = '';
      $('#newGroupJid').value = '';
      showToast('Grupo agregado');
      await loadGroupsForSelectedBot();
    } catch (err) {
      showGlobalAlert(err.message, 'error');
    }
  });

  $('#closePayModalBtn').addEventListener('click', () => { $('#payModal').hidden = true; });
  $('#payModal').addEventListener('click', (e) => {
    if (e.target.id === 'payModal') $('#payModal').hidden = true;
  });

  $('#payForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const botId = Number($('#payBotId').value);
    try {
      const res = await api(`/api/drix/my-bots/${botId}/pay`, {
        method: 'POST',
        body: {
          plan: $('#payPlan').value,
          method: $('#payMethod').value,
          reference: $('#payRef').value.trim()
        }
      });
      $('#payModal').hidden = true;
      $('#payRef').value = '';
      showGlobalAlert(res.message, 'success');
      await loadMyBots();
    } catch (err) {
      showGlobalAlert(err.message, 'error');
    }
  });

  $('#adminRestartOfficialBtn').addEventListener('click', async () => {
    const res = await api('/api/drix/admin/official-bot/restart', { method: 'POST' });
    showToast(res.message || 'Bot oficial reiniciado');
    await loadAdminOverview();
  });

  $('#officialBotForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      const payload = {
        bot_name: $('#offBotName').value.trim(),
        status: $('#offBotStatus').value
      };
      const avFile = $('#offBotAvatarFile').files?.[0];
      const bnFile = $('#offBotBannerFile').files?.[0];
      if (avFile) payload.avatar_data = await fileToDataUrl(avFile);
      else if ($('#offBotAvatarUrl').value.trim()) payload.avatar_data = $('#offBotAvatarUrl').value.trim();
      if (bnFile) payload.menu_banner_data = await fileToDataUrl(bnFile);
      else if ($('#offBotBannerUrl').value.trim()) payload.menu_banner_data = $('#offBotBannerUrl').value.trim();

      await api('/api/drix/admin/official-bot', { method: 'PATCH', body: payload });
      showGlobalAlert('Bot oficial DRIX actualizado.', 'success');
    } catch (err) {
      showGlobalAlert(err.message, 'error');
    }
  });

  $('#globalSettingsForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      await api('/api/drix/admin/settings', {
        method: 'PATCH',
        body: {
          prefix: $('#setPrefix').value.trim(),
          max_subbots_per_user: $('#setMaxSubbots').value,
          monthly_price_usd: $('#setMonthlyPrice').value,
          anti_spam_enabled: $('#setAntiSpam').value === 'true',
          allow_registrations: $('#setAllowReg').value === 'true',
          maintenance_mode: $('#setMaint').value === 'true',
          welcome_message: $('#setWelcome').value.trim(),
          official_bio: $('#setBio').value.trim()
        }
      });
      showGlobalAlert('Configuración global guardada.', 'success');
    } catch (err) {
      showGlobalAlert(err.message, 'error');
    }
  });

  $('#admRefreshUsersBtn').addEventListener('click', loadAdminUsersAndBots);

  bootApp();
})();
