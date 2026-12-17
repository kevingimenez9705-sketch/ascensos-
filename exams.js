// exams.js
// Persistencia de los exámenes de ascenso cargados por local.
//
// Backend: una Google Sheet, vía el Web App de Google Apps Script
// (ver google-apps-script/Code.gs). Es la única fuente de verdad
// compartida: todos los que entran a la app, desde cualquier
// navegador/dispositivo, ven los mismos exámenes.
//
// Como respaldo, cada navegador guarda una copia local de la última
// lectura exitosa (localStorage). Si en algún momento no se puede
// contactar a la planilla (sin internet, script caído, etc.) se muestra
// esa copia en vez de dejar la pantalla vacía, y se avisa en pantalla
// que los datos pueden estar desactualizados.
//
// La clave de cada examen depende solo de marca + nombre del local (no
// de en qué zonal/regional está colgado ese local en el organigrama).
// Así, si después se mueve el local a otra zonal (ver overrides.js), los
// exámenes ya cargados lo siguen sin perderse.

const SHEET_API_URL = "https://script.google.com/macros/s/AKfycbwWQud8u_W8V3jH3WmpGOrjMwddUEME2KCnoHQytaXvUV1vlghOjAyjcfaCv5VBUtPg/exec";

// Resultados del examen online (Examenes-Emi), guardados en Supabase.
// Se muestran junto a los cargados a mano en la planilla; son de solo
// lectura (no se pueden eliminar desde acá). null = no se consultan.
const SUPABASE_URL = "https://lyvjunfgobisrfdccrnq.supabase.co";
const SUPABASE_ANON_KEY = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6Imx5dmp1bmZnb2Jpc3JmZGNjcm5xIiwicm9sZSI6ImFub24iLCJpYXQiOjE3OTAyNTc5MTYsImV4cCI6MjEwNTgzMzkxNn0.-glFu4WVy_1c2-gBgu85Q31gwPZzxZmOlKAh6W1KZ-k";

const NIVELES_ONLINE = { entrenador: "Entrenador", encargado: "Encargado", gerente: "Gerente" };
const MOTIVOS_ONLINE = {
  tiempo: "tiempo agotado",
  abandono: "cerró la página",
  salida: "cerrado por salir de la ventana",
  ausente: "no asistió",
};

