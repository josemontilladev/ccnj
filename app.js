/* ============================================================
   Sistema de Membresía CFNJ
   - Base de datos local (IndexedDB)
   - Lectura de planillas con IA (API de Claude)
   - Generación de carnets (individual y masiva)
   ============================================================ */

'use strict';

/* ---------------- Ajustes (localStorage) ---------------- */
const DEFAULTS = {
  apiKey: '',        // Claude (opcional)
  geminiKey: '',     // Google Gemini (principal: gratuita y disponible en Venezuela)
  openrouterKey: '', // OpenRouter (respaldo si Gemini falla)
  groqKey: '',       // Groq (no disponible desde Venezuela sin VPN)
  modeloCarnet: 'franja',
  carnetQR: true,
  carnetLayout: null, // orden y elementos visibles del carnet (null = diseño original)
  carnetTexto: '',    // contenido del elemento "Texto libre"
  anio: '2026',
  sede: 'Auditorio Canaima frente a la plaza Bolívar. Ciudad Ojeda, Estado Zulia - Venezuela',
  rif: 'J-310653135'
};

function loadSettings() {
  let s;
  try {
    s = { ...DEFAULTS, ...(JSON.parse(localStorage.getItem('cfnj_settings') || '{}')) };
  } catch { s = { ...DEFAULTS }; }
  // Claves preconfiguradas en datos.js
  const pre = window.PRECONFIG || {};
  if (!s.groqKey && pre.groqKey) s.groqKey = pre.groqKey;
  if (!s.geminiKey && pre.geminiKey) s.geminiKey = pre.geminiKey;
  if (!s.openrouterKey && pre.openrouterKey) s.openrouterKey = pre.openrouterKey;
  return s;
}

function hasAI() {
  // En la nube (publicado en Vercel) la lectura la hace el servidor /api/extract
  if (sb && location.protocol !== 'file:') return true; // con sesión en la nube (no en la copia local)
  return !!(loadedKey());
}
function loadedKey() { return settings.apiKey || settings.geminiKey || settings.openrouterKey || settings.groqKey; }
function saveSettings(s) {
  localStorage.setItem('cfnj_settings', JSON.stringify(s));
}
let settings = loadSettings();

/* ---------------- Utilidades ---------------- */
const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => document.querySelectorAll(sel);

function esc(str) {
  return String(str ?? '').replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  }[c]));
}

/* Formato venezolano de cédula: 24.266.163 */
function fmtCI(ci) {
  const d = String(ci || '').replace(/\D/g, '');
  if (!d) return String(ci || '').trim();
  return d.replace(/\B(?=(\d{3})+(?!\d))/g, '.');
}

/* Formato de teléfono: 0412-1234567 */
function fmtTel(t) {
  let d = String(t || '').replace(/\D/g, '');
  if (d.length === 12 && d.startsWith('58')) d = '0' + d.slice(2); // 58412… → 0412…
  if (d.length === 10 && !d.startsWith('0')) d = '0' + d;          // le faltaba el 0
  if (d.length === 11) return d.slice(0, 4) + '-' + d.slice(4);
  return String(t || '').trim(); // formato no reconocido: se deja tal cual
}

/* Normaliza texto para búsquedas: minúsculas y sin acentos */
function norm(s) {
  return String(s ?? '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');
}

function toast(msg, type = 'ok', ms = 3200) {
  const t = $('#toast');
  t.textContent = msg;
  t.className = 'toast ' + type;
  clearTimeout(t._timer);
  t._timer = setTimeout(() => t.classList.add('hidden'), ms);
}

/* Vuelve a dibujar los iconos (Lucide) tras renderizar HTML dinámico */
function refreshIcons() {
  if (window.lucide) lucide.createIcons();
}

function initials(name) {
  return String(name || '?').trim().split(/\s+/).slice(0, 2).map(w => w[0] || '').join('').toUpperCase();
}

function fmtDate(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  return d.toLocaleDateString('es-VE', { day: '2-digit', month: 'short', year: 'numeric' });
}

/* Redimensiona una imagen (File o dataURL) y devuelve dataURL JPEG */
function resizeImage(src, maxDim, quality = 0.88) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => {
      let { width: w, height: h } = img;
      const scale = Math.min(1, maxDim / Math.max(w, h));
      w = Math.round(w * scale); h = Math.round(h * scale);
      const cv = document.createElement('canvas');
      cv.width = w; cv.height = h;
      cv.getContext('2d').drawImage(img, 0, 0, w, h);
      resolve(cv.toDataURL('image/jpeg', quality));
    };
    img.onerror = () => reject(new Error(
      'no se pudo abrir la imagen (formato no compatible; guárdala como JPG o PDF)'));
    if (src instanceof File) {
      const fr = new FileReader();
      fr.onload = () => { img.src = fr.result; };
      fr.onerror = reject;
      fr.readAsDataURL(src);
    } else {
      img.src = src;
    }
  });
}

/* ============================================================
   MODO NUBE (Supabase): base de datos compartida + inicio de sesión.
   Se activa cuando existe config-nube.js. Sin él, la app trabaja
   en modo local (IndexedDB), igual que siempre.
   ============================================================ */
/* Abrir con "?local" en la dirección fuerza el modo local (sin nube):
   útil como emergencia sin internet o para pruebas */
const NUBE = new URLSearchParams(location.search).has('local')
  ? null
  : (window.CONFIG_NUBE || null);
/* Programa de escritorio (Electron): se sirve con el protocolo app:// */
const ES_ESCRITORIO = location.protocol === 'app:';
/* En el programa de escritorio, la copia local (?local) usa su propia base,
   separada de la copia de la nube: lo que se pruebe ahí no toca los datos reales */
const COPIA_LOCAL_ESCRITORIO = ES_ESCRITORIO && !NUBE;
const sb = (NUBE && window.supabase)
  ? window.supabase.createClient(NUBE.url, NUBE.anonKey)
  : null;

let SESION = null;
let APP_CARGADA = false;

/* Prepara un miembro con solo las columnas que existen en la tabla */
function miembroParaNube(member) {
  const rec = {};
  FIELD_KEYS.forEach(k => { rec[k] = member[k] ?? ''; });
  rec.foto = member.foto || null;
  rec.estado = member.estado || 'Activo';
  rec.renovado = member.renovado !== false;
  rec.seedKey = member.seedKey || null;
  rec.planillaHash = member.planillaHash || null;
  rec.planillaPhash = member.planillaPhash || null;
  rec.fechaRegistro = member.fechaRegistro || new Date().toISOString();
  if (member.id != null) rec.id = member.id;
  return rec;
}

/* Mensajes claros para los errores del servidor que el usuario puede provocar */
function errorNube(error) {
  const msg = error?.message || String(error);
  if (error?.code === '23505' || /miembros_ci_unica|duplicate key/i.test(msg)) {
    return new Error('Ya existe un miembro con esa cédula en la base de datos');
  }
  return new Error(msg);
}

/* ---------------- Fotos en Storage (modo nube) ----------------
   Las fotos se guardan como archivos en el bucket "fotos" y en la
   tabla solo queda la URL. Nombres aleatorios: no se pueden adivinar. */
const BUCKET_FOTOS = 'fotos';

function esFotoStorage(u) {
  return typeof u === 'string' && u.includes('/storage/v1/object/public/' + BUCKET_FOTOS + '/');
}
function esFotoBase64(u) {
  return typeof u === 'string' && u.startsWith('data:image/');
}

function dataUrlABlob(dataUrl) {
  const [meta, b64] = dataUrl.split(',');
  const mime = (meta.match(/data:(.*?);/) || [])[1] || 'image/jpeg';
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new Blob([bytes], { type: mime });
}

/* Sube una foto (dataURL) al bucket y devuelve su URL pública */
async function subirFotoStorage(dataUrl) {
  const blob = dataUrlABlob(dataUrl);
  const ext = blob.type === 'image/png' ? 'png' : blob.type === 'image/webp' ? 'webp' : 'jpg';
  const nombre = (crypto.randomUUID ? crypto.randomUUID() : Date.now() + '-' + Math.random().toString(36).slice(2)) + '.' + ext;
  const { error } = await sb.storage.from(BUCKET_FOTOS).upload(nombre, blob, { contentType: blob.type, upsert: false });
  if (error) throw new Error('No se pudo subir la foto: ' + error.message);
  return sb.storage.from(BUCKET_FOTOS).getPublicUrl(nombre).data.publicUrl;
}

/* Borra del bucket la foto de una URL (si falla no pasa nada: queda un archivo huérfano) */
async function borrarFotoStorage(url) {
  if (!sb || !esFotoStorage(url)) return;
  const nombre = decodeURIComponent(url.split('/public/' + BUCKET_FOTOS + '/')[1] || '').split('?')[0];
  if (!nombre) return;
  try { await sb.storage.from(BUCKET_FOTOS).remove([nombre]); } catch {}
}

/* Si el miembro trae la foto en base64, la sube a Storage y deja la URL.
   Si reemplaza una foto anterior del bucket, borra la vieja. */
async function asegurarFotoEnStorage(member) {
  if (!sb || !esFotoBase64(member.foto)) return member;
  const anterior = member._fotoAnterior || (member.id > 0 ? MEMBERS.find(m => m.id === member.id)?.foto : null);
  const url = await subirFotoStorage(member.foto);
  if (anterior && anterior !== url) borrarFotoStorage(anterior);
  return { ...member, foto: url };
}

/* ---------------- Base de datos (IndexedDB) ----------------
   En modo local es la base de datos; en modo nube funciona como
   caché para trabajar sin internet + cola de cambios pendientes. */
let db;
let OFFLINE = false;

function openDB() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(COPIA_LOCAL_ESCRITORIO ? 'cfnj_copia_local' : 'cfnj_membresia', 2);
    req.onupgradeneeded = (e) => {
      const d = e.target.result;
      if (!d.objectStoreNames.contains('miembros')) {
        d.createObjectStore('miembros', { keyPath: 'id', autoIncrement: true });
      }
      if (!d.objectStoreNames.contains('pendientes')) {
        d.createObjectStore('pendientes', { keyPath: 'key' });
      }
    };
    req.onsuccess = () => { db = req.result; resolve(db); };
    req.onerror = () => reject(req.error);
  });
}

/* Operaciones genéricas sobre IndexedDB */
function idbOp(store, modo, fn) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(store, modo);
    const req = fn(tx.objectStore(store));
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}
const idbAll = (s) => idbOp(s, 'readonly', (o) => o.getAll());
const idbPutV = (s, v) => idbOp(s, 'readwrite', (o) => o.put(v));
const idbDel = (s, k) => idbOp(s, 'readwrite', (o) => o.delete(k));
const idbClear = (s) => idbOp(s, 'readwrite', (o) => o.clear());

function esErrorRed(err) {
  return err instanceof TypeError ||
    /failed to fetch|network|fetch failed|load failed|networkerror/i.test(err.message || '');
}

/* Superpone los cambios pendientes (hechos sin internet) sobre una lista */
async function aplicarPendientes(lista) {
  const pend = (await idbAll('pendientes')).sort((a, b) => a.ts - b.ts);
  let out = [...lista];
  for (const p of pend) {
    if (p.tipo === 'put') {
      const i = out.findIndex((m) => m.id === p.member.id);
      if (i >= 0) out[i] = p.member; else out.push(p.member);
    } else if (p.tipo === 'delete') {
      out = out.filter((m) => m.id !== p.id);
    }
  }
  return out;
}

function guardarCache(lista) {
  // Una sola transacción para toda la lista (mucho más rápido que ir de uno en uno)
  return new Promise((resolve) => {
    try {
      const tx = db.transaction('miembros', 'readwrite');
      const store = tx.objectStore('miembros');
      store.clear();
      for (const m of lista) store.put(m);
      tx.oncomplete = resolve;
      tx.onerror = resolve;
    } catch { resolve(); }
  });
}

/* Todas las columnas menos "foto": las fotos (base64) son lo pesado de bajar */
const COLUMNAS_SIN_FOTO = 'id,nombres,nombreCarnet,ci,fechaNacimiento,lugarNacimiento,estadoCivil,correo,telefono,' +
  'direccion,ocupacion,profesion,esposo,hijos,padres,viveConPadres,viveConEsposoHijos,recibioCristo,' +
  'bautizo,tiempoConfraternidad,funcion,estado,renovado,seedKey,fechaRegistro,planillaHash,planillaPhash';

async function dbAll(onParcial) {
  if (sb) {
    try {
      // 1) Datos ligeros sin fotos: llegan rápido y permiten pintar la interfaz ya
      const { data: ligeros, error } = await sb.from('miembros').select(COLUMNAS_SIN_FOTO);
      if (error) throw new Error(error.message);
      OFFLINE = false;
      if (onParcial) {
        // Mientras bajan las fotos de la nube, usa las de la copia local
        const fotosCache = new Map();
        try { (await idbAll('miembros')).forEach(m => fotosCache.set(m.id, m.foto)); } catch {}
        const parcial = ligeros.map(m => ({ ...m, foto: fotosCache.get(m.id) || null }));
        onParcial(await aplicarPendientes(parcial));
      }
      // 2) Las fotos (lo pesado)
      const { data: fotos, error: e2 } = await sb.from('miembros').select('id,foto');
      if (e2) throw new Error(e2.message);
      const mapaFotos = new Map((fotos || []).map(f => [f.id, f.foto]));
      const lista = ligeros.map(m => ({ ...m, foto: mapaFotos.get(m.id) || null }));
      guardarCache(lista);
      actualizarEstadoSync();
      return await aplicarPendientes(lista);
    } catch (err) {
      if (!esErrorRed(err)) throw err;
      // Sin internet: trabaja con la copia local
      OFFLINE = true;
      actualizarEstadoSync();
      return await aplicarPendientes(await idbAll('miembros'));
    }
  }
  return idbAll('miembros');
}

async function dbPut(member) {
  if (sb) {
    if (!OFFLINE) {
      try {
        const conFoto = await asegurarFotoEnStorage(member);
        const rec = miembroParaNube(conFoto);
        if (rec.id != null && rec.id < 0) delete rec.id; // los id temporales no van al servidor
        const { data, error } = await sb.from('miembros').upsert(rec).select('id').single();
        if (error) throw errorNube(error);
        member.foto = conFoto.foto; // la URL sustituye al base64 también en memoria
        delete member._fotoAnterior;
        return data.id;
      } catch (err) {
        if (!esErrorRed(err)) throw err;
        OFFLINE = true;
      }
    }
    // Sin internet: guarda el cambio en la cola y sigue trabajando
    const temp = { ...member };
    if (temp.id == null) temp.id = -Date.now(); // id temporal hasta sincronizar
    await idbPutV('pendientes', { key: 'put:' + temp.id, tipo: 'put', member: temp, ts: Date.now() });
    actualizarEstadoSync();
    programarSync();
    return temp.id;
  }
  return idbOp('miembros', 'readwrite', (o) => o.put(member));
}

async function dbDelete(id) {
  if (sb) {
    if (!OFFLINE) {
      try {
        const fotoPrevia = MEMBERS.find(m => m.id === id)?.foto;
        const { error } = await sb.from('miembros').delete().eq('id', id);
        if (error) throw new Error(error.message);
        borrarFotoStorage(fotoPrevia);
        return;
      } catch (err) {
        if (!esErrorRed(err)) throw err;
        OFFLINE = true;
      }
    }
    // Sin internet: anota el borrado en la cola
    await idbDel('pendientes', 'put:' + id); // si estaba pendiente de crearse/editarse, se descarta
    if (id > 0) {
      await idbPutV('pendientes', { key: 'del:' + id, tipo: 'delete', id, ts: Date.now() });
    }
    actualizarEstadoSync();
    programarSync();
    return;
  }
  return idbDel('miembros', id);
}

/* ---------------- Sincronización automática (modo nube) ---------------- */
let syncTimer = null;
let sincronizando = false;

async function actualizarEstadoSync() {
  const chip = $('#syncStatus');
  if (!sb || !chip) return;
  let n = 0;
  try { n = (await idbAll('pendientes')).length; } catch {}
  if (!OFFLINE && !n) { chip.classList.add('hidden'); return; }
  chip.classList.remove('hidden');
  chip.textContent = OFFLINE
    ? (n ? `Sin conexión · ${n} cambio(s) guardados aquí` : 'Sin conexión · trabajando localmente')
    : `Sincronizando ${n} cambio(s)…`;
}

function programarSync() {
  if (!syncTimer) syncTimer = setInterval(intentarSync, 45000);
}

/* Cambios hechos sin internet que el servidor rechazó: se muestran en un
   aviso en Inicio hasta que el usuario lo cierre (sobrevive a recargas) */
function registrarSyncErrores(lista) {
  let prev = [];
  try { prev = JSON.parse(localStorage.getItem('cfnj_syncErrores') || '[]'); } catch {}
  const todos = [...prev, ...lista].slice(-20);
  try { localStorage.setItem('cfnj_syncErrores', JSON.stringify(todos)); } catch {}
  mostrarSyncErrores();
  toast(`${lista.length} cambio(s) no se pudieron guardar en la nube. Revisa el aviso en Inicio.`, 'err', 8000);
}

function mostrarSyncErrores() {
  const banner = $('#syncErrorBanner');
  if (!banner) return;
  let lista = [];
  try { lista = JSON.parse(localStorage.getItem('cfnj_syncErrores') || '[]'); } catch {}
  banner.classList.toggle('hidden', !lista.length);
  if (!lista.length) return;
  $('#syncErrorMsg').innerHTML =
    '<b>Estos cambios hechos sin internet no se pudieron guardar en la nube</b> (el servidor los rechazó). ' +
    'Revisa a estos miembros y vuelve a hacer el cambio si hace falta:' +
    '<ul>' + lista.map(t => `<li>${esc(t)}</li>`).join('') + '</ul>';
  refreshIcons();
}

$('#btnSyncErrorOk')?.addEventListener('click', () => {
  localStorage.removeItem('cfnj_syncErrores');
  mostrarSyncErrores();
});

async function intentarSync() {
  if (!sb || !SESION || sincronizando) return;
  sincronizando = true;
  try {
    const pend = (await idbAll('pendientes')).sort((a, b) => a.ts - b.ts);
    if (!pend.length) {
      if (syncTimer) { clearInterval(syncTimer); syncTimer = null; }
      return;
    }
    let ok = 0;
    const descartados = [];
    for (const p of pend) {
      try {
        if (p.tipo === 'put') {
          const conFoto = await asegurarFotoEnStorage(p.member);
          const rec = miembroParaNube(conFoto);
          if (rec.id != null && rec.id < 0) delete rec.id;
          const { error } = await sb.from('miembros').upsert(rec);
          if (error) throw errorNube(error);
        } else {
          const { error } = await sb.from('miembros').delete().eq('id', p.id);
          if (error) throw new Error(error.message);
        }
        await idbDel('pendientes', p.key);
        ok++;
      } catch (err) {
        if (esErrorRed(err)) break; // sigue sin internet: reintenta después
        // Error real del servidor con este cambio: se descarta para no trancar
        // la cola, pero se le avisa al usuario en un aviso visible
        console.warn('Cambio pendiente descartado:', err.message, p);
        descartados.push(p.tipo === 'put'
          ? `${p.member.nombres || 'Miembro sin nombre'}: ${err.message}`
          : `Eliminación del miembro #${p.id}: ${err.message}`);
        await idbDel('pendientes', p.key);
      }
    }
    if (descartados.length) registrarSyncErrores(descartados);
    if (ok) {
      OFFLINE = false;
      toast(`${ok} cambio(s) sincronizados con la nube`);
      await refreshMembers();
      renderTab(ACTIVE_TAB);
      renderDashboard();
    }
  } finally {
    sincronizando = false;
    actualizarEstadoSync();
  }
}

window.addEventListener('online', () => { intentarSync(); });

let MEMBERS = []; // caché en memoria

function ordenarMembers(lista) {
  lista.sort((a, b) => (b.fechaRegistro || '').localeCompare(a.fechaRegistro || ''));
  return lista;
}

async function refreshMembers(onParcial) {
  MEMBERS = ordenarMembers(await dbAll(onParcial && ((lista) => {
    MEMBERS = ordenarMembers(lista);
    onParcial();
  })));
}

/* ---------------- Navegación ---------------- */
let ACTIVE_TAB = 'inicio';

function renderTab(name) {
  if (name === 'inicio') renderDashboard();
  if (name === 'miembros') renderMembersTable();
  if (name === 'carnets') renderCarnetList();
  if (name === 'equipos') renderEquipos();
  if (name === 'historial') cargarHistorial();
  if (name === 'registrar') $('#apiKeyWarning').classList.toggle('hidden', hasAI());
}

function goTab(name) {
  ACTIVE_TAB = name;
  $$('.tab').forEach(t => t.classList.remove('active'));
  $('#tab-' + name).classList.add('active');
  $$('.nav-item[data-tab]').forEach(b => b.classList.toggle('active', b.dataset.tab === name));
  renderTab(name);
  // En la nube: refresca los datos por si otra persona registró miembros
  if (sb && SESION) {
    refreshMembers()
      .then(() => { if (ACTIVE_TAB === name) renderTab(name); })
      .catch(() => {});
  }
}

$$('.nav-item[data-tab]').forEach(b => b.addEventListener('click', () => goTab(b.dataset.tab)));
$$('[data-goto]').forEach(b => b.addEventListener('click', () => goTab(b.dataset.goto)));

/* ---------------- Panel de inicio ---------------- */
function renderDashboard() {
  $('#anioInicio').textContent = settings.anio;
  $('#resumenAnio').textContent = settings.anio;
  const now = new Date();
  const hora = now.getHours();
  $('#saludo').textContent = hora < 12 ? 'Buenos días' : hora < 19 ? 'Buenas tardes' : 'Buenas noches';
  const fecha = now.toLocaleDateString('es-VE', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });
  $('#fechaHoy').textContent = fecha.charAt(0).toUpperCase() + fecha.slice(1);
  // Cuentas sobre los miembros activos: son los que reciben carnet este año
  const activos = MEMBERS.filter(m => m.estado !== 'Inactivo');
  const total = activos.length;
  const conFoto = activos.filter(m => m.foto).length;
  $('#statTotal2').textContent = total;
  $('#statActivos').textContent = total;
  $('#statEquipos').textContent = EQUIPOS.reduce((s, e) => s + (e.integrantes || []).length, 0);
  $('#statFoto').textContent = conFoto;
  $('#statFuncion').textContent = activos.filter(m => funcionMostrada(m)).length;
  const pct = total ? Math.round(conFoto / total * 100) : 0;
  $('#statPct').textContent = pct + '%';
  $('#barraFoto').style.width = pct + '%';
  $('#statMes').textContent = MEMBERS.filter(m => {
    if (!m.fechaRegistro) return false;
    const d = new Date(m.fechaRegistro);
    return d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth();
  }).length;

  renderCumpleanos(now);
  renderPendientesDatos();
  renderFunciones();

  const box = $('#recientes');
  if (!MEMBERS.length) {
    box.innerHTML = '<p class="empty-msg">Aún no hay miembros registrados. Comienza subiendo una planilla en <b>Registrar</b>.</p>';
    return;
  }
  box.innerHTML = MEMBERS.slice(0, 6).map(m => `
    <div class="recent-item" data-id="${m.id}" title="Ver ficha">
      <div class="avatar">${m.foto ? `<img src="${m.foto}" alt="">` : esc(initials(m.nombres))}</div>
      <div>
        <div class="recent-name">${esc(m.nombres)}</div>
        <div class="recent-sub">${esc(funcionMostrada(m) || 'Miembro')} ${m.ci ? '· C.I. ' + esc(fmtCI(m.ci)) : ''}</div>
      </div>
      <div class="recent-date">${fmtDate(m.fechaRegistro)}</div>
    </div>
  `).join('');
}

const MESES = ['enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio', 'julio',
  'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre'];

/* Día y mes de una fecha de nacimiento escrita a mano ("28/03/1991", "5-7-80") */
function diaMesNacimiento(texto) {
  const r = String(texto || '').match(/(\d{1,2})\s*[\/\-.]\s*(\d{1,2})/);
  if (!r) return null;
  const dia = Number(r[1]), mes = Number(r[2]);
  return (dia >= 1 && dia <= 31 && mes >= 1 && mes <= 12) ? { dia, mes } : null;
}

function renderCumpleanos(now) {
  $('#mesActual').textContent = MESES[now.getMonth()];
  const hoy = now.getDate();
  const lista = MEMBERS
    .filter(m => m.estado !== 'Inactivo')
    .map(m => ({ m, f: diaMesNacimiento(m.fechaNacimiento) }))
    .filter(x => x.f && x.f.mes === now.getMonth() + 1)
    .sort((a, b) => a.f.dia - b.f.dia);
  // Primero los de hoy y los que vienen; los que ya pasaron, al final.
  // Se muestran 6 como máximo: el resto, con "Ver todos".
  const proximos = lista.filter(x => x.f.dia >= hoy);
  const pasados = lista.filter(x => x.f.dia < hoy);
  const visibles = [...proximos, ...pasados].slice(0, 6);
  $('#btnCumpleTodos').classList.toggle('hidden', lista.length <= visibles.length);
  $('#btnCumpleTodos').textContent = `Ver los ${lista.length}`;
  $('#cumpleanos').innerHTML = visibles.length ? visibles.map(({ m, f }) => `
    <div class="mini-item ${f.dia === hoy ? 'hoy' : ''} ${f.dia < hoy ? 'pasado' : ''}" data-id="${m.id}" title="Ver ficha">
      <span class="mini-dia">${f.dia}</span>
      <span class="mini-nombre">${esc(m.nombres)}</span>
      ${f.dia === hoy ? '<span class="mini-tag">¡Hoy!</span>' : ''}
    </div>`).join('')
    : '<p class="mini-vacio">Nadie cumple años este mes.</p>';
}

/* "Ver todos" los cumpleaños: abre Miembros filtrado por el mes actual */
$('#btnCumpleTodos').addEventListener('click', () => {
  $('#btnLimpiarFiltros').click();
  FILTROS.mesCumple = String(new Date().getMonth() + 1);
  $('#fMesCumple').value = FILTROS.mesCumple;
  if ($('#fMesCumple')._rebuild) $('#fMesCumple')._rebuild();
  $('#filtrosAvanzados').classList.remove('hidden');
  goTab('miembros');
  renderMembersTable();
});

/* Buscador de Inicio: lleva a Miembros con la búsqueda ya escrita */
$('#buscarRapido').addEventListener('submit', (e) => {
  e.preventDefault();
  const q = $('#buscarRapidoInput').value.trim();
  $('#btnLimpiarFiltros').click(); // que ningún filtro viejo esconda el resultado
  $('#searchInput').value = q;
  $('#buscarRapidoInput').value = '';
  goTab('miembros');
  $('#searchInput').focus();
});

/* Miembros a los que les falta algo que el carnet o la secretaría necesitan */
function renderPendientesDatos() {
  const activos = MEMBERS.filter(m => m.estado !== 'Inactivo');
  const items = [
    { clave: 'foto', texto: 'Sin foto para el carnet', n: activos.filter(m => !m.foto).length },
    { clave: 'ci', texto: 'Sin cédula', n: activos.filter(m => !(m.ci || '').trim()).length },
    { clave: 'telefono', texto: 'Sin teléfono', n: activos.filter(m => !(m.telefono || '').trim()).length },
    { clave: 'fechaNacimiento', texto: 'Sin fecha de nacimiento', n: activos.filter(m => !(m.fechaNacimiento || '').trim()).length }
  ];
  $('#pendientesDatos').innerHTML = items.every(i => !i.n)
    ? '<p class="mini-vacio">Todos los miembros activos tienen sus datos completos.</p>'
    : items.filter(i => i.n).map(i => `
      <button class="pend-item" data-falta="${i.clave}">
        <span>${i.texto}</span><b>${i.n}</b>
      </button>`).join('');
}

