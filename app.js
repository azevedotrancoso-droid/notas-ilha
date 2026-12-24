/* Notas Ilha — lançamento de NF pelo celular (Android)
 * - Mesmo login e mesmo banco (Supabase) do Orçamento de Bebidas: a nota lançada aqui aparece na hora lá.
 * - Grava em orc_lancamentos (mesmas colunas do sistema principal).
 * - Sem sinal: a nota nova fica guardada no aparelho e é enviada sozinha quando a internet voltar.
 */
(function () {
  'use strict';

  var SUPABASE_URL = 'https://jfhxpqrcoxxasmgrhpmk.supabase.co';
  var SUPABASE_KEY = 'sb_publishable_vOiStRU0pNFKd7vhjtcglQ_JyedkDIs'; /* chave pública; a proteção vem das regras RLS do banco */
  var CATS = ['BEBIDAS DIVERSAS', 'BEBIDAS DESTILADAS', 'CERVEJAS E CHOPP', 'REFRIGERANTES', 'SUCOS E POLPAS', 'VINHOS E ESPUMANTES'];
  var MESES = ['janeiro', 'fevereiro', 'março', 'abril', 'maio', 'junho', 'julho', 'agosto', 'setembro', 'outubro', 'novembro', 'dezembro'];
  var LS_PEND = 'notas-ilha-pendentes', LS_CACHE = 'notas-ilha-cache';
  var PAGE = 60;

  var db = null;
  var S = {user: null, started: null, ownerId: null, catId: {}, catName: {}, entries: [], pending: [], filter: 'all', q: '', limit: PAGE,
    editingId: null, cat: null, status: 'EM ABERTO', busy: false, flushing: false, loadedAt: 0};

  function $(id) { return document.getElementById(id); }
  function esc(v) { return String(v == null ? '' : v).replace(/[&<>"']/g, function (c) { return {'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'}[c]; }); }
  function money(v) { return Number(v || 0).toLocaleString('pt-BR', {style: 'currency', currency: 'BRL'}); }
  function pad(n) { return String(n).padStart(2, '0'); }
  function isoOf(d) { return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()); }
  function isoToday() { return isoOf(new Date()); }
  function addDays(iso, n) { var p = iso.split('-'); return isoOf(new Date(Number(p[0]), Number(p[1]) - 1, Number(p[2]) + n)); }
  function dfmt(iso) { return iso && iso.length >= 10 ? iso.slice(8, 10) + '/' + iso.slice(5, 7) + '/' + iso.slice(0, 4) : '—'; }
  function dshort(iso) { return iso && iso.length >= 10 ? iso.slice(8, 10) + '/' + iso.slice(5, 7) : '—'; }
  function title(s) { return String(s || '').toLowerCase().replace(/(^|\s)(\S)/g, function (m, a, b) { return a + b.toUpperCase(); }).replace(/ E /g, ' e '); }
  function normS(s) { return String(s || '').trim().toLowerCase().replace(/\s+/g, ' '); }
  function msg(e) { return (e && (e.message || e.error_description)) || String(e || 'erro desconhecido'); }
  function isNet(e) { return !navigator.onLine || /fetch|network|load failed|timeout|econn/i.test(msg(e)); }
  function uuid() {
    if (window.crypto && crypto.randomUUID) return crypto.randomUUID();
    return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, function (c) { var r = Math.random() * 16 | 0; return (c === 'x' ? r : (r & 3 | 8)).toString(16); });
  }
  function parseMoney(v) {
    v = String(v || '').trim().replace(/[^\d.,-]/g, '');
    if (!v) return NaN;
    if (v.indexOf(',') >= 0) v = v.replace(/\./g, '').replace(',', '.');
    else if ((v.match(/\./g) || []).length > 1) v = v.replace(/\./g, '');
    return Math.round(Number(v) * 100) / 100;
  }
  function lsGet(k, d) { try { var v = JSON.parse(localStorage.getItem(k)); return v == null ? d : v; } catch (e) { return d; } }
  function lsSet(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) {} }

  /* ---------- Avisos e telas ---------- */
  var toastTimer;
  function toast(t) {
    var el = $('toast'); el.textContent = t; el.classList.remove('hidden');
    clearTimeout(toastTimer); toastTimer = setTimeout(function () { el.classList.add('hidden'); }, 3600);
  }
  function show(view) {
    $('boot').classList.add('hidden');
    $('loginView').classList.toggle('hidden', view !== 'login');
    $('homeView').classList.toggle('hidden', view !== 'home');
  }
  function showLogin(err) {
    S.started = null; S.user = null;
    show('login');
    var e = $('lErr'); e.textContent = err || ''; e.classList.toggle('hidden', !err);
  }

  /* ---------- Folhas (formulário/detalhe) com botão Voltar do Android ---------- */
  var openSheetId = null;
  function openSheet(id) {
    if (openSheetId) { $(openSheetId).classList.add('hidden'); history.replaceState({sh: id}, ''); }
    else history.pushState({sh: id}, '');
    openSheetId = id; $(id).classList.remove('hidden'); document.body.classList.add('noscroll');
  }
  function hideSheets() { ['sheetForm', 'sheetDetail'].forEach(function (i) { $(i).classList.add('hidden'); }); openSheetId = null; document.body.classList.remove('noscroll'); }
  function closeSheet() { if (openSheetId) history.back(); }
  window.addEventListener('popstate', function () { if (openSheetId) hideSheets(); });

  /* ---------- Dados ---------- */
  function norm(r) {
    return {id: r.id, purchase: r.data_compra, due: r.data_vencimento, supplier: r.fornecedor, invoice: r.nf || '', catId: r.categoria_id,
      cat: S.catName[r.categoria_id] || '—', amount: Number(r.valor), status: r.status, created: r.created_at || '', pending: false};
  }
  function pendToEntry(p) { var e = norm(p.row); e.pending = true; return e; }
  function allItems() { return S.pending.map(pendToEntry).concat(S.entries); }
  function writeCache() { lsSet(LS_CACHE, {uid: S.user && S.user.id, ownerId: S.ownerId, catId: S.catId, entries: S.entries.slice(0, 400)}); }
  function useCache() {
    var c = lsGet(LS_CACHE, null);
    if (!c || !S.user || c.uid !== S.user.id) return false;
    S.ownerId = c.ownerId; S.catId = c.catId || {}; S.catName = {};
    Object.keys(S.catId).forEach(function (n) { S.catName[S.catId[n]] = n; });
    S.entries = c.entries || [];
    return true;
  }
  async function loadCats() {
    var r = await db.from('orc_categorias').select('id,nome');
    if (r.error) throw r.error;
    var map = {}; r.data.forEach(function (c) { map[c.nome] = c.id; });
    var missing = CATS.filter(function (n) { return !map[n]; });
    if (missing.length) {
      var ins = await db.from('orc_categorias').insert(missing.map(function (n) { return {nome: n, user_id: S.ownerId}; }));
      if (ins.error) throw ins.error;
      r = await db.from('orc_categorias').select('id,nome');
      if (r.error) throw r.error;
      map = {}; r.data.forEach(function (c) { map[c.nome] = c.id; });
    }
    S.catId = map; S.catName = {};
    Object.keys(map).forEach(function (n) { S.catName[map[n]] = n; });
  }
  async function loadEntries() {
    var r = await db.from('orc_lancamentos').select('*').order('data_vencimento', {ascending: false}).limit(1000);
    if (r.error) throw r.error;
    S.entries = r.data.map(norm); S.loadedAt = Date.now(); writeCache();
  }

  /* ---------- Início ---------- */
  async function start(session) {
    if (S.started === session.user.id) return;
    S.started = session.user.id; S.user = session.user;
    var md = session.user.user_metadata || {}, nm = md.nome || md.name || (session.user.email || '').split('@')[0].split(/[._-]/)[0] || '';
    $('who').textContent = nm ? nm.charAt(0).toUpperCase() + nm.slice(1) : '';
    S.pending = lsGet(LS_PEND, []);
    try {
      var w = await db.rpc('orc_workspace_id'); S.ownerId = (w && w.data) || session.user.id;
      await loadCats(); await loadEntries();
    } catch (e) {
      if (isNet(e) && useCache()) toast('Sem conexão: mostrando os dados do último acesso.');
      else { showLogin('Não foi possível carregar os dados: ' + msg(e)); return; }
    }
    show('home'); render(); flushPending();
  }
  async function boot() {
    if (typeof supabase === 'undefined') {
      $('bootMsg').textContent = 'Sem conexão. Abra o app uma vez com internet para instalar.';
      return;
    }
    db = supabase.createClient(SUPABASE_URL, SUPABASE_KEY, {auth: {persistSession: true, autoRefreshToken: true}});
    db.auth.onAuthStateChange(function (ev) { if (ev === 'SIGNED_OUT') showLogin(''); });
    var s = null;
    try { var r = await db.auth.getSession(); s = r.data && r.data.session; } catch (e) { s = null; }
    if (s) return start(s);
    var c = lsGet(LS_CACHE, null);
    if (c && !navigator.onLine) {   /* abriu sem sinal: usa os dados do último acesso */
      S.user = {id: c.uid}; S.started = c.uid;
      if (useCache()) { S.pending = lsGet(LS_PEND, []); show('home'); render(); toast('Sem conexão: mostrando os dados do último acesso.'); return; }
    }
    showLogin('');
  }

  /* ---------- Lista ---------- */
  function render() {
    var items = allItems(), today = isoToday(), ym = today.slice(0, 7);
    var month = items.filter(function (e) { return (e.due || '').slice(0, 7) === ym; });
    var open = items.filter(function (e) { return e.status === 'EM ABERTO'; });
    var sum = function (a) { return a.reduce(function (s, e) { return s + e.amount; }, 0); };
    $('sumName').textContent = MESES[new Date().getMonth()];
    $('sumMonth').textContent = money(sum(month)); $('sumMonthN').textContent = month.length + ' nota(s)';
    $('sumOpen').textContent = money(sum(open)); $('sumOpenN').textContent = open.length + ' nota(s)';
    var pb = $('pendingBar');
    if (S.pending.length) { pb.innerHTML = '<span>⏳ ' + S.pending.length + ' nota(s) aguardando envio</span><button type="button" id="sendNow">Enviar agora</button>'; pb.classList.remove('hidden'); }
    else pb.classList.add('hidden');

    var q = normS(S.q);
    var arr = items.filter(function (e) {
      if (S.filter === 'open' && e.status !== 'EM ABERTO') return false;
      if (S.filter === 'paid' && e.status !== 'PAGO') return false;
      if (S.filter === 'late' && !(e.status === 'EM ABERTO' && e.due < today)) return false;
      return !q || normS(e.supplier + ' ' + e.invoice).indexOf(q) >= 0;
    }).sort(function (a, b) {
      if (a.pending !== b.pending) return a.pending ? -1 : 1;
      var ka = a.created || (a.purchase + 'T00:00:00'), kb = b.created || (b.purchase + 'T00:00:00');
      return ka < kb ? 1 : ka > kb ? -1 : 0;
    });
    var shown = arr.slice(0, S.limit);
    $('list').innerHTML = shown.length ? shown.map(function (e) {
      var late = e.status === 'EM ABERTO' && e.due < today;
      var pill = e.pending ? '<span class="pill wait">⏳ Aguardando envio</span>' : e.status === 'PAGO' ? '<span class="pill paid">Pago</span>' : late ? '<span class="pill late">Vencida</span>' : '<span class="pill open">Em aberto</span>';
      return '<li class="item" data-id="' + esc(e.id) + '"><b>' + esc(e.supplier) + '</b><span class="val">' + money(e.amount) + '</span>' +
        '<span class="sub">' + (e.invoice ? 'NF ' + esc(e.invoice) + ' · ' : '') + esc(title(e.cat)) + '</span><span class="st">' + pill + '</span>' +
        '<span class="sub">Compra ' + dshort(e.purchase) + '</span><span class="sub" style="text-align:right">Venc. ' + dshort(e.due) + '</span></li>';
    }).join('') : '<li class="empty">' + (items.length ? 'Nenhuma nota encontrada com esse filtro.' : 'Nenhuma nota ainda.<br>Toque em “Lançar nota” para começar.') + '</li>';
    $('more').classList.toggle('hidden', arr.length <= S.limit);
  }

  /* ---------- Detalhe ---------- */
  function findItem(id) { return allItems().find(function (e) { return e.id === id; }); }
  var detailId = null;
  function openDetail(id) {
    var e = findItem(id); if (!e) return;
    detailId = id;
    $('dSupplier').textContent = e.supplier;
    $('dMeta').textContent = (e.invoice ? 'NF ' + e.invoice + ' · ' : 'Sem número de NF · ') + title(e.cat);
    $('dAmount').textContent = money(e.amount);
    $('dInfo').innerHTML = '<dt>Compra</dt><dd>' + dfmt(e.purchase) + '</dd><dt>Vencimento</dt><dd>' + dfmt(e.due) + '</dd><dt>Situação</dt><dd>' + (e.pending ? 'Aguardando envio' : e.status === 'PAGO' ? 'Pago' : 'Em aberto') + '</dd>';
    $('dPay').classList.toggle('hidden', e.pending); $('dEdit').classList.toggle('hidden', e.pending);
    $('dPay').textContent = e.status === 'PAGO' ? 'Voltar para “Em aberto”' : '✓ Marcar como paga';
    $('dDel').textContent = e.pending ? 'Descartar esta nota' : 'Excluir nota';
    openSheet('sheetDetail');
  }
  async function togglePay() {
    var e = findItem(detailId); if (!e || e.pending) return;
    var st = e.status === 'PAGO' ? 'EM ABERTO' : 'PAGO';
    var r = await db.from('orc_lancamentos').update({status: st}).eq('id', e.id);
    if (r.error) return toast(isNet(r.error) ? 'Sem conexão: tente de novo com internet.' : 'Erro: ' + msg(r.error));
    e.status = st; closeSheet();
    try { await loadEntries(); } catch (x) { /* mantém a lista atual */ }
    render(); toast(st === 'PAGO' ? 'Nota marcada como paga ✓' : 'Nota voltou para em aberto.');
  }
  async function delItem() {
    var e = findItem(detailId); if (!e) return;
    if (!confirm((e.pending ? 'Descartar' : 'Excluir') + ' a nota de ' + e.supplier + ' (' + money(e.amount) + ')? Esta ação não pode ser desfeita.')) return;
    if (e.pending) {
      S.pending = S.pending.filter(function (p) { return p.row.id !== e.id; }); lsSet(LS_PEND, S.pending);
    } else {
      var r = await db.from('orc_lancamentos').delete().eq('id', e.id);
      if (r.error) return toast(isNet(r.error) ? 'Sem conexão: tente de novo com internet.' : 'Erro: ' + msg(r.error));
      S.entries = S.entries.filter(function (x) { return x.id !== e.id; }); writeCache();
    }
    closeSheet(); render(); toast('Nota removida.');
  }

  /* ---------- Formulário ---------- */
  function setCat(n) { S.cat = n; document.querySelectorAll('#fCats .cat').forEach(function (b) { b.classList.toggle('on', b.dataset.c === n); }); }
  function setStatus(s) { S.status = s; document.querySelectorAll('#fStatus button').forEach(function (b) { b.classList.toggle('on', b.dataset.s === s); }); }
  function formErr(t) { var e = $('formErr'); e.textContent = t || ''; e.classList.toggle('hidden', !t); }
  function suppliers() {
    var seen = {}, out = [];
    allItems().slice().sort(function (a, b) { var x = a.created || a.purchase, y = b.created || b.purchase; return x < y ? 1 : -1; }).forEach(function (e) {
      var k = normS(e.supplier); if (k && !seen[k]) { seen[k] = 1; out.push(e.supplier); }
    });
    return out;
  }
  function fillSuppliers() {
    var list = suppliers();
    $('supList').innerHTML = list.slice(0, 300).map(function (s) { return '<option value="' + esc(s) + '">'; }).join('');
    $('recentSup').innerHTML = list.slice(0, 12).map(function (s) { return '<button type="button" class="chip" data-sup="' + esc(s) + '">' + esc(s) + '</button>'; }).join('');
  }
  function renderDueChips() {
    var opts = [['Mesmo dia', 0], ['+7 dias', 7], ['+14 dias', 14], ['+21 dias', 21], ['+28 dias', 28], ['+30 dias', 30], ['+45 dias', 45]];
    $('dueChips').innerHTML = opts.map(function (o) { return '<button type="button" class="chip" data-d="' + o[1] + '">' + o[0] + '</button>'; }).join('');
  }
  function pickSupplier(name) {
    $('fSupplier').value = name;
    var last = allItems().filter(function (e) { return normS(e.supplier) === normS(name); })
      .sort(function (a, b) { var x = a.created || a.purchase, y = b.created || b.purchase; return x < y ? 1 : -1; })[0];
    if (last && !S.cat && !S.editingId && S.catId[last.cat]) setCat(last.cat);   /* repete a categoria da última nota desse fornecedor */
    checkDup();
  }
  function checkDup() {
    var inv = $('fInvoice').value.trim().toLowerCase(), sup = normS($('fSupplier').value), w = $('dupWarn');
    var hit = inv && sup ? allItems().find(function (e) { return e.id !== S.editingId && normS(e.supplier) === sup && String(e.invoice).trim().toLowerCase() === inv; }) : null;
    if (hit) { w.textContent = '⚠ Já existe a NF ' + hit.invoice + ' deste fornecedor (' + money(hit.amount) + ', compra de ' + dfmt(hit.purchase) + '). Confira para não lançar em duplicidade.'; w.classList.remove('hidden'); }
    else w.classList.add('hidden');
  }
  function openForm(e) {
    S.editingId = e ? e.id : null; S.cat = null; formErr('');
    $('formTitle').textContent = e ? 'Editar nota' : 'Nova nota';
    $('btnAnother').classList.toggle('hidden', !!e);
    $('fId').value = e ? e.id : '';
    $('fSupplier').value = e ? e.supplier : '';
    $('fInvoice').value = e ? e.invoice : '';
    $('fAmount').value = e ? String(e.amount.toFixed(2)).replace('.', ',') : '';
    $('fPurchase').value = e ? e.purchase : isoToday();
    $('fDue').value = e ? e.due : '';
    setStatus(e ? e.status : 'EM ABERTO');
    $('fCats').innerHTML = CATS.map(function (n) { return '<button type="button" class="cat" data-c="' + esc(n) + '">' + esc(title(n)) + '</button>'; }).join('');
    setCat(e && CATS.indexOf(e.cat) >= 0 ? e.cat : null);
    fillSuppliers(); renderDueChips(); $('dupWarn').classList.add('hidden');
    openSheet('sheetForm');
    if (!e) setTimeout(function () { $('fSupplier').focus(); }, 250);
  }
  function setBusy(b) { S.busy = b; $('btnSave').disabled = b; $('btnAnother').disabled = b; }
  async function save(another) {
    if (S.busy) return;
    formErr('');
    var f = {supplier: $('fSupplier').value.trim(), invoice: $('fInvoice').value.trim(), amount: parseMoney($('fAmount').value),
      purchase: $('fPurchase').value, due: $('fDue').value, cat: S.cat, status: S.status};
    if (!f.supplier) return formErr('Informe o fornecedor.');
    if (!(f.amount > 0)) return formErr('Informe o valor da nota.');
    if (!f.cat) return formErr('Escolha a categoria.');
    if (!f.purchase) return formErr('Informe a data da compra.');
    if (!f.due) return formErr('Informe o vencimento (toque em um atalho ou escolha a data).');
    if (f.due < f.purchase) return formErr('O vencimento não pode ser antes da data da compra.');
    if (!S.catId[f.cat]) return formErr('Categoria ainda não carregada. Toque em atualizar (⟳) e tente de novo.');
    var row = {user_id: S.ownerId, data_compra: f.purchase, data_vencimento: f.due, fornecedor: f.supplier, nf: f.invoice || null,
      categoria_id: S.catId[f.cat], valor: f.amount, status: f.status};
    setBusy(true);
    var saved = false, queued = false, editing = !!S.editingId;
    try {
      var r;
      if (editing) r = await db.from('orc_lancamentos').update(row).eq('id', S.editingId);
      else { row.id = uuid(); r = await db.from('orc_lancamentos').upsert(row); }   /* id gerado aqui: reenviar não duplica */
      if (r.error) throw r.error;
      saved = true;
    } catch (e) {
      if (!editing && isNet(e)) { S.pending.push({row: row, ts: Date.now()}); lsSet(LS_PEND, S.pending); queued = true; }
      else { setBusy(false); return formErr(editing && isNet(e) ? 'Sem conexão: para editar uma nota é preciso internet.' : 'Erro ao salvar: ' + msg(e)); }
    }
    if (saved) { try { await loadEntries(); } catch (e) { var x = norm(row); if (!editing) S.entries.unshift(x); } }
    setBusy(false);
    toast(queued ? 'Sem conexão: nota guardada no aparelho. Será enviada quando a internet voltar.' : editing ? 'Nota atualizada ✓' : 'Nota lançada no orçamento ✓');
    if (another && !editing) {
      $('fSupplier').value = ''; $('fInvoice').value = ''; $('fAmount').value = ''; setCat(null); $('dupWarn').classList.add('hidden'); fillSuppliers();
      $('sheetForm').querySelector('.sheet-body').scrollTop = 0; $('fSupplier').focus();
    } else closeSheet();
    render();
  }

  /* ---------- Envio das notas guardadas (sem sinal) ---------- */
  async function flushPending() {
    if (!S.pending.length || S.flushing || !navigator.onLine || !db) return;
    S.flushing = true;
    var sent = 0, failed = 0, i = 0;
    while (i < S.pending.length) {
      var r;
      try { r = await db.from('orc_lancamentos').upsert(S.pending[i].row); } catch (e) { r = {error: e}; }
      if (!r.error) { S.pending.splice(i, 1); sent++; lsSet(LS_PEND, S.pending); }
      else if (isNet(r.error)) break;
      else { failed++; i++; }
    }
    S.flushing = false;
    if (sent) { toast(sent + ' nota(s) enviada(s) ao orçamento ✓'); try { await loadEntries(); } catch (e) {} }
    if (failed) toast(failed + ' nota(s) não puderam ser enviadas. Toque nela para ver ou descartar.');
    render();
  }
  async function refresh() {
    if (!db) return;
    var b = $('syncBtn'); b.disabled = true;
    try { await flushPending(); await loadEntries(); render(); toast('Atualizado ✓'); }
    catch (e) { toast(isNet(e) ? 'Sem conexão no momento.' : 'Erro ao atualizar: ' + msg(e)); }
    b.disabled = false;
  }

  /* ---------- Eventos ---------- */
  function init() {
    $('loginForm').addEventListener('submit', async function (ev) {
      ev.preventDefault();
      var btn = $('lBtn'); btn.disabled = true; btn.textContent = 'Entrando…';
      var r = await db.auth.signInWithPassword({email: $('lEmail').value.trim(), password: $('lPass').value});
      btn.disabled = false; btn.textContent = 'Entrar';
      if (r.error) return showLogin(/invalid login/i.test(msg(r.error)) ? 'E-mail ou senha incorretos.' : isNet(r.error) ? 'Sem conexão com a internet.' : msg(r.error));
      $('lPass').value = '';
      start(r.data.session);
    });
    $('logoutBtn').addEventListener('click', async function () {
      if (S.pending.length && !confirm('Há ' + S.pending.length + ' nota(s) que ainda não foram enviadas. Sair mesmo assim?')) return;
      try { await db.auth.signOut(); } catch (e) {}
      lsSet(LS_CACHE, null); showLogin('');
    });
    $('syncBtn').addEventListener('click', refresh);
    $('fab').addEventListener('click', function () { openForm(null); });
    $('search').addEventListener('input', function (e) { S.q = e.target.value; S.limit = PAGE; render(); });
    $('filters').addEventListener('click', function (e) {
      var b = e.target.closest('[data-f]'); if (!b) return;
      S.filter = b.dataset.f; S.limit = PAGE;
      document.querySelectorAll('#filters .chip').forEach(function (c) { c.classList.toggle('on', c === b); });
      render();
    });
    $('more').addEventListener('click', function () { S.limit += PAGE; render(); });
    $('list').addEventListener('click', function (e) { var li = e.target.closest('[data-id]'); if (li) openDetail(li.dataset.id); });
    $('pendingBar').addEventListener('click', function (e) { if (e.target.id === 'sendNow') refresh(); });
    $('dPay').addEventListener('click', togglePay);
    $('dDel').addEventListener('click', delItem);
    $('dEdit').addEventListener('click', function () { var e = findItem(detailId); if (e && !e.pending) openForm(e); });
    $('sheetDetail').addEventListener('click', function (e) { if (e.target === $('sheetDetail')) closeSheet(); });
    $('formClose').addEventListener('click', closeSheet);
    $('form').addEventListener('submit', function (e) { e.preventDefault(); save(false); });
    $('btnAnother').addEventListener('click', function () { save(true); });
    $('fCats').addEventListener('click', function (e) { var b = e.target.closest('[data-c]'); if (b) setCat(b.dataset.c); });
    $('fStatus').addEventListener('click', function (e) { var b = e.target.closest('[data-s]'); if (b) setStatus(b.dataset.s); });
    $('recentSup').addEventListener('click', function (e) { var b = e.target.closest('[data-sup]'); if (b) pickSupplier(b.dataset.sup); });
    $('dueChips').addEventListener('click', function (e) {
      var b = e.target.closest('[data-d]'); if (!b) return;
      var base = $('fPurchase').value || isoToday(); $('fDue').value = addDays(base, Number(b.dataset.d));
    });
    $('fSupplier').addEventListener('change', function () { pickSupplier($('fSupplier').value.trim()); });
    $('fInvoice').addEventListener('input', checkDup);
    $('fAmount').addEventListener('blur', function () { var v = parseMoney($('fAmount').value); if (v > 0) $('fAmount').value = v.toFixed(2).replace('.', ','); });
    window.addEventListener('online', function () { flushPending(); });
    document.addEventListener('visibilitychange', function () {
      if (document.visibilityState !== 'visible' || !S.started || !db) return;
      flushPending();
      if (Date.now() - S.loadedAt > 60000 && !openSheetId) loadEntries().then(render).catch(function () {});
    });
    if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost')) navigator.serviceWorker.register('sw.js').catch(function () {});
    boot();
  }
  init();
})();