const ExamStore = (function () {
  const LOCAL_BACKUP_KEY = "campusAscensos.examenes.v1";

  let exams = [];
  let loaded = false;
  let lastError = null;
  let loadPromise = null;

  function localKey(brandId, localName) {
    return `${brandId}/${slugify(localName)}`;
  }

  function withLocalKey(record) {
    return Object.assign({}, record, { localKey: localKey(record.brandId, record.localName) });
  }

  function loadBackup() {
    try {
      const raw = localStorage.getItem(LOCAL_BACKUP_KEY);
      const parsed = raw ? JSON.parse(raw) : [];
      return Array.isArray(parsed) ? parsed : [];
    } catch (e) {
      return [];
    }
  }

  function saveBackup(list) {
    try {
      localStorage.setItem(LOCAL_BACKUP_KEY, JSON.stringify(list));
    } catch (e) {
      // sin espacio/no disponible: no es grave, es solo el respaldo offline
    }
  }

  // POST con Content-Type text/plain a propósito: evita el preflight CORS
  // que Apps Script no responde. El body sigue siendo JSON; Code.gs lo
  // parsea igual.
  // Toda escritura en la planilla lleva la clave de Capacitación (Code.gs la valida).
  // silent: usa solo la clave guardada, sin pedirla (para la sincronización automática).
  async function post(action, extra, opts) {
    const send = async (clave) => {
      const res = await fetch(SHEET_API_URL, {
        method: "POST",
        headers: { "Content-Type": "text/plain;charset=utf-8" },
        body: JSON.stringify(Object.assign({ action, clave }, extra)),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      if (!data.ok) throw new Error(data.error || "la planilla devolvió un error");
      return data;
    };
    if (opts && opts.silent) {
      const guardada = claveGuardada();
      if (!guardada) throw new Error("sin clave");
      return send(guardada);
    }
    try {
      return await send(await claveCapacitacion(false));
    } catch (err) {
      if (!/clave incorrecta/i.test(err.message)) throw err;
      return send(await claveCapacitacion(true));
    }
  }

  async function fetchSheet() {
    const res = await fetch(SHEET_API_URL, { method: "GET" });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    if (!data.ok) throw new Error(data.error || "la planilla devolvió un error");
    return data.exams.map(withLocalKey);
  }

  function fechaLocal(iso) {
    return new Date(iso).toLocaleDateString("en-CA"); // AAAA-MM-DD en hora local
  }

  // Convierte un resultado del examen online al mismo formato que los de la planilla.
  function onlineToRecord(r) {
    const motivoCierre = r.motivo_cierre || (r.payload && r.payload.motivo_cierre) || "";
    const motivo = MOTIVOS_ONLINE[String(motivoCierre).split(":")[0]];
    return withLocalKey({
      id: `online-${r.id}`,
      origen: "online",
      brandId: r.marca,
      localName: r.local || "",
      nombre: r.nombre || "",
      apellido: r.apellido || "",
      puestoActual: "",
      puestoPostula: NIVELES_ONLINE[r.nivel] || r.nivel,
      fecha: fechaLocal(r.creado),
      // Citado que no rindió ningún examen ese día (lo genera Supabase a las 20 hs).
      asistio: motivoCierre !== "ausente",
      puntaje: typeof r.porcentaje === "number" ? r.porcentaje : null,
      resultado: r.condicion === "Aprobado" ? "aprobado" : "desaprobado",
      observaciones: "Examen online" + (motivo ? ` (${motivo})` : ""),
      createdAt: r.creado,
      // Datos crudos del examen online (para el panel de Capacitación).
      nivel: r.nivel,
      motivoCierre,
      detalle: r.payload && Array.isArray(r.payload.detalle) ? r.payload.detalle : null,
    });
  }

  // Clave de Capacitación para corregir/borrar exámenes online. Se pide una
  // vez y queda guardada en este navegador. La clave real vive solo en
  // Supabase (tabla capacitacion_clave), nunca en el código.
  const CLAVE_KEY = "campusAscensos.clave.v1";
  let claveMemoria = null; // por si el navegador no deja guardar en localStorage
  function claveGuardada() {
    try { return localStorage.getItem(CLAVE_KEY) || claveMemoria; } catch (e) { return claveMemoria; }
  }

  // Guarda la clave escrita en un campo de la página (sin ventana emergente).
  function guardarClave(clave) {
    claveMemoria = String(clave || "").trim() || null;
    try {
      if (claveMemoria) localStorage.setItem(CLAVE_KEY, claveMemoria);
      else localStorage.removeItem(CLAVE_KEY);
    } catch (e) { /* sin almacenamiento: queda en memoria */ }
  }

  // Pide la clave en una ventanita de la propia página. No usa prompt(): dentro de
  // un iframe o con las ventanas emergentes bloqueadas devuelve vacío al instante
  // y la acción terminaba en "se canceló" sin llegar a pedir nada.
  function pedirClave(incorrecta) {
    if (typeof HTMLDialogElement !== "function") {
      return Promise.resolve(prompt(incorrecta ? "Clave incorrecta. Ingresá la clave de Capacitación:" : "Clave de Capacitación:"));
    }
    return new Promise((resolve) => {
      const dlg = document.createElement("dialog");
      dlg.className = "edit-dialog";
      dlg.innerHTML = `
        <form method="dialog" class="exam-form clave-form">
          <h3>Clave de Capacitación</h3>
          <p class="exam-form-hint"></p>
          <div class="clave-fila">
            <label>Clave<input type="password" name="clave" autocomplete="current-password" required></label>
            <button type="submit" class="btn-primary" style="--brand-color:#263449">Entrar</button>
            <button type="button" class="btn-ghost" data-cancelar>Cancelar</button>
          </div>
        </form>`;
      dlg.querySelector(".exam-form-hint").textContent = incorrecta
        ? "La clave no es correcta. Escribila de nuevo."
        : "Queda guardada en este navegador.";
      let valor = null;
      const form = dlg.querySelector("form");
      form.addEventListener("submit", () => { valor = form.elements.clave.value; });
      dlg.querySelector("[data-cancelar]").addEventListener("click", () => dlg.close());
      dlg.addEventListener("close", () => { dlg.remove(); resolve(valor); });
      document.body.appendChild(dlg);
      dlg.showModal();
      form.elements.clave.focus();
    });
  }

  async function claveCapacitacion(incorrecta) {
    let clave = claveGuardada();
    if (!clave || incorrecta) {
      clave = String((await pedirClave(incorrecta)) || "").trim();
      if (!clave) throw new Error("se canceló");
      guardarClave(clave);
    }
    return clave;
  }

  async function rpcOnline(fn, params) {
    const res = await fetch(`${SUPABASE_URL}/rest/v1/rpc/${fn}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        apikey: SUPABASE_ANON_KEY,
        Authorization: `Bearer ${SUPABASE_ANON_KEY}`,
      },
      body: JSON.stringify(params || {}),
    });
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      throw new Error(data.message || `Supabase HTTP ${res.status}`);
    }
    return res;
  }

  // Corrige o borra con clave; si la guardada es incorrecta, la vuelve a pedir una vez.
  // Con sinVentana no abre la ventanita: si falta o es incorrecta, la página la pide en un campo.
  async function rpcConClave(fn, params, sinVentana) {
    if (sinVentana) {
      const clave = claveGuardada();
      if (!clave) throw new Error("falta la clave");
      return rpcOnline(fn, Object.assign({ p_clave: clave }, params));
    }
    try {
      return await rpcOnline(fn, Object.assign({ p_clave: await claveCapacitacion(false) }, params));
    } catch (err) {
      if (!/clave incorrecta/i.test(err.message)) throw err;
      return rpcOnline(fn, Object.assign({ p_clave: await claveCapacitacion(true) }, params));
    }
  }

  async function fetchOnline() {
    if (!SUPABASE_URL || !SUPABASE_ANON_KEY) return [];
    const res = await rpcOnline("examenes_panel");
    return (await res.json()).map(onlineToRecord);
  }

  // Trae planilla + examen online en paralelo. Si falla una sola fuente se
  // muestra lo de la otra y se marca el error (la pill ofrece reintentar).
  async function fetchAll() {
    const [sheet, online] = await Promise.allSettled([fetchSheet(), fetchOnline()]);
    if (sheet.status === "rejected" && online.status === "rejected") throw sheet.reason;
    const partialError = sheet.status === "rejected" ? sheet.reason : online.status === "rejected" ? online.reason : null;
    return {
      sheet: sheet.status === "fulfilled" ? sheet.value : null,
      online: online.status === "fulfilled" ? online.value : [],
      partialError,
    };
  }

  // Sube a la planilla los exámenes que hayan quedado guardados en este
  // navegador ANTES de conectar la planilla (o cargados mientras no había
  // conexión) y que todavía no estén ahí. Se fija por id, así que es
  // seguro llamarla en cada carga: si ya está todo subido, no hace nada.
  async function migratePending(remoteExams) {
    const local = loadBackup().filter((e) => e.origen !== "online");
    if (!local.length || !claveGuardada()) return;
    const remoteIds = new Set(remoteExams.map((e) => e.id));
    const missing = local.filter((e) => e.id && !remoteIds.has(e.id));
    for (const record of missing) {
      try {
        await post("add", { record }, { silent: true });
        remoteExams.push(withLocalKey(record));
      } catch (e) {
        // si falla uno, seguimos con los demás; se reintenta en la próxima carga
      }
    }
  }

  // Trae los exámenes de la planilla (una sola vez; llamados repetidos
  // devuelven la misma promesa ya en curso/resuelta). Hay que esperarla
  // antes de la primera renderización de la app.
  function ensureLoaded() {
    if (loadPromise) return loadPromise;
    loadPromise = (async () => {
      try {
        const { sheet, online, partialError } = await fetchAll();
        // Si la planilla no respondió, se usan los de la copia local para no perderlos de vista.
        const manual = sheet || loadBackup().filter((e) => e.origen !== "online");
        if (sheet) await migratePending(sheet);
        exams = manual.concat(online);
        loaded = true;
        lastError = partialError;
        saveBackup(exams);
      } catch (err) {
        lastError = err;
        exams = loadBackup();
        loaded = true;
      }
    })();
    return loadPromise;
  }

  // Para reintentar manualmente si la primera carga falló.
  function retry() {
    loadPromise = null;
    return ensureLoaded();
  }

  function isLoaded() {
    return loaded;
  }
  function getError() {
    return lastError;
  }

  function forLocal(brandId, localName) {
    const key = localKey(brandId, localName);
    return exams
      .filter((e) => e.localKey === key)
      .sort((a, b) => (b.fecha || "").localeCompare(a.fecha || "") || String(b.createdAt).localeCompare(String(a.createdAt)));
  }

  function forBrand(brandId) {
    return exams.filter((e) => e.brandId === brandId);
  }

  function countForLocal(brandId, localName) {
    return forLocal(brandId, localName).length;
  }

  // Estadísticas de una lista de exámenes: cantidad, aprobados, promedio
  // de puntaje, % de asistencia y % de aprobados. El % de aprobados se
  // calcula sobre quienes asistieron (a alguien que faltó no se lo puede
  // calificar), no sobre el total cargado.
  function computeStats(list) {
    const total = list.length;
    const asistieron = list.filter((e) => e.asistio);
    const aprobados = list.filter((e) => e.resultado === "aprobado").length;
    const puntajes = list.filter((e) => typeof e.puntaje === "number").map((e) => e.puntaje);
    const avgScore = puntajes.length ? puntajes.reduce((a, b) => a + b, 0) / puntajes.length : null;

    return {
      exams: total,
      approved: aprobados,
      avgScore: avgScore === null ? null : Math.round(avgScore * 10) / 10,
      attendancePct: total ? Math.round((asistieron.length / total) * 100) : null,
      approvalPct: asistieron.length ? Math.round((aprobados / asistieron.length) * 100) : null,
    };
  }

  function statsForBrand(brandId) {
    return computeStats(forBrand(brandId));
  }

  function statsForLocalNames(brandId, localNames) {
    const list = localNames.reduce((acc, name) => acc.concat(forLocal(brandId, name)), []);
    return computeStats(list);
  }

  function recent(limit) {
    return exams
      .slice()
      .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
      .slice(0, limit || 8);
  }

  async function add(record) {
    const entry = Object.assign({}, record, {
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      createdAt: new Date().toISOString(),
    });
    await post("add", { record: entry });
    exams.push(withLocalKey(entry));
    saveBackup(exams);
    return entry;
  }

  async function remove(id) {
    if (String(id).startsWith("online-")) {
      await rpcConClave("borrar_resultado", { p_id: Number(String(id).slice(7)) });
      exams = exams.filter((e) => e.id !== id);
      saveBackup(exams);
      return;
    }
    await post("remove", { id });
    exams = exams.filter((e) => e.id !== id);
    saveBackup(exams);
  }

  // Corrige un examen. changes usa el mismo formato de registro que add().
  // En los del examen online solo se guardan nombre, apellido, local,
  // nivel (puestoPostula), puntaje y resultado.
  async function update(id, changes) {
    const current = exams.find((e) => e.id === id);
    if (!current) throw new Error("no se encontró el examen");
    const next = Object.assign({}, current, changes);
    if (current.origen === "online") {
      const nivel = Object.keys(NIVELES_ONLINE).find((k) => NIVELES_ONLINE[k] === next.puestoPostula) || current.nivel;
      await rpcConClave("corregir_resultado", {
        p_id: Number(String(id).slice(7)),
        p_nombre: next.nombre,
        p_apellido: next.apellido,
        p_local: next.localName,
        p_nivel: nivel,
        p_porcentaje: next.puntaje,
        p_condicion: next.resultado === "aprobado" ? "Aprobado" : "Desaprobado",
      });
      Object.assign(next, { nivel, puestoPostula: NIVELES_ONLINE[nivel] });
    } else {
      const { localKey: _k, ...record } = next;
      await post("update", { record });
    }
    exams = exams.map((e) => (e.id === id ? withLocalKey(next) : e));
    saveBackup(exams);
    return next;
  }

  function all() {
    return exams.slice();
  }

  // Banco de preguntas con respuestas (solo con la clave de Capacitación).
  // Devuelve { marca: { nivel: [preguntas] } }.
  let banco = null;
  async function bancoPreguntas() {
    if (banco) return banco;
    const res = await rpcConClave("banco_preguntas", {});
    const lista = (await res.json()) || [];
    banco = {};
    lista.forEach((p) => {
      banco[p.marca] = banco[p.marca] || {};
      (banco[p.marca][p.nivel] = banco[p.marca][p.nivel] || []).push(p);
    });
    return banco;
  }

  function tieneClave() {
    return !!claveGuardada();
  }

  // ---------- Citaciones a examen (Supabase) ----------
  // Si a las 20 hs del día citado la persona no hizo ningún examen, Supabase
  // la marca ausente y genera un Desaprobado (motivo_cierre = "ausente").
  async function citaciones(desde, hasta) {
    const res = await rpcConClave("citaciones_listado", { p_desde: desde || null, p_hasta: hasta || null });
    return (await res.json()) || [];
  }

  // personas: [{ dni, nivel, nombre, apellido, local }]
  async function citar(marca, fecha, personas) {
    const res = await rpcConClave("citar_personas", { p_marca: marca, p_fecha: fecha, p_personas: personas });
    return res.json();
  }

  async function borrarCitacion(id) {
    await rpcConClave("borrar_citacion", { p_id: id });
  }

  // ---------- Habilitaciones manuales (Supabase) ----------
  // Permiten rendir un nivel online sin haber aprobado los anteriores
  // (p. ej. quienes rindieron en papel); en el examen figuran como eximidos.
  async function habilitaciones() {
    const res = await rpcConClave("habilitaciones_listado", {});
    return (await res.json()) || [];
  }

  // personas: [{ dni, nivel, nombre, apellido, motivo }]
  async function habilitar(marca, personas) {
    const res = await rpcConClave("habilitar_personas", { p_marca: marca, p_personas: personas });
    return res.json();
  }

  async function borrarHabilitacion(id) {
    await rpcConClave("borrar_habilitacion", { p_id: id });
  }

  // ---------- Personal por local (listado de RR.HH. en Supabase) ----------
  // [{ dni, apellido, nombre, puesto, nivel, aprobados, proximo, ultimo_nivel,
  //    ultimo_porcentaje, ultima_condicion, ultimo_fecha }]
  async function personalLocal(marca, local) {
    const res = await rpcConClave("personal_local", { p_marca: marca, p_local: local });
    return (await res.json()) || [];
  }

  // ---------- Plan de carrera (Supabase) ----------
  // Nivel de cada persona del local con su avance: [{ dni, nivel, aprobado_hasta, hechos, total, completo, citado, referente }]
  async function planLocal(marca, local) {
    const res = await rpcConClave("plan_local", { p_marca: marca, p_local: local });
    return (await res.json()) || [];
  }

  // Plan completo de una persona: { nivel, examen, sigue_plan, completo, faltan, items: [...], nombre, apellido, local }
  async function planPersona(marca, dni) {
    const res = await rpcConClave("plan_persona", { p_marca: marca, p_dni: dni });
    return res.json();
  }

  // Capacitación tilda o destilda un ítem (talleres, evaluaciones, sanciones, caja).
  async function planMarcar(marca, dni, item, ok) {
    const res = await rpcConClave("plan_marcar", { p_marca: marca, p_dni: dni, p_item: item, p_ok: !!ok });
    return res.json();
  }

  // Capacitación habilita (o quita la habilitación) para el examen de su nivel sin completar el plan.
  async function planHabilitar(marca, dni, ok) {
    const res = await rpcConClave("plan_habilitar", { p_marca: marca, p_dni: dni, p_ok: !!ok });
    return res.json();
  }

  // Quienes completaron su nivel y esperan que los citen a sala.
  async function planListos(marca) {
    const res = await rpcConClave("plan_listos", { p_marca: marca }, true);
    return (await res.json()) || [];
  }

  async function planTalleres() {
    const res = await rpcOnline("plan_talleres", {});
    return (await res.json()) || [];
  }

  // Sesiones de taller con código del día (la persona se registra con DNI + código).
  async function tallerAbrir(marca, item, sala) {
    const res = await rpcConClave("taller_abrir", { p_marca: marca, p_item: item, p_sala: sala || null }, true);
    return res.json();
  }

  async function tallerSesiones() {
    const res = await rpcConClave("taller_sesiones_recientes", {}, true);
    return (await res.json()) || [];
  }

  async function tallerAsistentes(id) {
    const res = await rpcConClave("taller_asistentes", { p_id: id }, true);
    return (await res.json()) || [];
  }

  async function tallerCerrar(id) {
    await rpcConClave("taller_cerrar", { p_id: id }, true);
  }

  return {
    ensureLoaded,
    planLocal,
    planPersona,
    planMarcar,
    planHabilitar,
    planListos,
    planTalleres,
    tallerAbrir,
    tallerSesiones,
    tallerAsistentes,
    tallerCerrar,
    update,
    all,
    bancoPreguntas,
    tieneClave,
    guardarClave,
    citaciones,
    citar,
    borrarCitacion,
    habilitaciones,
    habilitar,
    borrarHabilitacion,
    personalLocal,
    retry,
    isLoaded,
    getError,
    forLocal,
    forBrand,
    add,
    remove,
    countForLocal,
    computeStats,
    statsForBrand,
    statsForLocalNames,
    recent,
    localKey,
  };
})();