function renderFunciones() {
  const cuenta = new Map();
  MEMBERS.filter(m => m.estado !== 'Inactivo').forEach(m => {
    const f = funcionMostrada(m) || 'Miembro';
    const clave = norm(f);
    const prev = cuenta.get(clave);
    cuenta.set(clave, { nombre: prev?.nombre || f, n: (prev?.n || 0) + 1 });
  });
  const lista = [...cuenta.values()].sort((a, b) => b.n - a.n);
  const top = lista.slice(0, 6);
  const resto = lista.slice(6).reduce((s, x) => s + x.n, 0);
  if (resto) top.push({ nombre: 'Otras funciones', n: resto });
  const max = Math.max(1, ...top.map(x => x.n));
  $('#funcionesDist').innerHTML = top.length ? top.map(x => `
    <div class="dist-item">
      <div class="dist-txt"><span>${esc(x.nombre)}</span><b>${x.n}</b></div>
      <div class="dist-barra"><i style="width:${Math.round(x.n / max * 100)}%"></i></div>
    </div>`).join('')
    : '<p class="mini-vacio">Sin miembros activos.</p>';
}

/* Clic en "Datos por completar": abre Miembros filtrado por lo que falta */
$('#pendientesDatos').addEventListener('click', (e) => {
  const item = e.target.closest('[data-falta]');
  if (!item) return;
  $('#btnLimpiarFiltros').click();
  FILTROS.falta = item.dataset.falta;
  $('#fFalta').value = FILTROS.falta;
  if ($('#fFalta')._rebuild) $('#fFalta')._rebuild();
  $('#filterEstado').value = 'activos';
  if ($('#filterEstado')._rebuild) $('#filterEstado')._rebuild();
  llenarOpcionesFiltros();
  $('#filtrosAvanzados').classList.remove('hidden');
  goTab('miembros');
  renderMembersTable();
});

/* Clic en un registro reciente o un cumpleaños: abre la ficha */
['#recientes', '#cumpleanos'].forEach(sel => $(sel).addEventListener('click', (e) => {
  const item = e.target.closest('[data-id]');
  if (!item) return;
  const m = MEMBERS.find(x => x.id === Number(item.dataset.id));
  if (m) openViewModal(m);
}));

/* ============================================================
   REGISTRAR — cola de planillas + IA + recorte de foto
   ============================================================ */
const FIELD_KEYS = ['nombres','nombreCarnet','ci','fechaNacimiento','lugarNacimiento','estadoCivil','correo','telefono',
  'direccion','ocupacion','profesion','esposo','hijos','padres','viveConPadres','viveConEsposoHijos',
  'recibioCristo','bautizo','tiempoConfraternidad','funcion'];

const EXTRACT_ALL_KEYS = [
  'nombres','ci','fecha_nacimiento','lugar_nacimiento','estado_civil','correo','telefono',
  'direccion','ocupacion','profesion','esposo','hijos','padres','vive_con_padres',
  'vive_con_esposo_hijos','recibio_cristo','bautizo','tiempo_confraternidad','funcion',
  // Recuadro de la foto de la persona (coordenadas normalizadas 0-1000)
  'foto_ymin','foto_xmin','foto_ymax','foto_xmax'
];

const EXTRACT_SCHEMA = {
  type: 'object',
  properties: Object.fromEntries(EXTRACT_ALL_KEYS.map(k => [k, { type: 'string' }])),
  required: EXTRACT_ALL_KEYS,
  additionalProperties: false
};

const SNAKE_TO_FORM = {
  nombres: 'nombres', ci: 'ci', fecha_nacimiento: 'fechaNacimiento', lugar_nacimiento: 'lugarNacimiento',
  estado_civil: 'estadoCivil', correo: 'correo', telefono: 'telefono', direccion: 'direccion',
  ocupacion: 'ocupacion', profesion: 'profesion', esposo: 'esposo', hijos: 'hijos', padres: 'padres',
  vive_con_padres: 'viveConPadres', vive_con_esposo_hijos: 'viveConEsposoHijos',
  recibio_cristo: 'recibioCristo', bautizo: 'bautizo', tiempo_confraternidad: 'tiempoConfraternidad',
  funcion: 'funcion'
};

const state = {
  queue: [],          // archivos pendientes
  planillaDataUrl: null, // imagen actual de la planilla (para recorte)
  fotoDataUrl: null,  // foto recortada / subida del miembro
  pendingBox: null,   // recuadro de la foto detectado por la IA (coords 0-1000)
  huella: null        // huellas (sha + phash) de la planilla en revisión
};

/* ---------------- Detección de planillas duplicadas ----------------
   Antes de gastar una lectura de IA se calcula una huella de la imagen:
   - sha:   SHA-256 del archivo exacto (la misma foto subida dos veces)
   - phash: huella visual dHash de 256 bits (la misma foto recomprimida,
            reenviada por WhatsApp o reducida de tamaño)
   Luego, ya con los datos leídos, se compara la persona: cédula, o
   nombre + fecha de nacimiento cuando no hay cédula. */
async function sha256Archivo(file) {
  try {
    const buf = await file.arrayBuffer();
    const hash = await crypto.subtle.digest('SHA-256', buf);
    return [...new Uint8Array(hash)].map(b => b.toString(16).padStart(2, '0')).join('');
  } catch { return null; }
}

/* dHash: reduce a 17x16 en gris y compara cada píxel con su vecino derecho → 256 bits en hex */
function phashImagen(dataUrl) {
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => {
      try {
        const W = 17, H = 16;
        const cv = document.createElement('canvas');
        cv.width = W; cv.height = H;
        const ctx = cv.getContext('2d');
        ctx.drawImage(img, 0, 0, W, H);
        const px = ctx.getImageData(0, 0, W, H).data;
        const gris = (i) => 0.299 * px[i * 4] + 0.587 * px[i * 4 + 1] + 0.114 * px[i * 4 + 2];
        let hex = '', nib = 0, n = 0;
        for (let y = 0; y < H; y++) {
          for (let x = 0; x < W - 1; x++) {
            nib = (nib << 1) | (gris(y * W + x) < gris(y * W + x + 1) ? 1 : 0);
            if (++n % 4 === 0) { hex += nib.toString(16); nib = 0; }
          }
        }
        resolve(hex);
      } catch { resolve(null); }
    };
    img.onerror = () => resolve(null);
    img.src = dataUrl;
  });
}

/* Bits distintos entre dos huellas visuales (0 = idénticas) */
function distanciaPhash(a, b) {
  if (!a || !b || a.length !== b.length) return Infinity;
  let d = 0;
  for (let i = 0; i < a.length; i++) {
    let x = parseInt(a[i], 16) ^ parseInt(b[i], 16);
    while (x) { d += x & 1; x >>= 1; }
  }
  return d;
}
const PHASH_UMBRAL = 8; // de 256 bits: por debajo se considera la misma foto

/* Calcula ambas huellas de una planilla (archivo original + imagen redimensionada) */
async function huellaPlanilla(file, dataUrl) {
  const [sha, phash] = await Promise.all([sha256Archivo(file), phashImagen(dataUrl)]);
  return { sha, phash };
}

/* Busca si esta imagen de planilla ya fue registrada. Devuelve null o
   { miembro, motivo: 'exacta' | 'visual' }. "extra" permite incluir los
   miembros creados en la misma pasada que aún no están en MEMBERS. */
function buscarPlanillaDuplicada(huella, extra = []) {
  const lista = [...MEMBERS, ...extra];
  if (huella?.sha) {
    const m = lista.find(x => x.planillaHash && x.planillaHash === huella.sha);
    if (m) return { miembro: m, motivo: 'exacta' };
  }
  if (huella?.phash) {
    const m = lista.find(x => x.planillaPhash && distanciaPhash(x.planillaPhash, huella.phash) <= PHASH_UMBRAL);
    if (m) return { miembro: m, motivo: 'visual' };
  }
  return null;
}

/* Busca un miembro que sea la misma persona: por cédula o, si no hay
   cédula, por nombre + fecha de nacimiento. Devuelve null o
   { miembro, motivo: 'cedula' | 'nombre' } */
const soloDigitos = (v) => String(v || '').replace(/\D/g, '');
const nombreClave = (v) => norm(v).replace(/\s+/g, ' ').trim();
/* "05/06/1985", "5-6-1985" y "5 de 6 de 1985" → "5-6-1985" */
const fechaClave = (v) => (String(v || '').match(/\d+/g) || []).map(Number).join('-');
function buscarPersonaDuplicada(member, extra = []) {
  const lista = [...MEMBERS, ...extra].filter(x => x !== member && x.id !== member.id);
  const ci = soloDigitos(member.ci);
  if (ci) {
    const m = lista.find(x => soloDigitos(x.ci) === ci);
    if (m) return { miembro: m, motivo: 'cedula' };
  }
  const nombre = nombreClave(member.nombres);
  const fecha = fechaClave(member.fechaNacimiento);
  if (nombre && fecha) {
    const m = lista.find(x => nombreClave(x.nombres) === nombre && fechaClave(x.fechaNacimiento) === fecha);
    if (m) return { miembro: m, motivo: 'nombre' };
  }
  return null;
}

/* Convierte las coordenadas devueltas por la IA en un recuadro válido */
function boxFromExtracted(d) {
  const ys = parseFloat(d.foto_ymin), xs = parseFloat(d.foto_xmin);
  const ye = parseFloat(d.foto_ymax), xe = parseFloat(d.foto_xmax);
  if (![ys, xs, ye, xe].every(Number.isFinite)) return null;
  if (ye - ys < 15 || xe - xs < 15) return null; // demasiado pequeño para ser una foto
  return { ys, xs, ye, xe };
}

/* --- Lectura de la planilla con IA --- */
const EXTRACT_PROMPT = `Esta es una fotografía de una planilla de membresía manuscrita de la iglesia "Confraternidad Cristiana Nueva Jerusalén" (formato MEMBRESÍA). Lee cuidadosamente la letra a mano y extrae todos los campos.

Reglas:
- Si un campo está vacío o es ilegible, devuelve una cadena vacía "" (no inventes datos).
- Transcribe nombres propios con mayúscula inicial (ej: "Juan Carlos Ramos").
- La cédula (C.I.) solo con dígitos y puntos si los tiene.
- El teléfono tal como está escrito.
- "funcion" corresponde a la pregunta "¿Ejerce usted alguna función en la iglesia y desde cuándo?" — extrae solo el nombre de la función (ej: "Supervisora de Evangelismo"), sin la fecha.
- "foto_ymin", "foto_xmin", "foto_ymax", "foto_xmax": coordenadas del recuadro donde está la FOTOGRAFÍA del rostro de la persona pegada o impresa en la planilla, normalizadas de 0 a 1000 respecto a la imagen completa (ymin = borde superior, xmin = izquierdo, ymax = inferior, xmax = derecho), como cadenas numéricas (ej: "150"). Ajusta el recuadro solo a la fotografía, sin incluir texto alrededor. Si no hay fotografía, devuelve cadenas vacías en las cuatro.`;

async function extractFromImage(dataUrl, onEspera) {
  // Publicado en la nube: el servidor lee la planilla (las claves no viajan al navegador)
  if (sb && location.protocol !== 'file:') {
    return cleanExtracted(await extraerEnServidor(dataUrl, onEspera));
  }

  // Orden de prioridad; si un proveedor falla, se intenta el siguiente
  const providers = [];
  if (settings.apiKey) providers.push(['Claude', extractWithClaude]);
  if (settings.geminiKey) providers.push(['Gemini', extractWithGemini]);
  if (settings.openrouterKey) providers.push(['OpenRouter', extractWithOpenRouter]);
  if (settings.groqKey) providers.push(['Groq', extractWithGroq]);
  if (!providers.length) throw new Error('No hay clave API configurada');

  let lastErr = null;
  for (const [name, fn] of providers) {
    try {
      return await fn(dataUrl);
    } catch (err) {
      console.warn(`Lectura con ${name} falló:`, err.message);
      lastErr = err;
    }
  }
  throw lastErr;
}

/* Lee la planilla en /api/extract. Reintenta cuando el fallo es pasajero
   (límite de lecturas por minuto de la IA, servidor ocupado, sin conexión
   momentánea), con esperas crecientes; los errores definitivos no se repiten. */
const ESPERAS_REINTENTO = [5000, 15000, 40000];
async function extraerEnServidor(dataUrl, onEspera) {
  let ultimo = null;
  for (let intento = 0; intento <= ESPERAS_REINTENTO.length; intento++) {
    try {
      let { data: { session } } = await sb.auth.getSession();
      let res = await llamarExtract(dataUrl, session);
      if (res.status === 401 && intento === 0) {
        // La sesión pudo vencer durante un lote largo: se renueva una vez
        ({ data: { session } } = await sb.auth.refreshSession());
        res = await llamarExtract(dataUrl, session);
      }
      if (res.ok) return await res.json();
      const j = await res.json().catch(() => ({}));
      const err = new Error(j.error || ('Error del servidor (' + res.status + ')'));
      err.pasajero = res.status === 429 || res.status >= 500;
      throw err;
    } catch (err) {
      if (err.pasajero === undefined) err.pasajero = esErrorRed(err);
      ultimo = err;
      if (!err.pasajero || intento === ESPERAS_REINTENTO.length) break;
      const ms = ESPERAS_REINTENTO[intento];
      if (onEspera) onEspera(ms, intento + 1);
      await new Promise(r => setTimeout(r, ms));
    }
  }
  throw ultimo;
}

function llamarExtract(dataUrl, session) {
  return fetch('/api/extract', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'authorization': 'Bearer ' + (session?.access_token || '')
    },
    body: JSON.stringify({ image: dataUrl })
  });
}

/* Valores devueltos por la IA → objeto con todas las claves como texto */
function cleanExtracted(parsed) {
  const out = {};
  for (const k of Object.keys(EXTRACT_SCHEMA.properties)) {
    const v = parsed[k];
    out[k] = (typeof v === 'string') ? v : (v == null ? '' : String(v));
  }
  out.ci = fmtCI(out.ci);
  out.telefono = fmtTel(out.telefono);
  return out;
}

/* Google Gemini (principal: gratuita y disponible en Venezuela) */
const GEMINI_MODELS = ['gemini-3.5-flash', 'gemini-flash-latest', 'gemini-3-flash-preview'];

async function extractWithGemini(dataUrl) {
  const [meta, b64] = dataUrl.split(',');
  const mime = (meta.match(/data:(.*?);/) || [])[1] || 'image/jpeg';
  const keys = Object.keys(EXTRACT_SCHEMA.properties);
  let lastErr = null;

  for (const model of GEMINI_MODELS) {
    try {
      const res = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(settings.geminiKey)}`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            contents: [{
              parts: [
                { text: EXTRACT_PROMPT + '\n\nResponde SOLO con un objeto JSON con exactamente estas claves (todas con valores de texto): ' + keys.join(', ') },
                { inline_data: { mime_type: mime, data: b64 } }
              ]
            }],
            generationConfig: { temperature: 0, response_mime_type: 'application/json' }
          })
        }
      );
      if (!res.ok) {
        let msg = 'Error ' + res.status;
        try { msg = (await res.json()).error?.message || msg; } catch {}
        if (/API key not valid|API_KEY_INVALID/i.test(msg)) throw new Error('Clave de Gemini inválida. Revísala en Ajustes.');
        if (res.status === 429) throw new Error('Límite gratuito de Gemini alcanzado. Espera un minuto e intenta de nuevo.');
        lastErr = new Error(msg);
        continue; // prueba el siguiente modelo
      }
      const data = await res.json();
      let text = (data.candidates?.[0]?.content?.parts || []).map(p => p.text || '').join('');
      if (!text) throw new Error('La IA no devolvió datos. Intenta con una foto más clara.');
      text = text.replace(/^```json\s*/i, '').replace(/```\s*$/, '');
      return cleanExtracted(JSON.parse(text));
    } catch (err) {
      if (err instanceof TypeError) throw new Error('Sin conexión a internet o Gemini no accesible desde esta red.');
      if (/inválida|Límite/.test(err.message)) throw err;
      lastErr = err;
    }
  }
  throw (lastErr || new Error('No se pudo leer la planilla'));
}

/* OpenRouter (respaldo) — API compatible con OpenAI, funciona desde Venezuela */
const OPENROUTER_MODELS = [
  'google/gemini-3-flash-preview',
  'google/gemini-2.5-flash',
  'meta-llama/llama-4-scout'
];

async function extractWithOpenRouter(dataUrl) {
  const keys = Object.keys(EXTRACT_SCHEMA.properties);
  let lastErr = null;
  for (const model of OPENROUTER_MODELS) {
    try {
      const res = await fetch('https://openrouter.ai/api/v1/chat/completions', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'authorization': 'Bearer ' + settings.openrouterKey
        },
        body: JSON.stringify({
          model,
          temperature: 0,
          max_tokens: 2048,
          response_format: { type: 'json_object' },
          messages: [{
            role: 'user',
            content: [
              { type: 'text', text: EXTRACT_PROMPT + '\n\nResponde SOLO con un objeto JSON con exactamente estas claves (todas con valores de texto): ' + keys.join(', ') },
              { type: 'image_url', image_url: { url: dataUrl } }
            ]
          }]
        })
      });
      if (!res.ok) {
        let msg = 'Error ' + res.status;
        try { msg = (await res.json()).error?.message || msg; } catch {}
        if (res.status === 401) throw new Error('Clave de OpenRouter inválida. Revísala en Ajustes.');
        if (res.status === 402) throw new Error('Sin crédito en OpenRouter. Revisa tu cuenta en openrouter.ai.');
        if (res.status === 429) throw new Error('Límite de OpenRouter alcanzado. Espera un momento.');
        lastErr = new Error(msg);
        continue;
      }
      const data = await res.json();
      let text = data.choices?.[0]?.message?.content;
      if (!text) throw new Error('La IA no devolvió datos');
      text = text.replace(/^```json\s*/i, '').replace(/```\s*$/, '');
      return cleanExtracted(JSON.parse(text));
    } catch (err) {
      if (err instanceof TypeError) throw new Error('Sin conexión con OpenRouter.');
      if (/inválida|crédito|Límite/.test(err.message)) throw err;
      lastErr = err;
    }
  }
  throw (lastErr || new Error('No se pudo leer la planilla'));
}

/* Groq (gratuita) — modelos Llama 4 con visión, API compatible con OpenAI */
const GROQ_MODELS = [
  'meta-llama/llama-4-maverick-17b-128e-instruct',
  'meta-llama/llama-4-scout-17b-16e-instruct'
];

async function extractWithGroq(dataUrl) {
  const keys = Object.keys(EXTRACT_SCHEMA.properties);
  let lastErr = null;
  for (const model of GROQ_MODELS) {
    try {
      const res = await fetch('https://api.groq.com/openai/v1/chat/completions', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'authorization': 'Bearer ' + settings.groqKey
        },
        body: JSON.stringify({
          model,
          temperature: 0,
          max_tokens: 2048,
          response_format: { type: 'json_object' },
          messages: [{
            role: 'user',
            content: [
              { type: 'text', text: EXTRACT_PROMPT + '\n\nResponde SOLO con un objeto JSON con exactamente estas claves (todas con valores de texto): ' + keys.join(', ') },
              { type: 'image_url', image_url: { url: dataUrl } }
            ]
          }]
        })
      });
      if (!res.ok) {
        let msg = 'Error ' + res.status;
        try { msg = (await res.json()).error?.message || msg; } catch {}
        if (res.status === 401) throw new Error('Clave de Groq inválida. Revísala en Ajustes.');
        if (res.status === 403) throw new Error('Groq no está disponible desde tu red (bloqueado por región). Configura una clave gratuita de Google Gemini en Ajustes.');
        if (res.status === 429) throw new Error('Límite de uso de Groq alcanzado. Espera un momento.');
        lastErr = new Error(msg);
        continue; // prueba el siguiente modelo (p. ej. si el modelo fue retirado)
      }
      const data = await res.json();
      const text = data.choices?.[0]?.message?.content;
      if (!text) throw new Error('La IA no devolvió datos');
      return cleanExtracted(JSON.parse(text));
    } catch (err) {
      // "Failed to fetch": bloqueo regional de Groq o sin internet
      if (err instanceof TypeError) throw new Error('Groq no está disponible desde tu red (bloqueado por región). Configura una clave gratuita de Google Gemini en Ajustes.');
      if (/inválida|Límite|Gemini/.test(err.message)) throw err;
      lastErr = err;
    }
  }
  throw (lastErr || new Error('No se pudo leer la planilla'));
}

/* Claude (opcional, mayor precisión con letra difícil) */
async function extractWithClaude(dataUrl) {
  const [meta, b64] = dataUrl.split(',');
  const mime = (meta.match(/data:(.*?);/) || [])[1] || 'image/jpeg';

  const body = {
    model: 'claude-opus-4-8',
    max_tokens: 4000,
    output_config: { format: { type: 'json_schema', schema: EXTRACT_SCHEMA } },
    messages: [{
      role: 'user',
      content: [
        { type: 'image', source: { type: 'base64', media_type: mime, data: b64 } },
        { type: 'text', text: EXTRACT_PROMPT }
      ]
    }]
  };

  const res = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-api-key': settings.apiKey,
      'anthropic-version': '2023-06-01',
      'anthropic-dangerous-direct-browser-access': 'true'
    },
    body: JSON.stringify(body)
  });

  if (!res.ok) {
    let msg = 'Error ' + res.status;
    try { msg = (await res.json()).error?.message || msg; } catch {}
    if (res.status === 401) msg = 'Clave API inválida. Revísala en Ajustes.';
    if (res.status === 429) msg = 'Límite de uso alcanzado. Espera un momento e intenta de nuevo.';
    throw new Error(msg);
  }

  const data = await res.json();
  const textBlock = (data.content || []).find(b => b.type === 'text');
  if (!textBlock) throw new Error('La IA no devolvió datos. Intenta con una foto más clara.');
  return JSON.parse(textBlock.text);
}

/* --- Subida de archivos --- */
const dropzone = $('#dropzone');
const fileInput = $('#fileInput');

dropzone.addEventListener('click', () => fileInput.click());
dropzone.addEventListener('dragover', (e) => { e.preventDefault(); dropzone.classList.add('drag'); });
dropzone.addEventListener('dragleave', () => dropzone.classList.remove('drag'));
dropzone.addEventListener('drop', (e) => {
  e.preventDefault(); dropzone.classList.remove('drag');
  addToQueue([...e.dataTransfer.files]);
});
fileInput.addEventListener('change', () => {
  addToQueue([...fileInput.files]);
  fileInput.value = '';
});

const esPDF = (f) => f.type === 'application/pdf' || /\.pdf$/i.test(f.name);
const esImagen = (f) => f.type.startsWith('image/') || /\.(jpe?g|png|webp)$/i.test(f.name);

/* pdf.js se carga solo cuando alguien sube un PDF */
let pdfjsListo = null;
function cargarPdfJs() {
  if (!pdfjsListo) {
    pdfjsListo = new Promise((resolve, reject) => {
      const sc = document.createElement('script');
      sc.src = 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.min.js';
      sc.onload = () => {
        window.pdfjsLib.GlobalWorkerOptions.workerSrc =
          'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js';
        resolve(window.pdfjsLib);
      };
      sc.onerror = () => { pdfjsListo = null; reject(new Error('no se pudo cargar el lector de PDF (revisa la conexión)')); };
      document.head.appendChild(sc);
    });
  }
  return pdfjsListo;
}

/* Convierte cada página del PDF en una imagen JPG (una planilla por página) */
async function paginasDePDF(file) {
  const pdfjs = await cargarPdfJs();
  const pdf = await pdfjs.getDocument({ data: await file.arrayBuffer() }).promise;
  const base = file.name.replace(/\.pdf$/i, '');
  const paginas = [];
  for (let n = 1; n <= pdf.numPages; n++) {
    const page = await pdf.getPage(n);
    const v1 = page.getViewport({ scale: 1 });
    const viewport = page.getViewport({ scale: Math.min(4, 2200 / Math.max(v1.width, v1.height)) });
    const cv = document.createElement('canvas');
    cv.width = Math.round(viewport.width); cv.height = Math.round(viewport.height);
    const ctx = cv.getContext('2d');
    ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, cv.width, cv.height);
    await page.render({ canvasContext: ctx, viewport }).promise;
    const blob = await new Promise(r => cv.toBlob(r, 'image/jpeg', 0.92));
    paginas.push(new File([blob], pdf.numPages > 1 ? `${base} (pág. ${n}).jpg` : `${base}.jpg`, { type: 'image/jpeg' }));
    page.cleanup();
  }
  return paginas;
}

async function addToQueue(entrada) {
  const files = [];
  const descartados = [];
  const pdfs = entrada.filter(esPDF);
  if (pdfs.length) toast(`Abriendo ${pdfs.length} PDF…`);
  for (const f of entrada) {
    if (esPDF(f)) {
      try { files.push(...await paginasDePDF(f)); }
      catch (err) { descartados.push(`${f.name}: ${err.message}`); }
    } else if (esImagen(f)) {
      files.push(f);
    } else {
      descartados.push(`${f.name}: formato no compatible (usa JPG, PNG o PDF)`);
    }
  }
  if (descartados.length) {
    toast(descartados.slice(0, 2).join('. ') + (descartados.length > 2 ? ` (y ${descartados.length - 2} más)` : ''), 'err', 8000);
  }
  if (!files.length) return;
  state.queue.push(...files);
  // Solo arranca el procesamiento si no hay una planilla en revisión
  if (!$('#stepUpload').classList.contains('hidden')) {
    // Varias planillas + IA disponible: creación automática en lote.
    // Una sola: flujo de revisión manual.
    if (state.queue.length > 1 && hasAI()) runBatch();
    else processNext();
  } else {
    updateQueueInfo();
    toast(`${files.length} planilla(s) añadidas a la cola`);
  }
}

function showStep(step) {
  ['upload', 'batch', 'processing', 'review'].forEach(s => {
    const el = $('#step' + s[0].toUpperCase() + s.slice(1));
    if (el) el.classList.toggle('hidden', s !== step);
  });
}

/* ============ MODO LOTE: crea los miembros automáticamente ============ */

function memberFromExtracted(extracted) {
  const member = { fechaRegistro: new Date().toISOString(), estado: 'Activo' };
  FIELD_KEYS.forEach(k => { member[k] = ''; });
  for (const [snake, campo] of Object.entries(SNAKE_TO_FORM)) {
    if (typeof extracted[snake] === 'string') member[campo] = extracted[snake].trim();
  }
  return member;
}

/* Recorta la foto de la persona a partir del recuadro detectado por la IA */
function cropPhotoFromBox(dataUrl, box) {
  return new Promise((resolve) => {
    if (!box) return resolve(null);
    const img = new Image();
    img.onload = () => {
      const pad = -0.01; // encoge un poco el recuadro para no incluir papel alrededor
      const x1 = Math.max(0, (box.xs / 1000 - pad) * img.width);
      const y1 = Math.max(0, (box.ys / 1000 - pad) * img.height);
      const x2 = Math.min(img.width, (box.xe / 1000 + pad) * img.width);
      const y2 = Math.min(img.height, (box.ye / 1000 + pad) * img.height);
      if (x2 - x1 < 15 || y2 - y1 < 15) return resolve(null);
      const out = document.createElement('canvas');
      const targetW = 480;
      out.width = targetW;
      out.height = Math.round((y2 - y1) * targetW / (x2 - x1));
      out.getContext('2d').drawImage(img, x1, y1, x2 - x1, y2 - y1, 0, 0, out.width, out.height);
      resolve(out.toDataURL('image/jpeg', 0.9));
    };
    img.onerror = () => resolve(null);
    img.src = dataUrl;
  });
}

function addBatchLog(tipo, texto) {
  const div = document.createElement('div');
  div.className = 'batch-line ' + tipo;
  div.textContent = texto;
  $('#batchLog').appendChild(div);
  $('#batchLog').scrollTop = $('#batchLog').scrollHeight;
}

/* Lectura en lote: dos planillas a la vez (la IA tarda varios segundos por
   planilla). Las comprobaciones de duplicados se hacen sin pausas entre la
   consulta y el registro, así dos planillas de la misma persona que se lean
   a la vez no crean dos miembros. */
const LOTE_PARALELO = 2;
const lote = { activo: false, detener: false, wakeLock: null };

function avisoSalidaLote(e) {
  if (!lote.activo) return;
  e.preventDefault();
  e.returnValue = 'Hay planillas procesándose. Si sales se detiene el lote.';
}
window.addEventListener('beforeunload', avisoSalidaLote);

/* Evita que la pantalla se apague durante un lote largo (si el equipo lo permite) */
async function pedirPantallaEncendida() {
  try { lote.wakeLock = await navigator.wakeLock?.request('screen'); } catch {}
}
document.addEventListener('visibilitychange', () => {
  if (lote.activo && document.visibilityState === 'visible') pedirPantallaEncendida();
});

$('#btnBatchStop').addEventListener('click', () => {
  lote.detener = true;
  $('#btnBatchStop').disabled = true;
  $('#btnBatchStop').innerHTML = '<i data-lucide="loader"></i> Deteniendo…';
  refreshIcons();
});

/* Vincula al miembro nuevo con la persona de un equipo de cosecha que tiene
   su nombre y aún no tiene ficha. Solo si hay una única coincidencia clara:
   todas las palabras del nombre del equipo están en el nombre completo. */
async function vincularConEquipo(member) {
  const palabras = (t) => norm(t).split(/[^a-z]+/).filter(w => w && !['de', 'del', 'la', 'los'].includes(w));
  const delMiembro = palabras(member.nombres);
  const encaja = (w) => delMiembro.some(x => x === w || (w.length >= 4 && x.startsWith(w)) || (w.length === 1 && x.startsWith(w)));
  const candidatos = [];
  for (const eq of EQUIPOS) {
    (eq.integrantes || []).forEach((p, i) => {
      if (p.miembroId != null) return;
      const ps = palabras(p.nombre);
      // Con una sola palabra ("Angi") hace falta que sea el primer nombre exacto
      const ok = ps.length >= 2 ? ps.every(encaja) : ps.length === 1 && delMiembro[0] === ps[0];
      if (ok) candidatos.push({ eq, i });
    });
  }
  if (candidatos.length !== 1) return null;
  const { eq, i } = candidatos[0];
  const integrantes = eq.integrantes.map((p, k) => k === i ? { ...p, miembroId: member.id } : p);
  try {
    await guardarEquipo({ ...eq, integrantes });
    return { rol: integrantes[i].rol, equipo: nombreEquipo(eq) };
  } catch { return null; }
}

async function runBatch() {
  if (lote.activo) return; // ya hay un lote corriendo: los archivos nuevos entran a su cola
  lote.activo = true;
  lote.detener = false;
  pedirPantallaEncendida();

  const failed = [];      // con error o que requieren revisión manual
  const createdIds = [];
  const creados = [];     // miembros creados en esta pasada (para detectar duplicados entre sí)
  const enCurso = new Set(); // huellas SHA que se están leyendo ahora mismo
  const c = { leidas: 0, saved: 0, skipped: 0, revisar: 0, error: 0, equipos: 0 };
  let totalVisto = state.queue.length;

  showStep('batch');
  $('#batchTitle').textContent = 'Procesando planillas…';
  $('#batchLog').innerHTML = '';
  $('#batchActions').classList.add('hidden');
  $('#btnBatchStop').classList.remove('hidden');
  $('#btnBatchStop').disabled = false;
  $('#btnBatchStop').innerHTML = '<i data-lucide="pause"></i> Detener después de las que se están leyendo';
  refreshIcons();
  updateQueueInfo();

  const pintar = (texto) => {
    totalVisto = Math.max(totalVisto, c.leidas + state.queue.length + enCurso.size);
    $('#batchBarFill').style.width = Math.round(c.leidas / Math.max(1, totalVisto) * 100) + '%';
    if (texto) $('#batchStatus').textContent = texto;
    $('#batchCuentas').innerHTML = [
      ['ok', c.saved, 'creados'], ['warn', c.skipped, 'omitidos por duplicado'],
      ['info', c.revisar, 'para revisar'], ['err', c.error, 'con error']
    ].map(([t, n, l]) => `<span class="cuenta-${t}"><b>${n}</b> ${l}</span>`).join('') +
      `<span class="cuenta-total">${c.leidas} de ${totalVisto}</span>`;
  };
  pintar('Preparando…');

  async function procesar(file) {
    let huella = null;
    try {
      const dataUrl = await resizeImage(file, 2000, 0.9);

      // 1) ¿Es la misma imagen de una planilla ya registrada? (se decide sin gastar IA)
      huella = await huellaPlanilla(file, dataUrl);
      if (huella.sha && enCurso.has(huella.sha)) {
        c.skipped++;
        addBatchLog('warn', `${file.name}: es la misma imagen que otra del lote — omitida`);
        huella = null;
        return;
      }
      const dupImg = buscarPlanillaDuplicada(huella, creados);
      if (dupImg && dupImg.motivo === 'exacta') {
        c.skipped++;
        addBatchLog('warn', `${file.name}: es la misma imagen de la planilla de ${dupImg.miembro.nombres} — omitida`);
        return;
      }
      if (dupImg) {
        c.revisar++;
        file._aviso = `Esta imagen se parece mucho a la planilla de ${dupImg.miembro.nombres}`;
        failed.push(file);
        addBatchLog('info', `${file.name}: se parece mucho a la planilla de ${dupImg.miembro.nombres} — pasa a revisión manual`);
        return;
      }
      if (huella.sha) enCurso.add(huella.sha);

      // 2) Lectura con IA (con reintentos si la IA está ocupada)
      const extracted = await extractFromImage(dataUrl, (ms, n) =>
        addBatchLog('info', `${file.name}: la IA está ocupada, reintento ${n} en ${Math.round(ms / 1000)} s`));
      const member = memberFromExtracted(extracted);
      if (!member.nombres) throw new Error('no se pudo leer el nombre');
      member.planillaHash = huella.sha;
      member.planillaPhash = huella.phash;
      member.foto = await cropPhotoFromBox(dataUrl, boxFromExtracted(extracted));

      // 3) ¿Ya existe la persona? Misma cédula → se omite; mismo nombre y
      //    fecha de nacimiento (sin cédula) → revisión manual.
      //    Sin "await" entre la comprobación y el registro en "creados".
      const dupPersona = buscarPersonaDuplicada(member, creados);
      if (dupPersona && dupPersona.motivo === 'cedula') {
        c.skipped++;
        addBatchLog('warn', `${member.nombres} ya existe (C.I. ${member.ci}) — omitida`);
        return;
      }
      if (dupPersona) {
        c.revisar++;
        file._aviso = `Ya hay un miembro llamado ${dupPersona.miembro.nombres} con la misma fecha de nacimiento`;
        failed.push(file);
        addBatchLog('info', `${member.nombres}: ya hay un miembro con ese nombre y fecha de nacimiento — pasa a revisión manual`);
        return;
      }
      creados.push(member);

      try {
        member.id = await dbPut(member);
      } catch (err) {
        creados.splice(creados.indexOf(member), 1);
        throw err;
      }
      createdIds.push(member.id);
      c.saved++;
      const v = await vincularConEquipo(member);
      if (v) c.equipos++;
      addBatchLog('ok', `${member.nombres}${member.foto ? '' : ' (sin foto detectada)'}` +
        (v ? ` — vinculado como ${v.rol} en el ${v.equipo}` : ''));
    } catch (err) {
      c.error++;
      failed.push(file);
      addBatchLog('err', `${file.name}: ${err.message}`);
    } finally {
      if (huella?.sha) enCurso.delete(huella.sha);
      c.leidas++;
      pintar();
    }
  }

  async function trabajador() {
    while (state.queue.length && !lote.detener) {
      const file = state.queue.shift();
      updateQueueInfo();
      pintar(`Leyendo: ${file.name}`);
      await procesar(file);
    }
  }
  await Promise.all(Array.from({ length: LOTE_PARALELO }, trabajador));

  // Los datos se recargan una sola vez al final (no después de cada planilla)
  try { await refreshMembers(); } catch {}
  renderDashboard();
  lote.activo = false;
  try { await lote.wakeLock?.release(); } catch {}
  lote.wakeLock = null;

  const pendientes = state.queue.length; // si se detuvo antes de terminar
  $('#batchTitle').textContent = lote.detener && pendientes ? 'Lote detenido' : 'Lote completado';
  $('#btnBatchStop').classList.add('hidden');
  pintar(
    `${c.saved} miembro(s) creados` +
    (c.equipos ? `, ${c.equipos} vinculados a su equipo de cosecha` : '') +
    (c.revisar + c.error ? `. ${c.revisar + c.error} planilla(s) para revisar a mano.` : '.') +
    (pendientes ? ` Quedan ${pendientes} sin leer: súbelas de nuevo cuando quieras.` : '')
  );
  $('#batchActions').classList.remove('hidden');
  $('#btnBatchReviewFailed').classList.toggle('hidden', !failed.length);
  $('#btnBatchReviewFailed').innerHTML = `<i data-lucide="pen-line"></i> Revisar a mano (${failed.length})`;
  const btnCarnets = $('#btnBatchCarnets');
  btnCarnets.classList.toggle('hidden', !createdIds.length);
  btnCarnets.dataset.ids = createdIds.join(',');
  btnCarnets.innerHTML = `<i data-lucide="id-card"></i> Generar carnets (${createdIds.length})`;
  // Las que se detuvieron sin leer se descartan (se vuelven a subir); las fallidas quedan para revisar
  state.queue.length = 0;
  state.queue.push(...failed);
  updateQueueInfo();
  refreshIcons();
  if (c.saved) toast(`${c.saved} miembro(s) creados en lote`);
}

/* Salta a Carnets con los miembros recién creados ya seleccionados */
$('#btnBatchCarnets').addEventListener('click', (e) => {
  const ids = (e.currentTarget.dataset.ids || '').split(',').map(Number).filter(Boolean);
  selectedIds.clear();
  ids.forEach(id => selectedIds.add(id));
  state.queue.length = 0;
  showStep('upload');
  updateQueueInfo();
  goTab('carnets');
});

$('#btnBatchDone').addEventListener('click', () => {
  state.queue.length = 0;
  showStep('upload');
  updateQueueInfo();
  goTab('miembros');
});

$('#btnBatchReviewFailed').addEventListener('click', () => {
  if (state.queue.length) processNext();
  else showStep('upload');
});

function updateQueueInfo() {
  const q = $('#queueInfo');
  if (state.queue.length > 0) {
    q.textContent = `${state.queue.length} planilla(s) en cola`;
    q.classList.remove('hidden');
  } else {
    q.classList.add('hidden');
  }
}

async function processNext() {
  updateQueueInfo();
  if (!state.queue.length) { showStep('upload'); return; }

  const file = state.queue.shift();
  updateQueueInfo();
  state.fotoDataUrl = null;
  state.pendingBox = null;
  renderPhotoPreview();

  // Imagen a resolución alta para el recorte y la IA
  const dataUrl = await resizeImage(file, 2000, 0.9);
  state.planillaDataUrl = dataUrl;
  state.huella = await huellaPlanilla(file, dataUrl);

  // ¿Esta imagen ya fue registrada? Se pregunta antes de gastar la lectura de IA
  const dup = buscarPlanillaDuplicada(state.huella);
  if (dup) {
    const texto = dup.motivo === 'exacta'
      ? `Esta imagen es exactamente la misma planilla con la que se registró a ${dup.miembro.nombres}.`
      : `Esta imagen se parece mucho a la planilla con la que se registró a ${dup.miembro.nombres}.`;
    if (!confirm(texto + '\n\n¿Quieres revisarla de todas formas?\n(Cancelar = omitir esta planilla)')) {
      toast('Planilla omitida: ya estaba registrada', 'err');
      return processNext();
    }
  } else if (file._aviso) {
    toast(file._aviso + '. Revisa bien antes de guardar.', 'err', 7000);
  }

  if (hasAI()) {
    showStep('processing');
    try {
      const extracted = await extractFromImage(dataUrl);
      fillForm(extracted);
      state.pendingBox = boxFromExtracted(extracted); // foto detectada por la IA
      $('#reviewTitle').textContent = 'Verifica los datos extraídos';
    } catch (err) {
      toast('No se pudo leer la planilla: ' + err.message, 'err', 6000);
      fillForm({});
      $('#reviewTitle').textContent = 'Llena los datos manualmente';
    }
  } else {
    fillForm({});
    $('#reviewTitle').textContent = 'Llena los datos (sin IA configurada)';
  }

  showStep('review');
  setupCropCanvas(dataUrl);
}

/* Registro manual sin planilla */
$('#btnManual').addEventListener('click', () => {
  state.planillaDataUrl = null;
  state.fotoDataUrl = null;
  state.huella = null;
  renderPhotoPreview();
  fillForm({});
  $('#reviewTitle').textContent = 'Registro manual';
  showStep('review');
  clearCropCanvas();
});

function fillForm(data) {
  const form = $('#memberForm');
  form.reset();
  for (const [snake, formName] of Object.entries(SNAKE_TO_FORM)) {
    if (data[snake] !== undefined && form.elements[formName]) {
      form.elements[formName].value = data[snake];
    }
  }
}

/* --- Lienzo de recorte de foto --- */
const cropCanvas = $('#cropCanvas');
const cropCtx = cropCanvas.getContext('2d');
let cropImg = null;
let sel = null;       // {x,y,w,h} en coords del canvas
let dragging = false;

function clearCropCanvas() {
  cropImg = null; sel = null;
  cropCanvas.width = 10; cropCanvas.height = 10;
  $('#btnCrop').disabled = true;
  $('#cropHint').textContent = 'No hay planilla cargada. Puedes subir una foto aparte para el carnet.';
  $('.crop-wrap').style.display = 'none';
}

function setupCropCanvas(dataUrl) {
  $('.crop-wrap').style.display = '';
  $('#cropHint').textContent = 'Dibuja un recuadro sobre la foto de la persona para recortarla, o sube una foto aparte.';
  const img = new Image();
  img.onload = () => {
    cropImg = img;
    cropCanvas.width = img.width;
    cropCanvas.height = img.height;
    sel = null;
    $('#btnCrop').disabled = true;

    // Si la IA detectó la foto de la persona, recórtala automáticamente
    if (state.pendingBox) {
      const b = state.pendingBox;
      const pad = -0.01; // encoge un poco el recuadro para no incluir papel alrededor
      const x1 = Math.max(0, (b.xs / 1000 - pad) * img.width);
      const y1 = Math.max(0, (b.ys / 1000 - pad) * img.height);
      const x2 = Math.min(img.width, (b.xe / 1000 + pad) * img.width);
      const y2 = Math.min(img.height, (b.ye / 1000 + pad) * img.height);
      sel = { x: x1, y: y1, w: x2 - x1, h: y2 - y1 };
      state.pendingBox = null;
      if (cropSelection()) {
        $('#btnCrop').disabled = false;
        $('#cropHint').textContent = 'La foto se recortó automáticamente. Si no quedó bien, dibuja tú el recuadro y pulsa "Recortar selección".';
        toast('Foto recortada automáticamente');
      }
    }
    drawCrop();
  };
  img.src = dataUrl;
}

/* Recorta la selección actual y la usa como foto del miembro */
function cropSelection() {
  if (!cropImg || !sel || sel.w < 15 || sel.h < 15) return false;
  const out = document.createElement('canvas');
  const targetW = 480;
  const scale = targetW / sel.w;
  out.width = targetW;
  out.height = Math.round(sel.h * scale);
  out.getContext('2d').drawImage(cropImg, sel.x, sel.y, sel.w, sel.h, 0, 0, out.width, out.height);
  state.fotoDataUrl = out.toDataURL('image/jpeg', 0.9);
  renderPhotoPreview();
  return true;
}

function drawCrop() {
  if (!cropImg) return;
  cropCtx.drawImage(cropImg, 0, 0);
  if (sel && sel.w && sel.h) {
    cropCtx.save();
    cropCtx.fillStyle = 'rgba(0,20,60,.45)';
    // Oscurece todo menos la selección
    cropCtx.beginPath();
    cropCtx.rect(0, 0, cropCanvas.width, cropCanvas.height);
    cropCtx.rect(sel.x, sel.y, sel.w, sel.h);
    cropCtx.fill('evenodd');
    cropCtx.strokeStyle = '#feeb01';
    cropCtx.lineWidth = Math.max(3, cropCanvas.width / 300);
    cropCtx.strokeRect(sel.x, sel.y, sel.w, sel.h);
    cropCtx.restore();
  }
}

function canvasPos(e) {
  const r = cropCanvas.getBoundingClientRect();
  const cx = (e.touches ? e.touches[0].clientX : e.clientX);
  const cy = (e.touches ? e.touches[0].clientY : e.clientY);
  return {
    x: (cx - r.left) * (cropCanvas.width / r.width),
    y: (cy - r.top) * (cropCanvas.height / r.height)
  };
}

function cropStart(e) {
  if (!cropImg) return;
  e.preventDefault();
  const p = canvasPos(e);
  sel = { x: p.x, y: p.y, w: 0, h: 0, ox: p.x, oy: p.y };
  dragging = true;
}
function cropMove(e) {
  if (!dragging || !sel) return;
  e.preventDefault();
  const p = canvasPos(e);
  sel.x = Math.min(p.x, sel.ox);
  sel.y = Math.min(p.y, sel.oy);
  sel.w = Math.abs(p.x - sel.ox);
  sel.h = Math.abs(p.y - sel.oy);
  drawCrop();
}
function cropEnd() {
  if (!dragging) return;
  dragging = false;
  $('#btnCrop').disabled = !(sel && sel.w > 15 && sel.h > 15);
}

cropCanvas.addEventListener('mousedown', cropStart);
cropCanvas.addEventListener('mousemove', cropMove);
window.addEventListener('mouseup', cropEnd);
cropCanvas.addEventListener('touchstart', cropStart, { passive: false });
cropCanvas.addEventListener('touchmove', cropMove, { passive: false });
window.addEventListener('touchend', cropEnd);

$('#btnCrop').addEventListener('click', () => {
  if (cropSelection()) toast('Foto recortada');
});

$('#photoFileInput').addEventListener('change', async (e) => {
  const f = e.target.files[0];
  if (!f) return;
  state.fotoDataUrl = await resizeImage(f, 600, 0.9);
  renderPhotoPreview();
  e.target.value = '';
});

function renderPhotoPreview() {
  const box = $('#photoPreview');
  if (state.fotoDataUrl) {
    box.innerHTML = `<img src="${state.fotoDataUrl}" alt="">`;
    box.classList.add('has-photo');
  } else {
    box.innerHTML = '<span>Sin foto</span>';
    box.classList.remove('has-photo');
  }
}

/* --- Guardar miembro --- */
let savingMember = false; // evita registros duplicados por doble clic

$('#memberForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  if (savingMember) return;

  const form = e.target;
  const member = { fechaRegistro: new Date().toISOString(), estado: 'Activo' };
  FIELD_KEYS.forEach(k => { member[k] = (form.elements[k]?.value || '').trim(); });
  member.foto = state.fotoDataUrl || null;
  if (state.huella) {
    member.planillaHash = state.huella.sha;
    member.planillaPhash = state.huella.phash;
  }

  if (!member.nombres) { toast('El nombre es obligatorio', 'err'); return; }

  // Aviso si ya existe la persona (misma cédula, o mismo nombre y fecha de nacimiento)
  const dup = buscarPersonaDuplicada(member);
  if (dup) {
    const texto = dup.motivo === 'cedula'
      ? `Ya existe un miembro con la cédula ${member.ci} (${dup.miembro.nombres}).`
      : `Ya existe un miembro llamado ${dup.miembro.nombres} con la misma fecha de nacimiento.`;
    if (!confirm(texto + ' ¿Guardar de todas formas?')) return;
  }

  savingMember = true;
  const btn = $('#btnSaveMember');
  btn.disabled = true;
  try {
    await dbPut(member);
    state.huella = null;
    await refreshMembers();
    toast(`${member.nombres} guardado en la base de datos`);
    renderDashboard();

    if (state.queue.length) {
      processNext();
    } else {
      showStep('upload');
    }
  } catch (err) {
    toast('No se pudo guardar: ' + err.message, 'err');
  } finally {
    savingMember = false;
    btn.disabled = false;
  }
});

$('#btnCancelReview').addEventListener('click', () => {
  if (state.queue.length) processNext();
  else showStep('upload');
});

/* ============================================================
   MIEMBROS — tabla, búsqueda, edición, respaldo
   ============================================================ */
function memberMatches(m, q) {
  if (!q) return true;
  const hay = norm([m.nombres, m.ci, m.telefono, m.funcion, funcionMostrada(m), m.correo, m.direccion].join(' '));
  if (hay.includes(norm(q))) return true;
  // Cédulas y teléfonos: busca también solo por dígitos (con o sin puntos/guiones)
  const qd = q.replace(/\D/g, '');
  return qd.length >= 3 && (
    String(m.ci || '').replace(/\D/g, '').includes(qd) ||
    String(m.telefono || '').replace(/\D/g, '').includes(qd));
}

function estadoFilterMatch(m, filtro) {
  if (filtro === 'activos') return (m.estado || 'Activo') !== 'Inactivo';
  if (filtro === 'inactivos') return m.estado === 'Inactivo';
  if (filtro === 'porRenovar') return m.renovado === false;
  return true;
}

/* ---------------- Desplegables estilizados ----------------
   Reemplazan visualmente a los <select> nativos (que no se pueden
   estilizar) manteniendo el select oculto como fuente del valor. */
function cerrarSelects(excepto) {
  $$('.cselect-menu').forEach(m => { if (m !== excepto) m.classList.add('hidden'); });
}
document.addEventListener('click', () => cerrarSelects());

function customizarSelect(sel) {
  if (!sel || sel.dataset.custom) return;
  sel.dataset.custom = '1';

  const wrap = document.createElement('div');
  wrap.className = 'cselect';
  sel.parentNode.insertBefore(wrap, sel);
  wrap.appendChild(sel);

  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'cselect-btn';
  const menu = document.createElement('div');
  menu.className = 'cselect-menu hidden';
  wrap.append(btn, menu);

  const build = () => {
    const actual = sel.options[sel.selectedIndex];
    btn.innerHTML = `<span>${esc(actual ? actual.textContent : '')}</span><i data-lucide="chevron-down"></i>`;
    menu.innerHTML = [...sel.options].map((o, i) =>
      `<button type="button" class="cselect-opt${i === sel.selectedIndex ? ' sel' : ''}" data-i="${i}">${esc(o.textContent)}</button>`
    ).join('');
    refreshIcons();
  };

  btn.addEventListener('click', (e) => {
    e.stopPropagation();
    cerrarSelects(menu);
    build();
    menu.classList.toggle('hidden');
  });

  menu.addEventListener('click', (e) => {
    e.stopPropagation();
    const o = e.target.closest('.cselect-opt');
    if (!o) return;
    sel.selectedIndex = Number(o.dataset.i);
    sel.dispatchEvent(new Event('change'));
    build();
    menu.classList.add('hidden');
  });

  sel._rebuild = build;
  build();
}

/* ---------------- Filtros avanzados ---------------- */
const FILTROS = { funcion: '', foto: '', falta: '', anioRegistro: '', anioConversion: '', mesCumple: '', direccion: '' };

function anioEnTexto(t) {
  const m = String(t || '').match(/(19|20)\d{2}/);
  return m ? m[0] : '';
}

function mesNacimiento(t) {
  // dd/mm/aaaa, dd-mm-aaaa o dd.mm.aaaa
  const m = String(t || '').match(/^\s*\d{1,2}[\/\-.](\d{1,2})[\/\-.]/);
  return m ? String(parseInt(m[1], 10)) : '';
}

function matchAvanzado(m) {
  if (FILTROS.funcion && funcionMostrada(m) !== FILTROS.funcion) return false;
  if (FILTROS.foto === 'si' && !m.foto) return false;
  if (FILTROS.foto === 'no' && m.foto) return false;
  if (FILTROS.falta && String(m[FILTROS.falta] || '').trim()) return false;
  if (FILTROS.anioRegistro) {
    const anio = m.fechaRegistro ? String(new Date(m.fechaRegistro).getFullYear()) : '';
    if (anio !== FILTROS.anioRegistro) return false;
  }
  if (FILTROS.anioConversion && anioEnTexto(m.recibioCristo) !== FILTROS.anioConversion) return false;
  if (FILTROS.mesCumple && mesNacimiento(m.fechaNacimiento) !== FILTROS.mesCumple) return false;
  if (FILTROS.direccion && !norm(m.direccion).includes(norm(FILTROS.direccion))) return false;
  return true;
}

function hayFiltrosActivos() {
  return Object.values(FILTROS).some(v => v);
}

/* Rellena las opciones de los selectores según los datos reales */
function llenarOpcionesFiltros() {
  const llenar = (sel, valores) => {
    const el = $(sel);
    const actual = el.value;
    el.innerHTML = '<option value="">' + el.options[0].textContent + '</option>' +
      valores.map(v => `<option value="${esc(v)}">${esc(v)}</option>`).join('');
    el.value = valores.includes(actual) ? actual : '';
  };
  const funciones = [...new Set(MEMBERS.map(m => funcionMostrada(m)).filter(Boolean))].sort();
  const aniosReg = [...new Set(MEMBERS.map(m => m.fechaRegistro ? String(new Date(m.fechaRegistro).getFullYear()) : '').filter(Boolean))].sort();
  const aniosConv = [...new Set(MEMBERS.map(m => anioEnTexto(m.recibioCristo)).filter(Boolean))].sort();
  llenar('#fFuncion', funciones);
  llenar('#fAnioRegistro', aniosReg);
  llenar('#fAnioConversion', aniosConv);
  ['#fFuncion', '#fAnioRegistro', '#fAnioConversion'].forEach(s => {
    const el = $(s);
    if (el._rebuild) el._rebuild();
  });
}

$('#btnFiltros').addEventListener('click', () => {
  const panel = $('#filtrosAvanzados');
  const abrir = panel.classList.contains('hidden');
  if (abrir) llenarOpcionesFiltros();
  panel.classList.toggle('hidden', !abrir);
});

[['#fFuncion', 'funcion'], ['#fFoto', 'foto'], ['#fFalta', 'falta'], ['#fAnioRegistro', 'anioRegistro'],
 ['#fAnioConversion', 'anioConversion'], ['#fMesCumple', 'mesCumple']].forEach(([sel, clave]) => {
  $(sel).addEventListener('change', (e) => {
    FILTROS[clave] = e.target.value;
    renderMembersTable();
  });
});

$('#fDireccion').addEventListener('input', (e) => {
  FILTROS.direccion = e.target.value.trim();
  renderMembersTable();
});

$('#btnLimpiarFiltros').addEventListener('click', () => {
  Object.keys(FILTROS).forEach(k => { FILTROS[k] = ''; });
  ['#fFuncion', '#fFoto', '#fFalta', '#fAnioRegistro', '#fAnioConversion', '#fMesCumple'].forEach(s => {
    $(s).value = '';
    if ($(s)._rebuild) $(s)._rebuild();
  });
  $('#fDireccion').value = '';
  $('#searchInput').value = '';
  $('#filterEstado').value = 'todos';
  if ($('#filterEstado')._rebuild) $('#filterEstado')._rebuild();
  renderMembersTable();
});

/* Orden elegido en el selector de la tabla */
function ordenComparador() {
  const v = $('#sortOrden').value;
  if (v === 'za') return (a, b) => (b.nombres || '').localeCompare(a.nombres || '', 'es');
  if (v === 'recientes') return (a, b) => (b.fechaRegistro || '').localeCompare(a.fechaRegistro || '');
  return (a, b) => (a.nombres || '').localeCompare(b.nombres || '', 'es'); // A → Z
}

/* Lista tal como se ve en la tabla: búsqueda + filtros + orden */
function miembrosVisibles() {
  const q = $('#searchInput').value.trim();
  const filtro = $('#filterEstado').value;
  return MEMBERS
    .filter(m => memberMatches(m, q) && estadoFilterMatch(m, filtro) && matchAvanzado(m))
    .sort(ordenComparador());
}

function renderMembersTable() {
  const q = $('#searchInput').value.trim();
  const filtro = $('#filterEstado').value;
  const rows = miembrosVisibles();
  const tbody = $('#membersTbody');
  $('#btnFiltros').classList.toggle('filtros-activos', hayFiltrosActivos());
  $('#memberCount').textContent = (q || filtro !== 'todos' || hayFiltrosActivos())
    ? `${rows.length} de ${MEMBERS.length} miembros`
    : `${MEMBERS.length} miembro${MEMBERS.length === 1 ? '' : 's'}`;
  $('#membersEmpty').classList.toggle('hidden', rows.length > 0);
  tbody.innerHTML = rows.map(m => `
    <tr data-id="${m.id}" class="${m.estado === 'Inactivo' ? 'row-inactivo' : ''}">
      <td><div class="avatar">${m.foto ? `<img src="${m.foto}" alt="">` : esc(initials(m.nombres))}</div></td>
      <td class="td-name">${esc(m.nombres)}</td>
      <td>${esc(fmtCI(m.ci) || '—')}</td>
      <td>${esc(fmtTel(m.telefono) || '—')}</td>
      <td>${badgeFuncion(m)}</td>
      <td>
        ${m.estado === 'Inactivo'
          ? '<span class="badge badge-inactivo">Inactivo</span>'
          : (m.renovado === false ? '' : '<span class="estado-ok">Activo</span>')}
        ${m.renovado === false
          ? '<button class="badge-renovar" data-act="renovar" title="Clic cuando la persona renueve">Por renovar</button>'
          : ''}
      </td>
      <td>${fmtDate(m.fechaRegistro)}</td>
      <td class="td-actions">
        <button class="icon-btn" title="Descargar carnet" data-act="carnet"><i data-lucide="id-card"></i></button>
        <button class="icon-btn" title="Editar" data-act="edit"><i data-lucide="pencil"></i></button>
        <button class="icon-btn danger" title="Eliminar" data-act="del"><i data-lucide="trash-2"></i></button>
      </td>
    </tr>
  `).join('');
  refreshIcons();
}

$('#searchInput').addEventListener('input', renderMembersTable);
$('#filterEstado').addEventListener('change', renderMembersTable);
$('#sortOrden').addEventListener('change', renderMembersTable);

$('#membersTbody').addEventListener('click', async (e) => {
  const row = e.target.closest('tr[data-id]');
  if (!row) return;
  const id = Number(row.dataset.id);
  const m = MEMBERS.find(x => x.id === id);
  if (!m) return;

  const btn = e.target.closest('button[data-act]');
  if (!btn) {
    // Clic en cualquier parte de la fila: abre la ficha completa
    openViewModal(m);
    return;
  }

  if (btn.dataset.act === 'renovar') {
    m.renovado = true;
    await dbPut(m);
    await refreshMembers();
    renderMembersTable();
    toast(`${m.nombres}: renovación registrada`);
    return;
  }

  if (btn.dataset.act === 'del') {
    if (confirm(`¿Eliminar a ${m.nombres} de la base de datos?`)) {
      await dbDelete(id);
      await refreshMembers();
      renderMembersTable();
      renderDashboard();
      toast('Miembro eliminado');
    }
  } else if (btn.dataset.act === 'edit') {
    openEditModal(m);
  } else if (btn.dataset.act === 'carnet') {
    await downloadCarnetPNG([m]);
  }
});

/* --- Ficha del miembro (vista rápida) --- */
let viewingId = null;

/* Datos de la ficha agrupados como en la planilla. Solo se muestran los que
   tienen contenido: así la ficha se lee de un vistazo, sin filas de "—". */
const VIEW_GRUPOS = [
  ['Datos personales', [
    ['ci', 'Cédula'], ['telefono', 'Teléfono'], ['fechaNacimiento', 'Fecha de nacimiento'],
    ['lugarNacimiento', 'Lugar de nacimiento'], ['estadoCivil', 'Estado civil'], ['correo', 'Correo'],
    ['direccion', 'Dirección'], ['ocupacion', 'Ocupación'], ['profesion', 'Profesión']]],
  ['Familia', [
    ['esposo', 'Esposo(a)'], ['hijos', 'Hijos(as)'], ['padres', 'Padres'],
    ['viveConPadres', '¿Vive con sus padres?'], ['viveConEsposoHijos', '¿Vive con esposo(a) e hijos?']]],
  ['Fe y servicio', [
    ['recibioCristo', 'Recibió al Señor'], ['bautizo', 'Bautizo'],
    ['tiempoConfraternidad', 'Tiempo en la Confraternidad']]]
];

function openViewModal(m) {
  viewingId = m.id;
  const foto = m.foto
    ? `<img src="${m.foto}" alt="">`
    : `<span>${esc(initials(m.nombres))}</span>`;
  const valor = (key) => {
    if (key === 'ci') return fmtCI(m.ci);
    if (key === 'telefono') return fmtTel(m.telefono);
    return String(m[key] || '').trim();
  };
  const items = VIEW_GRUPOS.map(([titulo, campos]) => {
    const llenos = campos.filter(([k]) => valor(k));
    if (!llenos.length) return '';
    return `<h3 class="detail-sec">${titulo}</h3>
      <div class="detail-grid">${llenos.map(([k, label]) => `
        <div class="detail-item">
          <span class="detail-label">${label}</span>
          <span class="detail-value">${esc(valor(k))}</span>
        </div>`).join('')}</div>`;
  }).join('');
  // Lo que le falta para el carnet o la secretaría, en lenguaje sencillo
  const faltan = [
    !m.foto && 'foto', !valor('ci') && 'cédula', !valor('telefono') && 'teléfono',
    !valor('fechaNacimiento') && 'fecha de nacimiento'
  ].filter(Boolean);
  const aviso = faltan.length
    ? `<div class="view-falta"><i data-lucide="circle-alert"></i><span>Le falta: <b>${faltan.join(', ')}</b>. Puedes completarlo con <b>Editar</b>.</span></div>`
    : '';
  $('#viewBody').innerHTML = `
    <div class="view-layout">
      <div class="view-left">
        <div class="view-header">
          <div class="view-photo">${foto}</div>
          <div>
            <div class="view-name">${esc(m.nombres)}</div>
            <div class="view-funcion">${badgeFuncion(m)}</div>
            ${(() => {
              const r = rolEnEquipo(m.id);
              return r ? `<div class="view-equipo">${r.rol === 'Líder' ? 'Líder del' : 'Colaborador en el'} ${esc(nombreEquipo(r.equipo))}</div>` : '';
            })()}
            <div class="view-date">Registrado: ${fmtDate(m.fechaRegistro)}</div>
          </div>
        </div>
        ${aviso}
        ${items || '<p class="mini-vacio">Esta ficha todavía no tiene más datos.</p>'}
        <div id="viewHist" class="view-hist"></div>
      </div>
      <div class="view-carnet">${carnetHTML(m)}</div>
    </div>`;
  // Posición dentro de la lista visible (para revisar ficha por ficha)
  const lista = miembrosVisibles();
  const i = lista.findIndex(x => x.id === m.id);
  $('#viewPos').textContent = i >= 0 ? `${i + 1} de ${lista.length}` : '';
  $('#btnViewFoto').innerHTML = m.foto
    ? '<i data-lucide="crop"></i> Ajustar foto'
    : '<i data-lucide="image-up"></i> Subir foto';
  $('#viewModal').classList.remove('hidden');
  refreshIcons();
  cargarHistorialMiembro(m.id);
}

/* Pasar a la ficha anterior/siguiente sin cerrar el modal (también con ← →) */
function navegarFicha(delta) {
  const lista = miembrosVisibles();
  if (!lista.length) return;
  const i = lista.findIndex(x => x.id === viewingId);
  const j = ((i < 0 ? 0 : i + delta) + lista.length) % lista.length;
  openViewModal(lista[j]);
}

$('#btnViewPrev').addEventListener('click', () => navegarFicha(-1));
$('#btnViewNext').addEventListener('click', () => navegarFicha(1));
document.addEventListener('keydown', (e) => {
  if ($('#viewModal').classList.contains('hidden')) return;
  if (e.key === 'ArrowLeft') navegarFicha(-1);
  if (e.key === 'ArrowRight') navegarFicha(1);
});

$('#btnViewEdit').addEventListener('click', () => {
  const m = MEMBERS.find(x => x.id === viewingId);
  if (!m) return;
  $('#viewModal').classList.add('hidden');
  openEditModal(m);
});

$('#btnViewCarnet').addEventListener('click', async () => {
  const m = MEMBERS.find(x => x.id === viewingId);
  if (m) await downloadCarnetPNG([m]);
});

$('#btnViewWhatsApp').addEventListener('click', async () => {
  const m = MEMBERS.find(x => x.id === viewingId);
  if (m) await enviarWhatsApp(m);
});

/* --- Modal de edición --- */
let editingId = null;
let editPhoto = null;

function openEditModal(m) {
  editingId = m.id;
  editPhoto = m.foto || null;
  const form = $('#editForm');
  form.reset();
  FIELD_KEYS.forEach(k => { if (form.elements[k]) form.elements[k].value = m[k] || ''; });
  form.elements.estado.value = m.estado === 'Inactivo' ? 'Inactivo' : 'Activo';
  if (form.elements.estado._rebuild) form.elements.estado._rebuild();
  const pv = $('#editPhotoPreview');
  pv.innerHTML = editPhoto ? `<img src="${editPhoto}" alt="">` : '<span>Sin foto</span>';
  pv.classList.toggle('has-photo', !!editPhoto);
  $('#editModal').classList.remove('hidden');
}

$('#editPhotoInput').addEventListener('change', async (e) => {
  const f = e.target.files[0];
  if (!f) return;
  editPhoto = await resizeImage(f, 600, 0.9);
  $('#editPhotoPreview').innerHTML = `<img src="${editPhoto}" alt="">`;
  e.target.value = '';
});

$('#editForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const m = MEMBERS.find(x => x.id === editingId);
  if (!m) return;
  const form = e.target;
  FIELD_KEYS.forEach(k => { if (form.elements[k]) m[k] = form.elements[k].value.trim(); });
  m.ci = fmtCI(m.ci);
  m.telefono = fmtTel(m.telefono);
  m.estado = form.elements.estado.value;
  if (m.foto !== editPhoto) m._fotoAnterior = m.foto; // para borrar la vieja de Storage
  m.foto = editPhoto;
  await dbPut(m);
  await refreshMembers();
  renderMembersTable();
  renderDashboard();
  $('#editModal').classList.add('hidden');
  toast('✔ Cambios guardados');
});

/* --- Menú "Importar / exportar" --- */
function cerrarMenuDatos() {
  $('#menuDatos').classList.add('hidden');
  $('#btnMenuDatos').setAttribute('aria-expanded', 'false');
}
$('#btnMenuDatos').addEventListener('click', (e) => {
  e.stopPropagation();
  const abrir = $('#menuDatos').classList.contains('hidden');
  $('#menuDatos').classList.toggle('hidden', !abrir);
  $('#btnMenuDatos').setAttribute('aria-expanded', String(abrir));
  if (abrir) $('#menuDatos .menu-item').focus();
});
$('#menuDatos').addEventListener('click', (e) => { if (e.target.closest('.menu-item')) cerrarMenuDatos(); });
document.addEventListener('click', (e) => { if (!e.target.closest('.menu-wrap')) cerrarMenuDatos(); });
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && !$('#menuDatos').classList.contains('hidden')) {
    cerrarMenuDatos();
    $('#btnMenuDatos').focus();
  }
});

/* --- Respaldo / restauración / CSV --- */
function downloadBlob(name, blob) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  // Revocar enseguida cancela la descarga en algunos navegadores (Firefox, Safari)
  setTimeout(() => URL.revokeObjectURL(a.href), 10000);
}

function downloadFile(name, content, type) {
  downloadBlob(name, new Blob([content], { type }));
}

$('#btnExportJSON').addEventListener('click', () => {
  downloadFile(`respaldo_membresia_cfnj_${new Date().toISOString().slice(0,10)}.json`,
    JSON.stringify({ version: 2, miembros: MEMBERS, equipos: EQUIPOS }, null, 2), 'application/json');
  localStorage.setItem('cfnj_lastBackup', String(Date.now()));
  $('#backupBanner').classList.add('hidden');
  toast('Respaldo descargado');
});

$('#btnImportJSON').addEventListener('click', () => $('#importFileInput').click());
$('#importFileInput').addEventListener('change', async (e) => {
  const f = e.target.files[0];
  if (!f) return;
  try {
    await restaurarRespaldo(JSON.parse(await f.text()), true);
  } catch (err) {
    toast('No se pudo restaurar: ' + err.message, 'err');
  }
  e.target.value = '';
});

/* Restaura un respaldo .json (miembros y equipos) sin crear duplicados.
   Con confirmar=false carga la copia inicial del programa de escritorio. */
async function restaurarRespaldo(data, confirmar) {
  {
    const list = data.miembros || data;
    if (!Array.isArray(list)) throw new Error('Formato inválido');
    if (confirmar && !confirm(`El respaldo tiene ${list.length} miembro(s).\n\nLos que ya existan (misma cédula, o mismo nombre y fecha de nacimiento) se actualizarán con los datos del respaldo; el resto se agregará como nuevos. No se crean duplicados.\n\n¿Continuar?`)) {
      return;
    }
    let nuevos = 0, actualizados = 0, errores = 0;
    const agregados = []; // restaurados en esta pasada (por si el respaldo trae repetidos)
    const idsNuevos = new Map(); // id en el respaldo -> id en esta base (para los equipos)
    for (const m of list) {
      const rec = { ...m };
      delete rec.id;
      // Empareja con un miembro existente: por id (si el respaldo salió de esta
      // misma base y el nombre coincide), por cédula, o por nombre + fecha
      const porId = m.id != null && MEMBERS.find(x => x.id === m.id && nombreClave(x.nombres) === nombreClave(m.nombres));
      const existente = porId || buscarPersonaDuplicada(rec, agregados)?.miembro;
      if (existente) {
        rec.id = existente.id;
        if (!rec.foto && existente.foto) rec.foto = existente.foto; // no borrar una foto que el respaldo no trae
      }
      try {
        const id = await dbPut(rec);
        if (m.id != null) idsNuevos.set(m.id, existente ? existente.id : id);
        if (existente) actualizados++;
        else { nuevos++; agregados.push({ ...rec, id }); }
      } catch (err) {
        errores++;
        console.warn('No se pudo restaurar:', m.nombres, err.message);
      }
    }
    // Equipos de cosecha del respaldo: solo si esta base aún no tiene equipos
    let equiposMsg = '';
    if (Array.isArray(data.equipos) && data.equipos.length) {
      if (EQUIPOS.length) {
        equiposMsg = '. Los equipos del respaldo no se cargaron porque ya hay equipos';
      } else {
        let ok = 0;
        for (const eq of data.equipos) {
          const integrantes = (eq.integrantes || []).map(p => ({
            nombre: p.nombre || '', rol: p.rol === 'Líder' ? 'Líder' : 'Colaborador',
            miembroId: p.miembroId != null && idsNuevos.has(p.miembroId) ? idsNuevos.get(p.miembroId) : null
          }));
          try { await guardarEquipo({ orden: eq.orden || 0, integrantes }); ok++; } catch {}
        }
        equiposMsg = `, ${ok} equipo(s) de cosecha`;
      }
    }
    await refreshMembers();
    renderMembersTable();
    renderDashboard();
    toast(
      `Restauración: ${nuevos} nuevo(s), ${actualizados} actualizado(s)` + (errores ? `, ${errores} con error` : '') + equiposMsg,
      errores ? 'err' : 'ok', 7000
    );
  }
}

$('#btnExportCSV').addEventListener('click', () => {
  const headers = ['Nombres y apellidos','C.I.','Teléfono','Fecha de nacimiento','Lugar de nacimiento',
    'Estado civil','Correo','Dirección','Ocupación','Profesión','Esposo(a)','Hijos','Padres',
    'Vive con padres','Vive con esposo/hijos','Recibió a Cristo','Bautizo','Tiempo en la Confraternidad',
    'Función','Rol en cosecha','Equipo de cosecha','Estado','Fecha de registro'];
  const cols = ['nombres','ci','telefono','fechaNacimiento','lugarNacimiento','estadoCivil','correo',
    'direccion','ocupacion','profesion','esposo','hijos','padres','viveConPadres','viveConEsposoHijos',
    'recibioCristo','bautizo','tiempoConfraternidad','funcion'];
  const q = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
  const BOM = '﻿'; // para que Excel abra bien los acentos
  const lines = [headers.map(q).join(';')];
  for (const m of MEMBERS) {
    lines.push([...cols.map(c =>
      q(c === 'ci' ? fmtCI(m.ci) : c === 'telefono' ? fmtTel(m.telefono) : m[c])
    ), q(rolEnEquipo(m.id)?.rol || ''), q(rolEnEquipo(m.id) ? nombreEquipo(rolEnEquipo(m.id).equipo) : ''),
    q(m.estado || 'Activo'), q(fmtDate(m.fechaRegistro))].join(';'));
  }
  // BOM para que Excel abra bien los acentos
  downloadFile(`membresia_cfnj_${settings.anio}.csv`, BOM + lines.join('\r\n'), 'text/csv;charset=utf-8');
  toast('CSV descargado');
});

/* --- Lista básica (nombre, cédula y teléfono) --- */
function listaBasica() {
  return miembrosVisibles(); // mismo orden y filtros que muestra la tabla
}

function listaTexto(rows) {
  const lineas = [
    `MEMBRESÍA ${settings.anio} — Confraternidad Cristiana Nueva Jerusalén`,
    `${rows.length} miembro${rows.length === 1 ? '' : 's'}`,
    ''
  ];
  rows.forEach((m, i) => {
    lineas.push(`${i + 1}. ${m.nombres || 'Sin nombre'} — C.I. ${fmtCI(m.ci) || '—'} — Tel. ${fmtTel(m.telefono) || '—'}`);
  });
  return lineas.join('\n');
}

function listaTablaHTML(rows) {
  const filas = rows.map((m, i) => `
    <tr>
      <td class="num">${i + 1}</td>
      <td>${esc(m.nombres || '')}</td>
      <td>${esc(fmtCI(m.ci) || '—')}</td>
      <td>${esc(fmtTel(m.telefono) || '—')}</td>
    </tr>`).join('');
  return `
    <h1>Confraternidad Cristiana Nueva Jerusalén</h1>
    <h2>Lista de miembros — Membresía ${esc(settings.anio)}</h2>
    <p class="total">${rows.length} miembro${rows.length === 1 ? '' : 's'}</p>
    <table>
      <thead><tr><th>N°</th><th>Nombres y apellidos</th><th>C.I.</th><th>Teléfono</th></tr></thead>
      <tbody>${filas}</tbody>
    </table>`;
}

const LISTA_DOC_CSS = `
  body { font-family: 'Segoe UI', Arial, sans-serif; color: #1c2333; margin: 24px; }
  h1 { font-size: 17px; color: #005FB2; margin: 0 0 2px; }
  h2 { font-size: 14px; font-weight: 600; margin: 0 0 4px; }
  .total { font-size: 12px; color: #555; margin: 0 0 14px; }
  table { width: 100%; border-collapse: collapse; font-size: 12px; }
  th, td { border: 1px solid #b9c2d0; padding: 5px 8px; text-align: left; }
  th { background: #005FB2; color: #fff; }
  tr:nth-child(even) td { background: #f2f6fb; }
  td.num { width: 34px; text-align: center; color: #555; }`;

$('#btnExportLista').addEventListener('click', () => {
  const n = listaBasica().length;
  if (!n) { toast('No hay miembros que exportar', 'err'); return; }
  $('#listaCount').textContent = `${n} miembro${n === 1 ? '' : 's'}`;
  $('#listaModal').classList.remove('hidden');
});

$('#btnListaCopiar').addEventListener('click', async () => {
  const texto = listaTexto(listaBasica());
  let copiado = false;
  try {
    await navigator.clipboard.writeText(texto);
    copiado = true;
  } catch {
    // Respaldo para navegadores sin la API del portapapeles o sin permiso
    const ta = document.createElement('textarea');
    ta.value = texto;
    ta.style.cssText = 'position:fixed;opacity:0;top:0;left:0';
    document.body.appendChild(ta);
    ta.select();
    try { copiado = document.execCommand('copy'); } catch {}
    ta.remove();
  }
  if (copiado) {
    $('#listaModal').classList.add('hidden');
    toast('Lista copiada: pégala en WhatsApp o donde la necesites');
  } else {
    toast('No se pudo copiar al portapapeles; descarga el TXT', 'err');
  }
});

$('#btnListaTXT').addEventListener('click', () => {
  downloadFile(`lista_membresia_${settings.anio}.txt`, listaTexto(listaBasica()), 'text/plain;charset=utf-8');
  $('#listaModal').classList.add('hidden');
  toast('Lista TXT descargada');
});

$('#btnListaWord').addEventListener('click', () => {
  // Documento HTML con extensión .doc: Word lo abre con formato sin necesitar librerías
  const html = `<html xmlns:o="urn:schemas-microsoft-com:office:office" xmlns:w="urn:schemas-microsoft-com:office:word">
    <head><meta charset="utf-8"><title>Lista de miembros</title><style>${LISTA_DOC_CSS}</style></head>
    <body>${listaTablaHTML(listaBasica())}</body></html>`;
  downloadFile(`lista_membresia_${settings.anio}.doc`, '﻿' + html, 'application/msword');
  $('#listaModal').classList.add('hidden');
  toast('Lista Word descargada');
});

$('#btnListaPDF').addEventListener('click', () => {
  const win = window.open('', '_blank');
  if (!win) { toast('El navegador bloqueó la ventana de impresión', 'err'); return; }
  win.document.write(`<!doctype html><html><head><meta charset="utf-8"><title>Lista de miembros</title>
    <style>${LISTA_DOC_CSS} @page { margin: 14mm; } thead { display: table-header-group; } tr { page-break-inside: avoid; }</style>
    </head><body>${listaTablaHTML(listaBasica())}
    <script>window.onload = () => setTimeout(() => window.print(), 150);<\/script></body></html>`);
  win.document.close();
  $('#listaModal').classList.add('hidden');
});

/* --- Descargar las fotos de los miembros (para el carnet u otros usos) --- */
const fotosSeleccion = new Set();

function miembrosConFoto() {
  const q = $('#fotosSearch').value.trim();
  return miembrosVisibles().filter(m => m.foto && (!q || norm(m.nombres || '').includes(norm(q))));
}

function renderFotosList() {
  const lista = miembrosConFoto();
  // Descarta selecciones que ya no están a la vista (p. ej. al filtrar)
  const visibles = new Set(lista.map(m => m.id));
  [...fotosSeleccion].forEach(id => { if (!visibles.has(id)) fotosSeleccion.delete(id); });

  $('#fotosList').innerHTML = lista.length ? lista.map(m => `
    <label class="cm-item" data-id="${m.id}">
      <input type="checkbox" ${fotosSeleccion.has(m.id) ? 'checked' : ''}>
      <div class="avatar"><img src="${m.foto}" alt=""></div>
      <div>
        <div class="cm-name">${esc(m.nombres)}</div>
        <div class="cm-sub">${m.ci ? 'C.I. ' + esc(fmtCI(m.ci)) : ''}</div>
      </div>
    </label>
  `).join('') : '<p class="empty-msg">Ningún miembro con foto coincide con el filtro.</p>';

  $('#fotosCheckAll').checked = lista.length > 0 && fotosSeleccion.size === lista.length;
  const n = fotosSeleccion.size;
  $('#btnFotosDescargar').disabled = !n;
  $('#btnFotosDescargar').innerHTML = `<i data-lucide="download"></i> Descargar${n ? ` (${n})` : ''}`;
  refreshIcons();
}

$('#btnExportFotos').addEventListener('click', () => {
  if (!MEMBERS.some(m => m.foto)) { toast('Ningún miembro tiene foto todavía', 'err'); return; }
  fotosSeleccion.clear();
  $('#fotosSearch').value = '';
  renderFotosList();
  $('#fotosModal').classList.remove('hidden');
});

$('#fotosSearch').addEventListener('input', renderFotosList);

$('#fotosList').addEventListener('change', (e) => {
  const item = e.target.closest('.cm-item');
  if (!item) return;
  const id = Number(item.dataset.id);
  if (e.target.checked) fotosSeleccion.add(id); else fotosSeleccion.delete(id);
  renderFotosList();
});

$('#fotosCheckAll').addEventListener('change', (e) => {
  const lista = miembrosConFoto();
  if (e.target.checked) lista.forEach(m => fotosSeleccion.add(m.id));
  else fotosSeleccion.clear();
  renderFotosList();
});

$('#btnFotosDescargar').addEventListener('click', async () => {
  const sel = MEMBERS.filter(m => fotosSeleccion.has(m.id) && m.foto);
  if (!sel.length) return;
  // Varias fotos: un solo ZIP (los navegadores bloquean muchas descargas seguidas)
  if (sel.length > 1 && window.JSZip) {
    toast(`Preparando ${sel.length} fotos…`);
    const zip = new JSZip();
    const usados = new Set();
    let fallos = 0;
    for (const m of sel) {
      try {
        const blob = await (await fetch(m.foto)).blob(); // sirve igual para base64 y Storage
        const ext = blob.type === 'image/png' ? 'png' : blob.type === 'image/webp' ? 'webp' : 'jpg';
        // Sin tildes: el Explorador de Windows muestra mal los nombres acentuados dentro de un ZIP
        const base = `foto_${nombreArchivo(m)}`.normalize('NFD').replace(/[̀-ͯ]/g, '');
        let nombre = base;
        for (let i = 2; usados.has(nombre); i++) nombre = `${base}_${i}`;
        usados.add(nombre);
        zip.file(`${nombre}.${ext}`, blob);
      } catch { fallos++; }
    }
    const zipBlob = await zip.generateAsync({ type: 'blob' });
    downloadBlob(`fotos_membresia_${settings.anio}.zip`, zipBlob);
    $('#fotosModal').classList.add('hidden');
    toast(`${sel.length - fallos} foto(s) descargadas en un ZIP` + (fallos ? `, ${fallos} no se pudieron bajar` : ''), fallos ? 'err' : 'ok');
    return;
  }
  toast(`Descargando ${sel.length} foto(s)…`);
  for (const m of sel) {
    let href = m.foto, ext = 'jpg';
    if (esFotoBase64(m.foto)) {
      ext = ((m.foto.match(/^data:image\/(\w+)/) || [])[1] || 'png').replace('jpeg', 'jpg');
    } else {
      // Foto en Storage: se baja como archivo para que el navegador la guarde en vez de abrirla
      try {
        const blob = await (await fetch(m.foto)).blob();
        ext = blob.type === 'image/png' ? 'png' : blob.type === 'image/webp' ? 'webp' : 'jpg';
        href = URL.createObjectURL(blob);
      } catch {
        toast(`No se pudo descargar la foto de ${m.nombres}`, 'err');
        continue;
      }
    }
    const a = document.createElement('a');
    a.download = `foto_${nombreArchivo(m)}.${ext}`;
    a.href = href;
    a.click();
    if (href !== m.foto) setTimeout(() => URL.revokeObjectURL(href), 5000);
    // Pausa breve: evita que el navegador bloquee las descargas múltiples
    await new Promise(r => setTimeout(r, 300));
  }
  toast(`${sel.length} foto(s) descargadas`);
});

/* --- Planilla de membresía en blanco (para imprimir y llenar a mano) --- */
function planillaBlancoHTML() {
  const logo = (window.ASSETS && window.ASSETS.logo) || 'logo.png';
  const linea = (label, clase = '') => `<div class="campo ${clase}"><b>${label}</b><span class="raya"></span></div>`;
  const renglon = () => '<div class="renglon"></div>';
  return `<!doctype html><html><head><meta charset="utf-8"><base href="${location.href}">
  <title>Planilla de membresía ${esc(settings.anio)}</title>
  <style>
    * { box-sizing: border-box; }
    body { font-family: 'Segoe UI', Arial, sans-serif; color: #111; margin: 0; padding: 10mm 14mm; font-size: 12.5px; line-height: 1.35; }
    .cab { display: flex; justify-content: space-between; align-items: flex-start; margin-bottom: 4mm; }
    .cab img { height: 15mm; }
    .cab-der { text-align: right; }
    .cab-der b { font-size: 13.5px; }
    .cab-der .rif { font-size: 11px; color: #333; }
    .tit-row { display: flex; justify-content: space-between; align-items: flex-start; }
    h1 { flex: 1; text-align: center; font-size: 16px; letter-spacing: 1px; margin: 2mm 0 4mm; }
    .foto { width: 25mm; height: 30mm; border: 1.5px solid #111; display: flex; align-items: center; justify-content: center; font-size: 10px; letter-spacing: 1px; color: #333; }
    .campo { display: flex; align-items: flex-end; gap: 4px; margin: 2.2mm 0; }
    .campo b { white-space: nowrap; }
    .raya { flex: 1; border-bottom: 1px solid #111; min-height: 4.2mm; }
    .renglon { border-bottom: 1px solid #111; height: 5.5mm; }
    .seccion { font-weight: 700; margin: 4mm 0 1mm; }
    .pregunta { font-weight: 700; margin: 3.5mm 0 1mm; }
    .corta .raya { flex: 0 0 30mm; }
    .dos-col { display: flex; gap: 8mm; }
    .dos-col .campo { flex: 1; }
    @page { size: letter; margin: 8mm; }
    @media print { body { padding: 4mm 8mm; } }
  </style></head><body>
    <div class="cab">
      <img src="${logo}" alt="">
      <div class="cab-der">
        <b>Confraternidad Cristiana "Nueva Jerusalén"</b>
        <div class="rif">RIF ${esc(settings.rif)}</div>
      </div>
    </div>
    <div class="tit-row">
      <h1>MEMBRESÍA ${esc(settings.anio)}</h1>
      <div class="foto">FOTO</div>
    </div>
    ${linea('Nombres y apellidos:')}
    <div class="dos-col">
      ${linea('C.I:')}
      ${linea('Fecha de Nacimiento:')}
    </div>
    ${linea('Lugar de Nacimiento:')}
    ${linea('Estado Civil:', 'corta')}
    ${linea('Correo electrónico:')}
    ${linea('Teléfono:')}
    ${linea('Dirección:')}
    ${linea('Ocupación Actual:')}
    ${linea('Profesión o grado de instrucción:')}
    <div class="seccion">Sobre su familia:</div>
    ${linea('Esposo(a):')}
    ${linea('Hijos(as):')}
    ${linea('Padres(as):')}
    ${linea('En caso de ser soltero ¿Vive usted con sus padres?:', 'corta')}
    ${linea('En caso de ser casado (a) ¿Vive con su esposo (a) y sus hijos?:', 'corta')}
    ${linea('Explique:')}
    <div class="seccion">Sobre su fe:</div>
    <div class="pregunta">¿Cuándo recibió al Señor Jesucristo en su vida?:</div>
    ${renglon()}${renglon()}
    <div class="pregunta">¿Cuándo y dónde se bautizó?:</div>
    ${renglon()}${renglon()}
    <div class="pregunta">¿Qué tiempo tiene en la Confraternidad Cristiana Nueva Jerusalén?</div>
    ${renglon()}
    <div class="pregunta">¿Ejerce usted alguna función en la iglesia y desde cuándo?</div>
    ${renglon()}${renglon()}
    <script>window.onload = () => setTimeout(() => window.print(), 200);<\/script>
  </body></html>`;
}

$('#btnPlanillaBlanco').addEventListener('click', () => {
  const win = window.open('', '_blank');
  if (!win) { toast('El navegador bloqueó la ventana de impresión', 'err'); return; }
  win.document.write(planillaBlancoHTML());
  win.document.close();
});

/* ============================================================
   CARNETS — vista previa, PNG y PDF masivo
   ============================================================ */
const selectedIds = new Set();

/* QR de verificación: al escanearlo muestra los datos del miembro */
function memberQRDataUrl(m) {
  if (!window.qrcode) return '';
  try {
    if (qrcode.stringToBytesFuncs && qrcode.stringToBytesFuncs['UTF-8']) {
      qrcode.stringToBytes = qrcode.stringToBytesFuncs['UTF-8'];
    }
    const texto =
      'CONFRATERNIDAD CRISTIANA NUEVA JERUSALEN\n' +
      'Miembro: ' + (m.nombres || '') + '\n' +
      'C.I.: ' + (m.ci || '-') + '\n' +
      'Funcion: ' + (funcionMostrada(m) || 'Miembro') + '\n' +
      'Membresia ' + settings.anio + ' - ' + ((m.estado || 'Activo').toUpperCase()) + '\n' +
      'RIF ' + settings.rif;
    const qr = qrcode(0, 'M');
    qr.addData(texto);
    qr.make();
    return qr.createDataURL(4, 2);
  } catch { return ''; }
}

/* ---- Nombre del carnet: primer nombre y primer apellido ----
   "Juan Carlos Ramos" → "Juan Ramos"; "Ana Cristina Añez Bermúdez" → "Ana Añez";
   "Mariam de los Ángeles Acayo Lameda" → "Mariam Acayo". Las partículas (de, del,
   la, los) van unidas a la palabra siguiente y las iniciales ("G.", "M") se ignoran.
   Con 3 palabras se asume nombre + nombre/apellido + apellido y se toma la última.
   Si la ficha trae "nombreCarnet", ese manda (para casos como apellidos primero). */
function nombreCorto(nombre) {
  const t = String(nombre || '').trim().split(/\s+/).filter(Boolean);
  const grupos = [];
  for (let i = 0; i < t.length; i++) {
    if (/^(de|del|la|las|los|y)$/i.test(t[i]) && i < t.length - 1) {
      let g = t[i];
      while (i + 1 < t.length && /^(de|del|la|las|los)$/i.test(t[i + 1])) g += ' ' + t[++i];
      if (i + 1 < t.length) g += ' ' + t[++i];
      grupos.push({ txt: g, part: true, ini: /^\p{L}\.?$/u.test(t[i]) });
    } else {
      grupos.push({ txt: t[i], part: false, ini: /^\p{L}\.?$/u.test(t[i]) });
    }
  }
  const g = grupos.filter(x => !x.ini);
  if (g.length <= 2) return g.map(x => x.txt).join(' ');
  // Con 3 o más palabras el primer apellido es la tercera ("Figueroa" en "Yajaira Josefina Figueroa de Suárez")
  return `${g[0].txt} ${g[2].txt}`;
}
function nombreParaCarnet(m) {
  if (settings.nombreCarnetModo === 'completo') return m.nombres || '';
  return (m.nombreCarnet || '').trim() || nombreCorto(m.nombres);
}

/* ---- Piezas comunes de todos los modelos de carnet ---- */
function carnetParts(m) {
  const qrUrl = (settings.carnetQR !== false) ? memberQRDataUrl(m) : '';
  return {
    // Logo incrustado en base64: necesario para poder exportar el carnet a PNG
    logoSrc: (window.ASSETS && window.ASSETS.logo) || 'logo.png',
    name: esc(nombreParaCarnet(m)),
    nameClass: nombreParaCarnet(m).length > 26 ? 'c-name small' : 'c-name',
    fotoHTML: m.foto
      ? `<img class="c-photo" src="${m.foto}" alt=""${/^data:/.test(m.foto) ? '' : ' crossorigin="anonymous"'}>`
      : `<div class="c-photo placeholder">${esc(initials(m.nombres))}</div>`,
    ciHTML: m.ci ? `<div class="c-ci">C.I. ${esc(fmtCI(m.ci))}</div>` : '',
    funcion: esc(funcionMostrada(m) || 'Miembro Activo'),
    qrHTML: qrUrl ? `<img class="c-qr" src="${qrUrl}" alt="">` : '',
    anio: esc(settings.anio),
    sede: esc(settings.sede),
    rif: esc(settings.rif)
  };
}

/* ---------------- Elementos del carnet (editables) ----------------
   El usuario puede quitar, reordenar o agregar elementos desde el
   editor; el orden vive en settings.carnetLayout. La "sede" siempre
   se dibuja en el pie del modelo (solo se puede mostrar/ocultar). */
const CARNET_ELEM_DEFS = {
  logo: 'Logo',
  rif: 'RIF',
  foto: 'Foto',
  nombre: 'Nombre',
  ci: 'Cédula',
  funcion: 'Función / cargo',
  qr: 'QR de verificación',
  sede: 'Dirección de la sede (pie)',
  telefono: 'Teléfono',
  fechaNacimiento: 'Fecha de nacimiento',
  correo: 'Correo',
  texto: 'Texto libre'
};
const LAYOUT_DEFAULT = ['logo', 'rif', 'foto', 'nombre', 'ci', 'funcion', 'qr', 'sede'];

function carnetLayout() {
  const l = settings.carnetLayout;
  return (Array.isArray(l) && l.length)
    ? l.filter(k => CARNET_ELEM_DEFS[k])
    : [...LAYOUT_DEFAULT];
}
const tieneElem = (k) => carnetLayout().includes(k);

function elementoHTML(k, p, m, placaLogo) {
  switch (k) {
    case 'logo': return placaLogo
      ? `<div class="c-placa"><img src="${p.logoSrc}" alt=""></div>`
      : `<img class="c-logo" src="${p.logoSrc}" alt="">`;
    case 'rif': return `<div class="c-rif">RIF ${p.rif}</div>`;
    case 'foto': return p.fotoHTML;
    case 'nombre': return `<div class="${p.nameClass}">${p.name}</div>`;
    case 'ci': return p.ciHTML;
    case 'funcion': return `<div class="c-funcion">${p.funcion}</div>`;
    case 'qr': return p.qrHTML;
    case 'telefono': return m.telefono ? `<div class="c-dato">${esc(fmtTel(m.telefono))}</div>` : '';
    case 'fechaNacimiento': return m.fechaNacimiento ? `<div class="c-dato">Nac. ${esc(m.fechaNacimiento)}</div>` : '';
    case 'correo': return m.correo ? `<div class="c-dato">${esc(m.correo)}</div>` : '';
    case 'texto': return settings.carnetTexto ? `<div class="c-dato c-texto">${esc(settings.carnetTexto)}</div>` : '';
    default: return '';
  }
}

/* Contenido central del carnet según el diseño configurado */
function stackHTML(p, m, excluir = [], placaLogo = false) {
  return carnetLayout()
    .filter(k => k !== 'sede' && !excluir.includes(k))
    .map(k => elementoHTML(k, p, m, placaLogo))
    .join('');
}

const TRI = '<div class="tri"><i class="t-az"></i><i class="t-ve"></i><i class="t-am"></i></div>';

/* Modelo 1 — Clásico: blanco con franja tricolor y banda azul */
function carnetClasico(m) {
  const p = carnetParts(m);
  return `
  <div class="carnet">
    ${TRI}
    ${stackHTML(p, m)}
    <div class="c-band">
      <div class="c-anio">MEMBRESÍA ${p.anio}</div>
      ${tieneElem('sede') ? `<div class="c-sede">${p.sede}</div>` : ''}
    </div>
  </div>`;
}

/* Modelo 2 — Azul: cabecera azul con el logo en placa blanca y foto superpuesta */
function carnetAzul(m) {
  const p = carnetParts(m);
  return `
  <div class="carnet m-azul">
    <div class="c-cab">
      ${tieneElem('logo') ? `<div class="c-placa"><img src="${p.logoSrc}" alt=""></div>` : ''}
      <div class="c-anio2">MEMBRESÍA ${p.anio}</div>
      ${tieneElem('rif') ? `<div class="c-rif2">RIF ${p.rif}</div>` : ''}
    </div>
    ${stackHTML(p, m, ['logo', 'rif'])}
    ${tieneElem('sede') ? `<div class="c-pie">${p.sede}</div>` : ''}
    <div class="tri tri-bottom"><i class="t-az"></i><i class="t-ve"></i><i class="t-am"></i></div>
  </div>`;
}

/* Modelo 3 — Franja: banda lateral azul con el año en vertical */
function carnetFranja(m) {
  const p = carnetParts(m);
  return `
  <div class="carnet m-franja">
    <div class="c-lat"><span>MEMBRESÍA ${p.anio}</span></div>
    <div class="c-cuerpo">
      ${stackHTML(p, m)}
      ${tieneElem('sede') ? `<div class="c-pie2">${p.sede}</div>` : ''}
    </div>
  </div>`;
}

/* Modelo 4 — Elegante: fondo azul oscuro con acentos amarillos */
function carnetOscuro(m) {
  const p = carnetParts(m);
  return `
  <div class="carnet m-oscuro">
    ${TRI}
    ${stackHTML(p, m, [], true)}
    <div class="c-band">
      <div class="c-anio">MEMBRESÍA ${p.anio}</div>
      ${tieneElem('sede') ? `<div class="c-sede">${p.sede}</div>` : ''}
    </div>
  </div>`;
}

/* Modelo 5 — Verde: como el clásico pero con la banda en verde institucional */
function carnetVerde(m) {
  const p = carnetParts(m);
  return `
  <div class="carnet m-verde">
    ${TRI}
    ${stackHTML(p, m)}
    <div class="c-band">
      <div class="c-anio">MEMBRESÍA ${p.anio}</div>
      ${tieneElem('sede') ? `<div class="c-sede">${p.sede}</div>` : ''}
    </div>
  </div>`;
}

/* Modelo 6 — Blanco: minimalista, líneas finas y tipografía sobria */
function carnetMinimal(m) {
  const p = carnetParts(m);
  return `
  <div class="carnet m-minimal">
    ${stackHTML(p, m)}
    <div class="c-band">
      <div class="c-anio">MEMBRESÍA ${p.anio}</div>
      ${tieneElem('sede') ? `<div class="c-sede">${p.sede}</div>` : ''}
    </div>
  </div>`;
}

/* Modelo 7 — Tricolor: encabezado diagonal con los tres colores */
function carnetTricolor(m) {
  const p = carnetParts(m);
  return `
  <div class="carnet m-tricolor">
    <div class="c-diag"></div>
    ${stackHTML(p, m)}
    <div class="c-band">
      <div class="c-anio">MEMBRESÍA ${p.anio}</div>
      ${tieneElem('sede') ? `<div class="c-sede">${p.sede}</div>` : ''}
    </div>
  </div>`;
}

/* Modelo 8 — Bandera: el diseño de Canva de la iglesia. El fondo (bandera
   ondeando sobre azul) es la imagen de Canva sin textos, incrustada en
   assets.js para que html2canvas la pueda exportar. */
function carnetBandera(m) {
  const p = carnetParts(m);
  const fondo = (window.ASSETS && window.ASSETS.fondoBandera) || '';
  return `
  <div class="carnet m-bandera" style="background-image:url('${fondo}')">
    ${tieneElem('logo') ? `<img class="c-logo" src="${p.logoSrc}" alt="">` : ''}
    ${tieneElem('rif') ? `<div class="c-rif">${p.rif}</div>` : ''}
    <div class="c-fila">
      ${tieneElem('foto') ? p.fotoHTML : ''}
      <div class="c-datos">
        ${tieneElem('nombre') ? `<div class="${p.nameClass}">${p.name}</div>` : ''}
        ${tieneElem('ci') ? p.ciHTML : ''}
        ${tieneElem('funcion') ? `<div class="c-funcion">${p.funcion}</div>` : ''}
        ${stackHTML(p, m, ['logo', 'rif', 'foto', 'nombre', 'ci', 'funcion', 'qr'])}
      </div>
    </div>
    <div class="c-anio">MEMBRESÍA ${p.anio}</div>
    ${tieneElem('qr') ? p.qrHTML : ''}
    ${tieneElem('sede') ? `<div class="c-sede">${p.sede}</div>` : ''}
  </div>`;
}

/* Modelo 9 — Bandera v2: mismo fondo con un velo oscuro abajo para que el
   texto blanco se lea bien; logo en placa blanca y el rol en píldora amarilla. */
function carnetBandera2(m) {
  const p = carnetParts(m);
  const fondo = (window.ASSETS && window.ASSETS.fondoBandera) || '';
  return `
  <div class="carnet m-bandera2" style="background-image:url('${fondo}')">
    <div class="c-velo"></div>
    ${tieneElem('logo') ? `<div class="c-placa"><img src="${p.logoSrc}" alt="">${tieneElem('rif') ? `<span>RIF ${p.rif}</span>` : ''}</div>` : ''}
    <div class="c-fila">
      ${tieneElem('foto') ? p.fotoHTML : ''}
      <div class="c-datos">
        ${tieneElem('nombre') ? `<div class="${p.nameClass}">${p.name}</div>` : ''}
        ${tieneElem('ci') ? p.ciHTML : ''}
        ${tieneElem('funcion') ? `<div class="c-funcion">${p.funcion}</div>` : ''}
        ${stackHTML(p, m, ['logo', 'rif', 'foto', 'nombre', 'ci', 'funcion', 'qr'])}
      </div>
    </div>
    <div class="c-anio">MEMBRESÍA ${p.anio}</div>
    <div class="c-regla"></div>
    ${tieneElem('qr') ? p.qrHTML : ''}
    ${tieneElem('sede') ? `<div class="c-sede">${p.sede}</div>` : ''}
  </div>`;
}

/* Modelo 10 — Bandera v3: la bandera arriba y los datos sobre blanco abajo
   (máximo contraste); la foto queda montada entre las dos zonas. */
function carnetBandera3(m) {
  const p = carnetParts(m);
  const fondo = (window.ASSETS && window.ASSETS.fondoBandera) || '';
  return `
  <div class="carnet m-bandera3">
    <div class="c-cielo" style="background-image:url('${fondo}')">
      ${tieneElem('logo') ? `<div class="c-placa"><img src="${p.logoSrc}" alt="">${tieneElem('rif') ? `<span>RIF ${p.rif}</span>` : ''}</div>` : ''}
    </div>
    ${tieneElem('foto') ? p.fotoHTML : ''}
    ${tieneElem('nombre') ? `<div class="${p.nameClass}">${p.name}</div>` : ''}
    ${tieneElem('ci') ? p.ciHTML : ''}
    ${tieneElem('funcion') ? `<div class="c-funcion">${p.funcion}</div>` : ''}
    ${stackHTML(p, m, ['logo', 'rif', 'foto', 'nombre', 'ci', 'funcion', 'qr'])}
    <div class="c-anio">MEMBRESÍA ${p.anio}</div>
    ${tieneElem('qr') ? p.qrHTML : ''}
    <div class="c-band">
      ${tieneElem('sede') ? `<div class="c-sede">${p.sede}</div>` : ''}
    </div>
  </div>`;
}

const CARNET_MODELOS = {
  clasico: { nombre: 'Clásico', fn: carnetClasico },
  azul: { nombre: 'Azul', fn: carnetAzul },
  franja: { nombre: 'Franja', fn: carnetFranja },
  oscuro: { nombre: 'Elegante', fn: carnetOscuro },
  verde: { nombre: 'Verde', fn: carnetVerde },
  minimal: { nombre: 'Blanco', fn: carnetMinimal },
  tricolor: { nombre: 'Tricolor', fn: carnetTricolor },
  bandera: { nombre: 'Bandera', fn: carnetBandera },
  bandera2: { nombre: 'Bandera v2', fn: carnetBandera2 },
  bandera3: { nombre: 'Bandera v3', fn: carnetBandera3 }
};

function carnetHTML(m) {
  const modelo = CARNET_MODELOS[settings.modeloCarnet] || CARNET_MODELOS.clasico;
  const forma = settings.fotoForma && settings.fotoForma !== 'modelo' ? ` foto-${settings.fotoForma}` : '';
  return posicionarElementos(modelo.fn(m).replace('class="carnet', `class="carnet${forma}`), settings.modeloCarnet);
}

function renderCarnetList() {
  const box = $('#carnetMemberList');
  if (!MEMBERS.length) {
    box.innerHTML = '<p class="empty-msg">No hay miembros registrados todavía.</p>';
    updateCarnetButtons();
    return;
  }
  const q = $('#carnetSearch').value.trim();
  const lista = MEMBERS.filter(m => memberMatches(m, q));
  if (!lista.length) {
    box.innerHTML = '<p class="empty-msg">Ningún miembro coincide con el filtro.</p>';
    renderCarnetPreview();
    updateCarnetButtons();
    return;
  }
  box.innerHTML = lista.map(m => `
    <label class="cm-item ${m.foto ? '' : 'no-photo'}" data-id="${m.id}">
      <input type="checkbox" ${selectedIds.has(m.id) ? 'checked' : ''}>
      <div class="avatar">${m.foto ? `<img src="${m.foto}" alt="">` : esc(initials(m.nombres))}</div>
      <div>
        <div class="cm-name">${esc(m.nombres)}</div>
        <div class="cm-sub">${esc(funcionMostrada(m) || 'Miembro')} ${m.ci ? '· C.I. ' + esc(fmtCI(m.ci)) : ''}</div>
      </div>
    </label>
  `).join('');
  renderCarnetPreview();
  updateCarnetButtons();
}

$('#carnetMemberList').addEventListener('change', (e) => {
  const item = e.target.closest('.cm-item');
  if (!item) return;
  const id = Number(item.dataset.id);
  if (e.target.checked) selectedIds.add(id); else selectedIds.delete(id);
  $('#checkAll').checked = selectedIds.size === MEMBERS.length && MEMBERS.length > 0;
  renderCarnetPreview();
  updateCarnetButtons();
});

$('#checkAll').addEventListener('change', (e) => {
  // Aplica sobre la lista filtrada (si hay filtro activo)
  const q = $('#carnetSearch').value.trim();
  const lista = MEMBERS.filter(m => memberMatches(m, q));
  if (e.target.checked) lista.forEach(m => selectedIds.add(m.id));
  else lista.forEach(m => selectedIds.delete(m.id));
  renderCarnetList();
});

$('#carnetSearch').addEventListener('input', renderCarnetList);

/* Interruptor del QR de verificación */
$('#checkQR').addEventListener('change', (e) => {
  settings.carnetQR = e.target.checked;
  saveSettings(settings);
  renderCarnetPreview();
});

function selectedMembers() {
  return MEMBERS.filter(m => selectedIds.has(m.id));
}

/* Selector de modelo de carnet */
function updateModeloPicker() {
  $$('#modeloPicker .modelo-btn').forEach(b =>
    b.classList.toggle('active', b.dataset.modelo === (settings.modeloCarnet || 'clasico')));
}

$('#modeloPicker').addEventListener('click', (e) => {
  const btn = e.target.closest('.modelo-btn');
  if (!btn) return;
  settings.modeloCarnet = btn.dataset.modelo;
  diseno.sel = null;
  saveSettings(settings);
  updateModeloPicker();
  renderCarnetPreview();
  toast(`Modelo "${CARNET_MODELOS[btn.dataset.modelo].nombre}" seleccionado`);
});

/* ---------------- Editor de elementos del carnet ---------------- */
function renderElemEditor() {
  const layout = carnetLayout();
  $('#elemList').innerHTML = layout.map((k, i) => `
    <div class="elem-row" data-k="${k}">
      <div class="elem-mov">
        <button class="icon-btn" data-mv="-1" title="Subir" ${i === 0 ? 'disabled' : ''}><i data-lucide="chevron-up"></i></button>
        <button class="icon-btn" data-mv="1" title="Bajar" ${i === layout.length - 1 ? 'disabled' : ''}><i data-lucide="chevron-down"></i></button>
      </div>
      <span class="elem-nom">${CARNET_ELEM_DEFS[k]}</span>
      <button class="icon-btn danger" data-del="1" title="Quitar del carnet"><i data-lucide="x"></i></button>
    </div>`).join('');
  const faltan = Object.keys(CARNET_ELEM_DEFS).filter(k => !layout.includes(k));
  $('#elemAddSel').innerHTML = faltan.length
    ? faltan.map(k => `<option value="${k}">${CARNET_ELEM_DEFS[k]}</option>`).join('')
    : '<option value="">No queda nada por agregar</option>';
  $('#btnElemAdd').disabled = !faltan.length;
  $('#textoLibreWrap').classList.toggle('hidden', !layout.includes('texto'));
  $('#carnetTextoInput').value = settings.carnetTexto || '';
  refreshIcons();
}

function setCarnetLayout(l) {
  settings.carnetLayout = l;
  saveSettings(settings);
  renderElemEditor();
  renderCarnetPreview();
}

$('#btnEditarCarnet').addEventListener('click', () => {
  pintarFormaFoto();
  pintarNombreModo();
  renderElemEditor();
  $('#carnetEditorModal').classList.remove('hidden');
});

$('#elemList').addEventListener('click', (e) => {
  const row = e.target.closest('.elem-row');
  if (!row) return;
  const l = carnetLayout();
  const i = l.indexOf(row.dataset.k);
  if (i < 0) return;
  const mv = e.target.closest('[data-mv]');
  if (mv) {
    const j = i + Number(mv.dataset.mv);
    if (j < 0 || j >= l.length) return;
    [l[i], l[j]] = [l[j], l[i]];
    setCarnetLayout(l);
  } else if (e.target.closest('[data-del]')) {
    l.splice(i, 1);
    setCarnetLayout(l);
  }
});

$('#btnElemAdd').addEventListener('click', () => {
  const k = $('#elemAddSel').value;
  if (!k) return;
  const l = carnetLayout();
  l.push(k);
  setCarnetLayout(l);
  if (k === 'texto') $('#carnetTextoInput').focus();
});

$('#carnetTextoInput').addEventListener('input', (e) => {
  settings.carnetTexto = e.target.value;
  saveSettings(settings);
  renderCarnetPreview();
});

$('#btnLayoutReset').addEventListener('click', () => {
  settings.carnetLayout = null;
  settings.carnetTexto = '';
  saveSettings(settings);
  renderElemEditor();
  renderCarnetPreview();
  toast('Diseño original del carnet restaurado');
});

function renderCarnetPreview() {
  const sel = selectedMembers();
  const box = $('#carnetPreview');
  if (!sel.length) {
    // Sin nadie marcado se muestra un ejemplo, para poder elegir el diseño de una vez
    const ej = MEMBERS.find(m => m.foto && m.estado !== 'Inactivo') || MEMBERS[0];
    box.innerHTML = ej
      ? `<p class="carnet-ejemplo">Ejemplo con ${esc(ej.nombres)}</p>${carnetHTML(ej)}`
      : '<p class="empty-msg">Cuando registres miembros, aquí verás su carnet</p>';
    if (ej && diseno.activo) pintarDiseno();
    return;
  }
  box.innerHTML = carnetHTML(sel[sel.length - 1]);
  if (diseno.activo) pintarDiseno();
}

function updateCarnetButtons() {
  const n = selectedIds.size;
  $('#carnetSel').innerHTML = n
    ? `<b>${n}</b> persona${n === 1 ? '' : 's'} marcada${n === 1 ? '' : 's'} para imprimir o descargar`
    : 'Nadie marcado todavía. Marca la casilla de cada persona.';
  $('#carnetSel').classList.toggle('con-sel', n > 0);
  $('#btnPrintCards').disabled = !n;
  $('#btnDownloadPNG').disabled = !n;
  $('#btnPrintCards').innerHTML = `<i data-lucide="printer"></i> Imprimir / PDF${n ? ` (${n})` : ''}`;
  $('#btnDownloadPNG').innerHTML = `<i data-lucide="download"></i> Descargar PNG${n ? ` (${n})` : ''}`;
  refreshIcons();
}

/* --- Impresión masiva (PDF desde el navegador) --- */
$('#btnPrintCards').addEventListener('click', async () => {
  const sel = selectedMembers();
  if (!sel.length) return;
  const area = $('#printArea');
  area.innerHTML = sel.map(carnetHTML).join('');
  // Espera imágenes y fuentes antes de imprimir (evita carnets a medio cargar)
  const imgs = [...area.querySelectorAll('img')];
  await Promise.all(imgs.map(img => img.complete ? Promise.resolve() :
    new Promise(r => { img.onload = r; img.onerror = r; })));
  try { await document.fonts.ready; } catch {}
  setTimeout(() => window.print(), 150);
});

window.addEventListener('afterprint', () => { $('#printArea').innerHTML = ''; });

/* --- Descarga PNG (alta resolución) --- */
function nombreArchivo(m) {
  return (m.nombres || 'miembro').replace(/[^\wáéíóúñÁÉÍÓÚÑ ]/g, '').trim().replace(/\s+/g, '_');
}

/* Renderiza el carnet de un miembro en un canvas de alta resolución */
async function carnetToCanvas(m) {
  try { await document.fonts.ready; } catch {}
  const holder = document.createElement('div');
  holder.style.cssText = 'position:absolute;left:-9999px;top:0;';
  document.body.appendChild(holder);
  try {
    holder.innerHTML = carnetHTML(m);
    const node = holder.firstElementChild;
    const imgs = [...node.querySelectorAll('img')];
    await Promise.all(imgs.map(img => img.complete ? Promise.resolve() :
      new Promise(r => { img.onload = r; img.onerror = r; })));
    await recortarFotosParaExportar(node);
    // useCORS: las fotos ahora viven en Storage (otro dominio)
    return await html2canvas(node, { scale: 5, backgroundColor: null, logging: false, useCORS: true });
  } finally {
    holder.remove();
  }
}

async function downloadCarnetPNG(members) {
  if (!window.html2canvas) { toast('Se necesita conexión a internet para generar el PNG', 'err'); return; }
  try {
    for (const m of members) {
      const canvas = await carnetToCanvas(m);
      const a = document.createElement('a');
      a.download = `carnet_${nombreArchivo(m)}.png`;
      a.href = canvas.toDataURL('image/png');
      a.click();
      await new Promise(r => setTimeout(r, 350));
    }
    toast(`${members.length} carnet(s) descargados`);
  } catch (err) {
    toast('Error generando PNG: ' + err.message, 'err');
  }
}

/* Enviar el carnet por WhatsApp */
async function enviarWhatsApp(m) {
  if (!window.html2canvas) { toast('Se necesita conexión a internet', 'err'); return; }
  toast('Generando carnet…');
  try {
    const canvas = await carnetToCanvas(m);
    const blob = await new Promise(r => canvas.toBlob(r, 'image/png'));
    const file = new File([blob], `carnet_${nombreArchivo(m)}.png`, { type: 'image/png' });
    const primerNombre = (m.nombres || '').split(/\s+/)[0];
    const texto = `Hola ${primerNombre}, aquí está tu carnet de Membresía ${settings.anio} de la Confraternidad Cristiana Nueva Jerusalén. ¡Dios te bendiga!`;

    // Si el equipo permite compartir archivos directamente (móvil / Windows con WhatsApp)
    if (navigator.canShare && navigator.canShare({ files: [file] })) {
      try {
        await navigator.share({ files: [file], text: texto, title: 'Carnet de membresía' });
        return;
      } catch (err) {
        if (err.name === 'AbortError') return; // el usuario canceló
      }
    }

    // Alternativa: descarga el PNG y abre el chat del miembro para adjuntarlo
    const a = document.createElement('a');
    a.download = file.name;
    a.href = canvas.toDataURL('image/png');
    a.click();
    const tel = (m.telefono || '').replace(/\D/g, '');
    const tel58 = tel.startsWith('0') ? '58' + tel.slice(1) : (tel.startsWith('58') ? tel : '');
    window.open(tel58
      ? `https://wa.me/${tel58}?text=${encodeURIComponent(texto)}`
      : `https://wa.me/?text=${encodeURIComponent(texto)}`);
    toast('Carnet descargado: adjúntalo en el chat de WhatsApp que se abrió', 'ok', 6000);
  } catch (err) {
    toast('No se pudo generar el carnet: ' + err.message, 'err');
  }
}

$('#btnDownloadPNG').addEventListener('click', () => downloadCarnetPNG(selectedMembers()));

/* ============================================================
   EQUIPOS DE COSECHA
   Reemplazan a los antiguos "oikos": cada equipo tiene un líder y
   colaboradores. En la nube viven en la tabla "equipos"; en modo local
   (y como copia sin internet) en localStorage.
   ============================================================ */
const EQUIPOS_KEY = COPIA_LOCAL_ESCRITORIO ? 'cfnj_equipos_copia_local' : 'cfnj_equipos';
/* El id de la ficha siempre como número (datos cargados a mano pueden traerlo como texto) */
function normalizarEquipo(eq) {
  eq.integrantes = (eq.integrantes || []).map(p => ({
    ...p,
    miembroId: p.miembroId == null || p.miembroId === '' || !Number.isFinite(Number(p.miembroId)) ? null : Number(p.miembroId)
  }));
  return eq;
}
let EQUIPOS = (() => {
  try { return JSON.parse(localStorage.getItem(EQUIPOS_KEY) || '[]').map(normalizarEquipo); } catch { return []; }
})();

function guardarEquiposLocal() {
  try { localStorage.setItem(EQUIPOS_KEY, JSON.stringify(EQUIPOS)); } catch {}
}

async function cargarEquipos() {
  if (!sb) return;
  try {
    const { data, error } = await sb.from('equipos').select('*').order('orden').order('id');
    if (error) throw error;
    EQUIPOS = (data || []).map(normalizarEquipo);
    guardarEquiposLocal();
  } catch { /* sin internet: queda la copia local */ }
}

async function guardarEquipo(eq) {
  eq.actualizado = new Date().toISOString();
  if (sb) {
    const rec = { orden: eq.orden, integrantes: eq.integrantes, actualizado: eq.actualizado };
    if (eq.id != null) rec.id = eq.id;
    const { data, error } = await sb.from('equipos').upsert(rec).select().single();
    if (error) throw new Error(esErrorRed(error) ? 'Se necesita conexión a internet para guardar equipos' : error.message);
    Object.assign(eq, normalizarEquipo(data));
  } else if (eq.id == null) {
    // Único aunque se creen varios en el mismo milisegundo (al restaurar un respaldo)
    eq.id = Math.max(Date.now(), ...EQUIPOS.map(e => Number(e.id) + 1 || 0));
  }
  const i = EQUIPOS.findIndex(e => e.id === eq.id);
  if (i >= 0) EQUIPOS[i] = eq; else EQUIPOS.push(eq);
  guardarEquiposLocal();
}

async function borrarEquipo(id) {
  if (sb) {
    const { error } = await sb.from('equipos').delete().eq('id', id);
    if (error) throw new Error(esErrorRed(error) ? 'Se necesita conexión a internet para eliminar equipos' : error.message);
  }
  EQUIPOS = EQUIPOS.filter(e => e.id !== id);
  guardarEquiposLocal();
}

/* Rol de un miembro según los equipos: { rol, equipo } o null */
function rolEnEquipo(miembroId) {
  if (miembroId == null) return null;
  for (const eq of EQUIPOS) {
    const p = (eq.integrantes || []).find(x => x.miembroId === miembroId);
    if (p) return { rol: p.rol, equipo: eq };
  }
  return null;
}

const liderDe = (eq) => (eq.integrantes || []).find(p => p.rol === 'Líder');
const nombreEquipo = (eq) => {
  const l = liderDe(eq);
  return l ? `Equipo de ${nombreIntegrante(l)}` : `Equipo ${eq.orden || ''}`.trim();
};
/* En los equipos se muestra el nombre tal como está en el documento de la
   cosecha; si no lo tiene, el de la ficha */
function nombreIntegrante(p) {
  if ((p.nombre || '').trim()) return p.nombre;
  const m = p.miembroId != null && MEMBERS.find(x => x.id === p.miembroId);
  return m ? m.nombres : '';
}
const nombreFicha = (p) => (p.miembroId != null && MEMBERS.find(x => x.id === p.miembroId)?.nombres) || '';

/* Función que se muestra (tabla, ficha, carnet). Ya no existen los "oikos":
   el rol del equipo de cosecha manda, y del texto libre de la planilla se
   quitan las menciones a oikos y las respuestas vacías ("No", "Ninguna"). */
const RE_OIKO = /oi[kc]|viko/i;
function funcionLimpia(texto) {
  const t = String(texto || '').trim();
  if (!t || /^(no|ninguna?|si|sí|n\/a|-+)\.?$/i.test(t)) return '';
  if (!RE_OIKO.test(t)) return t;
  return t.split(',')
    .flatMap(seg => RE_OIKO.test(seg) ? seg.split(/\s+y\s+/i).filter(s => !RE_OIKO.test(s)) : [seg])
    .map(s => s.replace(/^\s*y\s+/i, '').trim())
    .filter(Boolean)
    .join(', ');
}
function funcionMostrada(m) {
  return rolEnEquipo(m.id)?.rol || funcionLimpia(m.funcion);
}
function badgeFuncion(m) {
  const r = rolEnEquipo(m.id)?.rol;
  if (r) return `<span class="badge ${r === 'Líder' ? 'badge-lider' : 'badge-colab'}">${esc(r)}</span>`;
  const f = funcionLimpia(m.funcion);
  return f ? `<span class="badge">${esc(f)}</span>` : '<span class="badge badge-empty">Miembro</span>';
}

/* ---- Vista de equipos ---- */
function renderEquipos() {
  const q = norm($('#equiposSearch').value.trim());
  const filtro = $('#equiposFiltro').value;
  const personas = EQUIPOS.flatMap(e => e.integrantes || []);
  const lideres = personas.filter(p => p.rol === 'Líder').length;
  const sinFicha = personas.filter(p => p.miembroId == null).length;
  $('#equiposResumen').textContent = EQUIPOS.length
    ? `${EQUIPOS.length} equipos, ${lideres} líderes y ${personas.length - lideres} colaboradores` +
      (sinFicha ? `. ${sinFicha} personas aún sin ficha de miembro.` : '.')
    : 'Líderes y colaboradores de cada equipo';

  const coincide = (p) => (!q || norm(nombreIntegrante(p)).includes(q) || norm(nombreFicha(p)).includes(q)) &&
    (filtro !== 'sinficha' || p.miembroId == null) &&
    (filtro !== 'pendientes' || p.miembroId == null || faltantesMiembro(MEMBERS.find(x => x.id === p.miembroId)).length > 0);
  const visibles = EQUIPOS
    .slice().sort((a, b) => (a.orden || 0) - (b.orden || 0))
    .filter(eq => (eq.integrantes || []).some(coincide));

  if (!EQUIPOS.length) {
    $('#equiposGrid').innerHTML = '<p class="empty-msg">Todavía no hay equipos. Crea el primero con <b>Nuevo equipo</b>.</p>';
    return;
  }
  if (!visibles.length) {
    $('#equiposGrid').innerHTML = '<p class="empty-msg">Ninguna persona coincide con la búsqueda.</p>';
    return;
  }
  const persona = (p) => {
    const m = p.miembroId != null && MEMBERS.find(x => x.id === p.miembroId);
    const atenuar = (q || filtro) && !coincide(p);
    const faltan = m ? faltantesMiembro(m) : [];
    return `
      <div class="eq-persona ${p.rol === 'Líder' ? 'es-lider' : ''} ${m ? 'con-ficha' : ''} ${atenuar ? 'atenuada' : ''}" ${m ? `data-id="${m.id}"` : ''}>
        <div class="avatar">${m && m.foto ? `<img src="${m.foto}" alt="">` : esc(initials(nombreIntegrante(p)))}</div>
        <div class="eq-persona-txt">
          <span class="eq-nombre" ${m && m.nombres !== nombreIntegrante(p) ? `title="Ficha: ${esc(m.nombres)}"` : ''}>${esc(nombreIntegrante(p))}</span>
          ${m ? (faltan.length ? `<span class="eq-sin-ficha">Falta: ${esc(faltan.join(', ').toLowerCase())}</span>` : '')
              : '<span class="eq-sin-ficha">Sin ficha</span>'}
        </div>
        ${p.rol === 'Líder' ? '<span class="eq-rol">Líder</span>' : ''}
      </div>`;
  };
  $('#equiposGrid').innerHTML = visibles.map(eq => {
    const ints = eq.integrantes || [];
    const orden = [...ints.filter(p => p.rol === 'Líder'), ...ints.filter(p => p.rol !== 'Líder')];
    return `
      <article class="equipo-card">
        <header class="equipo-head">
          <span class="equipo-num">${eq.orden || ''}</span>
          <span class="equipo-cuenta">${ints.length} ${ints.length === 1 ? 'persona' : 'personas'}</span>
          <button class="icon-btn" data-editar-equipo="${eq.id}" title="Editar equipo" aria-label="Editar ${esc(nombreEquipo(eq))}"><i data-lucide="pencil"></i></button>
        </header>
        <div class="equipo-personas">${orden.map(persona).join('')}</div>
      </article>`;
  }).join('');
  refreshIcons();
}

$('#equiposSearch').addEventListener('input', renderEquipos);
$('#equiposFiltro').addEventListener('change', renderEquipos);
$('#btnEquiposPendientes').addEventListener('click', () => {
  if (!$('#pendCampos').children.length) pintarCamposPendientes();
  $('#pendSoloEquipos').checked = true;
  $('#pendEquipos').checked = true;
  $('#pendCompletos').checked = true; // desde Equipos: panorama completo de cada equipo
  refrescarPendientes();
  $('#pendModal').classList.remove('hidden');
});
$('#equiposGrid').addEventListener('click', (e) => {
  const ed = e.target.closest('[data-editar-equipo]');
  if (ed) { abrirEquipo(EQUIPOS.find(x => String(x.id) === ed.dataset.editarEquipo)); return; }
  const p = e.target.closest('.eq-persona[data-id]');
  if (p) {
    const m = MEMBERS.find(x => x.id === Number(p.dataset.id));
    if (m) openViewModal(m);
  }
});

/* ---- Editor de un equipo ---- */
let equipoEditando = null;

function opcionesMiembros(seleccionado) {
  const lista = [...MEMBERS].sort((a, b) => (a.nombres || '').localeCompare(b.nombres || '', 'es'));
  return '<option value="">Sin ficha</option>' + lista.map(m =>
    `<option value="${m.id}" ${m.id === seleccionado ? 'selected' : ''}>${esc(m.nombres)}${m.ci ? ' — ' + esc(fmtCI(m.ci)) : ''}</option>`
  ).join('');
}

function filaEquipoHTML(p) {
  return `
    <div class="eq-fila">
      <input type="text" class="eq-in-nombre" value="${esc(p.nombre || '')}" placeholder="Nombre" aria-label="Nombre">
      <select class="eq-in-rol filter-select" aria-label="Rol">
        <option ${p.rol === 'Líder' ? 'selected' : ''}>Líder</option>
        <option ${p.rol !== 'Líder' ? 'selected' : ''}>Colaborador</option>
      </select>
      <select class="eq-in-ficha filter-select" aria-label="Ficha del miembro">${opcionesMiembros(p.miembroId)}</select>
      <button type="button" class="icon-btn eq-quitar" title="Quitar persona" aria-label="Quitar persona"><i data-lucide="x"></i></button>
    </div>`;
}

function abrirEquipo(eq) {
  equipoEditando = eq || null;
  const ints = eq ? eq.integrantes : [{ rol: 'Líder' }, { rol: 'Colaborador' }, { rol: 'Colaborador' }, { rol: 'Colaborador' }];
  $('#equipoModalTitulo').textContent = eq ? nombreEquipo(eq) : 'Nuevo equipo';
  $('#equipoFilas').innerHTML = ints.map(filaEquipoHTML).join('');
  $('#btnEqBorrar').classList.toggle('hidden', !eq);
  $('#equipoModal').classList.remove('hidden');
  refreshIcons();
}

$('#btnNuevoEquipo').addEventListener('click', () => abrirEquipo(null));
$('#btnEqAgregar').addEventListener('click', () => {
  $('#equipoFilas').insertAdjacentHTML('beforeend', filaEquipoHTML({ rol: 'Colaborador' }));
  refreshIcons();
  $('#equipoFilas .eq-fila:last-child .eq-in-nombre').focus();
});
$('#equipoFilas').addEventListener('click', (e) => {
  const b = e.target.closest('.eq-quitar');
  if (b) b.closest('.eq-fila').remove();
});
// Al elegir la ficha, completa el nombre si está vacío
$('#equipoFilas').addEventListener('change', (e) => {
  if (!e.target.classList.contains('eq-in-ficha')) return;
  const fila = e.target.closest('.eq-fila');
  const m = MEMBERS.find(x => x.id === Number(e.target.value));
  const nom = fila.querySelector('.eq-in-nombre');
  if (m && !nom.value.trim()) nom.value = m.nombres;
});

$('#btnEqGuardar').addEventListener('click', async () => {
  const integrantes = [...$$('#equipoFilas .eq-fila')].map(f => {
    const ficha = f.querySelector('.eq-in-ficha').value;
    return {
      nombre: f.querySelector('.eq-in-nombre').value.trim(),
      rol: f.querySelector('.eq-in-rol').value,
      miembroId: ficha ? Number(ficha) : null
    };
  }).filter(p => p.nombre || p.miembroId != null);
  if (!integrantes.length) { toast('Agrega al menos una persona al equipo', 'err'); return; }
  if (!integrantes.some(p => p.rol === 'Líder')) { toast('El equipo necesita un líder', 'err'); return; }
  // Una ficha solo puede estar en un equipo
  const ids = integrantes.map(p => p.miembroId).filter(id => id != null);
  if (new Set(ids).size !== ids.length) { toast('La misma ficha está repetida en el equipo', 'err'); return; }
  const enOtro = ids.map(id => ({ id, r: rolEnEquipo(id) }))
    .find(x => x.r && x.r.equipo.id !== equipoEditando?.id);
  if (enOtro) {
    const m = MEMBERS.find(x => x.id === enOtro.id);
    toast(`${m ? m.nombres : 'Esa persona'} ya está en el ${nombreEquipo(enOtro.r.equipo)}`, 'err', 6000);
    return;
  }
  integrantes.forEach(p => { if (!p.nombre) p.nombre = MEMBERS.find(x => x.id === p.miembroId)?.nombres || ''; });
  const eq = equipoEditando
    ? { ...equipoEditando, integrantes }
    : { orden: Math.max(0, ...EQUIPOS.map(x => x.orden || 0)) + 1, integrantes };
  try {
    await guardarEquipo(eq);
    $('#equipoModal').classList.add('hidden');
    renderEquipos();
    toast('Equipo guardado');
  } catch (err) {
    toast(err.message, 'err');
  }
});

$('#btnEqBorrar').addEventListener('click', async () => {
  if (!equipoEditando) return;
  if (!confirm(`¿Eliminar el ${nombreEquipo(equipoEditando)}? Las fichas de los miembros no se borran.`)) return;
  try {
    await borrarEquipo(equipoEditando.id);
    $('#equipoModal').classList.add('hidden');
    renderEquipos();
    toast('Equipo eliminado');
  } catch (err) {
    toast(err.message, 'err');
  }
});

/* ============================================================
   HISTORIAL DE CAMBIOS
   Lo escriben triggers de la base de datos (ver supabase.sql): aquí solo
   se lee. En modo local no hay historial.
   ============================================================ */
const HIST_PAGINA = 50;
const hist = { filas: [], hayMas: false, cargando: false, pedido: 0 };

const ETIQUETAS_CAMPO = Object.fromEntries([
  ...VIEW_GRUPOS.flatMap(([, campos]) => campos),
  ['nombres', 'Nombre'], ['nombreCarnet', 'Nombre en el carnet'], ['funcion', 'Función'], ['foto', 'Foto'], ['estado', 'Estado'],
  ['renovado', 'Renovación'], ['fechaRegistro', 'Fecha de registro'], ['seedKey', 'Clave de importación']
]);

// Los cambios hechos por scripts de carga (su nombre lleva "(Claude)") se muestran como automáticos
const quienHizo = (u) => !u ? 'Alguien' : /\(claude\)/i.test(u) ? 'Ajuste automático' : u.includes('@') ? u.split('@')[0] : u;
const fmtHora = (iso) => new Date(iso).toLocaleTimeString('es-VE', { hour: 'numeric', minute: '2-digit' });
function fmtDia(iso) {
  const d = new Date(iso), hoy = new Date();
  const mismo = (a, b) => a.toDateString() === b.toDateString();
  if (mismo(d, hoy)) return 'Hoy';
  if (mismo(d, new Date(hoy.getTime() - 86400000))) return 'Ayer';
  return d.toLocaleDateString('es-VE', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });
}

function valorHist(campo, v) {
  if (v == null || v === '') return '<span class="hist-vacio">vacío</span>';
  if (campo === 'renovado') return v ? 'renovado' : 'por renovar';
  if (campo === 'fechaRegistro') return esc(fmtDate(v));
  return esc(String(v));
}

/* Cambios de un equipo: quién entró, salió, cambió de rol o se vinculó a su ficha */
function cambiosEquipo(antes, despues) {
  const clave = (p) => norm(p.nombre || '');
  const a = new Map((antes || []).map(p => [clave(p), p]));
  const d = new Map((despues || []).map(p => [clave(p), p]));
  const out = [];
  for (const [k, p] of d) {
    const q = a.get(k);
    if (!q) { out.push(`Agregó a <b>${esc(p.nombre)}</b> como ${esc(p.rol)}`); continue; }
    if (q.rol !== p.rol) out.push(`<b>${esc(p.nombre)}</b>: ${esc(q.rol)} → ${esc(p.rol)}`);
    if ((q.miembroId ?? null) !== (p.miembroId ?? null)) {
      out.push(p.miembroId != null
        ? `Vinculó a <b>${esc(p.nombre)}</b> con su ficha`
        : `Quitó la ficha de <b>${esc(p.nombre)}</b>`);
    }
  }
  for (const [k, q] of a) if (!d.has(k)) out.push(`Quitó a <b>${esc(q.nombre)}</b> del equipo`);
  return out;
}

function histItemHTML(h) {
  const quien = `<b>${esc(quienHizo(h.usuario))}</b>`;
  const nombre = esc(h.nombre || 'sin nombre');
  const existe = h.tabla === 'miembros' && MEMBERS.some(m => m.id === h.registro_id);
  const enlace = existe ? `<button class="hist-enlace" data-ver="${h.registro_id}">${nombre}</button>` : `<b>${nombre}</b>`;
  let frase = '', detalle = [], extra = '';
  const c = h.cambios || {};

  if (h.tabla === 'miembros') {
    if (h.accion === 'crear') frase = `${quien} registró a ${enlace}`;
    else if (h.accion === 'borrar') {
      frase = `${quien} borró la ficha de ${enlace}`;
      if (!existe && c.nombres) extra = `<button class="btn btn-ghost btn-sm" data-restaurar="${h.id}"><i data-lucide="undo-2"></i> Restaurar</button>`;
    } else {
      frase = `${quien} editó la ficha de ${enlace}`;
      detalle = Object.entries(c).map(([campo, par]) => campo === 'foto'
        ? `<span class="hist-campo">Foto</span> ${par[1] ? (par[0] ? 'cambiada' : 'agregada') : 'quitada'}`
        : `<span class="hist-campo">${esc(ETIQUETAS_CAMPO[campo] || campo)}</span> <del>${valorHist(campo, par[0])}</del> → <ins>${valorHist(campo, par[1])}</ins>`);
    }
  } else {
    const eq = `<b>equipo de ${nombre}</b>`;
    const [antes, despues] = c.integrantes || [];
    if (h.accion === 'crear') frase = `${quien} creó el ${eq} (${(despues || []).length} personas)`;
    else if (h.accion === 'borrar') frase = `${quien} eliminó el ${eq}`;
    else { frase = `${quien} modificó el ${eq}`; detalle = cambiosEquipo(antes, despues); }
  }
  return `
    <div class="hist-item hist-${h.accion}">
      <span class="hist-hora">${fmtHora(h.fecha)}</span>
      <span class="hist-punto" aria-hidden="true"></span>
      <div class="hist-cuerpo">
        <p class="hist-frase">${frase}</p>
        ${detalle.length ? `<ul class="hist-cambios">${detalle.map(x => `<li>${x}</li>`).join('')}</ul>` : ''}
      </div>
      ${extra}
    </div>`;
}

function pintarHistorial() {
  const box = $('#histLista');
  if (!hist.filas.length) {
    box.innerHTML = hist.cargando ? '<p class="empty-msg">Cargando…</p>'
      : '<p class="empty-msg">No hay cambios registrados con estos filtros.</p>';
    $('#btnHistMas').classList.add('hidden');
    return;
  }
  let html = '', dia = '';
  for (const h of hist.filas) {
    const d = fmtDia(h.fecha);
    if (d !== dia) { html += `<h3 class="hist-dia">${d}</h3>`; dia = d; }
    html += histItemHTML(h);
  }
  box.innerHTML = html;
  $('#btnHistMas').classList.toggle('hidden', !hist.hayMas);
  refreshIcons();
}

async function cargarHistorial(reiniciar = true) {
  if (!sb) {
    $('#histLista').innerHTML = '<p class="empty-msg">El historial de cambios solo está disponible con la base de datos en la nube.</p>';
    return;
  }
  const pedido = ++hist.pedido; // descarta respuestas viejas si se escribe rápido en el buscador
  if (reiniciar) hist.filas = [];
  hist.cargando = true;
  if (reiniciar) pintarHistorial();
  let q = sb.from('historial').select('*').order('fecha', { ascending: false }).order('id', { ascending: false })
    .range(hist.filas.length, hist.filas.length + HIST_PAGINA - 1);
  const texto = $('#histSearch').value.trim();
  if (texto) q = q.ilike('nombre', `%${texto.replace(/[%_]/g, '')}%`);
  if ($('#histTabla').value) q = q.eq('tabla', $('#histTabla').value);
  if ($('#histAccion').value) q = q.eq('accion', $('#histAccion').value);
  const { data, error } = await q;
  if (pedido !== hist.pedido) return;
  hist.cargando = false;
  if (error) {
    $('#histLista').innerHTML = `<p class="empty-msg">No se pudo cargar el historial: ${esc(esErrorRed(error) ? 'sin conexión' : error.message)}</p>`;
    return;
  }
  hist.filas.push(...data);
  hist.hayMas = data.length === HIST_PAGINA;
  pintarHistorial();
}

let histTimer = null;
$('#histSearch').addEventListener('input', () => { clearTimeout(histTimer); histTimer = setTimeout(cargarHistorial, 300); });
$('#histTabla').addEventListener('change', () => cargarHistorial());
$('#histAccion').addEventListener('change', () => cargarHistorial());
$('#btnHistMas').addEventListener('click', () => cargarHistorial(false));

$('#histLista').addEventListener('click', async (e) => {
  const ver = e.target.closest('[data-ver]');
  if (ver) {
    const m = MEMBERS.find(x => x.id === Number(ver.dataset.ver));
    if (m) openViewModal(m);
    return;
  }
  const rest = e.target.closest('[data-restaurar]');
  if (!rest) return;
  const h = hist.filas.find(x => String(x.id) === rest.dataset.restaurar);
  if (!h) return;
  const rec = { ...h.cambios };
  const dup = buscarPersonaDuplicada(rec);
  if (dup) { toast(`Ya existe ${dup.miembro.nombres} con esos datos: no se restaura para no duplicarlo`, 'err', 7000); return; }
  if (!confirm(`¿Restaurar la ficha de ${rec.nombres}?`)) return;
  try {
    await dbPut(rec);
    await refreshMembers();
    toast(`${rec.nombres} restaurado`);
    cargarHistorial();
  } catch (err) {
    toast('No se pudo restaurar: ' + err.message, 'err');
  }
});

/* Últimos cambios de un miembro, dentro de su ficha */
async function cargarHistorialMiembro(id) {
  const box = $('#viewHist');
  if (!box || !sb) return;
  const { data, error } = await sb.from('historial').select('*')
    .eq('tabla', 'miembros').eq('registro_id', id)
    .order('fecha', { ascending: false }).limit(8);
  if (viewingId !== id || !$('#viewHist')) return;
  if (error || !data.length) { box.innerHTML = ''; return; }
  box.innerHTML = `<h3>Historial de cambios</h3>` + data.map(h => `
    <div class="hist-mini">
      <span>${esc(fmtDia(h.fecha))}, ${fmtHora(h.fecha)}</span>
      <span>${h.accion === 'crear' ? 'Registro' : h.accion === 'borrar' ? 'Borrado' : esc(Object.keys(h.cambios || {}).map(k => ETIQUETAS_CAMPO[k] || k).join(', '))}
        · ${esc(quienHizo(h.usuario))}</span>
    </div>`).join('');
}

/* ============================================================
   FOTOS DEL CARNET: forma (para todos los modelos) y encuadre de
   cada foto. El encuadre genera una foto nueva ya recortada, así el
   carnet sale igual en pantalla, en PDF y en PNG.
   ============================================================ */
const FORMAS_FOTO = ['modelo', 'rect', 'cuad', 'redonda'];

function pintarNombreModo() {
  const modo = settings.nombreCarnetModo === 'completo' ? 'completo' : 'corto';
  $$('#nombreModo [data-modo]').forEach(b => {
    b.classList.toggle('active', b.dataset.modo === modo);
    b.setAttribute('aria-checked', String(b.dataset.modo === modo));
  });
}
$('#nombreModo').addEventListener('click', (e) => {
  const b = e.target.closest('[data-modo]');
  if (!b) return;
  settings.nombreCarnetModo = b.dataset.modo;
  saveSettings(settings);
  pintarNombreModo();
  renderCarnetPreview();
});

function pintarFormaFoto() {
  const actual = FORMAS_FOTO.includes(settings.fotoForma) ? settings.fotoForma : 'modelo';
  $$('#formaFoto [data-forma]').forEach(b => {
    b.classList.toggle('active', b.dataset.forma === actual);
    b.setAttribute('aria-checked', String(b.dataset.forma === actual));
  });
}
$('#formaFoto').addEventListener('click', (e) => {
  const b = e.target.closest('[data-forma]');
  if (!b) return;
  settings.fotoForma = b.dataset.forma;
  saveSettings(settings);
  pintarFormaFoto();
  renderCarnetPreview();
});

/* Aspecto (ancho/alto) que conviene para recortar según la forma elegida */
const aspectoFormaFoto = () => ({ rect: 0.75, cuad: 1, redonda: 1 }[settings.fotoForma] || 0.8571);

/* Clic en la foto de la vista previa: abre el editor para ese miembro */
$('#carnetPreview').addEventListener('click', (e) => {
  if (diseno.activo || !e.target.closest('.c-photo')) return;
  const sel = selectedMembers();
  const m = sel[sel.length - 1];
  if (m) abrirEditorFoto({ miembro: m });
});

/* ---- Editor de foto (lienzo con arrastre, zoom y giro) ---- */
const fe = { img: null, giro: 0, zoom: 1, dx: 0, dy: 0, aspecto: 0.8571, alGuardar: null, arrastre: null };

function cargarImagen(src) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    // Las fotos de Storage vienen de otro dominio: sin esto el lienzo no se puede exportar
    if (!/^data:/.test(src)) img.crossOrigin = 'anonymous';
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('no se pudo abrir la foto'));
    img.src = src;
  });
}

function dibujarEditorFoto() {
  const cv = $('#feCanvas');
  const W = 600, H = Math.round(600 / fe.aspecto);
  if (cv.width !== W || cv.height !== H) { cv.width = W; cv.height = H; }
  const ctx = cv.getContext('2d');
  ctx.fillStyle = '#eef2f7';
  ctx.fillRect(0, 0, W, H);
  if (!fe.img) return;
  const girada = fe.giro % 180 !== 0;
  const iw = girada ? fe.img.height : fe.img.width;
  const ih = girada ? fe.img.width : fe.img.height;
  // "cover": la foto siempre llena el recuadro; el zoom la amplía desde ahí
  const escala = Math.max(W / iw, H / ih) * fe.zoom;
  // El desplazamiento no puede dejar huecos en los bordes
  const maxX = Math.max(0, (iw * escala - W) / 2), maxY = Math.max(0, (ih * escala - H) / 2);
  fe.dx = Math.min(maxX, Math.max(-maxX, fe.dx));
  fe.dy = Math.min(maxY, Math.max(-maxY, fe.dy));
  ctx.save();
  ctx.translate(W / 2 + fe.dx, H / 2 + fe.dy);
  ctx.rotate(fe.giro * Math.PI / 180);
  ctx.drawImage(fe.img, -fe.img.width * escala / 2, -fe.img.height * escala / 2, fe.img.width * escala, fe.img.height * escala);
  ctx.restore();
  $('#feEscenario').classList.toggle('redonda', settings.fotoForma === 'redonda' && fe.aspecto === 1);
}

function pintarFormatoEditor() {
  $$('#feFormato [data-aspecto]').forEach(b => {
    const on = Math.abs(Number(b.dataset.aspecto) - fe.aspecto) < 0.01;
    b.classList.toggle('active', on);
    b.setAttribute('aria-checked', String(on));
  });
}

/* opciones: { miembro } guarda directo en su ficha; { src, alGuardar } devuelve la foto (editor de miembro) */
async function abrirEditorFoto({ miembro, src, alGuardar }) {
  const fuente = src || miembro?.foto;
  if (!fuente) {
    // Sin foto: elegir una imagen y abrir el editor con ella para encuadrarla
    if (!miembro) { toast('Sube una foto primero', 'err'); return; }
    const inp = document.createElement('input');
    inp.type = 'file'; inp.accept = 'image/*';
    inp.onchange = async () => {
      const f = inp.files[0];
      if (!f) return;
      try { abrirEditorFoto({ miembro, src: await resizeImage(f, 1200, 0.9), alGuardar }); }
      catch (err) { toast('No se pudo abrir la imagen: ' + err.message, 'err'); }
    };
    inp.click();
    return;
  }
  try { fe.img = await cargarImagen(fuente); }
  catch (err) { toast('No se pudo abrir la foto para editarla', 'err'); return; }
  Object.assign(fe, { giro: 0, zoom: 1, dx: 0, dy: 0, aspecto: aspectoFormaFoto() });
  fe.alGuardar = alGuardar || (async (dataUrl) => {
    const m = MEMBERS.find(x => x.id === miembro.id);
    if (!m) return;
    m._fotoAnterior = m.foto;
    m.foto = dataUrl;
    await dbPut(m);
    await refreshMembers();
    renderCarnetPreview();
    renderMembersTable();
    if (!$('#viewModal').classList.contains('hidden') && viewingId === m.id) {
      openViewModal(MEMBERS.find(x => x.id === m.id) || m);
    }
    toast('Foto guardada');
  });
  $('#fotoEditorTitulo').textContent = miembro ? `Ajustar foto de ${miembro.nombres.split(' ').slice(0, 2).join(' ')}` : 'Ajustar foto';
  $('#feZoom').value = 1;
  pintarFormatoEditor();
  dibujarEditorFoto();
  $('#fotoEditorModal').classList.remove('hidden');
  refreshIcons();
}

$('#feZoom').addEventListener('input', (e) => { fe.zoom = Number(e.target.value); dibujarEditorFoto(); });
$('#feGirar').addEventListener('click', () => { fe.giro = (fe.giro + 90) % 360; fe.dx = fe.dy = 0; dibujarEditorFoto(); });
$('#feCentrar').addEventListener('click', () => { fe.dx = fe.dy = 0; fe.zoom = 1; $('#feZoom').value = 1; dibujarEditorFoto(); });
$('#feFormato').addEventListener('click', (e) => {
  const b = e.target.closest('[data-aspecto]');
  if (!b) return;
  fe.aspecto = Number(b.dataset.aspecto);
  pintarFormatoEditor();
  dibujarEditorFoto();
});
$('#feArchivo').addEventListener('change', async (e) => {
  const f = e.target.files[0];
  e.target.value = '';
  if (!f) return;
  try {
    fe.img = await cargarImagen(await resizeImage(f, 1600, 0.92));
    Object.assign(fe, { giro: 0, zoom: 1, dx: 0, dy: 0 });
    $('#feZoom').value = 1;
    dibujarEditorFoto();
  } catch (err) { toast(err.message, 'err'); }
});

/* Arrastre con ratón o dedo (en coordenadas del lienzo) */
const feCv = $('#feCanvas');
feCv.addEventListener('pointerdown', (e) => {
  feCv.setPointerCapture(e.pointerId);
  fe.arrastre = { x: e.clientX, y: e.clientY, dx: fe.dx, dy: fe.dy, k: feCv.width / feCv.getBoundingClientRect().width };
});
feCv.addEventListener('pointermove', (e) => {
  if (!fe.arrastre) return;
  const a = fe.arrastre;
  fe.dx = a.dx + (e.clientX - a.x) * a.k;
  fe.dy = a.dy + (e.clientY - a.y) * a.k;
  dibujarEditorFoto();
});
['pointerup', 'pointercancel'].forEach(t => feCv.addEventListener(t, () => { fe.arrastre = null; }));
feCv.addEventListener('wheel', (e) => {
  e.preventDefault();
  fe.zoom = Math.min(4, Math.max(1, fe.zoom * (e.deltaY < 0 ? 1.08 : 0.93)));
  $('#feZoom').value = fe.zoom;
  dibujarEditorFoto();
}, { passive: false });

$('#feGuardar').addEventListener('click', async () => {
  let dataUrl;
  try { dataUrl = $('#feCanvas').toDataURL('image/jpeg', 0.9); }
  catch { toast('No se pudo guardar: la foto no permite editarse desde este navegador', 'err'); return; }
  $('#feGuardar').disabled = true;
  try {
    await fe.alGuardar(dataUrl);
    $('#fotoEditorModal').classList.add('hidden');
  } catch (err) {
    toast('No se pudo guardar la foto: ' + err.message, 'err');
  } finally {
    $('#feGuardar').disabled = false;
  }
});

$('#btnViewFoto').addEventListener('click', () => {
  const m = MEMBERS.find(x => x.id === viewingId);
  if (m) abrirEditorFoto({ miembro: m });
});
$('#btnEditAjustarFoto').addEventListener('click', () => {
  if (!editPhoto) { toast('Sube una foto primero', 'err'); return; }
  abrirEditorFoto({
    src: editPhoto,
    alGuardar: async (dataUrl) => {
      editPhoto = dataUrl;
      $('#editPhotoPreview').innerHTML = `<img src="${editPhoto}" alt="">`;
      $('#editPhotoPreview').classList.add('has-photo');
    }
  });
});

/* Para el PNG: html2canvas no respeta "object-fit", así que cada foto se
   recorta antes al tamaño exacto de su recuadro (como la ve la pantalla) */
async function recortarFotosParaExportar(nodo) {
  for (const img of nodo.querySelectorAll('img.c-photo')) {
    const r = img.getBoundingClientRect();
    if (!r.width || !r.height || !img.naturalWidth) continue;
    try {
      const fuente = /^data:/.test(img.src) ? img : await cargarImagen(img.src);
      const k = 4;
      const cv = document.createElement('canvas');
      cv.width = Math.round(r.width * k); cv.height = Math.round(r.height * k);
      const esc = Math.max(cv.width / fuente.naturalWidth, cv.height / fuente.naturalHeight);
      const w = fuente.naturalWidth * esc, h = fuente.naturalHeight * esc;
      cv.getContext('2d').drawImage(fuente, (cv.width - w) / 2, (cv.height - h) / 2, w, h);
      const url = cv.toDataURL('image/jpeg', 0.92);
      await new Promise(res => { img.onload = res; img.onerror = res; img.src = url; });
    } catch { /* si la foto no permite recortarse, se deja como está */ }
  }
}

/* ============================================================
   DATOS PENDIENTES: quién debe entregar qué
   ============================================================ */
const CAMPOS_PENDIENTES = [
  ['foto', 'Foto', true], ['ci', 'Cédula', true], ['telefono', 'Teléfono', true],
  ['fechaNacimiento', 'Fecha de nacimiento', true], ['direccion', 'Dirección', true],
  ['lugarNacimiento', 'Lugar de nacimiento', false], ['estadoCivil', 'Estado civil', false],
  ['correo', 'Correo', false], ['recibioCristo', 'Cuándo recibió a Cristo', false],
  ['bautizo', 'Bautizo', false], ['tiempoConfraternidad', 'Tiempo en la iglesia', false]
];

function pintarCamposPendientes() {
  $('#pendCampos').innerHTML = CAMPOS_PENDIENTES.map(([k, l, def]) =>
    `<label class="check-inline"><input type="checkbox" value="${k}" ${def ? 'checked' : ''}> ${l}</label>`).join('');
}

/* Datos que le faltan a un miembro (los campos marcados en "Datos pendientes",
   o los básicos si esa ventana todavía no se abrió) */
function camposPendientesElegidos() {
  const marcados = [...$$('#pendCampos input:checked')].map(i => i.value);
  return $('#pendCampos').children.length ? marcados : CAMPOS_PENDIENTES.filter(c => c[2]).map(c => c[0]);
}
function faltantesMiembro(m, campos = camposPendientesElegidos()) {
  if (!m) return [];
  const etiqueta = Object.fromEntries(CAMPOS_PENDIENTES.map(([k, l]) => [k, l]));
  return campos.filter(k => !String(m[k] || '').trim()).map(k => etiqueta[k]);
}

/* A quienes aún no tienen ficha, por ahora solo se les pide esto
   (el resto de la planilla se pedirá más adelante) */
const FALTA_SIN_FICHA = 'Cédula y año en que llegó a la iglesia';

/* Filas: miembros con datos faltantes y personas de equipos sin ficha.
   Cada fila sabe a qué equipo pertenece para poder agruparla. */
function filasPendientes() {
  const campos = camposPendientesElegidos();
  const filas = [];
  const datosEquipo = (eq) => eq
    ? { eqOrden: eq.orden || 0, lider: (liderDe(eq) && nombreIntegrante(liderDe(eq))) || '' }
    : { eqOrden: Infinity, lider: '' };
  let base = $('#pendActivos').checked ? MEMBERS.filter(m => m.estado !== 'Inactivo') : MEMBERS;
  if ($('#pendSoloEquipos').checked) base = base.filter(m => rolEnEquipo(m.id));
  for (const m of base) {
    const faltan = faltantesMiembro(m, campos);
    if (!faltan.length && !$('#pendCompletos').checked) continue;
    const r = rolEnEquipo(m.id);
    filas.push({
      nombre: (r && nombreIntegrante(r.equipo.integrantes.find(p => p.miembroId === m.id))) || m.nombres || 'Sin nombre',
      rol: r ? r.rol : '', ...datosEquipo(r && r.equipo),
      telefono: fmtTel(m.telefono) || '', falta: faltan.join(', '), sinFicha: false, completo: !faltan.length
    });
  }
  if ($('#pendEquipos').checked) {
    for (const eq of EQUIPOS) {
      for (const p of eq.integrantes || []) {
        if (p.miembroId != null) continue;
        filas.push({ nombre: p.nombre, rol: p.rol, ...datosEquipo(eq), telefono: '', falta: FALTA_SIN_FICHA, sinFicha: true });
      }
    }
  }
  // Por número de equipo, el líder primero; al final quienes no están en ningún equipo
  return filas.sort((a, b) => a.eqOrden - b.eqOrden ||
    (a.rol === 'Líder' ? -1 : b.rol === 'Líder' ? 1 : 0) || a.nombre.localeCompare(b.nombre, 'es'));
}

const tituloGrupo = (f) => f.eqOrden === Infinity ? 'Sin equipo de cosecha' : `Equipo ${f.eqOrden}`;

/* Tabla agrupada: una cabecera por equipo (con su líder) y sus personas debajo */
function tablaPendientesHTML(filas) {
  let html = `<thead><tr><th class="num">N°</th><th>Nombre</th><th>Rol</th><th>Teléfono</th><th>Le falta</th></tr></thead><tbody>`;
  let grupo = null, n = 0;
  for (const f of filas) {
    const g = tituloGrupo(f);
    if (g !== grupo) {
      grupo = g;
      const cuantos = filas.filter(x => tituloGrupo(x) === g).length;
      const alDia = filas.filter(x => tituloGrupo(x) === g && x.completo).length;
      html += `<tr class="grupo"><th colspan="5">${esc(g)}${f.lider ? `<span class="grupo-lider">Líder: ${esc(f.lider)}</span>` : ''}<span class="grupo-n">${$('#pendCompletos').checked ? `${alDia} de ${cuantos} al día` : `${cuantos} ${cuantos === 1 ? 'persona' : 'personas'}`}</span></th></tr>`;
    }
    html += `
      <tr class="${f.sinFicha ? 'sin-ficha' : f.completo ? 'al-dia' : ''}">
        <td class="num">${++n}</td>
        <td class="nom">${esc(f.nombre)}</td>
        <td>${esc(f.rol || '—')}</td>
        <td class="tel">${esc(f.telefono || '—')}</td>
        <td>${f.sinFicha ? `<span class="etq-planilla">${FALTA_SIN_FICHA}</span>` : f.completo ? '<span class="etq-ok">✓ Al día</span>' : esc(f.falta)}</td>
      </tr>`;
  }
  return html + '</tbody>';
}

function resumenPendientes(filas) {
  const sinFicha = filas.filter(f => f.sinFicha).length;
  const alDia = filas.filter(f => f.completo).length;
  return { total: filas.length, sinFicha, alDia, incompletos: filas.length - sinFicha - alDia,
    equipos: new Set(filas.filter(f => f.eqOrden !== Infinity).map(f => f.eqOrden)).size };
}

function refrescarPendientes() {
  const filas = filasPendientes();
  const r = resumenPendientes(filas);
  $('#pendResumen').textContent = filas.length
    ? `${r.total} persona(s): ` + (r.alDia ? `${r.alDia} al día, ` : '') + `${r.incompletos} con datos incompletos` + (r.sinFicha ? ` y ${r.sinFicha} sin ficha.` : '.')
    : 'Nadie tiene datos pendientes con estos filtros.';
  $('#pendTabla').innerHTML = filas.length ? tablaPendientesHTML(filas) : '';
  return filas;
}

$('#btnExportPendientes').addEventListener('click', () => {
  if (!$('#pendCampos').children.length) pintarCamposPendientes();
  $('#pendSoloEquipos').checked = false;
  $('#pendCompletos').checked = false;
  refrescarPendientes();
  $('#pendModal').classList.remove('hidden');
});
['#pendCampos', '#pendEquipos', '#pendActivos', '#pendSoloEquipos', '#pendCompletos'].forEach(s => $(s).addEventListener('change', () => {
  refrescarPendientes();
  if (ACTIVE_TAB === 'equipos') renderEquipos();
}));

$('#btnPendCSV').addEventListener('click', () => {
  const filas = filasPendientes();
  if (!filas.length) { toast('No hay datos pendientes que exportar', 'err'); return; }
  const q = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
  const lineas = [['N°', 'Equipo', 'Líder del equipo', 'Nombre', 'Rol', 'Teléfono', 'Le falta'].map(q).join(';'),
    ...filas.map((f, i) => [i + 1, f.eqOrden === Infinity ? 'Sin equipo' : f.eqOrden, f.lider, f.nombre, f.rol, f.telefono,
      f.sinFicha ? FALTA_SIN_FICHA : f.completo ? 'Al día' : f.falta].map(q).join(';'))];
  downloadFile(`datos_pendientes_${new Date().toISOString().slice(0, 10)}.csv`, '﻿' + lineas.join('\r\n'), 'text/csv;charset=utf-8');
  toast('Lista de pendientes descargada');
});

/* Estilo del PDF de pendientes: carta vertical, una banda por equipo */
const PEND_PDF_CSS = `
  @page { size: letter; margin: 12mm 12mm 14mm; }
  * { box-sizing: border-box; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
  body { font-family: 'Segoe UI', Arial, sans-serif; color: #13233f; margin: 0; font-size: 11.5px; }
  .cab { display: flex; align-items: center; gap: 14px; border-bottom: 3px solid #005FB2; padding-bottom: 8px; margin-bottom: 10px; }
  .cab img { height: 46px; }
  .cab h1 { font-size: 17px; margin: 0; color: #005FB2; }
  .cab p { margin: 2px 0 0; color: #5b6b85; }
  .cifras { display: flex; gap: 10px; margin: 0 0 12px; }
  .cifra { border: 1px solid #dbe3ee; border-radius: 6px; padding: 6px 12px; }
  .cifra b { display: block; font-size: 18px; }
  .cifra span { color: #5b6b85; font-size: 10.5px; }
  table { width: 100%; border-collapse: collapse; table-layout: fixed; }
  col.c-num { width: 8mm; } col.c-rol { width: 24mm; } col.c-tel { width: 28mm; } col.c-falta { width: 58mm; }
  thead { display: table-header-group; }
  thead th { background: #13233f; color: #fff; text-align: left; padding: 6px 8px; font-size: 11px; }
  td { padding: 5px 8px; border-bottom: 1px solid #dbe3ee; vertical-align: top; }
  td.num { color: #5b6b85; text-align: center; }
  td.nom { font-weight: 600; }
  td.tel { white-space: nowrap; }
  tr { page-break-inside: avoid; }
  tr.grupo th { background: #e7f0fa; color: #005FB2; text-align: left; padding: 7px 8px; font-size: 12.5px; border-top: 8px solid #fff; }
  tr.grupo { page-break-after: avoid; }
  .grupo-lider { margin-left: 10px; color: #13233f; font-weight: 600; }
  .grupo-n { float: right; color: #5b6b85; font-weight: 400; }
  tr.sin-ficha td { background: #fffbe0; }
  .etq-planilla { font-weight: 600; color: #6b5a00; }
  .etq-ok { font-weight: 700; color: #0a6626; }
  .cifra.ok b { color: #0a6626; }
  tr.al-dia td { background: #f3fbf5; }
  .pie { margin-top: 10px; color: #5b6b85; font-size: 10px; }
  .aviso { background: #fff6c2; border-left: 4px solid #feeb01; padding: 7px 10px; margin: 0 0 10px; font-size: 12.5px; }`;

$('#btnPendPDF').addEventListener('click', () => {
  const filas = filasPendientes();
  if (!filas.length) { toast('No hay datos pendientes que exportar', 'err'); return; }
  const r = resumenPendientes(filas);
  const logo = (window.ASSETS && window.ASSETS.logo) || 'logo.png';
  const win = window.open('', '_blank');
  if (!win) { toast('El navegador bloqueó la ventana de impresión', 'err'); return; }
  win.document.write(`<!doctype html><html><head><meta charset="utf-8"><title>Datos pendientes ${esc(settings.anio)}</title>
    <style>${PEND_PDF_CSS}</style></head><body>
    <div class="cab"><img src="${logo}" alt="">
      <div><h1>Datos pendientes de la membresía ${esc(settings.anio)}</h1>
      <p>Confraternidad Cristiana Nueva Jerusalén · ${new Date().toLocaleDateString('es-VE', { day: 'numeric', month: 'long', year: 'numeric' })}</p></div></div>
    ${$('#pendAviso').checked ? `<p class="aviso">Busca tu nombre en tu equipo. En la columna <b>«Le falta»</b> está lo que debes entregarle a tu líder lo antes posible.</p>` : ''}
    <div class="cifras">
      <div class="cifra"><b>${r.total}</b><span>personas en la lista</span></div>
      ${r.alDia ? `<div class="cifra ok"><b>${r.alDia}</b><span>al día</span></div>` : ''}
      <div class="cifra"><b>${r.sinFicha}</b><span>sin ficha todavía</span></div>
      <div class="cifra"><b>${r.incompletos}</b><span>con datos incompletos</span></div>
      ${r.equipos ? `<div class="cifra"><b>${r.equipos}</b><span>equipos con pendientes</span></div>` : ''}
    </div>
    <table><colgroup><col class="c-num"><col><col class="c-rol"><col class="c-tel"><col class="c-falta"></colgroup>
      ${tablaPendientesHTML(filas)}</table>
    <p class="pie">En amarillo: personas que aún no tienen ficha en el sistema; por ahora solo se les pide la cédula y el año en que llegaron a la iglesia. «Al día»: ficha con los datos revisados.</p>
    <script>window.onload = () => setTimeout(() => window.print(), 250);<\/script></body></html>`);
  win.document.close();
});

$('#btnPendCopiar').addEventListener('click', async () => {
  const filas = filasPendientes();
  if (!filas.length) { toast('No hay datos pendientes que copiar', 'err'); return; }
  // Agrupado por equipo: listo para mandar por WhatsApp a cada líder
  const lineas = [`*DATOS PENDIENTES — Membresía ${settings.anio}*`, ''];
  let grupo = null;
  for (const f of filas) {
    const g = tituloGrupo(f);
    if (g !== grupo) {
      if (grupo) lineas.push('');
      grupo = g;
      lineas.push(`*${g}*${f.lider ? ` (líder: ${f.lider})` : ''}`);
    }
    lineas.push(`${f.completo ? '✅' : '•'} ${f.nombre}: ${f.sinFicha ? FALTA_SIN_FICHA.toLowerCase() : f.completo ? 'al día' : f.falta.toLowerCase()}`);
  }
  try { await navigator.clipboard.writeText(lineas.join('\n')); toast('Lista copiada: pégala en WhatsApp'); }
  catch { toast('No se pudo copiar; usa Excel o PDF', 'err'); }
});

/* ============================================================
   MOVER ELEMENTOS DEL CARNET (estilo Canva)
   Cada elemento puede desplazarse y cambiar de tamaño. Se guarda por
   modelo en settings.carnetPos = { modelo: { elemento: { x, y, s } } }
   (x, y en milímetros del carnet; s = escala). Se aplica con transform,
   que respetan la pantalla, la impresión y el PNG.
   ============================================================ */
const ELEMENTOS_CARNET = [
  ['c-placa', 'logo'], ['c-logo', 'logo'], ['c-rif', 'rif'], ['c-rif2', 'rif'],
  ['c-photo', 'foto'], ['c-name', 'nombre'], ['c-ci', 'ci'], ['c-funcion', 'funcion'],
  ['c-anio', 'anio'], ['c-anio2', 'anio'], ['c-regla', 'regla'], ['c-qr', 'qr'],
  ['c-sede', 'sede'], ['c-pie', 'sede'], ['c-pie2', 'sede'], ['c-dato', 'dato']
];
const NOMBRE_ELEMENTO = {
  logo: 'Logo', rif: 'RIF', foto: 'Foto', nombre: 'Nombre', ci: 'Cédula', funcion: 'Función / rol',
  anio: 'Membresía (año)', regla: 'Línea tricolor', qr: 'QR', sede: 'Dirección de la sede', dato: 'Dato'
};

/* Marca cada elemento con data-el y le aplica su posición guardada */
function posicionarElementos(html, modelo) {
  const t = document.createElement('template');
  t.innerHTML = html.trim();
  const card = t.content.firstElementChild;
  if (!card) return html;
  const vistos = {};
  for (const [clase, clave] of ELEMENTOS_CARNET) {
    card.querySelectorAll('.' + clase).forEach(el => {
      if (el.closest('[data-el]')) return; // ya forma parte de otro elemento (p. ej. el logo dentro de su placa)
      const n = vistos[clave] = (vistos[clave] || 0) + 1;
      el.dataset.el = n > 1 ? `${clave}${n}` : clave;
    });
  }
  const pos = (settings.carnetPos || {})[modelo] || {};
  card.querySelectorAll('[data-el]').forEach(el => {
    const p = pos[el.dataset.el];
    if (!p) return;
    el.style.transform = `translate(${p.x || 0}mm, ${p.y || 0}mm) scale(${p.s || 1})`;
    el.style.position = el.style.position || 'relative';
    el.style.zIndex = 5;
  });
  return card.outerHTML;
}

const diseno = { activo: false, sel: null, arrastre: null };

function posElemento(clave) {
  const modelo = settings.modeloCarnet;
  settings.carnetPos = settings.carnetPos || {};
  settings.carnetPos[modelo] = settings.carnetPos[modelo] || {};
  return settings.carnetPos[modelo][clave] || (settings.carnetPos[modelo][clave] = { x: 0, y: 0, s: 1 });
}

function aplicarPosVisual(el, p) {
  el.style.transform = `translate(${p.x}mm, ${p.y}mm) scale(${p.s})`;
  el.style.position = el.style.position || 'relative';
  el.style.zIndex = 5;
}

function pintarDiseno() {
  const prev = $('#carnetPreview');
  prev.classList.toggle('diseno', diseno.activo);
  $('#disenoPanel').classList.toggle('hidden', !diseno.activo);
  $('#btnDisenar').setAttribute('aria-pressed', String(diseno.activo));
  $('#btnDisenar').classList.toggle('active', diseno.activo);
  $('#disenoModelo').textContent = (CARNET_MODELOS[settings.modeloCarnet] || {}).nombre || '';
  prev.querySelectorAll('[data-el]').forEach(el => {
    el.classList.toggle('el-sel', diseno.activo && el.dataset.el === diseno.sel);
    if (diseno.activo) { el.tabIndex = 0; el.setAttribute('role', 'button'); el.setAttribute('aria-label', NOMBRE_ELEMENTO[el.dataset.el.replace(/\d+$/, '')] || el.dataset.el); }
  });
  const hay = diseno.activo && diseno.sel && prev.querySelector(`[data-el="${diseno.sel}"]`);
  $('#disenoControles').classList.toggle('hidden', !hay);
  if (hay) {
    const p = posElemento(diseno.sel);
    $('#disenoSel').innerHTML = `Elemento seleccionado: <b>${esc(NOMBRE_ELEMENTO[diseno.sel.replace(/\d+$/, '')] || diseno.sel)}</b>`;
    $('#disenoTam').value = p.s;
    $('#disenoTamTxt').textContent = Math.round(p.s * 100) + '%';
  } else if (diseno.activo) {
    $('#disenoSel').textContent = 'Haz clic en un elemento del carnet para moverlo.';
  }
}

function guardarDiseno() {
  saveSettings(settings);
}

$('#btnDisenar').addEventListener('click', () => {
  if (!selectedMembers().length) { toast('Selecciona un miembro para ver su carnet', 'err'); return; }
  diseno.activo = !diseno.activo;
  diseno.sel = null;
  pintarDiseno();
  refreshIcons();
});
$('#btnDisenoListo').addEventListener('click', () => { diseno.activo = false; diseno.sel = null; pintarDiseno(); });

const prevBox = $('#carnetPreview');
prevBox.addEventListener('pointerdown', (e) => {
  if (!diseno.activo) return;
  const el = e.target.closest('[data-el]');
  if (!el) { diseno.sel = null; pintarDiseno(); return; }
  e.preventDefault();
  diseno.sel = el.dataset.el;
  pintarDiseno();
  const card = el.closest('.carnet');
  const pxPorMm = card.getBoundingClientRect().width / 54; // el carnet mide 54 mm de ancho
  const p = posElemento(diseno.sel);
  diseno.arrastre = { el, x: e.clientX, y: e.clientY, x0: p.x, y0: p.y, k: pxPorMm, id: e.pointerId };
  prevBox.setPointerCapture(e.pointerId);
});
prevBox.addEventListener('pointermove', (e) => {
  const a = diseno.arrastre;
  if (!a) return;
  const p = posElemento(diseno.sel);
  // Pasos de 0,25 mm: se mueve suave pero queda alineado
  p.x = Math.round((a.x0 + (e.clientX - a.x) / a.k) * 4) / 4;
  p.y = Math.round((a.y0 + (e.clientY - a.y) / a.k) * 4) / 4;
  aplicarPosVisual(a.el, p);
});
['pointerup', 'pointercancel'].forEach(t => prevBox.addEventListener(t, () => {
  if (!diseno.arrastre) return;
  diseno.arrastre = null;
  guardarDiseno();
}));
prevBox.addEventListener('keydown', (e) => {
  if (!diseno.activo) return;
  const el = e.target.closest('[data-el]');
  if (!el) return;
  if (e.key === 'Enter' || e.key === ' ') { diseno.sel = el.dataset.el; pintarDiseno(); e.preventDefault(); return; }
  const paso = e.shiftKey ? 2 : 0.25;
  const d = { ArrowLeft: [-paso, 0], ArrowRight: [paso, 0], ArrowUp: [0, -paso], ArrowDown: [0, paso] }[e.key];
  if (!d) return;
  e.preventDefault();
  diseno.sel = el.dataset.el;
  const p = posElemento(diseno.sel);
  p.x += d[0]; p.y += d[1];
  aplicarPosVisual(el, p);
  guardarDiseno();
  pintarDiseno();
});

$('#disenoTam').addEventListener('input', (e) => {
  if (!diseno.sel) return;
  const p = posElemento(diseno.sel);
  p.s = Number(e.target.value);
  $('#disenoTamTxt').textContent = Math.round(p.s * 100) + '%';
  const el = prevBox.querySelector(`[data-el="${diseno.sel}"]`);
  if (el) aplicarPosVisual(el, p);
});
$('#disenoTam').addEventListener('change', guardarDiseno);

$('#btnDisenoReset').addEventListener('click', () => {
  if (!diseno.sel) return;
  delete settings.carnetPos[settings.modeloCarnet][diseno.sel];
  guardarDiseno();
  renderCarnetPreview();
});
$('#btnDisenoResetTodo').addEventListener('click', () => {
  if (!confirm(`¿Devolver todos los elementos del modelo ${(CARNET_MODELOS[settings.modeloCarnet] || {}).nombre} a su lugar original?`)) return;
  if (settings.carnetPos) delete settings.carnetPos[settings.modeloCarnet];
  diseno.sel = null;
  guardarDiseno();
  renderCarnetPreview();
});

/* ============================================================
   EXPORTAR CARNETS PARA CANVA
   - PDF con una página del tamaño del carnet por persona (texto real,
     editable al importarlo en Canva)
   - ZIP con un PNG en alta resolución por carnet
   ============================================================ */
function miembrosParaCanva() {
  const alcance = ($('input[name="canvaAlcance"]:checked') || {}).value;
  const lista = alcance === 'sel' ? selectedMembers() : MEMBERS.filter(m => m.estado !== 'Inactivo');
  return ordenarMembers([...lista]);
}

$('#btnCanva').addEventListener('click', () => {
  const nSel = selectedMembers().length;
  const nAct = MEMBERS.filter(m => m.estado !== 'Inactivo').length;
  $('#canvaSelTxt').textContent = `Los seleccionados (${nSel})`;
  $('#canvaActTxt').textContent = `Todos los miembros activos (${nAct})`;
  $('input[name="canvaAlcance"][value="sel"]').disabled = !nSel;
  $(`input[name="canvaAlcance"][value="${nSel ? 'sel' : 'activos'}"]`).checked = true;
  $('#canvaProgreso').textContent = '';
  $('#canvaModal').classList.remove('hidden');
  refreshIcons();
});

$('#btnCanvaPDF').addEventListener('click', () => {
  const lista = miembrosParaCanva();
  if (!lista.length) { toast('No hay carnets para exportar', 'err'); return; }
  const win = window.open('', '_blank');
  if (!win) { toast('El navegador bloqueó la ventana de impresión', 'err'); return; }
  const css = new URL('styles.css', location.href).href;
  win.document.write(`<!doctype html><html lang="es"><head><meta charset="utf-8">
    <title>Carnets ${esc(settings.anio)} para Canva</title>
    <link href="https://fonts.googleapis.com/css2?family=Poppins:wght@400;500;600;700;800&display=swap" rel="stylesheet">
    <link rel="stylesheet" href="${css}">
    <style>
      @page { size: 54mm 85.6mm; margin: 0; }
      html, body { margin: 0; padding: 0; background: #fff; }
      .carnet { box-shadow: none !important; border-radius: 0 !important; margin: 0; break-after: page; page-break-after: always; }
      .carnet:last-child { break-after: auto; page-break-after: auto; }
      @media screen { body { background: #eef2f7; display: flex; flex-wrap: wrap; gap: 8mm; padding: 8mm; } }
    </style></head>
    <body>${lista.map(carnetHTML).join('')}
    <script>
      Promise.all([document.fonts.ready, ...[...document.images].map(i => i.complete ? 0 : new Promise(r => { i.onload = i.onerror = r; }))])
        .then(() => setTimeout(() => window.print(), 300));
    <\/script></body></html>`);
  win.document.close();
  toast(`${lista.length} carnet(s): elige "Guardar como PDF" en la ventana de impresión`, 'ok', 7000);
});

$('#btnCanvaZIP').addEventListener('click', async () => {
  const lista = miembrosParaCanva();
  if (!lista.length) { toast('No hay carnets para exportar', 'err'); return; }
  if (!window.html2canvas || !window.JSZip) { toast('Se necesita conexión a internet para generar las imágenes', 'err'); return; }
  const btn = $('#btnCanvaZIP');
  btn.disabled = true;
  const zip = new JSZip();
  const usados = new Set();
  let fallos = 0;
  try {
    for (let i = 0; i < lista.length; i++) {
      $('#canvaProgreso').textContent = `Generando carnet ${i + 1} de ${lista.length}…`;
      try {
        const canvas = await carnetToCanvas(lista[i]);
        const blob = await new Promise(r => canvas.toBlob(r, 'image/png'));
        let nombre = `carnet_${nombreArchivo(lista[i])}`.normalize('NFD').replace(/[\u0300-\u036f]/g, '');
        for (let k = 2; usados.has(nombre); k++) nombre = `${nombre}_${k}`;
        usados.add(nombre);
        zip.file(`${nombre}.png`, blob);
      } catch { fallos++; }
    }
    $('#canvaProgreso').textContent = 'Comprimiendo…';
    downloadBlob(`carnets_${settings.anio}_${(CARNET_MODELOS[settings.modeloCarnet] || {}).nombre || ''}.zip`.replace(/\s+/g, '_'),
      await zip.generateAsync({ type: 'blob' }));
    $('#canvaProgreso').textContent = `${lista.length - fallos} carnet(s) en el ZIP` + (fallos ? `, ${fallos} con error` : '.');
    toast('ZIP de carnets descargado');
  } finally {
    btn.disabled = false;
  }
});

/* ============================================================
   AJUSTES
   ============================================================ */
function openSettings() {
  $('#renovarLabel').textContent = `Iniciar renovación ${Number(settings.anio) + 1}`;
  $('#setGeminiKey').value = settings.geminiKey;
  $('#setOpenrouterKey').value = settings.openrouterKey;
  $('#setGroqKey').value = settings.groqKey;
  $('#setApiKey').value = settings.apiKey;
  $('#setAnio').value = settings.anio;
  $('#setSede').value = settings.sede;
  $('#setRif').value = settings.rif;
  actualizarBotonMigrar();
  $('#settingsModal').classList.remove('hidden');
}

$('#btnAjustes').addEventListener('click', openSettings);

/* --- Migración de fotos a Storage (modo nube, una sola vez) ---
   Muestra el botón solo si quedan miembros con la foto en base64 dentro de la tabla */
function fotosPorMigrar() {
  return sb ? MEMBERS.filter(m => m.id > 0 && esFotoBase64(m.foto)) : [];
}

function actualizarBotonMigrar() {
  const block = $('#migrarFotosBlock');
  if (!block) return;
  const n = fotosPorMigrar().length;
  block.classList.toggle('hidden', !n);
  if (n) $('#migrarFotosLabel').textContent = `Mover ${n} foto(s) a Storage`;
}

$('#btnMigrarFotos')?.addEventListener('click', async () => {
  if (!sb || OFFLINE) { toast('Se necesita conexión a internet', 'err'); return; }
  const lista = fotosPorMigrar();
  if (!lista.length) return;
  if (!confirm(`Se subirán ${lista.length} foto(s) al almacenamiento de Supabase y en la tabla quedará solo la dirección de cada una. Puedes seguir usando la app mientras tanto.\n\n¿Continuar?`)) return;
  const btn = $('#btnMigrarFotos');
  btn.disabled = true;
  let ok = 0, fallos = 0;
  for (const [i, m] of lista.entries()) {
    $('#migrarFotosLabel').textContent = `Subiendo ${i + 1} de ${lista.length}…`;
    try {
      const url = await subirFotoStorage(m.foto);
      const { error } = await sb.from('miembros').update({ foto: url }).eq('id', m.id);
      if (error) { borrarFotoStorage(url); throw new Error(error.message); }
      m.foto = url;
      ok++;
    } catch (err) {
      fallos++;
      console.warn('Migración de foto falló:', m.nombres, err.message);
    }
  }
  btn.disabled = false;
  await refreshMembers();
  renderTab(ACTIVE_TAB);
  actualizarBotonMigrar();
  toast(`${ok} foto(s) movidas a Storage` + (fallos ? `, ${fallos} con error (vuelve a intentar)` : ''), fallos ? 'err' : 'ok', 7000);
});

/* --- Renovación anual --- */
$('#btnRenovar').addEventListener('click', async () => {
  const siguiente = Number(settings.anio) + 1;
  if (!confirm(`Esto cambiará el año de membresía a ${siguiente} y marcará a TODOS los miembros como "Por renovar". ¿Continuar?`)) return;
  settings.anio = String(siguiente);
  saveSettings(settings);
  for (const m of MEMBERS) {
    m.renovado = false;
    await dbPut(m);
  }
  await refreshMembers();
  $('#settingsModal').classList.add('hidden');
  renderDashboard();
  renderMembersTable();
  renderCarnetPreview();
  toast(`Renovación ${siguiente} iniciada: todos marcados como "Por renovar"`);
});

/* --- Recordatorio de respaldo --- */
function checkBackupReminder() {
  const last = Number(localStorage.getItem('cfnj_lastBackup') || 0);
  const snooze = Number(localStorage.getItem('cfnj_backupSnooze') || 0);
  const dias = (Date.now() - last) / 86400000;
  // En la copia local del programa los datos vienen de un respaldo: no hace falta recordarlo
  const show = !COPIA_LOCAL_ESCRITORIO && MEMBERS.length > 0 && dias > 7 && Date.now() > snooze;
  $('#backupBanner').classList.toggle('hidden', !show);
  if (show) {
    $('#backupMsg').textContent = last
      ? `Hace ${Math.floor(dias)} días que no guardas un respaldo de la base de datos.`
      : 'Aún no has guardado ningún respaldo de la base de datos.';
    refreshIcons();
  }
}

$('#btnBackupNow').addEventListener('click', () => {
  $('#btnExportJSON').click();
  checkBackupReminder();
});

$('#btnBackupLater').addEventListener('click', () => {
  localStorage.setItem('cfnj_backupSnooze', String(Date.now() + 3 * 86400000));
  $('#backupBanner').classList.add('hidden');
});
$('#linkAjustes')?.addEventListener('click', (e) => { e.preventDefault(); openSettings(); });

$('#btnSaveSettings').addEventListener('click', () => {
  settings.geminiKey = $('#setGeminiKey').value.trim();
  settings.openrouterKey = $('#setOpenrouterKey').value.trim();
  settings.groqKey = $('#setGroqKey').value.trim();
  settings.apiKey = $('#setApiKey').value.trim();
  settings.anio = $('#setAnio').value.trim() || '2026';
  settings.sede = $('#setSede').value.trim();
  settings.rif = $('#setRif').value.trim();
  saveSettings(settings);
  $('#settingsModal').classList.add('hidden');
  $('#apiKeyWarning').classList.toggle('hidden', hasAI());
  renderDashboard();
  renderCarnetPreview();
  toast('Ajustes guardados');
});

/* Cerrar modales */
$$('.modal-close').forEach(btn => {
  btn.addEventListener('click', () => $('#' + btn.dataset.close).classList.add('hidden'));
});
$$('.modal-backdrop').forEach(bg => {
  bg.addEventListener('mousedown', (e) => { if (e.target === bg) bg.classList.add('hidden'); });
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') $$('.modal-backdrop').forEach(bg => bg.classList.add('hidden'));
});

/* ============================================================
   ARRANQUE
   ============================================================ */
/* ============================================================
   SESIÓN (modo nube)
   ============================================================ */
function setSesion(session) {
  SESION = session;
  $('#loginOverlay').classList.toggle('hidden', !!session);
  $('#userBox').classList.toggle('hidden', !session);
  if (session) $('#userEmail').textContent = session.user.email;
  if (session && !APP_CARGADA) {
    APP_CARGADA = true;
    cargarApp();
  }
}

if (sb) {
  let modoRegistro = false;

  function loginMsg(texto, ok = false) {
    const el = $('#loginError');
    el.textContent = texto;
    el.classList.toggle('ok', ok);
    el.classList.remove('hidden');
  }

  $('#btnToggleRegistro').addEventListener('click', () => {
    modoRegistro = !modoRegistro;
    $('#loginSubtitle').textContent = modoRegistro
      ? 'Crea tu cuenta con el código de invitación de la iglesia'
      : 'Inicia sesión para continuar';
    $('#loginCodigo').classList.toggle('hidden', !modoRegistro);
    $('#loginCodigo').required = modoRegistro;
    $('#btnLoginLabel').textContent = modoRegistro ? 'Crear cuenta' : 'Entrar';
    $('#btnToggleRegistro').innerHTML = modoRegistro
      ? '¿Ya tienes cuenta? <b>Inicia sesión</b>'
      : '¿No tienes cuenta? <b>Créala aquí</b>';
    $('#loginError').classList.add('hidden');
  });

  $('#loginForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = $('#btnLogin');
    btn.disabled = true;
    $('#loginError').classList.add('hidden');
    const email = $('#loginEmail').value.trim();
    const password = $('#loginPass').value;

    try {
      if (modoRegistro) {
        // Crear cuenta (requiere el código de invitación de la iglesia)
        // El código de invitación se valida SOLO en el servidor (trigger en
        // auth.users): la app no lo conoce, así nadie puede leerlo del código
        const codigo = $('#loginCodigo').value.trim();
        if (!codigo) {
          loginMsg('Escribe el código de invitación de la iglesia.');
          return;
        }
        const { data, error } = await sb.auth.signUp({
          email, password,
          options: { data: { codigo } }
        });
        if (error) {
          const msg = (typeof error.message === 'string' && error.message.trim() && error.message !== '{}')
            ? error.message : 'error del servidor';
          loginMsg(/already registered/i.test(msg)
            ? 'Ese correo ya tiene una cuenta. Inicia sesión.'
            : /database error|invitacion|deshabilitado/i.test(msg)
              ? 'Código de invitación incorrecto (o el registro está deshabilitado). Pídelo al administrador.'
              : 'No se pudo crear la cuenta: ' + msg);
          return;
        }
        if (!data.session) {
          loginMsg('Cuenta creada. Revisa tu correo y confirma la cuenta para poder entrar.', true);
          return;
        }
        // Con confirmación desactivada, entra de una vez
        toast('Cuenta creada, ¡bienvenido!');
      } else {
        const { error } = await sb.auth.signInWithPassword({ email, password });
        if (error) {
          loginMsg(/credentials/i.test(error.message)
            ? 'Correo o contraseña incorrectos'
            : esErrorRed(error)
              ? 'Sin internet. Para trabajar sin conexión agrega "?local" al final de la dirección, o vuelve a intentar cuando haya conexión.'
              : 'No se pudo iniciar sesión: ' + error.message);
        }
      }
    } finally {
      btn.disabled = false;
    }
  });

  $('#btnSalir').addEventListener('click', async () => {
    await sb.auth.signOut();
    location.reload();
  });
}

/* Importa los miembros precargados (datos.js + planillas_extra.js del script
   escanear_planillas.py), una sola vez cada uno. Solo en modo local:
   en la nube los datos viven en Supabase. */
async function importSeeds() {
  if (sb) return;
  const seeds = [...(window.SEED_MEMBERS || []), ...(window.SEED_MEMBERS_EXTRA || [])];
  const photos = { ...(window.SEED_PHOTOS || {}), ...(window.SEED_PHOTOS_EXTRA || {}) };
  // Conjuntos de control para no duplicar (incluye lo agregado en esta misma pasada)
  const digits = (v) => String(v || '').replace(/\D/g, '');
  const keysVistos = new Set(MEMBERS.map(m => m.seedKey).filter(Boolean));
  const cisVistas = new Set(MEMBERS.map(m => digits(m.ci)).filter(Boolean));

  let added = 0;
  for (const seed of seeds) {
    if (!seed.seedKey || keysVistos.has(seed.seedKey)) continue;
    const ciDigits = digits(seed.ci);
    if (ciDigits && cisVistas.has(ciDigits)) continue; // misma cédula ya registrada
    const member = {
      ...seed,
      foto: seed.foto || photos[seed.seedKey] || null,
      fechaRegistro: new Date().toISOString()
    };
    await dbPut(member);
    keysVistos.add(seed.seedKey);
    if (ciDigits) cisVistas.add(ciDigits);
    added++;
  }
  if (added) {
    await refreshMembers();
    toast(`${added} miembro(s) importados de las planillas`);
  }
}

/* Esqueleto de carga: se muestra mientras bajan los datos la primera vez */
function mostrarSkeleton() {
  ['#statActivos', '#statEquipos', '#statFoto', '#statFuncion', '#statMes']
    .forEach(s => { $(s).innerHTML = '<span class="sk sk-num"></span>'; });
  $('#recientes').innerHTML = Array.from({ length: 4 }, () => `
    <div class="recent-item">
      <div class="avatar sk"></div>
      <div style="flex:1"><div class="sk sk-linea"></div><div class="sk sk-linea corta"></div></div>
    </div>`).join('');
  $('#membersEmpty').classList.add('hidden');
  $('#memberCount').textContent = 'Cargando…';
  $('#membersTbody').innerHTML = Array.from({ length: 8 }, () => `
    <tr>
      <td><div class="avatar sk"></div></td>
      <td><div class="sk sk-linea"></div></td>
      <td><div class="sk sk-linea corta"></div></td>
      <td><div class="sk sk-linea corta"></div></td>
      <td><div class="sk sk-linea corta"></div></td>
      <td><div class="sk sk-linea corta"></div></td>
      <td><div class="sk sk-linea corta"></div></td>
      <td></td>
    </tr>`).join('');
}

/* Programa de escritorio, copia local: la primera vez (base vacía) carga el
   respaldo que viene dentro del programa (respaldo-inicial.json) */
async function cargarRespaldoIncluido() {
  if (!COPIA_LOCAL_ESCRITORIO || MEMBERS.length || EQUIPOS.length) return;
  try {
    const r = await fetch('respaldo-inicial.json');
    if (!r.ok) return;
    toast('Cargando los datos de la copia local…', 'ok', 8000);
    await restaurarRespaldo(await r.json(), false);
  } catch (err) {
    toast('No se pudo cargar la copia local: ' + err.message, 'err', 7000);
  }
}

/* Botones para cambiar entre la nube y la copia local (solo en el programa de escritorio) */
if (ES_ESCRITORIO) {
  $('#btnModoLocal').classList.remove('hidden');
  $('#btnModoLocal').addEventListener('click', () => { location.href = 'index.html?local'; });
  if (COPIA_LOCAL_ESCRITORIO) {
    $('#copiaLocalAviso').classList.remove('hidden');
    $('#apiKeyWarning').innerHTML = '<i data-lucide="wifi-off"></i> En la copia local la lectura automática de planillas no está disponible ' +
      '(necesita internet y la sesión en la nube). Usa <b>Llenar manualmente</b> para registrar a alguien.';
    $('#btnVolverNube').addEventListener('click', () => { location.href = 'index.html'; });
  }
}

/* Carga los datos y pinta la interfaz (tras iniciar sesión, en modo nube) */
async function cargarApp() {
  // Pinta al instante con la copia local; si aún no existe, muestra el esqueleto
  let hayCache = false;
  if (sb) {
    try {
      const cache = await aplicarPendientes(await idbAll('miembros'));
      if (cache.length) { MEMBERS = ordenarMembers(cache); hayCache = true; }
    } catch {}
    if (hayCache) { renderDashboard(); renderMembersTable(); }
    else mostrarSkeleton();
  }
  cargarEquipos().then(() => renderTab(ACTIVE_TAB)); // los roles se muestran en tabla y carnets
  try {
    // Primero llegan los datos sin fotos (rápido) y se pinta; las fotos después
    await refreshMembers(() => { renderDashboard(); renderTab(ACTIVE_TAB); });
  } catch (err) {
    toast('No se pudo cargar la base de datos: ' + err.message, 'err', 7000);
  }
  await importSeeds();
  await cargarRespaldoIncluido();
  renderMembersTable();
  renderDashboard();
  updateModeloPicker();
  // Desplegables con el estilo del sistema
  ['#filterEstado', '#sortOrden', '#fFoto', '#fFalta', '#fMesCumple', '#fFuncion', '#fAnioRegistro', '#fAnioConversion', '#histTabla', '#histAccion', '#equiposFiltro']
    .forEach(s => customizarSelect($(s)));
  customizarSelect($('#editForm').elements.estado);
  $('#checkQR').checked = settings.carnetQR !== false;
  checkBackupReminder();
  mostrarSyncErrores();
  $('#apiKeyWarning').classList.toggle('hidden', hasAI());
  // Permite abrir una pestaña directa con #miembros, #carnets, etc.
  const h = location.hash.slice(1);
  if (h && document.getElementById('tab-' + h)) goTab(h);
  refreshIcons();
}

(async function init() {
  // Permite abrir la app sin internet (cachea la interfaz) y la hace instalable
  if ('serviceWorker' in navigator && location.protocol !== 'file:') {
    navigator.serviceWorker.register('sw.js').catch(() => {});
    // Si llega una versión nueva del service worker, recarga una vez para
    // no seguir corriendo los archivos viejos (solo si ya había uno antes)
    if (navigator.serviceWorker.controller) {
      let recargado = false;
      navigator.serviceWorker.addEventListener('controllerchange', () => {
        if (!recargado) { recargado = true; location.reload(); }
      });
    }
  }

  await openDB(); // en modo nube funciona como caché + cola offline

  // Hay configuración de nube pero la librería de Supabase no cargó (CDN
  // bloqueado o sin internet en la primera visita): no caer en silencio al
  // modo local, que mostraría una base vacía como si no hubiera miembros.
  if (NUBE && !sb) {
    $('#loginOverlay').classList.remove('hidden');
    $('#loginForm').querySelectorAll('input, button').forEach(el => el.classList.add('hidden'));
    $('#loginError').textContent = 'No se pudo conectar con la base de datos en la nube. ' +
      'Revisa tu conexión a internet y recarga la página.';
    $('#loginError').classList.remove('hidden');
    return;
  }

  if (sb) {
    // Modo nube: primero la sesión, luego los datos
    const { data: { session } } = await sb.auth.getSession();
    setSesion(session);
    sb.auth.onAuthStateChange((_evento, s) => setSesion(s));
    if (session) {
      intentarSync();      // sube lo que haya quedado pendiente
      programarSync();
    } else {
      refreshIcons();      // pantalla de inicio de sesión
    }
    return;
  }
  // Modo local (carpeta): IndexedDB como siempre
  APP_CARGADA = true;
  await cargarApp();
})();
