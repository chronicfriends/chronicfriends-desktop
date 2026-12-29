try{
/* ===== Firebase Auth · cableado del login real (Fase 2B) ================
   Capa persistente (webapp/vendor/): sobrevive a los reexports de Claude
   Design. Es EL CEREBRO del auth real — 100% aditivo, no reescribe la UI.

   El login de Claude Design (build/auth.js) sigue pintando sus pantallas.
   actualizar-desde-design.sh parchea SOLO dos funciones (startSignup y
   signInPatient) para que llamen aquí; el resto del flujo de verificación lo
   controla este archivo con su PROPIO overlay "revisa tu correo" (así no hay
   que tocar el JSX del código de 6 dígitos, que queda muerto e inofensivo).

   Modelo (decidido 12 jul 2026):
   • Registro y login con Firebase Auth (email + contraseña).
   • Verificación de email por ENLACE real (Firebase manda el correo). El
     usuario lo abre, pulsa el enlace y vuelve → "He verificado mi correo".
   • Verificación ESTRICTA: no se entra hasta que el email esté verificado.
   • Espejo local (cf_creds_v1) para el namespacing por cuenta y para permitir
     iniciar sesión OFFLINE si ya te autenticaste antes en este dispositivo.
   • Sin conexión: crear cuenta / primer inicio de sesión avisan; nada rompe.
   ===================================================================== */
(function () {
  'use strict';

  /* Texto traducible con fallback (la i18n de los 16 idiomas se completa como
     sub-paso; tr() recogerá estas claves cuando existan). */
  function T(key, fallback) {
    try { if (typeof window.tr === 'function') { var s = window.tr(key); if (s && s !== key) return s; } } catch (e) {}
    return fallback;
  }
  function FB() { return window.CFFirebase; }
  function available() { return !!(window.CFFirebase && window.CFFirebase.available); }
  var logoutBusy = false;                              /* LOGOUT1: un solo cierre de sesión a la vez */
  var LOGOUT_MAX_MS = 5000;                            /* LOGOUT1: pase lo que pase, a los 5 s se sale */

  /* ---- toast flotante (independiente del árbol React del login) -------- */
  var _toastEl = null, _toastTimer = null;
  function toast(msg, kind) {
    try {
      if (!_toastEl) {
        _toastEl = document.createElement('div');
        _toastEl.setAttribute('role', 'alert');
        _toastEl.style.cssText = 'position:fixed;left:50%;top:22px;transform:translateX(-50%);z-index:100000;'
          + 'max-width:88%;padding:12px 16px;border-radius:14px;font-family:inherit;font-size:13px;font-weight:700;'
          + 'line-height:1.35;text-align:center;box-shadow:0 14px 34px -10px rgba(8,30,8,.55);opacity:0;'
          + 'transition:opacity .18s ease, transform .18s ease;pointer-events:none';
        document.body.appendChild(_toastEl);
      }
      var bad = kind === 'error';
      _toastEl.style.background = bad ? '#fcecec' : '#eaf7ea';
      _toastEl.style.color = bad ? '#a23030' : '#1f7a3a';
      _toastEl.style.border = '1px solid ' + (bad ? 'rgba(190,60,60,.28)' : 'rgba(60,160,80,.3)');
      _toastEl.textContent = msg;
      _toastEl.style.opacity = '1';
      _toastEl.style.transform = 'translateX(-50%) translateY(0)';
      if (_toastTimer) clearTimeout(_toastTimer);
      _toastTimer = setTimeout(function () { if (_toastEl) { _toastEl.style.opacity = '0'; } }, 4200);
    } catch (e) {}
  }

  function errMsg(code) {
    code = String(code || '');
    if (code.indexOf('email-already-in-use') >= 0) return T('fb_err_inuse', 'That email already has an account. Try signing in.');
    if (code.indexOf('weak-password') >= 0)        return T('fb_err_weak', 'Choose a stronger password (at least 6 characters).');
    if (code.indexOf('invalid-email') >= 0)        return T('fb_err_email', 'That email address looks invalid.');
    if (code.indexOf('network') >= 0)              return T('fb_err_net', 'You need an internet connection to do this.');
    if (code.indexOf('too-many-requests') >= 0)    return T('fb_err_many', 'Too many attempts. Please wait a moment and try again.');
    if (code.indexOf('wrong-password') >= 0 || code.indexOf('invalid-credential') >= 0 || code.indexOf('user-not-found') >= 0)
      return T('fb_err_creds', 'Incorrect email or password. Please try again.');
    return T('fb_err_generic', 'Something went wrong. Please try again.');
  }

  /* PW1 — el código de Firebase de un cambio de contraseña → uno corto que la
     pantalla sabe leer. «wrong-password» es SOLO la contraseña ACTUAL mal escrita. */
  function pwCode(r) {
    var c = String((r && r.code) || '');
    if (c.indexOf('wrong-password') >= 0 || c.indexOf('invalid-credential') >= 0 || c.indexOf('invalid-login-credentials') >= 0) return 'wrong-password';
    if (c.indexOf('weak-password') >= 0) return 'weak-password';
    if (c.indexOf('network') >= 0) return 'network';
    if (c.indexOf('too-many-requests') >= 0) return 'too-many-requests';
    if (c.indexOf('requires-recent-login') >= 0) return 'requires-recent-login';
    if (c.indexOf('no-current-user') >= 0 || c.indexOf('user-not-found') >= 0 || c.indexOf('user-token-expired') >= 0 || c.indexOf('user-disabled') >= 0) return 'no-current-user';
    return 'error';
  }
  function pwMsg(code) {
    if (code === 'wrong-password') return T('pw_err_current', 'Your current password isn’t right.');
    if (code === 'same-password') return T('pw_err_same', 'The new password has to be different from the current one.');
    if (code === 'no-password') return T('pw_err_social', 'This account signs in with Apple or Google, so it has no password.');
    if (code === 'weak-password' || code === 'network' || code === 'too-many-requests') return errMsg(code);
    return errMsg('');
  }
  var pwBusy = false;                                  /* PW1: un cambio de contraseña a la vez */

  /* ---- sesión (replica lo que hacía el auth simulado) ----------------- */
  var CF_ONB_KEY = 'cf_onboarded_v1', CF_FRESH_KEY = 'cf_fresh_v1';
  function onbDone() { try { return localStorage.getItem(CF_ONB_KEY) === '1'; } catch (e) { return false; } }

  /* C3 (auditoría del 5 nov 2026): desde SL18 (julio) cfCheckCred y cfSetCred son ASYNC
     (PBKDF2 con CFHash) y devuelven una PROMESA. Este motor las usaba como si fueran
     síncronas: «if (window.cfCheckCred(...))» con una promesa da SIEMPRE «sí», y sin red
     se entraba en la cuenta de otra persona del mismo aparato con cualquier contraseña.
     Toda comprobación local pasa ahora por checkLocal (solo vale un true de verdad;
     'needs-online', false o un error = no) y el espejo se guarda ANTES de recargar
     (saveCred), porque si no, después del arreglo nadie podría entrar sin red.
     Banco de pruebas: tools/tests/login-sin-red-harness.mjs (con su control). */
  function checkLocal(credKey, pw) {
    try {
      return Promise.resolve(window.cfCheckCred(credKey, pw))
        .then(function (ok) { return ok === true; }, function () { return false; });
    } catch (e) { return Promise.resolve(false); }
  }
  function saveCred(credKey, pw) {
    var guardado;
    try { guardado = Promise.resolve(window.cfSetCred(credKey, pw)).catch(function () {}); }
    catch (e) { guardado = Promise.resolve(); }
    /* tope de 5 s: un móvil lento no se queda nunca colgado en «entrando» */
    return Promise.race([guardado, new Promise(function (r) { setTimeout(r, 5000); })]);
  }
  function enterFresh(role, email, credKey, pw) {
    saveCred(credKey, pw).then(function () {
      window.CFAuth.login({ role: role, email: email, fresh: true });
      try { localStorage.setItem(CF_FRESH_KEY, '1'); } catch (e) {}
      try { window.CFAuth.setOnboarded(false); } catch (e) {}
      location.reload();
    });
  }
  function enterReturning(role, email, credKey, pw) {
    saveCred(credKey, pw).then(function () {
      window.CFAuth.login({ role: role, email: email });
      try { if (!onbDone()) localStorage.setItem(CF_FRESH_KEY, '1'); } catch (e) {}
      try { window.CFAuth.setOnboarded(onbDone()); } catch (e) {}
      location.reload();
    });
  }

  /* borra TODOS los datos locales de la cuenta actual (namespace cfns:<uid>:*)
     y su credencial del registro global — para el borrado real de cuenta (D2.3). */
  function wipeLocalAccount(cloudUidKnown) {
    try {
      var prefix = (window.CFNS && CFNS.prefix && CFNS.prefix()) || null;   /* 'cfns:<uid>:' */
      if (prefix) {
        var kill = [];
        for (var i = 0; i < localStorage.length; i++) { var k = localStorage.key(i); if (k && k.indexOf(prefix) === 0) kill.push(k); }
        kill.forEach(function (k) { try { localStorage.removeItem(k); } catch (e) {} });
      }
      var auth = null; try { auth = JSON.parse(localStorage.getItem('cf_auth_v1')); } catch (e) {}
      if (auth && auth.email) {                          /* cf_creds_v1 es global: quita la credencial de este email (paciente y doctor) */
        try {
          var creds = JSON.parse(localStorage.getItem('cf_creds_v1')) || {};
          var em = String(auth.email).toLowerCase().trim();
          delete creds[em]; delete creds['dr:' + em];
          localStorage.setItem('cf_creds_v1', JSON.stringify(creds));
        } catch (e) {}
      }
    } catch (e) {}
    /* M15 (auditoría del 5 nov 2026): borrar la cuenta dejaba en el aparato (a) las fotos del diario
       (piel, boca) en IndexedDB, (b) sus posts y comentarios borrados en el archivo compartido
       cf_posts_archive_v1, (c) su foto y su nombre en los espejos públicos compartidos y (d) la
       caché de Firestore del móvil. Si volvía alguien con el mismo correo, sus fotos reaparecían.
       Ahora se borra también eso. Devuelve una promesa (lo de IndexedDB y Firestore es asíncrono):
       wipeAndReload espera como mucho 4 s antes de recargar. Banco: tools/tests/borrado-local-harness.mjs */
    /* M15 bis (revisión del 5 nov 2026): tras borrar la cuenta en la nube, currentUser() ya es null,
       así que el uid de NUBE lo trae quien llama (deleteAccountFull lo apunta ANTES de borrar).
       Sin él, la entrada con ese uid se quedaba en los espejos públicos compartidos. */
    var lu = null, cu = cloudUidKnown || null;
    try { lu = (window.CFNS && CFNS.uid && CFNS.uid()) || null; } catch (e) {}
    if (!cu) { try { var fu = window.CFFirebase && CFFirebase.currentUser && CFFirebase.currentUser(); cu = (fu && fu.uid) || null; } catch (e) {} }
    try {
      var arch = JSON.parse(localStorage.getItem('cf_posts_archive_v1'));
      if (Array.isArray(arch) && lu) {
        var resto = arch.filter(function (r) { return !(r && r.author === lu); });
        if (resto.length !== arch.length) localStorage.setItem('cf_posts_archive_v1', JSON.stringify(resto));
      }
    } catch (e) {}
    ['cf_public_profiles_v1', 'cf_public_avatars_v1'].forEach(function (key) {
      try {
        var m = JSON.parse(localStorage.getItem(key));
        if (!m || typeof m !== 'object') return;
        var cambio = false;
        [lu, cu].forEach(function (id) { if (id && Object.prototype.hasOwnProperty.call(m, id)) { delete m[id]; cambio = true; } });
        if (cambio) localStorage.setItem(key, JSON.stringify(m));
      } catch (e) {}
    });
    /* A11: resuelve { cache: true } solo si la caché de Firestore se vació de verdad (ver limpiarCacheFirestore) */
    return Promise.all([borrarFotosDiario(lu), limpiarCacheFirestore()])
      .then(function (r) { return { cache: r[1] === true }; }, function () { return { cache: false }; });
  }
  function borrarFotosDiario(acct) {
    return new Promise(function (res) {
      if (!acct || !window.indexedDB) return res();
      var req;
      try { req = indexedDB.open('cf_photodiary_v1'); } catch (e) { return res(); }
      req.onupgradeneeded = function () { try { req.transaction.abort(); } catch (e) {} };   /* no existía: no se crea */
      req.onerror = function () { res(); };
      req.onblocked = function () { res(); };
      req.onsuccess = function () {
        var db = req.result;
        try {
          if (!db.objectStoreNames.contains('photos')) { db.close(); return res(); }
          var t = db.transaction('photos', 'readwrite'), st = t.objectStore('photos');
          var all = st.getAll();
          all.onsuccess = function () { (all.result || []).forEach(function (r) { if (r && r.acct === acct) st.delete(r.id); }); };
          t.oncomplete = function () { try { db.close(); } catch (e) {} res(); };
          t.onerror = t.onabort = function () { try { db.close(); } catch (e) {} res(); };
        } catch (e) { try { db.close(); } catch (e2) {} res(); }
      };
    });
  }
  /* A11 (revisión de la Política v3.7, 8 nov 2026 · auditorias/20261108-politica-v37/revision/INFORME.md) — antes se
     tragaba cualquier error de clearPersistence() y el «Yes» del cierre de sesión daba el borrado por bueno. Ahora
     contesta true SOLO si la caché de Firestore (IndexedDB) se vació de verdad:
       · terminate() + clearPersistence(), con un tope (CACHE_MS). Con otra pestaña abierta, el SDK 10.14 de ESA
         pestaña se cierra solo al ver el borrado (setDatabaseDeletedListener → terminate) y el borrado sigue; una
         pestaña congelada o colgada puede dejarlo esperando: por eso el tope;
       · si falla o no acaba a tiempo, borra a mano las bases «firestore/…» de IndexedDB (indexedDB.databases() o, sin
         ella, el nombre que usa el SDK: firestore/[DEFAULT]/<projectId>/main), con otro tope; «blocked» = no se pudo.
     Los dos topes caben en los 4 s que esperan logoutAndWipe y wipeAndReload antes de recargar. Sin Firestore en la
     página no hay caché que vaciar (true). La hoja de Claude Design ya pide cerrar antes las otras pestañas («If
     Chronic Friends is open in other tabs or windows, close them first.»). Banco: tools/tests/logout-wipe-harness.mjs §14. */
  var CACHE_MS = 2500, CACHE_IDB_MS = 1200;
  function conTope(p, ms) { return Promise.race([Promise.resolve(p), new Promise(function (r) { setTimeout(function () { r(false); }, ms); })]); }
  function borrarIdbFirestore() {
    var idb = window.indexedDB;
    if (!idb || typeof idb.deleteDatabase !== 'function') return Promise.resolve(false);
    var lista = (typeof idb.databases === 'function')
      ? Promise.resolve().then(function () { return idb.databases(); }).then(function (l) {
          return (l || []).map(function (d) { return d && d.name; }).filter(function (n) { return typeof n === 'string' && n.indexOf('firestore/') === 0; });
        }, function () { return null; })
      : Promise.resolve(null);
    return lista.then(function (nombres) {
      /* M4 (2.ª revisión): una lista vacía no prueba nada (un navegador puede no listar todas sus bases): se borra igual la
         del SDK; borrar una base que no existe cuenta como hecho */
      if (nombres === null || !nombres.length) {
        var pid = null;
        try { pid = window.firebase.app().options.projectId; } catch (e) {}
        if (!pid) return false;
        nombres = ['firestore/[DEFAULT]/' + pid + '/main'];
      }
      return Promise.all(nombres.map(function (n) {
        return new Promise(function (res) {
          var req;
          try { req = idb.deleteDatabase(n); } catch (e) { return res(false); }
          req.onsuccess = function () { res(true); };
          req.onerror = function () { res(false); };
          req.onblocked = function () { res(false); };
        });
      })).then(function (r) { return r.every(function (x) { return x === true; }); });
    }).then(null, function () { return false; });
  }
  function limpiarCacheFirestore() {
    var sdk;
    try {
      var fs = window.firebase && window.firebase.firestore && window.firebase.firestore();
      if (!fs || typeof fs.terminate !== 'function') return Promise.resolve(true);
      sdk = Promise.resolve().then(function () { return fs.terminate(); }).then(function () {
        if (typeof fs.clearPersistence !== 'function') return false;
        return Promise.resolve(fs.clearPersistence()).then(function () { return true; });
      }).then(null, function () { return false; });
    } catch (e) { sdk = Promise.resolve(false); }
    return conTope(sdk, CACHE_MS).then(function (ok) { return ok === true ? true : conTope(borrarIdbFirestore(), CACHE_IDB_MS); })
      .then(function (ok) { return ok === true; }, function () { return false; });
  }

  /* AUDIT1 §15 (8 nov 2026 · decisión 10 del fundador del 5 nov · M18) — «Yes — log out and remove my data
     from this computer». Lo pregunta la hoja de «Log out» de Claude Design SOLO en la web (en el móvil no
     sale) y lo llama CFAuthFB.logoutFull({ wipeDevice: true }), que devuelve una promesa:
       · { ok: false, reason: 'unsynced' } → queda algo de esta cuenta que la nube aún no tiene, o no se puede
         saber: NO sale, NO borra nada y NO recarga (la hoja lo dice y la persona sigue dentro);
       · { ok: false, reason: 'unsynced', signIn: true } → lo mismo, pero SIN sesión de nube: hay que volver a entrar;
       · { ok: false, reason: 'busy' }     → ya hay un cierre de sesión en marcha (ese termina solo);
       · si todo está en la nube: sale de Firebase, borra del aparato lo de esta cuenta y recarga ({ ok: true }).
     El ORDEN importa:
       0) SIN SESIÓN DE NUBE NO SE BORRA ('unsynced' en el acto). waitForPendingWrites solo ve la cola del usuario
          ACTIVO y clearPersistence (abajo) vacía la de todos: lo que esta cuenta escribió sin red antes de perder la
          sesión se tiraría sin que nadie lo sepa. Para borrar, hay que volver a entrar (revisión del 8 nov, H2);
       1) subir lo pendiente con la cuenta aún puesta (como LOGOUT1): las cajas de salud, la baja de los correos
          (CFMailPrefs) y las denuncias de la cola (cf-moderation); y DESPUÉS, esperar a Firestore, con tope;
       2) mirar que NO queda nada sin subir: CFSync.unsynced() === 0 (las cajas de salud: suben con una
          transacción, que waitForPendingWrites no ve), Firestore confirmó sus escrituras dentro del tope (lo
          demás: perfil, posts, chat…) y no quedan la baja de correos ni denuncias en sus colas locales
          (pendienteFuera). Sin Firebase o sin CFSync no se sabe → 'unsynced';
       3) salir de Firebase y COMPROBAR que ya no hay sesión de nube. Con la sesión puesta, borrar aquí una caja
          se apuntaría como «la app la borró» y la sincronización la borraría también en la NUBE. Si sigue
          dentro → 'unsynced' (todavía no se ha borrado nada);
       4) borrar lo de esta cuenta con wipeLocalAccount (el mismo de borrar la cuenta: su espacio cfns:, su
          credencial, las fotos del diario, sus restos en los espejos compartidos y la caché de Firestore),
          soltar la sesión local y recargar; la limpieza asíncrona espera como mucho 4 s, como en el borrado.
       Las OTRAS pestañas abiertas de la web se recargan solas al desaparecer cf_auth_v1 (H3, al final del fichero).
     🔴 Lo que vive SOLO en el aparato se borra para siempre con «Yes»: las fotos del diario fotográfico
     (IndexedDB), los índices de actividad (cf_activity_v1, «device only» en design/activityindex.jsx), las copias
     que perdieron un choque (cf_sync_conflicts_v1) y, de un médico, su perfil clínico (cf_doctor_v1). Es lo que
     pide la persona («remove my data from this computer»); la hoja de Claude Design lo avisa.
     Revisión independiente: auditorias/20261108-revision-audit1-logout/INFORME.md (H2-H6 aplicados aquí).
     Banco: tools/tests/logout-wipe-harness.mjs (con su control y sus mutantes). */
  var WIPE_SYNC_MS = 6000;                             /* tope para subir y confirmar antes de decidir */
  var wiping = null;                                   /* la promesa del «Yes» en marcha (dos toques = la misma) */
  /* REVISIÓN H2 y H4 (8 nov) — lo de esta cuenta que aún NO está en la nube y no es una caja de salud: la baja de
     correos pendiente (CFMailPrefs: 'p:<uid>' en cf_mail_on_v1) y las denuncias de la cola de cf-moderation
     (cf_reports_queue_v1: salen de ella solo cuando la nube contesta), con el mismo filtro que su subirCola.
     Ante un error al mirar: true (no se borra). */
  function pendienteFuera(cloudUid) {
    try {
      var m = JSON.parse(localStorage.getItem('cf_mail_on_v1') || 'null');
      if (m && typeof m === 'object' && Object.keys(m).some(function (k) { return k.indexOf('p:') === 0; })) return true;
    } catch (e) { return true; }
    try {
      var lu = (window.CFNS && CFNS.uid && CFNS.uid()) || null;
      var q = JSON.parse(localStorage.getItem('cf_reports_queue_v1') || '[]');
      if (Array.isArray(q) && q.some(function (d) {
        return d && typeof d === 'object' && d.targetType && d.targetId != null && d.targetId !== '' &&
          (!d.authorUid || d.authorUid === cloudUid || (lu && d.authorUid === lu));
      })) return true;
    } catch (e) { return true; }
    return false;
  }
  function logoutAndWipe() {
    if (wiping) return wiping;
    if (logoutBusy) return Promise.resolve({ ok: false, reason: 'busy' });
    var cloudUid = null;                               /* M15 bis: el uid de NUBE se apunta ANTES de salir */
    try { var u0 = available() && FB().currentUser(); cloudUid = (u0 && u0.uid) || null; } catch (e) {}
    /* 0) sin sesión de nube no se sabe. signIn: true (revisión S3) = lo que hace falta es VOLVER A ENTRAR, no la red; la
       hoja de hoy solo mira reason (dice «Connect to the internet…»); el próximo encargo a CD lo usará. */
    if (!cloudUid) return Promise.resolve({ ok: false, reason: 'unsynced', signIn: true });
    logoutBusy = true;
    var upTo = function (p, ms) {                      /* espera p, pero nunca más de ms */
      return Promise.race([Promise.resolve(p).catch(function () {}), new Promise(function (r) { setTimeout(r, ms); })]);
    };
    /* la baja de los correos que aún no subió (CFMailPrefs la deja pendiente sin red): que salga ya, y así
       la espera de Firestore de abajo también la cubre */
    try { window.CFMailPrefs && typeof CFMailPrefs.refresh === 'function' && CFMailPrefs.refresh(); } catch (e) {}
    /* REVISIÓN H4: y las denuncias de la cola (si no, salen a los 4 s de abrir la web) */
    var denuncias = null;
    try { denuncias = window.CFModeration && typeof CFModeration.flushQueue === 'function' && CFModeration.flushQueue(); } catch (e) {}
    var subidas = null;
    try { subidas = window.CFSync && CFSync.pushNow && CFSync.pushNow(); } catch (e) {}
    var fsOk = false;                                  /* Firestore confirmó sus escrituras dentro del tope */
    /* REVISIÓN H6: la foto de Firestore se saca DESPUÉS de subir (a los 250 ms fijos, lo que otro motor mandaba
       mientras subían las cajas —el vigilante del chat, cada 1,5 s— no lo cubría y clearPersistence lo tiraba) */
    var confirmar = Promise.all([subidas, denuncias]).then(null, function () {}).then(function () {
      return window.firebase.firestore().waitForPendingWrites().then(function () { fsOk = true; });
    });
    wiping = upTo(confirmar, WIPE_SYNC_MS).then(function () {
      var n = -1;
      try { if (available() && window.CFSync && typeof CFSync.unsynced === 'function') n = CFSync.unsynced(); } catch (e) { n = -1; }
      if (n !== 0 || !fsOk || pendienteFuera(cloudUid)) return false;   /* algo sin subir, o no se sabe: no se toca nada */
      var out = null;
      try { if (FB().currentUser()) out = FB().signOutFb(); } catch (e) { return false; }
      return upTo(out, 1500).then(function () {
        try { return !FB().currentUser(); } catch (e) { return false; }
      });
    }).then(null, function () { return false; }).then(function (fuera) {
      if (fuera !== true) { logoutBusy = false; wiping = null; return { ok: false, reason: 'unsynced' }; }
      var limpieza = null;
      try { limpieza = wipeLocalAccount(cloudUid); } catch (e) {}
      try { window.CFAuth && CFAuth.logout(); } catch (e) {}
      return upTo(limpieza, 4000).then(function (res) {
        try { location.reload(); } catch (e) {}
        /* A11: ya fuera y con el aparato limpio, la página recarga igual (no puede quedarse enseñando la cuenta);
           cache:false = la copia de Firestore de este navegador no se pudo vaciar (otra pestaña la tenía) */
        return { ok: true, cache: !!(res && res.cache === true) };
      });
    });
    return wiping;
  }

  var _pending = null;   /* {email, pw, credKey, role, mode:'fresh'|'returning', setSu} */

  /* ---- overlay "revisa tu correo" (DOM plano, reutiliza clases CSS) ---- */
  var _ov = null, _ovEmail = null, _ovBusy = false;
  function buildOverlay() {
    if (_ov) return;
    _ov = document.createElement('div');
    _ov.style.cssText = 'position:fixed;inset:0;z-index:99990;display:none;align-items:center;justify-content:center;'
      + 'background:rgba(15,35,15,.62);backdrop-filter:blur(4px);-webkit-backdrop-filter:blur(4px);padding:22px;font-family:inherit';
    var card = document.createElement('div');
    card.style.cssText = 'background:var(--card,#fff);border-radius:24px;padding:26px 22px 22px;max-width:340px;width:100%;'
      + 'text-align:center;box-shadow:0 24px 60px -18px rgba(5,20,5,.6)';
    card.innerHTML =
      '<div style="width:60px;height:60px;border-radius:20px;margin:2px auto 14px;display:flex;align-items:center;justify-content:center;'
      + 'color:#fff;background:radial-gradient(120% 120% at 30% 25%,#7bd853,#3f8a3f);box-shadow:0 12px 24px -8px rgba(58,140,45,.5)">'
      + '<svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">'
      + '<rect x="2" y="4" width="20" height="16" rx="3"/><path d="M2 7l10 6 10-6"/></svg></div>'
      + '<div data-cf="title" style="font-size:18px;font-weight:800;color:var(--ink,#14321a)"></div>'
      + '<div data-cf="body" style="font-size:12.5px;font-weight:600;color:var(--muted,#5a6b58);margin-top:6px;line-height:1.5;padding:0 4px"></div>'
      + '<div data-cf="email" style="font-size:13px;font-weight:800;color:var(--ink,#14321a);margin-top:4px;word-break:break-all"></div>'
      + '<button data-cf="confirm" class="btn3d pill" style="width:100%;margin-top:18px;padding:15px;font-size:15.5px;font-weight:700"></button>'
      + '<div style="display:flex;align-items:center;justify-content:center;gap:14px;margin-top:13px">'
      + '<button data-cf="resend" style="background:none;border:none;cursor:pointer;font-family:inherit;font-size:12.5px;font-weight:700;color:var(--green-600,#2a8c43)"></button>'
      + '<span style="width:1px;height:13px;background:rgba(120,140,115,.3)"></span>'
      + '<button data-cf="cancel" style="background:none;border:none;cursor:pointer;font-family:inherit;font-size:12.5px;font-weight:700;color:var(--muted-2,#8a988a)"></button></div>';
    _ov.appendChild(card);
    document.body.appendChild(_ov);
    card.querySelector('[data-cf="confirm"]').addEventListener('click', _onConfirm);
    card.querySelector('[data-cf="resend"]').addEventListener('click', _onResend);
    card.querySelector('[data-cf="cancel"]').addEventListener('click', _onCancel);
  }
  function ovText() {
    var c = _ov.firstChild;
    c.querySelector('[data-cf="title"]').textContent = T('fb_ov_title', 'Check your inbox');
    c.querySelector('[data-cf="body"]').textContent = T('fb_ov_body', 'We sent a verification link to');
    c.querySelector('[data-cf="email"]').textContent = _ovEmail || '';
    c.querySelector('[data-cf="confirm"]').textContent = T('fb_ov_confirm', "I've verified my email");
    c.querySelector('[data-cf="resend"]').textContent = T('fb_ov_resend', 'Resend email');
    c.querySelector('[data-cf="cancel"]').textContent = T('fb_ov_cancel', 'Use another email');
  }
  function showOverlay(email) { buildOverlay(); _ovEmail = email; ovText(); _ov.style.display = 'flex'; _ovDesde = Date.now(); _vigilar(); }
  function hideOverlay() { if (_ov) _ov.style.display = 'none'; }
  function _ovVisible() { return !!(_ov && _ov.style.display !== 'none'); }

  function _entrar() {
    var p = _pending || {};
    hideOverlay();
    if (p.mode === 'returning') enterReturning(p.role, p.email, p.credKey, p.pw);
    else enterFresh(p.role, p.email, p.credKey, p.pw);
  }

  function _onConfirm() {
    if (_ovBusy || !available()) { if (!available()) toast(errMsg('network'), 'error'); return; }
    _ovBusy = true;
    FB().isVerified().then(function (yes) {
      _ovBusy = false;
      if (!yes) { toast(T('fb_not_verified_yet', "We can't see the verification yet. Open the email and tap the link."), 'error'); return; }
      _entrar();
    }).catch(function () { _ovBusy = false; toast(errMsg('network'), 'error'); });
  }

  /* VER1 (2 oct 2026) — LA APP SE ENTERA SOLA de que ya verificaste.
     Hasta hoy, tras pulsar el enlace del correo había que volver y tocar «He verificado mi
     correo». Ahora el «Continuar» del correo abre la app (www.chronicfriends.org/open/verificado,
     functions/index.js) y, con esta ventana abierta, se comprueba sola: al volver a la app y,
     por si el móvil no avisa de la vuelta, cada 5 s durante 10 minutos. En silencio — si aún no
     está verificado no sale ningún aviso; el botón sigue ahí para quien lo prefiera. */
  var _ovDesde = 0, _vigia = null;
  var VIGIA_MS = 5000, VIGIA_MAX_MS = 10 * 60 * 1000;
  function _autoCheck() {
    if (!_ovVisible() || _ovBusy || !available()) return;
    _ovBusy = true;
    FB().isVerified().then(function (yes) {
      _ovBusy = false;
      if (yes && _ovVisible()) _entrar();
    }).catch(function () { _ovBusy = false; });
  }
  function _vigilar() {
    if (_vigia) return;
    _vigia = setInterval(function () {
      if (!_ovVisible() || Date.now() - _ovDesde > VIGIA_MAX_MS) { clearInterval(_vigia); _vigia = null; return; }
      if (document.visibilityState === 'visible') _autoCheck();
    }, VIGIA_MS);
  }
  try { document.addEventListener('visibilitychange', function () { if (document.visibilityState === 'visible') _autoCheck(); }); } catch (e) {}
  try { window.addEventListener('focus', _autoCheck); } catch (e) {}
  function _onResend() {
    if (!available()) { toast(errMsg('network'), 'error'); return; }
    FB().sendVerification().then(function (r) { toast(r.ok ? T('fb_resent', 'Verification email re-sent.') : errMsg(r.code), r.ok ? 'ok' : 'error'); });
  }
  function _onCancel() {
    hideOverlay();
    try { FB() && FB().signOutFb(); } catch (e) {}   /* deja limpio: registro/verificación a medias no queda con sesión */
    var setSu = _pending && _pending.setSu;
    _pending = null;
    if (setSu) setSu('form');
  }

  /* ---- DEL3 (2 nov 2026) — HOJA PROPIA para la contraseña al borrar la cuenta ----------
     Antes era window.prompt, el único de la app. En el móvil lo dibuja react-native-webview
     SIN campo oculto (RNCWebViewImpl.m:1250: las letras a la vista) y con solo Aceptar/Cancelar:
     quien no recordaba la contraseña no tenía salida (el fundador en el iPhone, 31 oct, Historial
     CF [3991]; Apple 5.1.1(v) y RGPD art. 17). Ahora: campo OCULTO con el ojo de ver/ocultar, el
     error se queda en la hoja para volver a probar, y «¿Olvidaste la contraseña?» manda el correo
     de Firebase para crear una nueva; la hoja sigue abierta para escribirla al volver.
     Mismas clases que el login (.fld .pw-wrap .pw-toggle) y mismo marco que «Revisa tu correo».
     o = { email, submit(pw) → Promise<{ok:true} | {ok:false, msg}>, forgot() → Promise<igual>,
           onDone(), onCancel() }. Un «Cancelar» a mitad de camino gana: lo que llegue después se ignora. */
  var EYE = '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M1 12s4-7 11-7 11 7 11 7-4 7-11 7-11-7-11-7z"/><circle cx="12" cy="12" r="3"/></svg>';
  var EYE_OFF = EYE.replace('</svg>', '<path d="M4 4l16 16"/></svg>');
  var RESEND_MS = 30000;                               /* un correo de «contraseña nueva» cada 30 s como mucho */
  var _ps = null, _psCtl = null;
  function _psBuild() {
    if (_ps) return;
    _ps = document.createElement('div');
    _ps.setAttribute('data-cf', 'del-pw');
    _ps.style.cssText = 'position:fixed;inset:0;z-index:99990;display:none;align-items:center;justify-content:center;'
      + 'background:rgba(15,35,15,.62);backdrop-filter:blur(4px);-webkit-backdrop-filter:blur(4px);padding:22px;font-family:inherit';
    var card = document.createElement('div');
    card.setAttribute('role', 'dialog');
    card.setAttribute('aria-modal', 'true');
    card.style.cssText = 'background:var(--card,#fff);border-radius:24px;padding:26px 22px 22px;max-width:340px;width:100%;'
      + 'text-align:center;box-shadow:0 24px 60px -18px rgba(5,20,5,.6);max-height:100%;overflow-y:auto';
    var link = 'background:none;border:none;cursor:pointer;font-family:inherit;font-size:12.5px;font-weight:700;padding:4px 0;';
    card.innerHTML =
      '<div style="width:60px;height:60px;border-radius:20px;margin:2px auto 14px;display:flex;align-items:center;justify-content:center;'
      + 'color:#fff;background:radial-gradient(120% 120% at 30% 25%,#e8707a,#bf3f4c);box-shadow:0 12px 24px -8px rgba(150,40,50,.5)">'
      + '<svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">'
      + '<rect x="4" y="11" width="16" height="10" rx="2.5"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/></svg></div>'
      + '<div data-cf="title" style="font-size:18px;font-weight:800;color:var(--ink,#14321a)"></div>'
      + '<div data-cf="body" style="font-size:12.5px;font-weight:600;color:var(--muted,#5a6b58);margin-top:6px;line-height:1.5;padding:0 4px"></div>'
      + '<div data-cf="email" style="font-size:13px;font-weight:800;color:var(--ink,#14321a);margin-top:4px;word-break:break-all"></div>'
      + '<form data-cf="form" novalidate style="margin:16px 0 0;text-align:start">'
      + '<div class="fld" style="margin:0"><div class="pw-wrap">'
      + '<input data-cf="pw" type="password" autocomplete="current-password" autocapitalize="off" autocorrect="off" spellcheck="false" placeholder="••••••••" style="font-size:16.5px">'
      + '<button data-cf="eye" type="button" class="pw-toggle" aria-pressed="false"></button>'
      + '</div></div>'
      + '<div data-cf="err" role="alert" style="display:none;margin-top:10px;padding:10px 12px;border-radius:12px;background:#fcecec;'
      + 'border:1px solid rgba(190,60,60,.28);color:#a23030;font-size:12px;font-weight:700;line-height:1.4;text-align:center"></div>'
      + '<div data-cf="sent" role="status" style="display:none;margin-top:10px;padding:10px 12px;border-radius:12px;background:#eaf7ea;'
      + 'border:1px solid rgba(60,160,80,.3);color:#1f7a3a;font-size:12px;font-weight:700;line-height:1.45;text-align:center"></div>'
      + '<div style="text-align:center;margin-top:8px"><button data-cf="forgot" type="button" style="' + link + 'font-size:13px;color:var(--green-600,#2a8c43)"></button></div>'
      + '<button data-cf="go" type="submit" class="btn3d pill" style="width:100%;margin-top:10px;padding:15px;font-size:15.5px;font-weight:700;'
      + 'background:linear-gradient(180deg,#e8707a,#bf3f4c);box-shadow:0 8px 16px rgba(150,40,50,.4),inset 0 2px 2px rgba(255,255,255,.4)"></button>'
      + '</form>'
      + '<div style="text-align:center;margin-top:10px"><button data-cf="cancel" type="button" style="' + link + 'color:var(--muted-2,#8a988a)"></button></div>';
    _ps.appendChild(card);
    document.body.appendChild(_ps);
    var on = function (k, ev, fn) { card.querySelector('[data-cf="' + k + '"]').addEventListener(ev, function (e) { if (_psCtl) _psCtl[fn](e); }); };
    on('form', 'submit', 'submit');
    on('eye', 'click', 'eye');
    on('eye', 'mousedown', 'keepFocus');
    on('forgot', 'click', 'forgot');
    on('cancel', 'click', 'cancel');
    _ps.addEventListener('keydown', function (e) { if (e.key === 'Escape' && _psCtl) _psCtl.cancel(); });
  }
  function askPassword(o) {
    _psBuild();
    var c = _ps.firstChild, q = function (k) { return c.querySelector('[data-cf="' + k + '"]'); };
    var pw = q('pw'), eye = q('eye'), err = q('err'), sent = q('sent'), go = q('go'), forgot = q('forgot');
    var busy = false, gone = false, sentAt = 0;
    var say = function (el, msg) { el.textContent = msg || ''; el.style.display = msg ? 'block' : 'none'; };
    var setBusy = function (b) { busy = b; go.disabled = b; pw.disabled = b; go.style.opacity = b ? '.6' : '1'; };
    var setEye = function () {
      var vis = pw.type === 'text';
      eye.innerHTML = vis ? EYE_OFF : EYE;
      eye.className = 'pw-toggle' + (vis ? ' on' : '');
      eye.setAttribute('aria-pressed', vis ? 'true' : 'false');
      eye.setAttribute('aria-label', vis ? T('fb_pw_hide', 'Hide password') : T('fb_pw_show', 'Show password'));
    };
    var close = function () { gone = true; _psCtl = null; pw.value = ''; pw.type = 'password'; _ps.style.display = 'none'; };
    q('title').textContent = T('fb_del_pw_title', 'Confirm it’s you');
    q('body').textContent = T('fb_del_reauth', 'Confirm your password to permanently delete your account:');
    q('email').textContent = o.email || '';
    go.textContent = T('fb_del_pw_go', 'Delete my account');
    forgot.textContent = T('fb_del_pw_forgot', 'Forgot password?');
    q('cancel').textContent = T('fb_del_pw_cancel', 'Cancel');
    pw.value = ''; pw.type = 'password';
    setEye(); setBusy(false); say(err, ''); say(sent, '');
    _psCtl = {
      keepFocus: function (e) { e.preventDefault(); },
      eye: function () { pw.type = pw.type === 'text' ? 'password' : 'text'; setEye(); try { pw.focus(); } catch (e) {} },
      submit: function (e) {
        if (e) e.preventDefault();
        if (busy) return;
        var v = pw.value;
        if (!v) { try { pw.focus(); } catch (x) {} return; }
        setBusy(true); say(err, '');
        Promise.resolve().then(function () { return o.submit(v); }).then(function (r) {
          if (gone) return;
          if (r && r.ok) { close(); o.onDone(); return; }
          setBusy(false); say(err, (r && r.msg) || errMsg('')); try { pw.focus(); } catch (x) {}
        }, function () { if (!gone) { setBusy(false); say(err, errMsg('')); } });
      },
      forgot: function () {
        if (busy) return;
        say(err, '');
        if (Date.now() - sentAt < RESEND_MS) { say(sent, T('fb_del_pw_sent', 'We’ve sent you an email to create a new password. Create it, come back here and type the new one.')); return; }
        sentAt = Date.now();
        Promise.resolve().then(function () { return o.forgot(); }).then(function (r) {
          if (gone) return;
          if (r && r.ok) {
            say(sent, T('fb_del_pw_sent', 'We’ve sent you an email to create a new password. Create it, come back here and type the new one.'));
            forgot.textContent = T('fb_ov_resend', 'Resend email');
          } else { sentAt = 0; say(sent, ''); say(err, (r && r.msg) || errMsg('')); }
        }, function () { if (!gone) { sentAt = 0; say(err, errMsg('')); } });
      },
      cancel: function () { if (gone) return; close(); o.onCancel(); }
    };
    _ps.style.display = 'flex';
    try { pw.focus(); } catch (e) {}
  }

  var CFAuthFB = {
    available: available,

    /* ---- RECUPERACIÓN (SL13): envía el email real de reset de Firebase.
       Fire-and-forget a propósito: la UI dice «enviado» siempre que el email
       tenga formato válido, para no revelar si la cuenta existe. ---- */
    resetPassword: function (email) {
      if (!available()) return false;
      try { FB().sendPasswordReset(email); } catch (e) {}
      return true;
    },

    /* ---- PW1 (22 oct 2026, Historial CF [3473]): ¿la cuenta tiene contraseña?
       true / false según los proveedores de Firebase; null si no hay sesión o no
       se sabe. Una cuenta que solo entra con Apple o Google da false: la pantalla
       no le ofrece «Cambiar contraseña». ---- */
    hasPassword: function () {
      try {
        var u = available() && FB().currentUser();
        if (!u) return null;
        return (u.providerData || []).some(function (p) { return !!(p && p.providerId === 'password'); });
      } catch (e) { return null; }
    },

    /* ---- PW1: CAMBIAR LA CONTRASEÑA DE VERDAD. Hasta hoy la pantalla de Ajustes
       solo guardaba la nueva en el espejo local (cfSetCred): Firebase seguía con la
       vieja y, en otro móvil o al reinstalar, la nueva NO servía. Aquí se cambia en
       Firebase: reautenticar con la ACTUAL → updatePassword(nueva), en ese orden.
       SIEMPRE resuelve {ok:true} | {ok:false, code, message}; nunca rechaza.
       code: wrong-password (la actual) · weak-password · same-password ·
       no-password (cuenta solo de Apple/Google) · network · too-many-requests ·
       no-current-user · busy · error. NO toca el espejo local: lo pone al día la
       pantalla tras ok:true. ---- */
    changePassword: function (o) {
      var cur = String((o && o.current) || ''), next = String((o && o.next) || '');
      var no = function (code) { return Promise.resolve({ ok: false, code: code, message: pwMsg(code) }); };
      if (pwBusy) return no('busy');
      if (!available()) return no('network');
      var u = null;
      try { u = FB().currentUser(); } catch (e) { u = null; }
      if (!u || !u.email) return no('no-current-user');
      if (this.hasPassword() === false) return no('no-password');
      if (!cur) return no('wrong-password');
      if (next.length < 6) return no('weak-password');
      if (next === cur) return no('same-password');
      pwBusy = true;
      var end = function (r) { pwBusy = false; return r; };
      var bad = function (r) { var c = pwCode(r); return { ok: false, code: c, message: pwMsg(c) }; };
      /* PW1 bajo DEL2 (26 oct 2026, Historial CF [3718] [3726]): en el iPhone, al volver de segundo plano, el
         WKWebView pierde IndexedDB y el SDK falla al GUARDAR la sesión DESPUÉS de que el servidor ya hizo su
         parte (medido con el emulador: auditorias/login1-borrado-google-20261026/arnes-emulador/experimento-pw1.mjs).
         Un fallo SIN código «auth/…» es ese almacén, no Firebase diciendo que no. */
      var esMovil = function (r) {
        var c = String((r && r.code) || '');
        return !!r && !r.ok && c.indexOf('auth/') !== 0 && c !== 'no-current-user' && c !== 'sdk-missing';
      };
      /* la sesión nueva del SDK (en memoria) al espejo de SEC22: si el móvil reinicia, su rescate la recupera
         (la de IndexedDB se queda vieja, y el servidor la invalida al cambiar la contraseña) */
      var espejo = function () {
        try {
          var g = window.CFSessionGuard, uu = FB().currentUser();
          if (g && g.mirrorKey && uu && typeof uu.toJSON === 'function') localStorage.setItem(g.mirrorKey, JSON.stringify(uu.toJSON()));
        } catch (e) {}
      };
      var cambiar = function () {
        return Promise.resolve(FB().updatePassword(next)).then(function (r2) {
          if (r2 && r2.ok) return { ok: true };
          if (!esMovil(r2) || typeof FB().checkPassword !== 'function') return bad(r2);
          /* ¿la cambió el servidor antes de que fallara el almacén? Se mira entrando con la NUEVA por REST */
          return Promise.resolve(FB().checkPassword(u.email, next)).then(function (c) {
            if (!(c && c.ok)) return bad(r2);
            espejo();
            return { ok: true };
          });
        });
      };
      return Promise.resolve().then(function () { return FB().reauthenticate(cur); })
        .then(function (r) {
          if (r && r.ok) return cambiar();
          if (esMovil(r)) return cambiar();             /* Firebase aceptó la actual: el fallo llegó después, al guardar */
          return bad(r);
        })
        .catch(bad)
        .then(end);
    },

    /* ---- REGISTRO: crea la cuenta, manda el enlace y abre el overlay --- */
    signUp: function (ctx) {
      if (!available()) { ctx.setSu && ctx.setSu('form'); toast(errMsg('network'), 'error'); return; }
      var email = ctx.email, pw = ctx.pw;
      FB().register(email, pw).then(function (r) {
        if (r.ok) {
          _pending = { email: email, pw: pw, credKey: ctx.credKey, role: ctx.role, mode: 'fresh', setSu: ctx.setSu };
          return FB().sendVerification().then(function () { showOverlay(email); });
        }
        if (String(r.code || '').indexOf('email-already-in-use') >= 0) {
          /* ya existe: intenta iniciar sesión; si va y está verificado, entra;
             si va pero sin verificar, reenvía el enlace y abre el overlay. */
          return FB().signIn(email, pw).then(function (s) {
            if (s.ok && s.verified) { toast(T('fb_already_verified', 'You already have a verified account — signing you in.'), 'ok'); enterReturning(ctx.role, email, ctx.credKey, pw); return; }
            if (s.ok) { _pending = { email: email, pw: pw, credKey: ctx.credKey, role: ctx.role, mode: 'returning', setSu: ctx.setSu }; return FB().sendVerification().then(function () { showOverlay(email); }); }
            ctx.setSu && ctx.setSu('form'); toast(errMsg('email-already-in-use'), 'error');
          });
        }
        ctx.setSu && ctx.setSu('form'); toast(errMsg(r.code), 'error');
      }).catch(function (e) { ctx.setSu && ctx.setSu('form'); toast(errMsg(e && e.code), 'error'); });
    },

    /* ---- INICIO DE SESIÓN --------------------------------------------- */
    signIn: function (ctx) {
      var email = ctx.email, pw = ctx.pw, role = ctx.role, credKey = ctx.credKey;

      /* Reconocimiento entre roles (LOCAL, intacto del diseño): email de
         paciente que en este dispositivo pertenece a un doctor → entra doctor. */
      var crossDoc = false;
      try { crossDoc = !ctx.isDoc && !window.cfHasCred(email) && window.cfHasCred('dr:' + email); } catch (e) {}
      if (crossDoc) {
        checkLocal('dr:' + email, pw).then(function (ok) {
          if (!ok) { ctx.setSignInErr(true); return; }
          ctx.setSignInErr(false); ctx.setNoAccount(false);
          enterReturning('doctor', email, 'dr:' + email, pw);
        });
        return;
      }

      if (!available()) {
        /* Sin red: solo si ya te autenticaste antes en este dispositivo Y la contraseña es la buena. */
        checkLocal(credKey, pw).then(function (ok) {
          if (ok) { ctx.setSignInErr(false); ctx.setNoAccount(false); enterReturning(role, email, credKey, pw); return; }
          ctx.setSignInErr(false); ctx.setNoAccount(false); toast(errMsg('network'), 'error');
        });
        return;
      }

      FB().signIn(email, pw).then(function (r) {
        if (r.ok && r.verified) { ctx.setSignInErr(false); ctx.setNoAccount(false); enterReturning(role, email, credKey, pw); return; }
        if (r.ok && !r.verified) {
          /* Estricto: cuenta correcta pero sin verificar → overlay + reenvío. */
          ctx.setSignInErr(false); ctx.setNoAccount(false);
          _pending = { email: email, pw: pw, credKey: credKey, role: role, mode: 'returning', setSu: ctx.setSu };
          FB().sendVerification().then(function () { showOverlay(email); });
          return;
        }
        if (String(r.code || '').indexOf('network') >= 0) {
          return checkLocal(credKey, pw).then(function (ok) {
            if (ok) { enterReturning(role, email, credKey, pw); return; }
            toast(errMsg('network'), 'error');
          });
        }
        ctx.setSignInErr(true);   /* Firebase v10 no distingue no-existe de pw-mal → mensaje único */
      }).catch(function () { ctx.setSignInErr(true); });
    },

    /* Borrado REAL de cuenta (RoadMap D2.3 — Apple lo exige): borra el usuario
       de Firebase Y todos los datos locales de la cuenta, luego cierra sesión.
       Si Firebase pide reautenticación reciente (auth/requires-recent-login),
       pedimos la contraseña, reautenticamos y REINTENTAMOS el borrado en la nube,
       para no dejar una cuenta "fantasma" en Firebase. Si el usuario cancela o
       la contraseña falla, NO borramos nada (la cuenta queda intacta) y avisamos. */
    deleteAccountFull: function (opts) {
      /* DEL2 (26 oct 2026): {social:true} = viene de cf-social-auth, ya confirmado con Apple o Google;
         esa cuenta no tiene contraseña que pedir si Firebase volviera a exigir un inicio reciente. */
      var social = !!(opts && opts.social);
      var done = false;
      /* M15 bis: el uid de NUBE se apunta mientras la sesión existe (aquí y en purgeCloudFootprint,
         que corre justo antes de cada deleteAccount); después del borrado Firebase ya no lo da. */
      var cloudUid = null;
      try { var u0 = FB().currentUser(); cloudUid = (u0 && u0.uid) || null; } catch (e) {}
      var wipeAndReload = function () {                /* solo tras confirmar el borrado en la nube (o sin Firebase) */
        if (done) return; done = true;                /* idempotente: nunca borra/recarga dos veces */
        var limpieza = null;
        try { limpieza = wipeLocalAccount(cloudUid); } catch (e) {}
        try { window.CFAuth && CFAuth.logout(); } catch (e) {}
        /* M15: espera a que acaben las fotos del diario y la caché (como mucho 4 s) */
        Promise.race([Promise.resolve(limpieza), new Promise(function (r) { setTimeout(r, 4000); })])
          .then(function () { location.reload(); }, function () { location.reload(); });
      };
      /* DEL2: el aviso lleva una referencia corta del paso que falló (p. ej. «(ref delete-unknown)»):
         la consola del WKWebView no llega a la Pi y sin ella el fallo del 26 oct no se podía leer. */
      /* DEL3 (2 nov 2026): cada final SIN borrado avisa a la pantalla con un evento, para que la tarjeta de
         Ajustes («Deleting your account and signing you out…») vuelva a su estado normal en vez de quedarse
         ahí: 'cf-delete-cancelled' (la persona lo canceló) y 'cf-delete-failed' (detail.ref = el paso que falló). */
      var failMsg = function (ref) {
        toast(T('fb_del_err', 'We could not delete your account. Please try again.') + (ref ? ' (ref ' + ref + ')' : ''), 'error');
        try { window.dispatchEvent(new CustomEvent('cf-delete-failed', { detail: { ref: ref || '' } })); } catch (e) {}
      };
      var refDe = function (r) { return String((r && r.code) || 'x').replace(/^auth\//, '').slice(0, 40); };

      /* Art. 17 · derecho de supresión (3 sep 2026). ANTES de borrar el usuario
         de Firebase Auth hay que borrar lo que publicó a otros y lo que solo él
         tiene permiso de borrar: en cuanto desaparece de Auth, ya nadie puede
         tocar esos documentos y quedan huérfanos PARA SIEMPRE — con su edad y
         sus años de enfermedad dentro (users/{uid}/public/profile). La Política
         v3.1 §6 promete que al cerrar la cuenta se borran: aquí se cumple.
           · users/{uid}/public/profile   ← los 4 campos del interruptor + nombre/avatar
           · directory/{uid}              ← «Let others find me» (nombre, avatar, rol, lastSeen)
           · steps_board/{uid}            ← la fila del torneo de pasos
           · users/{uid}/private/settings ← findable
           · users/{uid}/private/push     ← tokens de notificación (CHAT7)
         Es lo mejor posible DESDE EL CLIENTE: si un borrado falla se sigue con
         la cuenta (Apple exige que borrar la cuenta siempre sea posible) y se
         deja rastro en consola; el resto (health/*, posts, chats) lo cubre la
         Cloud Function onDelete del RoadMap. Idempotente: borrar un documento
         que no existe no es error, así que reintentar tras la reautenticación
         es seguro. NO exige login reciente (eso solo lo pide u.delete()). */
      var purgeCloudFootprint = function () {
        var u = null; try { u = FB().currentUser(); } catch (e) {}
        var me = u && u.uid; var st = window.CFStore;
        if (me) cloudUid = me;                         /* M15 bis: también tras volver a entrar (askAndDelete) */
        if (!me || !st || typeof st.del !== 'function') return Promise.resolve({ ok: false, code: 'unavailable', failed: [] });
        var paths = [
          'users/' + me + '/public/profile',
          'directory/' + me,
          'steps_board/' + me,
          'users/' + me + '/private/settings',
          'users/' + me + '/private/push'
        ];
        var failed = [];
        return Promise.all(paths.map(function (p) {
          var one;
          try { one = st.del(p); } catch (e) { one = Promise.resolve({ ok: false }); }
          return Promise.resolve(one).then(
            function (r) { if (!(r && r.ok)) failed.push(p); return r; },
            function () { failed.push(p); return { ok: false }; }
          );
        })).then(function () {
          if (failed.length) { try { console.warn('[cf-delete] art.17: cloud footprint NOT fully removed:', failed.join(', ')); } catch (e) {} }
          return { ok: !failed.length, failed: failed };
        });
      };

      /* Firebase exigió login reciente → pedir la contraseña (DEL3: en la hoja propia), confirmar y
         reintentar. Si la sesión de nube ya no está —crear una contraseña nueva la invalida en todos los
         móviles—, se entra de cero con el correo de la cuenta y esa contraseña: es la misma cuenta. */
      var badPw = function (code) {
        var c = String(code || '');
        if (/wrong-password|invalid-credential|invalid-login-credentials|user-not-found|user-mismatch|invalid-password/.test(c))
          return T('fb_del_badpw', 'Wrong password — your account was not deleted.');
        return errMsg(c);                              /* sin red, demasiados intentos… con sus palabras de siempre */
      };
      var askAndDelete = function (email) {
        askPassword({
          email: email,
          submit: function (pw) {
            var enter = function () {
              return Promise.resolve(FB().signIn(email, pw)).then(function (s) {
                if (s && s.ok) return { ok: true };
                return { ok: false, msg: badPw(s && s.code) };
              });
            };
            if (!FB().currentUser()) return enter();
            return Promise.resolve(FB().reauthenticate(pw)).then(function (r) {
              if (r && r.ok) return { ok: true };
              var c = String((r && r.code) || '');
              if (c === 'no-current-user' || c.indexOf('user-token-expired') >= 0) return enter();
              /* DEL2: un código «auth/…» es Firebase diciendo que no (contraseña mal…) → no se borra. Sin él,
                 lo que falló fue el almacén del móvil DESPUÉS de que Firebase aceptara la contraseña: la sesión
                 en memoria ya es reciente y se sigue (si no lo fuera, el borrado lo dirá con su propio código). */
              if (c.indexOf('auth/') === 0) return { ok: false, msg: badPw(c) };
              return { ok: true };
            });
          },
          forgot: function () {
            return Promise.resolve(FB().sendPasswordReset(email)).then(function (r) {
              return (r && r.ok) ? { ok: true } : { ok: false, msg: errMsg(r && r.code) };
            });
          },
          onDone: function () {
            purgeCloudFootprint().then(function () { return FB().deleteAccount(); }).then(function (r2) {
              if (r2 && r2.ok) { wipeAndReload(); } else { failMsg('delete-' + refDe(r2)); }
            }).catch(function () { failMsg('js'); });
          },
          onCancel: function () {                      /* cancelado: no borra nada */
            toast(T('fb_del_cancel', 'Account deletion cancelled.'));
            try { window.dispatchEvent(new Event('cf-delete-cancelled')); } catch (e) {}
          }
        });
      };
      /* el correo de la cuenta: el de Firebase y, sin sesión de nube, el de la sesión de la app */
      var accountEmail = function () {
        var em = null;
        try { var u = FB().currentUser(); em = u && u.email; } catch (e) {}
        if (!em) { try { var a = JSON.parse(localStorage.getItem('cf_auth_v1')); em = a && a.email; } catch (e) {} }
        return em ? String(em).trim() : null;
      };

      try {
        if (available() && FB().currentUser()) {
          purgeCloudFootprint().then(function () { return FB().deleteAccount(); }).then(function (r) {
            if (r && r.ok) { wipeAndReload(); return; }
            if (r && String(r.code).indexOf('requires-recent-login') >= 0) {
              if (social) { failMsg('reauth-social'); return; }   /* DEL2: Apple/Google no tienen contraseña que pedir */
              var em = accountEmail();
              if (em) { askAndDelete(em); return; }
            }
            failMsg('delete-' + refDe(r));             /* otro error (red/servidor): NO borres local, deja reintentar */
          }).catch(function () { failMsg('js'); });
          return;
        }
        /* DEL3: Firebase está pero la sesión de nube se perdió (p. ej. tras crear una contraseña nueva) y en la
           app sí hay una cuenta → hasta hoy se borraba SOLO el móvil y la cuenta seguía en la nube con sus datos.
           Ahora se pide la contraseña para entrar y borrarla de verdad. */
        if (available()) {
          var local = accountEmail();
          if (local) { askAndDelete(local); return; }
        }
      } catch (e) {}
      wipeAndReload();                                 /* sin Firebase (offline / cuenta solo local): borra local */
    },

    /* LOGOUT1 (21 oct 2026) — «Tanca la sessió» DE VERDAD: cierra también la
       sesión de Firebase. Antes solo se borraba cf_auth_v1 y se recargaba; el
       SDK restauraba al usuario al arrancar y, con la pantalla de entrar
       delante, la sincronización de salud seguía con su cuenta (bajando sus
       datos al espacio 'anon' del móvil) y RevenueCat seguía con su uid. Lo
       destapó la prueba 5 de LOGIN1 en el iPhone (Historial CF [3401]).
       El ORDEN importa:
         1) subir lo pendiente con la cuenta aún puesta: CFSync.pushNow lee las
            cajas del espacio de ESTA cuenta (después de CFAuth.logout leería
            las de 'anon', vería null y borraría la caja en la nube);
         2) esperar a que Firestore confirme esas escrituras, con tope (sin
            red se quedan en la cola local de esta cuenta y salen cuando
            vuelva a entrar);
         3) salir de Firebase (el guardián SEC22 se lleva con ello el espejo);
         4) borrar la sesión local y recargar.
       Nunca se queda colgado: cada espera tiene tope y un fallo sigue adelante.
       Lo llama el botón de Claude Design (encargo 1.0.8k §3d); hasta entonces
       el envoltorio de CFAuth.logout de abajo hace 1) y 3) sin esperar.
       AUDIT1 §15 (8 nov 2026): con { wipeDevice: true } es «cerrar sesión y BORRAR mis datos de este
       ordenador» (logoutAndWipe, arriba): devuelve una promesa y solo borra si todo llegó a la nube.
       Sin opciones, lo de siempre. */
    logoutFull: function (opts) {
      if (opts && opts.wipeDevice) return logoutAndWipe();
      if (logoutBusy) return;
      logoutBusy = true;
      var done = false;
      var finish = function () {
        if (done) return; done = true;
        try { window.CFAuth && CFAuth.logout(); } catch (e) {}
        try { location.reload(); } catch (e) {}
      };
      var upTo = function (p, ms) {                    /* espera p, pero nunca más de ms */
        return Promise.race([Promise.resolve(p).catch(function () {}), new Promise(function (r) { setTimeout(r, ms); })]);
      };
      setTimeout(finish, LOGOUT_MAX_MS);
      var subidas = null;
      try { subidas = window.CFSync && CFSync.pushNow && CFSync.pushNow(); } catch (e) {}
      /* A9 bis (7 nov 2026): las cajas de salud suben con una TRANSACCIÓN (lee la nube y escribe solo
         si nadie escribió en medio), y una transacción no entra en waitForPendingWrites: se espera
         también la promesa de pushNow, con el mismo tope. Lo que no llegue sigue pendiente en el
         espacio de esta cuenta y sale la próxima vez que entre. */
      upTo(Promise.all([subidas, new Promise(function (r) { setTimeout(r, 250); }).then(function () {   /* deja que las subidas lleguen a la cola */
        try { return window.firebase.firestore().waitForPendingWrites(); } catch (e) { return null; }
      })]), 2500).then(function () {
        var out = null;
        try { if (available() && FB().currentUser()) out = FB().signOutFb(); } catch (e) { out = null; }
        return upTo(out, 1500);
      }).then(finish, finish);
    }
  };

  CFAuthFB._wipeLocalAccount = wipeLocalAccount;   /* M15: solo para el banco de pruebas */
  window.CFAuthFB = CFAuthFB;

  /* LOGOUT1 — mientras el botón de Claude Design llame a CFAuth.logout() y
     recargue en el acto (sin esperar a nadie), es el propio CFAuth.logout()
     el que sube lo pendiente y empieza a salir de Firebase ANTES de soltar la
     cuenta local. La recarga puede cortar la salida a medias: entonces la
     remata el guardián SEC22 al arrancar (sesión de nube sin nadie dentro →
     fuera). CFAuth vive en build/auth.js, que carga DESPUÉS que vendor/: se
     envuelve al terminar de cargar la página. Idempotente. */
  function wrapLogout() {
    var A = window.CFAuth;
    if (!A || typeof A.logout !== 'function' || A.logout.__cfFull) return;
    var plain = A.logout;
    var full = function () {
      try { if (A.get && A.get() && window.CFSync && CFSync.pushNow) CFSync.pushNow(); } catch (e) {}
      try { if (available() && FB().currentUser()) FB().signOutFb(); } catch (e) {}
      return plain.apply(this, arguments);
    };
    full.__cfFull = true;
    A.logout = full;
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', wrapLogout);
  else wrapLogout();

  /* REVISIÓN H3 (8 nov 2026, auditorias/20261108-revision-audit1-logout) — en la WEB, si OTRA pestaña cierra la
     sesión (cf_auth_v1 desaparece, con «Yes» o con «No»), esta recarga. Si no, se quedaba enseñando los datos de la
     persona y, al primer toque, una tienda en memoria (CFProfile, CFAuth…) los volvía a escribir en el ordenador;
     CFAuth, incluso la sesión local. Lo que esta pestaña tuviera sin subir ya estaba en el localStorage compartido:
     el «Yes» de la otra lo vio y lo subió antes de borrar. El aviso 'storage' solo llega a las OTRAS pestañas. */
  try {
    if (!window.ReactNativeWebView) window.addEventListener('storage', function (e) {
      if (e && e.key === 'cf_auth_v1' && e.oldValue != null && e.newValue == null) { try { location.reload(); } catch (x) {} }
    });
  } catch (e) {}
  try { console.log('[CFAuthFB] cableado del login listo · Firebase available=' + available()); } catch (e) {}
})();

}catch(e){cfFallo(e)}
try{
/* ===== LOGIN1 · «Continuar con Apple / Google» de VERDAD (19 oct 2026) =====
   Capa persistente (webapp/vendor/): sobrevive a los reexports de Claude Design
   (actualizar-desde-design.sh la conserva y la reinyecta tras firebase-auth-wire.js).

   POR QUÉ: Apple rechazó la app el 6 ago 2026 (guideline 4) porque el login social
   de antes era SIMULADO. Desde la 1.0.8i, la pantalla de Claude Design (auth.jsx,
   SocialBlock) solo pinta los botones si existe ESTE motor, y solo los que él dice:

     window.CFSocialAuth = {
       available: { apple: boolean, google: boolean },        ← se lee en cada pintado
       signIn('apple' | 'google') → Promise<
           { ok: true, isNew: boolean }                        ← la sesión YA está abierta
         | { ok: false, code: 'cancelled' | 'account-exists' | 'network' | 'unavailable' | 'error' } >,
       suggestedName() → el nombre de pila que dio el proveedor, o ''
     }
     + el aviso 'cf-social-auth' en window cuando cambia `available`.

   CÓMO: el móvil (native/vendor/authbridge.js) abre la hoja OFICIAL de Apple o de
   Google y devuelve su token de identidad; aquí se abre con él la sesión de Firebase
   (signInWithCredential) y se escribe la identidad en CFAuth igual que el login por
   correo (firebase-auth-wire.js: enterFresh / enterReturning), pero SIN recargar: la
   recarga es de la pantalla (socialEnter).
     · Apple: nonce aleatorio (crypto.getRandomValues). Al móvil va su SHA-256 y a
       Firebase el original: un token robado no sirve para abrir otra sesión.
     · Nada se inventa: sin el puente del móvil (navegador, app 1.0.8 o anterior), sin
       Firebase o sin correo en la cuenta → no hay botones, o un fallo honesto.
     · Solo pacientes (role 'patient'). El nombre del proveedor NO se escribe en el
       perfil: solo se guarda el nombre de pila como SUGERENCIA para el «¿Cómo te
       llamamos?» (Apple rechaza las apps que vuelven a pedir lo que ya dio), en el
       espacio privado de la cuenta, y se borra al terminar la bienvenida.

   BORRAR LA CUENTA (Apple 5.1.1(v) · FB20): para una cuenta de Apple o Google SIN
   contraseña, CFAuthFB.deleteAccountFull primero vuelve a pedir la identidad al
   proveedor (Firebase exige un inicio reciente para borrar y no hay contraseña que
   pedir) y, si es de Apple, REVOCA su token con el código de esa misma hoja. Luego
   sigue el borrado de siempre (huella en la nube + usuario + datos locales).
   ===================================================================== */
(function () {
  'use strict';

  var PROVIDERS = ['apple', 'google'];
  var WAIT_MS = 5 * 60 * 1000;          /* la hoja del proveedor puede tardar (contraseña, 2FA) */
  var CF_ONB_KEY = 'cf_onboarded_v1', CF_FRESH_KEY = 'cf_fresh_v1';
  var NAME_KEY = 'cf_social_name_v1';   /* empieza por cf_: va al espacio privado de la cuenta */

  function T(key, fallback) {
    try { if (typeof window.tr === 'function') { var s = window.tr(key); if (s && s !== key) return s; } } catch (e) {}
    return fallback;
  }
  function log(m) { try { console.log('[CFSocialAuth] ' + m); } catch (e) {} }
  function bridge() { var b = window.ReactNativeWebView; return b && typeof b.postMessage === 'function' ? b : null; }
  function fbOk() { return !!(window.CFFirebase && window.CFFirebase.available && window.firebase && window.firebase.auth); }
  function lsGet(k) { try { return window.localStorage.getItem(k); } catch (e) { return null; } }
  function lsSet(k, v) { try { window.localStorage.setItem(k, v); } catch (e) {} }
  function lsDel(k) { try { window.localStorage.removeItem(k); } catch (e) {} }
  function onbDone() { return lsGet(CF_ONB_KEY) === '1'; }

  /* ---- SHA-256 en JS puro, para el nonce de Apple (64 caracteres hexadecimales, una vez
     por inicio de sesión). Sin crypto.subtle, que en el WebView desde file:// no siempre
     está. Solo ASCII. Comprobado contra el de node en tools/tests/social-auth-harness.mjs. */
  var K256 = [
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2
  ];
  function ror(x, n) { return (x >>> n) | (x << (32 - n)); }
  function sha256Hex(str) {
    var m = [], i, t;
    for (i = 0; i < str.length; i++) { var ch = str.charCodeAt(i); if (ch > 0x7f) return null; m.push(ch); }
    var bits = m.length * 8;
    m.push(0x80);
    while (m.length % 64 !== 56) m.push(0);
    m.push(0, 0, 0, 0, (bits >>> 24) & 255, (bits >>> 16) & 255, (bits >>> 8) & 255, bits & 255);
    var H = [0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19];
    var W = new Array(64);
    for (var off = 0; off < m.length; off += 64) {
      for (t = 0; t < 16; t++) W[t] = (m[off + 4 * t] << 24) | (m[off + 4 * t + 1] << 16) | (m[off + 4 * t + 2] << 8) | m[off + 4 * t + 3];
      for (t = 16; t < 64; t++) {
        var x = W[t - 15], y = W[t - 2];
        W[t] = (W[t - 16] + (ror(x, 7) ^ ror(x, 18) ^ (x >>> 3)) + W[t - 7] + (ror(y, 17) ^ ror(y, 19) ^ (y >>> 10))) | 0;
      }
      var a = H[0], b = H[1], c = H[2], d = H[3], e = H[4], f = H[5], g = H[6], h = H[7];
      for (t = 0; t < 64; t++) {
        var t1 = (h + (ror(e, 6) ^ ror(e, 11) ^ ror(e, 25)) + ((e & f) ^ (~e & g)) + K256[t] + W[t]) | 0;
        var t2 = ((ror(a, 2) ^ ror(a, 13) ^ ror(a, 22)) + ((a & b) ^ (a & c) ^ (b & c))) | 0;
        h = g; g = f; f = e; e = (d + t1) | 0; d = c; c = b; b = a; a = (t1 + t2) | 0;
      }
      H[0] = (H[0] + a) | 0; H[1] = (H[1] + b) | 0; H[2] = (H[2] + c) | 0; H[3] = (H[3] + d) | 0;
      H[4] = (H[4] + e) | 0; H[5] = (H[5] + f) | 0; H[6] = (H[6] + g) | 0; H[7] = (H[7] + h) | 0;
    }
    var out = '';
    for (i = 0; i < 8; i++) out += ('00000000' + (H[i] >>> 0).toString(16)).slice(-8);
    return out;
  }
  /* 32 bytes del generador del sistema; sin él, Apple no se ofrece (nunca Math.random) */
  function randomNonce() {
    try {
      var a = new Uint8Array(32);
      window.crypto.getRandomValues(a);
      var s = '';
      for (var i = 0; i < a.length; i++) s += ('0' + a[i].toString(16)).slice(-2);
      return s;
    } catch (e) { return null; }
  }

  /* ---- qué ofrece el móvil (inyectado al arrancar + respuesta a 'auth:ready') ---- */
  var available = { apple: false, google: false };
  function setCaps(c) {
    var on = !!(bridge() && fbOk());
    var a = on && !!(c && c.apple === true), g = on && !!(c && c.google === true);
    if (a === available.apple && g === available.google) return;
    available.apple = a; available.google = g;
    try { window.dispatchEvent(new window.Event('cf-social-auth')); } catch (e) {}
  }

  /* ---- preguntas al móvil: una respuesta por id, o un fallo honesto pasados 5 min ---- */
  var waiting = {}, seq = 0;
  try {
    window.addEventListener('cf-auth-native-result', function (ev) {
      var d = ev && ev.detail;
      if (!d || typeof d.id !== 'string' || !waiting[d.id]) return;
      var w = waiting[d.id]; delete waiting[d.id]; w(d);
    });
    window.addEventListener('cf-auth-native-caps', function (ev) { setCaps(ev && ev.detail); });
  } catch (e) {}
  function ask(msg) {
    return new Promise(function (resolve) {
      var b = bridge();
      if (!b) { resolve({ ok: false, error: 'unavailable' }); return; }
      var id = 'au' + Date.now().toString(36) + '-' + (++seq);
      var tm = setTimeout(function () { if (waiting[id]) { delete waiting[id]; resolve({ ok: false, error: 'error' }); } }, WAIT_MS);
      waiting[id] = function (d) { clearTimeout(tm); resolve(d); };
      msg.id = id;
      try { b.postMessage(JSON.stringify(msg)); }
      catch (e) { delete waiting[id]; clearTimeout(tm); resolve({ ok: false, error: 'error' }); }
    });
  }

  /* la hoja del proveedor → credencial de Firebase (o el código de fallo para la pantalla) */
  function obtain(p, mode) {
    var raw = null, msg = { t: 'auth:signin', provider: p, mode: mode };
    if (p === 'apple') {
      raw = randomNonce();
      if (!raw) return Promise.resolve({ ok: false, code: 'unavailable' });
      msg.nonce = sha256Hex(raw);
    }
    return ask(msg).then(function (d) {
      if (!d || d.ok !== true || typeof d.idToken !== 'string' || !d.idToken) {
        var c = d && d.error;
        return { ok: false, code: c === 'cancelled' || c === 'network' || c === 'unavailable' ? c : 'error' };
      }
      var fa = window.firebase.auth, cred;
      try {
        cred = p === 'apple'
          ? new fa.OAuthProvider('apple.com').credential({ idToken: d.idToken, rawNonce: raw })
          : fa.GoogleAuthProvider.credential(d.idToken);
      } catch (e) { return { ok: false, code: 'error' }; }
      return { ok: true, cred: cred, authCode: typeof d.authCode === 'string' ? d.authCode : null,
        givenName: typeof d.givenName === 'string' ? d.givenName.slice(0, 40) : '' };
    });
  }

  function fbCode(e) {
    var c = String((e && e.code) || '');
    if (c.indexOf('account-exists-with-different-credential') >= 0 || c.indexOf('credential-already-in-use') >= 0
      || c.indexOf('email-already-in-use') >= 0) return 'account-exists';
    if (c.indexOf('network') >= 0) return 'network';
    if (c.indexOf('operation-not-allowed') >= 0) return 'unavailable';
    return 'error';
  }
  function emailOf(u) {
    var em = u && u.email;
    if (!em && u && u.providerData) {
      for (var i = 0; i < u.providerData.length; i++) { if (u.providerData[i] && u.providerData[i].email) { em = u.providerData[i].email; break; } }
    }
    em = String(em || '').trim().toLowerCase();
    return em.indexOf('@') > 0 ? em : '';
  }
  function signOutQuiet() { try { window.CFFirebase.signOutFb(); } catch (e) {} }

  /* la identidad en CFAuth, como enterFresh / enterReturning pero sin recargar */
  function enter(email, isNew, givenName) {
    var info = { role: 'patient', email: email };
    if (isNew) info.fresh = true;
    window.CFAuth.login(info);                          /* PRIMERO: lo de abajo cae en el espacio de ESTA cuenta */
    if (isNew || !onbDone()) {
      lsSet(CF_FRESH_KEY, '1');                         /* sin datos de muestra: diario vacío */
      if (givenName) lsSet(NAME_KEY, givenName);
    }
  }

  var busy = false;
  function signIn(p) {
    if (PROVIDERS.indexOf(p) < 0 || available[p] !== true) return Promise.resolve({ ok: false, code: 'unavailable' });
    if (busy) return Promise.resolve({ ok: false, code: 'error' });
    try { if (window.navigator && window.navigator.onLine === false) return Promise.resolve({ ok: false, code: 'network' }); } catch (e) {}
    busy = true;
    return obtain(p, 'signin').then(function (got) {
      if (!got.ok) return { ok: false, code: got.code };
      return window.firebase.auth().signInWithCredential(got.cred).then(function (res) {
        var u = res && res.user, email = emailOf(u);
        if (!u || !email || !window.CFAuth || typeof window.CFAuth.login !== 'function') { signOutQuiet(); return { ok: false, code: 'error' }; }
        var isNew = !!(res.additionalUserInfo && res.additionalUserInfo.isNewUser);
        enter(email, isNew, got.givenName);
        log(p + ' · cuenta ' + (isNew ? 'nueva' : 'existente') + ' · correo verificado=' + !!u.emailVerified);
        return { ok: true, isNew: isNew };
      }, function (e) { return { ok: false, code: fbCode(e) }; });
    }).then(function (r) { busy = false; return r; }, function () { busy = false; return { ok: false, code: 'error' }; });
  }

  /* ---- aviso flotante (el mismo dibujo que el del login por correo) ---- */
  var _toastEl = null, _toastTimer = null;
  function toast(msg, kind) {
    try {
      var doc = window.document;
      if (!_toastEl) {
        _toastEl = doc.createElement('div');
        _toastEl.setAttribute('role', 'alert');
        _toastEl.style.cssText = 'position:fixed;left:50%;top:22px;transform:translateX(-50%);z-index:100000;'
          + 'max-width:88%;padding:12px 16px;border-radius:14px;font-family:inherit;font-size:13px;font-weight:700;'
          + 'line-height:1.35;text-align:center;box-shadow:0 14px 34px -10px rgba(8,30,8,.55);opacity:0;'
          + 'transition:opacity .18s ease;pointer-events:none';
        doc.body.appendChild(_toastEl);
      }
      var bad = kind === 'error';
      _toastEl.style.background = bad ? '#fcecec' : '#eaf7ea';
      _toastEl.style.color = bad ? '#a23030' : '#1f7a3a';
      _toastEl.style.border = '1px solid ' + (bad ? 'rgba(190,60,60,.28)' : 'rgba(60,160,80,.3)');
      _toastEl.textContent = msg;
      _toastEl.style.opacity = '1';
      if (_toastTimer) clearTimeout(_toastTimer);
      _toastTimer = setTimeout(function () { if (_toastEl) _toastEl.style.opacity = '0'; }, 4200);
    } catch (e) {}
  }

  /* ---- borrar la cuenta: confirmar con el proveedor (+ revocar Apple) y luego lo de siempre ---- */
  function socialOnly(u) {
    if (!u || !u.providerData || !u.providerData.length) return null;
    var ids = u.providerData.map(function (x) { return x && x.providerId; });
    if (ids.indexOf('password') >= 0) return null;     /* tiene contraseña: el camino de siempre */
    if (ids.indexOf('apple.com') >= 0) return 'apple';
    if (ids.indexOf('google.com') >= 0) return 'google';
    return null;
  }
  function revokeApple(u, authCode) {
    var warn = function (why) { try { console.warn('[CFSocialAuth] Apple: token NO revocado — ' + why); } catch (e) {} };
    if (!authCode) { warn('sin código'); return Promise.resolve(); }
    return u.getIdToken().then(function (idToken) {
      var key = ''; try { key = window.firebase.app().options.apiKey; } catch (e) {}
      return ask({ t: 'auth:apple-revoke', authCode: authCode, idToken: idToken, apiKey: key });
    }).then(function (d) { if (d && d.ok) log('Apple: token revocado'); else warn((d && d.error) || 'sin respuesta'); },
      function () { warn('error'); });
  }
  var wire = window.CFAuthFB;
  if (wire && typeof wire.deleteAccountFull === 'function' && !wire.__cfSocialDelete) {
    var plainDelete = wire.deleteAccountFull;
    wire.deleteAccountFull = function () {
      var self = this, args = arguments, u = null;
      try { u = window.CFFirebase.currentUser(); } catch (e) {}
      var p = socialOnly(u);
      if (!p || available[p] !== true) return plainDelete.apply(self, args);
      var failed = function (ref) {
        toast(T('fb_del_err', 'We could not delete your account. Please try again.') + (ref ? ' (ref ' + ref + ')' : ''), 'error');
        try { window.dispatchEvent(new CustomEvent('cf-delete-failed', { detail: { ref: ref || '' } })); } catch (e) {}   /* DEL3 */
      };
      obtain(p, 'reauth').then(function (got) {
        if (!got.ok) {
          if (got.code === 'cancelled') {
            toast(T('fb_del_cancel', 'Account deletion cancelled.'));
            try { window.dispatchEvent(new Event('cf-delete-cancelled')); } catch (e) {}   /* DEL3: la tarjeta de Ajustes vuelve a su sitio */
          } else failed('obtain-' + got.code);
          return;
        }
        return u.reauthenticateWithCredential(got.cred)
          .then(null, function (e) {
            /* DEL2 (26 oct 2026, Historial CF [3716]-[3718]): si lo dice FIREBASE (código «auth/…», p. ej. otra
               cuenta), no se borra. Si falla el MÓVIL —el WKWebView del iPhone pierde IndexedDB al volver de
               segundo plano y el SDK no puede guardar la sesión—, el servidor ya confirmó y la sesión en
               memoria es reciente: se sigue con el borrado. */
            if (e && typeof e.code === 'string' && e.code.indexOf('auth/') === 0) throw e;
            log('confirmar: falló el almacén del móvil (' + ((e && (e.name || e.message)) || e) + ') — sigo con el borrado');
          })
          .then(function () { return p === 'apple' ? revokeApple(u, got.authCode) : null; })
          .then(function () { plainDelete.call(self, { social: true }); });   /* sesión recién confirmada: borra sin pedir contraseña */
      }).catch(function (e) { failed('reauth-' + String((e && e.code) || 'js').replace(/^auth\//, '').slice(0, 40)); });
    };
    wire.__cfSocialDelete = true;
  }

  /* la sugerencia de nombre solo sirve hasta terminar la bienvenida */
  if (onbDone()) lsDel(NAME_KEY);

  window.CFSocialAuth = {
    available: available,
    signIn: signIn,
    suggestedName: function () { return lsGet(NAME_KEY) || ''; },
    _sha256Hex: sha256Hex
  };
  setCaps(window.CFSocialNative);
  if (bridge() && fbOk()) { try { bridge().postMessage(JSON.stringify({ t: 'auth:ready' })); } catch (e) {} }
  log('listo · apple=' + available.apple + ' · google=' + available.google);
})();

}catch(e){cfFallo(e)}
try{
/* ===== Firebase · Firestore — puente de datos (Fase 3) =================
   Capa persistente (webapp/vendor/): sobrevive a los reexports de Claude
   Design. Inicializa Cloud Firestore sobre la app ya creada por
   firebase-init.js y expone window.CFStore: una API genérica y defensiva
   (get/set/del/onDoc/colAdd/onCol) que el motor de sincronización
   (firebase-sync.js) usa por debajo.

   • Offline-first: intenta habilitar la persistencia local (IndexedDB) para
     que la app funcione sin red y sincronice al recuperar conexión. Si el
     WebView no soporta IndexedDB, Firestore sigue en memoria (online) y NADA
     rompe: available queda true pero sin caché en disco.
   • Si el SDK de Firestore no cargó, CFStore.available = false y todos los
     métodos resuelven a un fallo controlado — la app local sigue igual.

   Requisitos de carga (index.html, en este orden):
     firebase-app-compat.js → firebase-auth-compat.js →
     firebase-firestore-compat.js → firebase-init.js → firebase-firestore.js
   ===================================================================== */
(function () {
  'use strict';

  function ok(extra) { return Object.assign({ ok: true }, extra || {}); }
  function fail(e) {
    return { ok: false, code: (e && e.code) || 'unknown', message: (e && e.message) || String(e) };
  }

  var haveSDK = typeof window.firebase !== 'undefined'
    && window.firebase.firestore
    && window.firebase.apps && window.firebase.apps.length > 0;

  if (!haveSDK) {
    window.CFStore = {
      available: false,
      ready: Promise.resolve(false),
      _reason: 'firestore-sdk-or-app-missing',
      set: function () { return Promise.resolve({ ok: false, code: 'unavailable' }); },
      setIfNotNewer: function () { return Promise.resolve({ ok: false, code: 'unavailable' }); },
      delIfNotNewer: function () { return Promise.resolve({ ok: false, code: 'unavailable' }); },
      batch: function () { return Promise.resolve({ ok: false, code: 'unavailable' }); },
      getExists: function () { return Promise.resolve({ ok: false, code: 'unavailable' }); },
      get: function () { return Promise.resolve(null); },
      del: function () { return Promise.resolve({ ok: false, code: 'unavailable' }); },
      onDoc: function () { return function () {}; },
      colAdd: function () { return Promise.resolve({ ok: false, code: 'unavailable' }); },
      colSet: function () { return Promise.resolve({ ok: false, code: 'unavailable' }); },
      likeBatch: function () { return Promise.resolve({ ok: false, code: 'unavailable' }); },
      onCol: function () { return function () {}; },
      onGroup: function () { return function () {}; },
      listCol: function () { return Promise.resolve([]); },
      serverTime: function () { return null; }
    };
    try { console.warn('[CFStore] Firestore no disponible (SDK/app ausente) — puente inerte'); } catch (e) {}
    return;
  }

  var db = window.firebase.firestore();
  /* Ignora campos undefined en vez de lanzar error. La UI crea objetos (posts,
     etc.) con campos opcionales que pueden ser undefined (p.ej. category/title
     sin rellenar); sin esto, un solo undefined haría fallar TODA la escritura
     en silencio. Debe llamarse antes de cualquier operación. */
  try { db.settings({ ignoreUndefinedProperties: true }); } catch (e) {}
  var FV = window.firebase.firestore.FieldValue;

  /* Persistencia offline (IndexedDB). En WKWebView file:// puede fallar; no es
     fatal — Firestore seguirá funcionando online. synchronizeTabs:false porque
     el WebView es una sola "pestaña". */
  var persistReady = db.enablePersistence({ synchronizeTabs: false })
    .then(function () { try { console.log('[CFStore] persistencia offline ON'); } catch (e) {} return true; })
    .catch(function (err) {
      try { console.warn('[CFStore] sin persistencia offline (' + (err && err.code) + ') — sigo online'); } catch (e) {}
      return false;
    });

  function ref(path) { return db.doc(path); }
  function colRef(path) { return db.collection(path); }

  /* ---- FB9 · reintentos con backoff exponencial + jitter --------------------
     Las escrituras a Firestore pueden fallar por causas TRANSITORIAS de red
     (conexión intermitente del móvil, servidor saturado). Sin reintento, ese
     dato de salud se quedaba pendiente hasta el próximo cambio. Aquí se reintenta
     solo ante códigos transitorios, con espera creciente y un jitter aleatorio
     para no golpear todos a la vez ("thundering herd").

     SOLO se aplica a operaciones IDEMPOTENTES (set/colSet/del sobre un path o id
     determinista): reintentarlas es seguro aunque la primera sí llegara al
     servidor. colAdd (id automático) NO se reintenta: crearía duplicados.
     permission-denied NO es transitorio (lo gestiona firebase-sync.js refrescando
     el token), así que tampoco se reintenta aquí. */
  var RETRYABLE = {
    'unavailable': true, 'deadline-exceeded': true, 'internal': true,
    'aborted': true, 'resource-exhausted': true, 'cancelled': true
  };
  var MAX_RETRIES = 4;      /* 5 intentos en total */
  var BASE_DELAY = 400;     /* ms; 400 → 800 → 1600 → 3200 (+ jitter) */

  /* fn: () => Promise<{ok, code}>. Reintenta mientras !ok && código transitorio. */
  function withRetry(fn) {
    function attempt(n) {
      return fn().then(function (r) {
        if (r && r.ok) return r;
        if (n >= MAX_RETRIES || !r || !RETRYABLE[r.code]) return r;
        var delay = BASE_DELAY * Math.pow(2, n) + Math.floor(Math.random() * BASE_DELAY);
        try { console.warn('[CFStore] reintento ' + (n + 1) + '/' + MAX_RETRIES + ' tras "' + r.code + '" en ' + delay + 'ms'); } catch (e) {}
        return new Promise(function (resolve) {
          setTimeout(function () { resolve(attempt(n + 1)); }, delay);
        });
      });
    }
    return attempt(0);
  }

  var API = {
    available: true,
    db: db,
    ready: persistReady,

    /* set con merge por defecto (no pisa campos que no envías). FB9: reintento. */
    set: function (path, data, opts) {
      return withRetry(function () {
        try {
          return ref(path).set(data, { merge: !(opts && opts.overwrite) })
            .then(function () { return ok(); }).catch(fail);
        } catch (e) { return Promise.resolve(fail(e)); }
      });
    },

    /* A9 (auditoría del 5 nov 2026) · escritura CONDICIONAL para el arranque de firebase-sync.js.
       En una transacción: lee el doc del servidor y SOLO escribe si no hay nada más nuevo que lo
       que este móvil sincronizó la última vez (knownTs = su `ts`). Si el doc existe y este móvil
       nunca lo sincronizó (knownTs 0), o el del servidor es más nuevo → NO escribe ({skipped:true}):
       el listener bajará lo de la nube. Así un móvil con datos viejos ya no pisa al arrancar lo
       nuevo que subió otro. Sin red la transacción falla → {ok:false} y se reintenta otro día.
       Sobrescribe el doc entero (como set de una caja de salud, que siempre se manda completa). */
    /* A9 bis (7 nov 2026; H5 de la revisión independiente) · BORRADO condicional, con la misma regla que
       setIfNotNewer: solo si el doc sigue en el `ts` que leyó este móvil (o ya no existe). Si alguien lo
       escribió después → no borra ({skipped:true}) y firebase-sync.js vuelve a decidir. Sin red la
       transacción falla → {ok:false}: un borrado decidido sin red ya no sale a ciegas al volver la red. */
    delIfNotNewer: function (path, knownTs) {
      try {
        var r1 = ref(path);
        return db.runTransaction(function (tx) {
          return tx.get(r1).then(function (snap) {
            if (!snap.exists) return { skipped: false, gone: true };
            var cur = snap.data() || {};
            var curTs = typeof cur.ts === 'number' ? cur.ts : 0;
            if (!(knownTs > 0) || curTs > knownTs) return { skipped: true, cloudTs: curTs };
            tx.delete(r1);
            return { skipped: false };
          });
        }).then(function (r) { return ok(r); }).catch(fail);
      } catch (e) { return Promise.resolve(fail(e)); }
    },

    setIfNotNewer: function (path, data, knownTs) {
      try {
        var r0 = ref(path);
        return db.runTransaction(function (tx) {
          return tx.get(r0).then(function (snap) {
            if (snap.exists) {
              var cur = snap.data() || {};
              var curTs = typeof cur.ts === 'number' ? cur.ts : 0;
              if (!(knownTs > 0) || curTs > knownTs) return { skipped: true, cloudTs: curTs };
            }
            tx.set(r0, data);
            return { skipped: false };
          });
        }).then(function (r) { return ok(r); }).catch(fail);
      } catch (e) { return Promise.resolve(fail(e)); }
    },

    /* M8 (auditoría del 5 nov 2026) · varias escrituras ATÓMICAS: o todas o ninguna.
       ops: [{ op: 'set', path, data, overwrite }, { op: 'del', path }]. Lo usa ACEPTAR una amistad
       (crear la amistad y borrar la petición juntas: si la petición quedaba colgada, una amistad
       deshecha se podía volver a crear sola). */
    batch: function (ops) {
      return withRetry(function () {
        try {
          var b = db.batch();
          (ops || []).forEach(function (o) {
            if (o.op === 'del') b.delete(ref(o.path));
            else b.set(ref(o.path), o.data, { merge: !o.overwrite });
          });
          return b.commit().then(function () { return ok(); }).catch(fail);
        } catch (e) { return Promise.resolve(fail(e)); }
      });
    },

    /* M17 (auditoría del 5 nov 2026) · como get, pero distingue «no existe» de «no se pudo leer»:
       → {ok:true, exists:true|false, data} o {ok:false, code}. Así un fallo de red no se
       confunde con «esa persona ya no tiene perfil». */
    getExists: function (path) {
      try {
        return ref(path).get().then(function (snap) {
          return ok({ exists: !!snap.exists, data: snap.exists ? snap.data() : null });
        }).catch(fail);
      } catch (e) { return Promise.resolve(fail(e)); }
    },

    /* lee un doc → devuelve su data (objeto) o null si no existe. */
    get: function (path) {
      try {
        return ref(path).get().then(function (snap) {
          return snap.exists ? snap.data() : null;
        }).catch(function () { return null; });
      } catch (e) { return Promise.resolve(null); }
    },

    del: function (path) {
      return withRetry(function () {
        try { return ref(path).delete().then(function () { return ok(); }).catch(fail); }
        catch (e) { return Promise.resolve(fail(e)); }
      });
    },

    /* escucha en tiempo real un doc; cb(data|null). Devuelve unsubscribe. */
    onDoc: function (path, cb) {
      try {
        return ref(path).onSnapshot(
          function (snap) { try { cb(snap.exists ? snap.data() : null, snap); } catch (e) {} },
          function () {}
        );
      } catch (e) { return function () {}; }
    },

    /* añade un doc con id automático a una colección → devuelve {ok,id}.
       FB9: NO se reintenta (id automático = no idempotente; un reintento tras un
       timeout que sí llegó al servidor crearía un duplicado). */
    colAdd: function (path, data) {
      try { return colRef(path).add(data).then(function (r) { return ok({ id: r.id }); }).catch(fail); }
      catch (e) { return Promise.resolve(fail(e)); }
    },

    /* set de un doc con id explícito dentro de una colección. FB9: reintento
       (idempotente: el id es determinista). */
    colSet: function (path, id, data, opts) {
      return withRetry(function () {
        try {
          return colRef(path).doc(id).set(data, { merge: !(opts && opts.overwrite) })
            .then(function () { return ok(); }).catch(fail);
        } catch (e) { return Promise.resolve(fail(e)); }
      });
    },

    /* FB3b · escritura ATÓMICA del like + su contador denormalizado.
       En un solo db.batch(): crea (delta>0) o borra (delta<0) el doc de like del
       usuario Y ajusta community_posts/{cid}.likes con FieldValue.increment(delta).
       Atómico = el contador NUNCA se descuadra del like real.
       NO se reintenta con withRetry: increment NO es idempotente (un reintento tras
       un commit que sí llegó doblaría el contador). Un fallo transitorio se
       reconcilia solo en el siguiente listener/toggle; doble-contar sería peor. */
    likeBatch: function (postDocPath, likeDocPath, likeData, delta) {
      try {
        var b = db.batch();
        if (delta > 0) b.set(ref(likeDocPath), likeData, { merge: true });
        else           b.delete(ref(likeDocPath));
        b.set(ref(postDocPath), { likes: FV.increment(delta) }, { merge: true });
        return b.commit().then(function () { return ok(); }).catch(fail);
      } catch (e) { return Promise.resolve(fail(e)); }
    },

    /* escucha una colección/consulta; cb(arrayDeDocs con _id). Devuelve unsub.
       queryFn opcional: recibe la colección y devuelve una query (where/orderBy). */
    onCol: function (path, cb, queryFn, opts) {
      try {
        var q = colRef(path);
        if (typeof queryFn === 'function') { try { q = queryFn(q) || q; } catch (e) {} }
        var next = function (snap) {
          var out = [];
          snap.forEach(function (d) { var o = d.data() || {}; o._id = d.id; out.push(o); });
          try { cb(out, snap); } catch (e) {}
        };
        /* M2 (2.ª revisión de los motores v3.7, 8 nov 2026): con persistencia, la PRIMERA foto sale de la caché del aparato
           y, si el servidor trae lo mismo, el SDK no avisa otra vez. Con includeMetadataChanges avisa también cuando la foto
           pasa a ser del servidor sin cambiar nada (snap.metadata.fromCache: true → false). Solo lo pide firebase-sync.js. */
        if (opts && opts.includeMetadataChanges) return q.onSnapshot({ includeMetadataChanges: true }, next, function () {});
        return q.onSnapshot(next, function () {});
      } catch (e) { return function () {}; }
    },

    /* lee una colección una vez → array de docs con _id. */
    listCol: function (path, queryFn) {
      try {
        var q = colRef(path);
        if (typeof queryFn === 'function') { try { q = queryFn(q) || q; } catch (e) {} }
        return q.get().then(function (snap) {
          var out = []; snap.forEach(function (d) { var o = d.data() || {}; o._id = d.id; out.push(o); });
          return out;
        }).catch(function () { return []; });
      } catch (e) { return Promise.resolve([]); }
    },

    /* escucha TODAS las subcolecciones con un mismo nombre (collectionGroup),
       p.ej. todos los `likes`/`comments` de todos los posts en un solo listener.
       cb(arrayDeDocs con _id). Devuelve unsub.
       queryFn opcional (FB3, coste Blaze): recibe la collectionGroup y devuelve
       una query (orderBy/limit) para ACOTAR las lecturas por sesión. Sin él, se
       escucha el grupo entero (comportamiento previo). Si la query fallara, se
       degrada al grupo sin filtro. */
    onGroup: function (collectionId, cb, queryFn) {
      try {
        var g = db.collectionGroup(collectionId);
        if (typeof queryFn === 'function') { try { g = queryFn(g) || g; } catch (e) {} }
        return g.onSnapshot(
          function (snap) {
            var out = [];
            snap.forEach(function (d) {
              var o = d.data() || {}; o._id = d.id;
              /* id del doc PADRE (p.ej. el community_posts/{cid} de un comment),
                 derivado del PATH — no es un campo del doc, así no viola el `hasOnly`
                 de las reglas. Permite enrutar cada subdoc a su padre en el cliente. */
              try { o._pid = (d.ref && d.ref.parent && d.ref.parent.parent && d.ref.parent.parent.id) || null; } catch (e) { o._pid = null; }
              out.push(o);
            });
            try { cb(out, snap); } catch (e) {}
          },
          function (err) {
            /* FB6: nunca tragarse el error en silencio — deja rastro para
               diagnosticar reglas/índices sin romper la app */
            try { console.warn('[cf-firestore] onGroup(' + collectionId + ') error:', err && err.code, err && err.message); } catch (e) {}
          }
        );
      } catch (e) { return function () {}; }
    },

    serverTime: function () { return FV.serverTimestamp(); }
  };

  window.CFStore = API;
  try { console.log('[CFStore] listo · Firestore available=true'); } catch (e) {}
})();

}catch(e){cfFallo(e)}
try{
/* ===== Firebase · Storage — puente de FOTOS de salud (Fase 3, FB13) =====
   Capa persistente (webapp/vendor/): sobrevive a los reexports de Claude
   Design. Sube las imágenes de salud (tarjeta médica, foto-diario) a Firebase
   Storage bajo users/{uid}/health/**, que las storage.rules (FB5) aíslan por
   dueño verificado. Expone window.CFPhotos con una API mínima y defensiva.

   Por qué Storage y no Firestore: una imagen base64 mete cientos de KB en un
   doc de Firestore (límite 1 MiB/doc + coste por lectura). Storage guarda el
   binario aparte y en Firestore va SOLO la URL de descarga.

   Defensivo: si el SDK de Storage no cargó, no hay red o no hay sesión
   verificada, `available`/`putDataURL` degradan a un fallo controlado y NADA
   rompe — la foto se queda como hoy (local en el dispositivo).

   Requisitos de carga (index.html, en este orden):
     firebase-app-compat.js → firebase-auth-compat.js →
     firebase-storage-compat.js → firebase-init.js → firebase-storage.js
   ===================================================================== */
(function () {
  'use strict';

  function ok(extra) { return Object.assign({ ok: true }, extra || {}); }
  function fail(e) {
    return { ok: false, code: (e && e.code) || 'unknown', message: (e && e.message) || String(e) };
  }

  var haveSDK = typeof window.firebase !== 'undefined'
    && window.firebase.storage
    && window.firebase.apps && window.firebase.apps.length > 0;

  if (!haveSDK) {
    window.CFPhotos = {
      available: false,
      _reason: 'storage-sdk-or-app-missing',
      putDataURL: function () { return Promise.resolve({ ok: false, code: 'unavailable' }); },
      del: function () { return Promise.resolve({ ok: false, code: 'unavailable' }); }
    };
    try { console.warn('[CFPhotos] Storage no disponible (SDK/app ausente) — puente inerte'); } catch (e) {}
    return;
  }

  var storage = window.firebase.storage();

  /* ---- FB9 · reintentos con backoff exponencial + jitter --------------------
     Igual que en CFStore: las subidas de fotos de salud pueden fallar por red
     transitoria. Se reintenta con espera creciente + jitter. Es seguro porque
     el subpath es determinista (idempotente: re-subir sobrescribe el mismo
     objeto). No se reintentan errores deterministas (no-session, not-a-data-url)
     ni los de permisos. */
  var RETRYABLE = {
    'storage/retry-limit-exceeded': true, 'storage/canceled': true,
    'storage/unknown': true, 'storage/server-file-wrong-size': true
  };
  var MAX_RETRIES = 4;
  var BASE_DELAY = 500;
  function withRetry(fn) {
    function attempt(n) {
      return fn().then(function (r) {
        if (r && r.ok) return r;
        if (n >= MAX_RETRIES || !r || !RETRYABLE[r.code]) return r;
        var delay = BASE_DELAY * Math.pow(2, n) + Math.floor(Math.random() * BASE_DELAY);
        try { console.warn('[CFPhotos] reintento ' + (n + 1) + '/' + MAX_RETRIES + ' tras "' + r.code + '" en ' + delay + 'ms'); } catch (e) {}
        return new Promise(function (resolve) {
          setTimeout(function () { resolve(attempt(n + 1)); }, delay);
        });
      });
    }
    return attempt(0);
  }

  function CF() { return window.CFFirebase; }
  function uid() { try { var u = CF().currentUser(); return u && u.uid || null; } catch (e) { return null; } }
  function verified() { try { var u = CF().currentUser(); return !!(u && u.emailVerified); } catch (e) { return false; } }
  /* solo operamos con sesión verificada: las reglas lo exigen igual */
  function active() { return !!uid() && verified(); }

  /* ref a users/{uid}/health/{subpath} (donde las reglas permiten al dueño) */
  function healthRef(subpath) { return storage.ref('users/' + uid() + '/health/' + subpath); }
  /* CHAT1 · ref a users/{uid}/public/{subpath}: la zona PÚBLICA que storage.rules
     ya tenía prevista para el avatar («lo lee cualquier verificado, lo escribe
     solo el dueño») y que hasta ahora no usaba nadie. Es lo que permite que la
     foto de perfil se vea en OTRO móvil: mientras siga siendo un dataURL local,
     los demás solo ven el retrato por defecto. */
  function publicRef(subpath) { return storage.ref('users/' + uid() + '/public/' + subpath); }

  window.CFPhotos = {
    available: true,
    active: active,

    /* sube un data URL base64 (data:image/...;base64,...) y devuelve {ok,url}
       con la downloadURL pública-con-token para pintarla con <img src>. */
    putDataURL: function (subpath, dataURL) {
      if (!active()) return Promise.resolve({ ok: false, code: 'no-session' });
      if (typeof dataURL !== 'string' || dataURL.indexOf('data:') !== 0) {
        return Promise.resolve({ ok: false, code: 'not-a-data-url' });
      }
      return withRetry(function () {
        try {
          var ref = healthRef(subpath);
          return ref.putString(dataURL, 'data_url')
            .then(function () { return ref.getDownloadURL(); })
            .then(function (url) { return ok({ url: url }); })
            .catch(fail);
        } catch (e) { return Promise.resolve(fail(e)); }
      });
    },

    /* CHAT1 · sube un data URL a la zona PÚBLICA (avatar del mini-perfil) y
       devuelve {ok,url}. Mismo contrato que putDataURL, otra carpeta: aquí lo
       que se sube SÍ lo puede leer el resto de la comunidad, así que solo debe
       usarse con el avatar — nunca con nada clínico. */
    putPublic: function (subpath, dataURL) {
      if (!active()) return Promise.resolve({ ok: false, code: 'no-session' });
      if (typeof dataURL !== 'string' || dataURL.indexOf('data:') !== 0) {
        return Promise.resolve({ ok: false, code: 'not-a-data-url' });
      }
      return withRetry(function () {
        try {
          var ref = publicRef(subpath);
          return ref.putString(dataURL, 'data_url')
            .then(function () { return ref.getDownloadURL(); })
            .then(function (url) { return ok({ url: url }); })
            .catch(fail);
        } catch (e) { return Promise.resolve(fail(e)); }
      });
    },

    /* sube un Blob (lo usará el foto-diario en Fase 2, que trabaja con Blobs) */
    putBlob: function (subpath, blob, contentType) {
      if (!active()) return Promise.resolve({ ok: false, code: 'no-session' });
      return withRetry(function () {
        try {
          var ref = healthRef(subpath);
          var meta = contentType ? { contentType: contentType } : undefined;
          return ref.put(blob, meta)
            .then(function () { return ref.getDownloadURL(); })
            .then(function (url) { return ok({ url: url }); })
            .catch(fail);
        } catch (e) { return Promise.resolve(fail(e)); }
      });
    },

    /* borra el objeto (no falla si ya no existe) */
    del: function (subpath) {
      if (!active()) return Promise.resolve({ ok: false, code: 'no-session' });
      try {
        return healthRef(subpath).delete()
          .then(function () { return ok(); })
          .catch(function () { return { ok: false }; });   /* object-not-found → no pasa nada */
      } catch (e) { return Promise.resolve({ ok: false }); }
    }
  };
  try { console.log('[CFPhotos] motor de fotos de salud cargado · available=true'); } catch (e) {}
})();

}catch(e){cfFallo(e)}
try{
/* ===== MURO1 · CFPostPhotos — la foto de una publicación (18 oct 2026) =====
   Capa persistente de Claude Code (webapp/vendor/): sobrevive a los reexports de
   Claude Design. Es el CONTRATO §2a del encargo CICLO-1.0.8h: la pantalla elige y
   publica fotos SOLO a través de aquí, y sin este motor no dibuja ningún botón de foto.

     available               → true con el SDK de Storage cargado y la app iniciada
     pick()                  → Promise<{ok:true, id, previewUrl, w, h} | {ok:false, code}>
                               abre el selector del móvil (galería o cámara). La foto se
                               reduce a ≤1600 px por el lado largo y se vuelve a codificar
                               en JPG con un canvas: así se van TODOS sus metadatos EXIF,
                               la ubicación GPS incluida. code:'cancelled' si se cierra.
     discard(id)             → suelta una foto elegida y no publicada (el ✕ de la vista previa)
     publish(id, postId?)    → Promise<{ok:true, image:{url, w, h, path}} | {ok:false, code}>
                               la sube a community/{uidFirebase}/{fichero}.jpg con caché de
                               un año en el móvil (storage.rules: solo su dueño, solo JPG,
                               menos de 3 MB) y devuelve su URL de descarga. Una negativa
                               llega como {ok:false} CUMPLIDA, nunca como excepción.
     remove(path)            → borra una foto PROPIA (al borrar el post)

   El post nunca guarda un dataURL ni un blob: solo {url, w, h, path}. Las reglas de
   Firestore (validPostImage) solo aceptan la URL de NUESTRO bucket y de la carpeta
   del propio autor.
   ===================================================================== */
(function () {
  'use strict';

  var MAX_SIDE = 1600, QUALITY = 0.82, MAX_BYTES = 2.9 * 1024 * 1024;
  var picked = {};          /* id → { blob, url, w, h } — solo en memoria */
  var seq = 0;
  var pendingChoose = null; /* el selector abierto, si lo hay */

  function fb() { return window.firebase; }
  function haveSDK() {
    var f = fb();
    try { return !!(f && f.storage && f.apps && f.apps.length > 0); } catch (e) { return false; }
  }
  function me() {
    try { var u = fb().auth().currentUser; return (u && u.emailVerified) ? u : null; } catch (e) { return null; }
  }
  function safeName(s) { return String(s || '').replace(/[^A-Za-z0-9_.-]/g, '_').slice(0, 100); }
  function failed(code) { return { ok: false, code: code || 'unknown' }; }

  /* abre el selector del sistema; sin `capture`, el móvil ofrece galería y cámara */
  function choose() {
    if (pendingChoose) pendingChoose(null);     /* un selector a la vez: el anterior, cancelado */
    return new Promise(function (resolve) {
      var inp = document.createElement('input');
      inp.type = 'file'; inp.accept = 'image/*';
      inp.style.cssText = 'position:fixed;left:-9999px;top:0;width:1px;height:1px;opacity:0';
      var done = false;
      function finish(file) {
        if (done) return; done = true; pendingChoose = null;
        window.removeEventListener('focus', onFocus, true);
        try { inp.remove(); } catch (e) {}
        resolve(file || null);
      }
      function onFocus() {   /* donde no existe el evento «cancel»: al volver sin foto */
        setTimeout(function () { if (!done && !(inp.files && inp.files.length)) finish(null); }, 1500);
      }
      pendingChoose = finish;
      inp.addEventListener('change', function () { finish(inp.files && inp.files[0]); });
      inp.addEventListener('cancel', function () { finish(null); });
      window.addEventListener('focus', onFocus, true);
      document.body.appendChild(inp);
      inp.click();
    });
  }

  /* decodifica respetando la orientación de la cámara */
  function decode(file) {
    if (window.createImageBitmap) {
      return createImageBitmap(file, { imageOrientation: 'from-image' }).catch(function () { return viaImg(file); });
    }
    return viaImg(file);
  }
  function viaImg(file) {
    return new Promise(function (res, rej) {
      var u = URL.createObjectURL(file), im = new Image();
      im.onload = function () { res(im); setTimeout(function () { URL.revokeObjectURL(u); }, 2000); };
      im.onerror = function () { URL.revokeObjectURL(u); rej(new Error('decode')); };
      im.src = u;
    });
  }

  /* ≤1600 px y JPG nuevo: lo que se sube no lleva ni un byte de los metadatos originales */
  function shrink(src) {
    var w0 = src.width || src.naturalWidth, h0 = src.height || src.naturalHeight;
    if (!w0 || !h0) return Promise.reject(new Error('empty'));
    var k = Math.min(1, MAX_SIDE / Math.max(w0, h0));
    var w = Math.max(1, Math.round(w0 * k)), h = Math.max(1, Math.round(h0 * k));
    var c = document.createElement('canvas'); c.width = w; c.height = h;
    var g = c.getContext('2d');
    g.fillStyle = '#ffffff'; g.fillRect(0, 0, w, h);      /* un PNG transparente no sale negro */
    g.drawImage(src, 0, 0, w, h);
    try { if (src.close) src.close(); } catch (e) {}
    function enc(q) {
      return new Promise(function (res, rej) {
        c.toBlob(function (b) { b ? res(b) : rej(new Error('encode')); }, 'image/jpeg', q);
      });
    }
    return enc(QUALITY).then(function (b) { return b.size <= MAX_BYTES ? b : enc(0.68); })
      .then(function (b) { return { blob: b, w: w, h: h }; });
  }

  function pick() {
    if (!haveSDK()) return Promise.resolve(failed('unavailable'));
    return choose().then(function (file) {
      if (!file) return failed('cancelled');
      if (!/^image\//.test(file.type || 'image/')) return failed('not-an-image');
      return decode(file).then(shrink).then(function (r) {
        var id = 'ph' + (++seq) + '_' + Date.now().toString(36);
        var url = URL.createObjectURL(r.blob);
        picked[id] = { blob: r.blob, url: url, w: r.w, h: r.h };
        return { ok: true, id: id, previewUrl: url, w: r.w, h: r.h };
      }).catch(function () { return failed('unreadable'); });
    });
  }

  function discard(id) {
    var p = picked[id]; if (!p) return;
    try { URL.revokeObjectURL(p.url); } catch (e) {}
    delete picked[id];
  }

  function publish(id, postId) {
    var p = picked[id];
    if (!p) return Promise.resolve(failed('unknown-photo'));
    if (!haveSDK()) return Promise.resolve(failed('unavailable'));
    var u = me(); if (!u) return Promise.resolve(failed('no-session'));
    var name = safeName(u.uid.slice(0, 6) + '_' + (postId || ('p' + Date.now().toString(36))) + '_' + Math.random().toString(36).slice(2, 7)) + '.jpg';
    var path = 'community/' + u.uid + '/' + name;
    try {
      var ref = fb().storage().ref(path);
      return ref.put(p.blob, { contentType: 'image/jpeg', cacheControl: 'public, max-age=31536000' })
        .then(function () { return ref.getDownloadURL(); })
        .then(function (url) {
          var out = { ok: true, image: { url: url, w: p.w, h: p.h, path: path } };
          discard(id);
          return out;
        })
        .catch(function (e) { return failed((e && e.code) || 'upload-failed'); });
    } catch (e) { return Promise.resolve(failed('upload-failed')); }
  }

  function remove(path) {
    if (!haveSDK()) return Promise.resolve(failed('unavailable'));
    var u = me(); if (!u) return Promise.resolve(failed('no-session'));
    if (typeof path !== 'string' || path.indexOf('community/' + u.uid + '/') !== 0) return Promise.resolve(failed('not-mine'));
    try {
      return fb().storage().ref(path).delete()
        .then(function () { return { ok: true }; })
        .catch(function (e) { return failed((e && e.code) || 'delete-failed'); });
    } catch (e) { return Promise.resolve(failed('delete-failed')); }
  }

  window.CFPostPhotos = {
    get available() { return haveSDK(); },
    pick: pick, discard: discard, publish: publish, remove: remove,
    _limits: { MAX_SIDE: MAX_SIDE, QUALITY: QUALITY, MAX_BYTES: MAX_BYTES }
  };
  try { console.log('[CFPostPhotos] motor de fotos de los posts cargado · available=' + haveSDK()); } catch (e) {}
})();

}catch(e){cfFallo(e)}
try{
/* ===== Firebase · Motor de sincronización de SALUD (Fase 3) ============
   Capa persistente (webapp/vendor/): sobrevive a los reexports de Claude
   Design. Espeja en la nube (Firestore) SOLO las "cajas" de datos de salud,
   privadas por usuario, SIN tocar la UI. La app sigue leyendo/escribiendo
   localStorage como siempre; este motor observa esas escrituras y las
   sincroniza por debajo.

   Reglas de oro:
   • LISTA BLANCA: solo se sincroniza lo listado en HEALTH_KEYS. Cualquier otra
     clave (credenciales cf_creds_v1, sesión, idioma, cachés, comunidad…) NUNCA
     sube. Un dato nuevo desconocido se queda en el móvil por defecto.
   • Aislamiento por uid: cada dato va a users/{uid}/health/{caja}. Las reglas
     de Firestore garantizan que SOLO su dueño lo lee/escribe.
   • Solo sube lo que ha CAMBIADO aquí, y nunca a ciegas (A9 bis, abajo).
   • Guardia de tamaño: un doc de Firestore no puede pasar de ~1 MiB; si una
     caja es mayor NO se sube y se avisa.
   • 📸 EL FOTO-DIARIO NO SE RESPALDA, Y AQUÍ NO SE PROMETE QUE SÍ (FB19,
     23 ago 2026). `cf_photodiary_v1` estuvo meses en esta lista y NUNCA subió
     ni una foto: photodiary.jsx guarda en IndexedDB (store `photos`) y este
     motor solo intercepta escrituras de localStorage, así que la clave no
     llegaba a mirarse. No rompía nada — pero cualquiera que leyera la lista
     para decidir (yo incluido, el 13 ago) concluía que las fotos de un
     paciente estaban a salvo. Fuera de la lista: las fotos viven SOLO en el
     teléfono y se pierden si se desinstala la app. Si algún día se respaldan
     de verdad, será por Firebase Storage (como la tarjeta médica, FB13) y NO
     volviendo a poner la clave aquí, que no serviría de nada.

   🔴 A9 bis (7 nov 2026 · auditoría del 5 nov) — UN MÓVIL CON DATOS VIEJOS YA
   NO PISA LO NUEVO DEL OTRO. Hasta hoy, cada vez que se abría la app el motor
   volvía a subir TODAS las cajas con la hora del momento, aunque no hubieran
   cambiado. Si la nube tardaba más de 1,5 s en contestar, la copia vieja ganaba
   y borraba en los DOS aparatos el diario, la medicación o el modo brote nuevos.
   Ahora:
     1. Solo sube lo que ha cambiado AQUÍ. De cada caja se guarda la huella del
        valor que este móvil tenía cuando quedó al día con la nube (su BASE). Si
        el valor de ahora tiene otra huella, es un cambio de aquí. Reescribir el
        mismo valor (la pantalla de Medicación al montarse) no es un cambio.
     2. Antes de escribir, lee la nube, y escribe solo si nadie ha escrito
        entretanto (CFStore.setIfNotNewer, una transacción). Sin red no escribe:
        el cambio sigue pendiente por su huella —aunque se cierre la app— y sale
        cuando vuelva la red.
     3. Si la caja cambió AQUÍ y también en la NUBE desde la base, en las cajas
        que son objetos (el diario por días, las tomas por dosis, la tarjeta…)
        se JUNTAN los dos cambios: se queda lo que cambió cada lado, también
        DENTRO de una misma entrada, campo a campo (el día de hoy con los pasos
        que rellena Health Sync aquí y el ánimo que se apuntó en el otro móvil se
        quedan los dos). Solo si los dos cambiaron el MISMO campo gana el cambio
        más reciente. En las demás cajas gana el cambio más reciente. Lo de aquí
        que pierde un choque se guarda en el móvil (cf_sync_conflicts_v1, los 5
        últimos), para poder recuperarlo.
     4. Primer arranque con este motor (cajas aún sin huella): al arrancar se
        mira cada una contra la nube. Si la nube no se ha movido desde la última
        sincronización y aquí hay otra cosa, es un cambio de aquí y sube. Si la
        nube sí se movió, se juntan las entradas de los dos lados y, en un
        choque, gana la nube (de una copia sin base no se puede saber si es nueva
        o vieja: lo seguro es no pisar).
     5. Lo que no se pudo GUARDAR aquí (almacenamiento lleno) nunca se da por
        sincronizado; borrar en la nube va con la misma condición que escribir
        (CFStore.delIfNotNewer); y las vueltas que se repiten esperan, como
        cualquier cambio, en vez de leer la nube sin parar.
   Revisión independiente del 7 nov (auditorias/20261107-revision-a9bis/INFORME.md,
   Historial CF [4138]): H1-H6 corregidos aquí; H7 (un día borrado en el otro móvil
   puede volver UNA vez en el primer arranque sin caché) queda como límite conocido.
   Estado del aparato, por cuenta (CFNS lo guarda en el espacio de cada cuenta;
   nada de esto sube):
     cf_sync_meta_v1      { caja: ts de la versión de la nube que es la base } (ya existía)
     cf_sync_hash_v1      { caja: huella del valor local de esa base } ('-' = no existe)
     cf_sync_basekeys_v1  { caja: { entrada: huella } } de la base, si la caja es un objeto
     cf_sync_alias_v1     { cf_health_card_v1: { photo: huella de la URL de su foto en la nube } }
     cf_sync_edit_v1      { caja: hora del último cambio hecho aquí que aún no ha subido }
     cf_sync_conflicts_v1 [ lo de aquí que perdió un choque: {caja, a, valor} ] (los 5 últimos)
   Bancos: tools/tests/arranque-sync-harness.mjs (A9 bis, con control negativo) ·
   bienvenida-sync-harness.mjs · chat1-sync-harness.mjs · sync-harness.mjs

   Requiere: window.CFStore (firebase-firestore.js) y window.CFFirebase
   (firebase-init.js). Carga después de ambos y de firebase-auth-wire.js.
   ===================================================================== */
(function () {
  'use strict';

  /* ---- LISTA BLANCA de cajas de salud (privadas, por uid) -------------- */
  var HEALTH_KEYS = [
    'cf_profile_v1', 'cf_plan_v1', 'cf_modules_v1', 'cf_modlogs_v1',
    'cf_flaremode', 'cf_flaremode_v1', 'cf_flaremode_log_v1', 'cf_flaremode_hist_v1',
    'cf_flaremode_kitchen_v1', 'cf_flaremode_longcare_v1', 'cf_flaremode_meals_v1',
    'cf_flaremode_rec_v1', 'cf_flare_fireflies_v1', 'cf_unified_journal_v1',
    'cf_meds_v3', 'cf_taken_v2', 'cf_health_card_v1',
    'cf_healthsync_v1', 'cf_food_tolerance_v1', 'cf_streak_v2', 'cf_ncomfort_v1',
    'cf_rating_v1', 'cf_notif_pref_v1', 'cf_notify_country_v1', 'cf_onboarded_v1',
    'cf_scanusage_v1', 'cf_last_export_v1', 'cf_radar_optout_v1', 'cf_member_since_v1',
    'cf_saved_posts_v1',
    /* MURO1 (18 oct 2026): el filtro del muro y de la Sala (enfermedad + idioma) se queda
       guardado y sigue a la persona en otro móvil, como las publicaciones guardadas. */
    'cf_feed_filter_v1',
    'cf_drcf_sessions_v1', 'cf_consults_v1', 'cf_consult_invites_v1',
    'cf_pt_consults_v1', 'cf_doc_live_start_v1', 'cf_doc_req_state_v1', 'cf_best_friends_v1',

    /* 🔴 FB21 (16 sep 2026) — LAS CAJAS ANTIGUAS, LAS DEL GUION. Esta lista se
       escribió el 13 jul con el criterio «cf_algo_v1» y se dejó fuera, sin querer,
       a las cajas más viejas, que se llaman con guion. Consecuencia: el DIARIO, el
       registro de comidas, el peso/altura/edad/años y las citas NUNCA salían del
       teléfono — al entrar con la misma cuenta en otro móvil aparecían vacíos.
       Lo reportó el fundador el 16 sep probando la app en sus dos iPhones.
       🪤 Por qué no se vio en dos meses: 'cf_unified_journal_v1' SÍ está en la lista
       y suena a «diario unificado»… pero es el INTERRUPTOR de esa función
       (design/unifiedjournal.jsx:31), no los datos. Al verificar la Fase 3 en el
       iPhone se miró QUÉ CAJAS aparecían en Firestore, no qué había dentro.
       La caja cf-hs-purged (sin comillas aquí a propósito, para que ningún barrido
       que lea esta lista la cuente como incluida) se queda FUERA: es una marca
       técnica del aparato, no un dato del usuario. */
    'cf-checkins', 'cf-foodlog', 'cf-profile', 'cf-appointments',

    /* 🔴 FB21, segunda tanda (16 sep 2026, con el «sí» del fundador) — SEGURIDAD Y
       CONSENTIMIENTOS. Que la lista de gente bloqueada no viajara era el peor de
       los dos: al cambiar de móvil se perdía y esa persona volvía a poder
       escribirte. Los consentimientos, además, son la prueba de lo que el usuario
       aceptó, y volver a preguntárselo en cada teléfono no es aceptable.
       ⚠️ Estas cuatro claves NO llevan el prefijo cfns:<uid>: se guardan igual
       para todas las cuentas del mismo aparato (así nacieron, ver design/blocks.jsx:11).
       Sincronizarlas no empeora eso —ya se compartían en el teléfono—, pero si
       algún día se aíslan por cuenta, hay que revisarlo aquí.
       cf_reports_queue_v1 se queda FUERA a propósito: es una COLA de denuncias
       pendientes de enviar, y compartirla haría que dos móviles enviasen la misma. */
    'cf_blocked_v1', 'cf_muted_content_v1', 'cf_consent_v1', 'cf_health_consent_v1',
    'cf_age_verified_v1',

    /* 🙋 AUDIT1 §16 (8 nov 2026 · decisión 14 del fundador del 5 nov · M53) — EL PERMISO DE LOS CORREOS: la casilla
       SIN marcar de «Create account» y el interruptor de Ajustes (apagado de inicio) guardan aquí
       { optIn, ts, source }. Viaja como los demás consentimientos: es la prueba de lo que la persona eligió, la sigue
       en otro móvil y la lee el motor de correos (functions/mail-seq.js · conPermiso, y tools/campana-resena.mjs):
       sin un optIn:true aquí no sale ningún correo de consejos ni de reseñas. Al ser una caja más, «Yes — log out
       and remove my data from this computer» no la borra sin haberla subido (CFSync.unsynced la cuenta). */
    'cf_email_consent_v1',

    /* 🙋 A5 (revisión de la Política v3.7, 8 nov 2026 · auditorias/20261108-politica-v37/revision/INFORME.md) — LOS
       OTROS DOS PERMISOS DE SALUD vivían SOLO en cada aparato: «Show my details on my profile» (cf-profile-share.js,
       { shared, version, ts }) y el torneo de pasos (firebase-steps-board.js, { on, ts }). Apagarlos en un móvil no
       los apagaba en el otro, que volvía a publicar la ficha o a crear la fila del torneo. Ahora viajan con la cuenta
       como el permiso de correos, con la misma regla (CONSENT: si chocan, gana el «no»), y sus motores obedecen lo que
       llega de la nube (el aviso 'cf-sync-cloud', uno por foto de la nube). «Let others find me» ya vivía en la cuenta
       (firebase-directory.js). */
    'cf_share_profile_v1', 'cf_steps_board_v1'
  ];
  var HEALTH_SET = {}; HEALTH_KEYS.forEach(function (k) { HEALTH_SET[k] = true; });
  /* 🙋 AUDIT1 §16 · revisión 2.ª pasada (8 nov 2026, S1) — un PERMISO es UNA decisión: no se junta campo a campo como
     el diario (ver resolve). Juntándolo, el «sí» de un móvil sin red y el «no» posterior del otro daban
     { optIn: true } con la hora del «no»: un permiso que nadie dio, y el motor de correos mandaba. */
  /* cada permiso dice cuál es su «sí» (A5: los de la ficha y del torneo también) */
  var CONSENT = {
    cf_email_consent_v1: function (o) { return o.optIn === true; },
    /* M7: el «sí» de la ficha es el mismo que mira cf-profile-share.js allowed(): shared Y la versión de lo que se publica */
    cf_share_profile_v1: function (o) { var v = (window.CFProfileShare && window.CFProfileShare.version) || '2026-09'; return o.shared === true && o.version === v; },
    cf_steps_board_v1: function (o) { return o.on === true; }
  };

  var MAX_BYTES = 900000;               /* margen bajo el límite de 1 MiB/doc de Firestore */
  var META_KEY = 'cf_sync_meta_v1';     /* { caja: ts de la versión de la nube que es la base } (NO sube) */
  var HASH_KEY = 'cf_sync_hash_v1';     /* A9 bis: { caja: huella del valor local de la base } */
  var KEYS_KEY = 'cf_sync_basekeys_v1'; /* A9 bis: { caja: { entrada: huella } } de la base */
  var ALIAS_KEY = 'cf_sync_alias_v1';   /* A9 bis: la URL de la foto de la tarjeta en la nube, en la base */
  var EDIT_KEY = 'cf_sync_edit_v1';     /* A9 bis: { caja: hora del último cambio de aquí sin subir } */
  var CONFLICTS_KEY = 'cf_sync_conflicts_v1';   /* A9 bis: lo de aquí que perdió un choque (no sube) */
  var DELS_KEY = 'cf_sync_del_v1';      /* A9 bis: { caja: hora } de las cajas que la APP borró aquí (removeItem) */
  var CONFLICTS_MAX = 5, CONFLICT_MAX_BYTES = 30000;
  var DEBOUNCE_MS = 1500;
  var MAX_ROUNDS = 3;                   /* lectura + escritura condicional: vueltas si alguien escribe en medio */
  var RETRY_MIN = 15000, RETRY_MAX = 300000;

  /* base de una clave de localStorage: 'cfns:<uid>:cf_plan_v1' → 'cf_plan_v1' */
  function baseOf(key) { var i = String(key).lastIndexOf(':'); return i >= 0 ? key.slice(i + 1) : key; }
  function isHealthKey(key) { return HEALTH_SET[baseOf(key)] === true; }
  function docIdFor(key) { return baseOf(key); }   /* la caja es el id del doc */

  /* 🔒 CHAT1 (2 nov 2026) — CADA CUENTA, SOLO LO SUYO, Y SIN SU CORREO EN LA NUBE.
     El móvil guarda las cajas de cada cuenta con el espacio de esa cuenta: 'cfns:pat:<correo>:cf_x'
     (Chronic Friends.html, CFNS). Hasta hoy el arranque recorría TODAS las claves del móvil y subía
     también las de OTRA cuenta usada en ese teléfono a la nube de la que estaba dentro, pisando su
     caja; y cada caja subía con `key` = la clave entera, o sea con el correo dentro. Barrido de
     Firestore del 2 nov: 438 cajas con un correo en `key` (61 cuentas) y 61 de ellas de OTRA cuenta
     (8 cuentas de pruebas del fundador, ningún usuario de fuera). Ahora:
       · solo se sube lo del espacio de la cuenta de dentro (mine);
       · en la nube va `key` = la caja sola ('cf_x'): el parche CFNS la lleva al espacio de cada cuenta;
       · al bajar, una caja con el espacio de OTRA cuenta no se aplica y se repone la propia. */
  function myPrefix() { try { var n = window.CFNS; return (n && n.prefix && n.prefix()) || null; } catch (e) { return null; } }
  function isNsKey(k) { return String(k || '').indexOf('cfns:') === 0; }
  function mine(k) {
    if (!isNsKey(k)) return true;                     /* sin espacio: el parche CFNS la lleva al de esta cuenta */
    var p = myPrefix();
    return !p || String(k).indexOf(p) === 0;          /* sin CFNS (bancos de prueba) todo es de la cuenta, como antes */
  }
  /* la clave LOCAL de una caja de la nube para la cuenta de dentro */
  function localKeyOf(d, base) {
    if (d && d.key && isNsKey(d.key)) return d.key;   /* legado: ya viene con el espacio (y es de esta cuenta) */
    var p = myPrefix();
    return p ? p + base : base;
  }

  function CF() { return window.CFFirebase; }
  function ST() { return window.CFStore; }
  function usable() { return !!(ST() && ST().available && CF() && CF().available); }
  function uid() { try { var u = CF().currentUser(); return u && u.uid || null; } catch (e) { return null; } }
  function verified() { try { var u = CF().currentUser(); return !!(u && u.emailVerified); } catch (e) { return false; } }
  /* LOGOUT1 (21 oct 2026) — solo con alguien DENTRO de la app y que sea la
     misma cuenta que la de Firebase. Antes bastaba Firebase: tras «Tanca la
     sessió» (que no salía de Firebase) la sync seguía viva con la pantalla de
     entrar delante, bajaba los datos de salud al espacio 'anon' del móvil y
     podía subir a la nube lo que hubiera en 'anon'. */
  function localOk() {
    try {
      var a = JSON.parse(localStorage.getItem('cf_auth_v1'));
      if (!a) return false;
      var le = String(a.email || '').toLowerCase().trim();
      var u = CF().currentUser(), fe = String((u && u.email) || '').toLowerCase().trim();
      return !le || !fe || le === fe;
    } catch (e) { return false; }
  }
  function active() { return usable() && !!uid() && verified() && localOk(); }

  /* setItem original (para escribir valores bajados SIN disparar el interceptor) */
  var rawSet = window.localStorage.setItem.bind(window.localStorage);

  function own(o, k) { return Object.prototype.hasOwnProperty.call(o, k); }
  function safeGet(k) { try { return localStorage.getItem(k); } catch (e) { return null; } }
  function loadMap(key) {
    try { var m = JSON.parse(localStorage.getItem(key)); return (m && typeof m === 'object') ? m : {}; } catch (e) { return {}; }
  }
  function saveMap(key, m) { try { rawSet(key, JSON.stringify(m)); } catch (e) {} }
  function byteLen(s) { try { return new Blob([s]).size; } catch (e) { return (s || '').length; } }

  /* nowMillis SIN Date.now directo (el arnés de test lo puede inyectar); en el
     navegador usamos el reloj real. */
  /* A9 bis: window.CFClock, no el nombre suelto: fuera del navegador (bancos con new Function) el nombre
     suelto no existe y caía siempre en Date.now(), así que los bancos no controlaban la hora de los cambios.
     Igual que firebase-chat.js / friends.js. En la app es lo mismo. */
  function now() { try { return (window.CFClock && window.CFClock.now && window.CFClock.now()) || Date.now(); } catch (e) { return Date.now(); } }

  /* ---- A9 bis · huellas ------------------------------------------------
     cyrb53: huella rápida de 53 bits de un texto. Solo compara versiones de LA
     MISMA caja en el mismo aparato; no es seguridad. */
  function cyrb53(str) {
    var h1 = 0xdeadbeef, h2 = 0x41c6ce57, i, ch;
    for (i = 0; i < str.length; i++) {
      ch = str.charCodeAt(i);
      h1 = Math.imul(h1 ^ ch, 2654435761);
      h2 = Math.imul(h2 ^ ch, 1597334677);
    }
    h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507);
    h1 ^= Math.imul(h2 ^ (h2 >>> 13), 3266489909);
    h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507);
    h2 ^= Math.imul(h1 ^ (h1 >>> 13), 3266489909);
    return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36);
  }
  function hstr(s) { return s == null ? '-' : 'h' + cyrb53(String(s)); }            /* huella de una caja entera */
  function hv(v) { return v === undefined ? null : 'h' + cyrb53(JSON.stringify(v)); } /* huella de una entrada */
  function isPlainObj(o) { return !!o && typeof o === 'object' && !Array.isArray(o); }
  function parseObj(s) {
    if (s == null) return null;
    try { var o = JSON.parse(s); return isPlainObj(o) ? o : null; } catch (e) { return null; }
  }
  /* huellas de las entradas de la base. Si la entrada es un objeto (un día del diario), también las de sus
     campos: { entrada: { h: huella, f: { campo: huella } } }; si no, { entrada: huella } (H1 de la revisión) */
  function topHashes(s) {
    var o = parseObj(s); if (!o) return null;
    var r = {};
    Object.keys(o).forEach(function (k) {
      var v = o[k];
      if (isPlainObj(v)) { var f = {}; Object.keys(v).forEach(function (q) { f[q] = hv(v[q]); }); r[k] = { h: hv(v), f: f }; }
      else r[k] = hv(v);
    });
    return r;
  }
  function entryHash(e) { return e == null ? null : (typeof e === 'object' ? e.h : e); }

  /* ---- FB13: cajas con FOTO que va a Storage (no como base64 en Firestore) --
     Para cf_health_card_v1: la imagen base64 se sube a Storage (users/{uid}/
     health/card/main.jpg) y en Firestore va SOLO la URL (`photoUrl`). Así el doc
     no infla ni choca con el límite de 1 MiB. El localStorage local NO se toca
     (sigue con la foto base64 → la tarjeta se ve OFFLINE en emergencias). */
  var CARD_KEY = 'cf_health_card_v1';
  var CARD_PHOTO_PATH = 'card/main.jpg';
  function photosReady() { return !!(window.CFPhotos && CFPhotos.available && CFPhotos.active && CFPhotos.active()); }
  function photoUrlIn(V) {
    var c = parseObj(V);
    return (c && typeof c.photo === 'string' && c.photo.indexOf('http') === 0) ? c.photo : null;
  }

  /* A9 bis · la MISMA foto que ya está en la nube no se vuelve a subir. Antes se subía en cada
     arranque, y una copia vieja podía pisar en main.jpg la foto nueva del otro móvil (R4 de la
     revisión del 5 nov). Se reutiliza la URL si la foto de aquí no ha cambiado desde la base y la
     de la nube tampoco. */
  function reusablePhotoUrl(base, photo, Cl) {
    var bk = loadMap(KEYS_KEY)[base], al = loadMap(ALIAS_KEY)[base], co = parseObj(Cl);
    if (!bk || !al || !co || typeof co.photo !== 'string' || co.photo.indexOf('http') !== 0) return null;
    if (bk.photo !== hv(photo)) return null;          /* la foto de aquí cambió desde la base: hay que subirla */
    if (hv(co.photo) !== al.photo) return null;       /* la de la nube ya no es la de la base */
    return co.photo;
  }

  /* value LOCAL → value para la NUBE (sube la foto si hace falta). Devuelve
     Promise<{value, url}>. Si algo falla, devuelve el value original (el guardia
     de tamaño decidirá) — nunca rompe la sincronización de las demás. */
  function cloudValueFor(base, val, Cl) {
    if (base !== CARD_KEY || !photosReady()) return Promise.resolve({ value: val, url: null });
    var card = parseObj(val);
    if (!card) return Promise.resolve({ value: val, url: null });
    var photo = card.photo;
    if (!photo) {                                   /* sin foto → borra el objeto en Storage */
      try { CFPhotos.del(CARD_PHOTO_PATH); } catch (e) {}
      var c0 = Object.assign({}, card); delete c0.photo; c0.photoUrl = null;
      return Promise.resolve({ value: JSON.stringify(c0), url: null });
    }
    if (String(photo).indexOf('http') === 0) {      /* ya es URL (bajada de otro móvil) → no re-subir */
      var c1 = Object.assign({}, card); c1.photo = null; c1.photoUrl = photo;
      return Promise.resolve({ value: JSON.stringify(c1), url: photo });
    }
    if (String(photo).indexOf('data:') === 0) {     /* base64 → sube a Storage, guarda solo la URL */
      var reuse = reusablePhotoUrl(base, photo, Cl);
      if (reuse) {
        var c3 = Object.assign({}, card); c3.photo = null; c3.photoUrl = reuse;
        return Promise.resolve({ value: JSON.stringify(c3), url: reuse });
      }
      return CFPhotos.putDataURL(CARD_PHOTO_PATH, photo).then(function (r) {
        if (r && r.ok && r.url) {
          var c2 = Object.assign({}, card); c2.photo = null; c2.photoUrl = r.url;
          return { value: JSON.stringify(c2), url: r.url };
        }
        return { value: val, url: null };           /* subida falló → deja el value original */
      }).catch(function () { return { value: val, url: null }; });
    }
    return Promise.resolve({ value: val, url: null });
  }

  /* transforma el value BAJADO de la nube → value LOCAL (URL lista para <img>) */
  function toLocalValue(base, value) {
    if (base !== CARD_KEY || value == null) return value;
    var card; try { card = JSON.parse(value); } catch (e) { return value; }
    if (card && typeof card === 'object' && card.photoUrl && !card.photo) {
      card.photo = card.photoUrl;                   /* la UI pinta <img src={photo}> con la URL */
      return JSON.stringify(card);
    }
    return value;
  }

  /* ---- A9 bis · estado de cada caja en este aparato --------------------- */
  function baseKnown(base) { return own(loadMap(HASH_KEY), base); }
  /* true = cambiada aquí desde la base · false = igual que la base · null = sin base (motor de antes) */
  function isDirty(base, L) {
    var hs = loadMap(HASH_KEY);
    if (!own(hs, base)) return null;
    return hstr(L) !== hs[base];
  }
  /* la hora del cambio se guarda solo con una cuenta de nube puesta; sin ella (al abrir, antes de
     que Firebase recupere la sesión, o mientras se BORRA la cuenta y se vacía el móvil) se queda en
     memoria: así el borrado de cuenta no deja en el móvil un resto con su espacio (M15). */
  var memEdit = {};
  function editOf(base) { return Math.max(loadMap(EDIT_KEY)[base] || 0, memEdit[base] || 0); }
  function noteEdit(base) {
    if (!uid()) { memEdit[base] = now(); return; }
    var e = loadMap(EDIT_KEY); e[base] = now(); saveMap(EDIT_KEY, e);
  }
  /* 🔒 Solo se BORRA en la nube lo que la app borró aquí de verdad (removeItem). Una caja que «no está» en el
     móvil por otro motivo (no se pudo guardar, otra clave, almacenamiento vaciado) se vuelve a bajar de la nube,
     nunca se borra allí (H2-b de la revisión: con el almacenamiento lleno se borraba la caja de la nube). */
  /* sin cuenta de nube todavía (al abrir, antes de que Firebase recupere la sesión) el borrado se apunta en
     memoria y se guarda al entrar (N2 de la 2.ª revisión: si no, resucitaba). Sin sesión LOCAL (cf_auth_v1)
     no se apunta nada: es borrar la cuenta y vaciar el móvil, no borrar datos. */
  var memDel = {};
  function localSession() { try { return !!JSON.parse(localStorage.getItem('cf_auth_v1')); } catch (e) { return false; } }
  function markDeleted(base, on) {
    if (on && !uid()) { if (localSession()) memDel[base] = now(); return; }
    if (!on) delete memDel[base];
    var d = loadMap(DELS_KEY);
    if (on) d[base] = now(); else if (own(d, base)) delete d[base]; else return;
    saveMap(DELS_KEY, d);
  }
  function deletedHere(base) { return own(loadMap(DELS_KEY), base) || own(memDel, base); }
  /* al entrar la sesión de nube: lo apuntado en memoria pasa a guardarse (borrados y horas de los cambios) */
  function persistMem() {
    var k, d = loadMap(DELS_KEY), e = loadMap(EDIT_KEY), cd = false, ce = false;
    for (k in memDel) if (own(memDel, k)) { d[k] = memDel[k]; cd = true; }
    for (k in memEdit) if (own(memEdit, k) && !(e[k] >= memEdit[k])) { e[k] = memEdit[k]; ce = true; }
    if (cd) saveMap(DELS_KEY, d);
    if (ce) saveMap(EDIT_KEY, e);
    memDel = {};
  }
  /* la caja queda AL DÍA con la nube: V es su valor local, ts el de su versión en la nube.
     Se relee cada mapa justo antes de escribirlo (FB22: nunca una copia leída antes de esperar). */
  /* keepEdit: la app ya ha vuelto a cambiar la caja sobre esta base → se conserva la hora de ese cambio */
  function setBase(base, V, ts, cloudPhotoUrl, keepEdit) {
    var meta = loadMap(META_KEY), hs = loadMap(HASH_KEY), ks = loadMap(KEYS_KEY), al = loadMap(ALIAS_KEY), ed = loadMap(EDIT_KEY);
    if (ts != null) meta[base] = ts; else delete meta[base];
    hs[base] = hstr(V);
    var t = topHashes(V);
    if (t) ks[base] = t; else delete ks[base];
    if (base === CARD_KEY) {
      var u = cloudPhotoUrl || photoUrlIn(V);
      if (u) al[base] = { photo: hv(u) }; else delete al[base];
    }
    if (!keepEdit) { delete ed[base]; delete memEdit[base]; }
    saveMap(META_KEY, meta); saveMap(HASH_KEY, hs); saveMap(KEYS_KEY, ks); saveMap(ALIAS_KEY, al); saveMap(EDIT_KEY, ed);
    if (!keepEdit) markDeleted(base, false);        /* al día con la nube: ya no queda ningún borrado pendiente */
  }
  /* lo de aquí que PIERDE un choque no se tira sin más: se guarda en el móvil (los 5 últimos, hasta 30 KB
     cada uno; si es más grande, solo su huella y su tamaño). No sube a ninguna parte. */
  function keepLost(base, L, cloudTs) {
    if (L == null) return;
    try {
      var list = JSON.parse(localStorage.getItem(CONFLICTS_KEY) || '[]');
      if (!Array.isArray(list)) list = [];
      var e = { caja: base, a: now(), editado: editOf(base), nube: cloudTs || 0 };
      if (String(L).length <= CONFLICT_MAX_BYTES) e.valor = String(L); else { e.huella = hstr(L); e.tam = String(L).length; }
      list.push(e);
      while (list.length > CONFLICTS_MAX) list.shift();
      rawSet(CONFLICTS_KEY, JSON.stringify(list));
    } catch (x) {}
    try { console.warn('[CFSync] "' + base + '": un cambio de aquí perdió frente a uno más nuevo de la nube (guardado en ' + CONFLICTS_KEY + ')'); } catch (x2) {}
  }
  /* aplica un valor bajado y comprueba que SE GUARDÓ (con el almacenamiento lleno, setItem falla en silencio) */
  function applyOk(fullKey, value) {
    applyDown(fullKey, value);
    if (safeGet(fullKey) === value) return true;
    try { console.warn('[CFSync] no se pudo guardar "' + baseOf(fullKey) + '" en este móvil (¿almacenamiento lleno?) — no se da por sincronizada'); } catch (e) {}
    return false;
  }

  /* ---- A9 bis · juntar dos copias de una caja-objeto ----------------------
     bk = huellas de las entradas de la BASE (null = sin base: unión).
     Por cada entrada: si solo cambió un lado desde la base, gana ese lado (también
     si lo que hizo fue BORRARLA); si cambiaron los dos, gana el cambio más
     reciente (localWins). Sin base: unión, y en un choque gana la nube.
     aliases: para la foto de la tarjeta, la huella de su URL en la nube (la misma
     foto vive aquí como base64 y en la nube como URL). */
  /* deep = true en el primer nivel: si los dos lados cambiaron la MISMA entrada y las dos son objetos (un
     día del diario), se juntan sus CAMPOS con las huellas de campo de la base (H1 de la revisión: el relleno
     de Health Sync de hoy ya no se lleva el día entero que se apuntó en el otro móvil).
     st.perdidos cuenta lo de aquí que pierde en un choque (va a la caja de conflictos). */
  function mergeLevel(bk, Lo, Co, localWins, aliases, deep, st) {
    var out = {}, keys = [], seen = {};
    Object.keys(Co).forEach(function (k) { if (!seen[k]) { seen[k] = 1; keys.push(k); } });
    Object.keys(Lo).forEach(function (k) { if (!seen[k]) { seen[k] = 1; keys.push(k); } });
    keys.forEach(function (k) {
      var inL = own(Lo, k), inC = own(Co, k);
      var hl = inL ? hv(Lo[k]) : null, hc = inC ? hv(Co[k]) : null;
      var pick, both = inL && inC && isPlainObj(Lo[k]) && isPlainObj(Co[k]);
      if (hl === hc) pick = 'L';
      else if (bk) {
        var be = own(bk, k) ? bk[k] : null;
        var hb = entryHash(be);
        var alt = (aliases && own(aliases, k)) ? aliases[k] : null;
        var lSame = hl === hb || (alt != null && hl === alt);
        var cSame = hc === hb || (alt != null && hc === alt);
        if (lSame && !cSame) pick = 'C';
        else if (cSame && !lSame) pick = 'L';
        else if (lSame && cSame) pick = 'L';       /* la misma cosa en dos formas (foto base64 / URL): la de aquí */
        else if (deep && both) { out[k] = mergeLevel((be && typeof be === 'object') ? be.f : {}, Lo[k], Co[k], localWins, null, false, st); return; }
        else { pick = localWins ? 'L' : 'C'; if (!localWins && st) st.perdidos++; }
      } else {                                      /* sin base: unión; si los dos tienen la entrada, se juntan sus campos */
        if (!inL) pick = 'C';
        else if (!inC) pick = 'L';
        else if (deep && both) { out[k] = mergeLevel(null, Lo[k], Co[k], false, null, false, st); return; }
        else { pick = 'C'; if (st) st.perdidos++; }
      }
      if (pick === 'L') { if (inL) out[k] = Lo[k]; }
      else if (inC) out[k] = Co[k];
    });
    return out;
  }

  /* ---- A9 bis · qué hacer con una caja cambiada aquí (o sin base) a la vista de la nube ----
     C = doc de la nube (o null) · Cl = su valor en forma LOCAL.
     Devuelve { write: valorLocal } | { del: true } | { apply: valorLocal } | { same: true } */
  function resolve(base, L, C, Cl, force) {
    if (force) return L != null ? { write: L } : { same: true };
    if (Cl != null && L === Cl) return { same: true };
    if (Cl == null) return L != null ? { write: L } : { same: true };   /* la nube no la tiene: sube */
    var cloudTs = C.ts || 0;
    var meta = loadMap(META_KEY)[base] || 0;
    var known = baseKnown(base);
    var cloudMoved = cloudTs > meta;
    var localWins = known && editOf(base) > cloudTs;
    if (L == null) {
      /* solo es un borrado si la APP la borró aquí; si no, falta por otra causa y se vuelve a bajar */
      if (!known || !deletedHere(base)) return { apply: Cl };
      return (!cloudMoved || localWins) ? { del: true } : { apply: Cl };
    }
    /* 🔒 FB22 — la marca de la bienvenida solo va HACIA DELANTE: un «0» provisional de un
       móvil nuevo nunca deshace un «1». */
    if (base === 'cf_onboarded_v1' && (L === '1' || Cl === '1')) return L === '1' ? { write: '1' } : { apply: Cl };
    var nubeQuieta = !cloudMoved && (known || meta > 0);
    /* 🙋 PERMISOS (revisión v3.7, 8 nov 2026): la HORA no basta para saber si la nube sigue en la base. Otro móvil con
       el reloj ATRASADO pudo escribir un «no» con un ts menor que nuestra base: la nube cambió de valor sin «moverse»,
       y antes subía lo de aquí encima (un «sí» pendiente tapaba ese «no»). En un permiso, la nube solo está quieta si
       además su VALOR es el de la base; si no, decide la regla de abajo (gana el «no»). */
    if (nubeQuieta && CONSENT[base] && known && hstr(Cl) !== loadMap(HASH_KEY)[base]) nubeQuieta = false;
    if (nubeQuieta) return { write: L };         /* la nube sigue en la base: lo de aquí es lo nuevo */
    var Lo = parseObj(L), Co = parseObj(Cl);
    /* 🙋 S1 · el permiso cambiado en los DOS lados (aquí y en la nube) no se junta: se queda UNA de las dos elecciones.
       · si no coinciden, GANA EL «NO»: retirar el permiso tiene que valer siempre (RGPD art. 7.3) y la hora (ts) de
         cada móvil puede estar mal, así que no decide; si el «sí» era lo último, la persona lo vuelve a marcar;
       · si coinciden, la más reciente por su ts (sin ts, la regla de siempre); sin base, la de la nube;
       · lo que no se entiende no se sube (si es lo de aquí, la nube; si es lo de la nube, lo de aquí).
       Lo que pierde se guarda, como en cualquier choque, en cf_sync_conflicts_v1 (lost). */
    if (CONSENT[base] && (Lo || Co)) {
      if (!Lo) return { apply: Cl, lost: true };
      if (!Co) return { write: L };
      var lSi = CONSENT[base](Lo), cSi = CONSENT[base](Co);
      if (lSi !== cSi) return lSi ? { apply: Cl, lost: true } : { write: L };
      if (!known) return { apply: Cl, lost: true };
      var lTs = typeof Lo.ts === 'number' ? Lo.ts : null, cTs = typeof Co.ts === 'number' ? Co.ts : null;
      return ((lTs != null && cTs != null) ? lTs > cTs : localWins) ? { write: L } : { apply: Cl, lost: true };
    }
    if (Lo && Co) {
      var st = { perdidos: 0 };
      var M = mergeLevel(known ? (loadMap(KEYS_KEY)[base] || null) : null, Lo, Co, localWins, loadMap(ALIAS_KEY)[base] || null, true, st);
      var hM = hv(M);
      if (hM === hv(Co)) return { apply: Cl, lost: st.perdidos > 0 };
      if (hM === hv(Lo)) return { write: L };
      return { write: JSON.stringify(M), lost: st.perdidos > 0 };
    }
    return localWins ? { write: L } : { apply: Cl, lost: true };
  }

  /* ---- interceptor de escrituras de la app ----------------------------- */
  var pending = {};   /* fullKey → { force } */
  var timer = null;
  var syncing = false;
  /* arranca la sync (listener + refresh de token) de forma perezosa si aún no
     está activa — cubre el caso de que onState no se re-dispare tras verificar */
  function maybeStart() { if (active() && !syncing) { try { startSync(); } catch (e) {} } }
  function queue(k, opts) {
    var cur = pending[k] || {};
    pending[k] = { force: !!(cur.force || (opts && opts.force)) };
  }
  function scheduleFlush() {
    maybeStart();
    if (timer) return;
    timer = setTimeout(function () { timer = null; flushNow(); }, DEBOUNCE_MS);
  }
  function flushNow() {
    var ks = Object.keys(pending), ps = pending; pending = {};
    return Promise.all(ks.map(function (k) { return syncBox(k, ps[k]); }));
  }
  function scanLocal(fn) {
    try {
      for (var i = 0; i < localStorage.length; i++) {
        var k = localStorage.key(i);
        if (k && isHealthKey(k) && mine(k)) fn(k, baseOf(k));
      }
    } catch (e) {}
  }
  /* todo lo cambiado aquí que no ha subido: lo que hay en el móvil con otra huella, lo que aún NO tiene huella
     (motor de antes, caja nueva: se mira contra la nube una vez; H3 de la revisión) y lo BORRADO aquí */
  function queueDirty() {
    var seen = {};
    scanLocal(function (k, base) { seen[base] = true; if (isDirty(base, safeGet(k)) !== false) queue(k); });
    try {
      /* lo que tenía base y ya no está en el móvil: si la app lo BORRÓ, se borra en la nube (con condición);
         si falta por otra causa, resolve() lo vuelve a bajar */
      Object.keys(loadMap(HASH_KEY)).forEach(function (base) {
        if (!HEALTH_SET[base] || seen[base]) return;                  /* sigue en el móvil con otra clave: no falta */
        var k = localKeyOf(null, base);
        if (safeGet(k) == null && isDirty(base, null) === true) queue(k);
      });
    } catch (e) {}
  }

  var _applying = false;   /* true mientras aplicamos valores BAJADOS (no reenviar) */
  var origSet = window.localStorage.setItem;
  var origRemove = window.localStorage.removeItem;
  /* A9 bis · solo cuenta como cambio lo que CAMBIA el valor: la pantalla de Medicación reescribe
     su caja al montarse con lo mismo que había, y eso subía la copia vieja (R6). */
  function noteLocalChange(k) { noteEdit(baseOf(k)); queue(k); scheduleFlush(); }
  try {
    window.localStorage.setItem = function (k, v) {
      var watch = !_applying && isHealthKey(k) && mine(k);
      var prev = watch ? safeGet(k) : null;
      var r = origSet.apply(this, arguments);
      if (watch && prev !== String(v)) { if (prev === null) markDeleted(baseOf(k), false); noteLocalChange(k); }
      return r;
    };
    window.localStorage.removeItem = function (k) {
      var watch = !_applying && isHealthKey(k) && mine(k);
      var prev = watch ? safeGet(k) : null;
      var r = origRemove.apply(this, arguments);
      if (watch && prev !== null) { markDeleted(baseOf(k), true); noteLocalChange(k); }
      return r;
    };
  } catch (e) { try { console.warn('[CFSync] no pude interceptar localStorage'); } catch (e2) {} }

  /* aplica un valor bajado de la nube al localStorage SIN reenviarlo */
  function applyDown(fullKey, value) {
    _applying = true;
    try { if (value == null) localStorage.removeItem(fullKey); else localStorage.setItem(fullKey, value); }
    catch (e) {}
    _applying = false;
    /* avisa a la app para que repinte (usa el mismo evento 'storage' que ya escucha) */
    try { window.dispatchEvent(new Event('cf-sync-pulled')); } catch (e) {}
    try { window.dispatchEvent(new Event('storage')); } catch (e) {}
  }

  /* ---- A9 bis · subir una caja: leer la nube, decidir, escribir si nadie escribió en medio ---- */
  var inflight = {}, again = {};
  var lastCloud = {}, cloudSeen = false;   /* lo último que trajo el listener (solo para bancos sin lectura) */
  var retryTimer = null, retryDelay = RETRY_MIN;

  function retryLater() {
    if (retryTimer) return;
    retryTimer = setTimeout(function () { retryTimer = null; if (!active()) return; queueDirty(); flushNow(); }, retryDelay);
    try { if (retryTimer && retryTimer.unref) retryTimer.unref(); } catch (e) {}
    retryDelay = Math.min(retryDelay * 2, RETRY_MAX);
  }
  function markAgain(base, fullKey, opts) {
    var a = again[base] || {};
    a.key = fullKey; a.force = !!(a.force || (opts && opts.force));
    again[base] = a;
  }

  function readCloud(path, base) {
    var S = ST();
    if (S.getExists) {
      return Promise.resolve(S.getExists(path)).then(function (r) { return r || { ok: false, code: 'unknown' }; },
        function () { return { ok: false, code: 'unknown' }; });
    }
    if (S.get) {
      return Promise.resolve(S.get(path)).then(function (d) { return { ok: true, exists: !!d, data: d || null }; },
        function () { return { ok: false, code: 'unknown' }; });
    }
    if (!cloudSeen) return Promise.resolve({ ok: false, code: 'unavailable' });
    var d0 = lastCloud[base] || null;
    return Promise.resolve({ ok: true, exists: !!d0, data: d0 });
  }
  /* escribe SOLO si el doc de la nube sigue siendo el que se leyó (transacción en CFStore) */
  function writeIfUnchanged(path, doc, C) {
    var S = ST();
    if (S.setIfNotNewer && !(C && !(C.ts > 0))) return Promise.resolve(S.setIfNotNewer(path, doc, C ? C.ts : 0));
    return Promise.resolve(S.set(path, doc, { overwrite: true }));   /* sin transacción (o doc sin ts): como antes */
  }
  /* borra SOLO si el doc sigue siendo el que se leyó: un borrado decidido con una copia vieja (sin red) no se
     lleva lo nuevo del otro móvil al volver la red (H5 de la revisión) */
  function delIfUnchanged(path, C) {
    var S = ST();
    if (S.delIfNotNewer && C && C.ts > 0) return Promise.resolve(S.delIfNotNewer(path, C.ts));
    return Promise.resolve(S.del(path));
  }

  function syncBox(fullKey, opts) {
    opts = opts || {};
    if (!active() || !mine(fullKey)) return Promise.resolve();   /* CHAT1: nunca la caja de otra cuenta del móvil */
    var base = baseOf(fullKey);
    if (inflight[base]) { markAgain(base, fullKey, opts); return inflight[base]; }
    var p = syncLoop(fullKey, base, opts, 0).then(null, function (e) {
      try { console.warn('[CFSync] "' + base + '": ' + (e && e.message)); } catch (x) {}
    }).then(function () {
      delete inflight[base];
      var a = again[base]; delete again[base];
      /* otra vuelta, pero ESPERANDO como cualquier cambio (antes salía al instante: al escribir una nota
         eran cientos de lecturas por minuto — H6 y H2-c de la revisión) */
      if (a) { queue(a.key || fullKey, { force: a.force }); scheduleFlush(); }
    });
    inflight[base] = p;
    return p;
  }

  function refreshThen(fullKey, base, opts, round) {
    /* rechazo por reglas: el token puede llevar claims viejos (email_verified
       tras verificar una cuenta nueva). Refresca el token y reintenta 1 vez. */
    try { console.warn('[CFSync] rechazado (permission-denied) — refresco token y reintento'); } catch (e) {}
    return Promise.resolve(CF().refreshToken()).then(function () {
      return syncLoop(fullKey, base, { force: opts.force, retried: true }, round);
    });
  }

  function syncLoop(fullKey, base, opts, round) {
    var L = safeGet(fullKey);
    if (!opts.force && isDirty(base, L) === false) return Promise.resolve();   /* sin cambios aquí: nada que subir */
    var path = 'users/' + uid() + '/health/' + docIdFor(fullKey);
    return readCloud(path, base).then(function (rc) {
      if (!active() || !mine(fullKey)) return null;
      if (!rc || !rc.ok) {
        if (rc && String(rc.code).indexOf('permission-denied') >= 0 && !opts.retried) return refreshThen(fullKey, base, opts, round);
        retryLater(); return null;                                  /* sin red: sigue pendiente (lo recuerda su huella) */
      }
      /* si la app la cambió mientras se leía la nube, se decide con lo de AHORA y la misma lectura (la
         escritura sigue siendo condicional). Antes se dejaba para otra vuelta, y tecleando a ritmo constante
         la nota no subía hasta parar (h9-b de la 2.ª revisión). */
      L = safeGet(fullKey);
      if (!opts.force && isDirty(base, L) === false) return null;
      var C = rc.exists ? (rc.data || null) : null;
      var cloudTs = C ? (C.ts || 0) : 0;
      var Cl = (C && C.key) ? toLocalValue(base, C.value) : null;
      var plan = resolve(base, L, C, Cl, !!opts.force);

      if (plan.same) { setBase(base, L, Cl != null ? cloudTs : null, photoUrlIn(Cl)); return null; }

      if (plan.apply !== undefined) {                               /* gana la nube */
        if (plan.lost) keepLost(base, L, cloudTs);
        /* H2: si no se pudo guardar aquí (almacenamiento lleno), ni base nueva ni repetir al instante */
        if (plan.apply !== L && !applyOk(fullKey, plan.apply)) { retryLater(); return null; }
        setBase(base, plan.apply, cloudTs);
        /* M1 (2.ª revisión): un PERMISO que cambia aquí al decidir el choque avisa a su motor (ficha, torneo), que lo
           vuelve a mirar; no es una foto del servidor entera, así que no cuenta como «ya he visto la nube» */
        if (CONSENT[base] && plan.apply !== L) { try { window.dispatchEvent(new CustomEvent('cf-sync-permiso', { detail: { key: base } })); } catch (e) {} }
        return null;
      }

      if (plan.del) {                                               /* la app la borró aquí */
        return delIfUnchanged(path, C).then(function (r) {
          if (r && r.ok && r.skipped) {                             /* la nube cambió entretanto: se vuelve a decidir */
            if (round + 1 < MAX_ROUNDS) return syncLoop(fullKey, base, opts, round + 1);
            retryLater(); return null;
          }
          if (!r || r.ok === false) { retryLater(); return null; }
          if (base === CARD_KEY) { try { if (photosReady()) CFPhotos.del(CARD_PHOTO_PATH); } catch (e) {} }
          if (safeGet(fullKey) == null) setBase(base, null, null); else markAgain(base, fullKey, opts);
          return null;
        });
      }

      var V = plan.write;
      return cloudValueFor(base, V, Cl).then(function (cv) {
        if (byteLen(cv.value) > MAX_BYTES) {
          try { console.warn('[CFSync] "' + base + '" supera ' + MAX_BYTES + ' bytes — NO se sube'); } catch (e) {}
          return null;
        }
        var T = Math.max(now(), cloudTs + 1);
        var doc = { key: base, value: cv.value, ts: T, updatedAt: ST().serverTime() };   /* CHAT1: sin el correo */
        return writeIfUnchanged(path, doc, C).then(function (r) {
          if (r && r.ok && !r.skipped) {
            retryDelay = RETRY_MIN;
            if (plan.lost) keepLost(base, L, cloudTs);
            if (safeGet(fullKey) !== L) {                           /* la app volvió a cambiarla mientras subía */
              /* H4: si se subió tal cual lo de aquí, la base pasa a ser ESO y lo de ahora queda como un cambio
                 sobre ello (la propia escritura ya no parece «la nube se movió», que con relojes desfasados
                 perdía la corrección). Si se subió algo JUNTADO, la base no se mueve: lo de ahora no sale de ahí. */
              if (V === L) setBase(base, V, T, cv.url, true);
              markAgain(base, fullKey, opts); return null;
            }
            if (V !== L && !applyOk(fullKey, V)) { retryLater(); return null; }   /* lo juntado no cupo aquí (H2) */
            setBase(base, V, T, cv.url);
            return null;
          }
          if (r && r.ok && r.skipped) {                             /* alguien escribió entre la lectura y la escritura */
            if (round + 1 < MAX_ROUNDS) return syncLoop(fullKey, base, opts, round + 1);
            retryLater(); return null;
          }
          if (r && String(r.code).indexOf('permission-denied') >= 0 && !opts.retried) return refreshThen(fullKey, base, opts, round);
          retryLater(); return null;
        });
      });
    });
  }

  /* ---- lo que llega de la nube (escucha en vivo) ------------------------ */
  function onCloudDoc(d, deCache) {
    var base = d._id;
    /* CHAT1: una caja que subió aquí OTRA cuenta de un móvil compartido (su `key` lleva otro
       espacio) no es de esta persona: no se aplica, y se repone la propia si la hay. */
    if (d.key && !mine(d.key)) {
      var propia = localKeyOf(null, base);
      if (safeGet(propia) != null) queue(propia, { force: true });
      return;
    }
    if (!d.key) return;
    var cloudTs = d.ts || 0;
    var localTs = loadMap(META_KEY)[base] || 0;
    var known = baseKnown(base);
    var lk = localKeyOf(d, base);
    var incoming = toLocalValue(base, d.value);                     /* FB13: URL de foto lista para <img> */
    /* nada más nuevo que la base de aquí… salvo un PERMISO cuyo VALOR cambió en la nube sin que su hora avanzara (un
       escritor que no la adelanta: otra versión de la app, o la baja del servidor de antes del 8 nov). Revisión v3.7. */
    /* N2 (3.ª ronda): con una foto de la CACHÉ del aparato, que la nube «cambie de valor sin mover la hora» es lo normal (es lo
       que vio la última vez, más viejo que su base): solo una foto del SERVIDOR puede probar ese cambio */
    if (known && !(cloudTs > localTs) && !(!deCache && CONSENT[base] && hstr(incoming) !== loadMap(HASH_KEY)[base])) return;
    var L = safeGet(lk);
    /* 🙋 M1 (2.ª revisión de los motores v3.7, 8 nov 2026): un PERMISO que la nube dice «no» y aquí «sí» (con base o sin
       ella, cambiado aquí o no) NO se deja en cola: la regla CONSENT ya sabe que gana el «no», así que se aplica YA y el
       aviso 'cf-sync-cloud' que sale al acabar esta foto ve el valor final (antes lo decidía syncLoop 1,5 s después, sin
       avisar, y la fila del torneo se quedaba publicada). Lo de aquí se guarda, como en cualquier choque, en
       cf_sync_conflicts_v1. Un «sí» que llega con un «no» aquí sigue el camino de siempre (se decide leyendo la nube). */
    if (!deCache && CONSENT[base] && L != null && L !== incoming) {    /* N2: el atajo, solo con fotos del servidor */
      var Lp = parseObj(L), Cp = parseObj(incoming);
      if (Lp && Cp && CONSENT[base](Lp) && !CONSENT[base](Cp)) {
        /* N1 (3.ª ronda): solo se guarda como «perdido» lo que se cambió AQUÍ; un «sí» de siempre no perdió nada y ocuparía
           uno de los huecos de cf_sync_conflicts_v1 (echaría una nota del diario que sí se perdió) */
        if (isDirty(base, L) !== false) keepLost(base, L, cloudTs);
        if (applyOk(lk, incoming)) setBase(base, incoming, cloudTs);
        return;
      }
    }
    if (!known) {                                                   /* sin huella: motor de antes o móvil nuevo */
      if (L === incoming) { setBase(base, L, cloudTs, photoUrlIn(incoming)); return; }
      if (L == null) { if (applyOk(lk, incoming)) setBase(base, incoming, cloudTs); return; }   /* H2 */
      if (localTs > 0 && cloudTs <= localTs) {                      /* la nube no se movió: lo de aquí es un cambio sin subir */
        setBase(base, incoming, cloudTs); queue(lk); return;
      }
      queue(lk); return;                                            /* la nube se movió: se decide leyéndola */
    }
    if (L === incoming) { setBase(base, L, cloudTs, photoUrlIn(incoming)); return; }
    if (isDirty(base, L) === false) {                               /* sin cambios aquí: gana la nube */
      /* 🔒 FB22 — la marca de la bienvenida solo va HACIA DELANTE. Un móvil nuevo
         escribe un «0» provisional al iniciar sesión (enterReturning) y puede subirlo
         antes de haber visto la nube; ese «0» nunca deshace aquí un «1»: se ignora y
         se vuelve a subir el «1» para curar la nube. */
      if (base === 'cf_onboarded_v1' && L === '1') { queue(lk, { force: true }); return; }
      if (applyOk(lk, incoming)) setBase(base, incoming, cloudTs);  /* H2: lo que no se pudo guardar no se da por al día */
      return;
    }
    queue(lk);                                                      /* cambiada aquí Y en la nube: se juntan */
  }

  /* ---- reconciliación al iniciar sesión + escucha en vivo -------------- */
  var colUnsub = null;
  function startSync() {
    if (!active()) return;
    var u = uid();
    syncing = true;
    if (colUnsub) { try { colUnsub(); } catch (e) {} colUnsub = null; }
    cloudSeen = false; lastCloud = {};
    persistMem();                                   /* N2: lo borrado/cambiado antes de recuperar la sesión */

    /* 0) refresca el ID token para que las reglas vean email_verified al día
          (cuenta recién verificada) antes de la primera subida */
    try { CF().refreshToken(); } catch (e) {}

    /* 1) escucha la colección de salud en la nube */
    colUnsub = ST().onCol('users/' + u + '/health', function (docs, snap) {
      if (!active()) return;                          /* LOGOUT1: la cuenta local ya no está (o es otra): no se baja nada a 'anon' */
      var lc = {};
      (docs || []).forEach(function (d) { if (d && d._id) lc[d._id] = d; });
      lastCloud = lc; cloudSeen = true;
      var deCache = !!(snap && snap.metadata && snap.metadata.fromCache);
      (docs || []).forEach(function (d) { if (d && d._id) { try { onCloudDoc(d, deCache); } catch (e) {} } });
      /* A5 (8 nov 2026): UN aviso por foto de la nube, cuando ya están aplicadas TODAS sus cajas (el de cada caja,
         'cf-sync-pulled', sale a mitad: el perfil antes que su permiso). Lo usan cf-profile-share.js y
         firebase-steps-board.js para no publicar con un permiso viejo de este aparato.
         M2 (2.ª revisión): detail.fromCache dice si la foto salió de la CACHÉ del aparato (lo que vio la última vez) o del
         servidor; un «sí» solo se publica tras una foto del servidor. */
      try { window.dispatchEvent(new CustomEvent('cf-sync-cloud', { detail: { fromCache: deCache } })); } catch (e) {}
      if (Object.keys(pending).length) scheduleFlush();
    }, null, { includeMetadataChanges: true });

    /* 2) A9 bis: al arrancar se mira SOLO lo cambiado aquí sin subir y lo que aún no tiene huella (antes:
          subían TODAS las cajas a ciegas). Lo segundo, una vez: no depende de que el SDK avise de una foto
          del servidor, que no avisa si la caché ya traía lo mismo (H3 de la revisión). */
    queueDirty();
    scheduleFlush();
    try { console.log('[CFSync] sincronización de salud ACTIVA para uid', u); } catch (e) {}
  }
  function stopSync() {
    syncing = false;
    if (colUnsub) { try { colUnsub(); } catch (e) {} colUnsub = null; }
  }

  /* arranca/para según el estado de autenticación */
  try {
    CF().onState(function (user) {
      if (user && user.emailVerified) { startSync(); }
      else { stopSync(); }
    });
  } catch (e) {}

  /* N1 de la 2.ª revisión: subir YA, repitiendo mientras queden vueltas (una corrección hecha mientras subía
     el cambio anterior queda como «otra vuelta»; si solo se esperaba al temporizador, al cerrar sesión o pasar
     a segundo plano moría con la recarga). Como mucho 3 vueltas. */
  function pushAll() {
    var vueltas = 0;
    function vuelta() {
      queueDirty();
      return flushNow().then(function () {
        vueltas++;
        if (vueltas < 3 && (Object.keys(pending).length || Object.keys(again).length)) return vuelta();
      });
    }
    return vuelta();
  }

  /* AUDIT1 §15 (8 nov 2026 · decisión 10 del fundador) — ¿queda en este aparato algo de ESTA cuenta que la nube
     aún no tiene? Cuenta con el MISMO criterio que queueDirty (lo que se volvería a subir: una caja con otra
     huella que su base, una caja sin huella, y una caja que la app borró aquí y la nube todavía tiene) y suma
     lo que está en cola, subiendo o esperando otra vuelta. Solo MIRA: no cambia nada ni sube nada.
     «Cerrar sesión y borrar mis datos de este ordenador» (CFAuthFB.logoutFull({ wipeDevice: true })) solo borra
     con un 0. Si algo falla al mirar devuelve -1: quien llama lo trata como «no se sabe» y no borra. A propósito
     NO usa scanLocal, que se traga los errores: un error a medias daría un 0 falso. */
  function unsynced() {
    try {
      var n = Object.keys(pending).length + Object.keys(inflight).length + Object.keys(again).length;
      var seen = {};
      for (var i = 0; i < localStorage.length; i++) {
        var k = localStorage.key(i);
        if (!k || !isHealthKey(k) || !mine(k)) continue;
        var b = baseOf(k);
        seen[b] = true;
        if (isDirty(b, safeGet(k)) !== false) n++;
      }
      Object.keys(loadMap(HASH_KEY)).forEach(function (base) {
        if (!HEALTH_SET[base] || seen[base]) return;
        if (safeGet(localKeyOf(null, base)) == null && isDirty(base, null) === true) n++;
      });
      return n;
    } catch (e) { return -1; }
  }

  /* vaciar lo pendiente antes de cerrar/ocultar la app; reintentar al volver o al recuperar la red */
  try {
    window.addEventListener('pagehide', function () { pushAll(); });
    document.addEventListener('visibilitychange', function () {
      if (document.visibilityState === 'hidden') { pushAll(); }
      else if (document.visibilityState === 'visible' && active()) { queueDirty(); scheduleFlush(); }
    });
    window.addEventListener('online', function () { if (active()) { queueDirty(); scheduleFlush(); } });
  } catch (e) {}

  /* API mínima para depurar / forzar */
  window.CFSync = {
    HEALTH_KEYS: HEALTH_KEYS,
    isHealthKey: isHealthKey,
    baseOf: baseOf,
    active: active,
    /* sube YA todo lo cambiado aquí; devuelve una promesa (LOGOUT1 la espera, con tope) */
    pushNow: pushAll,
    /* AUDIT1 §15: cuántas cajas de esta cuenta tienen aquí algo que la nube no tiene (0 = nada; -1 = no se sabe) */
    unsynced: unsynced,
    _applyDown: applyDown
  };
  try { console.log('[CFSync] motor de salud cargado ·', HEALTH_KEYS.length, 'cajas en la lista blanca'); } catch (e) {}
})();

}catch(e){cfFallo(e)}
try{
/* ===== Firebase · Comunidad en red — POSTS (Fase 3, capa 2) ============
   Capa persistente (webapp/vendor/): sobrevive a los reexports de Claude
   Design. Lleva el FEED de la comunidad a la nube (Firestore) para que los
   posts se vean entre dispositivos/usuarios, SIN reescribir la UI.

   El feed vive en el store en memoria CFPosts (userPosts, addPost, emit),
   declarado en build/posts.js como `const CFPosts` pero expuesto en window vía
   Object.assign(window,{CFPosts,...}); se accede por window.CFPosts / bareword.

   IDENTIDAD (importante): los posts se autoran con el uid LOCAL de la app
   (CFNS.uid()), que NO es el uid de Firebase. Por eso NO se decide "mío" por
   uid: se marca cada post BAJADO de la nube con `_remote:true` y se considera
   propio TODO lo que NO lleve esa marca (todo lo del store del usuario). Así:
     • nunca se pierde un post local (la fusión jamás los descarta),
     • no se re-suben como propios los posts de otros.
   En la nube, la identidad SÍ es el uid de Firebase: el doc lleva authorUid =
   uid de Firebase (lo exigen las reglas) y el filtro de "remotos" compara
   authorUid con el uid de Firebase.

   • PUSH: CFPosts.addPost envuelto → sube los posts propios (no _remote) a
     community_posts/{firebaseUid__id}.
   • PULL: escucha community_posts → inyecta los posts de otros (marcados
     _remote) en CFPosts.userPosts (fusión + dedupe por id) y emit().

   Alcance: posts + likes + comentarios. Chats/bloqueos = capas siguientes.
   ===================================================================== */
(function () {
  'use strict';

  var POSTS_COL = 'community_posts';
  /* FB3 (coste Blaze): el feed NO se suscribe a la colección entera. Bajamos
     solo los N posts más recientes por `ts` (los posts propios son locales y se
     conservan siempre en la fusión). Así el coste de lecturas por sesión queda
     acotado a ~FEED_LIMIT en vez de crecer con el total de posts de la app. */
  var FEED_LIMIT = 150;
  /* FB3b (coste Blaze): el nº de likes de cada post se DENORMALIZA en el propio
     doc del post (campo numérico `likes`, mantenido con FieldValue.increment en un
     batch atómico). Ese contador baja GRATIS con el post en el listener del feed,
     así que YA NO se escucha el grupo global de likes (que costaba O(likes totales
     de la app)). Solo se escuchan MIS likes (where uid==yo) para saber qué
     corazones pintar llenos → coste O(mis likes), diminuto. LIKES_LIMIT queda como
     tope de seguridad de esa consulta acotada a mí. */
  var LIKES_LIMIT = 500;

  function CF() { return window.CFFirebase; }
  function ST() { return window.CFStore; }
  function POSTS() {
    try { if (typeof CFPosts !== 'undefined' && CFPosts) return CFPosts; } catch (e) {}
    try { return window.CFPosts || null; } catch (e) { return null; }
  }
  function usable() { return !!(ST() && ST().available && CF() && CF().available); }
  function uid() { try { var u = CF().currentUser(); return u && u.uid || null; } catch (e) { return null; } }       /* uid de Firebase (nube) */
  function localUid() { try { return (window.CFNS && CFNS.uid && CFNS.uid()) || null; } catch (e) { return null; } } /* uid LOCAL (el que usan posts/likes) */
  function verified() { try { var u = CF().currentUser(); return !!(u && u.emailVerified); } catch (e) { return false; } }
  function active() { return usable() && !!uid() && verified(); }
  function now() { try { return (window.CFClock && CFClock.now && CFClock.now()) || Date.now(); } catch (e) { return Date.now(); } }

  /* propio y sincronizable = post del store, NO remoto y NO un post de DEMO
     (los seeds `seed…` son locales de cada dispositivo; no se suben a la nube). */
  /* 22 jul: un post solo es «mío» si su author (uid local CFNS 'pat:<email>')
     es el de la cuenta ACTIVA — antes cualquier cuenta del dispositivo re-subía
     a la nube los posts locales de las demás (duplicados + resucitar moderados) */
  function isOwn(p) {
    if (!(p && p.id && !p._remote && String(p.id).indexOf('seed') !== 0)) return false;
    try { return !!(p.author && window.CFNS && p.author === CFNS.uid()); } catch (e) { return false; }
  }
  function docIdFor(id) { return uid() + '__' + id; }

  /* Campos publicables de un post en la nube (lista blanca = contrato
     validPostData de firestore.rules, SIN `author`). El `author` local es
     'pat:<email>' / 'doc:<email>' (lleva el email dentro) y NUNCA debe salir del
     dispositivo: la identidad en la nube es authorUid (uid de Firebase, anónimo).
     Mismo saneado explícito que pushComment — nada de Object.assign(p) que
     arrastraría `author` y cualquier campo local. */
  /* MURO1 (18 oct 2026): FUERA `likes` y `comments`. El autor vuelve a subir sus posts
     en cada arranque (pushAllOwn) y su copia local lleva likes:0 → el merge dejaba a 0
     el contador de la nube y se perdían los «me gusta» de los demás (descuadre del 14 oct,
     cal [261]). El contador lo llevan SOLO los batches de like (onlyLikeCountDelta, que
     parte de 0 si el campo no existe). DENTRO los campos del muro nuevo: `image` (la
     foto ya subida: {url,w,h,path}), `lang` (idioma del post) y `cond` («¿Dónde?»). */
  var POST_PUBLIC_KEYS = ['id', 'title', 'body', 'category',
    'name', 'role', 'time', 'initials', 'condTag', 'deleted', 'editedAt', 'image', 'lang', 'cond'];

  /* ---- PUSH: sube un post propio a la nube ----------------------------- */
  function pushPost(p, isRetry) {
    if (!active() || !isOwn(p)) return;
    var data, opts;
    if (p.deleted) {
      /* A6 (auditoría del 5 nov 2026): un post BORRADO subía ENTERO con la marca de borrado
         (título, texto, nombre, foto…) y, como colSet MEZCLA, aunque se quitaran campos se
         quedaban los de antes en la nube: cada móvil verificado lo descargaba y se podía leer.
         Ahora la lápida es MÍNIMA y SUSTITUYE al documento entero (overwrite): solo quién, cuál,
         cuándo y «borrado». Lo mismo cuando el arranque vuelve a subir los posts propios.
         Las reglas (validPostData) solo exigen authorUid. Banco: tools/tests/post-borrado-harness.mjs */
      data = { authorUid: uid(), id: p.id, ts: p.ts || now(), _deleted: true, deleted: true };
      opts = { overwrite: true };
    } else {
      data = { authorUid: uid(), ts: p.ts || now(), _deleted: false };
      POST_PUBLIC_KEYS.forEach(function (k) { if (p[k] !== undefined) data[k] = p[k]; });
    }
    ST().colSet(POSTS_COL, docIdFor(p.id), data, opts).then(function (r) {
      if (r && r.ok) return;
      if (!(r && String(r.code).indexOf('permission-denied') >= 0)) return;
      if (!isRetry) { CF().refreshToken().then(function () { pushPost(p, true); }); return; }
      /* A6 bis (revisión del 5 nov 2026): si el post estaba OCULTO por moderación, las reglas no dejan
         al autor tocarlo (notHidden() en el update) y la lápida se rechaza también tras refrescar el
         token: el texto se quedaba en la nube. El autor SÍ puede borrar su documento (allow delete),
         así que se borra de verdad. En el siguiente arranque la lápida mínima ya entra como alta nueva. */
      if (p.deleted) ST().del(POSTS_COL + '/' + docIdFor(p.id));
    });
  }
  function pushAllOwn() {
    var P = POSTS(); if (!P) return;
    try { (P.userPosts || []).forEach(function (p) { if (isOwn(p)) pushPost(p); }); } catch (e) {}
  }

  /* un doc de la nube → post local marcado como remoto (guarda su id de nube) */
  function toPost(d) {
    var p = Object.assign({}, d);
    p._cid = d._id;                 /* id del doc en community_posts (para likes/comentarios) */
    /* CHAT1 · el autor SÍ viaja: `author` pasa a ser el uid de NUBE del que
       escribió (nunca su 'pat:<email>', que no sale del móvil). Es el mismo
       criterio que ya usaban los comentarios remotos desde julio (ver toComment
       más abajo) y es lo que permite tocar al autor para pedirle amistad
       (CHAT3) y abrir su mini-perfil. isMine() compara contra el uid LOCAL, así
       que un post remoto sigue sin ser «mío» y nunca se re-sube. */
    p.author = d.authorUid || null;
    p._auid = d.authorUid || null;  /* alias explícito: identidad pública del autor */
    delete p._id; delete p._deleted; delete p.authorUid;
    /* FB3b: el conteo de likes NO se lleva en el post, sino en CFPosts.likes[id]
       (recompute lo rellena desde el contador denormalizado). Se pone a 0 aquí
       para que likesFor = post.likes(0) + likes[id].length no doble-cuente. */
    p.likes = 0;
    p._remote = true;
    p._col = POSTS_COL;            /* MURO1: likes y comentarios se escriben en SU colección */
    return p;
  }
  /* MURO1 · PUB1: una publicación de la cuenta oficial (community_official) */
  function toOfficialPost(d) {
    var p = toPost(d);
    p._col = OFFICIAL_COL;
    p._official = true;
    return p;
  }
  /* colección en la nube de un post local (community_posts salvo las oficiales) */
  function colOf(localId) {
    var P = POSTS(); var list = (P && P.userPosts) || [];
    for (var i = 0; i < list.length; i++) if (list[i] && list[i].id === localId) return list[i]._col || POSTS_COL;
    return POSTS_COL;
  }
  function findPost(localId) {
    var P = POSTS(); var list = (P && P.userPosts) || [];
    for (var i = 0; i < list.length; i++) if (list[i] && list[i].id === localId) return list[i];
    return null;
  }

  /* id de nube (community_posts/{cid}) de un post local, buscándolo por su id */
  function cidById(localId) {
    var P = POSTS(); if (!P) return null;
    var list = P.userPosts || [];
    for (var i = 0; i < list.length; i++) {
      if (list[i] && list[i].id === localId) {
        if (list[i]._cid) return list[i]._cid;
        if (isOwn(list[i])) return uid() + '__' + localId;   /* propio → cid = miUidFirebase__id */
        return null;
      }
    }
    return null;
  }

  /* ---- PULL: fusiona los posts remotos en el feed (SIN perder los locales) */
  var colUnsub = null;
  function startListen() {
    if (colUnsub) return;
    colUnsub = ST().onCol(POSTS_COL, function (docs) {
      postDocs = docs || [];
      mergeFeed();
    }, function (q) {
      /* orderBy+limit: solo los FEED_LIMIT posts más recientes → acota las
         lecturas de Blaze a ~FEED_LIMIT por sesión en vez de la colección entera.
         orderBy('ts') sobre un único campo no exige índice compuesto; pushPost
         siempre escribe `ts`, así que ningún post queda fuera del orden. Si el SDK
         rechazara la query, onCol degrada devolviendo un unsub inerte y el feed
         local sigue intacto. */
      try { return q.orderBy('ts', 'desc').limit(FEED_LIMIT); } catch (e) { return q; }
    });
  }
  /* MURO1 · PUB1: UNA sola fusión para los dos orígenes (posts de las personas +
     publicaciones oficiales). Lo de antes, sin cambios, más las oficiales. */
  function mergeFeed() {
      var P = POSTS(); if (!P) return;
      var docs = postDocs.concat(officialDocs);
      var own = (P.userPosts || []).filter(function (p) { return p && !p._remote; });   /* TODO lo local se conserva */
      /* SL9: hidden===true = retirado por moderación → no se pinta.
         22 jul: se incluyen TAMBIÉN los docs propios (authorUid === me): si el
         local está vacío (otro dispositivo, o tras la migración por cuentas)
         los posts propios se recuperan de la nube; el dedupe por id de abajo
         conserva la copia local cuando existe. */
      /* 🔴 M6 bis (7 nov 2026; auditoría del 5 nov) — CADA POST, SU PROPIO ID EN EL MURO.
         El dedupe iba SOLO por el `id` que pone cada autor: un post de una persona con el id de una
         publicación oficial, o el de otro post, la ESCONDÍA del muro de todos; y si copiaba el id de
         un post MÍO, el store (que busca por id) podía tocar el suyo al pedir borrar el mío. Las reglas
         del 5 nov ya atan el doc a <uid>__<id> y prohíben 'o_' a las personas; aquí, en el móvil:
           · conservan su id los posts de AQUÍ, las oficiales y mis copias de la nube (estas se juntan
             con la local, como siempre);
           · entre los posts AJENOS, SIN GANADOR: si un id se repite, o choca con uno de los de arriba, o
             tiene la forma del documento de otro post, TODOS llevan el id de su DOCUMENTO (<uid>__<id>,
             único). Antes ganaba «el más antiguo», según un `ts` que pone el propio autor: con dos
             documentos (uno con el ts atrasado) se seguía escondiendo el post de otra persona y se
             quedaba sus comentarios (revisión independiente del 7 nov, b1/b2,
             auditorias/20261107-revision-m6bis/INFORME.md, propuesta P1-P6);
           · un post de persona con id 'o_…' (de antes de las reglas) no se pinta, ni uno con `deleted`;
           · mis comentarios guardan el DOCUMENTO de su post (_pcid/_pcol) y van siempre con él: si ese
             post no está en el muro, se aparcan, nunca debajo de otro; mis «me gusta» se casan por postCid.
         2.ª revisión (INFORME-2.md, propuesta-2): mientras no llegue la 1.ª foto de comentarios se quedan los
         de otros guardados en el móvil (P5e); lo que denuncié sigue silenciado aunque su post cambie de id (P7,
         envoltorio de CFReports.isMuted); un id «~…» lleva el de su documento (P2b); mis comentarios VIEJOS (sin
         _pcid) se atan a su documento según la nube y nunca van a un post más de 1 día más nuevo que ellos (P6d);
         y solo se atan a posts de la nube (P6f).
         Sin ids repetidos (lo normal), nada cambia respecto a antes (b4: 1.400 pasos iguales). Con uno
         repetido, el post de la víctima cambia de id: un guardado viejo queda huérfano, pero ya no apunta
         al del otro. El borrador del 5 nov dejaba dos posts con el MISMO id en el store y no se podía
         borrar el propio (auditorias/20261105-revision-vendor/m6-borrar.mjs). Banco: tools/tests/muro-dedupe-harness.mjs */
      var me = uid();
      var mineDoc = function (d) { return !!(me && d.authorUid && d.authorUid === me); };
      var fuera = function (d) { return !d || d._deleted || d.deleted === true || d.hidden === true; };
      var liveP = postDocs.filter(function (d) {
        return !fuera(d) && !(!mineDoc(d) && String(d.id || '').indexOf('o_') === 0);
      });
      var liveO = officialDocs.filter(function (d) { return !fuera(d); });
      var taken = {}, feedId = {};
      own.forEach(function (p) { if (p && p.id) taken[p.id] = 1; });
      liveO.forEach(function (d) { if (d.id) taken[d.id] = 1; });
      liveP.forEach(function (d) { if (d.id && mineDoc(d)) taken[d.id] = 1; });
      var docIds = {}, veces = {}, own_ = Object.prototype.hasOwnProperty;
      postDocs.forEach(function (d) { if (d && d._id) docIds[d._id] = 1; });
      var otros = liveP.filter(function (d) { return d.id && !mineDoc(d); });
      otros.forEach(function (d) { veces[d.id] = (veces[d.id] || 0) + 1; });
      otros.forEach(function (d) {
        var solo = veces[d.id] === 1 && !own_.call(taken, d.id) && !own_.call(docIds, d.id)
          && String(d.id).charAt(0) !== '~';           /* P2b: '~…' es la clave de mis comentarios aparcados (P5) */
        feedId[d._id] = solo ? d.id : d._id;          /* repetido o con forma de documento: el de su documento */
      });
      var alias = {};
      var remote = liveP.map(function (d) {
        var p = toPost(d); if (feedId[d._id]) p.id = feedId[d._id];
        if (!mineDoc(d)) alias[p.id] = [d.id, d._id];  /* P7: su id original y su documento (denuncias) */
        return p;
      })
        .concat(liveO.map(toOfficialPost));
      var seen = {}, merged = [];
      own.concat(remote).forEach(function (p) { if (p && p.id && !seen[p.id]) { seen[p.id] = 1; merged.push(p); } });
      merged.sort(function (a, b) { return (b.ts || 0) - (a.ts || 0); });
      P.userPosts = merged;
      /* FB3b: el nº de likes de cada post viene GRATIS en su doc (campo `likes`).
         Se refresca el contador denormalizado de TODOS los docs (propios y ajenos)
         y se recompone CFPosts.likes sin necesidad del listener global de likes.
         M6 bis: con la MISMA clave que el post lleva en el muro. */
      var cc = {};
      liveP.concat(liveO).forEach(function (d) {
        if (d && d.id && !d._deleted) cc[feedId[d._id] || d.id] = (typeof d.likes === 'number' && d.likes > 0) ? d.likes : 0;
      });
      cloudCount = cc;
      muteAlias = alias; wrapReports();
      rebuildMyLikes();
      rebuildComments();
      recomputeLikes();   /* recomputeLikes hace emit() */
  }
  function stopListen() { if (colUnsub) { try { colUnsub(); } catch (e) {} colUnsub = null; } postDocs = []; }

  /* ---- MURO1 · PUB1 (18 oct 2026): LAS PUBLICACIONES DE «CHRONIC FRIENDS» ----
     Viven en community_official/{serie__idioma} y solo las escribe el servidor (Admin,
     desde la Pi). Se piden SOLO en los idiomas que se ven —el de la app y los que haya
     elegido el filtro del muro o de la Sala (cf_feed_filter_v1)—: así las 16 versiones
     de cada publicación diaria no llenan la ventana de los posts de las personas.
     Índice compuesto (lang ASC, ts DESC) en firestore.indexes.json. Se usa el SDK
     directo (no CFStore.onCol) para que un índice que falte deje AVISO en consola en
     vez de un muro vacío y mudo. */
  var OFFICIAL_COL = 'community_official';
  var OFFICIAL_LIMIT = 120;
  var postDocs = [], officialDocs = [];
  var officialUnsub = null, officialLangs = '';
  var CF_LANG_CODES = ['en', 'es', 'ca', 'fr', 'de', 'it', 'pt', 'zh', 'ja', 'ko', 'hi', 'id', 'tr', 'ru', 'vi', 'ar'];
  function wantedLangs() {
    var L = {};
    try { var a = (window.I18n && I18n.lang) || 'en'; L[CF_LANG_CODES.indexOf(a) !== -1 ? a : 'en'] = 1; } catch (e) { L.en = 1; }
    try {
      var f = JSON.parse(localStorage.getItem('cf_feed_filter_v1') || 'null');
      ['community', 'room'].forEach(function (k) {
        var v = f && f[k] && f[k].lang;
        if (v && v !== 'all' && CF_LANG_CODES.indexOf(v) !== -1) L[v] = 1;
      });
    } catch (e) {}
    return Object.keys(L).sort().slice(0, 10);   /* where-in admite 10 valores */
  }
  function startListenOfficial() {
    var want = wantedLangs();
    if (officialUnsub && want.join(',') === officialLangs) return;
    stopListenOfficial();
    officialLangs = want.join(',');
    try {
      var q = window.firebase.firestore().collection(OFFICIAL_COL)
        .where('lang', 'in', want).orderBy('ts', 'desc').limit(OFFICIAL_LIMIT);
      officialUnsub = q.onSnapshot(function (snap) {
        var out = [];
        snap.forEach(function (d) { var o = d.data() || {}; o._id = d.id; out.push(o); });
        officialDocs = out;
        mergeFeed();
      }, function (e) {
        try { console.warn('[CFCommunity] publicaciones oficiales sin leer: ' + ((e && e.code) || e)); } catch (x) {}
      });
    } catch (e) { officialUnsub = null; }
  }
  function stopListenOfficial() {
    if (officialUnsub) { try { officialUnsub(); } catch (e) {} officialUnsub = null; }
    officialLangs = ''; officialDocs = [];
  }

  /* ---- MURO1 · CFOfficial: ¿este uid es la cuenta oficial? ----------------
     La lista sale de system/official.uids, que SOLO escribe el servidor (reglas:
     system → lee quien tenga sesión, nadie escribe). Nunca del name/role del post,
     que los pone el cliente. Sin el doc → nadie es oficial. */
  var officialUids = [], officialDocUnsub = null;
  function startOfficialDoc() {
    if (officialDocUnsub) return;
    officialDocUnsub = ST().onDoc('system/official', function (d) {
      officialUids = (d && Object.prototype.toString.call(d.uids) === '[object Array]') ? d.uids.slice(0, 10) : [];
      try { var P = POSTS(); if (P && P.emit) P.emit(); } catch (e) {}
    });
  }
  function stopOfficialDoc() { if (officialDocUnsub) { try { officialDocUnsub(); } catch (e) {} officialDocUnsub = null; } officialUids = []; }

  /* ---- LIKES (FB3b · denormalizado) -----------------------------------
     Local: CFPosts.likes = { postId: [entradas,...] }; likesFor = post.likes(0) +
     likes[id].length; isLiked(id) = likes[id] incluye MI uid local.
     Nube:
       • community_posts/{cid}.likes  = contador numérico (FieldValue.increment).
       • community_posts/{cid}/likes/{miUid} = { localId, postCid, at, uid } — un
         doc por persona; el campo `uid` permite escuchar SOLO MIS likes.
     El total sale del contador (gratis con el post); solo escucho MIS likes para
     saber qué corazones pintar llenos. recomputeLikes() reconstruye CFPosts.likes
     a partir de 3 fuentes SIN doble-contar ni parpadear:
       cloudCount[id]  = contador denormalizado del post (incluye mi like si está)
       myCloudLikes[id]= mi like existe en la nube (verdad confirmada)
       myLikePending[id]= intención optimista tras un toque, hasta que la nube la
                          confirme (evita el parpadeo del corazón). */
  var cloudCount = {};
  var myCloudLikes = {};
  var myLikePending = {};
  /* LIKE1 (29 sep 2026): foto de (contador, ¿era mío?) en el momento del toque.
     El batch sube el contador del post ANTES de que mi doc de like llegue por el
     grupo: en ese hueco «contador (ya con mi +1) − mi like (aún no confirmado)»
     sumaba a los demás mi propio like y el corazón contaba DOBLE (el fundador, 28
     sep: 1 → 2 → 1 → 3…). Mientras haya un toque pendiente se cuenta desde la foto. */
  var likeBase = {};

  function iLiked(id) { return (id in myLikePending) ? myLikePending[id] : !!myCloudLikes[id]; }

  function recomputeLikes() {
    var P = POSTS(); if (!P) return;
    var lu = localUid();
    var likes = Object.assign({}, P.likes || {});   /* conserva ids locales/seed no gestionados */
    var ids = {};
    Object.keys(cloudCount).forEach(function (k) { ids[k] = 1; });
    Object.keys(myCloudLikes).forEach(function (k) { ids[k] = 1; });
    Object.keys(myLikePending).forEach(function (k) { ids[k] = 1; });
    Object.keys(ids).forEach(function (id) {
      var others;                                                        /* likes de los DEMÁS */
      if ((id in myLikePending) && likeBase[id]) others = likeBase[id].count - (likeBase[id].mine ? 1 : 0);
      else others = (cloudCount[id] || 0) - (myCloudLikes[id] ? 1 : 0);
      if (others < 0) others = 0;
      var arr = [];
      for (var i = 0; i < others; i++) arr.push('⁣o' + i);   /* placeholder opaco: solo cuenta */
      if (iLiked(id)) arr.push(lu);                                /* mi corazón, sin doble-contar */
      likes[id] = arr;
    });
    P.likes = likes;
    try { P.emit(); } catch (e) {}
  }

  /* sube/quita MI like + ajusta el contador en un batch atómico (delta ±1). */
  function pushLike(localId, liked, isRetry) {
    if (!active()) return;
    var cid = cidById(localId); if (!cid) return;
    var myUid = uid();
    var postPath = colOf(localId) + '/' + cid;              /* MURO1: la colección de ESE post */
    var likePath = postPath + '/likes/' + myUid;
    var delta = liked ? 1 : -1;
    var data = { localId: localId, postCid: cid, at: now(), uid: myUid };   /* uid → listener where uid==yo */
    ST().likeBatch(postPath, likePath, data, delta).then(function (r) {
      if (r && r.ok) return;
      if (!isRetry && r && String(r.code).indexOf('permission-denied') >= 0) {
        CF().refreshToken().then(function () { pushLike(localId, liked, true); });
        return;
      }
      /* fallo duro (no transitorio reintentable — increment no se reintenta): la
         escritura no persistió, así que se revierte la intención optimista para
         no quedar descuadrado respecto a la nube. */
      try { delete myLikePending[localId]; delete likeBase[localId]; recomputeLikes(); } catch (e) {}
    });
  }

  var likesUnsub = null;
  /* M6 bis: mis «me gusta» se casan con su post por el DOCUMENTO del post (postCid), no por el id
     que tenía en el muro al darlo: ese id puede ser otro si aparece un post con el mismo id. Sin
     documento conocido (o sin postCid), por su localId, como antes. */
  var likeDocs = [];
  function rebuildMyLikes() {
    var map = cidToLocalMap(), mc = {};
    likeDocs.forEach(function (d) {
      if (!d) return;
      var lid = d.postCid ? map[d.postCid] : d.localId;
      if (lid) mc[lid] = true;
    });
    myCloudLikes = mc;
  }
  function startListenLikes() {
    if (likesUnsub) return;
    var me = uid();
    likesUnsub = ST().onGroup('likes', function (docs) {
      likeDocs = docs || [];
      rebuildMyLikes();
      /* la nube ya refleja mi estado → limpia los pendientes que coincidan (fin
         del optimismo, sin parpadeo: el pendiente aguanta hasta que la nube iguala). */
      Object.keys(myLikePending).forEach(function (id) {
        if (!!myCloudLikes[id] === myLikePending[id]) { delete myLikePending[id]; delete likeBase[id]; }
      });
      recomputeLikes();
    }, function (g) {
      /* FB3b: SOLO mis likes (where uid==yo) → coste O(mis likes), no O(todos).
         Requiere índice de campo único con ámbito COLLECTION_GROUP en `likes.uid`
         (consola). Si Firestore rechazara la query, onGroup deja rastro en consola
         y degrada; el conteo total seguiría saliendo del contador denormalizado. */
      try { return g.where('uid', '==', me).limit(LIKES_LIMIT); } catch (e) { return g; }
    });
  }
  function stopListenLikes() { if (likesUnsub) { try { likesUnsub(); } catch (e) {} likesUnsub = null; } likeDocs = []; }

  /* ---- COMENTARIOS (Fase 3, capa siguiente) ----------------------------
     Local: CFPosts.comments = { postLocalId: [ {name,text,ts,author,role} ] }
            (posts.js/addComment). "Mío" se decide por uid LOCAL (isMine: author==cfUid).
     Nube:  community_posts/{cid}/comments/{miUidFirebase__ts}
            = { authorUid, authorName?, text, createdAt }  ← contrato validCommentData
            (SANEADO: nada de name/ts/author/role crudos, que hasOnly rechazaría).
     PUSH:  envuelve addComment → sube MI comentario al post en la nube.
     PULL:  onGroup('comments') ACOTADO (orderBy createdAt desc, limit) → enruta cada
            comentario a su post local por el cid del PADRE (d._pid, derivado del path)
            y FUSIONA sin perder los locales (mismo principio que el feed de posts).
     BORRADO: envuelve deleteComment → borra el doc en la nube (reglas: delete al autor).
            El contrato NO admite `_deleted` en comentarios, por eso se borra de verdad. */
  var COMMENTS_LIMIT = 300;
  var commentsUnsub = null;

  function commentDocId(ts) { return uid() + '__' + ts; }
  /* 22 jul: mismo criterio de autor que isOwn — no re-subir comentarios ajenos */
  function isOwnComment(c) {
    if (!(c && !c._remote && c.ts)) return false;
    try { return !!(c.author && window.CFNS && c.author === CFNS.uid()); } catch (e) { return false; }
  }

  /* mapa cid-de-nube → id-de-post-local (recomputado desde el store) */
  function cidToLocalMap() {
    var P = POSTS(); var m = {}; if (!P) return m;
    var me = uid();
    (P.userPosts || []).forEach(function (p) {
      if (!p || !p.id) return;
      var cid = p._cid || (isOwn(p) ? me + '__' + p.id : null);
      if (cid) m[cid] = p.id;
    });
    return m;
  }

  /* sanea un comentario local al contrato validCommentData (SIN campos extra) */
  function commentDoc(c) {
    var d = { authorUid: uid(), text: String(c.text || ''), createdAt: c.ts || now() };
    var nm = (c.name != null) ? String(c.name) : '';
    if (nm) d.authorName = nm.slice(0, 80);
    return d;
  }

  function pushComment(postLocalId, c, isRetry) {
    if (!active() || !isOwnComment(c)) return;
    var cid = c._pcid ? (cidToLocalMap()[c._pcid] ? c._pcid : null) : cidById(postLocalId);   /* SU post, y solo si sigue en el muro */
    if (!cid) return;
    if (!c._pcid) { var hp = findPost(postLocalId); if (hp && c.ts + DIA < (hp.ts || 0)) return; }   /* P6d: viejo → nunca a un post más nuevo */
    var text = String(c.text || ''); if (!text || text.length > 2000) return;  /* fuera de contrato → no subir */
    var path = (c._pcol || colOf(postLocalId)) + '/' + cid + '/comments';   /* MURO1: la colección de ESE post */
    ST().colSet(path, commentDocId(c.ts), commentDoc(c)).then(function (r) {
      if (r && r.ok) return;
      if (!isRetry && r && String(r.code).indexOf('permission-denied') >= 0) {
        CF().refreshToken().then(function () { pushComment(postLocalId, c, true); });
      }
    });
  }

  function pushAllOwnComments() {
    var P = POSTS(); if (!P) return;
    try {
      var cm = P.comments || {};
      Object.keys(cm).forEach(function (pid) {
        (cm[pid] || []).forEach(function (c) { if (isOwnComment(c) && !c.deleted) pushComment(pid, c); });
      });
    } catch (e) {}
  }

  /* doc de la nube → comentario local marcado remoto (author = uid Firebase →
     nombre público en vivo; isMine usa uid LOCAL, así que remoto ⇒ isMine=false) */
  function toComment(d) {
    return {
      name: d.authorName || '', text: d.text || '', ts: d.createdAt || 0,
      author: d.authorUid || null, _remote: true, _cid: d._id
    };
  }

  var commentDocs = [], commentsLoaded = false;
  var DIA = 86400000;
  /* P7 (2.ª revisión del 7 nov) · DENUNCIAS: lo que denuncié (CFReports.muted 'post:<id del muro>') sigue
     silenciado aunque su post cambie de id en el muro (P2): también cuentan su id original y su documento.
     Precio: otro post con ese MISMO id original también queda silenciado para quien denunció. */
  var muteAlias = {};
  function wrapReports() {
    var R = window.CFReports;
    if (!R || typeof R.isMuted !== 'function' || R.__cfAlias) return;
    var orig = R.isMuted;
    var otro = function (type, a, id, cola) {
      return !!(a && ((a[0] && a[0] !== id && orig.call(R, type, a[0] + cola)) || (a[1] && a[1] !== id && orig.call(R, type, a[1] + cola))));
    };
    R.isMuted = function (type, id) {
      if (orig.call(R, type, id)) return true;
      try {
        if (type === 'post') return otro('post', muteAlias[id], id, '');
        if (type === 'comment') { var s = String(id), k = s.lastIndexOf(':'); if (k > 0) return otro('comment', muteAlias[s.slice(0, k)], s.slice(0, k), s.slice(k)); }
      } catch (e) {}
      return false;
    };
    R.__cfAlias = true;
  }
  function startListenComments() {
    if (commentsUnsub) return;
    commentsUnsub = ST().onGroup('comments', function (docs) {
      commentDocs = docs || []; commentsLoaded = true;
      rebuildComments();
      try { var P = POSTS(); if (P) P.emit(); } catch (e) {}
    }, function (g) {
      /* FB3 (coste Blaze): solo los COMMENTS_LIMIT comentarios más recientes de todo
         el grupo. orderBy('createdAt') sobre un único campo no exige índice compuesto;
         commentDoc siempre escribe createdAt. Si el SDK rechazara la query, onGroup
         deja rastro en consola y degrada al grupo sin filtro. */
      try { return g.orderBy('createdAt', 'desc').limit(COMMENTS_LIMIT); } catch (e) { return g; }
    });
  }
  /* M6 bis (P5 de la revisión del 7 nov): los comentarios se recolocan en CADA fusión del muro (no solo
     cuando llega una foto de comentarios), para que sigan a su post aunque su id en el muro cambie */
  function rebuildComments() {
      var P = POSTS(); if (!P) return;
      var me = uid();
      var docs = commentDocs || [];
      var map = cidToLocalMap();
      /* P6d · mis comentarios VIEJOS (sin _pcid): la nube dice su documento (<post>/comments/<miUid>__<ts>) */
      var mioEn = {}, tsDe = {}, cidDe = {};
      docs.forEach(function (d) { if (d && me && d.authorUid === me && d._pid && d._id === me + '__' + d.createdAt) mioEn['t' + d.createdAt] = d._pid; });
      var propio = {};
      (P.userPosts || []).forEach(function (p) { if (p && p.id) { tsDe[p.id] = p.ts || 0; if (isOwn(p)) propio[p.id] = 1; } });
      Object.keys(map).forEach(function (cid) { cidDe[map[cid]] = cid; });
      var byPost = {};
      docs.forEach(function (d) {
        if (!d || d.authorUid === me || d._deleted || d.hidden === true) return;   /* los míos ya están en local · SL9: hidden = moderado */
        var pid = map[d._pid]; if (!pid) return;              /* post no cargado → se ignora */
        var bucket = byPost[pid] || (byPost[pid] = { seen: {}, arr: [] });
        var key = d._cid || (d.authorUid + ':' + d.createdAt);
        if (bucket.seen[key]) return; bucket.seen[key] = 1;   /* dedupe remotos por id de nube */
        bucket.arr.push(toComment(d));
      });
      /* fusión: conserva TODOS los comentarios locales (no _remote) y añade los remotos */
      var merged = {};
      Object.keys(P.comments || {}).forEach(function (pid) {
        (P.comments[pid] || []).forEach(function (c) {
          if (!c) return;
          if (c._remote) { if (!commentsLoaded) (merged[pid] || (merged[pid] = [])).push(c); return; }   /* P5e */
          if (!c._pcid && isOwnComment(c) && !propio[pid]) {                                               /* P6d */
            var cd = mioEn['t' + c.ts] || (commentsLoaded && cidDe[pid] && !(c.ts + DIA < (tsDe[pid] || 0)) ? cidDe[pid] : null);
            if (cd && !(map[cd] && propio[map[cd]])) { c._pcid = cd; if (map[cd]) c._pcol = colOf(map[cd]); }   /* P6f: a un post propio, no */
          }
          /* el mío va con SU post, lleve el id que lleve; si su post no está en el muro, se aparca (no se pinta debajo de otro) */
          var dest = c._pcid ? (map[c._pcid] || ('~' + c._pcid))
            : (isOwnComment(c) && cidDe[pid] && c.ts + DIA < (tsDe[pid] || 0)) ? ('~' + pid) : pid;   /* P6d: un post MÁS NUEVO no es el suyo */
          (merged[dest] || (merged[dest] = [])).push(c);
        });
      });
      Object.keys(byPost).forEach(function (pid) {
        var arr = (merged[pid] || []).slice();
        var seenTs = {};
        arr.forEach(function (c) { if (c && c.ts != null) seenTs['t' + c.ts] = 1; });   /* no doblar mi propio comentario */
        byPost[pid].arr.forEach(function (c) { if (!seenTs['t' + c.ts]) arr.push(c); });
        arr.sort(function (a, b) { return (a.ts || 0) - (b.ts || 0); });   /* comentarios: antiguo → nuevo */
        merged[pid] = arr;
      });
      P.comments = merged;
  }
  function stopListenComments() { if (commentsUnsub) { try { commentsUnsub(); } catch (e) {} commentsUnsub = null; } commentDocs = []; commentsLoaded = false; }

  /* ---- engancha el store cuando exista y la sesión esté activa --------- */
  var hooked = false;
  function hookStore() {
    var P = POSTS();
    if (hooked || !P || typeof P.addPost !== 'function' || !active()) return;
    var orig = P.addPost.bind(P);
    P.addPost = function (arg) { var p = orig(arg); try { if (p) pushPost(p); } catch (e) {} return p; };
    /* like: envuelve toggleLike. origTL cambia el estado local; aquí, SOLO para
       posts en la nube, se fija la intención optimista (sin parpadeo) y se sube el
       batch (like ±1 + contador). Los posts locales/seed se dejan como origTL. */
    if (typeof P.toggleLike === 'function') {
      var origTL = P.toggleLike.bind(P);
      P.toggleLike = function (id) {
        var r = origTL(id);
        try {
          if (cidById(id)) {                                   /* post existe en la nube */
            var nowLiked = ((P.likes || {})[id] || []).indexOf(localUid()) !== -1;
            if (!likeBase[id]) likeBase[id] = { count: cloudCount[id] || 0, mine: !!myCloudLikes[id] };   /* LIKE1: foto de antes del toque */
            myLikePending[id] = nowLiked;                      /* override optimista */
            pushLike(id, nowLiked);                            /* batch a la nube */
            recomputeLikes();                                  /* pinta ya el estado coherente */
          }
        } catch (e) {}
        return r;
      };
    }
    /* comentario: envuelve addComment (sube el mío) y deleteComment (lo borra
       de la nube). Los comentarios en posts que no están en la nube se dejan
       locales — pushComment sale sin hacer nada si no hay cid. */
    if (typeof P.addComment === 'function') {
      var origAC = P.addComment.bind(P);
      P.addComment = function (postId, text) {
        var c = origAC(postId, text);
        try { if (c) { var pp = findPost(postId); if (pp && pp._cid) { c._pcid = pp._cid; c._pcol = pp._col || POSTS_COL; } pushComment(postId, c); } } catch (e) {}   /* P6f */
        return c;
      };
    }
    if (typeof P.deleteComment === 'function') {
      var origDC = P.deleteComment.bind(P);
      P.deleteComment = function (postId, ts) {
        var arr0 = ((P.comments || {})[postId] || []), c0 = null;
        for (var i0 = 0; i0 < arr0.length; i0++) if (arr0[i0] && arr0[i0].ts === ts) { c0 = arr0[i0]; break; }
        var okDel = origDC(postId, ts);
        try {
          if (okDel) {
            var cid = (c0 && c0._pcid) || cidById(postId);
            if (cid) ST().del(((c0 && c0._pcol) || colOf(postId)) + '/' + cid + '/comments/' + commentDocId(ts));
          }
        } catch (e) {}
        return okDel;
      };
    }
    /* MURO1: borrar MI post → la lápida sube al momento (antes solo llegaba a los demás
       cuando el autor volvía a abrir la app) y su foto se borra de Storage. */
    if (typeof P.deletePost === 'function') {
      var origDP = P.deletePost.bind(P);
      P.deletePost = function (id) {
        var before = findPost(id);
        var okDel = origDP(id);
        try {
          if (okDel && before && isOwn(before)) {
            pushPost(Object.assign({}, before, { deleted: true }));
            if (before.image && before.image.path && window.CFPostPhotos && CFPostPhotos.remove) CFPostPhotos.remove(before.image.path);
          }
        } catch (e) {}
        return okDel;
      };
    }
    hooked = true;
    try { CF().refreshToken(); } catch (e) {}
    (P.userPosts || []).forEach(function (p) { if (isOwn(p)) pushPost(p); });
    startListen();
    startOfficialDoc();
    startListenOfficial();
    startListenLikes();
    pushAllOwnComments();
    startListenComments();
    try { console.log('[CFCommunity] posts + likes + comentarios en red ACTIVOS'); } catch (e) {}
  }

  setInterval(function () { try { if (hooked && active()) startListenOfficial(); } catch (e) {} }, 3000);

  var poll = null;
  function ensure() {
    if (hooked) { if (poll) { clearInterval(poll); poll = null; } return; }
    if (active() && POSTS()) { hookStore(); if (hooked && poll) { clearInterval(poll); poll = null; } }
  }
  try {
    poll = setInterval(ensure, 1200);
    if (CF() && CF().onState) {
      CF().onState(function (u) {
        if (u && u.emailVerified) { if (!poll && !hooked) poll = setInterval(ensure, 1200); ensure(); }
        else { stopListen(); stopListenOfficial(); stopOfficialDoc(); stopListenLikes(); stopListenComments(); cloudCount = {}; myCloudLikes = {}; myLikePending = {}; likeBase = {}; }
      });
    }
  } catch (e) {}

  window.CFOfficial = {
    isOfficial: function (u) { return !!u && officialUids.indexOf(u) !== -1; },
    get available() { return !!officialDocUnsub; }
  };
  window.CFCommunity = {
    pushAllOwn: pushAllOwn, pushAllOwnComments: pushAllOwnComments,
    _startListen: startListen, _startListenComments: startListenComments, _startListenOfficial: startListenOfficial,
    _wantedLangs: wantedLangs, _mergeFeed: mergeFeed,
    _active: active, _hooked: function () { return hooked; }, _posts: POSTS
  };
  try { console.log('[CFCommunity] módulo de posts en red cargado'); } catch (e) {}
})();

}catch(e){cfFallo(e)}
try{
/* SEC20 · Interruptores remotos — apagar una función sin publicar un build.
   ─────────────────────────────────────────────────────────────────────────
   Documento system/features en Firestore: un booleano por función. Lo escribe
   SOLO la herramienta admin de la Pi (tools/set-features.mjs); desde la app
   nadie puede tocarlo (regla SL12: system/* se lee logueado, se escribe nunca).

   Cómo actúa:
   • Este script corre DESPUÉS de definirse los componentes (build/foodscan.js…)
     y ANTES de montarse la app (build/app.js) → la copia cacheada de los
     interruptores (cf_features_v1) se aplica antes del primer render.
   • Tras el login se relee el documento y se recachea; un flag recién apagado
     se aplica también en caliente (surte efecto en el siguiente render, p.ej.
     al cambiar de pestaña). Encender de nuevo pide reabrir la app.
   • Sin red, sin doc o sin haberlo leído nunca → todo encendido. La app jamás
     se rompe por culpa de este mecanismo.
   • Apagar NUNCA borra el global: se sustituye por un stub que no pinta nada.
     (Lección CR_globe 1 ago: un ReferenceError deja TODA la app en blanco.)
   • El apagado manda aunque el usuario tenga Premium: el stub se pinta (vacío)
     antes de que ningún gate de Premium llegue a evaluarse. */
(function () {
  var KEY = 'cf_features_v1';

  /* interruptor → globales que dejan de pintarse cuando está en false.
     drcf y verified quedan RESERVADOS: sus módulos no se cargan desde el
     27 jul (UX16), pero si un build futuro los recupera, el flag ya manda.
     community también reservado: es pestaña principal (tabbar de app.jsx),
     apagarla exige cableado propio y se hará si algún día hace falta. */
  var GATES = {
    drcf:       ['DrCFScreen'],
    verified:   ['VerifiedAssistant', 'VerifiedEmblem'],
    foodscan:   ['FoodScanLauncher', 'FoodScanShortcut'],
    activity:   ['DiseaseActivityBlock'],
    healthsync: ['CFHealthSyncNotice', 'CFHealthSyncFlareCard', 'CFHealthSyncTodayCard',
                 'CFHealthSyncTodayNormalCard', 'HealthSyncPanel', 'HealthSyncSettingsRow'],
    community:  []
  };

  function Off() { return null; } /* stub: truthy (no rompe guardas), no pinta nada */

  function readCache() {
    try { var s = localStorage.getItem(KEY); return s ? JSON.parse(s) : null; }
    catch (e) { return null; }
  }
  function writeCache(f) { try { localStorage.setItem(KEY, JSON.stringify(f)); } catch (e) {} }

  var flags = readCache() || {};
  var offApplied = {};

  function apply() {
    var hidden = [];
    Object.keys(GATES).forEach(function (f) {
      if (flags[f] === false && !offApplied[f]) {
        GATES[f].forEach(function (g) {
          if (typeof window[g] === 'function' && window[g] !== Off) { window[g] = Off; hidden.push(g); }
        });
        offApplied[f] = true;
      }
    });
    if (hidden.length) { try { console.log('[cf-features] apagado remoto:', hidden.join(', ')); } catch (e) {} }
  }

  window.CFFeatures = {
    isOn: function (name) { return flags[name] !== false; },
    all: function () {
      var o = {};
      Object.keys(GATES).forEach(function (k) { o[k] = flags[k] !== false; });
      return o;
    }
  };

  apply(); /* copia cacheada — antes del montaje de React */

  /* Tras el login, releer el documento y recachear (1 vez por arranque). */
  function watch() {
    if (!window.CFFirebase || !CFFirebase.available) return;
    if (!window.CFStore || !CFStore.available) return;
    var done = false;
    try {
      CFFirebase.onState(function (user) {
        if (!user || done) return;
        done = true;
        CFStore.get('system/features').then(function (data) {
          if (!data) return; /* sin doc → no tocar nada */
          var next = {};
          Object.keys(GATES).forEach(function (k) {
            if (typeof data[k] === 'boolean') next[k] = data[k];
          });
          flags = next; writeCache(next); apply();
          try { console.log('[cf-features] system/features leído:', JSON.stringify(window.CFFeatures.all())); } catch (e) {}
        });
      });
    } catch (e) { /* puente inerte → todo encendido */ }
  }
  watch();

  try { console.log('[cf-features] listo · cache=' + (readCache() ? 'sí' : 'no')); } catch (e) {}
})();

}catch(e){cfFallo(e)}
try{
/* ===== SEC22 · Guardián de sesión de nube ==============================
   Capa persistente (webapp/vendor/): sobrevive a los reexports de Claude
   Design (actualizar-desde-design.sh la conserva y reinyecta).

   PROBLEMA (hallazgo del test de SEC20 en el iPhone): la app estaba «dentro»
   con la cuenta local (cf_auth_v1) pero SIN sesión de Firebase viva — ni
   comunidad, ni sync, ni interruptores remotos, todo en silencio. Causa: el
   SDK guarda la sesión en IndexedDB, que en el WKWebView (file://) puede
   borrarse; localStorage en cambio SÍ sobrevive (por eso la cuenta local
   seguía ahí).

   ARREGLO en dos piezas:
   1) ESPEJO — cada vez que hay usuario de Firebase, guardamos su user.toJSON()
      (incluye el refresh token) en localStorage (cf_fbuser_mirror_v1).
   2) RESCATE — al arrancar, si hay cuenta local pero la primera emisión de
      onAuthStateChanged viene sin usuario: escribimos el espejo en la clave de
      persistencia localStorage del propio SDK (firebase:authUser:<apiKey>:
      <appName>) y recargamos UNA vez (candado en sessionStorage). Al volver,
      el SDK encuentra al usuario ahí (su PersistenceUserManager recorre TODAS
      las persistencias disponibles y migra la que tenga datos) y la sesión
      revive sin pedir nada al usuario.
   Si no hay espejo, no coincide el email (multi-cuenta: lección del bug de
   fuga del 22 jul) o el rescate ya se intentó: aviso SUAVE de volver a
   iniciar sesión. NUNCA se bloquea el uso local.
   ===================================================================== */
(function () {
  'use strict';

  var MIRROR_KEY = 'cf_fbuser_mirror_v1';
  var RETRY_KEY = 'cf_sec22_retry_v1';      /* sessionStorage: 1 rescate por arranque */
  var GRACE_MS = 3000;                      /* re-comprobación antes de actuar */

  function FB() { return window.CFFirebase; }
  function lsGet(k) { try { return localStorage.getItem(k); } catch (e) { return null; } }
  function lsSet(k, v) { try { localStorage.setItem(k, v); return true; } catch (e) { return false; } }
  function lsDel(k) { try { localStorage.removeItem(k); } catch (e) {} }

  function T(key, fallback) {
    try { if (typeof window.tr === 'function') { var s = window.tr(key); if (s && s !== key) return s; } } catch (e) {}
    return fallback;
  }

  /* email de la sesión local (cf_auth_v1) — si no hay, el guardián no actúa */
  function localEmail() {
    try {
      var a = JSON.parse(localStorage.getItem('cf_auth_v1'));
      return (a && a.email) ? String(a.email).toLowerCase().trim() : null;
    } catch (e) { return null; }
  }
  function hasLocalAccount() {
    try { return !!JSON.parse(localStorage.getItem('cf_auth_v1')); } catch (e) { return false; }
  }
  /* email de la cuenta de Firebase (Apple puede dejarlo solo en providerData) */
  function fbEmail(u) {
    var em = u && u.email;
    try {
      if (!em && u && u.providerData) {
        for (var i = 0; i < u.providerData.length; i++) { if (u.providerData[i] && u.providerData[i].email) { em = u.providerData[i].email; break; } }
      }
    } catch (e) {}
    return String(em || '').toLowerCase().trim() || null;
  }

  /* clave de persistencia localStorage del SDK: firebase:authUser:<apiKey>:<appName> */
  function sdkKey() {
    try {
      var app = window.firebase.app();
      return 'firebase:authUser:' + app.options.apiKey + ':' + app.name;
    } catch (e) { return null; }
  }

  /* ---- aviso suave (mismo patrón visual que el toast del auth-wire) ----- */
  var _shown = false;
  function softNotice() {
    if (_shown) return; _shown = true;
    try {
      var el = document.createElement('div');
      el.setAttribute('role', 'status');
      el.style.cssText = 'position:fixed;left:50%;top:22px;transform:translateX(-50%);z-index:100000;'
        + 'max-width:88%;padding:12px 16px;border-radius:14px;font-family:inherit;font-size:13px;font-weight:700;'
        + 'line-height:1.35;text-align:center;box-shadow:0 14px 34px -10px rgba(8,30,8,.55);'
        + 'background:#fff7e8;color:#8a5a17;border:1px solid rgba(190,140,60,.3);pointer-events:none;'
        + 'transition:opacity .3s ease';
      el.textContent = T('fb_session_expired',
        'Your cloud session expired. Sign out and back in to keep community and sync working.');
      document.body.appendChild(el);
      setTimeout(function () { el.style.opacity = '0'; }, 7000);
      setTimeout(function () { try { el.remove(); } catch (e) {} }, 7600);
    } catch (e) {}
  }

  function start() {
    if (!FB() || !FB().available) return;             /* sin SDK: nada que vigilar */
    var auth;
    try { auth = window.firebase.auth(); } catch (e) { return; }

    /* 1) ESPEJO — onIdTokenChanged también salta en los refrescos de token,
       así el espejo lleva siempre el refresh token más reciente. */
    try {
      auth.onIdTokenChanged(function (u) {
        if (!u) return;                               /* el borrado explícito ya limpia; un null transitorio no toca el espejo */
        try { lsSet(MIRROR_KEY, JSON.stringify(u.toJSON())); } catch (e) {}
      });
    } catch (e) {}

    /* cierre de sesión / borrado EXPLÍCITOS → el espejo muere con ellos */
    try {
      var _out = FB().signOutFb, _del = FB().deleteAccount;
      FB().signOutFb = function () { lsDel(MIRROR_KEY); return _out.apply(this, arguments); };
      FB().deleteAccount = function () {
        var p = _del.apply(this, arguments);
        return p.then(function (r) { if (r && r.ok) lsDel(MIRROR_KEY); return r; });
      };
    } catch (e) {}

    /* 2) RESCATE — decidimos con la PRIMERA emisión (ahí el SDK ya terminó de
       leer sus persistencias); un temporizador podría ganar la carrera. */
    var first = true, rescued = sessionStorage.getItem(RETRY_KEY) === '1';
    try {
      auth.onAuthStateChanged(function (u) {
        if (first) {
          first = false;
          if (u) {                                    /* sesión de nube viva: no hay nada que rescatar… */
            /* LOGOUT1 (21 oct 2026) — …pero está HUÉRFANA si en la app no hay
               nadie dentro (el «Tanca la sessió» de antes no salía de Firebase)
               o si dentro hay OTRA cuenta: la sync y la comunidad trabajarían
               con una persona y la pantalla enseñaría a otra. Se cierra; la
               cuenta local, si la hay, no se toca. */
            var le = localEmail(), fe = fbEmail(u);
            if (!hasLocalAccount() || (le && fe && le !== fe)) {
              try { console.log('[CFSessionGuard] sesión de nube huérfana (' + (hasLocalAccount() ? 'otra cuenta' : 'nadie dentro') + ') — cerrándola'); } catch (e) {}
              try { FB().signOutFb(); } catch (e) {}
            }
            return;
          }
          setTimeout(function () {
            if (auth.currentUser) return;             /* apareció durante la gracia */
            var em = localEmail();
            if (!em) return;                          /* sin cuenta local: pantalla de login normal */
            var raw = lsGet(MIRROR_KEY), mu = null;
            try { mu = raw && JSON.parse(raw); } catch (e) { mu = null; }
            var mEmail = mu && mu.email ? String(mu.email).toLowerCase().trim() : null;
            if (mu && mEmail === em && !rescued) {
              var key = sdkKey();
              if (key && lsSet(key, JSON.stringify(mu))) {
                try { sessionStorage.setItem(RETRY_KEY, '1'); } catch (e) {}
                try { console.log('[CFSessionGuard] sesión de nube muerta — rescatando del espejo y recargando'); } catch (e) {}
                location.reload();
                return;
              }
            }
            softNotice();                             /* sin espejo válido o rescate ya intentado */
          }, GRACE_MS);
          return;
        }
        /* tras un rescate, si el usuario revivió y LUEGO cae a null es que el
           token está revocado de verdad → espejo fuera y aviso (sin bucles). */
        if (!u && rescued) { lsDel(MIRROR_KEY); softNotice(); }
      });
    } catch (e) {}

    window.CFSessionGuard = { version: 1, mirrorKey: MIRROR_KEY };
    try { console.log('[CFSessionGuard] activo · rescate previo=' + rescued); } catch (e) {}
  }

  /* firebase-init va antes en el index.html, así que CFFirebase ya existe */
  start();
})();

}catch(e){cfFallo(e)}
try{
/* ===== Chronic Friends · CHAT1 — Puente de identidad ========================
   Capa persistente (webapp/vendor/): sobrevive a los reexports de Claude Design.

   EL PROBLEMA QUE RESUELVE
   ------------------------
   En la app conviven DOS identificadores de la misma persona:

     • uid LOCAL   →  CFNS.uid()  =  'pat:<email>'   (o 'doc:<email>')
       Lo usan los posts locales, los chats (cf_chats_v1) y el espejo de
       mini-perfiles. LLEVA EL CORREO DENTRO: no puede salir del dispositivo.

     • uid de NUBE →  firebase.auth().currentUser.uid
       Es anónimo, estable y el MISMO en todos los móviles de esa cuenta.
       Es el `authorUid` de community_posts y la carpeta users/{uid}/.

   Para que dos personas puedan pedirse amistad y escribirse (CHAT3-CHAT5) hace
   falta un identificador público del interlocutor: ese es el uid de NUBE. Este
   módulo es el puente entre los dos mundos y el guardián de que el correo no
   cruce nunca al lado público.

   QUÉ HACE
   --------
   1) CORTAFUEGOS DE PRIVACIDAD (lo más importante). Envuelve CFStore.set para
      sanear TODA escritura en users/{uid}/public/**: si el campo `avatar` lleva
      un uid local dentro (p. ej. 'cfavatar:pat:alguien@dominio.com'), se
      sustituye antes de salir del móvil. Se hace en la capa de escritura y no
      en quien la llama, para que también proteja al código de build/ que Claude
      Design regenera — y a cualquier módulo futuro.

   2) AVATAR PÚBLICO DE VERDAD. La foto de perfil es un dataURL guardado en el
      propio móvil, así que hoy NADIE ve la foto de nadie. Aquí se sube a
      Storage (users/{uid}/public/avatar.jpg — zona que las reglas ya tenían
      prevista y que nadie usaba) y se publica su URL https en el mini-perfil.

   3) LECTOR DE PERFILES AJENOS. Lee users/{uid}/public/profile de otra persona
      y lo deja en el MISMO espejo local que ya consulta la app
      (cf_public_profiles_v1), de modo que cfPublicNameFor()/cfPublicAvatarInfo()
      —que viven en build/publicprofile.js— empiezan a resolver también uids de
      nube sin tocar una línea de build/.

   API (window.CFIdentity)
     .available            → true si hay puente utilizable
     .uid()                → uid de NUBE (el identificador PÚBLICO) o null
     .localUid()           → uid LOCAL 'pat:<email>' (NUNCA publicar)
     .isMe(id)             → true si `id` es cualquiera de mis dos uids
     .profile(uid)         → Promise<{name,avatar,lang}|null> (lee y cachea)
     .prefetch([uids])     → Promise: precarga varios de golpe, sin repetir
     .publishAvatar()      → Promise: sube mi foto y publica su URL
     .safeAvatar(v, uid)   → referencia de avatar saneada (uso interno/tests)
   ===================================================================== */
(function () {
  'use strict';

  var MIRROR_KEY = 'cf_public_profiles_v1';  /* el espejo que ya lee la app */
  var PUSHED_KEY = 'cf_pub_avatar_v1';       /* qué foto subí ya (evita re-subir) */
  var TTL_MS = 10 * 60 * 1000;               /* relectura de un perfil ajeno */

  var memo = {};        /* uid → {ts, doc}  caché de sesión */
  var inflight = {};    /* uid → Promise    dedupe de lecturas simultáneas */

  /* ---- accesos defensivos a lo que ya existe --------------------------- */
  function CF()    { try { return window.CFFirebase || null; } catch (e) { return null; } }
  function ST()    { try { return window.CFStore || null; }    catch (e) { return null; } }
  function cloud() { try { var u = CF() && CF().currentUser(); return (u && u.uid) || null; } catch (e) { return null; } }
  function local() { try { return (window.CFNS && window.CFNS.uid && window.CFNS.uid()) || null; } catch (e) { return null; } }
  function verified() { try { var u = CF() && CF().currentUser(); return !!(u && u.emailVerified); } catch (e) { return false; } }
  function usable() { var s = ST(); return !!(s && s.available && cloud() && verified()); }

  function load(key) {
    try { var r = JSON.parse(localStorage.getItem(key)); if (r && typeof r === 'object' && !Array.isArray(r)) return r; } catch (e) {}
    return {};
  }
  function save(key, obj) { try { localStorage.setItem(key, JSON.stringify(obj)); } catch (e) {} }

  /* ---- 1) CORTAFUEGOS: nada con el correo dentro sale al lado público --- */

  /* ¿este texto lleva una identidad local (y por tanto un correo) dentro? */
  function leaksIdentity(v) {
    if (typeof v !== 'string' || !v) return false;
    return v.indexOf('@') >= 0 || /(^|:)(pat|doc):/.test(v);
  }

  /* Devuelve una referencia de avatar que se puede publicar sin miedo.
     - URL https  → se deja tal cual (es lo que queremos: la foto real)
     - color:#hex / default → se dejan (no identifican a nadie)
     - cfavatar:<loQueSea> → se reescribe con el uid de NUBE
     - cualquier otra cosa con un correo dentro → 'default' */
  function safeAvatar(v, uidForRef) {
    if (typeof v !== 'string' || !v) return v;
    if (/^https?:/i.test(v)) return v;
    if (v === 'default' || v.indexOf('color:') === 0) return v;
    if (!leaksIdentity(v)) return v;
    if (v.indexOf('cfavatar:') === 0 && uidForRef) return ('cfavatar:' + uidForRef).slice(0, 512);
    return 'default';
  }

  /* Sanea el documento entero del mini-perfil. `pathUid` es el uid de la RUTA
     (users/<pathUid>/public/…), que por definición es público. */
  function safeProfileDoc(doc, pathUid) {
    if (!doc || typeof doc !== 'object') return doc;
    var out = null;
    ['avatar', 'name', 'lang'].forEach(function (k) {
      var v = doc[k];
      if (typeof v !== 'string') return;
      var fixed = (k === 'avatar') ? safeAvatar(v, pathUid) : (leaksIdentity(v) ? '' : v);
      if (fixed === v) return;
      if (!out) out = Object.assign({}, doc);
      if (fixed) out[k] = fixed; else delete out[k];
    });
    return out || doc;
  }

  /* Envoltura idempotente de CFStore.set: intercepta SOLO la zona pública
     (users/<uid>/public/...).
     Se marca con un flag en la propia función para no envolverla dos veces si
     el script se reinyectase. */
  function wrapStore() {
    var s = ST();
    if (!s || typeof s.set !== 'function' || s.set.__cfIdentityWrapped) return false;
    var orig = s.set;
    var wrapped = function (path, data, opts) {
      try {
        var m = /^users\/([^/]+)\/public\//.exec(String(path || ''));
        if (m) data = safeProfileDoc(data, m[1]);
      } catch (e) {}
      return orig.call(s, path, data, opts);
    };
    wrapped.__cfIdentityWrapped = true;
    s.set = wrapped;
    return true;
  }

  /* ---- 2) AVATAR PÚBLICO: la foto sube a Storage y se publica su URL ---- */

  function myPhoto() {
    try { var p = (window.CFProfile && window.CFProfile.get && window.CFProfile.get()) || {}; return p.avatarPhoto || null; } catch (e) { return null; }
  }

  /* huella corta y barata del dataURL, para saber si la foto cambió */
  function stamp(s) {
    var h = 5381, i = 0, n = s.length;
    for (; i < n; i++) { h = ((h * 33) ^ s.charCodeAt(i)) >>> 0; }
    return String(n) + '.' + h.toString(36);
  }

  function publishAvatar() {
    if (!usable()) return Promise.resolve({ ok: false, code: 'no-session' });
    var uid = cloud(), photo = myPhoto();
    if (!photo || photo.indexOf('data:') !== 0) return Promise.resolve({ ok: false, code: 'no-photo' });
    var pushed = load(PUSHED_KEY), tag = stamp(photo);
    if (pushed[uid] && pushed[uid].tag === tag && pushed[uid].url) {
      return Promise.resolve({ ok: true, url: pushed[uid].url, cached: true });
    }
    var P = window.CFPhotos;
    if (!P || !P.available || typeof P.putPublic !== 'function') return Promise.resolve({ ok: false, code: 'no-storage' });
    return P.putPublic('avatar.jpg', photo).then(function (r) {
      if (!r || !r.ok || !r.url) return r || { ok: false, code: 'upload-failed' };
      pushed[uid] = { tag: tag, url: r.url };
      save(PUSHED_KEY, pushed);
      /* publicar la URL en el mini-perfil (merge: no pisa name/lang) */
      var s = ST();
      if (s) s.set('users/' + uid + '/public/profile', { avatar: String(r.url).slice(0, 512), updatedAt: Date.now() });
      /* y dejarla también en el espejo local, para verla al instante */
      try {
        var mirror = load(MIRROR_KEY), lu = local();
        [uid, lu].forEach(function (k) { if (k && mirror[k]) mirror[k].avatar = String(r.url).slice(0, 512); });
        save(MIRROR_KEY, mirror);
      } catch (e) {}
      return r;
    });
  }

  /* ---- 3) LECTOR de perfiles ajenos ------------------------------------ */

  /* deja el doc en el espejo que ya consulta build/publicprofile.js, indexado
     por el uid de NUBE: a partir de ahí cfPublicNameFor(uidNube) funciona. */
  /* M17 (auditoría del 5 nov 2026): el país, la edad, los años con la enfermedad y la bio de
     OTRAS personas se guardaban en el espejo cf_public_profiles_v1, que es de TODO el aparato y
     se quedaba para siempre (aunque esa persona borrase su cuenta). Ahora esos 4 campos viven
     solo en memoria (memo: la ficha los pide con CFIdentity.profile al abrirse), y si la nube
     confirma que ya no hay perfil, su copia se borra del espejo. Banco:
     tools/tests/perfiles-ajenos-harness.mjs */
  var PRIVADOS = ['country', 'bio', 'age', 'crohnYears'];
  function sinPrivados(doc) {
    var c = {};
    Object.keys(doc || {}).forEach(function (k) { if (PRIVADOS.indexOf(k) < 0) c[k] = doc[k]; });
    return c;
  }
  function olvidar(uid) {
    try {
      var mirror = load(MIRROR_KEY);
      if (!mirror[uid]) return;
      delete mirror[uid];
      save(MIRROR_KEY, mirror);
      try { window.dispatchEvent(new Event('cf-public-profile')); } catch (e) {}
    } catch (e) {}
  }
  function cache(uid, doc) {
    memo[uid] = { ts: Date.now(), doc: doc || null };
    if (!doc) return;
    try {
      var mirror = load(MIRROR_KEY);
      var prev = mirror[uid];
      var copia = sinPrivados(doc);
      /* CHAT1a_CAMPOS: la comparacion miraba solo name/avatar/lang, asi que
         alguien que cambiase su edad o su biografia NO refrescaba el espejo y
         la ficha seguia enseñando lo viejo. Se compara el documento entero. */
      if (prev && JSON.stringify(prev) === JSON.stringify(copia)) return;
      mirror[uid] = copia;
      save(MIRROR_KEY, mirror);
      try { window.dispatchEvent(new Event('cf-public-profile')); } catch (e) {}
    } catch (e) {}
  }
  /* limpieza de lo que ya había: los 4 campos fuera de TODO el espejo (una vez por arranque) */
  try {
    (function () {
      var mirror = load(MIRROR_KEY), cambio = false;
      Object.keys(mirror || {}).forEach(function (u) {
        var e = mirror[u];
        if (e && typeof e === 'object' && PRIVADOS.some(function (k) { return k in e; })) { mirror[u] = sinPrivados(e); cambio = true; }
      });
      if (cambio) save(MIRROR_KEY, mirror);
    })();
  } catch (e) {}

  function profile(uid) {
    if (!uid || typeof uid !== 'string') return Promise.resolve(null);
    if (leaksIdentity(uid)) {          /* es un uid LOCAL: se resuelve en local */
      try { return Promise.resolve((window.cfPublicProfileFor && window.cfPublicProfileFor(uid)) || null); } catch (e) { return Promise.resolve(null); }
    }
    var hit = memo[uid];
    if (hit && (Date.now() - hit.ts) < TTL_MS) return Promise.resolve(hit.doc);
    if (inflight[uid]) return inflight[uid];
    if (!usable()) return Promise.resolve(hit ? hit.doc : null);
    var lectura = (typeof ST().getExists === 'function')
      ? ST().getExists('users/' + uid + '/public/profile').then(function (r) {
          if (r && r.ok && r.exists === false) olvidar(uid);     /* M17: la nube dice que ya no hay perfil */
          return (r && r.ok) ? r.data : null;
        })
      : ST().get('users/' + uid + '/public/profile');
    var p = lectura.then(function (d) {
      var doc = null;
      try { doc = (window.cfPubSanitize && window.cfPubSanitize(d)) || null; } catch (e) { doc = d || null; }
      /* CHAT1a_CAMPOS (31 ago 2026) — REPONER lo que el sanitizador no conoce.
         cfPubSanitize vive en build/publicprofile.js (Claude Design) y recorta a
         {name, avatar, lang}: es su lista blanca, y hace bien en tenerla. Pero
         desde hoy el mini-perfil lleva ademas pais, edad, años con la enfermedad
         y biografia — los datos REALES que sustituyen a los que la app se
         inventaba. Si no se reponen aqui, se leen de la nube y se tiran en el
         acto, y la ficha se queda igual de vacia que antes.
         Se reponen desde `d`, el documento CRUDO, y con las mismas cotas que
         imponen las reglas: lo que no cumpla, no entra. Cuando Claude Design
         amplie cfPubSanitize esto sobrara y se podra quitar — mientras tanto,
         el motor no depende de que lo haga. */
      if (doc && d) {
        if (typeof d.country === 'string' && d.country) doc.country = d.country.slice(0, 56);
        if (typeof d.bio === 'string' && d.bio) doc.bio = d.bio.slice(0, 300);
        var ag = Number(d.age); if (isFinite(ag) && ag >= 18 && ag <= 120) doc.age = Math.round(ag);
        var cy = Number(d.crohnYears); if (isFinite(cy) && cy >= 0 && cy <= 100) doc.crohnYears = Math.round(cy);
      }
      cache(uid, doc);
      delete inflight[uid];
      return doc;
    }).catch(function () { delete inflight[uid]; return null; });
    inflight[uid] = p;
    return p;
  }

  function prefetch(uids) {
    if (!uids || !uids.length) return Promise.resolve([]);
    var seen = {}, list = [];
    uids.forEach(function (u) { if (u && !seen[u]) { seen[u] = 1; list.push(u); } });
    return Promise.all(list.map(profile));
  }

  /* ---- arranque -------------------------------------------------------- */

  function boot() {
    wrapStore();
    if (!usable()) return;
    /* re-publicar mi mini-perfil ya saneado: si antes salió con el correo
       dentro, esta escritura lo corrige en la nube. */
    try { if (window.cfPublicProfileSync) window.cfPublicProfileSync(); } catch (e) {}
    publishAvatar();
  }

  var API = {
    get available() { return usable(); },
    uid: cloud,
    localUid: local,
    isMe: function (id) { return !!id && (id === cloud() || id === local()); },
    profile: profile,
    prefetch: prefetch,
    publishAvatar: publishAvatar,
    safeAvatar: safeAvatar,
    safeProfileDoc: safeProfileDoc,
    leaksIdentity: leaksIdentity
  };

  try { window.CFIdentity = API; } catch (e) {}

  /* el cortafuegos se pone YA (aunque no haya sesión todavía) y el resto en
     cuanto Firebase despierte; CFAuth avisa con este evento en la app. */
  wrapStore();
  try { window.addEventListener('cf-auth-changed', boot); } catch (e) {}
  try { if (window.CFProfile && window.CFProfile.subscribe) window.CFProfile.subscribe(function () { if (usable()) publishAvatar(); }); } catch (e) {}
  if (document.readyState === 'loading') {
    try { document.addEventListener('DOMContentLoaded', function () { setTimeout(boot, 1200); }); } catch (e) {}
  } else { setTimeout(boot, 1200); }
})();

}catch(e){cfFallo(e)}
try{
/* ===== Firebase · CHAT3 — AMISTAD (solicitudes + amigos) ================
   Capa persistente (webapp/vendor/): sobrevive a los reexports de Claude
   Design, igual que firebase-community.js y cf-identity.js.

   QUÉ RESUELVE: hoy cualquiera podría abrir un chat con cualquiera. A partir
   de aquí hace falta PERMISO PREVIO — pedir amistad, y que la otra persona
   acepte. Decisiones del fundador (19 ago 2026):
     • RECHAZO SILENCIOSO: a quien rechaza no se le avisa a nadie, y el
       rechazado NO puede volver a pedirlo (lo impiden las reglas: el doc
       'rejected' se queda y bloquea el create).
     • Solo paciente↔paciente. Los médicos participan por posts/comentarios.
     • Sin buscador de usuarios: se pide amistad desde un post de la Comunidad.

   EN LA NUBE (contrato exacto de firestore.rules, bloque CHAT3):
     friend_requests/{fromUid__toUid}  { from, to, status:'pending'|'rejected', createdAt }
     friendships/{uidA__uidB}          { members:[a,b] ORDENADOS, since }

   ESPEJO LOCAL (para pintar al instante, sin esperar a la nube):
     cf_friends_v1       { uid: {since} }
     cf_friend_reqs_v1   { in: {uid:{ts}}, out: {uid:{ts,status}} }

   API — window.CFFriends (lo que consume la UI de Claude Design):
     status(uid)   → 'none' | 'sent' | 'received' | 'friends'   (nunca 'rejected': es silencioso)
     canFriend(uid)→ ¿procede ofrecer el botón? (no a médicos, no a mí mismo, no a bloqueados)
     request(uid) · accept(uid) · reject(uid) · cancel(uid) · unfriend(uid) → Promise<{ok}>
     incoming()    → [{uid, name, avatar, ts}]   solicitudes recibidas (para la lista y el badge)
     list()        → [{uid, name, avatar, since}] amigos aceptados
     isFriend(uid) → bool          count() → nº de solicitudes recibidas
     subscribe(fn) → unsubscribe   (se dispara con cada cambio, nube o local)
   ===================================================================== */
(function () {
  'use strict';

  var REQ_COL      = 'friend_requests';
  var PAIR_COL     = 'friendships';
  var FRIENDS_KEY  = 'cf_friends_v1';
  var REQS_KEY     = 'cf_friend_reqs_v1';
  /* tope de seguridad: nadie legítimo tiene miles de amigos ni de peticiones,
     y acota el coste de lecturas por sesión (Blaze) igual que hace el feed. */
  var LIMIT = 300;

  function CF() { try { return window.CFFirebase || null; } catch (e) { return null; } }
  function ST() { try { return window.CFStore || null; }    catch (e) { return null; } }
  function ID() { try { return window.CFIdentity || null; } catch (e) { return null; } }
  function uid() { try { var u = CF() && CF().currentUser(); return (u && u.uid) || null; } catch (e) { return null; } }
  function verified() { try { var u = CF() && CF().currentUser(); return !!(u && u.emailVerified); } catch (e) { return false; } }
  function active() { return !!(ST() && ST().available && CF() && CF().available && uid() && verified()); }
  function now() { try { return (window.CFClock && window.CFClock.now && window.CFClock.now()) || Date.now(); } catch (e) { return Date.now(); } }

  /* ---- espejo local ---------------------------------------------------- */
  function load(key, dflt) {
    try { var r = JSON.parse(localStorage.getItem(key)); return (r && typeof r === 'object') ? r : dflt; }
    catch (e) { return dflt; }
  }
  function save(key, obj) { try { localStorage.setItem(key, JSON.stringify(obj)); } catch (e) {} }
  function friendsMap() { return load(FRIENDS_KEY, {}); }
  function reqsMap() {
    var r = load(REQS_KEY, null);
    if (!r || typeof r !== 'object') r = {};
    if (!r['in']  || typeof r['in']  !== 'object') r['in']  = {};
    if (!r.out    || typeof r.out    !== 'object') r.out    = {};
    return r;
  }

  /* ---- suscriptores ---------------------------------------------------- */
  var subs = [];
  function emit() { subs.slice().forEach(function (fn) { try { fn(); } catch (e) {} }); }
  function subscribe(fn) {
    if (typeof fn !== 'function') return function () {};
    subs.push(fn);
    return function () { subs = subs.filter(function (f) { return f !== fn; }); };
  }

  /* ---- ids deterministas (los mismos que exigen las reglas) ------------ */
  function reqId(from, to) { return String(from) + '__' + String(to); }
  function pairId(a, b) { var m = [String(a), String(b)].sort(); return m[0] + '__' + m[1]; }
  function members(a, b) { return [String(a), String(b)].sort(); }

  /* ---- quién puede ser amigo ------------------------------------------ */
  function isDoctorUid(u) {
    try { return !!(window.cfIsDoctorUid && window.cfIsDoctorUid(u)); } catch (e) { return false; }
  }
  function iAmDoctor() {
    try { return !!(window.cfRole && window.cfRole() === 'Doctor'); } catch (e) { return false; }
  }
  function isBlocked(u) {
    try { return !!(window.CFBlocks && window.CFBlocks.isBlocked(u)); } catch (e) { return false; }
  }
  function canFriend(other) {
    if (!other || typeof other !== 'string') return false;
    if (!active()) return false;
    if (other === uid()) return false;              /* yo mismo, no */
    if (iAmDoctor() || isDoctorUid(other)) return false;  /* solo paciente↔paciente */
    if (isBlocked(other)) return false;
    return true;
  }

  /* ---- estado de cara a la UI (4 estados, rechazo SILENCIOSO) ---------- */
  function status(other) {
    if (!other) return 'none';
    if (friendsMap()[other]) return 'friends';
    var r = reqsMap();
    if (r['in'][other]) return 'received';
    /* si me rechazaron, el remitente sigue viendo «enviada»: nunca se le
       cuenta el rechazo (decisión del fundador) y las reglas ya le impiden
       repetir la petición. */
    if (r.out[other]) return 'sent';
    return 'none';
  }
  function isFriend(other) { return !!friendsMap()[other]; }
  function count() { return Object.keys(reqsMap()['in']).length; }

  /* nombre y foto salen SOLO del mini-perfil público de la otra persona
     (users/{uid}/public/profile), nunca de nada local suyo. */
  function decorate(u, extra) {
    var name = '';
    var avatar = null;
    try { name = (window.cfPublicNameFor && window.cfPublicNameFor(u, '')) || ''; } catch (e) {}
    try { var a = window.cfPublicAvatarInfo && window.cfPublicAvatarInfo(u); avatar = (a && a.photo) || null; } catch (e) {}
    var o = { uid: u, name: name, avatar: avatar };
    if (extra) for (var k in extra) if (Object.prototype.hasOwnProperty.call(extra, k)) o[k] = extra[k];
    return o;
  }
  function incoming() {
    var r = reqsMap()['in'], out = [];
    Object.keys(r).forEach(function (u) { if (!isBlocked(u)) out.push(decorate(u, { ts: r[u].ts || 0 })); });
    return out.sort(function (a, b) { return (b.ts || 0) - (a.ts || 0); });
  }
  function list() {
    var f = friendsMap(), out = [];
    Object.keys(f).forEach(function (u) { if (!isBlocked(u)) out.push(decorate(u, { since: f[u].since || 0 })); });
    return out.sort(function (a, b) { return (b.since || 0) - (a.since || 0); });
  }

  /* ---- acciones -------------------------------------------------------- */
  function nope(code) { return Promise.resolve({ ok: false, code: code || 'unavailable' }); }

  /* PEDIR amistad. El doc va con id from__to: si ya hubo un rechazo, las
     reglas lo deniegan y la UI no debe reintentarlo (queda como «enviada»). */
  function request(other) {
    if (!canFriend(other)) return nope('not-allowed');
    var me = uid();
    var doc = { from: me, to: other, status: 'pending', createdAt: now() };
    return ST().colSet(REQ_COL, reqId(me, other), doc, { overwrite: true }).then(function (r) {
      if (r && r.ok) {
        var m = reqsMap(); m.out[other] = { ts: doc.createdAt, status: 'pending' }; save(REQS_KEY, m); emit();
      }
      return r;
    });
  }

  /* ACEPTAR: primero se CREA la amistad (las reglas exigen que la petición
     siga viva para autorizarla) y solo DESPUÉS se borra la petición. Al revés
     la amistad sería rechazada y quedarían los dos lados sin nada. */
  function accept(other) {
    if (!active() || !other) return nope('unavailable');
    var me = uid();
    if (!reqsMap()['in'][other]) return nope('no-request');
    var m = members(me, other);
    var listo = function () {
      var f = friendsMap(); f[other] = { since: now() }; save(FRIENDS_KEY, f);
      var q = reqsMap(); delete q['in'][other]; save(REQS_KEY, q);
      emit();
      return { ok: true };
    };
    /* M8 (auditoría del 5 nov 2026): crear la amistad y borrar la petición en UNA operación
       atómica. Las reglas (pendingFrom con get) ven la petición tal y como estaba ANTES del
       lote, así que la creación sigue autorizada. Sin CFStore.batch (motor viejo), como antes. */
    if (ST() && typeof ST().batch === 'function') {
      return ST().batch([
        { op: 'set', path: PAIR_COL + '/' + pairId(me, other), data: { members: m, since: now() }, overwrite: true },
        { op: 'del', path: REQ_COL + '/' + reqId(other, me) },
      ]).then(function (r) { return (r && r.ok) ? listo() : r; });
    }
    return ST().colSet(PAIR_COL, pairId(me, other), { members: m, since: now() }, { overwrite: true })
      .then(function (r) {
        if (!(r && r.ok)) return r;
        return ST().del(REQ_COL + '/' + reqId(other, me)).then(listo);
      });
  }

  /* RECHAZAR: se marca 'rejected' y el doc SE QUEDA — es lo que impide que
     esa persona vuelva a pedírtelo. No se le notifica nada. */
  function reject(other) {
    if (!active() || !other) return nope('unavailable');
    var me = uid();
    return ST().colSet(REQ_COL, reqId(other, me), { status: 'rejected' }).then(function (r) {
      if (r && r.ok) { var q = reqsMap(); delete q['in'][other]; save(REQS_KEY, q); emit(); }
      return r;
    });
  }

  /* CANCELAR mi propia petición (solo mientras siga pendiente). */
  function cancel(other) {
    if (!active() || !other) return nope('unavailable');
    var me = uid();
    return ST().del(REQ_COL + '/' + reqId(me, other)).then(function (r) {
      if (r && r.ok) { var q = reqsMap(); delete q.out[other]; save(REQS_KEY, q); emit(); }
      return r;
    });
  }

  /* DESHACER la amistad (cualquiera de los dos, sin permiso del otro). */
  function unfriend(other) {
    if (!active() || !other) return nope('unavailable');
    return ST().del(PAIR_COL + '/' + pairId(uid(), other)).then(function (r) {
      if (r && r.ok) { var f = friendsMap(); delete f[other]; save(FRIENDS_KEY, f); emit(); }
      return r;
    });
  }

  /* ---- M2 (auditoría del 5 nov 2026): BLOQUEAR TAMBIÉN CORTA EN LA NUBE ----
     Bloquear solo escondía a la persona EN ESTE MÓVIL: seguía siendo amiga en la nube, podía
     seguir escribiendo (llegaban los avisos «X te ha escrito») e invitar a «Juntos», aunque la
     hoja de bloquear promete «they can't message you». Ahora, cada vez que cambia la lista de
     bloqueos (evento 'cf-blocks' de design/blocks.jsx) y cada vez que llega la nube, a cada
     persona bloqueada se le deshace la amistad, se rechaza su petición pendiente y se retira la
     mía. Los chats 1-a-1 exigen amistad en las reglas, así que deja de poder escribir.
     Desbloquear NO devuelve la amistad (habría que volver a pedirla). Banco:
     tools/tests/bloquear-corta-harness.mjs */
  var cortando = {};
  function bloqueados() {
    try { return ((window.CFBlocks && window.CFBlocks.items) || []).map(function (b) { return b && b.id; }).filter(Boolean); }
    catch (e) { return []; }
  }
  function cortarBloqueados() {
    if (!active()) return;
    var ids = bloqueados(); if (!ids.length) return;
    var f = friendsMap(), q = reqsMap();
    ids.forEach(function (id) {
      if (cortando[id] || id === uid()) return;
      var pasos = [];
      if (f[id]) pasos.push(function () { return unfriend(id); });
      if (q['in'] && q['in'][id]) pasos.push(function () { return reject(id); });
      if (q.out && q.out[id] && (q.out[id].status || 'pending') === 'pending') pasos.push(function () { return cancel(id); });
      if (!pasos.length) return;
      cortando[id] = true;
      pasos.reduce(function (p, fn) { return p.then(fn).catch(function () {}); }, Promise.resolve())
        .then(function () { delete cortando[id]; });
    });
  }
  try { window.addEventListener('cf-blocks', function () { try { cortarBloqueados(); } catch (e) {} }); } catch (e) {}

  /* ---- escucha de la nube ---------------------------------------------- */
  var unsubs = [];
  function stop() { unsubs.splice(0).forEach(function (u) { try { u(); } catch (e) {} }); }

  function start() {
    stop();
    if (!active()) return;
    var me = uid();

    /* mis amistades */
    unsubs.push(ST().onCol(PAIR_COL, function (docs) {
      var f = {}, others = [];
      docs.forEach(function (d) {
        var m = d.members || [];
        var other = m[0] === me ? m[1] : m[0];
        if (!other || other === me) return;
        f[other] = { since: d.since || 0 };
        others.push(other);
      });
      save(FRIENDS_KEY, f);
      try { if (ID() && ID().prefetch) ID().prefetch(others); } catch (e) {}
      emit();
      cortarBloqueados();
    }, function (col) { return col.where('members', 'array-contains', me).limit(LIMIT); }));

    /* peticiones que RECIBO (el estado se filtra aquí, en el cliente: así la
       consulta es de un solo campo y no necesita índice compuesto) */
    unsubs.push(ST().onCol(REQ_COL, function (docs) {
      var q = reqsMap(); q['in'] = {};
      var others = [];
      docs.forEach(function (d) {
        if (d.status !== 'pending' || !d.from) return;
        q['in'][d.from] = { ts: d.createdAt || 0 };
        others.push(d.from);
      });
      save(REQS_KEY, q);
      try { if (ID() && ID().prefetch) ID().prefetch(others); } catch (e) {}
      emit();
      cortarBloqueados();
    }, function (col) { return col.where('to', '==', me).limit(LIMIT); }));

    /* peticiones que ENVÍO (para saber cuándo pintar «enviada») */
    unsubs.push(ST().onCol(REQ_COL, function (docs) {
      var q = reqsMap(); q.out = {};
      docs.forEach(function (d) {
        if (!d.to) return;
        q.out[d.to] = { ts: d.createdAt || 0, status: d.status || 'pending' };
      });
      save(REQS_KEY, q);
      emit();
      cortarBloqueados();
    }, function (col) { return col.where('from', '==', me).limit(LIMIT); }));
  }

  var API = {
    get available() { return active(); },
    status: status,
    canFriend: canFriend,
    isFriend: isFriend,
    count: count,
    incoming: incoming,
    list: list,
    request: request,
    accept: accept,
    reject: reject,
    cancel: cancel,
    unfriend: unfriend,
    subscribe: subscribe,
    pairId: pairId,
    reqId: reqId,
    _start: start,
    _stop: stop
  };

  try { window.CFFriends = API; } catch (e) {}

  /* arranca cuando Firebase despierta (mismo evento que usa cf-identity.js) */
  try { window.addEventListener('cf-auth-changed', function () { setTimeout(start, 300); }); } catch (e) {}
  if (document.readyState === 'loading') {
    try { document.addEventListener('DOMContentLoaded', function () { setTimeout(start, 1500); }); } catch (e) {}
  } else { setTimeout(start, 1500); }

  try { console.log('[CFFriends] listo · amistad CHAT3'); } catch (e) {}
})();

}catch(e){cfFallo(e)}
try{
/* ===== Firebase · CHAT5 — MENSAJES 1-a-1 EN LA NUBE =====================
   Capa persistente (webapp/vendor/): sobrevive a los reexports de Claude
   Design, igual que cf-identity.js y firebase-friends.js.

   QUÉ RESUELVE: hasta hoy los chats vivían SOLO en el móvil
   (chat.js → localStorage 'cf_chats_v1'). Dos personas con la app en dos
   teléfonos distintos no se veían: el «envío» era un truco que escribía en
   el buzón del destinatario DEL MISMO dispositivo (cfDeliverMessage).
   Aquí los mensajes viajan de verdad por Firestore.

   CÓMO ENCAJA CON LO QUE YA HAY (esto es lo importante):
     • La UI NO se toca. Este motor lee y escribe el MISMO espejo local
       'cf_chats_v1' que ya pinta la pantalla de chat, así que la
       conversación aparece sola aunque Claude Design no cambie una línea.
     • La identidad pública es el uid de NUBE (CFIdentity/CHAT1). El uid
       local 'pat:<email>' NUNCA sale del teléfono.
     • Solo se sincronizan conversaciones con AMIGOS aceptados (CHAT3):
       las reglas (CHAT4) rechazan escribir sin amistad viva.

   EN LA NUBE (contrato exacto de firestore.rules, bloque CHAT4):
     chats/{uidA__uidB}                    { members:[a,b] ORDENADOS, createdAt, lastAt }
     chats/{uidA__uidB}/messages/{sender__ts}  { senderUid, text, createdAt }
   El id del mensaje es determinista (remitente + milisegundo), así que un
   reintento reescribe el mismo documento en vez de duplicar el mensaje.

   ESPEJO LOCAL (formato que ya usa la UI, sin cambios):
     cf_chats_v1 → { <uidAmigo>: { seed, uid, name, unread, lastTs,
                                   messages:[{ from:'me'|'them', text, ts, cid }] } }
   El campo `cid` es la marca de «este mensaje ya está en la nube»: los
   mensajes propios que no lo tienen son los que el vigilante envía.

   API — window.CFChatCloud
     .available          → ¿hay sesión verificada y Firestore vivo?
     .send(uid, text)    → Promise<{ok}>  (envía y deja el espejo al día)
     .subscribe(fn)      → unsubscribe; se dispara con cada mensaje nuevo
     .pairId(a,b)        → id del chat, el MISMO que el de la amistad
     ._start() ._stop()  → arranque/parada manual (para los arneses)
   ===================================================================== */
(function () {
  'use strict';

  var CHATS_COL = 'chats';
  var MSGS      = 'messages';
  var CHAT_KEY  = 'cf_chats_v1';
  /* tope por conversación: acota el coste de lecturas (Blaze) igual que el
     feed y la lista de amigos. 200 mensajes es más de lo que cabe en pantalla. */
  var LIMIT     = 200;
  /* cada cuánto se mira si la UI ha dejado un mensaje nuevo por enviar */
  var WATCH_MS  = 1500;
  /* freno anti-ráfaga: nunca más de N envíos en un mismo barrido */
  var MAX_BURST = 20;
  /* CHAT8 · una conversación no se guarda para siempre: cada mensaje nace con
     fecha de caducidad y la política TTL de Firestore lo borra sola al cumplirse.
     Es un campo TIMESTAMP (no un número): el TTL no mira otra cosa. */
  var TTL_DAYS  = 365;

  function CF() { try { return window.CFFirebase || null; } catch (e) { return null; } }
  function ST() { try { return window.CFStore || null; }    catch (e) { return null; } }
  function ID() { try { return window.CFIdentity || null; } catch (e) { return null; } }
  function FR() { try { return window.CFFriends || null; }  catch (e) { return null; } }

  function uid() { try { var u = CF() && CF().currentUser(); return (u && u.uid) || null; } catch (e) { return null; } }
  function verified() { try { var u = CF() && CF().currentUser(); return !!(u && u.emailVerified); } catch (e) { return false; } }
  function active() { return !!(ST() && ST().available && CF() && CF().available && uid() && verified()); }
  function now() {
    try { return (window.CFClock && window.CFClock.now && window.CFClock.now()) || Date.now(); } catch (e) { return Date.now(); }
  }

  /* un uid de NUBE es el de Firebase Auth: 20-128 alfanuméricos y nada más.
     Los ids locales ('pat:…', 'cf-…') no pasan por aquí NUNCA — es lo que
     impide que un correo acabe dentro del id de un documento público. */
  function isCloudUid(s) { return typeof s === 'string' && /^[A-Za-z0-9]{20,128}$/.test(s); }

  /* Timestamp de Firestore para el TTL. Si el SDK no lo expone (o cambia), se
     devuelve null y el mensaje sale SIN expireAt: se guarda igual, simplemente
     no caduca solo. Nunca se manda un número aquí — las reglas lo rechazan. */
  function ttlStamp(ms) {
    try {
      var T = window.firebase && window.firebase.firestore && window.firebase.firestore.Timestamp;
      return (T && T.fromMillis) ? T.fromMillis(ms) : null;
    } catch (e) { return null; }
  }

  function pairId(a, b) { var m = [String(a), String(b)].sort(); return m[0] + '__' + m[1]; }
  function members(a, b) { return [String(a), String(b)].sort(); }
  function msgId(from, ts) { return String(from) + '__' + String(ts); }

  /* ---- espejo local ----------------------------------------------------- */
  function loadChats() {
    try { var r = JSON.parse(localStorage.getItem(CHAT_KEY)); if (r && typeof r === 'object') return r; } catch (e) {}
    return {};
  }
  function saveChats(o) { try { localStorage.setItem(CHAT_KEY, JSON.stringify(o)); } catch (e) {} }

  var subs = [];
  function subscribe(fn) {
    if (typeof fn !== 'function') return function () {};
    subs.push(fn);
    return function () { var i = subs.indexOf(fn); if (i >= 0) subs.splice(i, 1); };
  }
  function emit() { subs.slice().forEach(function (fn) { try { fn(); } catch (e) {} }); }

  /* nombre y avatar del amigo, tal y como los resuelve CHAT3 */
  function peerMeta(peer) {
    var out = { name: '', avatar: '' };
    try {
      var l = (FR() && FR().list && FR().list()) || [];
      for (var i = 0; i < l.length; i++) if (l[i] && l[i].uid === peer) { out.name = l[i].name || ''; out.avatar = l[i].avatar || ''; break; }
    } catch (e) {}
    if (!out.name) { try { if (window.cfPublicNameFor) out.name = window.cfPublicNameFor(peer) || ''; } catch (e) {} }
    if (!out.name) out.name = 'Friend';
    return out;
  }

  function conversation(store, peer) {
    var c = store[peer];
    if (!c) {
      var meta = peerMeta(peer);
      c = store[peer] = { seed: peer, uid: peer, name: meta.name, avatar: meta.avatar, doctor: false, unread: 0, messages: [], lastTs: 0 };
    }
    if (!c.messages || !c.messages.length) c.messages = c.messages || [];
    c.seed = peer; c.uid = peer;                    /* identidad siempre fresca */
    if (!c.name || c.name === 'Friend') { var m2 = peerMeta(peer); if (m2.name) c.name = m2.name; }
    return c;
  }

  /* ¿ese mensaje ya está en el espejo? Se compara por el id de nube (cid) y,
     como red, por (remitente + milisegundo), que es de donde sale el cid. */
  function findMsg(conv, cid, from, ts) {
    var list = conv.messages || [];
    for (var i = list.length - 1; i >= 0; i--) {
      var m = list[i];
      if (!m) continue;
      if (cid && m.cid === cid) return i;
      if (!cid && m.from === from && m.ts === ts) return i;
    }
    return -1;
  }

  /* ---- enviar ----------------------------------------------------------- */
  function nope(code) { return Promise.resolve({ ok: false, code: code || 'unavailable' }); }

  /* la ficha del chat: las reglas la exigen con members+createdAt SIEMPRE
     (también al mover lastAt), porque evalúan el documento resultante. */
  function touchChatDoc(peer, ts) {
    var me = uid();
    var doc = { members: members(me, peer), createdAt: ts, lastAt: ts };
    return ST().colSet(CHATS_COL, pairId(me, peer), doc);
  }

  function sendCloud(peer, text, ts) {
    var me = uid();
    var path = CHATS_COL + '/' + pairId(me, peer) + '/' + MSGS;
    var doc = { senderUid: me, text: String(text), createdAt: ts };
    var exp = ttlStamp(ts + TTL_DAYS * 86400000);
    if (exp) doc.expireAt = exp;                       /* CHAT8: caduca a los 12 meses */
    return ST().colSet(path, msgId(me, ts), doc, { overwrite: true }).then(function (r) {
      if (r && r.ok) { try { touchChatDoc(peer, ts); } catch (e) {} }
      return r;
    });
  }

  /* Envío desde código (lo que llamará la UI cuando Claude Design la conecte).
     Deja el mensaje en el espejo local ANTES de que la nube conteste, para que
     la conversación se pinte al instante. */
  /* 🔴 CHAT11 (16 sep 2026) — CADA MENSAJE SALÍA 2 O 3 VECES.
     La pantalla (design/chat.jsx) mete el mensaje en ESTE MISMO espejo
     (cf_chats_v1) y ACTO SEGUIDO nos llama: si aquí volvíamos a meterlo, la
     conversación se quedaba con dos copias, cada una con su milisegundo, y
     como el id del documento sale de ese milisegundo (msgId = uid + ts),
     tambien subían DOS documentos a la nube. El barrido scanOutbox() remataba
     la faena subiendo la copia huérfana como un tercero.
     La cura es una sola regla: UN MENSAJE, UN ts. Si la pantalla ya dejó este
     mensaje ahí hace un momento, lo ADOPTAMOS (reutilizamos su ts) en vez de
     escribir otro. Así, aunque el mensaje se mande dos veces por el camino que
     sea, el documento es el mismo y se sobrescribe en vez de duplicarse.
     Cuando Claude Design quite el push de la pantalla, esto no encuentra nada
     que adoptar y sigue funcionando igual. */
  var ADOPT_MS = 15000;

  function findAdoptable(conv, txt, tsNow) {
    var list = conv.messages || [];
    for (var i = list.length - 1; i >= 0; i--) {
      var m = list[i];
      if (!m || m.from !== 'me') continue;
      if ((tsNow - (m.ts || 0)) > ADOPT_MS) return -1;   /* fuera de ventana: ya no es este envío */
      if (m.cid || m._failed) continue;                  /* ya tiene dueño en la nube */
      if (m.text === txt) return i;
    }
    return -1;
  }

  function send(peer, text) {
    if (!active()) return nope('unavailable');
    if (!isCloudUid(peer)) return nope('not-cloud-uid');
    if (!text || !String(text).trim()) return nope('empty');
    if (String(text).length > 2000) return nope('too-long');
    if (FR() && FR().isFriend && !FR().isFriend(peer)) return nope('not-friend');

    var txt = String(text);
    var store = loadChats();
    var conv = conversation(store, peer);
    var tsNow = now();
    var adoptado = findAdoptable(conv, txt, tsNow);
    var ts;
    if (adoptado >= 0) {
      ts = conv.messages[adoptado].ts || tsNow;   /* la pantalla ya lo pintó: no se duplica */
    } else {
      ts = tsNow;
      /* dos mensajes en el MISMO milisegundo compartirían id de documento
         (msgId = uid + ts) y el segundo borraría al primero, porque se escribe
         con overwrite. Un humano no escribe tan rápido, pero un reenvío o un
         script sí: se corre el ts hasta que sea libre. */
      while (findMsg(conv, null, 'me', ts) >= 0) ts++;
      conv.messages.push({ from: 'me', text: txt, ts: ts });
      conv.lastTs = ts;
      saveChats(store); emit();
    }

    return sendCloud(peer, txt, ts).then(function (r) {
      if (r && r.ok) {
        var s2 = loadChats(), c2 = conversation(s2, peer);
        var i = findMsg(c2, null, 'me', ts);
        if (i >= 0) { c2.messages[i].cid = msgId(uid(), ts); saveChats(s2); }
      }
      return r;
    });
  }

  /* ---- vigilante: mensajes que la UI escribe directamente en el espejo ----
     La pantalla de chat de hoy no llama a send(): mete el mensaje en
     localStorage ella sola. Este barrido detecta los mensajes PROPIOS que aún
     no están en la nube (sin `cid`) y los envía. Cuando la UI pase a llamar a
     send(), esto no encontrará nada que hacer y se queda a coste cero. */
  var timer = null;
  function scanOutbox() {
    if (!active()) return;
    var store = loadChats(), sent = 0, dirty = false;
    Object.keys(store).forEach(function (peer) {
      if (sent >= MAX_BURST) return;
      if (!isCloudUid(peer)) return;                       /* demo o cuenta local: nunca sale */
      if (FR() && FR().isFriend && !FR().isFriend(peer)) return;
      var conv = store[peer]; if (!conv || !conv.messages) return;
      conv.messages.forEach(function (m) {
        if (sent >= MAX_BURST) return;
        if (!m || m.from !== 'me' || m.cid || m._failed) return;
        if (!m.text || String(m.text).length > 2000) { m._failed = 1; dirty = true; return; }
        var ts = m.ts || now();
        m.cid = msgId(uid(), ts);                          /* marca ANTES: no se envía dos veces */
        dirty = true; sent++;
        sendCloud(peer, m.text, ts).then(function (r) {
          if (r && r.ok) return;
          var s2 = loadChats(), c2 = s2[peer];              /* falló: se quita la marca para reintentar */
          if (!c2 || !c2.messages) return;
          for (var i = 0; i < c2.messages.length; i++) {
            if (c2.messages[i] && c2.messages[i].ts === ts && c2.messages[i].from === 'me') { delete c2.messages[i].cid; break; }
          }
          saveChats(s2);
        });
      });
    });
    if (dirty) saveChats(store);
  }

  /* ---- escucha de la nube ----------------------------------------------- */
  var unsubs = {};      /* peer → unsubscribe */

  function mergeDocs(peer, docs) {
    var me = uid(), store = loadChats(), conv = conversation(store, peer), changed = false;
    docs.forEach(function (d) {
      if (!d || !d.text) return;
      var cid = d._id || msgId(d.senderUid, d.createdAt);
      var mine = d.senderUid === me;
      var ts = d.createdAt || now();
      var i = findMsg(conv, cid, mine ? 'me' : 'them', ts);
      /* CHAT12 (27 sep 2026): el Firestore de verdad avisa a la escucha con MI mensaje
         pendiente ANTES de que la escritura vuelva del servidor, cuando la copia local
         aún no tiene cid. Sin esto, se metía una segunda copia: «Lalikas» salía doblado
         en la pantalla de quien lo escribe (en la nube había uno). Se adopta la copia
         local SIN cid que tenga el mismo autor y el mismo ts (el ts de lo mío es único
         por conversación: send() lo corre hasta que queda libre). */
      if (i < 0) {
        for (var k = conv.messages.length - 1; k >= 0; k--) {
          var q = conv.messages[k];
          if (q && !q.cid && q.from === (mine ? 'me' : 'them') && q.ts === ts) { i = k; break; }
        }
      }
      if (i >= 0) { if (!conv.messages[i].cid) { conv.messages[i].cid = cid; changed = true; } return; }
      conv.messages.push({ from: mine ? 'me' : 'them', text: String(d.text), ts: ts, cid: cid });
      if (!mine) conv.unread = (conv.unread || 0) + 1;
      if (ts > (conv.lastTs || 0)) conv.lastTs = ts;
      changed = true;
    });
    /* CHAT12 · y lo que YA salió doblado en un móvil se arregla solo aquí: fuera las
       copias con el mismo cid y las huérfanas (sin cid) de un mensaje que ya lo tiene. */
    var vistos = {}, conCid = {}, limpios = [];
    conv.messages.forEach(function (m) { if (m && m.cid) conCid[m.from + '|' + m.ts] = 1; });
    conv.messages.forEach(function (m) {
      if (!m) return;
      if (m.cid) { if (vistos[m.cid]) { changed = true; return; } vistos[m.cid] = 1; }
      else if (conCid[m.from + '|' + m.ts]) { changed = true; return; }
      limpios.push(m);
    });
    conv.messages = limpios;
    if (!changed) return;
    conv.messages.sort(function (a, b) { return (a.ts || 0) - (b.ts || 0); });
    if (conv.messages.length > LIMIT) conv.messages = conv.messages.slice(-LIMIT);
    saveChats(store); emit();
  }

  function listenTo(peer) {
    if (unsubs[peer] || !isCloudUid(peer)) return;
    var path = CHATS_COL + '/' + pairId(uid(), peer) + '/' + MSGS;
    unsubs[peer] = ST().onCol(path, function (docs) { mergeDocs(peer, docs); },
      function (col) { return col.orderBy('createdAt', 'desc').limit(LIMIT); });
  }

  function stop() {
    Object.keys(unsubs).forEach(function (k) { try { unsubs[k](); } catch (e) {} delete unsubs[k]; });
    if (timer) { try { clearInterval(timer); } catch (e) {} timer = null; }
  }

  /* se escucha SOLO a los amigos: sin amistad, las reglas no dejan escribir,
     así que abrir un listener ahí sería gastar lecturas para nada. */
  function sync() {
    if (!active()) return;
    var friends = {};
    try { ((FR() && FR().list && FR().list()) || []).forEach(function (f) { if (f && isCloudUid(f.uid)) friends[f.uid] = 1; }); } catch (e) {}
    Object.keys(unsubs).forEach(function (peer) {
      if (friends[peer]) return;                      /* dejó de ser amigo: se corta la escucha */
      try { unsubs[peer](); } catch (e) {}
      delete unsubs[peer];
    });
    Object.keys(friends).forEach(listenTo);
  }

  var unsubFriends = null;
  function start() {
    stop();
    if (!active()) return;
    sync();
    /* CHAT7 RETIRADO (23 ago 2026, decisión del fundador): la app no avisa de
       mensajes nuevos, así que NO se pide ni se guarda el identificador de aviso
       del teléfono. Dato que no hace falta, dato que no se recoge. El puente
       (askNativeForToken/savePushToken/_recv) se conserva más abajo, sin usar,
       por si algún día se retoma — ver Historial CF [1895] antes de revivirlo. */
    try {
      if (unsubFriends) { unsubFriends(); unsubFriends = null; }
      if (FR() && FR().subscribe) unsubFriends = FR().subscribe(sync);   /* nuevo amigo → nueva escucha */
    } catch (e) {}
    timer = setInterval(scanOutbox, WATCH_MS);
  }

  /* ---- CHAT7 · aviso de mensaje nuevo ------------------------------------
     El identificador que permite avisar a este teléfono lo da el SISTEMA, no la
     web: se lo pedimos al nativo (push:ready) y él lo devuelve por _recv. Aquí
     solo se guarda, en users/{uid}/private/push — nunca en el perfil público:
     un token identifica un dispositivo concreto. Quien lo usa para mandar el
     aviso es la Cloud Function avisarMensajeNuevo, con permisos de servidor. */
  var MAX_TOKENS = 5;

  function savePushToken(token, platform) {
    if (!active() || !token) return nope('unavailable');
    var path = 'users/' + uid() + '/private/push';
    return ST().get(path).then(function (prev) {
      var list = (prev && Array.isArray(prev.tokens)) ? prev.tokens.slice() : [];
      if (list.indexOf(token) >= 0 && list.length <= MAX_TOKENS) return { ok: true, code: 'ya-estaba' };
      list = list.filter(function (t) { return t && t !== token; });
      list.push(token);
      if (list.length > MAX_TOKENS) list = list.slice(-MAX_TOKENS);   /* se queda con los últimos */
      var doc = { tokens: list, updatedAt: now() };
      if (platform) doc.platform = String(platform).slice(0, 16);
      return ST().set(path, doc);
    });
  }

  /* lo que el nativo inyecta: window.CFChatCloud._recv({t:'push:token', …}) */
  function _recv(payload) {
    try {
      if (!payload || payload.t !== 'push:token') return;
      savePushToken(payload.token, payload.platform);
    } catch (e) {}
  }

  /* se le pide el token al nativo. Si la app corre en un navegador (web de
     escritorio) no hay puente y esto no hace nada — sin errores. */
  function askNativeForToken() {
    try {
      if (!window.ReactNativeWebView || !window.ReactNativeWebView.postMessage) return;
      window.ReactNativeWebView.postMessage(JSON.stringify({ t: 'push:ready' }));
    } catch (e) {}
  }

  var API = {
    get available() { return active(); },
    send: send,
    savePushToken: savePushToken,
    _recv: _recv,
    subscribe: subscribe,
    pairId: pairId,
    msgId: msgId,
    isCloudUid: isCloudUid,
    _scan: scanOutbox,
    _merge: mergeDocs,
    _sync: sync,
    _start: start,
    _stop: stop
  };

  try { window.CFChatCloud = API; } catch (e) {}

  /* arranca cuando Firebase despierta (mismo evento que cf-identity.js) */
  try { window.addEventListener('cf-auth-changed', function () { setTimeout(start, 400); }); } catch (e) {}
  if (document.readyState === 'loading') {
    try { document.addEventListener('DOMContentLoaded', function () { setTimeout(start, 1800); }); } catch (e) {}
  } else { setTimeout(start, 1800); }

  try { console.log('[CFChatCloud] listo · mensajes CHAT5'); } catch (e) {}
})();

}catch(e){cfFallo(e)}
try{
/* ===== Firebase · CHAT9 — BUSCAR A UNA PERSONA POR SU NOMBRE ============
   Capa persistente (webapp/vendor/): sobrevive a los reexports de Claude
   Design, igual que cf-identity.js, firebase-friends.js y firebase-chat.js.

   QUÉ RESUELVE: hasta hoy no había forma de llegar a nadie. La pestaña
   «Chronic Friends» leía el localStorage del propio teléfono, así que estaba
   VACÍA en cualquier móvil real, y a una persona solo se le podía pedir
   amistad si antes había publicado algo. Decisión del fundador del 20 ago 2026:
   se puede BUSCAR por nombre y pedir amistad sin haber visto nada suyo. Esto
   cambia la decisión que había tomado el 19 de agosto.

   POR QUÉ UNA COLECCIÓN NUEVA Y NO EL MINI-PERFIL PÚBLICO:
   users/{uid}/public/profile solo se puede leer SABIENDO el uid — cuelga del
   documento de cada persona y no se puede recorrer buscando. Para buscar hace
   falta una lista PLANA sobre la que consultar. Eso es `directory`.

   🔒 ESTAR EN LA LISTA ES LA DEFINICIÓN DE «SE ME PUEDE ENCONTRAR».
   El interruptor de Ajustes NO escribe un campo `findable:false`: BORRA el
   documento. Un campo no habría servido de nada — quien puede consultar la
   colección lo lee igual y la persona seguiría siendo enumerable.

   QUÉ VIAJA AQUÍ: el nombre que la persona YA enseña en la comunidad, su
   avatar, y dos copias del nombre para poder buscar. NUNCA el correo (el uid
   es anónimo desde CHAT1) y NUNCA nada clínico.

   🔤 LAS DOS COPIAS DEL NOMBRE, que es lo que hace que la búsqueda funcione
   en un idioma con acentos:
     · nameLower → el nombre en minúsculas, exacto. Las reglas lo comprueban
       (== name.lower()), así que ata la ficha al nombre de verdad.
     · nameFold  → el mismo, sin acentos ni diacríticos. Es POR DONDE SE BUSCA.
       Sin él, «maria» no encontraría a «María» ni «jose» a «José», y la app se
       usa en español, italiano, portugués, catalán, francés y alemán.

   ⚠️ LÍMITE HONESTO DE FIRESTORE: se busca POR EL PRINCIPIO, no «que
   contenga». «mar» encuentra a «Marta»; NO encuentra a «Ana María». No es una
   decisión de diseño: Firestore no sabe hacer otra cosa sin pagar un buscador
   externo. Si algún día hace falta, ahí es donde se cambia.

   EN LA NUBE (contrato exacto de firestore.rules, bloque CHAT9):
     directory/{uid}   { name, nameLower, nameFold, avatar?, updatedAt }
   El id del documento es el uid de nube: así nadie puede publicar por otro y
   apagar el interruptor es borrar TU documento.

   API — window.CFDirectory
     .available            → ¿hay sesión verificada y Firestore vivo?
     .search(texto)        → Promise<[{uid, name, avatar}]>  (máx. 20)
     .list({cursor})       → Promise<{people:[…], cursor, done}>  (1.0.3)
                             el censo entero, de 20 en 20. cursor=null la
                             primera vez; después, el que devolvió la anterior.
     .isNameTaken(nombre)  → Promise<{taken, suggestions:[…]}>    (1.0.3)
     .findable()           → ¿me pueden encontrar? (por defecto SÍ). Es la
                             CACHÉ del teléfono, para poder responder al
                             instante mientras se pinta; la VERDAD vive en
                             users/{uid}/private/settings desde el 29 ago 2026.
     .setFindable(bool)    → Promise<{ok}>: lo guarda en la nube y publica o
                             borra la ficha
     .publish()            → Promise<{ok}>: refresca mi ficha (nombre/avatar)
     ._start() ._stop()    → arranque/parada manual (para los arneses)
   ===================================================================== */
(function () {
  'use strict';

  var COL       = 'directory';
  var FIND_KEY  = 'cf_findable_v1';
  /* el mismo tope que imponen las reglas: una consulta no puede pedir más */
  var LIMIT     = 20;
  /* por debajo de esto no se consulta: una sola letra devolvería medio
     directorio y sería una lectura cara por cada tecla */
  var MIN_CHARS = 2;

  function CF() { try { return window.CFFirebase || null; } catch (e) { return null; } }
  function ST() { try { return window.CFStore || null; }    catch (e) { return null; } }

  function uid() { try { var u = CF() && CF().currentUser(); return (u && u.uid) || null; } catch (e) { return null; } }
  function verified() { try { var u = CF() && CF().currentUser(); return !!(u && u.emailVerified); } catch (e) { return false; } }
  function active() { return !!(ST() && ST().available && CF() && CF().available && uid() && verified()); }
  function now() {
    try { return (window.CFClock && window.CFClock.now && window.CFClock.now()) || Date.now(); } catch (e) { return Date.now(); }
  }

  /* minúsculas + fuera los diacríticos. NFD separa la letra de su tilde y el
     rango \u0300-\u036f borra las tildes sueltas. Se deja tal cual lo que no
     sea latino (árabe, ruso, japonés): ahí no hay nada que quitar. */
  function fold(s) {
    var t = String(s == null ? '' : s).toLowerCase().trim();
    try { t = t.normalize('NFD').replace(/[\u0300-\u036f]/g, ''); } catch (e) {}
    return t;
  }

  /* ── el interruptor ─────────────────────────────────────────────────────
     Por defecto SÍ se puede encontrar a la persona: si naciera apagado, el
     buscador estaría vacío para todo el mundo y no serviría de nada. Se
     apaga desde Ajustes, y apagarlo BORRA la ficha de la nube. */
  function findable() {
    try {
      var v = localStorage.getItem(FIND_KEY);
      return v === null ? true : v === '1';
    } catch (e) { return true; }
  }
  function rememberFindable(v) {
    try { localStorage.setItem(FIND_KEY, v ? '1' : '0'); } catch (e) {}
  }

  /* mi nombre y mi foto salen del mini-perfil PÚBLICO — exactamente lo que ya
     ve el resto de la comunidad. Nunca de nada local ni del correo. */
  function myPublicProfile() {
    var me = uid();
    if (!me || !ST()) return Promise.resolve(null);
    return ST().get('users/' + me + '/public/profile').then(function (d) {
      return d || null;
    }).catch(function () { return null; });
  }

  /* ── LA PREFERENCIA, EN LA NUBE (CHAT9-bis · 29 ago 2026) ───────────────
     Hasta hoy «que otros me encuentren» vivía SOLO en el localStorage de este
     teléfono. Tres agujeros, y los tres reales:
       · quien lo apagaba y reinstalaba la app volvía a publicarse SOLO;
       · desde otro móvil salía encendido otra vez;
       · y ningún proceso de SERVIDOR podía saber que esa persona había dicho
         que no — la siembra del directorio del 29 ago no pudo respetarlo.
     La Política de Privacidad promete «switching it off removes you from that
     directory, and from then on nobody can reach you»: con el estado en el
     aparato, esa promesa no se podía cumplir.

     Ahora la verdad vive en users/{uid}/private/settings {findable, updatedAt},
     privado y con el esquema cerrado por las reglas (firestore.rules:171).
     El localStorage se queda como CACHÉ, porque findable() tiene que seguir
     respondiendo al instante: la interfaz la llama al pintar y no puede esperar
     a la red.

     ⚠️ LO QUE ESTE ARREGLO **NO** PUEDE RECUPERAR: si alguien apagó el
     interruptor y ya había reinstalado la app antes de hoy, ese «no» se perdió
     con el localStorage y no queda rastro en ninguna parte. Su ficha volverá a
     publicarse como la de cualquiera. No hay forma de distinguirlo. */
  var cloudKnown = undefined;          /* undefined = aún no leída · null = no hay dato */

  function settingsPath() {
    var me = uid();
    return me ? 'users/' + me + '/private/settings' : null;
  }

  function readCloudFindable() {
    var path = settingsPath();
    if (!path || !ST()) return Promise.resolve(null);
    return ST().get(path).then(function (d) {
      return (d && typeof d.findable === 'boolean') ? d.findable : null;
    }).catch(function () { return null; });
  }

  function writeCloudFindable(v) {
    var path = settingsPath();
    if (!path || !ST()) return Promise.resolve({ ok: false });
    return ST().set(path, { findable: !!v, updatedAt: now() }, { overwrite: true })
      .catch(function () { return { ok: false }; });
  }

  /* La verdad, con la nube por delante y el teléfono como respaldo.
     Si la nube no contesta (sin red, sin sesión) NO se inventa un «sí»: se
     devuelve lo último que sabíamos, que es lo prudente — publicar a alguien
     por un fallo de red sería exactamente el error que este arreglo repara. */
  function resolveFindable() {
    if (cloudKnown !== undefined && cloudKnown !== null) {
      return Promise.resolve(cloudKnown);
    }
    return readCloudFindable().then(function (v) {
      cloudKnown = v;
      if (v === null) {
        /* Nunca se guardó en la nube: es la PRIMERA vez con esta versión.
           Se sube lo que dijera este teléfono — así el «no» de quien lo apagó
           en su día queda por fin registrado donde no se puede perder. */
        var local = findable();
        return writeCloudFindable(local).then(function () {
          cloudKnown = local;
          return local;
        });
      }
      rememberFindable(v);            /* la caché sigue a la nube, no al revés */
      return v;
    });
  }

  function publish() {
    if (!active()) return Promise.resolve({ ok: false, code: 'unavailable' });
    var me = uid();
    /* 🔒 la nube manda: nunca se publica a quien dijo que no, ni aunque este
       teléfono no se acuerde (reinstalado, móvil nuevo, datos borrados). */
    return resolveFindable().then(function (puedo) {
      if (!puedo) return remove();
      return publishAhora(me);
    });
  }

  /* ── CHAT1a · ROL Y PRESENCIA ──────────────────────────────────────────
     El rol sale de donde ya vive en la app: cf_auth_v1.role, que es lo mismo
     que lee cfRole() en design/posts.jsx. Se normaliza a los dos unicos
     valores que aceptan las reglas.
     🔎 Limitacion CONOCIDA y asumida: este rol lo declara el propio cliente,
     igual que el `role` que ya viaja en cada publicacion de la comunidad. No
     hay hoy ninguna fuente autoritativa de «medico verificado» en la nube, asi
     que esto no empeora nada de lo que ya habia — pero no confundirlo con una
     credencial. Si algun dia se verifican los medicos de verdad, ESTE es el
     campo que hay que dejar de creerle al cliente. */
  function miRol() {
    try {
      var a = JSON.parse(localStorage.getItem('cf_auth_v1') || 'null');
      return (a && a.role === 'doctor') ? 'doctor' : 'patient';
    } catch (e) { return 'patient'; }
  }

  /* Cada cuanto se refresca el sello de presencia, y cuanto dura encendido el
     punto verde. ONLINE_MS es MAYOR que LATIDO_MS a proposito: si fueran
     iguales, la ficha parpadearia entre «en linea» y «desconectado» solo por
     el retardo de la red. */
  /* 26 sep 2026 (decision del fundador tras la auditoria, Historial CF [2560]):
     de 5/12 min a 1/3 min. Con 12 min, «En linea ahora» en la hoja de «Juntos»
     queria decir «uso la app hace un rato», y una invitacion a alguien que ya la
     habia cerrado caducaba sin que la viese. */
  var LATIDO_MS = 60 * 1000;        /* una escritura por minuto de uso real */
  var ONLINE_MS = 3 * 60 * 1000;    /* «en linea» = visto hace menos de 3 min */
  var latidoTimer = null;

  /* 💰 COSTE: una escritura por persona y por cada MINUTO con la app ABIERTA Y
     DELANTE. Con la app en segundo plano no se escribe nada — de ahi el
     visibilityState. Cuentas: 100 personas × 20 min al dia = 2.000 escrituras,
     un 10 % del cupo gratis diario de Firestore. Es el precio de que el punto
     verde diga la verdad; si algun dia molesta, se sube LATIDO_MS y ya. */
  function latido() {
    if (!active()) return;
    try { if (document.visibilityState !== 'visible') return; } catch (e) {}
    var me = uid();
    if (!me) return;
    /* merge, NO overwrite: aqui solo se refresca el sello. Las reglas validan
       el documento RESULTANTE, asi que el resto de campos siguen cumpliendo. */
    try { ST().colSet(COL, me, { lastSeen: now() }); } catch (e) {}
  }

  function arrancarLatido() {
    if (latidoTimer) return;
    latido();
    try { latidoTimer = setInterval(latido, LATIDO_MS); } catch (e) {}
    try { document.addEventListener('visibilitychange', function () {
      if (document.visibilityState === 'visible') latido();
    }); } catch (e) {}
  }

  /* El criterio de «en linea», en UN solo sitio: lo usa la interfaz y asi no
     hay dos definiciones distintas rondando por ahi. Sin sello -> false, que
     es lo correcto: no saber cuando se conecto alguien NO es «esta conectado».
     Esto es justo lo que fallaba antes, cuando el punto verde se pintaba fijo. */
  function online(lastSeen) {
    var t = Number(lastSeen);
    if (!isFinite(t) || t <= 0) return false;
    return (Date.now() - t) < ONLINE_MS;
  }

  function publishAhora(me) {
    return myPublicProfile().then(function (p) {
      var name = ((p && p.name) || '').toString().trim().slice(0, 80);
      /* sin nombre público no se publica: una ficha sin nombre no se puede
         buscar y solo serviría para engordar el directorio */
      if (!name) return { ok: false, code: 'no-name' };
      var doc = {
        name: name,
        nameLower: name.toLowerCase(),
        nameFold: fold(name) || name.toLowerCase(),
        updatedAt: now(),
      };
      var avatar = (p && p.avatar) ? String(p.avatar).slice(0, 512) : null;
      if (avatar) doc.avatar = avatar;
      /* CHAT1a_ROL_PRESENCIA (31 ago 2026) — dos campos, y solo dos.
         · role: paciente o medico. NO es un dato clinico: dice que CLASE de
           cuenta es. Hasta hoy el rol se deducia del prefijo 'doc:' del uid
           LOCAL, que con un uid de NUBE no casa nunca — por eso arreglar
           cfFriendUid sin esto ofreceria amistad a un medico, y la regla del
           producto es paciente↔paciente.
         · lastSeen: cuando tuvo esta persona la app abierta por ultima vez. Es
           lo que hace REAL el punto verde de «En linea».
         Lo personal (pais, edad, años, bio) NO se toca aqui: va al mini-perfil,
         que se lee de uno en uno. Ver vendor/cf-profile-share.js. */
      doc.role = miRol();
      doc.lastSeen = now();
      return ST().colSet(COL, me, doc, { overwrite: true });
    });
  }

  function remove() {
    var me = uid();
    if (!me || !ST()) return Promise.resolve({ ok: false, code: 'unavailable' });
    return ST().del(COL + '/' + me);
  }

  function setFindable(v) {
    var on = !!v;
    rememberFindable(on);               /* la interfaz responde ya */
    cloudKnown = on;
    /* y la decisión queda guardada donde sobrevive a un reinstalado y donde el
       servidor puede leerla. Si la escritura en la nube falla, se sigue
       adelante con el efecto visible: apagar SIEMPRE borra la ficha. */
    return writeCloudFindable(on).then(function () {
      return on ? publishAhora(uid()) : remove();
    });
  }

  /* ── la búsqueda ────────────────────────────────────────────────────────
     Por PREFIJO sobre nameFold. El truco del \uf8ff es el estándar de
     Firestore: es un carácter altísimo en el orden, así que «ana» → «ana\uf8ff»
     abarca todo lo que empieza por «ana» y nada más.
     🪤 Va escrito como ESCAPE (\uf8ff), no como el carácter suelto: ese carácter
     es del área de uso privado, es INVISIBLE en cualquier editor, y un
     copiar-pegar o un guardado en otra codificación se lo lleva por delante
     sin que nada dé error — la búsqueda pasaría a encontrar solo el nombre
     exacto y nadie sabría por qué. Lo mismo con el rango de acentos de fold(). */

  /* ── CHAT1-c · LA FOTO Y EL NOMBRE, AL ESPEJO QUE YA LEE LA INTERFAZ ────
     CHAT1c_ESPEJO. Aqui se vuelca lo que YA viene en esta misma respuesta (cero lecturas
     de mas) al espejo cf_public_profiles_v1, que es donde miran
     cfPublicAvatarInfo(uid) y cfPublicNameFor(uid) — o sea, PersonAvatar y
     CFFriendPhoto, o sea TODAS las pantallas: lista, buscador, ficha de
     perfil, autor de una publicacion y autor de un comentario.

     Hasta hoy ese espejo solo conocia uids LOCALES (pat:<correo>), asi que
     para un uid de NUBE no habia nada que pintar y no salia ninguna foto. El
     lector de perfiles ajenos ya existia en vendor/cf-identity.js
     (CFIdentity.profile / .prefetch) pero NADIE lo llamaba: esto es la punta
     que le faltaba al puente, y por el camino corto.

     Se escribe ANTES de devolver las filas, a proposito: cuando React pinte
     la lista el espejo ya esta puesto y las fotos salen a la primera, sin
     depender de ningun evento de repintado.

     🔒 Solo nombre y avatar. El esquema del espejo es el del mini-perfil
     publico (cfPubSanitize) y ahi no cabe —ni cabra— nada clinico. */
  var MIRROR_KEY = 'cf_public_profiles_v1';
  function espejar(rows) {
    if (!rows || !rows.length) return rows;
    try {
      var raw = localStorage.getItem(MIRROR_KEY);
      var m = raw ? JSON.parse(raw) : {};
      if (!m || typeof m !== 'object' || Array.isArray(m)) m = {};
      var tocado = 0;
      rows.forEach(function (p) {
        if (!p || !p.uid) return;
        var prev = m[p.uid] || {};
        var doc = {};
        if (p.name) doc.name = p.name;
        if (p.avatar) doc.avatar = p.avatar;
        if (prev.lang) doc.lang = prev.lang;          /* no pisar el idioma ya sabido */
        if (prev.name === doc.name && prev.avatar === doc.avatar) return;
        m[p.uid] = doc;
        tocado++;
      });
      if (!tocado) return rows;
      localStorage.setItem(MIRROR_KEY, JSON.stringify(m));
    } catch (e) {}
    return rows;
  }

  function search(text) {
    var q = fold(text);
    if (q.length < MIN_CHARS) return Promise.resolve([]);
    if (!active()) return Promise.resolve([]);
    var me = uid();
    return ST().listCol(COL, function (ref) {
      return ref.orderBy('nameFold').startAt(q).endAt(q + '\uf8ff').limit(LIMIT);
    }).then(function (rows) {
      var out = [];
      (rows || []).forEach(function (d) {
        var u = d && d._id;
        if (!u || u === me) return;                       /* yo no me busco */
        /* a quien he bloqueado no me lo devuelve el buscador jamás */
        try { if (window.CFBlocks && CFBlocks.isBlocked({ uid: u, seed: u })) return; } catch (e) {}
        out.push({ uid: u, seed: u, name: d.name || '', avatar: d.avatar || null,
                   role: d.role || null, lastSeen: d.lastSeen || null, online: online(d.lastSeen) });
      });
      return espejar(out);
    }).catch(function () { return []; });
  }

  /* ── la LISTA COMPLETA (build 1.0.3) ────────────────────────────────────
     Decisión del fundador del 29 ago 2026: la pestaña «Chronic Friends» enseña
     a TODAS las personas con cuenta verificada, estén conectadas o no. Hasta
     hoy no se veía a nadie hasta escribir 2 letras, y con el directorio casi
     vacío la pantalla parecía rota. Esto es el censo; `search` sigue siendo
     el filtro cuando se teclea.

     🔒 EL LÍMITE DE 20 NO ES UNA ELECCIÓN: lo imponen las reglas de la nube
     (firestore.rules, bloque CHAT9: `allow list: if verified() &&
     request.query.limit <= 20`). Pedir 21 no devuelve 21: devuelve DENEGADO.
     Por eso esto pagina en vez de traerlo todo — y por eso no hubo que tocar
     ni republicar las reglas para el 1.0.3.

     EL CURSOR es el último `nameFold` entregado, no un objeto de Firestore:
     así sobrevive a que la interfaz lo guarde en un estado de React y no
     obliga a la pantalla a saber nada de la base de datos.
     ⚠️ Con dos personas de nameFold idéntico la página podría saltarse a una;
     desde el 1.0.3 los nombres son ÚNICOS (isNameTaken, abajo), así que el
     caso solo puede venir de una cuenta anterior. Se prefiere ese riesgo
     mínimo a paginar por __name__, que en compat obliga a pasar la ruta
     entera del documento y se rompe en silencio si cambia la colección. */
  function list(opts) {
    if (!active()) return Promise.resolve({ people: [], cursor: null, done: true });
    var cursor = opts && opts.cursor ? String(opts.cursor) : null;
    var me = uid();
    return ST().listCol(COL, function (ref) {
      var q = ref.orderBy('nameFold');
      if (cursor) q = q.startAfter(cursor);
      return q.limit(LIMIT);
    }).then(function (rows) {
      rows = rows || [];
      var out = [], last = cursor;
      rows.forEach(function (d) {
        var u = d && d._id;
        if (u) last = d.nameFold || last;
        if (!u || u === me) return;                        /* yo no salgo en mi lista */
        try { if (window.CFBlocks && CFBlocks.isBlocked({ uid: u, seed: u })) return; } catch (e) {}
        out.push({ uid: u, seed: u, name: d.name || '', avatar: d.avatar || null,
                   role: d.role || null, lastSeen: d.lastSeen || null, online: online(d.lastSeen) });
      });
      espejar(out);
      /* `done` mira las filas CRUDAS, no las filtradas: si la tanda venía
         llena pero era toda gente bloqueada, todavía queda por leer. */
      return { people: out, cursor: last, done: rows.length < LIMIT };
    }).catch(function () { return { people: [], cursor: cursor, done: true }; });
  }

  /* ── ¿ESE NOMBRE ESTÁ COGIDO? (build 1.0.3) ─────────────────────────────
     Decisión del fundador del 29 ago 2026: dos personas no pueden llamarse
     igual. Se compara por `nameFold`, o sea SIN mayúsculas y SIN acentos: si
     «José» está cogido, «jose» también lo está. Es lo que se quiere — el
     objetivo es que no haya dos personas indistinguibles en la lista.

     No es un candado de seguridad y no pretende serlo: dos móviles que
     guarden el mismo nombre en el mismo segundo pasarían los dos. Las reglas
     de la nube no pueden comprobar unicidad (no saben consultar otras
     fichas), así que esto es cortesía de interfaz, no una garantía. Con esta
     escala de usuarios la carrera es teórica; si algún día importa, se
     resuelve con una colección `names/{nameFold}` reservada por el dueño. */
  function isNameTaken(name) {
    var q = fold(name);
    if (!q) return Promise.resolve({ taken: false, suggestions: [] });
    if (!active()) return Promise.resolve({ taken: false, suggestions: [] });
    var me = uid();
    return ST().listCol(COL, function (ref) {
      return ref.where('nameFold', '==', q).limit(5);
    }).then(function (rows) {
      var taken = false;
      (rows || []).forEach(function (d) {
        /* mi propia ficha no me bloquea a mí mismo: si no cambio el nombre,
           guardar el perfil no puede decirme que mi nombre está cogido */
        if (d && d._id && d._id !== me) taken = true;
      });
      if (!taken) return { taken: false, suggestions: [] };
      return suggest(String(name).trim()).then(function (s) {
        return { taken: true, suggestions: s };
      });
    }).catch(function () { return { taken: false, suggestions: [] }; });
  }

  /* Propone alternativas y COMPRUEBA que estén libres antes de ofrecerlas:
     sugerir un nombre que también está cogido es peor que no sugerir nada.
     Una sola consulta con `in` (tope de 10 valores en Firestore, y 20 en las
     reglas) en vez de una por candidato. */
  function suggest(base) {
    var cand = [];
    ['M.', 'R.', 'S.', 'B.', 'L.'].forEach(function (ini) { cand.push(base + ' ' + ini); });
    cand.push(base + ' 2');
    cand.push(base + ' 3');
    var folds = cand.map(fold);
    return ST().listCol(COL, function (ref) {
      return ref.where('nameFold', 'in', folds).limit(20);
    }).then(function (rows) {
      var cogidos = {};
      (rows || []).forEach(function (d) { if (d && d.nameFold) cogidos[d.nameFold] = true; });
      var libres = [];
      cand.forEach(function (c) { if (!cogidos[fold(c)] && libres.length < 3) libres.push(c); });
      return libres;
    }).catch(function () { return cand.slice(0, 3); });
  }

  /* ── arranque ───────────────────────────────────────────────────────────
     Se republica al entrar y cada vez que cambie el perfil (nombre o foto):
     si no, el buscador encontraría a la gente por un nombre que ya cambió. */
  var wired = false;
  function start() {
    if (!active()) return;
    publish();
    arrancarLatido();
    if (wired) return;
    wired = true;
    try {
      if (window.CFProfile && window.CFProfile.subscribe) {
        window.CFProfile.subscribe(function () { if (active()) publish(); });
      }
    } catch (e) {}
  }
  function stop() { wired = false; }

  var API = {
    get available() { return active(); },
    search: search,
    list: list,
    isNameTaken: isNameTaken,
    findable: findable,
    setFindable: setFindable,
    publish: publish,
    fold: fold,
    online: online,          /* CHAT1a: ¿pinto el punto verde? */
    _latido: latido,
    _start: start,
    _stop: stop,
  };
  try { window.CFDirectory = API; } catch (e) {}

  try { window.addEventListener('cf-auth-changed', function () { setTimeout(start, 600); }); } catch (e) {}
  if (document.readyState === 'loading') {
    try { document.addEventListener('DOMContentLoaded', function () { setTimeout(start, 1600); }); } catch (e) {}
  } else { setTimeout(start, 1600); }
})();

}catch(e){cfFallo(e)}
try{
/* ===== Firebase · PIONEROS — «los 500 primeros, sean cuando sean» ==========
   Capa persistente (webapp/vendor/): sobrevive a los reexports de Claude
   Design, igual que cf-identity.js, firebase-friends.js o firebase-directory.js.

   QUÉ RESUELVE (decisión del fundador, 20 ago 2026): el regalo de 14 meses no es
   para «quien entre antes de tal fecha», es para las 500 PRIMERAS CUENTAS. Eso
   es un contador, y un contador no cabe en una constante del build: dos móviles
   que se instalan el mismo minuto no pueden decidir cada uno por su cuenta si
   les toca. Lo decide el servidor, una sola vez, y aquí sólo se LEE.

   🔑 POR QUÉ EL NÚMERO NO SE RECALCULA NUNCA: si el veredicto fuera «¿hay menos
   de 500 cuentas?», el pionero nº 300 dejaría de serlo el día que entrara el
   nº 501. Se asigna en el momento de reclamarlo y se graba; a partir de ahí es
   suyo. El servidor guarda el número de orden (`seq`) además del sí/no, para
   poder enseñar algún día «eres el pionero nº 137».

   EN LA NUBE (contrato exacto de firestore.rules):
     system/founders                { count }        ← el contador; NADIE lo escribe desde la app
     users/{uid}/entitlement/founder { founder, seq, claimedAt }
   El documento del usuario es de SOLO LECTURA para su dueño: lo escribe la
   Cloud Function con el SDK admin, que se salta las reglas. Si se pudiera
   escribir desde el cliente, cualquiera se declararía pionero en 10 segundos.

   ⚠️ SÍNCRONO A PROPÓSITO: cfIsFounder() (design/foodscan.jsx) se llama en
   pleno render y no puede esperar a la red. Por eso get() devuelve lo que ya
   hay —memoria o caché de localStorage— y NUNCA una promesa; cuando llega el
   veredicto de verdad se avisa con el evento `cf-founder` y la pantalla se
   repinta sola.

   API — window.CFFounder
     .available          → ¿hay sesión verificada y Firestore vivo?
     .get()              → { uid, founder, seq } | null   (SÍNCRONO)
     .refresh()          → Promise<veredicto|null>: relee la nube a mano
     ._start() ._stop()  → arranque/parada manual (para los arneses)
   ===================================================================== */
(function () {
  'use strict';

  /* La MISMA clave que usa cfIsFounder() en foodscan.jsx: este módulo es quien
     la escribe (src:'cloud') y el motor de acceso quien la lee. */
  var CACHE_KEY = 'cf_founder_v1';
  var SUB       = 'entitlement/founder';
  /* Junto a la base de datos (europe-west6 = Zúrich), no en europe-west1: el
     veredicto se decide leyendo y escribiendo Firestore, y cruzar de región en
     cada alta es latencia regalada. */
  var CLAIM_URL = 'https://europe-west6-chronic-friends.cloudfunctions.net/reclamarPionero';
  /* Un alta fallida se reintenta, pero no eternamente: si la función está caída
     no se convierte en un bucle de peticiones desde todos los móviles a la vez. */
  var MAX_INTENTOS = 3;

  function CF() { try { return window.CFFirebase || null; } catch (e) { return null; } }
  function ST() { try { return window.CFStore || null; }    catch (e) { return null; } }
  function user() { try { return (CF() && CF().currentUser()) || null; } catch (e) { return null; } }
  function uid()  { var u = user(); return (u && u.uid) || null; }
  function verified() { var u = user(); return !!(u && u.emailVerified); }
  function active() { return !!(ST() && ST().available && CF() && CF().available && uid() && verified()); }

  /* ---- estado en memoria ------------------------------------------------ */
  var veredicto = null;   /* { uid, founder, seq } */
  var unsub     = null;   /* corta la escucha de Firestore */
  var atado     = null;   /* uid al que está atada la escucha actual */
  var intentos  = 0;      /* reclamaciones lanzadas para ESTE uid */

  function leerCache() {
    try { return JSON.parse(localStorage.getItem(CACHE_KEY) || 'null'); } catch (e) { return null; }
  }
  /* La caché es lo que salva a un pionero que abre la app sin cobertura —
     justo el día que peor le viene descubrir que ha perdido el regalo. */
  function guardarCache(v) {
    try {
      localStorage.setItem(CACHE_KEY, JSON.stringify({
        uid: v.uid, founder: !!v.founder, seq: v.seq == null ? null : v.seq, src: 'cloud'
      }));
    } catch (e) {}
  }
  function avisar() {
    try { window.dispatchEvent(new CustomEvent('cf-founder')); } catch (e) {}
  }

  /* Publica el veredicto sólo si CAMBIA algo: sin esta comparación, cada
     snapshot de Firestore repintaría la app entera sin motivo. */
  function publicar(v) {
    var antes = veredicto;
    if (antes && v && antes.uid === v.uid && antes.founder === v.founder && antes.seq === v.seq) return;
    veredicto = v;
    if (v) guardarCache(v);
    avisar();
  }

  /* ---- reclamar el número (una vez por cuenta) -------------------------- */
  /* Se pide al servidor SÓLO si el documento no existe. El servidor decide en
     una transacción: si el contador va por debajo de 500, este uid se lleva el
     siguiente número; si no, se graba founder:false y no se vuelve a preguntar
     nunca más (el documento pasa a existir, así que esta rama no se repite). */
  function reclamar() {
    var u = user();
    if (!u || !verified()) return Promise.resolve(null);
    if (intentos >= MAX_INTENTOS) return Promise.resolve(null);
    intentos += 1;
    if (typeof fetch !== 'function') return Promise.resolve(null);
    return u.getIdToken().then(function (tok) {
      return fetch(CLAIM_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + tok },
        body: '{}'
      });
    }).then(function (r) {
      if (!r.ok) throw new Error('http-' + r.status);
      return r.json();
    }).then(function (j) {
      /* La respuesta se usa como atajo; el que manda es el snapshot de
         Firestore, que llegará solo un instante después. */
      if (j && j.ok && uid()) publicar({ uid: uid(), founder: !!j.founder, seq: j.seq == null ? null : j.seq });
      return j;
    }).catch(function (e) {
      try { console.warn('[CFFounder] no se pudo reclamar el número de pionero:', e && e.message); } catch (_) {}
      return null;
    });
  }

  /* ---- escucha del documento propio ------------------------------------- */
  function atar() {
    var id = uid();
    if (!active() || !id) return;
    if (atado === id && unsub) return;      /* ya escuchando a esta cuenta */
    soltar();
    atado = id; intentos = 0;

    /* Antes de que llegue nada de la red: la caché, si es de ESTA cuenta. El
       regalo es de una cuenta, no de un móvil — con otro uid no vale. */
    var c = leerCache();
    if (c && c.uid === id) veredicto = { uid: id, founder: !!c.founder, seq: c.seq == null ? null : c.seq };
    else veredicto = null;
    /* PION1 (3 oct 2026): se AVISA aquí aunque el veredicto salga de la caché. La
       portada se pinta ANTES de que haya sesión (~2-3 s) y en ese momento la app solo
       tiene el id local 'pat:<correo>', que no casa con el uid de la caché: para ella
       NO es pionero y pinta las etiquetas del plan gratuito. Sin este aviso nadie la
       repintaba — la nube llega después diciendo lo mismo y publicar() calla. Lo vio
       El fundador (pionero nº 3): las etiquetas solo se iban pasando por Ajustes.
       Prueba: tools/tests/pion1-portada-harness.mjs (control con la capa de antes). */
    avisar();

    unsub = ST().onDoc('users/' + id + '/' + SUB, function (d) {
      if (uid() !== id) return;             /* llegó tarde: ya hay otra sesión */
      if (d) {
        publicar({ uid: id, founder: !!d.founder, seq: d.seq == null ? null : d.seq });
      } else {
        /* El documento no existe: esta cuenta nunca ha reclamado su número.
           Pasa con las cuentas nuevas y con las que ya existían antes de que
           esto se construyera. */
        reclamar();
      }
    });
  }

  function soltar() {
    try { if (unsub) unsub(); } catch (e) {}
    unsub = null; atado = null;
  }

  /* Al cerrar sesión se borra el veredicto de memoria pero NO la caché: si
     vuelve a entrar la misma cuenta, sigue siendo pionera desde el primer
     render. Si entra otra, el uid no coincidirá y no heredará nada. */
  function alCambiarSesion() {
    if (active()) atar();
    else { soltar(); if (veredicto) { veredicto = null; avisar(); } }
  }

  var API = {
    get available() { return active(); },
    get: function () { return veredicto; },
    refresh: function () {
      var id = uid();
      if (!active() || !id || !ST()) return Promise.resolve(null);
      return ST().get('users/' + id + '/' + SUB).then(function (d) {
        if (uid() !== id) return null;
        if (d) { publicar({ uid: id, founder: !!d.founder, seq: d.seq == null ? null : d.seq }); return veredicto; }
        return reclamar().then(function () { return veredicto; });
      }).catch(function () { return null; });
    },
    _start: function () { alCambiarSesion(); },
    _stop: soltar
  };

  window.CFFounder = API;

  try {
    if (CF() && CF().onState) CF().onState(function () { alCambiarSesion(); });
  } catch (e) {}
  /* Y un intento al cargar, por si la sesión ya estaba restaurada antes de que
     este fichero se ejecutara. */
  try { alCambiarSesion(); } catch (e) {}

  try { console.log('[CFFounder] listo · veredicto de pionero desde la nube'); } catch (e) {}
})();

}catch(e){cfFallo(e)}
try{
/* ===== Firebase · GAM1 — TORNEO DE PASOS ==================================
   Capa persistente (webapp/vendor/): sobrevive a los reexports de Claude
   Design, igual que firebase-directory.js o firebase-friends.js.

   QUÉ ES (idea del fundador, 21 ago 2026): el contador de pasos deja de ser un
   número muerto y pasa a ser un torneo — día, semana, mes y año — que se
   reinicia solo el 1 de enero. Decisiones suyas del 21 ago:
     · DOS listas, en pestañas: «Amigos» y «Global».
     · Sólo compite quien tenga HealthSync conectado. El check-in NO se toca:
       ahí los pasos son un RANGO de texto («2k-5k») y con eso no se ordena nada.
     · GRATIS para todos. No lleva candado: es lo que hace volver a la app.

   🚨 CONSENTIMIENTO — NO ES UN ADORNO (App Store 5.1.3): los pasos vienen de
   HealthKit / Health Connect. Enseñárselos a otros usuarios es compartir un
   dato de salud, así que el interruptor nace APAGADO y apagarlo BORRA el
   documento de la nube (no marca un campo: lo que no está no se puede leer).
   Es la misma decisión que se tomó en CHAT9 con «que me puedan encontrar».

   📅 POR QUÉ EL AÑO EMPIEZA CUANDO TE APUNTAS, Y NO EL 1 DE ENERO PASADO:
   la app sólo pide 30 días al teléfono (healthsync.jsx → query(30)), y en
   Android no puede pedir más: el manifiesto declara READ_STEPS/SLEEP/EXERCISE
   pero NO `READ_HEALTH_DATA_HISTORY`, que es el permiso que Health Connect
   exige para leer más allá de 30 días (comprobado en native/app.json:62-64).
   Así que el total anual se ACUMULA hacia delante: al apuntarse se rellena con
   lo que haya en el espejo (hasta 30 días) y a partir de ahí crece solo.

   EN LA NUBE (contrato exacto de firestore.rules, bloque GAM1) — UN SOLO DOC:
     steps_board/{uid}   { name, avatar?, d,dKey, w,wKey, m,mKey, y,yKey, updatedAt, dataTs? }
     dataTs (1.0.7, 26 sep 2026) = la hora en que el TELÉFONO entregó esos pasos.
     Es lo único que la tabla enseña como «hace X». updatedAt no sirve para eso:
     los móviles con la 1.0.6 o anterior escriben ahí la hora de PUBLICAR, y con
     ella la 1.0.7 diría «ahora mismo» junto a pasos viejos (el caso de Alex).
     Fila sin dataTs → sin hora. Auditoría del 26 sep, Historial CF [2560].

   🔒 DE TU SALUD SALEN CUATRO NÚMEROS Y NADA MÁS (decisión del fundador, 22 ago
   2026, opción B). Hubo una versión que subía además el desglose DÍA A DÍA a un
   documento privado, para que cambiar de teléfono no pusiera el año a cero. Se
   quitó a propósito: la política de privacidad promete que las lecturas de
   Apple Health y Health Connect no salen del móvil, y cuanto menos haya que
   excepcionar de esa promesa, mejor. El desglose vive SOLO en el teléfono
   (localStorage). Precio: en un móvil nuevo el año empieza otra vez, y se
   rellena solo con los 30 días que el teléfono sabe dar. Lo paga un caso raro,
   y ni siquiera pierde el mes en curso.

   🪤 HONESTIDAD SOBRE LAS TRAMPAS: el número lo manda el teléfono, así que es
   falsificable por definición. Aquí hay un tope por día (100.000) y las reglas
   validan tipos y topes. Eso frena el disparate, no al que se empeñe. Mientras
   no haya PREMIO, es proporcionado; el día que lo haya, esto no basta.

   API — window.CFStepsBoard
     .available          → ¿sesión verificada + Firestore vivo?
     .hasSteps()         → ¿HealthSync conectado y con permiso de pasos?
     .enabled()          → ¿participo? (por defecto NO)
     .setEnabled(bool)   → Promise: publica mi ficha o la BORRA
     .mine()             → { d, w, m, y } míos (SÍNCRONO, aunque no participe)
                           · null si no hay NI UN día con dato
                           · el periodo sin ningún día vale undefined, nunca 0
     .sync()             → Promise: recalcula desde el espejo y publica
     .top(periodo,ámbito)→ Promise<[{uid,name,avatar,n,me,updatedAt}]>
                           periodo 'd'|'w'|'m'|'y' · ámbito 'global'|'friends'
                           updatedAt = de cuándo son esos pasos (ms, sale de
                           dataTs) o null si no se sabe: entonces no se pinta
     ._start() ._stop()  → arranque/parada manual (para los arneses)
   ===================================================================== */
(function () {
  'use strict';

  var COL        = 'steps_board';
  var ON_KEY     = 'cf_steps_board_v1';   /* ¿participo? */
  var DAYS_KEY   = 'cf_sb_days_v1';       /* mi desglose, copia local */
  var HS_DAYS    = 'cf_hs_days_v1';       /* el espejo de HealthSync */
  var HS_STATE   = 'cf_healthsync_v1';    /* estado de la conexión */
  var TOP        = 50;
  /* Tope por día. El récord del mundo anda por 100.000 y esto no es una app de
     atletismo: por encima, el dato es basura o trampa y no se cuenta. */
  var CAP_DIA    = 100000;

  function CF() { try { return window.CFFirebase || null; } catch (e) { return null; } }
  function ST() { try { return window.CFStore || null; }    catch (e) { return null; } }
  function user() { try { return (CF() && CF().currentUser()) || null; } catch (e) { return null; } }
  function uid()  { var u = user(); return (u && u.uid) || null; }
  function verified() { var u = user(); return !!(u && u.emailVerified); }
  function active() { return !!(ST() && ST().available && CF() && CF().available && uid() && verified()); }
  function now() {
    try { return (window.CFClock && window.CFClock.now && window.CFClock.now()) || Date.now(); } catch (e) { return Date.now(); }
  }
  function leer(k) { try { return JSON.parse(localStorage.getItem(k) || 'null'); } catch (e) { return null; } }
  function escribir(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) {} }

  /* ---- claves de periodo, en hora LOCAL del usuario ---------------------
     El «día» tiene que ser el suyo: a las 02:00 en España el día UTC ya ha
     cambiado, y su lunes empezaría el domingo por la noche. */
  function p2(n) { return String(n).padStart(2, '0'); }
  function dKeyOf(d) { return d.getFullYear() + '-' + p2(d.getMonth() + 1) + '-' + p2(d.getDate()); }
  function mKeyOf(d) { return d.getFullYear() + '-' + p2(d.getMonth() + 1); }
  function yKeyOf(d) { return String(d.getFullYear()); }
  /* Semana ISO-8601: empieza el LUNES y la semana 1 es la del primer jueves.
     Es la que usan Europa entera y el propio Health Connect. */
  function wKeyOf(d) {
    var t = new Date(d.getFullYear(), d.getMonth(), d.getDate());
    var dow = (t.getDay() + 6) % 7;              /* lunes=0 … domingo=6 */
    t.setDate(t.getDate() - dow + 3);            /* al jueves de esa semana */
    var jueves = t.getTime();
    /* el jueves de la semana 1 es siempre el de la semana del 4 de enero */
    var primerJueves = new Date(t.getFullYear(), 0, 4);
    primerJueves.setDate(primerJueves.getDate() - ((primerJueves.getDay() + 6) % 7) + 3);
    var semana = 1 + Math.round((jueves - primerJueves.getTime()) / 604800000);
    return t.getFullYear() + '-W' + p2(semana);
  }
  function claves(ts) {
    var d = new Date(ts == null ? now() : ts);
    return { d: dKeyOf(d), w: wKeyOf(d), m: mKeyOf(d), y: yKeyOf(d) };
  }
  /* a qué periodos pertenece un día suelto, para poder sumarlo o no */
  function clavesDeDia(ds) {
    var p = ds.split('-');
    var d = new Date(Number(p[0]), Number(p[1]) - 1, Number(p[2]));
    return { d: dKeyOf(d), w: wKeyOf(d), m: mKeyOf(d), y: yKeyOf(d) };
  }

  /* ---- ¿tiene pasos que contar? ---------------------------------------- */
  function hasSteps() {
    var s = leer(HS_STATE);
    if (!s || s.status !== 'connected') return false;
    return !!(s.granted && s.granted.steps);
  }

  /* ---- mi desglose: espejo de HealthSync + lo ya acumulado -------------- */
  /* El espejo sólo llega a 30 días; lo anterior se conserva porque ya se
     guardó aquí el día que se leyó. Se poda al AÑO EN CURSO: el 1 de enero
     todo el mundo aparece a cero y no queda basura del año pasado. */
  function mezclarDias() {
    var acc = leer(DAYS_KEY) || {};
    var esp = leer(HS_DAYS) || {};
    Object.keys(esp).forEach(function (ds) {
      var n = esp[ds] && esp[ds].steps;
      if (typeof n !== 'number' || !isFinite(n) || n <= 0) return;
      acc[ds] = Math.min(Math.round(n), CAP_DIA);
    });
    /* 🪤 LA PODA NO PUEDE SER «SÓLO EL AÑO EN CURSO»: la semana ISO que cruza
       el 31 de diciembre pertenece al año viejo (1 ene 2027 = 2026-W53), y
       borrando diciembre esa tabla saldría a cero para todos justo ese día.
       Se poda por ANTIGÜEDAD y es el TOTAL ANUAL el que mira el año. */
    var limite = now() - 400 * 86400000;
    var limpio = {};
    Object.keys(acc).forEach(function (ds) {
      var pp = ds.split('-');
      var t = new Date(Number(pp[0]), Number(pp[1]) - 1, Number(pp[2])).getTime();
      if (!isFinite(t) || t < limite) return;
      var n = acc[ds];
      if (typeof n === 'number' && isFinite(n) && n > 0) limpio[ds] = Math.min(Math.round(n), CAP_DIA);
    });
    escribir(DAYS_KEY, limpio);
    return limpio;
  }

  function totales(dias) {
    var k = claves(null);
    var t = { d: 0, w: 0, m: 0, y: 0 };
    Object.keys(dias).forEach(function (ds) {
      var n = dias[ds], c = clavesDeDia(ds);
      /* cada periodo se mira por su cuenta: el año sólo suma el año en curso,
         pero la semana del 1 de enero sigue sumando los días de diciembre que
         le pertenecen (ISO), que es como lo cuenta el calendario de verdad */
      if (c.y === k.y) t.y += n;
      if (c.m === k.m) t.m += n;
      if (c.w === k.w) t.w += n;
      if (c.d === k.d) t.d += n;
    });
    return t;
  }

  /* 🔢 25 ago 2026 — «TUS PASOS 0» ERA UN NÚMERO INVENTADO.
     mine() leía SOLO DAYS_KEY, la copia local que rellena sync(); y sync() se
     rinde antes de escribirla si no participas (enabled=false). Resultado:
     alguien con Apple Health conectado y 6.200 pasos de hoy abría el torneo y
     leía «Tus pasos 0» justo al lado de la tarjeta que decía 6.200.
     Dos cambios, los dos en la misma dirección — no enseñar números que no
     vienen del sistema:
       1. Se fusiona también HS_DAYS, el espejo de HealthSync, que existe
          participes o no. En memoria y SIN escribir: mine() es de solo lectura
          (quien escribe es mezclarDias(), desde sync()).
       2. Sin un solo día con dato se devuelve null, y un periodo sin ningún día
          queda `undefined` en vez de 0. El consumidor (design/stepsboard.jsx:281)
          hace Number.isFinite(Number(mine[period])): con undefined da NaN y la
          tira «Tus pasos» no se pinta — que es la instrucción del fundador del 25
          ago («—», nunca 0) aplicada aquí abajo.
     ⚠️ Un 0 SÍ es legítimo cuando hay días en ese periodo y suman 0: ese cero
     lo ha andado la persona, no me lo he inventado yo. */
  function diasMios() {
    var acc = {};
    var meter = function (mapa, sacar) {
      Object.keys(mapa || {}).forEach(function (ds) {
        var n = sacar(mapa[ds]);
        if (typeof n !== 'number' || !isFinite(n) || n <= 0) return;
        acc[ds] = Math.min(Math.round(n), CAP_DIA);
      });
    };
    meter(leer(DAYS_KEY), function (v) { return v; });
    /* el espejo va DESPUÉS: manda el dato del teléfono, igual que en mezclarDias() */
    meter(leer(HS_DAYS), function (v) { return v && v.steps; });
    return acc;
  }

  function mine() {
    var dias = diasMios();
    if (!Object.keys(dias).length) return null;      /* ni un dato → la tira no se pinta */
    var k = claves(null);
    var t = { d: undefined, w: undefined, m: undefined, y: undefined };
    Object.keys(dias).forEach(function (ds) {
      var n = dias[ds], c = clavesDeDia(ds);
      if (c.y === k.y) t.y = (t.y || 0) + n;
      if (c.m === k.m) t.m = (t.m || 0) + n;
      if (c.w === k.w) t.w = (t.w || 0) + n;
      if (c.d === k.d) t.d = (t.d || 0) + n;
    });
    return t;
  }

  /* ---- el interruptor --------------------------------------------------- */
  /* APAGADO por defecto: nadie publica un dato de salud sin decir que sí. */
  /* !! delante: sin él, con la clave sin escribir esto devolvía `null` en vez
     de `false` — falso igual, pero la UI compara y el contrato dice booleano. */
  function enabled() { var v = leer(ON_KEY); return !!(v === true || (v && v.on === true)); }

  function borrar() {
    var me = uid();
    if (!me || !ST()) return Promise.resolve({ ok: true });
    return ST().del(COL + '/' + me).catch(function () { return { ok: false }; });
  }

  function setEnabled(on) {
    escribir(ON_KEY, { on: !!on, ts: now() });
    visto = !!on;                                /* A5: lo decidido AQUÍ no es un cambio que llega de la nube */
    try { window.dispatchEvent(new CustomEvent('cf-steps-board')); } catch (e) {}
    if (!on) return borrar();
    return sync();
  }

  /* ---- publicar --------------------------------------------------------- */
  function miPerfil() {
    var me = uid();
    if (!me || !ST()) return Promise.resolve(null);
    return ST().get('users/' + me + '/public/profile').then(function (d) { return d || null; })
      .catch(function () { return null; });
  }

  /* GAM3 (25 sep 2026) — ¿DE CUÁNDO SON ESTOS NÚMEROS? updatedAt decía «cuándo
     se publicó», y sync() también corre cuando solo cambia el ESTADO de Salud
     (al volver a la app el móvil reenvía el estado): se republicaban los pasos
     VIEJOS con la hora NUEVA. Alex vio a las 22:46 los 161 pasos que el fundador
     tenía a las 06:48. Ahora updatedAt es la hora en que el teléfono entregó
     datos por última vez (cf_healthsync_v1.lastDataTs, que escribe _data en
     healthsync.jsx); solo si no la hay, la de ahora. */
  function frescura() {
    var s = leer(HS_STATE);
    var t = s && Number(s.lastDataTs);
    return (t && isFinite(t) && t > 0 && t <= now() + 60000) ? t : now();
  }
  /* dataTs: la misma hora, pero SOLO si el teléfono la sabe. Sin ella no se
     escribe (la tabla no pinta hora), nunca «ahora» por defecto. */
  function horaDatos() {
    var s = leer(HS_STATE);
    var t = s && Number(s.lastDataTs);
    return (t && isFinite(t) && t > 0 && t <= now() + 60000) ? Math.min(t, now()) : null;
  }

  function sync() {
    if (!active()) return Promise.resolve({ ok: false, code: 'unavailable' });
    if (!enabled()) return Promise.resolve({ ok: false, code: 'off' });
    if (!hasSteps()) return Promise.resolve({ ok: false, code: 'no-healthsync' });
    var me = uid();
    var dias = mezclarDias();
    var t = totales(dias);
    var k = claves(null);
    return miPerfil().then(function (p) {
      /* M2 (2.ª revisión): leer la ficha tarda; si entretanto llegó un «fuera» (de la nube o de esta misma pantalla), esta
         escritura saldría DESPUÉS del borrado y dejaría la fila publicada. Se vuelve a mirar antes de escribir. */
      if (!active() || !enabled() || uid() !== me) return { ok: false, code: 'off' };
      var name = ((p && p.name) || '').toString().trim().slice(0, 80);
      /* sin nombre público no se publica: una fila sin nombre en una tabla no
         le dice nada a nadie y sólo engorda la colección */
      if (!name) return { ok: false, code: 'no-name' };
      var doc = {
        name: name,
        d: t.d, dKey: k.d,
        w: t.w, wKey: k.w,
        m: t.m, mKey: k.m,
        y: t.y, yKey: k.y,
        updatedAt: frescura()
      };
      var hd = horaDatos();
      if (hd) doc.dataTs = hd;
      var av = (p && p.avatar) ? String(p.avatar).slice(0, 512) : null;
      if (av) doc.avatar = av;
      /* 🔒 Aquí NO se sube nada más. El desglose por días se queda en el
         teléfono: ver la cabecera (decisión del fundador del 22 ago 2026). */
      return ST().colSet(COL, me, doc, { overwrite: true }).then(function (r) {
        try { window.dispatchEvent(new CustomEvent('cf-steps-board')); } catch (e) {}
        return r;
      });
    });
  }

  /* ---- las tablas ------------------------------------------------------- */
  var CAMPO = { d: 'd', w: 'w', m: 'm', y: 'y' };
  var CLAVE = { d: 'dKey', w: 'wKey', m: 'mKey', y: 'yKey' };

  function fila(doc, me) {
    return {
      uid: doc._id,
      name: doc.name || '',
      avatar: doc.avatar || null,
      /* GAM3: de cuándo es el número (ms). Sale de dataTs, que solo escribe la
         1.0.7 en adelante (ver cabecera): una fila de un móvil con la 1.0.6 no
         lo trae y va SIN hora. Sin dato, null: la interfaz no pinta ninguna
         hora — nunca se inventa. */
      updatedAt: (typeof doc.dataTs === 'number' && isFinite(doc.dataTs) && doc.dataTs > 0) ? doc.dataTs : null,
      n: 0,
      me: doc._id === me
    };
  }

  /* GLOBAL: una consulta ordenada. Necesita índice compuesto (clave + total).
     El filtro por la clave del periodo es lo que impide que la tabla de HOY
     enseñe los pasos de AYER de quien no ha abierto la app. */
  function topGlobal(per) {
    var campo = CAMPO[per] || 'd', clave = CLAVE[per] || 'dKey';
    var k = claves(null)[per] || claves(null).d;
    var me = uid();
    return ST().listCol(COL, function (c) {
      return c.where(clave, '==', k).orderBy(campo, 'desc').limit(TOP);
    }).then(function (docs) {
      return docs.map(function (d) { var f = fila(d, me); f.n = d[campo] || 0; return f; });
    });
  }

  /* AMIGOS: se leen sus documentos y se ordena aquí. Con una lista de amigos
     normal son unas pocas lecturas y no hace falta ningún índice. */
  function topFriends(per) {
    var campo = CAMPO[per] || 'd', clave = CLAVE[per] || 'dKey';
    var k = claves(null)[per] || claves(null).d;
    var me = uid();
    var ids = [];
    try {
      var l = (window.CFFriends && window.CFFriends.list && window.CFFriends.list()) || [];
      l.forEach(function (f) { if (f && f.uid) ids.push(f.uid); });
    } catch (e) {}
    if (me) ids.push(me);                       /* uno también compite */
    if (!ids.length) return Promise.resolve([]);
    return Promise.all(ids.map(function (id) {
      return ST().get(COL + '/' + id).then(function (d) {
        if (!d) return null;
        if (d[clave] !== k) return null;        /* su dato es de otro periodo */
        var f = fila({ _id: id, name: d.name, avatar: d.avatar, updatedAt: d.updatedAt, dataTs: d.dataTs }, me);
        f.n = d[campo] || 0;
        return f;
      }).catch(function () { return null; });
    })).then(function (rows) {
      return rows.filter(Boolean).sort(function (a, b) { return b.n - a.n; }).slice(0, TOP);
    });
  }

  function top(per, ambito) {
    if (!active()) return Promise.resolve([]);
    return (ambito === 'friends' ? topFriends(per || 'd') : topGlobal(per || 'd'));
  }

  /* ---- arranque --------------------------------------------------------- */
  /* A5 + 2.ª revisión (M2): con el motor de sync, un «dentro» no publica antes de ver una foto DEL SERVIDOR de esta sesión
     (la primera suele salir de la caché del aparato, con lo que vio la última vez: si otro aparato salió del torneo, aquí
     aún diría «dentro»). Lo del arranque lo hace revisar(), abajo. Un «fuera» se obedece con cualquier foto. */
  var nubeVista = false;
  function esperaNube() { return !!window.CFSync && !nubeVista; }
  function start() {
    if (!active() || esperaNube()) return;
    if (enabled() && hasSteps()) sync();
  }
  function stop() {}

  var API = {
    get available() { return active(); },
    hasSteps: hasSteps,
    enabled: enabled,
    setEnabled: setEnabled,
    mine: mine,
    sync: sync,
    top: top,
    _start: start,
    _stop: stop
  };

  window.CFStepsBoard = API;

  /* 🙋 A5 (revisión de la Política v3.7, 8 nov 2026) — EL INTERRUPTOR VIAJA CON LA CUENTA: firebase-sync.js lo sube y lo
     baja (HEALTH_KEYS + CONSENT: si dos aparatos chocan, gana el «no»). Si llega de la nube un interruptor distinto del
     de aquí, se obedece en el acto: apagado en otro aparato → se BORRA mi fila (antes este aparato la volvía a crear con
     cada dato de Salud); encendido → se publica. La hoja se repinta con 'cf-steps-board'.
     Banco: tools/tests/permisos-aparatos-harness.mjs. */
  /* 2.ª revisión (M1): con «fuera», retirar nunca hace daño. Al cambiar a «fuera» se borra la fila; y una vez por sesión,
     al ver el servidor, se MIRA si queda una fila mía (una lectura), por si este aparato perdió un choque en otra sesión o
     otro aparato —uno con la versión de antes— la volvió a crear: si está, se borra. Solo quien decidió alguna vez
     (la caja existe); quien nunca entró no gasta ni la lectura. */
  function decidido() { return leer(ON_KEY) !== null; }
  function quitarSiQueda() {
    var me = uid();
    if (!me || !ST() || typeof ST().get !== 'function') return;
    Promise.resolve(ST().get(COL + '/' + me)).then(function (d) {
      if (d && !enabled() && active() && uid() === me) borrar();
    }, function () {});
  }
  var visto = enabled();
  /* servidor = la foto es del servidor (o un choque que el motor de sync acaba de decidir leyendo la nube: 'cf-sync-permiso'
     no cuenta como foto entera, así que no marca «ya he visto la nube») */
  function revisar(servidor, foto) {
    var e = enabled(), cambio = e !== visto, primera = foto && servidor && !nubeVista;
    visto = e;
    if (foto && servidor) nubeVista = true;
    if (cambio) { try { window.dispatchEvent(new CustomEvent('cf-steps-board')); } catch (x) {} }
    if (!active()) return;
    if (!e) {
      if (cambio) borrar();
      else if (primera && decidido()) quitarSiQueda();
      return;
    }
    if (nubeVista && (cambio || primera) && hasSteps()) sync();
  }
  try { window.addEventListener('cf-sync-cloud', function (ev) { revisar(!(ev && ev.detail && ev.detail.fromCache === true), true); }); } catch (e) {}
  try { window.addEventListener('cf-sync-permiso', function (ev) { if (!ev || !ev.detail || ev.detail.key === ON_KEY) revisar(true, false); }); } catch (e) {}
  try { if (CF() && CF().onState) CF().onState(function () { visto = enabled(); nubeVista = false; start(); }); } catch (e) {}
  /* cada vez que el teléfono manda datos nuevos, se republica */
  try { window.addEventListener('cf-hs-changed', function () { if (!esperaNube() && enabled() && hasSteps()) sync(); }); } catch (e) {}
  try { start(); } catch (e) {}

  /* GAM3 (25 sep 2026) — LA HOJA ABIERTA SE REFRESCA SOLA. La hoja del torneo
     (design/stepsboard.jsx) lee la tabla al abrirse y solo se repinta con
     'cf-steps-board'; ese aviso solo salía con MIS publicaciones, así que lo que
     publicaban los demás no llegaba mientras la tenías abierta. Cada minuto con
     la app delante, y al volver a ella, se avisa: si la hoja no está abierta,
     nadie escucha y no cuesta nada. */
  var REFRESCO_MS = 60 * 1000;
  function avisarTabla() {
    try { if (document.visibilityState && document.visibilityState !== 'visible') return; } catch (e) {}
    try { window.dispatchEvent(new CustomEvent('cf-steps-board')); } catch (e) {}
  }
  try { setInterval(avisarTabla, REFRESCO_MS); } catch (e) {}
  try { document.addEventListener('visibilitychange', avisarTabla); } catch (e) {}

  try { console.log('[CFStepsBoard] listo · torneo de pasos'); } catch (e) {}
})();

}catch(e){cfFallo(e)}
try{
/* ===== Firebase · COOP1 — EL MODO «JUNTOS», DE VERDAD =====================
   Capa persistente (webapp/vendor/): sobrevive a los reexports de Claude
   Design, igual que firebase-friends.js o firebase-steps-board.js.

   QUÉ ES (decisión del fundador, 25 sep 2026, opción B + alcance «a»): hacer una
   sala de Meditación o de Flare Mode A LA VEZ con un amigo, como COMPAÑÍA: cada
   uno hace la sala en su móvil y ve que el otro está ahí. Nada se sincroniza
   (ni la música ni la respiración): lo que se comparte es la presencia.
   Hasta la 1.0.6 esto era una MAQUETA de la fase de diseño (design/coop.jsx:
   «transport is SIMULATED»): la invitación no salía del teléfono, el otro
   «aceptaba» solo con un temporizador y la app se inventaba a cinco personas
   (Mara, Ravi…). Historial CF [2547] [2552].

   🚨 NADIE INVENTADO: solo se invita a AMIGOS aceptados (las reglas lo exigen
   con un exists() sobre friendships), el orbe del compañero solo existe si SU
   latido es reciente, y una invitación sin respuesta caduca y se dice.

   EN LA NUBE (contrato exacto de firestore.rules, bloque COOP1) — UN DOC por
   pareja y sentido, con id determinista:
     coop_sessions/{host__guest} {
       host, guest,                 uids de nube; host = quien invita
       toolId, toolName, accent?,   la sala (nombre visible, nunca datos de salud)
       status: 'invited' | 'live' | 'declined' | 'ended',
       createdAt, expiresAt,        la invitación caduca a los 2 minutos
       acceptedAt?, hostSeen?, guestSeen?, endedAt?
     }
   Transiciones: el host crea (invited) y puede borrar · el guest pasa a live o
   declined · cualquiera de los dos pasa live → ended · cada uno solo escribe SU
   latido · cualquiera de los dos borra (limpieza).

   SIN AVISOS PUSH (CHAT7 retirado el 23 ago 2026): la invitación solo llega si
   el amigo tiene la app ABIERTA. Por eso roster() dice quién está en línea de
   verdad (latido del directorio) y la interfaz solo debe ofrecer a esos.

   🩹 AUDITORÍA DEL 26 SEP 2026 (Historial CF [2560]) — cuatro arreglos:
     · EL LATIDO ES DE LA SALA, no de la app: solo se late mientras la sala de
       la sesión está EN PANTALLA, es decir, mientras existe en el DOM su
       envoltorio [data-coop-tool="<toolId>"] (CoopTool de Claude Design, que
       solo se monta con la sala abierta). Antes bastaba con tener la app
       abierta en cualquier pantalla, y el otro veía la luz y «You're both here»
       con el amigo ya fuera del ritual, hasta un día después. 🔴 CONTRATO CON
       CD: ese atributo no se puede quitar ni montar fuera de la sala.
     · SIN SESIONES ZOMBI: si el compañero lleva 10 min sin latir, la sesión se
       termina sola (live → ended). Antes solo acababa pulsando «Leave»; una
       sesión olvidada tapaba las invitaciones nuevas y daba «busy».
     · «{name} está contigo» cuando el compañero LLEGA (su primer latido tras
       aceptar), no al aceptar: al invitado le salía sin nadie al otro lado.
     · RELOJES: la presencia se mide con la hora de MI móvil al RECIBIR el latido
       del otro, no comparando su reloj con el mío (un móvil desfasado rompía
       «Juntos» sin avisar); la caducidad de una invitación recibida, igual.

   API — window.CFCoopCloud
     .available            → ¿sesión verificada + Firestore vivo?
     .state()              → { session, outgoing, incoming }   (SÍNCRONO)
         session  { id, toolId, toolName, accent, partner, role:'host'|'guest',
                    since, partnerPresent, partnerArrived }
                    partnerPresent → su latido llegó hace menos de 45 s
                    partnerArrived → ha latido al menos una vez en esta sesión
                                     (false = aceptó pero aún no ha entrado)
         outgoing { id, toolId, toolName, accent, partner, at, expiresAt,
                    status:'invited'|'declined'|'expired' }
         incoming [{ id, toolId, toolName, accent, from, at, expiresAt }]
         partner / from = { key, uid, seed, name, avatar }
     .roster()             → Promise<[{uid, key, seed, name, avatar, online}]>
                             mis amigos aceptados; online = latido del directorio
     .invite(tool, uid)    → Promise<{ok, code}>  tool = {id, name, accent}
     .cancel()             → Promise<{ok}>        retira mi invitación
     .accept(id) · .decline(id) · .leave()        → Promise<{ok, code}>
     .dismiss()            → olvida una invitación mía ya rechazada/caducada
     ._start() ._stop() ._tick()                  → para los arneses
   Eventos en window: 'cf-coop' (cambió algo) · 'cf-coop-toast' {name} (el
   compañero LLEGA a la sala por primera vez en esa sesión: el mismo aviso que
   ya pintaba la interfaz; desde el 26 sep, no al aceptar).
   ===================================================================== */
(function () {
  'use strict';

  var COL         = 'coop_sessions';
  var FRIEND_COL  = 'friendships';
  var DIR_COL     = 'directory';
  var CADUCA_MS   = 2 * 60 * 1000;   /* una invitación en directo no espera más */
  var LATIDO_MS   = 15 * 1000;       /* mi latido mientras estoy en la sala */
  var PRESENTE_MS = 45 * 1000;       /* el compañero está si latió hace menos */
  var TICK_MS     = 5 * 1000;        /* repaso de caducidades y presencia */
  var LIMPIEZA_MS = 20 * 1000;       /* cuánto se deja ver «rechazada/sin respuesta» */
  var ONLINE_MS   = 3 * 60 * 1000;   /* mismo criterio que CFDirectory.online() (26 sep: 12 → 3 min) */
  var ZOMBI_MS    = 10 * 60 * 1000;  /* compañero sin latir tanto tiempo → la sesión se termina */
  var RELOJ_MS    = 10 * 60 * 1000;  /* margen para el reloj del OTRO móvil al leer sus horas */

  function CF() { try { return window.CFFirebase || null; } catch (e) { return null; } }
  function ST() { try { return window.CFStore || null; }    catch (e) { return null; } }
  function FR() { try { return window.CFFriends || null; }  catch (e) { return null; } }
  function DIR() { try { return window.CFDirectory || null; } catch (e) { return null; } }
  function user() { try { return (CF() && CF().currentUser()) || null; } catch (e) { return null; } }
  function uid() { var u = user(); return (u && u.uid) || null; }
  function verified() { var u = user(); return !!(u && u.emailVerified); }
  function active() { return !!(ST() && ST().available && CF() && CF().available && uid() && verified()); }
  function now() {
    try { return (window.CFClock && window.CFClock.now && window.CFClock.now()) || Date.now(); } catch (e) { return Date.now(); }
  }
  function visible() { try { return !document.visibilityState || document.visibilityState === 'visible'; } catch (e) { return true; } }
  function emit(tipo, detalle) {
    try { window.dispatchEvent(new CustomEvent(tipo, detalle ? { detail: detalle } : undefined)); } catch (e) {}
  }
  function idDe(host, guest) { return host + '__' + guest; }
  function recorta(s, n) { return String(s == null ? '' : s).slice(0, n); }

  /* ---- quién es la otra persona: SOLO de lo público (nombre y foto) ------ */
  function persona(u) {
    var name = '', avatar = null;
    try {
      var l = (FR() && FR().list && FR().list()) || [];
      for (var i = 0; i < l.length; i++) if (l[i] && l[i].uid === u) { name = l[i].name || ''; avatar = l[i].avatar || null; break; }
    } catch (e) {}
    if (!name) { try { name = (window.cfPublicNameFor && window.cfPublicNameFor(u, '')) || ''; } catch (e) {} }
    if (!avatar) { try { var a = window.cfPublicAvatarInfo && window.cfPublicAvatarInfo(u); avatar = (a && a.photo) || null; } catch (e) {} }
    return { key: u, uid: u, seed: u, name: name, avatar: avatar };
  }
  function esAmigo(u) { try { return !!(FR() && FR().isFriend && FR().isFriend(u)); } catch (e) { return false; } }

  /* ---- el estado: lo que dicen los documentos, y nada más ---------------- */
  var docs = {};            /* id → doc (host y guest mezclados) */
  var visto = {};           /* id → último estado visto (transiciones) */
  var llegada = {};         /* id → { v: último latido del otro, t: MI hora al recibirlo } */
  var pendiente = {};       /* id → la vi como 'invited': falta el aviso «está contigo» */
  var vivaDesde = {};       /* id → MI hora cuando la vi viva por primera vez */
  var recibida = {};        /* id → MI hora cuando me llegó la invitación (en directo) */
  var cargado = {};         /* rol → ya llegó la primera foto de ese oyente */
  var subs = [];

  function campoOtro(d) { return d.host === uid() ? 'guestSeen' : 'hostSeen'; }

  /* el otro está si SU latido me llegó hace menos de 45 s, medido con MI reloj */
  function presente(id) {
    var l = llegada[id];
    return !!(l && now() - l.t < PRESENTE_MS);
  }

  /* ¿sigue viva una invitación que me han hecho? Si la vi llegar, cuento los
     2 min desde que llegó (mi reloj). Si ya estaba al arrancar, uso su hora de
     caducidad (reloj del otro). Y nunca una con la caducidad muy pasada, por
     desfasado que esté el otro reloj. */
  function invitacionViva(id, d) {
    var t = now(), exp = Number(d.expiresAt);
    if (!(exp && isFinite(exp)) || exp <= t - RELOJ_MS) return false;
    if (recibida[id]) return t - recibida[id] < CADUCA_MS;
    return exp > t;
  }

  function state() {
    var me = uid();
    var out = { session: null, outgoing: null, incoming: [] };
    if (!me) return out;
    var t = now();
    Object.keys(docs).forEach(function (id) {
      var d = docs[id];
      if (!d || !d.host || !d.guest) return;
      var soyHost = d.host === me, soyGuest = d.guest === me;
      if (!soyHost && !soyGuest) return;
      var otro = soyHost ? d.guest : d.host;
      if (d.status === 'live') {
        out.session = {
          id: id, toolId: d.toolId, toolName: d.toolName, accent: d.accent || null,
          partner: persona(otro), role: soyHost ? 'host' : 'guest',
          since: d.acceptedAt || d.createdAt || 0,
          partnerPresent: presente(id),
          partnerArrived: !!llegada[id]
        };
        return;
      }
      if (soyHost && (d.status === 'invited' || d.status === 'declined')) {
        var caducada = d.status === 'invited' && Number(d.expiresAt) <= t;
        out.outgoing = {
          id: id, toolId: d.toolId, toolName: d.toolName, accent: d.accent || null,
          partner: persona(otro), at: d.createdAt || 0, expiresAt: d.expiresAt || 0,
          /* COOP2: 'busy' = la otra persona estaba en otra sesión y su app lo rechazó al momento */
          status: d.status === 'declined' ? (d.reason === 'busy' ? 'busy' : 'declined') : (caducada ? 'expired' : 'invited')
        };
        return;
      }
      if (soyGuest && d.status === 'invited' && !rechazando[id] && invitacionViva(id, d)) {
        out.incoming.push({
          id: id, toolId: d.toolId, toolName: d.toolName, accent: d.accent || null,
          from: persona(otro), at: d.createdAt || 0, expiresAt: d.expiresAt || 0
        });
      }
    });
    out.incoming.sort(function (a, b) { return (b.at || 0) - (a.at || 0); });
    return out;
  }

  /* ---- escuchar mis documentos (como host y como guest) ------------------ */
  /* lo que se sabe de UNA sesión concreta. El id (host__guest) se repite en
     cada invitación entre las mismas dos personas: al cambiar de sesión, fuera. */
  var altaDe = {};          /* id → createdAt de la sesión que conozco con ese id */
  var rechazando = {};      /* COOP2: invitaciones que rechacé yo mismo por estar en otra sesión */
  function olvidar(id) {
    delete llegada[id]; delete pendiente[id]; delete vivaDesde[id]; delete recibida[id];
    delete terminando[id]; delete rechazando[id];
  }
  /* COOP2: ¿estoy ahora mismo en una sesión en marcha (con quien sea)? */
  function enSesionViva(me) {
    return Object.keys(docs).some(function (k) {
      var x = docs[k]; return !!(x && x.status === 'live' && (x.host === me || x.guest === me));
    });
  }

  function mezclar(rol, lista) {
    var me = uid();
    var fuera = {};
    Object.keys(docs).forEach(function (id) { if (docs[id] && docs[id][rol] === me) { fuera[id] = true; delete docs[id]; } });
    (lista || []).forEach(function (d) {
      var id = d._id || (d.host && d.guest ? idDe(d.host, d.guest) : null);
      if (id) { docs[id] = d; delete fuera[id]; }
    });
    Object.keys(fuera).forEach(function (id) { olvidar(id); delete visto[id]; delete altaDe[id]; });
    revisar();
    cargado[rol] = true;       /* lo que llegue a partir de ahora, llega EN DIRECTO */
    emit('cf-coop');
  }

  /* transiciones: la sesión empieza · el compañero llega · la otra persona se fue */
  function revisar() {
    var me = uid();
    var empieza = false;
    Object.keys(docs).forEach(function (id) {
      var d = docs[id]; if (!d) return;
      if (altaDe[id] !== undefined && altaDe[id] !== d.createdAt) { olvidar(id); delete visto[id]; }
      altaDe[id] = d.createdAt;
      var antes = visto[id];
      /* ¿lo estoy viendo pasar, o ya estaba así al arrancar la app? */
      var enDirecto = antes !== undefined || !!cargado[d.host === me ? 'host' : 'guest'];
      if (d.status === 'invited') {
        pendiente[id] = true;
        if (d.guest === me && enDirecto && !recibida[id]) recibida[id] = now();
        /* COOP2 (29 sep 2026): si me invitan mientras YA estoy en una sesión, no
           dejo caducar la invitación (quien invita leería «no ha contestado», como
           si le hubiera ignorado): la rechazo al momento con motivo 'busy' y su app
           pinta «está en otra sesión». Solo en directo y una vez por invitación. */
        if (d.guest === me && enDirecto && !rechazando[id] && enSesionViva(me)) {
          rechazando[id] = true;
          try { actualizar(id, { status: 'declined', reason: 'busy' }).catch(function () {}); } catch (e) {}
        }
      }
      if (d.status === 'live') {
        if (!vivaDesde[id]) {
          var ac = Number(d.acceptedAt);
          vivaDesde[id] = enDirecto ? now() : Math.min(now(), (ac && isFinite(ac)) ? ac : now());
        }
        /* el latido del otro: si CAMBIÓ, me acaba de llegar (hora de MI móvil).
           Al arrancar no sé cuándo llegó: uso su hora, sin pasar de la mía. */
        var v = Number(d[campoOtro(d)]);
        if (v && isFinite(v) && (!llegada[id] || llegada[id].v !== v)) {
          llegada[id] = { v: v, t: (llegada[id] || enDirecto) ? now() : Math.min(now(), v) };
        }
        if (antes === 'invited') empieza = true;
        /* «{name} está contigo» cuando el compañero LLEGA de verdad (su primer
           latido después de aceptar), una sola vez. Al reabrir la app en mitad
           de una sesión no se repite: nunca la vi como invitación. */
        if (pendiente[id] && presente(id)) {
          delete pendiente[id];
          emit('cf-coop-toast', { name: persona(d.host === me ? d.guest : d.host).name });
        }
      }
      if (d.status === 'declined' || d.status === 'ended') delete pendiente[id];
      /* la otra persona terminó: el que lo ve limpia el documento */
      if (d.status === 'ended' && ST()) { try { ST().del(COL + '/' + id); } catch (e) {} }
      visto[id] = d.status;
    });
    /* al empezar, mi latido sale YA (si estoy en la sala): la otra persona no
       tiene que esperar al siguiente repaso para verme */
    if (empieza) latir(true);
  }

  /* ---- acciones -------------------------------------------------------- */
  function nope(code) { return Promise.resolve({ ok: false, code: code || 'unavailable' }); }

  function invite(tool, other) {
    if (!active()) return nope('unavailable');
    var me = uid();
    if (!other || other === me) return nope('bad-partner');
    if (!esAmigo(other)) return nope('not-friends');          /* las reglas también lo exigen */
    if (!tool || !tool.id) return nope('bad-tool');
    if (state().session) return nope('busy');                 /* una sala a la vez */
    var previa = state().outgoing;                            /* y una invitación a la vez */
    if (previa && previa.partner && previa.partner.uid !== other) { try { cancel(); } catch (e) {} }
    var id = idDe(me, other), t = now();
    var doc = {
      host: me, guest: other,
      toolId: recorta(tool.id, 40), toolName: recorta(tool.name || tool.id, 80),
      status: 'invited', createdAt: t, expiresAt: t + CADUCA_MS
    };
    if (tool.accent) doc.accent = recorta(tool.accent, 32);
    /* si quedaba uno viejo (rechazado, terminado, caducado) se borra primero:
       las reglas solo dejan CREAR invitaciones nuevas, no resucitarlas */
    return ST().del(COL + '/' + id).catch(function () { return null; }).then(function () {
      return ST().colSet(COL, me + '__' + other, doc, { overwrite: true });
    }).then(function (r) {
      if (r && r.ok === false) return r;
      olvidar(id);
      docs[id] = doc; visto[id] = 'invited'; altaDe[id] = t; pendiente[id] = true; emit('cf-coop');
      return { ok: true, id: id };
    });
  }

  function cancel() {
    var o = state().outgoing;
    if (!o || !ST()) return Promise.resolve({ ok: true });
    delete docs[o.id]; emit('cf-coop');
    return ST().del(COL + '/' + o.id);
  }
  function dismiss() { return cancel(); }

  function actualizar(id, patch) {
    if (!active()) return nope('unavailable');
    return ST().colSet(COL, id, patch).then(function (r) {
      if (!(r && r.ok === false) && docs[id]) {
        for (var k in patch) if (Object.prototype.hasOwnProperty.call(patch, k)) docs[id][k] = patch[k];
        revisar(); emit('cf-coop');
      }
      return r || { ok: true };
    });
  }

  function accept(id) {
    var d = docs[id], me = uid();
    if (!d || d.guest !== me || d.status !== 'invited') return nope('no-invite');
    if (!invitacionViva(id, d)) return nope('expired');
    var s = state().session;
    var antes = s ? leave() : Promise.resolve();
    var t = now();
    /* mi primer latido va con el «sí» SOLO si ya estoy en esa sala. Si acepto
       desde otra pantalla, lateré al entrar en ella (la interfaz me lleva). */
    var patch = { status: 'live', acceptedAt: t };
    if (visible() && enSala(d.toolId)) { patch.guestSeen = t; ultimoLatido = t; dentroAntes = true; }
    return antes.then(function () { return actualizar(id, patch); });
  }
  function decline(id) {
    var d = docs[id], me = uid();
    if (!d || d.guest !== me || d.status !== 'invited') return nope('no-invite');
    return actualizar(id, { status: 'declined' });
  }
  function leave() {
    var s = state().session;
    if (!s) { return cancel(); }
    return actualizar(s.id, { status: 'ended', endedAt: now() });
  }

  /* ---- mis amigos, con su «en línea» DE VERDAD --------------------------- */
  function roster() {
    if (!active()) return Promise.resolve([]);
    var l = [];
    try { l = (FR() && FR().list && FR().list()) || []; } catch (e) {}
    return Promise.all(l.map(function (f) {
      if (!f || !f.uid) return Promise.resolve(null);
      return ST().get(DIR_COL + '/' + f.uid).then(function (d) {
        var ls = d && Number(d.lastSeen);
        var on = false;
        try { on = DIR() && DIR().online ? !!DIR().online(ls) : !!(ls && now() - ls < ONLINE_MS); }
        catch (e) { on = !!(ls && now() - ls < ONLINE_MS); }
        var p = persona(f.uid);
        return { uid: f.uid, key: f.uid, seed: f.uid, name: p.name || f.name || '', avatar: p.avatar, online: on };
      }).catch(function () { return null; });
    })).then(function (rows) {
      return rows.filter(function (r) { return r && r.name; })
        .sort(function (a, b) { return (b.online ? 1 : 0) - (a.online ? 1 : 0); });
    });
  }

  /* ---- latido y repaso ---------------------------------------------------- */
  var latidoT = null, tickT = null, ultimoLatido = 0, huella = '', dentroAntes = false;
  var terminando = {};      /* id → MI hora al pedir el cierre por zombi (no repetirlo) */

  /* ¿está la sala de la sesión EN PANTALLA? Claude Design envuelve cada sala en
     <div class="coop-tool" data-coop-tool="<toolId>"> (CoopTool, coop.jsx) y
     solo lo monta con la sala abierta. Sin ese envoltorio no hay latido. */
  function enSala(toolId) {
    if (!toolId) return false;
    try {
      var els = document.querySelectorAll('[data-coop-tool]');
      for (var i = 0; i < els.length; i++) if (els[i].getAttribute('data-coop-tool') === toolId) return true;
    } catch (e) {}
    return false;
  }

  function latir(forzar) {
    var s = state().session;
    var dentro = !!(s && active() && visible() && enSala(s.toolId));
    var entra = dentro && !dentroAntes;      /* acaba de entrar: latido YA */
    dentroAntes = dentro;
    if (!dentro) return;
    var t = now();
    if (!forzar && !entra && t - ultimoLatido < LATIDO_MS - 500) return;
    ultimoLatido = t;
    var patch = {}; patch[s.role === 'host' ? 'hostSeen' : 'guestSeen'] = t;
    try { ST().colSet(COL, s.id, patch); } catch (e) {}
    if (docs[s.id]) docs[s.id][s.role === 'host' ? 'hostSeen' : 'guestSeen'] = t;
  }
  function tick() {
    var st = state();
    /* la mía rechazada o caducada: se deja ver un rato y se limpia */
    if (st.outgoing && st.outgoing.status !== 'invited') {
      var desde = st.outgoing.status === 'expired' ? st.outgoing.expiresAt : (docs[st.outgoing.id] && docs[st.outgoing.id]._vistoRechazo);
      if (st.outgoing.status === 'declined' && docs[st.outgoing.id] && !docs[st.outgoing.id]._vistoRechazo) docs[st.outgoing.id]._vistoRechazo = now();
      if (desde && now() - desde > LIMPIEZA_MS) cancel();
    }
    /* sin sesiones zombi: si el compañero lleva 10 min sin latir (o sin llegar
       desde que aceptó), la sesión se termina para los dos */
    if (st.session) {
      var sid = st.session.id;
      var ult = Math.max(llegada[sid] ? llegada[sid].t : 0, vivaDesde[sid] || 0);
      if (ult && now() - ult > ZOMBI_MS && !(terminando[sid] && now() - terminando[sid] < 60000)) {
        terminando[sid] = now();
        try { leave(); } catch (e) {}
      }
    }
    latir(false);
    /* la presencia y las caducidades cambian con el reloj: se avisa si cambió */
    var h = JSON.stringify([st.session && st.session.partnerPresent, st.outgoing && st.outgoing.status, st.incoming.length]);
    if (h !== huella) { huella = h; emit('cf-coop'); }
  }

  /* ---- arranque --------------------------------------------------------- */
  function stop() {
    subs.splice(0).forEach(function (u) { try { u(); } catch (e) {} });
    docs = {}; visto = {}; llegada = {}; pendiente = {}; vivaDesde = {}; recibida = {};
    cargado = {}; altaDe = {}; terminando = {}; dentroAntes = false;
  }
  function start() {
    stop();
    if (!active()) return;
    var me = uid();
    subs.push(ST().onCol(COL, function (l) { mezclar('host', l); }, function (c) { return c.where('host', '==', me).limit(20); }));
    subs.push(ST().onCol(COL, function (l) { mezclar('guest', l); }, function (c) { return c.where('guest', '==', me).limit(20); }));
    if (!tickT) { try { tickT = setInterval(tick, TICK_MS); } catch (e) {} }
    if (!latidoT) { try { latidoT = setInterval(function () { latir(false); }, LATIDO_MS); } catch (e) {} }
  }

  var API = {
    get available() { return active(); },
    state: state,
    roster: roster,
    invite: invite,
    cancel: cancel,
    dismiss: dismiss,
    accept: accept,
    decline: decline,
    leave: leave,
    _start: start,
    _stop: stop,
    _tick: tick
  };
  try { window.CFCoopCloud = API; } catch (e) {}

  /* arranque: con la sesión (BOOT1 lanza 'cf-auth-changed' desde
     firebase-init.js), al cargar y al volver a la app (latido inmediato) */
  try { window.addEventListener('cf-auth-changed', function () { setTimeout(start, 350); }); } catch (e) {}
  try { document.addEventListener('visibilitychange', function () { if (visible()) latir(true); }); } catch (e) {}
  if (document.readyState === 'loading') {
    try { document.addEventListener('DOMContentLoaded', function () { setTimeout(start, 1500); }); } catch (e) {}
  } else { setTimeout(start, 1500); }

  try { console.log('[CFCoopCloud] listo · modo Juntos COOP1'); } catch (e) {}
})();

}catch(e){cfFallo(e)}
try{
/* ===================================================================
   APPLE1 (3 nov 2026) · window.CFModeration — BLOQUEAR AVISA AL EQUIPO
   -------------------------------------------------------------------
   Apple rechazó la 1.0.9 por la norma 1.2: «a mechanism for users to
   block abusive users (blocking should also notify the developer of the
   inappropriate content and should remove it from the user's feed
   instantly)». Quitarlo al instante YA lo hace CFBlocks (design/blocks.jsx:
   un filtro local sobre muro, comentarios, chats y listas de personas).
   Lo que faltaba es el AVISO: bloquear se quedaba en el móvil.

   Aquí se envuelve CFBlocks.block: cada bloqueo NUEVO escribe una denuncia
   en Firestore `reports` (targetType 'user', reason 'Blocked user'), y la
   función avisarDenuncia (functions/moderacion.js) la manda por correo al
   equipo. Contrato = la regla validReportData de firestore.rules:
     authorUid (= el uid de nube de quien bloquea), targetType 'user',
     targetId 1-200, reason ≤ 120, details ≤ 2000, createdAt.

   QUÉ CONTENIDO (lo que pide Apple): si CFBlocks.block recibe el OBJETO
   (la publicación, el comentario, el chat o la persona; encargo APPLE1 §2a),
   el detalle dice desde dónde se bloqueó y, si es una publicación o un
   comentario —que ya son públicos dentro de la comunidad—, su id y el
   principio del texto. Un chat es privado: solo su id, NUNCA el texto.

   NUNCA: avisar dos veces del mismo bloqueo, avisar al desbloquear, ni
   bloquearse a uno mismo (eso ya lo impide CFBlocks). Cada denuncia se
   guarda ANTES de mandarla en la cola cf_reports_queue_v1 (la misma que usa
   reports.jsx) y sale de ella cuando la nube confirma: flushQueue() reintenta
   las que quedan cuando hay sesión, y solo las de la cuenta que está dentro.

   Idempotente: cargarlo dos veces no envuelve dos veces.
   =================================================================== */
/* 7 nov 2026 · REVISIÓN INDEPENDIENTE (auditorias/20261107-revision-apple1/INFORME.md), aplicada por el autor tras
   leerla: H1 (el uid local de la cuenta es CFNS.uid(); window.cfUid no existe en la app) · H3 (un id local o un correo
   NUNCA sale del móvil) · H4 (lo de un chat se mira PRIMERO) · H5 (otra pestaña u otro móvil ya lo bloqueó) · H6 (clip
   sin medio emoji) · H7 (sesión de nube de otra persona → no se sube la cola) · H2-D (la cola se manda toda a la vez).
   Marcas «REVISOR» en cada cambio. Partida: md5 f4204ca4. */
/* 7 nov 2026 · H2-A (decisión del fundador: «A»). Una denuncia «en vuelo» (sin red, add() no contesta) solo vivía en la
   caché del SDK: sin IndexedDB (el iPhone la pierde al volver de segundo plano, [3718]) moría al cerrar la app
   (b2-cola.mjs D y E). Ahora TODA denuncia —bloqueo, hoja «Report» y reintentos de la cola— se guarda en la cola ANTES
   de mandarla, con una marca _q (solo local: nunca sube), y sale de la cola cuando la nube contesta ok. Lo que esta
   apertura ya está mandando (vuelo[_q]) no se vuelve a mandar. PRECIO ACEPTADO: si el SDK también la guardó en su
   IndexedDB, al volver la red llegan las dos y el equipo recibe el correo dos veces (functions/moderacion.js corta a 5
   por persona y día). Marcas «H2-A». Partida: md5 9b881ca3. */
/* 7 nov 2026 · PROPUESTA DEL REVISOR DE H2-A (auditorias/20261107-revision-h2a/INFORME.md), aplicada por el autor tras leerla línea a línea. Partida: el
   borrador H2-A (md5 3578dc3c). Dos cambios, marcas «REVISOR H2A»:
   · R1 · flushQueue espera a que el SDK no tenga nada pendiente (waitForPendingWrites) antes de reintentar la cola.
     Con IndexedDB, cada apertura sin red le daba al SDK OTRA copia de lo que él ya guardaba: 3 aperturas → 3 copias
     pendientes + la de la cola (bancos r1 y r3, este con el SDK de verdad). Así, como mucho 2: el precio aceptado.
   · R2 · una entrada se reconoce por su _q o, si no lo tiene (las de la 1615), por su contenido. Antes había que
     GUARDAR un _q nuevo para poder quitarla: con el móvil lleno no se guardaba y se mandaba en cada flush, sin fin
     (banco r2). */
(function () {
  'use strict';
  if (window.CFModeration) return;

  var QUEUE_KEY = 'cf_reports_queue_v1';
  var REASON = 'Blocked user';
  var SNIPPET = 400;
  var MAXQ = 200;

  function myUid() {
    try { if (window.CFStore && typeof CFStore.uid === 'function') { var u = CFStore.uid(); if (u) return u; } } catch (e) {}
    try { var cu = window.firebase && firebase.auth && firebase.auth().currentUser; if (cu && cu.uid) return cu.uid; } catch (e) {}
    return null;
  }
  function idOf(x) {
    try { if (typeof window.cfBlockId === 'function') return cfBlockId(x); } catch (e) {}
    if (x == null) return null;
    if (typeof x === 'string') return x || null;
    return x.author || x.seed || x.uid || x.id || null;
  }
  function clip(t, n) {
    t = String(t == null ? '' : t).replace(/\s+/g, ' ').trim();
    if (t.length <= n) return t;
    var c = t.slice(0, n - 1), u = c.charCodeAt(c.length - 1);
    if (u >= 0xD800 && u <= 0xDBFF) c = c.slice(0, -1);      /* REVISOR: no dejar medio emoji */
    return c + '…';
  }
  /* REVISOR: un id LOCAL ('pat:<correo>' / 'doc:<…>') o cualquier cosa con un correo NUNCA sale del móvil */
  function esLocal(s) { return /^(pat|doc):|@/.test(String(s == null ? '' : s)); }

  /* desde dónde se bloqueó, en inglés (lo lee el equipo; el correo es el mismo para todos) */
  function contexto(x) {
    if (!x || typeof x !== 'object') return 'Blocked by id (no content attached).';
    /* REVISOR: lo de un chat se mira PRIMERO — una conversación o un mensaje ({from, text, ts}) jamás manda su
       texto, lleve los campos que lleve */
    if ((x.seed && (x.lastMessage != null || x.messages != null || x.unread != null || x.chatId != null)) || (x.from != null && x.text != null)) {
      var ch = x.chatId || x.seed || '';
      return 'Blocked from a private chat · chat: ' + (!ch || esLocal(ch) ? '(local)' : ch) + ' (private: no text attached).';
    }
    var isPost = (x.body != null || x.title != null) && (x._cid || x._col || x.category || x.cond);
    if (isPost) {
      var pid = x._cid || x.id || '?';
      var txt = clip((x.title ? x.title + ' — ' : '') + (x.body || ''), SNIPPET);
      return 'Blocked from a post · post id: ' + pid + ' · collection: ' + (x._col || 'community_posts') +
        (txt ? ' · text: «' + txt + '»' : '');
    }
    var isComment = x.text != null && (x.ts != null || x.rid != null || x.postId != null);
    if (isComment) {
      var cid = x.rid || x.id || x.ts || '?';
      return 'Blocked from a comment · comment: ' + cid + (x.postId ? ' · post: ' + x.postId : '') +
        ' · text: «' + clip(x.text, SNIPPET) + '»';
    }
    return 'Blocked from a profile or a people list.';
  }

  /* M12 (auditoría del 5 nov 2026): una denuncia hecha desde la hoja «Report» (design/reports.jsx)
     que no llegaba a la nube (sin sesión, correo sin verificar, interruptor de solo lectura) se
     PERDÍA, y la pantalla decía «la revisaremos». Se envuelve CFStore.colAdd SOLO para 'reports':
     H2-A: va a la cola ANTES de mandarla y sale cuando la nube contesta ok; si no, flushQueue la
     reintenta. Lo que escribe este motor ya gestiona su cola (propio = true mientras llama).
     Banco: tools/tests/reporte-cola-harness.mjs */
  var propio = false;
  function colAddPropio(doc) {
    propio = true;
    try { return CFStore.colAdd('reports', doc); } finally { propio = false; }
  }

  /* H2-A: la cola. Cada entrada lleva _q (un id que nunca sale del móvil); vuelo = lo que esta apertura ya está
     mandando y todavía no ha contestado (sin red, add() no contesta nunca) */
  var vuelo = {};
  function nuevoQ() { return 'q' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8); }
  function leerCola() {
    try { var q = JSON.parse(localStorage.getItem(QUEUE_KEY) || '[]'); return Array.isArray(q) ? q : []; } catch (e) { return []; }
  }
  function guardarCola(q) {
    try { localStorage.setItem(QUEUE_KEY, JSON.stringify(q.slice(-MAXQ))); return true; } catch (e) { return false; }
  }
  /* guarda una COPIA (createdAt en milisegundos) y devuelve su _q; null si no se pudo guardar */
  function encolar(doc) {
    var d = {}; for (var k in doc) d[k] = doc[k];
    var c = doc.createdAt;
    d.createdAt = (c && typeof c.getTime === 'function') ? c.getTime() : (typeof c === 'number' ? c : Date.now());
    d._q = nuevoQ();
    var q = leerCola(); q.push(d);
    return guardarCola(q) ? d._q : null;
  }
  /* REVISOR H2A (R2): la clave de una entrada es su _q; las de antes de H2-A (1615, sin _q) se reconocen por su
     CONTENIDO, sin tener que guardar nada (con el móvil lleno, un _q nuevo no se guardaba y quitar no la encontraba) */
  function clave(d) {
    if (!d || typeof d !== 'object') return null;
    if (typeof d._q === 'string' && d._q) return d._q;
    try { return 'v' + JSON.stringify([d.createdAt, d.targetType, d.targetId, d.reason, d.details, d.authorUid]); } catch (e) { return null; }
  }
  /* la nube confirmó: fuera de la cola */
  function quitar(qid) {
    if (!qid) return;
    var q = leerCola(), r = q.filter(function (d) { return clave(d) !== qid; });      /* REVISOR H2A (R2) */
    if (r.length !== q.length) guardarCola(r);
  }
  /* manda; si la nube contesta ok, la quita de la cola; si no, se queda para flushQueue */
  function mandar(doc, qid) {
    if (qid) vuelo[qid] = true;
    var p;
    try { p = colAddPropio(doc); } catch (e) { p = { ok: false, code: 'exception' }; }
    return Promise.resolve(p).then(function (r) {
      if (qid) delete vuelo[qid];
      if (r && r.ok === false) return { ok: false, queued: !!qid, code: r.code };
      quitar(qid);
      return r || { ok: true };
    }, function () { if (qid) delete vuelo[qid]; return { ok: false, queued: !!qid }; });
  }

  function wrapStore() {
    var S = window.CFStore;
    if (!S || typeof S.colAdd !== 'function') return false;
    if (S.__cfReportQueue) return true;
    var orig = S.colAdd;
    S.colAdd = function (col, doc) {
      if (col !== 'reports' || propio || !doc || typeof doc !== 'object') return orig.apply(this, arguments);
      var qid = encolar(doc);                                   /* H2-A: a la cola ANTES de mandarla */
      if (qid) vuelo[qid] = true;
      var p;
      try { p = orig.apply(this, arguments); } catch (e) { if (qid) delete vuelo[qid]; throw e; }
      return Promise.resolve(p).then(function (r) {
        if (qid) delete vuelo[qid];
        if (!(r && r.ok === false)) quitar(qid);
        return r;
      }, function (e) { if (qid) delete vuelo[qid]; throw e; });
    };
    S.__cfReportQueue = true;
    return true;
  }

  /* la denuncia de un bloqueo nuevo */
  function notifyBlock(x, name) {
    var target = idOf(x);
    var me = myUid();
    if (!target || (me && target === me)) return Promise.resolve({ ok: false, skipped: true });
    var who = clip(name || (x && typeof x === 'object' && x.name) || '', 80);
    var doc = {
      authorUid: me || '',
      targetType: 'user',
      targetId: esLocal(target) ? 'local-account' : String(target).slice(0, 200),      /* REVISOR */
      reason: REASON,
      details: clip((who ? 'Blocked user name: ' + who + ' · ' : '') + contexto(x), 2000),
      createdAt: new Date()
    };
    var qid = encolar(doc);                                     /* H2-A: a la cola ANTES de mandarla */
    if (!me || !(window.CFStore && typeof CFStore.colAdd === 'function')) return Promise.resolve({ ok: false, queued: !!qid });
    return mandar(doc, qid);
  }

  /* sube la cola SOLO con las denuncias de la cuenta que está dentro (las demás se quedan) */
  function flushQueue() {
    var me = myUid();
    if (!me || !(window.CFStore && typeof CFStore.colAdd === 'function')) return Promise.resolve({ sent: 0 });
    if (!leerCola().length) return Promise.resolve({ sent: 0 });
    /* REVISOR H2A (R1): con IndexedDB, lo que el SDK no pudo mandar sigue en SU cola y sale solo al volver la red.
       Dárselo otra vez en cada apertura sin red apilaba una copia más por apertura. Se reintenta cuando el SDK ya no
       tiene nada pendiente: sin red y con algo pendiente, waitForPendingWrites no contesta (la denuncia sigue en
       esta cola, que sobrevive a cerrar la app); sin nada pendiente, contesta en el acto. Si falla, se sigue igual. */
    var espera = null;
    try { if (CFStore.db && typeof CFStore.db.waitForPendingWrites === 'function') espera = CFStore.db.waitForPendingWrites(); } catch (e) { espera = null; }
    return Promise.resolve(espera).then(subirCola, subirCola);
  }
  function subirCola() {
    var me = myUid();
    if (!me || !(window.CFStore && typeof CFStore.colAdd === 'function')) return { sent: 0 };
    var q = leerCola();
    if (!q.length) return { sent: 0 };
    /* reports.jsx encola con el uid LOCAL de la cuenta si no había nube: también es «mío».
       Ese uid local nunca sale del móvil: al subir, authorUid es SIEMPRE el uid de nube. */
    /* REVISOR: window.cfUid NO existe en la app (posts.js lo deja dentro de su función): el uid LOCAL de esta cuenta
       es CFNS.uid(); la cola vive en el espacio de ESTA cuenta (parche CFNS), así que lo que lleva su uid local es suyo */
    var local = null;
    try { local = typeof window.cfUid === 'function' ? cfUid() : (window.CFNS && typeof CFNS.uid === 'function' ? CFNS.uid() : null); } catch (e) {}
    if (local === 'anon') local = null;
    /* REVISOR: sesión de nube de OTRA persona que la cuenta de dentro (huérfana, antes de que SEC22 la cierre) → nada */
    if (otraPersona()) return { sent: 0 };
    /* REVISOR H2A (R2): las que se encolaron antes de H2-A (o reports.jsx sin CFStore) no llevan _q: clave() las
       reconoce por su contenido, así que ya no se les escribe un _q (con el móvil lleno no se guardaba) */
    var mias = q.filter(function (d) {
      return d && typeof d === 'object' && clave(d) && !vuelo[clave(d)] && (d.authorUid === me || (local && d.authorUid === local) || !d.authorUid);
    });
    if (!mias.length) return { sent: 0 };
    var sent = 0, fallan = 0;
    /* REVISOR (H2-D): TODAS a la vez, no en fila: sin red la 1.ª no contesta nunca y las demás no llegaban ni a la
       cola del SDK. H2-A: cada una sigue en la cola hasta que la nube contesta ok */
    return Promise.all(mias.map(function (d) {
      var k = clave(d);                                                       /* REVISOR H2A (R2) */
      if (vuelo[k]) return null;               /* REVISOR H2A (R2): dos entradas idénticas de la 1615 → una sola vez */
      var doc = {
        authorUid: me,
        targetType: String(d.targetType || ''),
        targetId: String(d.targetId == null ? '' : d.targetId).slice(0, 200),
        reason: String(d.reason || '').slice(0, 120),
        details: String(d.details || '').slice(0, 2000),
        createdAt: new Date(typeof d.createdAt === 'number' ? d.createdAt : Date.now())
      };
      if (!doc.targetType || !doc.targetId) { quitar(k); return null; }         /* nunca podría subir */
      return mandar(doc, k).then(function (r) { if (r && r.ok === false) fallan++; else sent++; });
    })).then(function () {
      return { sent: sent, failed: fallan };
    });
  }

  /* REVISOR: otra pestaña u otro móvil (cf_blocked_v1 viaja con firebase-sync.js) ya lo bloqueó → no avisar otra vez */
  function enLaLista(id) {
    try { var l = JSON.parse(localStorage.getItem('cf_blocked_v1') || '[]'); return Array.isArray(l) && l.some(function (b) { return b && b.id === id; }); } catch (e) { return false; }
  }
  function otraPersona() {
    try {
      var a = JSON.parse(localStorage.getItem('cf_auth_v1') || 'null');
      var le = a && a.email ? String(a.email).toLowerCase().trim() : '';
      var u = window.firebase && firebase.auth && firebase.auth().currentUser;
      var fe = String((u && (u.email || (u.providerData && u.providerData[0] && u.providerData[0].email))) || '').toLowerCase().trim();
      return !!(le && fe && le !== fe);
    } catch (e) { return false; }
  }

  /* envolver CFBlocks.block (build/blocks.js se carga antes que vendor/, pero por si acaso se reintenta) */
  function wrap() {
    var B = window.CFBlocks;
    if (!B || typeof B.block !== 'function') return false;
    if (B.__cfModeration) return true;
    var original = B.block;
    B.block = function (idOrItem, name) {
      var id = idOf(idOrItem);
      var antes = false;
      try { antes = !!(id && (B.isBlocked(id) || enLaLista(id))); } catch (e) {}      /* REVISOR */
      var r = original.apply(this, arguments);
      var ahora = false;
      try { ahora = !!(id && B.isBlocked(id)); } catch (e) {}
      if (r && !antes && ahora) { try { notifyBlock(idOrItem, name); } catch (e) {} }
      return r;
    };
    B.__cfModeration = true;
    return true;
  }

  window.CFModeration = { version: 'apple1-20261107-h2a', notifyBlock: notifyBlock, flushQueue: flushQueue, _contexto: contexto };

  if (!wrap()) {
    var n = 0;
    var t = setInterval(function () { if (wrap() || ++n > 100) clearInterval(t); }, 200);
  }
  if (!wrapStore()) {
    var n2 = 0;
    var t2 = setInterval(function () { if (wrapStore() || ++n2 > 100) clearInterval(t2); }, 200);
  }
  /* la cola: al cargar y cada vez que cambia la sesión de Firebase */
  setTimeout(function () { flushQueue(); }, 4000);
  try {
    if (window.firebase && firebase.auth) firebase.auth().onAuthStateChanged(function (u) { if (u) setTimeout(function () { flushQueue(); }, 1500); });
  } catch (e) {}
})();

}catch(e){cfFallo(e)}
try{
(function(){/* ===================================================================
   AUTH — tiny session store + the friendly login screen.

   • Two roles exist IN CODE: patient and doctor. The doctor role card is
     NOT shown on the login screen (Apple 2.1(a): v1.0 was rejected when the
     reviewer tapped "I'm a doctor" and hit the SIMULATED credential check at
     "Step 3 of 5"). The whole doctor flow below is deliberately kept intact —
     restore the card only when the doctor portal is real.
   • Doctors go through a simulated license-verification step
     (form → checking → verified ✓ → in) — hence the withdrawal above.
   • Patients can: sign in, create an account (email + password, with a
     simulated email-verification step when there is no engine), or — ONLY with
     window.CFSocialAuth (LOGIN1, CICLO 1.0.8i) — continue with Apple / Google.
   • CICLO 1.0.8k: the age question («Yes, I’m 18 or older» / «No, I’m under
     18», nothing marked, no birth date) comes BEFORE any account exists — an
     e-mail account with the engine or without it, Apple or Google alike; the
     Apple / Google buttons sit right under «Create your account» and at the
     top of its page, above the e-mail form (seen without scrolling).
   • APPLE1 (3 Nov 2026, Apple's 1.2 on 1.0.9): every view that creates an
     account or opens a session shows the Terms of Use and the Privacy Policy
     BEFORE it — one line right above its first action button (CFTermsLine).
   • Session persists to localStorage; Settings → Log out clears it.
   • Each account keeps its own private, namespaced data (see the shim
     in the HTML head). Sign-in/up reloads so stores re-read that user.
   =================================================================== */const{useState:useAu,useEffect:useAuE}=React;const CF_AUTH_KEY='cf_auth_v1';const CF_ONB_KEY='cf_onboarded_v1';const CF_FRESH_KEY='cf_fresh_v1';/* '1' = brand-new account → start empty, meds deactivated */const CF_MEMBER_KEY='cf_member_since_v1';/* per-account: timestamp of this account's FIRST sign-in */const CF_AGE_KEY='cf_age_verified_v1';/* age gate: {ok:true, ts} once 18+ is confirmed — no birth date is asked (CICLO 1.0.8k), so none can be stored (data minimisation) *//* AUDIT1 §16 + TRAD-AUDIT1A Part E4 (8 Nov 2026) — what creating an account collects (the age
   answer and the e-mail consent box) is held HERE, in memory, and written only once the account
   exists (cfFlushSignupPrefs: right after CFAuth.login, or when the engine opens the new session).
   Written before, it landed in the device's anonymous space (cfns:anon:): it never reached the
   account nor the cloud, and on a shared computer it stayed behind for the next person to sign
   up. So the age question is asked for every new account — and before every Apple / Google
   sign-in, which may create one — and a stored answer is never read to skip it. */const CF_EMAIL_CONSENT_KEY='cf_email_consent_v1';/* {optIn, ts, source: 'signup' | 'settings'} — always the whole object */let cfPendingSignup=null;/* {key, age, optIn, email} — memory only */function cfAgeVerified(key){return!!(cfPendingSignup&&cfPendingSignup.age&&cfPendingSignup.key===key);}function cfSetAgeVerified(key){cfPendingSignup=Object.assign({},cfPendingSignup&&cfPendingSignup.key===key?cfPendingSignup:{},{key,age:Date.now()});}function cfSetSignupOptIn(key,on,email){cfPendingSignup=Object.assign({},cfPendingSignup&&cfPendingSignup.key===key?cfPendingSignup:{},{key,optIn:!!on,email:email||null});}function cfWriteEmailConsent(optIn,source){try{localStorage.setItem(CF_EMAIL_CONSENT_KEY,JSON.stringify({optIn:!!optIn,ts:Date.now(),source}));}catch(e){}}function cfReadEmailConsent(){try{const o=JSON.parse(localStorage.getItem(CF_EMAIL_CONSENT_KEY));return!!(o&&o.optIn===true);}catch(e){return false;}}/* the account exists now (its namespace is the active one): write what was held. A NEW account
   always gets its consent record (an unticked box = optIn false); an EXISTING one (Apple / Google
   sign-in) only an explicit tick — an untouched box must never take back a «yes».
   POL37 Part C — a NEW account accepted the Privacy Policy of this version when it signed up
   (APPLE1's terms line), so it is marked as seen here and «We’ve updated our Privacy Policy»
   is never shown to it (privacypolicy.jsx › cfMarkPolicySeen, source 'signup'). */function cfFlushSignupPrefs(isNew){if(isNew&&window.cfMarkPolicySeen)cfMarkPolicySeen('signup');const p=cfPendingSignup;if(!p)return;cfPendingSignup=null;try{if(p.age)localStorage.setItem(CF_AGE_KEY,JSON.stringify({ok:true,ts:p.age}));}catch(e){}if(isNew)cfWriteEmailConsent(p.optIn===true,'signup');else if(p.optIn===true)cfWriteEmailConsent(true,'signup');}/* the e-mail consent box: ALWAYS starts unticked (never painted from a stored value) */function CFEmailOptIn({on,onChange}){return/*#__PURE__*/React.createElement("button",{type:"button",role:"checkbox","aria-checked":!!on,className:"cf-email-optin",onClick:()=>onChange(!on),style:{display:'flex',alignItems:'flex-start',gap:10,width:'100%',margin:'2px 0 12px',padding:'2px 2px',border:'none',background:'none',cursor:'pointer',fontFamily:'inherit',textAlign:'start'}},/*#__PURE__*/React.createElement("span",{style:{width:20,height:20,borderRadius:6,flex:'none',marginTop:1,display:'flex',alignItems:'center',justifyContent:'center',color:'#fff',background:on?'linear-gradient(180deg,#7bd853,#54b035)':'#fff',boxShadow:on?'none':'inset 0 0 0 1.5px rgba(110,140,100,.55)'}},on?Ic.check({width:13,height:13}):null),/*#__PURE__*/React.createElement("span",{style:{flex:1,minWidth:0,fontSize:12,fontWeight:600,color:'var(--muted)',lineHeight:1.45}},tr('Email me helpful tips and, now and then, a request to review the app. You can turn this off anytime in Settings.')));}function cfLoadAuth(){try{return JSON.parse(localStorage.getItem(CF_AUTH_KEY))||null;}catch(e){return null;}}/* Record the moment this account first signs in — once, never overwritten.
   The key is auto-namespaced per account, so every user keeps their own. */function cfEnsureMemberSince(ts){try{if(!localStorage.getItem(CF_MEMBER_KEY))localStorage.setItem(CF_MEMBER_KEY,String(ts||Date.now()));}catch(e){}}/* The year this account joined — derived from the stored first-login date.
   Falls back to the current year only if nothing was ever recorded. */function cfMemberSinceYear(){try{const v=localStorage.getItem(CF_MEMBER_KEY);if(v){const y=new Date(Number(v)).getFullYear();if(y>2000)return y;}}catch(e){}return new Date().getFullYear();}/* Is this a brand-new account that has never used the app?
   New patients start with an empty journal and a fully-deactivated
   medication list; returning users keep their own saved data. */function cfFreshUser(){try{return localStorage.getItem(CF_FRESH_KEY)==='1';}catch(e){return false;}}/* ---- device-wide credential registry --------------------------------
   No backend in this demo, so we keep a small GLOBAL map of
   email → password record (the key cf_creds_v1 is whitelisted as shared,
   so it is NOT namespaced per account). This record is only the LOCAL
   "echo" of the password used for OFFLINE unlock — real security is
   Firebase Auth. New/updated echoes are strong salted PBKDF2 records from
   vendor/cf-secure-hash.js (window.CFHash.make/verify); the old djb2 hash
   below is kept ONLY to recognise and migrate legacy echoes. Passwords are
   never stored in the clear. */const CF_CREDS_KEY='cf_creds_v1';function cfHashPw(pw){/* LEGACY djb2 — migration/recognition only, never written for new records */let h=5381;const s=String(pw==null?'':pw);for(let i=0;i<s.length;i++)h=(h<<5)+h+s.charCodeAt(i)>>>0;return'h'+h.toString(36);}const CF_LEGACY_HASH_RE=/^h[0-9a-z]{1,13}$/;/* shape of an old djb2 echo */function cfHashStrong(){try{return!!(window.CFHash&&CFHash.available&&typeof CFHash.make==='function');}catch(e){return false;}}function cfAuthOnline(){try{return navigator.onLine!==false;}catch(e){return true;}}function cfNormEmail(email){return String(email==null?'':email).trim().toLowerCase();}function cfLoadCreds(){try{return JSON.parse(localStorage.getItem(CF_CREDS_KEY))||{};}catch(e){return{};}}function cfSaveCreds(map){try{localStorage.setItem(CF_CREDS_KEY,JSON.stringify(map));}catch(e){}}function cfHasCred(email){return Object.prototype.hasOwnProperty.call(cfLoadCreds(),cfNormEmail(email));}/* async: store the strong PBKDF2 echo (djb2 only on devices without strong crypto) */async function cfSetCred(email,pw){const m=cfLoadCreds();m[cfNormEmail(email)]=cfHashStrong()?await CFHash.make(pw):cfHashPw(pw);cfSaveCreds(m);}/* async → true | false | 'needs-online'.
   'needs-online' = the stored echo is the legacy djb2 format and the device is
   offline: it can't be validated locally any more — the user must sign in ONLINE
   once (Firebase Auth), after which the echo is regenerated with CFHash. */async function cfCheckCred(email,pw){const m=cfLoadCreds();const k=cfNormEmail(email);if(!Object.prototype.hasOwnProperty.call(m,k))return false;const stored=m[k];if(!cfHashStrong())return stored===cfHashPw(pw);/* weak-crypto device: keep djb2 */try{if(await CFHash.verify(pw,stored))return true;}catch(e){}if(CF_LEGACY_HASH_RE.test(stored)){/* legacy echo → self-migration: validate ONLINE once (production: Firebase
       Auth sign-in; this design build's legacy comparison stands in for it),
       then regenerate the echo so the next offline unlock uses CFHash. */if(!cfAuthOnline())return'needs-online';if(stored!==cfHashPw(pw))return false;try{m[k]=await CFHash.make(pw);cfSaveCreds(m);}catch(e){}return true;}return false;}const CFAuth={data:cfLoadAuth(),listeners:new Set(),subscribe(fn){this.listeners.add(fn);return()=>this.listeners.delete(fn);},persist(){try{if(this.data)localStorage.setItem(CF_AUTH_KEY,JSON.stringify(this.data));else localStorage.removeItem(CF_AUTH_KEY);}catch(e){}},emit(){this.persist();this.listeners.forEach(fn=>fn());},get(){return this.data;},login(info){this.data={...info,ts:Date.now()};cfEnsureMemberSince(Date.now());this.emit();},logout(){this.data=null;this.emit();},onboarded(){try{return localStorage.getItem(CF_ONB_KEY)==='1';}catch(e){return true;}},setOnboarded(v){try{localStorage.setItem(CF_ONB_KEY,v?'1':'0');}catch(e){}this.emit();}};function useAuth(){const[,force]=useAu(0);useAuE(()=>CFAuth.subscribe(()=>force(x=>x+1)),[]);return CFAuth.get();}/* ---------- shared bits ---------- */const LOGIN_BG='radial-gradient(130% 110% at 50% 0%, #0a9a48 0%, #04823b 52%, #036830 100%)';/* The login header artwork — the founder's deep-green gradient, used as the flat
   backdrop of the sign-in screen. LOGIN_GREEN is its base tone (fallback / seams). */const LOGIN_GREEN='#0b3d21';const LOGIN_HEADER_BG='url(assets/cf-login-bg.png) center / cover no-repeat, #0b3d21';function CFLogoTile({size=64}){return/*#__PURE__*/React.createElement("div",{style:{width:size,height:size,borderRadius:size*0.3,overflow:'hidden',flex:'none',boxShadow:'0 14px 30px -10px rgba(10,35,10,.65), inset 0 1px 1px rgba(255,255,255,.4)'}},/*#__PURE__*/React.createElement("img",{src:"uploads/chronic-friends-mark.png",alt:"Chronic Friends",style:{width:'100%',height:'100%',objectFit:'cover',display:'block'}}));}/* AUDIT1 §10 S17 — RoleCard (the patient / doctor picker) removed: nothing drew it since the role picker left the sign-in screen (15 Aug) *//* ---------- provider marks (standard OAuth logos) ---------- */function GoogleMark({size=18}){return/*#__PURE__*/React.createElement("svg",{width:size,height:size,viewBox:"0 0 48 48",style:{flex:'none'},"aria-hidden":"true"},/*#__PURE__*/React.createElement("path",{fill:"#EA4335",d:"M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z"}),/*#__PURE__*/React.createElement("path",{fill:"#4285F4",d:"M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z"}),/*#__PURE__*/React.createElement("path",{fill:"#FBBC05",d:"M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z"}),/*#__PURE__*/React.createElement("path",{fill:"#34A853",d:"M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z"}));}function AppleMark({size=18}){return/*#__PURE__*/React.createElement("svg",{width:size,height:size,viewBox:"0 0 24 24",fill:"currentColor",style:{flex:'none',marginTop:-1},"aria-hidden":"true"},/*#__PURE__*/React.createElement("path",{d:"M17.05 12.04c-.03-2.5 2.04-3.7 2.13-3.76-1.16-1.7-2.97-1.93-3.61-1.96-1.54-.16-3 .9-3.78.9-.78 0-1.97-.88-3.24-.85-1.67.02-3.21.97-4.07 2.46-1.73 3.01-.44 7.46 1.24 9.9.82 1.2 1.8 2.54 3.08 2.49 1.24-.05 1.71-.8 3.21-.8 1.49 0 1.92.8 3.23.77 1.33-.02 2.18-1.22 3-2.42.94-1.38 1.33-2.72 1.35-2.79-.03-.01-2.59-.99-2.62-3.94zM14.6 4.6c.69-.84 1.15-2 1.02-3.16-.99.04-2.19.66-2.9 1.5-.64.74-1.2 1.92-1.05 3.05 1.1.09 2.24-.56 2.93-1.39z"}));}/* ---------- Apple / Google — LOGIN1 (CICLO 1.0.8i §7), for REAL ----------
   🔴 Apple rejected the app on 6 Aug 2026 (guideline 4) because the old
   SocialBlock was a SIMULATED login that invented the identity. The rule now:
   ONLY WITH window.CFSocialAuth (Claude Code's engine, like CFPostPhotos) and
   ONLY the providers it reports available — no engine, not one button; nothing
   is ever simulated, and the name and the e-mail come ONLY from the Firebase
   session the engine opens (this screen never writes an identity).
     CFSocialAuth.available = { apple: boolean, google: boolean }   (read at every paint)
     CFSocialAuth.signIn('apple' | 'google') → Promise<
         { ok: true, isNew: boolean }                    the session is already open
       | { ok: false, code: 'cancelled' | 'account-exists' | 'network' | 'unavailable' | 'error' } >
   The buttons (Apple and Google review them): full width, one under the
   other; Apple first and never smaller than Google; Apple black with the
   white logo, Google white with the coloured G; 50 px tall; each title the
   provider's own wording. Patients only — the doctor role stays hidden. */function cfSocialApi(){const a=window.CFSocialAuth;return a&&typeof a.signIn==='function'&&a.available&&typeof a.available==='object'?a:null;}function cfSocialProviders(){const a=cfSocialApi();return a?['apple','google'].filter(p=>a.available[p]===true):[];}const CF_SOCIAL_NAME={apple:'Apple',google:'Google'};/* the engine may fill `available` a moment after start: look again while the screen is up */function useSocialProviders(){const[key,setKey]=useAu(()=>cfSocialProviders().join(','));useAuE(()=>{const look=()=>setKey(cfSocialProviders().join(','));const id=setInterval(look,1000);window.addEventListener('cf-social-auth',look);return()=>{clearInterval(id);window.removeEventListener('cf-social-auth',look);};},[]);return key?key.split(','):[];}/* one full-width button per available provider, then «or». CICLO 1.0.8k §3b
   (the founder, on his iPhone and on a Realme): the block sits right under «Create
   your account» on the sign-in screen and at the top of «Create your account»,
   ABOVE the e-mail form — seen without scrolling; the «or» line now separates
   the buttons from the form under them. The buttons did not change.
   `busy` = the provider being asked: both buttons off, a spinner in the one
   that was tapped; `note` = its answer line, right under the buttons. */function SocialBlock({busy,onPick,note,terms,list:given}){useT();/* APPLE1 §1 — LoginScreen hands in the providers it reads itself (`list`), so the
     terms line it draws when this block is NOT there and the one this block draws
     (`terms`, above the buttons — never inside `note`) can never both show, or both
     miss, for a second. Without `list` the block reads them on its own, as before. */const own=useSocialProviders();const list=Array.isArray(given)?given:own;if(!list.length)return null;return/*#__PURE__*/React.createElement("div",{className:"social-block"},terms,/*#__PURE__*/React.createElement("div",{style:{display:'flex',flexDirection:'column',gap:10}},list.map(p=>{const g=p==='google',on=busy===p;return/*#__PURE__*/React.createElement("button",{key:p,type:"button",className:'social-btn social-'+p,onClick:()=>onPick(p),disabled:!!busy,"aria-busy":on,style:{width:'100%',minHeight:50,display:'flex',alignItems:'center',justifyContent:'center',gap:10,padding:'12px 16px',borderRadius:14,boxSizing:'border-box',cursor:busy?'default':'pointer',fontFamily:g?'Roboto, system-ui, -apple-system, sans-serif':'-apple-system, BlinkMacSystemFont, system-ui, sans-serif',fontSize:16,fontWeight:g?500:600,lineHeight:1.25,background:g?'#ffffff':'#000000',color:g?'#1f1f1f':'#ffffff',border:g?'1px solid #747775':'1px solid #000000',opacity:busy&&!on?.5:1,transition:'opacity .15s'}},on?/*#__PURE__*/React.createElement("span",{"aria-hidden":"true",className:"social-spin",style:{width:18,height:18,flex:'none',boxSizing:'border-box',borderRadius:'50%',border:'2.5px solid '+(g?'rgba(31,31,31,.2)':'rgba(255,255,255,.3)'),borderTopColor:g?'#1f1f1f':'#ffffff',animation:'pdfSpin .8s linear infinite'}}):g?/*#__PURE__*/React.createElement(GoogleMark,{size:20}):/*#__PURE__*/React.createElement(AppleMark,{size:20}),/*#__PURE__*/React.createElement("span",{style:{minWidth:0}},tr(g?'Continue with Google':'Continue with Apple')));})),note,/*#__PURE__*/React.createElement("div",{className:"social-or",style:{display:'flex',alignItems:'center',gap:12,margin:'18px 0 14px'}},/*#__PURE__*/React.createElement("span",{style:{flex:1,height:1,background:'rgba(120,140,115,.25)'}}),/*#__PURE__*/React.createElement("span",{style:{fontSize:13,fontWeight:700,color:'var(--muted-2)'}},tr('or')),/*#__PURE__*/React.createElement("span",{style:{flex:1,height:1,background:'rgba(120,140,115,.25)'}})));}/* ---------- APPLE1 §1 (3 Nov 2026) — the terms BEFORE an account or a session ----------
   Apple rejected 1.0.9 (guideline 1.2): the terms of use must be presented to
   users BEFORE they register or log in — they were only linked in the
   onboarding, after the account existed. Now every view of this screen where
   an account is created or a session opens (create with e-mail, sign in with
   e-mail, Apple / Google, and the same views of the doctors' access) shows ONE
   line right above its first action button, seen without scrolling: inside
   SocialBlock above Apple / Google (never inside its note), else right above
   «Sign in» / «Create account». No box and no new step: the age question and
   the onboarding's health consent stay as they are. Both links open outside
   the app exactly like the onboarding's legal links (onboarding.jsx ›
   .ob-consent): <a href target="_blank" rel="noopener">, 800, --green-600.
   The sentence carries its own link words — <terms>…</terms> and
   <privacy>…</privacy> — so every language can say them as its grammar asks
   (ru «с нашими Условиями использования»); a translation that does not hold
   exactly one of each falls back to the English sentence, never to a line
   with one link or none. */const CF_TERMS_URL='https://chronicfriends.org/terms';const CF_PRIVACY_URL='https://chronicfriends.org/privacy';const CF_TERMS_LINE='By continuing, you agree to our <terms>Terms of Use</terms> and <privacy>Privacy Policy</privacy>.';function cfTermsParts(s){const out=[],re=/<(terms|privacy)>([^<>]+)<\/\1>/g;let i=0,m;s=String(s==null?'':s);while(m=re.exec(s)){if(m.index>i)out.push(s.slice(i,m.index));out.push({k:m[1],t:m[2]});i=re.lastIndex;}if(i<s.length)out.push(s.slice(i));const links=out.filter(p=>typeof p!=='string').map(p=>p.k).sort().join(',');const loose=out.filter(p=>typeof p==='string').join('');return links==='privacy,terms'&&!/[<>]/.test(loose)?out:null;}function CFTermsLine(){useT();const parts=cfTermsParts(tr(CF_TERMS_LINE))||cfTermsParts(CF_TERMS_LINE);return/*#__PURE__*/React.createElement("p",{className:"cf-terms muted",style:{margin:'0 0 12px',fontSize:12,fontWeight:600,lineHeight:1.5,textAlign:'center',textWrap:'pretty'}},parts.map((p,i)=>typeof p==='string'?p:/*#__PURE__*/React.createElement("a",{key:i,className:'cf-terms-'+p.k,href:p.k==='terms'?CF_TERMS_URL:CF_PRIVACY_URL,target:"_blank",rel:"noopener",style:{fontWeight:800,color:'var(--green-600)'}},p.t)));}/* ---------- the age question — CICLO 1.0.8k §3e (the founder, 21 Oct, on a Realme) ----------
   Android's date field opened the system calendar on TODAY, and walking back
   to a birth year one year at a time was not possible. The app is for adults
   only and neither Apple nor Google asks for a date: the person confirms 18+
   before the account exists. Two choices, NONE marked, with the look of the
   onboarding's ObChoice (that file is not loaded on this screen) — bigger,
   easy to tap. */function AgeChoice({on,children,onClick}){return/*#__PURE__*/React.createElement("button",{type:"button",role:"radio","aria-checked":on,className:'age-choice'+(on?' on':''),onClick:onClick,style:{display:'flex',alignItems:'center',gap:12,width:'100%',minHeight:56,textAlign:'start',padding:'15px 16px',borderRadius:18,border:'none',cursor:'pointer',fontFamily:'inherit',fontSize:15.5,fontWeight:700,lineHeight:1.3,color:on?'var(--green-700)':'var(--ink-soft)',background:on?'linear-gradient(180deg,#eaf7e1,#dff0d2)':'#fff',boxShadow:on?'0 6px 14px -6px rgba(58,140,45,.35), inset 0 0 0 1.5px rgba(86,184,63,.45)':'inset 0 0 0 1.5px rgba(120,150,115,.18), 0 4px 10px -6px rgba(30,60,30,.18)',transition:'all .15s ease'}},/*#__PURE__*/React.createElement("span",{style:{width:24,height:24,borderRadius:'50%',flex:'none',display:'flex',alignItems:'center',justifyContent:'center',background:on?'linear-gradient(180deg,#7bd853,#54b035)':'#eef2ea',color:'#fff',boxShadow:on?'0 3px 7px rgba(58,140,45,.4)':'inset 0 0 0 1.5px rgba(120,150,115,.3)'}},on?Ic.check({width:14,height:14}):null),/*#__PURE__*/React.createElement("span",{style:{flex:1,minWidth:0}},children));}/* ---------- compact language selector for the login screen ---------- */function LoginLangPicker(){useT();/* re-render this control when the language changes */const[open,setOpen]=useAu(false);const cur=CF_LANGS.find(l=>l.code===I18n.lang)||CF_LANGS[0];const sorted=CF_LANGS.slice().sort((a,b)=>a.en.localeCompare(b.en));return/*#__PURE__*/React.createElement("div",{style:{position:'absolute',top:68,insetInlineEnd:13,zIndex:25}},/*#__PURE__*/React.createElement("button",{onClick:()=>setOpen(o=>!o),"aria-label":tr('Choose language'),"aria-expanded":open,style:{display:'inline-flex',alignItems:'center',gap:7,padding:'7px 11px 7px 10px',borderRadius:30,border:'1px solid rgba(255,255,255,.3)',background:'rgba(255,255,255,.15)',backdropFilter:'blur(8px)',WebkitBackdropFilter:'blur(8px)',color:'#eafde3',cursor:'pointer',fontFamily:'inherit',fontWeight:800,fontSize:12.5,letterSpacing:'.02em',boxShadow:'0 4px 12px -4px rgba(5,25,8,.5)'}},Ic.globe({width:17,height:17}),/*#__PURE__*/React.createElement("span",null,cur.glyph),/*#__PURE__*/React.createElement("svg",{width:"11",height:"11",viewBox:"0 0 24 24",fill:"none",stroke:"currentColor",strokeWidth:"3",strokeLinecap:"round",strokeLinejoin:"round",style:{opacity:.85,transform:open?'rotate(180deg)':'none',transition:'transform .2s ease'}},/*#__PURE__*/React.createElement("path",{d:"M6 9l6 6 6-6"}))),open&&/*#__PURE__*/React.createElement(React.Fragment,null,/*#__PURE__*/React.createElement("div",{onClick:()=>setOpen(false),style:{position:'fixed',inset:0,zIndex:24}}),/*#__PURE__*/React.createElement("div",{className:"no-scrollbar",style:{position:'absolute',top:'calc(100% + 8px)',insetInlineEnd:0,width:250,maxHeight:330,overflowY:'auto',zIndex:26,background:'var(--card)',borderRadius:20,padding:6,border:'1px solid rgba(255,255,255,.6)',boxShadow:'0 24px 54px -16px rgba(5,20,5,.6)',animation:'fpFade .18s ease'}},sorted.map(l=>{const on=l.code===I18n.lang;return/*#__PURE__*/React.createElement("button",{key:l.code,className:'lang-row'+(on?' on':''),style:{padding:'9px 10px',borderRadius:13},onClick:()=>{I18n.setLang(l.code);setOpen(false);}},/*#__PURE__*/React.createElement("span",{className:"lang-glyph",style:{width:32,height:32,fontSize:12.5}},l.glyph),/*#__PURE__*/React.createElement("div",{className:"lang-name"},/*#__PURE__*/React.createElement("div",{className:"n1",style:{fontSize:13.5}},l.name),/*#__PURE__*/React.createElement("div",{className:"n2",style:{fontSize:11}},l.en)),on&&/*#__PURE__*/React.createElement("span",{className:"lang-check"},Ic.check({width:18,height:18})));}))));}/* ---------- password show/hide toggle (sits inside a .pw-wrap) ----------
   Minimalist line eye icon matching the app set; muted grey when hidden,
   brand green when the password is visible. Label is translated. */function CFPwToggle({show,onToggle}){return/*#__PURE__*/React.createElement("button",{type:"button",className:'pw-toggle'+(show?' on':''),"aria-label":show?tr('Hide password'):tr('Show password'),"aria-pressed":show,onMouseDown:e=>e.preventDefault(),onClick:onToggle},show?Ic.eyeOff({width:20,height:20}):Ic.eye({width:20,height:20}));}/* ---------- LOGIN SCREEN ---------- */function LoginScreen(){const t=useT();const[role,setRole]=useAu('patient');const[mode,setMode]=useAu('signin');/* patient: 'signin' | 'signup' */const[email,setEmail]=useAu('');const[pw,setPw]=useAu('');const[pw2,setPw2]=useAu('');/* confirm password (sign-up) */const[showPw,setShowPw]=useAu(false);/* show/hide the password field (sign-in & sign-up share the pw state) */const[showPw2,setShowPw2]=useAu(false);/* show/hide the confirm-password field */const[su,setSu]=useAu('form');/* sign-up step: 'form' | 'age' | 'minor' | 'sending' | 'sent' | 'done' */const[genCode,setGenCode]=useAu('');/* the 6-digit code we "emailed" */const[code,setCode]=useAu('');/* what the user typed */const[codeErr,setCodeErr]=useAu(false);const[resent,setResent]=useAu(false);const[social,setSocial]=useAu(null);/* null | 'google' | 'apple' while the engine answers (LOGIN1) */const[socialErr,setSocialErr]=useAu(null);/* null | { code: 'account-exists' | 'network' | 'error', p } */const[docName,setDocName]=useAu('');const[license,setLicense]=useAu('');const[spec,setSpec]=useAu('Gastroenterologist');const[verify,setVerify]=useAu('idle');/* idle | busy | ok */const[docStep,setDocStep]=useAu('register');/* register | upload | pending | verified */const[docEmail,setDocEmail]=useAu('');const[docCountry,setDocCountry]=useAu('Spain');const[credName,setCredName]=useAu('');const[reset,setReset]=useAu(null);/* null | 'sent' | 'need' */const[signInErr,setSignInErr]=useAu(false);/* wrong email / password */const[noAccount,setNoAccount]=useAu(false);/* doctor signing in with an unregistered email */const[needOnline,setNeedOnline]=useAu(false);/* legacy offline echo — one online sign-in required to migrate */const[ageAns,setAgeAns]=useAu(null);/* age gate (CICLO 1.0.8k §3e): null | 'adult' | 'minor' — nothing marked until the person picks; memory only */const[emailOptIn,setEmailOptIn]=useAu(false);/* AUDIT1 §16 — the consent box, always born unticked */const[pendSocial,setPendSocial]=useAu(null);/* { p, back } — a provider waiting behind the age check, and the screen to go back to */const emailOk=/^\S+@\S+\.\S+$/.test(email.trim());const pwOk=pw.length>=6;const pwMatch=pw2.length>0&&pw===pw2;const canSignIn=emailOk&&pw.length>0;const canSignUp=emailOk&&pwOk&&pwMatch;const canAge=ageAns==='adult'||ageAns==='minor';/* age gate: one of the two choices */const isDoc=role==='doctor';/* APPLE1 §1 — the same providers SocialBlock draws (it gets this very list): where the
     block is drawn the terms line sits inside it, above Apple / Google; where it is not
     (no engine, nothing available, the doctors' access) it sits above the e-mail button */const socialList=useSocialProviders();const socialOn=!isDoc&&socialList.length>0;/* doctor creds are kept under a role-prefixed key so a doctor and a patient can
     share an email on the same device without colliding. */const credKey=em=>(isDoc?'dr:':'')+String(em==null?email:em).trim().toLowerCase();const canDoctor=docName.trim().length>1&&license.trim().length>3;const SPECS=['Gastroenterologist','IBD Specialist','Dietitian','Psychologist','Dermatologist','Rheumatologist'];const DOC_COUNTRY_LIST=['Spain','France','Germany','Italy','Portugal','United Kingdom','United States','Mexico','Argentina','Morocco','Egypt','United Arab Emirates'];const canDocRegister=docName.trim().length>1&&/^\S+@\S+\.\S+$/.test(docEmail.trim())&&!!spec&&!!docCountry;const canDocSubmit=license.trim().length>3&&credName.length>0;/* ---- patient: returning sign-in ---- */async function signInPatient(){if(!canSignIn)return;const em=email.trim().toLowerCase();/* §3 1.0.8b — in the app (and the web with the cloud) the REAL engine signs in;
       without window.CFAuthFB (this preview) everything below runs as before. */if(window.CFAuthFB&&CFAuthFB.signIn){return CFAuthFB.signIn({email:em,pw,role,isDoc,credKey:credKey(em),setSignInErr,setNoAccount,setSu});}/* if the patient tab is selected but this email
       already belongs to a DOCTOR account on this device (and NOT to a patient
       account), sign into the doctor account instead of silently creating a
       brand-new, empty patient account. That accidental hijack is what made an
       existing doctor login look "unrecognised" and restart account creation. */if(!isDoc&&!cfHasCred(em)&&cfHasCred('dr:'+em)){const ok=await cfCheckCred('dr:'+em,pw);if(ok==='needs-online'){setNeedOnline(true);setSignInErr(false);setNoAccount(false);return;}if(ok!==true){setSignInErr(true);return;}setSignInErr(false);setNoAccount(false);setNeedOnline(false);CFAuth.login({role:'doctor',email:em});/* identity FIRST → switch to the doctor namespace */await cfSetCred('dr:'+em,pw);CFAuth.setOnboarded(localStorage.getItem(CF_ONB_KEY)==='1');/* doctor already finished onboarding */location.reload();return;}/* RULE: unknown emails are NEVER auto-created on sign-in (patients OR
       doctors). If no account matches this email for the selected role, we
       tell them no account exists and send them to create one — we do NOT
       silently create an empty account and drop them into onboarding. */if(!cfHasCred(credKey(em))){setNoAccount(true);setSignInErr(false);setNeedOnline(false);return;}/* Known email → the password MUST match (offline echo; legacy djb2 echoes
       self-migrate to the strong CFHash record after one online validation). */const ok=await cfCheckCred(credKey(em),pw);if(ok==='needs-online'){setNeedOnline(true);setSignInErr(false);setNoAccount(false);return;}if(ok!==true){setSignInErr(true);return;}setSignInErr(false);setNoAccount(false);setNeedOnline(false);CFAuth.login({role,email:em});/* identity FIRST → namespaces writes below */await cfSetCred(credKey(em),pw);/* refresh the strong offline echo (per-role) */try{if(localStorage.getItem(CF_ONB_KEY)!=='1')localStorage.setItem(CF_FRESH_KEY,'1');}catch(e){}CFAuth.setOnboarded(localStorage.getItem(CF_ONB_KEY)==='1');/* onboard only if this account never did */location.reload();/* reload so stores re-read THIS account's private data */}/* ---- patient: create account → the engine's real sign-up, or the simulated code ---- */function startSignup(){if(!canSignUp)return;/* AUDIT1 §16 — the box's answer is HELD (cfPendingSignup) and written once the account exists */const key='mail:'+email.trim().toLowerCase();cfSetSignupOptIn(key,emailOptIn,email.trim().toLowerCase());/* AGE GATE FIRST (1.0.8k §1), engine or not: confirmed BEFORE the account exists. Doctors skip it. */if(!isDoc&&!cfAgeVerified(key)){setAgeAns(null);setPendSocial(null);setSu('age');return;}/* §3 1.0.8b — real account creation through the engine when it exists */if(cfPendingSignup&&window.CFAuthFB&&CFAuthFB.signUp)cfPendingSignup.viaEngine=true;/* AUDIT1 §16 — the engine opens the session: flush on its login */if(window.CFAuthFB&&CFAuthFB.signUp){setSu('sending');return CFAuthFB.signUp({email:email.trim().toLowerCase(),pw,role,credKey:credKey(email.trim().toLowerCase()),setSu});}sendVerification();}/* 🔴 CICLO 1.0.8k §1 — the bug since 1.0.8b: in the real app window.CFAuthFB always
     exists, and the line above it used to return BEFORE the age gate, so nobody who
     created an account with an e-mail was ever asked. The gate is now the first line;
     doctors keep skipping it (their licence review already implies adulthood). */function sendVerification(){setGenCode(String(Math.floor(100000+Math.random()*900000)));setCode('');setCodeErr(false);setResent(false);setSu('sending');setTimeout(()=>setSu('sent'),1600);/* simulate the email being sent */}/* ---- age gate: confirm 18+ (nothing is created or stored for minors) ---- */function confirmAge(){if(!canAge)return;/* nothing chosen → nothing happens */if(ageAns==='minor'){setSu('minor');return;}/* no account, no flag — the kindest exit *//* AUDIT1 §16 + E4 — held in memory ({ok, ts} is written into the account once it exists) */if(pendSocial){const ps=pendSocial,key='social:'+ps.p;cfSetAgeVerified(key);cfSetSignupOptIn(key,emailOptIn,null);setPendSocial(null);setMode(ps.back||'signin');setSu('form');socialSignIn(ps.p);return;}cfSetAgeVerified('mail:'+email.trim().toLowerCase());/* CICLO 1.0.8k §1 — back through startSignup(): with the age confirmed it goes to the
       REAL sign-up when the engine exists (CFAuthFB.signUp), and to the simulated code only
       without it (this preview). It used to call sendVerification() — the simulated code — always. */startSignup();}function resendCode(){setGenCode(String(Math.floor(100000+Math.random()*900000)));setCode('');setCodeErr(false);setResent(true);setTimeout(()=>setResent(false),2200);}function verifyEmail(){if(code.trim()!==genCode){setCodeErr(true);return;}setSu('done');setTimeout(async()=>{CFAuth.login({role,email:email.trim().toLowerCase(),fresh:true});/* identity FIRST */cfFlushSignupPrefs(true);/* AUDIT1 §16 — the age and the box, into the new account */await cfSetCred(credKey(email.trim().toLowerCase()),pw);/* store the new account's strong echo */try{localStorage.setItem(CF_FRESH_KEY,'1');}catch(e){}/* brand-new → empty journal */CFAuth.setOnboarded(false);/* new account → onboarding */location.reload();},1100);}/* ---- patient: continue with Apple / Google — LOGIN1, the REAL engine only ----
     The provider may CREATE the account, so the age gate comes FIRST, exactly
     as for an e-mail account («we ask everyone this once») — a minor never
     gets as far as the provider. `cancelled` says nothing; the three other
     answers say one line each. */async function socialSignIn(provider){const api=cfSocialApi();if(!api||social||isDoc||cfSocialProviders().indexOf(provider)<0)return;setSocialErr(null);if(!cfAgeVerified('social:'+provider)){setAgeAns(null);setPendSocial({p:provider,back:mode});setMode('signup');setSu('age');return;}setSocial(provider);let r=null;try{r=await api.signIn(provider);}catch(e){r=null;}if(r&&r.ok===true){socialEnter(provider,r.isNew===true);return;}setSocial(null);const code=r&&typeof r.code==='string'?r.code:'error';if(code==='cancelled')return;setSocialErr({code:code==='account-exists'||code==='network'?code:'error',p:provider});}/* ok:true — the Firebase session is open and the engine writes the identity
     from it into CFAuth (as its e-mail sign-in does); nothing is written here
     but what an e-mail sign-in writes after it: a NEW account goes the
     new-account way (an empty journal, then onboarding: health consent,
     conditions…) WITHOUT the e-mail code — Apple or Google already verified
     the address; an existing one goes straight in. No identity within 10 s →
     the honest failure line, never an invented account. */function socialEnter(provider,isNew){const go=()=>{try{if(isNew)localStorage.setItem(CF_FRESH_KEY,'1');}catch(e){}cfFlushSignupPrefs(isNew);/* AUDIT1 §16 — the session is open: the age and the box go into it */CFAuth.setOnboarded(isNew?false:CFAuth.onboarded());location.reload();};if(CFAuth.get()){go();return;}let done=false,un=null;const tm=setTimeout(()=>{if(done)return;done=true;if(un)un();setSocial(null);setSocialErr({code:'error',p:provider});},10000);un=CFAuth.subscribe(()=>{if(done||!CFAuth.get())return;done=true;clearTimeout(tm);un();go();});}const socialMsg=socialErr?socialErr.code==='account-exists'?tr('There’s already an account with this email. Sign in with your email and password.'):socialErr.code==='network'?tr('No connection. Try again.'):trf('Couldn’t sign in with {p}. Try again or use your email.',{p:CF_SOCIAL_NAME[socialErr.p]||'Apple'}):null;const socialNote=socialMsg&&/*#__PURE__*/React.createElement("div",{role:"alert",className:"social-err",style:{display:'flex',alignItems:'flex-start',gap:8,marginTop:12,padding:'10px 12px',borderRadius:12,background:'#fcecec',border:'1px solid rgba(190,60,60,.28)',color:'#a23030',fontSize:12.5,fontWeight:700,lineHeight:1.4}},/*#__PURE__*/React.createElement("span",{style:{flex:'none',display:'flex',marginTop:1}},Ic.alert?Ic.alert({width:15,height:15}):Ic.info({width:15,height:15})),/*#__PURE__*/React.createElement("span",{style:{minWidth:0}},socialMsg));/* ---- doctor: submit credentials for review ----
     AUDIT1 §6 — no timer turns a doctor «verified» by itself any more: the
     application waits as pending until a real review exists (DOCV1). The
     doctors' sign-up stays hidden, as before. */function submitDoctor(){if(!canDocSubmit||docStep!=='upload')return;setDocStep('pending');}/* ---- doctor: enter the (separate) doctor space once verified ---- */function enterDoctor(){CFAuth.login({role:'doctor',name:docName.trim(),license:license.trim(),specialty:spec,email:docEmail.trim().toLowerCase(),country:docCountry});/* identity FIRST → namespaces the writes below */try{CFProfile.update({name:'Dr. '+docName.trim()});}catch(e){}try{/* AUDIT1 §6 — only what the doctor gave: no «verified», no rating, no
         consultation baseline, no payout bank or card digits, no biography
         written in their name */window.CFDoctor&&CFDoctor.save({specialty:spec,country:docCountry,license:license.trim(),fee:79,days:[1,2,3,4,5],slots:['09:00','09:30','10:00','11:00','14:00','15:00','16:30'],payoutHolder:docName.trim()});}catch(e){}try{localStorage.setItem(CF_ONB_KEY,'1');}catch(e){}/* doctors skip the patient onboarding */location.reload();/* reload into the doctor space */}function gotoSignup(){setEmailOptIn(false);setMode('signup');setSu('form');setPw('');setPw2('');setReset(null);setSignInErr(false);setNoAccount(false);setNeedOnline(false);setPendSocial(null);setSocialErr(null);setShowPw(false);setShowPw2(false);}function gotoSignin(){setEmailOptIn(false);setMode('signin');setSu('form');setPw('');setPw2('');setCode('');setCodeErr(false);setSignInErr(false);setNoAccount(false);setNeedOnline(false);setPendSocial(null);setSocialErr(null);setShowPw(false);setShowPw2(false);}return/*#__PURE__*/React.createElement("div",{className:"screen-scroll",style:{background:LOGIN_HEADER_BG,backgroundColor:LOGIN_GREEN,display:'flex',flexDirection:'column'}},/*#__PURE__*/React.createElement(LoginLangPicker,null),/*#__PURE__*/React.createElement("div",{style:{display:'flex',flexDirection:'column',alignItems:'center',gap:11,padding:'65px 24px 14px',position:'relative'}},/*#__PURE__*/React.createElement("img",{src:"assets/cf-login-mark.png",alt:"Chronic Friends",style:{width:124,height:124,display:'block',flex:'none'}}),/*#__PURE__*/React.createElement("div",{style:{fontSize:29,fontWeight:800,color:'#fff',letterSpacing:'-.02em',lineHeight:1,marginTop:-2}},"Chronic Friends"),/*#__PURE__*/React.createElement("div",{style:{display:'flex',flexDirection:'column',alignItems:'center',gap:4}},/*#__PURE__*/React.createElement("div",{style:{fontSize:11,fontWeight:600,color:'rgba(214,245,205,.82)',textAlign:'center',lineHeight:1.35,maxWidth:264}},tr('The #1 mobile app worldwide for people with chronic illness.')))),/*#__PURE__*/React.createElement("div",{style:{height:16}}),/*#__PURE__*/React.createElement("div",{style:{flex:'1 0 auto',background:'var(--card)',borderRadius:'30px 30px 0 0',padding:'24px 22px 30px',boxShadow:'0 -16px 34px -18px rgba(8,30,8,.65)',position:'relative'}},mode==='signin'?/*#__PURE__*//* ============ PATIENT · SIGN IN ============ */React.createElement("div",null,/*#__PURE__*/React.createElement("button",{className:"btn3d soft pill",onClick:gotoSignup,style:{width:'100%',marginBottom:20,padding:'15px',fontSize:16.5,fontWeight:700,gap:9,color:'var(--green-700)'}},tr('Create your account')),!isDoc&&/*#__PURE__*/React.createElement(SocialBlock,{busy:social,onPick:socialSignIn,note:socialNote,list:socialList,terms:/*#__PURE__*/React.createElement(CFTermsLine,null)}),/*#__PURE__*/React.createElement("div",{style:{fontSize:22,fontWeight:800,color:'var(--ink)',letterSpacing:'-.01em'}},tr('Welcome back')),/*#__PURE__*/React.createElement("div",{className:"muted",style:{fontSize:14.5,fontWeight:600,marginBottom:18}},isDoc?tr('Log in to your practice'):tr('Log in to Chronic Friends')),/*#__PURE__*/React.createElement("div",{className:"fld"},/*#__PURE__*/React.createElement("label",{style:{fontSize:14}},tr('Email')),/*#__PURE__*/React.createElement("input",{type:"email",autoComplete:"email",value:email,placeholder:"you@email.com",style:{fontSize:16.5},onChange:e=>{setEmail(e.target.value);if(reset)setReset(null);if(signInErr)setSignInErr(false);if(noAccount)setNoAccount(false);}})),/*#__PURE__*/React.createElement("div",{className:"fld"},/*#__PURE__*/React.createElement("label",{style:{fontSize:14}},tr('Password')),/*#__PURE__*/React.createElement("div",{className:"pw-wrap"},/*#__PURE__*/React.createElement("input",{type:showPw?'text':'password',autoComplete:"current-password",value:pw,placeholder:"\u2022\u2022\u2022\u2022\u2022\u2022\u2022\u2022",style:{fontSize:16.5},onChange:e=>{setPw(e.target.value);if(signInErr)setSignInErr(false);if(noAccount)setNoAccount(false);}}),/*#__PURE__*/React.createElement(CFPwToggle,{show:showPw,onToggle:()=>setShowPw(s=>!s)}))),signInErr&&/*#__PURE__*/React.createElement("div",{role:"alert",style:{display:'flex',alignItems:'center',gap:8,margin:'2px 0 14px',padding:'10px 12px',borderRadius:12,background:'#fcecec',border:'1px solid rgba(190,60,60,.28)',color:'#a23030',fontSize:12,fontWeight:700,lineHeight:1.35}},/*#__PURE__*/React.createElement("span",{style:{flex:'none',display:'flex'}},Ic.alert?Ic.alert({width:15,height:15}):Ic.lock({width:15,height:15})),tr('Incorrect email or password. Please try again.')),needOnline&&/*#__PURE__*/React.createElement("div",{role:"alert",style:{display:'flex',alignItems:'flex-start',gap:9,margin:'2px 0 14px',padding:'11px 13px',borderRadius:14,background:'linear-gradient(180deg,#e8f3fb,#d8eaf7)',border:'1px solid rgba(47,127,212,.3)'}},/*#__PURE__*/React.createElement("span",{style:{flex:'none',display:'flex',color:'#2f6a9e',marginTop:1}},Ic.info?Ic.info({width:16,height:16}):null),/*#__PURE__*/React.createElement("div",{style:{flex:1,minWidth:0}},/*#__PURE__*/React.createElement("div",{style:{fontSize:12.5,fontWeight:800,color:'#1f4f7c'}},tr('One online sign-in needed')),/*#__PURE__*/React.createElement("div",{style:{fontSize:11.5,fontWeight:600,color:'#2f6a9e',lineHeight:1.45,marginTop:2}},tr('This device needs to refresh its secure offline unlock. Connect to the internet and sign in once — your password hasn’t changed and nothing is lost.')))),noAccount&&/*#__PURE__*/React.createElement("div",{role:"alert",style:{margin:'2px 0 14px',padding:'12px 13px',borderRadius:14,background:'linear-gradient(180deg,#fdeed6,#f8ddb0)',border:'1px solid rgba(217,138,38,.32)'}},/*#__PURE__*/React.createElement("div",{style:{display:'flex',alignItems:'flex-start',gap:9}},/*#__PURE__*/React.createElement("span",{style:{flex:'none',display:'flex',color:'#b9722c',marginTop:1}},Ic.alert?Ic.alert({width:16,height:16}):Ic.info({width:16,height:16})),/*#__PURE__*/React.createElement("div",{style:{flex:1,minWidth:0}},/*#__PURE__*/React.createElement("div",{style:{fontSize:12.5,fontWeight:800,color:'#8a5010'}},tr('We don\u2019t recognise this account')),/*#__PURE__*/React.createElement("div",{style:{fontSize:11.5,fontWeight:600,color:'#9a6418',lineHeight:1.45,marginTop:2}},tr(isDoc?'No doctor account matches that email. Create an account to get started.':'No account matches that email. Create an account to get started.')))),/*#__PURE__*/React.createElement("button",{className:"btn3d pill",onClick:gotoSignup,style:{width:'100%',marginTop:11,padding:'11px',fontSize:13.5,fontWeight:700,gap:8}},Ic.spark({width:15,height:15})," ",tr(isDoc?'Create a doctor account':'Create your account'))),!socialOn&&/*#__PURE__*/React.createElement(CFTermsLine,null),/*#__PURE__*/React.createElement("button",{className:"btn3d pill",onClick:signInPatient,disabled:!canSignIn,style:{width:'100%',padding:'16px',fontSize:17.5,fontWeight:700,gap:9,opacity:canSignIn?1:.55}},tr('Sign in')),/*#__PURE__*/React.createElement("div",{style:{textAlign:'center',marginTop:14}},/*#__PURE__*/React.createElement("button",{onClick:()=>{if(emailOk&&window.CFAuthFB&&CFAuthFB.resetPassword){try{CFAuthFB.resetPassword(email.trim().toLowerCase());}catch(e){}}setReset(emailOk?'sent':'need');},style:{background:'none',border:'none',cursor:'pointer',fontFamily:'inherit',fontSize:14.5,fontWeight:700,color:'var(--green-600)'}},tr('Forgot password?')),reset==='sent'&&/*#__PURE__*/React.createElement("div",{style:{display:'flex',alignItems:'center',justifyContent:'center',gap:6,fontSize:13,fontWeight:700,color:'var(--green-700)',marginTop:8}},Ic.check({width:14,height:14})," ",tr('Reset link sent to')," ",email.trim()),reset==='need'&&/*#__PURE__*/React.createElement("div",{style:{fontSize:13,fontWeight:700,color:'#b9722c',marginTop:8}},tr('Enter your email above first'))),/*#__PURE__*/React.createElement("div",{style:{display:'flex',alignItems:'center',justifyContent:'center',gap:7,marginTop:16,fontSize:13,fontWeight:600,color:'var(--muted-2)'}},Ic.lock({width:14,height:14})," ",isDoc?tr('Verified specialists · free to join, you only get paid'):tr('Your health data is yours'))):/*#__PURE__*//* ============ PATIENT · CREATE ACCOUNT ============ */React.createElement("div",null,su==='form'&&/*#__PURE__*/React.createElement("div",null,/*#__PURE__*/React.createElement("button",{onClick:gotoSignin,style:{display:'flex',alignItems:'center',gap:5,background:'none',border:'none',cursor:'pointer',fontFamily:'inherit',fontSize:12.5,fontWeight:700,color:'var(--green-600)',padding:0,marginBottom:14}},Ic.back({width:16,height:16})," ",tr('Back to sign in')),/*#__PURE__*/React.createElement("div",{style:{fontSize:18,fontWeight:800,color:'var(--ink)',letterSpacing:'-.01em'}},tr('Create your account')),/*#__PURE__*/React.createElement("div",{className:"muted",style:{fontSize:12.5,fontWeight:600,marginBottom:16}},isDoc?tr('Set up your practice in a minute 🩺'):tr('Start building good days 🌱')),!isDoc&&/*#__PURE__*/React.createElement(SocialBlock,{busy:social,onPick:socialSignIn,note:socialNote,list:socialList,terms:/*#__PURE__*/React.createElement(CFTermsLine,null)}),/*#__PURE__*/React.createElement("div",{className:"fld"},/*#__PURE__*/React.createElement("label",null,tr('Email')),/*#__PURE__*/React.createElement("input",{type:"email",autoComplete:"email",value:email,placeholder:"you@email.com",onChange:e=>setEmail(e.target.value)}),email.length>0&&!emailOk&&/*#__PURE__*/React.createElement("div",{style:{fontSize:11,fontWeight:700,color:'#b9722c',marginTop:5}},tr('Enter a valid email address'))),/*#__PURE__*/React.createElement("div",{className:"fld"},/*#__PURE__*/React.createElement("label",null,tr('Password')),/*#__PURE__*/React.createElement("div",{className:"pw-wrap"},/*#__PURE__*/React.createElement("input",{type:showPw?'text':'password',autoComplete:"new-password",value:pw,placeholder:tr('At least 6 characters'),onChange:e=>setPw(e.target.value)}),/*#__PURE__*/React.createElement(CFPwToggle,{show:showPw,onToggle:()=>setShowPw(s=>!s)}))),/*#__PURE__*/React.createElement("div",{className:"fld"},/*#__PURE__*/React.createElement("label",null,tr('Confirm password')),/*#__PURE__*/React.createElement("div",{className:"pw-wrap"},/*#__PURE__*/React.createElement("input",{type:showPw2?'text':'password',autoComplete:"new-password",value:pw2,placeholder:"\u2022\u2022\u2022\u2022\u2022\u2022\u2022\u2022",onChange:e=>setPw2(e.target.value)}),/*#__PURE__*/React.createElement(CFPwToggle,{show:showPw2,onToggle:()=>setShowPw2(s=>!s)})),pw2.length>0&&!pwMatch&&/*#__PURE__*/React.createElement("div",{style:{fontSize:11,fontWeight:700,color:'#b9722c',marginTop:5}},tr("Passwords don't match"))),/*#__PURE__*/React.createElement(CFEmailOptIn,{on:emailOptIn,onChange:setEmailOptIn}),!socialOn&&/*#__PURE__*/React.createElement(CFTermsLine,null),/*#__PURE__*/React.createElement("button",{className:"btn3d pill",onClick:startSignup,disabled:!canSignUp,style:{width:'100%',padding:'15px',fontSize:15.5,fontWeight:700,gap:9,opacity:canSignUp?1:.55}},Ic.mail?Ic.mail({width:18,height:18}):Ic.spark({width:18,height:18})," ",tr('Create account')),/*#__PURE__*/React.createElement("div",{style:{textAlign:'center',marginTop:16,fontSize:12,fontWeight:600,color:'var(--muted-2)'}},tr('Already have an account?'),' ',/*#__PURE__*/React.createElement("button",{onClick:gotoSignin,style:{background:'none',border:'none',cursor:'pointer',fontFamily:'inherit',fontSize:12,fontWeight:800,color:'var(--green-600)',padding:0}},tr('Sign in')))),su==='age'&&/*#__PURE__*/React.createElement("div",null,/*#__PURE__*/React.createElement("button",{onClick:()=>{const ps=pendSocial;setPendSocial(null);if(ps&&ps.back)setMode(ps.back);setSu('form');},style:{display:'flex',alignItems:'center',gap:5,background:'none',border:'none',cursor:'pointer',fontFamily:'inherit',fontSize:12.5,fontWeight:700,color:'var(--green-600)',padding:0,marginBottom:14}},Ic.back({width:16,height:16})," ",tr('Back')),/*#__PURE__*/React.createElement("div",{style:{fontSize:18,fontWeight:800,color:'var(--ink)',letterSpacing:'-.01em'}},tr('Quick age check')),/*#__PURE__*/React.createElement("div",{className:"muted",style:{fontSize:12.5,fontWeight:600,marginBottom:16,lineHeight:1.5}},tr('Chronic Friends is designed for adults, so we ask everyone this once.')),/*#__PURE__*/React.createElement("div",{role:"radiogroup","aria-label":tr('Quick age check'),style:{display:'flex',flexDirection:'column',gap:10,marginBottom:18}},/*#__PURE__*/React.createElement(AgeChoice,{on:ageAns==='adult',onClick:()=>setAgeAns('adult')},tr('Yes, I\u2019m 18 or older')),/*#__PURE__*/React.createElement(AgeChoice,{on:ageAns==='minor',onClick:()=>setAgeAns('minor')},tr('No, I\u2019m under 18'))),pendSocial&&/*#__PURE__*/React.createElement(CFEmailOptIn,{on:emailOptIn,onChange:setEmailOptIn}),/*#__PURE__*/React.createElement("button",{className:"btn3d pill",onClick:confirmAge,disabled:!canAge,style:{width:'100%',padding:'15px',fontSize:15.5,fontWeight:700,gap:9,opacity:canAge?1:.55}},Ic.check({width:18,height:18})," ",tr('Confirm and continue')),/*#__PURE__*/React.createElement("div",{style:{display:'flex',alignItems:'flex-start',justifyContent:'center',gap:7,marginTop:14,fontSize:11.5,fontWeight:600,color:'var(--muted-2)',lineHeight:1.45,textAlign:'center',padding:'0 4px'}},/*#__PURE__*/React.createElement("span",{style:{flex:'none',display:'flex',marginTop:1}},Ic.lock({width:13,height:13})),tr('We only save that you confirmed you\u2019re 18 or older.'))),su==='minor'&&/*#__PURE__*/React.createElement("div",{style:{textAlign:'center',padding:'10px 0 6px'}},/*#__PURE__*/React.createElement("div",{style:{width:60,height:60,borderRadius:20,margin:'6px auto 14px',display:'flex',alignItems:'center',justifyContent:'center',color:'var(--green-700)',background:'linear-gradient(180deg,#eaf7e2,#d5eec6)',boxShadow:'0 10px 22px -12px rgba(58,140,45,.45)'}},Ic.leaf({width:28,height:28})),/*#__PURE__*/React.createElement("div",{style:{fontSize:18,fontWeight:800,color:'var(--ink)'}},tr('Thank you for taking care of yourself')),/*#__PURE__*/React.createElement("div",{className:"muted",style:{fontSize:12.5,fontWeight:600,marginTop:7,lineHeight:1.55,padding:'0 8px'}},tr('For now, Chronic Friends is made for people 18 and older, so we can\u2019t open your account today. We\u2019d love to welcome you a little further down the road \u2014 until then, keep building good days. \ud83d\udc9a')),/*#__PURE__*/React.createElement("button",{className:"btn3d soft pill",onClick:gotoSignin,style:{width:'100%',marginTop:18,padding:'14px',fontSize:15,fontWeight:700,gap:8,color:'var(--green-700)'}},Ic.back({width:16,height:16})," ",tr('Back to sign in'))),su==='sending'&&/*#__PURE__*/React.createElement("div",{style:{textAlign:'center',padding:'34px 0 30px'}},/*#__PURE__*/React.createElement("div",{className:"pdf-spin",style:{margin:'0 auto 16px'}}),/*#__PURE__*/React.createElement("div",{style:{fontWeight:800,fontSize:15.5,color:'var(--ink)'}},tr('Sending verification email…')),/*#__PURE__*/React.createElement("div",{className:"muted",style:{fontSize:12.5,marginTop:5}},email.trim())),su==='sent'&&/*#__PURE__*/React.createElement("div",null,/*#__PURE__*/React.createElement("div",{style:{textAlign:'center',marginBottom:6}},/*#__PURE__*/React.createElement("div",{style:{width:60,height:60,borderRadius:20,margin:'6px auto 14px',display:'flex',alignItems:'center',justifyContent:'center',color:'#fff',background:'radial-gradient(120% 120% at 30% 25%,#7bd853,#3f8a3f)',boxShadow:'0 12px 24px -8px rgba(58,140,45,.5)'}},Ic.mail?Ic.mail({width:28,height:28}):Ic.check({width:28,height:28})),/*#__PURE__*/React.createElement("div",{style:{fontSize:18,fontWeight:800,color:'var(--ink)'}},tr('Check your inbox')),/*#__PURE__*/React.createElement("div",{className:"muted",style:{fontSize:12.5,fontWeight:600,marginTop:5,lineHeight:1.5,padding:'0 6px'}},tr('We emailed a 6-digit code to'),/*#__PURE__*/React.createElement("br",null),/*#__PURE__*/React.createElement("span",{style:{color:'var(--ink)',fontWeight:800}},email.trim()))),/*#__PURE__*/React.createElement("div",{className:"fld",style:{marginTop:14}},/*#__PURE__*/React.createElement("label",null,tr('Verification code')),/*#__PURE__*/React.createElement("input",{type:"text",inputMode:"numeric",maxLength:6,value:code,placeholder:"------",onChange:e=>{setCode(e.target.value.replace(/\D/g,'').slice(0,6));setCodeErr(false);},style:{textAlign:'center',fontFamily:'monospace',fontSize:24,fontWeight:700,letterSpacing:'.4em',paddingLeft:'.4em'}}),codeErr&&/*#__PURE__*/React.createElement("div",{style:{fontSize:11.5,fontWeight:700,color:'#b9722c',marginTop:6,textAlign:'center'}},tr('That code is incorrect — try again'))),/*#__PURE__*/React.createElement("button",{className:"btn3d pill",onClick:verifyEmail,disabled:code.length!==6,style:{width:'100%',padding:'15px',fontSize:15.5,fontWeight:700,gap:9,opacity:code.length===6?1:.55}},Ic.check({width:18,height:18})," ",tr('Verify email')),/*#__PURE__*/React.createElement("div",{style:{display:'flex',alignItems:'center',justifyContent:'center',gap:14,marginTop:13}},/*#__PURE__*/React.createElement("button",{onClick:resendCode,style:{background:'none',border:'none',cursor:'pointer',fontFamily:'inherit',fontSize:12.5,fontWeight:700,color:'var(--green-600)'}},resent?tr('Code re-sent ✓'):tr('Resend code')),/*#__PURE__*/React.createElement("span",{style:{width:1,height:13,background:'rgba(120,140,115,.3)'}}),/*#__PURE__*/React.createElement("button",{onClick:()=>setSu('form'),style:{background:'none',border:'none',cursor:'pointer',fontFamily:'inherit',fontSize:12.5,fontWeight:700,color:'var(--muted-2)'}},tr('Wrong email?'))),/*#__PURE__*/React.createElement("div",{style:{display:'flex',alignItems:'center',justifyContent:'center',gap:7,marginTop:18,padding:'9px 12px',borderRadius:12,border:'1.5px dashed rgba(120,140,115,.4)',background:'#f6f8f2'}},Ic.spark({width:13,height:13}),/*#__PURE__*/React.createElement("span",{style:{fontSize:11,fontWeight:600,color:'var(--muted)'}},tr('Demo — your code is')," ",/*#__PURE__*/React.createElement("span",{style:{fontFamily:'monospace',fontWeight:800,color:'var(--ink)',letterSpacing:'.05em'}},genCode)))),su==='done'&&/*#__PURE__*/React.createElement("div",{style:{textAlign:'center',padding:'30px 0 26px'}},/*#__PURE__*/React.createElement("div",{style:{width:58,height:58,borderRadius:'50%',margin:'0 auto 14px',display:'flex',alignItems:'center',justifyContent:'center',color:'#fff',background:'radial-gradient(120% 120% at 30% 25%,#7bd853,#3f8a3f)',boxShadow:'0 10px 22px rgba(58,140,45,.45)'}},Ic.check({width:28,height:28})),/*#__PURE__*/React.createElement("div",{style:{fontWeight:800,fontSize:16.5,color:'var(--ink)'}},tr('Email verified')," \u2713"),/*#__PURE__*/React.createElement("div",{className:"muted",style:{fontSize:13,marginTop:5}},tr('Setting up your account…'))))));}/* Backfill for accounts already signed in before first-login tracking existed:
   seed member-since from their last known login timestamp (best available proxy).
   Brand-new logins record the exact moment in login() above. */if(CFAuth.data)cfEnsureMemberSince(CFAuth.data.ts);/* AUDIT1 §16 — the engine's e-mail sign-up (CFAuthFB.signUp) opens the new session by itself: the
   moment CFAuth carries the address that was signed up there, what was held is written into it.
   (window.cfFlushSignupPrefs is also there for the engine to call after its own login.) */CFAuth.subscribe(()=>{try{const a=CFAuth.get(),p=cfPendingSignup;if(a&&p&&p.viaEngine&&p.email&&String(a.email||'').toLowerCase()===p.email)cfFlushSignupPrefs(true);}catch(e){}});Object.assign(window,{CF_EMAIL_CONSENT_KEY,cfFlushSignupPrefs,cfReadEmailConsent,cfWriteEmailConsent,CFAuth,useAuth,LoginScreen,CFLogoTile,LOGIN_BG,LOGIN_GREEN,LOGIN_HEADER_BG,cfFreshUser,cfMemberSinceYear,cfSetCred,cfCheckCred,cfHasCred,cfNormEmail,cfSocialApi,cfSocialProviders,SocialBlock,CFTermsLine,cfTermsParts,CF_TERMS_LINE,CF_TERMS_URL,CF_PRIVACY_URL});
})();
}catch(e){cfFallo(e)}
try{
(function(){/* ===================================================================
   ONBOARDING — a friendly, 4-step setup for new patients.

   0  Welcome      — what Chronic Friends is
   1  About you    — name + avatar colour      → CFProfile
   2  Your details — weight/height/age/years   → cf-profile (insights)
                     + the health-data consent box, right above «Continue»
                     (CICLO 1.0.8k §3c — the old step 0.5 screen is GONE)
   3  What's inside — quick feature tour
   4  First entry  — pain / energy / mindset   → cf-checkins (today)
   4.5 The evening reminder — presents the one-question-per-screen flow
       and asks for the system notification permission (7 Sep 2026)
   5.5 Health Sync invite (own chrome, when the module is present)
   6  Done         — what happens now, and enter the app (or see the community first)

   NO PRICING IN ONBOARDING (founder, 4 Aug 2026): the old step 5
   "Choose plan" is gone — nobody sees prices before entering the app.
   No cf_plan_v1 record is written here; a fresh account has no record
   and is a normal FREE user (cfIsPremium() in foodscan.jsx treats no
   record as free). Premium is first met in-app: PremiumGateModal →
   FoodScanPaywall, the only writer of cf_plan_v1. Step ids 5.5 / 6
   keep their historical numbers — do not renumber, do not re-add a
   plan step.
   =================================================================== */const{useState:useOb}=React;const OB_TOTAL=4;/* numbered steps (1..4) shown in the progress bar *//* ---- health-data consent (GDPR / revFADP: explicit consent for special-category data) ---- */const CF_CONSENT_KEY='cf_health_consent_v1';const CF_CONSENT_VERSION='2026-07';/* bump when the policy changes → everyone is asked again */function cfHealthConsentOk(){try{const o=JSON.parse(localStorage.getItem(CF_CONSENT_KEY));return!!(o&&o.consented&&o.version===CF_CONSENT_VERSION);}catch(e){return false;}}function cfSaveHealthConsent(){try{localStorage.setItem(CF_CONSENT_KEY,JSON.stringify({consented:true,version:CF_CONSENT_VERSION,ts:Date.now()}));}catch(e){}}/* CICLO 1.0.8k §2 — the first name Apple or Google gave (window.CFSocialAuth.suggestedName(),
   the engine's) is ONLY the starting value of «What should we call you?»: editable, deletable,
   kept nowhere else (the engine forgets it when the welcome ends). No engine or no name → empty,
   as always: a name is never invented. Apple rejects apps that ask again for the name it gave. */function cfObSuggestedName(){try{const a=window.CFSocialAuth,s=a&&typeof a.suggestedName==='function'?a.suggestedName():null;return typeof s==='string'?s.trim().slice(0,40):'';}catch(e){return'';}}function obSaveDetails(d){try{localStorage.setItem('cf-profile',JSON.stringify(d));}catch(e){}}function obSaveFirstEntry(pain,energy,mindset){try{const today=window.CF_TODAY||cfDayKey();const seed=window.SEED||{};let store=null;try{store=JSON.parse(localStorage.getItem('cf-checkins')||'null');}catch(e){}/* demo history belongs to the demo account only — window.SEED is already
       empty for a real account, so a first entry lands in an empty journal */if(!store||!Object.keys(store).length)store={...seed};/* 🔴 TAP20 (16 Sep 2026): the first entry saves the three answers it was
       given and nothing else — a default is not an answer, here either. */const base={};store[today]={...base,...(store[today]||{}),pain,energy,mindset,_checkedIn:true};localStorage.setItem('cf-checkins',JSON.stringify(store));}catch(e){}}/* 26 Dec 2026 — when the evening reminder can REALLY ring on this phone: { time, today }. null when
   it cannot (switched off, no permission, or a browser tab, where it only rings with the page
   open): the last screen then says where to note the day down instead of promising a notification. */function obReminderNow(){try{if(!window.ReactNativeWebView||!window.CFCkRem||!window.cfNotifStatus)return null;const st=CFCkRem.get();if(!st.on||cfNotifStatus()!=='granted'||window.cfNotifWanted&&!cfNotifWanted())return null;const p=String(st.time).split(':'),now=new Date();const at=(Number(p[0])||0)*60+(Number(p[1])||0);return{time:window.cfFmtDoseTime?cfFmtDoseTime(st.time):st.time,today:now.getHours()*60+now.getMinutes()<at};}catch(e){return null;}}/* ---------- small pieces ---------- */function ObScale({value,onChange,lo,hi}){return/*#__PURE__*/React.createElement("div",{style:{display:'flex',gap:4}},Array.from({length:11}).map((_,i)=>{const on=i<=value,t=i/10;const mix=(a,b)=>Math.round(a+(b-a)*t);const fill=`rgb(${mix(lo[0],hi[0])},${mix(lo[1],hi[1])},${mix(lo[2],hi[2])})`;return/*#__PURE__*/React.createElement("button",{key:i,onClick:()=>onChange(i),style:{flex:1,height:32,borderRadius:8,border:'none',cursor:'pointer',fontFamily:'inherit',fontSize:11,fontWeight:700,background:on?fill:'#e8eee1',color:on?t>0.42?'#fff':'#5a4a3a':'var(--muted-2)',boxShadow:on?'inset 0 2px 3px rgba(0,0,0,.12)':'inset 0 1px 2px rgba(90,110,85,.18)',transition:'background .15s ease'}},i);}));}function ObChoice({on,children,onClick,center}){return/*#__PURE__*/React.createElement("button",{onClick:onClick,style:{display:'flex',alignItems:'center',gap:10,width:'100%',textAlign:center?'center':'left',justifyContent:center?'center':'flex-start',padding:'13px 15px',borderRadius:16,border:'none',cursor:'pointer',fontFamily:'inherit',fontSize:13.5,fontWeight:700,color:on?'var(--green-700)':'var(--ink-soft)',background:on?'linear-gradient(180deg,#eaf7e1,#dff0d2)':'#fff',boxShadow:on?'0 6px 14px -6px rgba(58,140,45,.35), inset 0 0 0 1.5px rgba(86,184,63,.45)':'inset 0 0 0 1.5px rgba(120,150,115,.18), 0 4px 10px -6px rgba(30,60,30,.18)',transition:'all .15s ease'}},/*#__PURE__*/React.createElement("span",{style:{width:20,height:20,borderRadius:'50%',flex:'none',display:'flex',alignItems:'center',justifyContent:'center',background:on?'linear-gradient(180deg,#7bd853,#54b035)':'#eef2ea',color:'#fff',boxShadow:on?'0 3px 7px rgba(58,140,45,.4)':'inset 0 0 0 1.5px rgba(120,150,115,.3)'}},on?Ic.check({width:12,height:12}):null),/*#__PURE__*/React.createElement("span",{style:{flex:center?'none':1}},children));}/* ObTourRow drew the rows of the health-data screen (step 0.5) — that screen is gone since
   CICLO 1.0.8k §3c, so nothing mounts it; it stays, like the other retired pieces. *//* AUDIT1 §10 — ObTourRow removed (S17: defined, never used) *//* the feature-tour page component was removed with the step-3 carousel
   (founder, 15 Aug 2026) — step 3 now points at the in-app User manual. *//* ---------- the flow ---------- */function OnboardingFlow(){useT();const[step,setStep]=useOb(0);/* step 1 — the name starts with the engine's suggestion, if any (§2); typing marks it as theirs */const[name,setName]=useOb(cfObSuggestedName);const nameTouched=React.useRef(false);const[color,setColor]=useOb(CF_AVATAR_COLORS[0]);/* step 1 — optional profile photo from the phone (same pipeline as Settings:
     downscaled to 320px/0.82 before it is stored, so localStorage never fills). */const[photo,setPhoto]=useOb(null);const obFileRef=React.useRef(null);const obPickPhoto=e=>{const f=e.target.files&&e.target.files[0];if(!f)return;const apply=dataUrl=>{setPhoto(dataUrl);};if(window.cfDownscaleImage){cfDownscaleImage(f,320,0.82).then(apply).catch(()=>{const r=new FileReader();r.onload=()=>apply(r.result);r.readAsDataURL(f);});}else{const r=new FileReader();r.onload=()=>apply(r.result);r.readAsDataURL(f);}e.target.value='';};/* step 2 — health-data consent (CICLO 1.0.8k §3c; not premarked, ever) */const[consent,setConsent]=useOb(false);/* step 2 */const[weight,setWeight]=useOb('');const[height,setHeight]=useOb('');const[age,setAge]=useOb('');const[ageBlocked,setAgeBlocked]=useOb(false);/* 18+ gate — see agegate.jsx */const[years,setYears]=useOb('');const[country,setCountry]=useOb(()=>{try{return CFProfile.get().country||'';}catch(e){return'';}});/* the picker is the shared searchable bottom-sheet (countryrule.jsx), not a
     native <select>: inside the phone frame the OS dropdown never opened. */const[countrySheet,setCountrySheet]=useOb(false);/* step 4 — first entry */const[pain,setPain]=useOb(2);const[energy,setEnergy]=useOb(6);const[mindset,setMindset]=useOb('Positive');/* the evening reminder offered at step 4.5 — 21:03 comes from
     checkinreminder.jsx, never hard-coded a second time */const OB_CK_TIME=window.CKREM_DEFAULT_TIME||'21:03';const[ckTime,setCkTime]=useOb(OB_CK_TIME);const[ckNoPerm,setCkNoPerm]=useOb(false);/* CICLO 1.0.8b §8: while the phone's dialog is open (the request answered
     'default' inside the app) the screen paints neither the note nor «Continue»
     — only the dimmed button — and decides with the REAL answer. */const[ckWaiting,setCkWaiting]=useOb(false);/* CICLO 1.0.8a (29 Sep 2026): leaving step 4.5 with the permission not
     granted opens ONE soft sheet (CFNotifSkipSheet, notiffix.jsx) — the
     consequence, the one-tap fix, «Continue without notifications». Once:
     the second leave goes straight through. Never blocks the onboarding. */const[ckSkipSheet,setCkSkipSheet]=useOb(false);const ckSkipAsked=React.useRef(false);const firstSaved=React.useRef(false);/* step 4 saved an entry (it can be skipped): the last screen says only what is true */const firstName=(name.trim()||'friend').split(/\s+/)[0];const MINDSETS=['Fighter','Positive','Balanced','Negative','Depressed'];/* step 3 is no longer a feature carousel: it tells the user the whole app is
     explained in Settings › User manual (founder, 15 Aug 2026). *//* an earlier consent of this policy version (the key travels to the cloud) → no box */const consentDone=cfHealthConsentOk();const canNext={0:true,1:name.trim().length>0,2:consent||consentDone,3:true,4:true}[step];function next(){if(!canNext)return;/* §2 — an engine that answered late: the suggestion still arrives before step 1 is painted */if(step===0&&!nameTouched.current&&!name.trim()){const s=cfObSuggestedName();if(s)setName(s);}if(step===1){try{CFProfile.update({name:name.trim(),avatarColor:color,avatarPhoto:photo||null});}catch(e){}}/* 18+ age gate — block progression (and saving) when an under-18 age was
       entered; "I understand" returns to the age field. Nothing is stored. */if(step===2&&window.cfIsUnder18&&cfIsUnder18(age)){setAgeBlocked(true);return;}if(step===2){/* 🔴 CICLO 1.0.8k §3c — explicit consent for health data (GDPR art. 9.2.a) BEFORE this
         step stores anything: the age gate above, then the consent, then the details. canNext
         already asks for the ticked box; a consent already given is never written again. */if(!cfHealthConsentOk()){if(!consent)return;cfSaveHealthConsent();}/* 🔴 skipped fields stay EMPTY. A weight/height/age we were never given
         must never be invented — it ends up in the report a doctor reads. */obSaveDetails({weight:Number(weight)||null,height:Number(height)||null,age:Number(age)||null,crohnYears:Number(years)||null});try{if(country)CFProfile.update({country});}catch(e){}}/* [Symptom Modules] inserted step — "The conditions you live with" (§8.1).
       Existing steps and numbering stay untouched; this renders its own chrome. */if(step===2&&window.CFOnboardingConditions){setStep(2.5);return;}/* the evening reminder, presented right after their first entry — the
       moment they have just seen what filling it in by hand costs */if(step===4){obSaveFirstEntry(pain,energy,mindset);firstSaved.current=true;setStep(4.5);return;}setStep(step+1);}function back(){setStep(step-1);}/* No plan step: after the save-time tip (or a skip) the flow goes straight
     to the Health Sync invite, then done. Nothing is written to cf_plan_v1 —
     a brand-new account has no record and is a normal FREE user. */function toHealthSyncOrDone(){/* [Health Sync] inserted step — the health-data invite (own chrome), then done */if(window.CFHealthSyncOnboarding){setStep(5.5);return;}setStep(6);}function finish(){CFAuth.setOnboarded(true);}/* numbered step (1..4) for the progress header */const num=Math.min(step,OB_TOTAL);/* ---------- welcome ---------- */if(step===0)return/*#__PURE__*/React.createElement("div",{className:"screen-scroll",style:{background:LOGIN_BG,display:'flex',flexDirection:'column'}},/*#__PURE__*/React.createElement("div",{style:{flex:1,display:'flex',flexDirection:'column',alignItems:'center',justifyContent:'center',gap:14,padding:'40px 30px 20px',textAlign:'center'}},/*#__PURE__*/React.createElement("div",{style:{marginTop:6}},/*#__PURE__*/React.createElement("div",{style:{fontSize:14,fontWeight:700,color:'rgba(214,245,205,.8)'}},tr('Welcome to')),/*#__PURE__*/React.createElement("div",{style:{fontSize:28,fontWeight:800,color:'#fff',letterSpacing:'-.02em',lineHeight:1.15}},"Chronic Friends"))),/*#__PURE__*/React.createElement("div",{style:{padding:'10px 24px 116px',display:'flex',flexDirection:'column',gap:11}},/*#__PURE__*/React.createElement("button",{className:"btn3d pill",onClick:next,style:{width:'100%',padding:'16px',fontSize:16,fontWeight:700}},tr("Let's get to know you"))));/* ---------- done ----------
     26 Dec 2026 — the last screen also says WHAT HAPPENS NOW. Until today it ended in «you're all
     set» and the next thing a new person saw was a Home that said the day was already done, so
     nothing told them why to come back tomorrow. Three lines, true for this person at this minute:
     the first entry is saved (or the journal is ready, if they skipped it) · when we ask about the
     day, or where to note it down if no notification can ring · from how many days there is a report
     for the doctor (checkin.jsx › PDF_RANGES starts at 3 days, free). Under the button, the
     community for whoever comes for company: app.jsx reads CF_FIRST_TAB once and opens there. */if(step===6){const rem=obReminderNow();const now=[[Ic.check,firstSaved.current?tr('Your first entry is saved'):tr('Your journal is ready')],rem?[Ic.bellRing,trf(rem.today?'Today at {time} we ask about your day: under a minute.':'Tomorrow at {time} we ask about your day: under a minute.',{time:rem.time})]:[Ic.edit,trf('Tomorrow, tap \u201c{button}\u201d and note down how your day went.',{button:tr('Check-In')})],[Ic.doc,tr('With 3 days noted down, you can already take a PDF report to your doctor.')]];return/*#__PURE__*/React.createElement("div",{className:"screen-scroll",style:{background:LOGIN_BG,display:'flex',flexDirection:'column'}},/*#__PURE__*/React.createElement("div",{style:{flex:'1 0 auto',display:'flex',flexDirection:'column',alignItems:'center',justifyContent:'center',gap:9,padding:'calc(clamp(8px, 2vh, 16px) + var(--cf-sat, env(safe-area-inset-top, 0px))) 22px 8px',textAlign:'center'}},/*#__PURE__*/React.createElement("div",{style:{width:'clamp(40px, 7vh, 52px)',height:'clamp(40px, 7vh, 52px)',flex:'none',borderRadius:'50%',display:'flex',alignItems:'center',justifyContent:'center',color:'#fff',background:'radial-gradient(120% 120% at 30% 25%,#7bd853,#3f8a3f)',boxShadow:'0 12px 26px rgba(10,40,10,.5), inset 0 2px 2px rgba(255,255,255,.4)'}},Ic.check({width:24,height:24})),/*#__PURE__*/React.createElement("div",{style:{fontSize:22.5,fontWeight:800,color:'#fff',letterSpacing:'-.02em',lineHeight:1.22}},trf("{name}, you're all set!",{name:firstName})," \uD83C\uDF3F"),/*#__PURE__*/React.createElement("div",{style:{fontSize:13,fontWeight:600,color:'rgba(255,255,255,.96)',lineHeight:1.42,maxWidth:270,textWrap:'balance'}},tr('Your journal is live — your good days start here.')),/*#__PURE__*/React.createElement("div",{className:"ob-now",style:{width:'100%',maxWidth:340,marginTop:5,padding:'12px 14px 14px',borderRadius:20,textAlign:'start',background:'rgba(2,48,22,.34)',boxShadow:'inset 0 0 0 1px rgba(255,255,255,.16)'}},/*#__PURE__*/React.createElement("div",{style:{fontSize:14.5,fontWeight:800,color:'#fff',lineHeight:1.3,marginBottom:9}},tr('What happens now')),/*#__PURE__*/React.createElement("div",{style:{display:'flex',flexDirection:'column',gap:9}},now.map(([ic,line],i)=>/*#__PURE__*/React.createElement("div",{key:i,style:{display:'flex',alignItems:'flex-start',gap:10}},/*#__PURE__*/React.createElement("span",{style:{width:26,height:26,flex:'none',borderRadius:9,display:'flex',alignItems:'center',justifyContent:'center',color:'#fff',background:'rgba(255,255,255,.18)'}},ic({width:15,height:15})),/*#__PURE__*/React.createElement("span",{style:{flex:1,minWidth:0,paddingTop:4,fontSize:13,fontWeight:600,color:'#f4fbef',lineHeight:1.4,textWrap:'pretty'}},line)))))),/*#__PURE__*/React.createElement("div",{style:{padding:'6px 22px calc(10px + var(--cf-sab, env(safe-area-inset-bottom, 0px)))',display:'flex',flexDirection:'column',gap:2}},/*#__PURE__*/React.createElement("button",{className:"btn3d pill",onClick:finish,style:{width:'100%',padding:'14px 10px',fontSize:15.5,fontWeight:700,lineHeight:1.3,gap:7}},Ic.arrowR({width:19,height:19})," ",tr('Enter Chronic Friends')),/*#__PURE__*/React.createElement("button",{onClick:()=>{window.CF_FIRST_TAB='community';finish();},style:{minHeight:44,background:'none',border:'none',cursor:'pointer',fontFamily:'inherit',fontSize:13.5,fontWeight:700,lineHeight:1.3,color:'#eef8e8'}},tr('See the community first'))));}/* ---------- the health-data consent (step 0.5) is GONE — CICLO 1.0.8k §3c ----------
     The founder (20 Oct, with the mockup) wanted no whole screen for it: it is a box on step 2
     «Your details», right above «Continue», before anything of that step is stored. Same
     key (cf_health_consent_v1), same format, same CF_CONSENT_VERSION: nobody is asked twice. *//* ---------- THE EVENING REMINDER (step 4.5, own chrome) ----------
     The founder, 7 Sep 2026. Where the blue «routine copy» screen used to be
     — the very moment after they have just filled the
     journal by hand and know what it costs — the app presents the way
     they will actually use every night, and ASKS FOR THE SYSTEM
     PERMISSION here.
     🔴 That permission is not a nicety: on iOS and on Android 13+ the OS
     shows NOT ONE notification until the person taps its own dialog. The
     reminder is on by default (checkinreminder.jsx), so without this
     screen the switch would sit there green while the phone stayed
     silent for ever — the worst of all outcomes. If they refuse, we say
     so to their face (CkNoPermNote), the switch stays honestly off, and
     the onboarding continues: nothing here can block it. Always
     skippable, like every other step. */if(step===4.5){const unreachable=()=>{try{return!!(window.cfNotifUnreachable&&window.cfNotifStatus&&cfNotifUnreachable(cfNotifStatus()));}catch(e){return false;}};const leave=()=>{if(!ckSkipAsked.current&&window.CFNotifSkipSheet&&unreachable()){ckSkipAsked.current=true;setCkSkipSheet(true);return;}setCkSkipSheet(false);toHealthSyncOrDone();};return/*#__PURE__*/React.createElement("div",{className:"screen-scroll",style:{background:LOGIN_BG,display:'flex',flexDirection:'column'}},/*#__PURE__*/React.createElement("div",{style:{display:'flex',flexDirection:'column',alignItems:'center',gap:8,padding:'44px 26px 18px',textAlign:'center'}},/*#__PURE__*/React.createElement("div",{style:{width:52,height:52,borderRadius:18,display:'flex',alignItems:'center',justifyContent:'center',color:'#fff',background:'radial-gradient(120% 120% at 30% 25%,#7bd853,#3f8a3f)',boxShadow:'0 10px 22px -8px rgba(20,70,20,.6), inset 0 2px 2px rgba(255,255,255,.35)'}},Ic.bellRing({width:26,height:26})),/*#__PURE__*/React.createElement("div",{style:{fontSize:22,fontWeight:800,color:'#fff',letterSpacing:'-.02em',marginTop:4,lineHeight:1.2,maxWidth:300}},tr('We ask about your day, every night')),/*#__PURE__*/React.createElement("div",{style:{fontSize:12.5,fontWeight:600,color:'rgba(214,245,205,.85)',textWrap:'pretty'}},tr('One question at a time, one tap each — under a minute.'))),/*#__PURE__*/React.createElement("div",{style:{flex:'1 0 auto',background:'var(--card)',borderRadius:'30px 30px 0 0',padding:'22px 22px 28px',boxShadow:'0 -16px 34px -18px rgba(8,30,8,.65)',display:'flex',flexDirection:'column',gap:13}},/*#__PURE__*/React.createElement("div",{style:{display:'flex',alignItems:'center',justifyContent:'space-between',gap:12,background:'var(--white)',borderRadius:16,padding:'13px 15px',boxShadow:'inset 0 0 0 1.5px rgba(120,150,110,.2)'}},/*#__PURE__*/React.createElement("div",{style:{display:'flex',alignItems:'center',gap:10,minWidth:0}},/*#__PURE__*/React.createElement("span",{style:{display:'flex',color:'var(--green-600)',flex:'none'}},Ic.clock({width:19,height:19})),/*#__PURE__*/React.createElement("span",{style:{fontWeight:800,fontSize:14}},tr('Remind me at'))),/*#__PURE__*/React.createElement("input",{type:"time",value:ckTime,onChange:e=>setCkTime(e.target.value||OB_CK_TIME),style:{border:'none',outline:'none',fontFamily:'inherit',fontSize:15,fontWeight:800,color:'var(--green-700)',background:'var(--mint-50)',borderRadius:12,padding:'8px 10px'}})),/*#__PURE__*/React.createElement("div",{className:"muted",style:{fontSize:12.5,fontWeight:600,lineHeight:1.55,textWrap:'pretty'}},tr('If you take medication, a few minutes after your last dose works well.')),/*#__PURE__*/React.createElement("button",{className:"btn3d pill",disabled:ckWaiting,onClick:()=>{if(ckWaiting)return;setCkWaiting(true);setCkNoPerm(false);ckEnableWithPermission(ckTime).then(ok=>{setCkWaiting(false);setCkNoPerm(!ok);if(ok)toHealthSyncOrDone();});},style:{width:'100%',padding:'15px',fontSize:15.5,fontWeight:700,gap:9,opacity:ckWaiting?.55:1}},Ic.bellRing({width:18,height:18})," ",tr('Yes, remind me')),ckNoPerm&&!ckWaiting&&/*#__PURE__*/React.createElement(React.Fragment,null,/*#__PURE__*/React.createElement(CkNoPermNote,{time:ckTime}),/*#__PURE__*/React.createElement("button",{className:"btn3d soft pill",onClick:leave,style:{width:'100%',padding:'14px',fontSize:15,fontWeight:700,color:'var(--green-700)'}},tr('Continue'))),/*#__PURE__*/React.createElement("div",{className:"muted",style:{fontSize:12,fontWeight:600,lineHeight:1.55,textAlign:'center',textWrap:'pretty'}},tr('You can turn it off whenever you like — in Settings, or at the top of your Journal.')),/*#__PURE__*/React.createElement("div",{style:{textAlign:'center',fontSize:13.5,fontWeight:700,color:'var(--ink)',lineHeight:1.55,padding:'2px 6px',textWrap:'pretty'}},/*#__PURE__*/React.createElement("span",{style:{color:'var(--green-700)',fontWeight:800}},"Building good days")," \u2014 ",tr("that's what Chronic Friends is about.")," \uD83C\uDF3F"),/*#__PURE__*/React.createElement("div",{style:{marginTop:'auto',paddingTop:6,display:'flex',justifyContent:'center'}},/*#__PURE__*/React.createElement("button",{onClick:leave,style:{background:'none',border:'none',cursor:'pointer',fontFamily:'inherit',fontSize:12.5,fontWeight:700,color:'var(--muted-2)',padding:'4px 10px'}},tr('Skip for now')))),window.CFNotifSkipSheet&&/*#__PURE__*/React.createElement(CFNotifSkipSheet,{open:ckSkipSheet,time:ckTime,onContinue:()=>{setCkSkipSheet(false);toHealthSyncOrDone();}}));}/* [Symptom Modules] inserted condition-selection step (own chrome).
     Step 2.7 («Do you take medication?» → NO → an invitation to switch the
     daily reminder on) is GONE since 7 Sep 2026: the reminder is on by
     default for everybody, and step 4.5 both presents it and asks for the
     system permission. Two screens asking for the same thing is exactly
     what the founder did not want. */if(step===2.5&&window.CFOnboardingConditions)return/*#__PURE__*/React.createElement(CFOnboardingConditions,{onBack:()=>setStep(2),onDone:()=>setStep(3)});/* [Health Sync] inserted health-data step (own chrome) — after the plan, before done */if(step===5.5&&window.CFHealthSyncOnboarding)return/*#__PURE__*/React.createElement(CFHealthSyncOnboarding,{onDone:()=>setStep(6)});/* ---------- numbered steps 1..4 ---------- */return/*#__PURE__*/React.createElement("div",{className:"screen-scroll",style:{background:'var(--card)',display:'flex',flexDirection:'column'}},/*#__PURE__*/React.createElement("div",{style:{padding:'56px 20px 14px',background:LOGIN_BG,borderRadius:'0 0 26px 26px',boxShadow:'0 12px 26px -16px rgba(8,30,8,.6)'}},/*#__PURE__*/React.createElement("div",{style:{display:'flex',alignItems:'center',gap:12}},/*#__PURE__*/React.createElement("button",{onClick:back,"aria-label":tr('Previous step'),style:{width:36,height:36,borderRadius:'50%',border:'none',cursor:'pointer',flex:'none',background:'rgba(255,255,255,.16)',color:'#eafde3',display:'flex',alignItems:'center',justifyContent:'center'}},Ic.back({width:18,height:18})),/*#__PURE__*/React.createElement("div",{style:{flex:1}},/*#__PURE__*/React.createElement("div",{style:{fontSize:11,fontWeight:800,letterSpacing:'.12em',textTransform:'uppercase',color:'rgba(214,245,205,.85)'}},trf('Step {a} of {b}',{a:num,b:OB_TOTAL})),/*#__PURE__*/React.createElement("div",{style:{display:'flex',gap:5,marginTop:7}},Array.from({length:OB_TOTAL}).map((_,i)=>/*#__PURE__*/React.createElement("span",{key:i,style:{flex:1,height:5,borderRadius:4,background:i<num?'linear-gradient(90deg,#9fe07a,#74d64c)':'rgba(255,255,255,.22)',transition:'background .25s ease'}})))),/*#__PURE__*/React.createElement(CFLogoTile,{size:36}))),/*#__PURE__*/React.createElement("div",{style:{flex:1,padding:'20px 20px 10px'}},step===1&&/*#__PURE__*/React.createElement("div",null,/*#__PURE__*/React.createElement("div",{className:"h-screen",style:{fontSize:22}},tr('First, about you')," \uD83D\uDC4B"),/*#__PURE__*/React.createElement("div",{className:"muted",style:{fontSize:13,fontWeight:600,margin:'4px 0 18px'}},tr('What should we call you?')),/*#__PURE__*/React.createElement("div",{className:"card-solid",style:{padding:'18px 17px'}},/*#__PURE__*/React.createElement("div",{style:{display:'flex',alignItems:'center',gap:14,marginBottom:16}},/*#__PURE__*/React.createElement("div",{style:{width:54,height:54,borderRadius:'50%',flex:'none',display:'flex',alignItems:'center',justifyContent:'center',fontSize:20,fontWeight:800,color:'#fff',background:photo?`#fff url(${photo}) center / cover no-repeat`:`radial-gradient(120% 120% at 32% 26%, ${color}, ${color})`,boxShadow:'0 8px 18px -6px rgba(30,60,30,.45), inset 0 2px 2px rgba(255,255,255,.35)'}},photo?'':(name.trim()||'CF').slice(0,1).toUpperCase()),/*#__PURE__*/React.createElement("div",{className:"fld",style:{flex:1,marginBottom:0}},/*#__PURE__*/React.createElement("label",null,tr('Your name')),/*#__PURE__*/React.createElement("input",{type:"text",value:name,autoFocus:true,maxLength:40,placeholder:tr('Your name'),onChange:e=>{nameTouched.current=true;setName(e.target.value);}}))),/*#__PURE__*/React.createElement("div",{style:{display:'flex',flexWrap:'wrap',gap:10,marginBottom:16}},/*#__PURE__*/React.createElement("button",{className:"btn3d pill",onClick:()=>obFileRef.current&&obFileRef.current.click(),style:{padding:'10px 16px',fontSize:13,fontWeight:700,gap:7}},Ic.cam?Ic.cam({width:16,height:16}):null," ",tr('Upload a photo')),photo&&/*#__PURE__*/React.createElement("button",{className:"btn3d soft pill",onClick:()=>setPhoto(null),style:{padding:'10px 16px',fontSize:13,fontWeight:700,gap:7,color:'var(--green-700)'}},tr('Remove photo'))),/*#__PURE__*/React.createElement("input",{ref:obFileRef,type:"file",accept:"image/*",onChange:obPickPhoto,style:{display:'none'}}),/*#__PURE__*/React.createElement("div",{className:"eyebrow",style:{marginBottom:10}},tr('Choose a colour')),/*#__PURE__*/React.createElement("div",{style:{display:'flex',flexWrap:'wrap',gap:11}},CF_AVATAR_COLORS.map((c,ci)=>/*#__PURE__*/React.createElement("button",{key:c,onClick:()=>{setColor(c);setPhoto(null);},"aria-label":trf('Colour {n} of {total}',{n:ci+1,total:CF_AVATAR_COLORS.length}),style:{width:38,height:38,borderRadius:'50%',border:'none',cursor:'pointer',background:c,boxShadow:color===c&&!photo?'0 0 0 3px #fff, 0 0 0 6px '+c:'inset 0 -3px 6px rgba(0,0,0,.18)',transition:'box-shadow .15s ease'}}))))),step===2&&/*#__PURE__*/React.createElement("div",null,/*#__PURE__*/React.createElement("div",{className:"h-screen",style:{fontSize:22}},tr('Your details')),/*#__PURE__*/React.createElement("div",{className:"muted",style:{fontSize:13,fontWeight:600,margin:'4px 0 18px'}},tr('These personalise your insights and reports. Your age and your years with the condition can also appear on your profile later, but only if you switch that on yourself in Settings.')),/*#__PURE__*/React.createElement("div",{className:"card-solid",style:{padding:'18px 17px'}},/*#__PURE__*/React.createElement("div",{style:{display:'grid',gridTemplateColumns:'1fr 1fr',gap:13}},[[tr('Weight'),'kg',weight,setWeight,'68'],[tr('Height'),'cm',height,setHeight,'175'],[tr('Age'),tr('years'),age,setAge,'29'],[tr('Years with chronic illness'),tr('years'),years,setYears,'6']].map(([lab,unit,val,set,ph],i)=>/*#__PURE__*/React.createElement("div",{className:"fld",key:i,style:{marginBottom:0}},/*#__PURE__*/React.createElement("label",null,lab," ",/*#__PURE__*/React.createElement("span",{style:{color:'var(--muted-2)',fontWeight:600}},"(",unit,")")),/*#__PURE__*/React.createElement("input",{type:"number",inputMode:"numeric",value:val,placeholder:ph,onChange:e=>set(e.target.value)}))))),/*#__PURE__*/React.createElement("div",{className:"card-solid",style:{padding:'18px 17px',marginTop:14}},/*#__PURE__*/React.createElement("div",{className:"fld",style:{marginBottom:0}},/*#__PURE__*/React.createElement("label",null,tr('Care country')),/*#__PURE__*/React.createElement("button",{type:"button",onClick:()=>setCountrySheet(true),"aria-label":tr('Care country'),style:{width:'100%',display:'flex',alignItems:'center',gap:10,cursor:'pointer',border:'none',outline:'none',textAlign:'start',fontFamily:'inherit',fontSize:15,fontWeight:600,color:country?'var(--ink)':'var(--muted-2)',background:'#fff',borderRadius:15,padding:'13px 14px',boxShadow:'inset 0 2px 5px rgba(60,80,55,.12), inset 0 0 0 1px rgba(120,150,115,.14)'}},/*#__PURE__*/React.createElement("span",{style:{fontSize:18,flex:'none'}},country?window.cfFlagForCountry?cfFlagForCountry(country):'\uD83C\uDF0D':'\uD83C\uDF0D'),/*#__PURE__*/React.createElement("span",{style:{flex:1,minWidth:0,overflow:'hidden',textOverflow:'ellipsis',whiteSpace:'nowrap'}},country?tr(country):tr('Select your country')),/*#__PURE__*/React.createElement("span",{style:{flex:'none',display:'flex',color:'var(--muted-2)'}},Ic.chevR?Ic.chevR({width:16,height:16,style:{transform:'rotate(90deg)'}}):null))),/*#__PURE__*/React.createElement("div",{style:{display:'flex',alignItems:'flex-start',gap:8,marginTop:12}},/*#__PURE__*/React.createElement("span",{style:{display:'flex',flex:'none',marginTop:1,color:'var(--green-600)'}},Ic.shield({width:15,height:15})),/*#__PURE__*/React.createElement("span",{className:"muted",style:{fontSize:11.5,fontWeight:600,lineHeight:1.45,textWrap:'pretty'}},tr('It is used to show the emergency number and the support lines for your country, and it is one of the four things you can choose to show on your profile. You can change it anytime in Settings.')))),window.CountrySheet&&/*#__PURE__*/React.createElement(CountrySheet,{open:countrySheet,current:country,onClose:()=>setCountrySheet(false),onPick:c=>setCountry(c)}),!consentDone&&/*#__PURE__*/React.createElement("div",{className:"ob-consent",style:{display:'flex',flexDirection:'column',gap:12,marginTop:18}},/*#__PURE__*/React.createElement("div",{style:{display:'flex',alignItems:'flex-start',gap:8,padding:'0 4px'}},/*#__PURE__*/React.createElement("span",{style:{display:'flex',flex:'none',marginTop:1,color:'var(--green-600)'}},Ic.shield({width:15,height:15})),/*#__PURE__*/React.createElement("span",{className:"muted",style:{fontSize:11.5,fontWeight:600,lineHeight:1.45,textWrap:'pretty'}},tr('We only store what you write down, only you can see it, and you can delete it whenever you want from Settings.'))),/*#__PURE__*/React.createElement("div",{style:{display:'flex',alignItems:'center',justifyContent:'center',gap:14}},/*#__PURE__*/React.createElement("a",{href:"https://chronicfriends.org/privacy",target:"_blank",rel:"noopener",style:{fontSize:12,fontWeight:800,color:'var(--green-600)'}},tr('Privacy Policy')),/*#__PURE__*/React.createElement("span",{style:{width:3,height:3,borderRadius:'50%',background:'var(--muted-2)'}}),/*#__PURE__*/React.createElement("a",{href:"https://chronicfriends.org/terms",target:"_blank",rel:"noopener",style:{fontSize:12,fontWeight:800,color:'var(--green-600)'}},tr('Terms'))),/*#__PURE__*/React.createElement(ObChoice,{on:consent,onClick:()=>setConsent(!consent)},tr('Yes, store my health data so the app can work')))),step===3&&/*#__PURE__*/React.createElement("div",null,/*#__PURE__*/React.createElement("div",{style:{textAlign:'center',marginBottom:4}},/*#__PURE__*/React.createElement("div",{className:"h-screen",style:{fontSize:22}},tr("What's inside")," \uD83C\uDF3F"),/*#__PURE__*/React.createElement("div",{className:"muted",style:{fontSize:13,fontWeight:600,margin:'4px 0 18px'}},tr('Every part of the app, explained'))),/*#__PURE__*/React.createElement("div",{style:{display:'flex',flexDirection:'column',alignItems:'center',textAlign:'center',paddingTop:2}},/*#__PURE__*/React.createElement("div",{style:{width:86,height:86,borderRadius:28,display:'flex',alignItems:'center',justifyContent:'center',color:'#fff',background:'radial-gradient(120% 120% at 30% 25%, #4fd0c4, #1fa596)',boxShadow:'0 18px 36px -14px rgba(30,60,30,.5), inset 0 2px 2px rgba(255,255,255,.4), inset 0 -5px 9px rgba(0,0,0,.18)'}},Ic.book({width:40,height:40})),/*#__PURE__*/React.createElement("div",{style:{fontSize:20,fontWeight:800,color:'var(--ink)',letterSpacing:'-.01em',marginTop:16,lineHeight:1.25}},tr('User manual')),/*#__PURE__*/React.createElement("div",{className:"muted",style:{fontSize:13,fontWeight:600,lineHeight:1.55,margin:'8px 0 16px',maxWidth:300}},tr('In Settings you have a user manual that explains the whole app in detail, screen by screen, with pictures.')),/*#__PURE__*/React.createElement("div",{className:"card-solid",style:{display:'flex',alignItems:'center',justifyContent:'center',gap:8,padding:'13px 16px',width:'100%'}},/*#__PURE__*/React.createElement("span",{style:{fontSize:13.5,fontWeight:800,color:'var(--ink-soft)'}},tr('Settings')),/*#__PURE__*/React.createElement("span",{style:{display:'flex',color:'var(--muted-2)'}},Ic.chevR?Ic.chevR({width:15,height:15,style:{transform:window.I18n&&I18n.isRTL&&I18n.isRTL()?'scaleX(-1)':'none'}}):null),/*#__PURE__*/React.createElement("span",{style:{fontSize:13.5,fontWeight:800,color:'var(--green-600)'}},tr('User manual'))),/*#__PURE__*/React.createElement("div",{className:"muted",style:{fontSize:12,fontWeight:600,lineHeight:1.5,marginTop:12,maxWidth:280}},tr('Nothing to learn by heart now — it waits there for whenever you need it.')))),step===4&&/*#__PURE__*/React.createElement("div",null,/*#__PURE__*/React.createElement("div",{className:"h-screen",style:{fontSize:22}},tr('Your first journal entry')," \u2728"),/*#__PURE__*/React.createElement("div",{className:"muted",style:{fontSize:13,fontWeight:600,margin:'4px 0 16px'}},tr('How do you feel right now?')),/*#__PURE__*/React.createElement("div",{className:"card-solid",style:{padding:'18px 17px',display:'flex',flexDirection:'column',gap:18}},/*#__PURE__*/React.createElement("div",null,/*#__PURE__*/React.createElement("div",{style:{display:'flex',alignItems:'center',justifyContent:'space-between',marginBottom:9}},/*#__PURE__*/React.createElement("span",{style:{display:'flex',alignItems:'center',gap:7,fontWeight:700,fontSize:13.5}},/*#__PURE__*/React.createElement("span",{style:{color:'#d6584a',display:'flex'}},Ic.flame({width:16,height:16})),tr('Pain Level')),/*#__PURE__*/React.createElement("span",{style:{fontWeight:800,fontSize:15,color:'#c0392b'}},pain)),/*#__PURE__*/React.createElement(ObScale,{value:pain,onChange:setPain,lo:[246,202,191],hi:[168,54,44]})),/*#__PURE__*/React.createElement("div",null,/*#__PURE__*/React.createElement("div",{style:{display:'flex',alignItems:'center',justifyContent:'space-between',marginBottom:9}},/*#__PURE__*/React.createElement("span",{style:{display:'flex',alignItems:'center',gap:7,fontWeight:700,fontSize:13.5}},/*#__PURE__*/React.createElement("span",{style:{color:'#2f7a35',display:'flex'}},Ic.bolt({width:16,height:16})),tr('Energy Level')),/*#__PURE__*/React.createElement("span",{style:{fontWeight:800,fontSize:15,color:'#2f7a35'}},energy)),/*#__PURE__*/React.createElement(ObScale,{value:energy,onChange:setEnergy,lo:[205,234,178],hi:[47,122,53]})),/*#__PURE__*/React.createElement("div",null,/*#__PURE__*/React.createElement("div",{style:{fontWeight:700,fontSize:13.5,marginBottom:9,display:'flex',alignItems:'center',gap:7}},/*#__PURE__*/React.createElement("span",{style:{color:'#8466d6',display:'flex'}},Ic.mind({width:16,height:16})),tr('Your mindset?')),/*#__PURE__*/React.createElement("div",{style:{display:'flex',flexWrap:'wrap',gap:8}},MINDSETS.map(m=>/*#__PURE__*/React.createElement("button",{key:m,onClick:()=>setMindset(m),className:'tchip'+(mindset===m?' on':''),style:{cursor:'pointer',border:'none',fontFamily:'inherit'}},mindset===m?Ic.check({width:12,height:12}):null,tx(m)))))),/*#__PURE__*/React.createElement("div",{style:{display:'flex',alignItems:'center',justifyContent:'center',gap:7,marginTop:14,fontSize:11.5,fontWeight:600,color:'var(--muted-2)'}},Ic.check({width:13,height:13})," ",tr('saved automatically')))),/*#__PURE__*/React.createElement("div",{style:{padding:'12px 20px 56px',display:'flex',flexDirection:'column',gap:9}},/*#__PURE__*/React.createElement("button",{className:"btn3d pill",onClick:next,disabled:!canNext,style:{width:'100%',padding:'15px',fontSize:15.5,fontWeight:700,gap:9,opacity:canNext?1:.55}},step===4?/*#__PURE__*/React.createElement(React.Fragment,null,Ic.check({width:18,height:18})," ",tr('Save my first entry')):/*#__PURE__*/React.createElement(React.Fragment,null,tr('Continue')," ",Ic.arrowR({width:18,height:18}))),(step===3||step===4)&&/*#__PURE__*/React.createElement("button",{onClick:toHealthSyncOrDone,style:{background:'none',border:'none',cursor:'pointer',fontFamily:'inherit',fontSize:12.5,fontWeight:700,color:'var(--muted-2)'}},tr('Skip for now'))),ageBlocked&&window.AgeGate18&&/*#__PURE__*/React.createElement(AgeGate18,{onUnderstand:()=>setAgeBlocked(false)}));}Object.assign(window,{OnboardingFlow,cfHealthConsentOk,cfSaveHealthConsent});
})();
}catch(e){cfFallo(e)}
try{
(function(){/* ===================================================================
   CONSULTATIONS — the doctor's clinical record of past video visits.

   WHAT THIS ADDS (doctor space only):
   • CFConsults — a per-account store of completed consultations. Each
     record keeps the patient, the call length, the patient's uploaded
     Chronic Friends health export (the "PDF the patient sent during the
     call"), and a consultation report built from the visit and that
     export.
   • The report + the patient export are rendered as on-screen PDF
     documents inside a real PDF-viewer overlay (ConsultPdfViewer) the
     doctor can open, read and "download" any time.
   • DoctorHistoryScreen — a 4th doctor tab listing every past visit,
     newest first, each opening its record (summary + both PDFs).
   • The video-call ended screen (doctor) generates this report on the
     spot and shows a "report ready" window — see videocall.jsx, which
     calls cfSaveConsult() + opens ConsultPdfViewer.

   VISUAL SYSTEM: same patient-app vocabulary — forest section header,
   glass/solid cards, green neumorphic buttons. The PDF documents use a
   clean clinical paper look (white page, hairline rules, tabular labs)
   so they read like a genuine medical report when projected.
   =================================================================== */const{useState:useCo,useEffect:useCoE,useRef:useCoR}=React;const CF_CONSULTS_KEY='cf_consults_v1';/* ---- patient pool (shared shape with doctor.jsx upcoming calls) ---- */const CO_POOL={'pt-emma-r':{name:'Emma Reyes',reason:'Flare follow-up',dxYear:2019,age:31,sex:'F'},'pt-liam-o':{name:'Liam O\u2019Connor',reason:'New symptoms review',dxYear:2023,age:27,sex:'M'},'pt-sofia-m':{name:'Sofia Marchetti',reason:'Medication check-in',dxYear:2016,age:38,sex:'F'},'pt-noah-a':{name:'Noah Andersen',reason:'Diet & nutrition',dxYear:2021,age:24,sex:'M'},'pt-yuki-t':{name:'Yuki Tanaka',reason:'Results discussion',dxYear:2018,age:34,sex:'F'}};const coHash=s=>{let h=2166136261;for(let i=0;i<(s||'').length;i++){h^=s.charCodeAt(i);h=Math.imul(h,16777619);}return h>>>0;};/* CHAT2 — no fabricated faces anywhere. A person is drawn from their own
   public avatar when they have one, and from their initials when they don't. */const coPhoto=()=>'';function CoAvatar({name,uid,photo,size=46,border='2px solid rgba(255,255,255,.9)'}){const pub=uid&&window.cfPublicAvatarInfo?cfPublicAvatarInfo(uid):null;const src=photo||pub&&pub.photo||'';const base={width:size,height:size,borderRadius:'50%',flex:'none',border,boxShadow:'0 3px 8px -3px rgba(20,50,25,.45)'};if(src)return/*#__PURE__*/React.createElement("div",{style:{...base,backgroundImage:`url(${src})`,backgroundSize:'cover',backgroundPosition:'center top'},"aria-label":trf('{name} profile photo',{name:name||''})});return/*#__PURE__*/React.createElement("div",{style:{...base,display:'flex',alignItems:'center',justifyContent:'center',color:'#fff',fontWeight:800,letterSpacing:'.02em',fontSize:Math.round(size*0.36),background:pub&&pub.color||'#7fae6a'},"aria-label":trf('{name} profile photo',{name:name||''})},coInitials(name));}const coLocale=()=>{try{return window.cfLocale?cfLocale():'en-US';}catch(e){return'en-US';}};const coInitials=name=>(name||'?').trim().split(/\s+/).map(p=>p[0]).slice(0,2).join('').toUpperCase();/* ---- what a consultation may show -------------------------------------
   🔴 A consultation shows ONLY what the patient actually shared. Nothing is
   generated here: no invented labs, no invented diary, no invented narrative.
   A record carries the facts of the visit (who, when, how long, why) and —
   when the patient really shared their report during the call — the descriptor
   of THAT report plus the account it belongs to. Everything else is an honest
   empty state. A doctor must never read numbers the patient never recorded. */function coReason(seed){return(CO_POOL[seed]||{}).reason||'Follow-up';}/* The shared report, read from the PATIENT'S OWN account on this device.
   Returns null unless a real account with real entries sits behind it. */function coSharedPatientData(rec){try{const uid=rec&&(rec.patientUid||(/^pat:/.test(String(rec.seed||''))?rec.seed:null));if(!uid||!rec.sharedExport)return null;const ns='cfns:'+uid+':';const rd=k=>{try{return JSON.parse(localStorage.getItem(ns+k)||'null');}catch(e){return null;}};const store=rd('cf-checkins');if(!store||!Object.keys(store).length)return null;const meds=rd('cf_meds_v3');/* CICLO-1.0.5 §2 — the conditions the patient ANSWERED travel with the
       report, so the years-with-illness box in the doctor's copy is named
       after THEIR condition and never the reader's. Their own record, read
       from their own namespace, exactly like every other line here. */const mods=rd('cf_modules_v1');/* MED12: the patient's own dose records travel with the report, so an
       amount they wrote down for a variable dose (insulin units) reaches
       the doctor next to the hour of that dose. Read from THEIR store —
       nothing is generated here. */return{name:rec.patient,store,prof:rd('cf-profile')||{},foodLog:rd('cf-foodlog')||{},taken:rd('cf_taken_v2')||{},conditions:mods&&mods.mods&&Array.isArray(mods.conditions)?mods.conditions:null,meds:Array.isArray(meds)?meds.filter(m=>m&&m.active!==false):[]};}catch(e){return null;}}function coHasShared(rec){return!!coSharedPatientData(rec);}/* ---- the patient's real Chronic Friends report descriptor ----
   The doctor's record must show the SAME PDF the Chronic Friends app generated
   for the patient (charts + period summary + active medication) — NOT an
   invented clinical sheet. We store a `sharedExport` descriptor (which charts,
   what period) on every record; ConsultPdfViewer then renders the real
   <PdfDocument> from it. Defaults to the full report over the last 30 days. */function coDefaultExport(){const lifeKeys=(window.LIFE||[]).map(p=>p.key);return{selKeys:['health','food',...lifeKeys],range:'Last 30 Days',days:30};}/* ---- store ---- */function coLoad(){try{return JSON.parse(localStorage.getItem(CF_CONSULTS_KEY))||[];}catch(e){return[];}}const CFConsults={data:coLoad(),listeners:new Set(),subscribe(fn){this.listeners.add(fn);return()=>this.listeners.delete(fn);},all(){return this.data.slice().sort((a,b)=>b.endedAt-a.endedAt);},get(id){return this.data.find(r=>r.id===id)||null;},persist(){try{localStorage.setItem(CF_CONSULTS_KEY,JSON.stringify(this.data));}catch(e){}},add(rec){this.data.unshift(rec);this.persist();this.listeners.forEach(fn=>fn());return rec;}};function useConsults(){const[,f]=useCo(0);useCoE(()=>CFConsults.subscribe(()=>f(x=>x+1)),[]);return CFConsults.all();}/* Build + persist a consultation record. Called from the call's ended screen.
   `peer` is the in-call peer object {name, photo, seed, reason}. */function cfSaveConsult(peer,durationSec){peer=peer||{};const seed=peer.seed||'pt-'+coHash(peer.name||'patient');const rec={id:'cs-'+Date.now()+'-'+coHash(seed)%9999,seed,/* the real account behind this patient, when there is one — the only way a
       shared report can ever be resolved back to data the patient really wrote */patientUid:peer.uid||(/^pat:/.test(String(seed))?seed:null),patient:peer.name||CO_POOL[seed]&&CO_POOL[seed].name||'Patient',photo:peer.photo||'',reason:peer.reason||coReason(seed),endedAt:Date.now(),durationSec:durationSec||1800,/* only what the patient actually shared in the call — never a default */sharedExport:peer.sharedExport||null};return CFConsults.add(rec);}/* No demo history — a first-time doctor starts with an empty record. Real
   completed calls fill it via cfSaveConsult() from the video-call ended screen.
   We also strip any legacy demo records (cs-seed-*) seeded by older versions so
   existing accounts read as a clean first-time doctor. */function cfEnsureConsults(){let changed=false;const before=CFConsults.data.length;CFConsults.data=CFConsults.data.filter(r=>!(r&&typeof r.id==='string'&&r.id.indexOf('cs-seed-')===0));if(CFConsults.data.length!==before)changed=true;/* strip anything an older version generated: the invented clinical report,
     and a "shared export" back-filled onto a visit where the patient never
     shared anything. The facts of the visit are kept untouched. */CFConsults.data.forEach(r=>{if(r&&r.report){delete r.report;changed=true;}if(r&&r.sharedExport&&!r.patientUid){delete r.sharedExport;changed=true;}});if(changed)CFConsults.persist();}/* ---- formatters ---- */const coFmtDur=s=>`${Math.floor(s/60)} min`;const coFmtClock=s=>`${Math.floor(s/60)}:${String(Math.round(s%60)).padStart(2,'0')}`;function coFmtDate(ms){return new Date(ms).toLocaleDateString(coLocale(),{weekday:'short',month:'short',day:'numeric',year:'numeric'});}function coFmtDateLong(ms){return new Date(ms).toLocaleDateString(coLocale(),{weekday:'long',day:'numeric',month:'long',year:'numeric'});}function coFmtTime(ms){return new Date(ms).toLocaleTimeString(coLocale(),{hour:'numeric',minute:'2-digit'});}function coRel(ms){const d=Math.floor((Date.now()-ms)/86400000);if(d<=0)return tr('Today');if(d===1)return tr('Yesterday');if(d<7)return trf('{n} days ago',{n:d});if(d<14)return tr('Last week');if(d<31)return trf('{n} weeks ago',{n:Math.round(d/7)});return coFmtDate(ms);}/* ===================================================================
   PDF DOCUMENTS — rendered as clean clinical paper
   =================================================================== */function PdfMark({size=30}){return/*#__PURE__*/React.createElement("img",{src:"assets/cf-logo-mark.png",alt:"Chronic Friends",style:{width:size,height:size*0.78,borderRadius:6,objectFit:'cover',flex:'none',boxShadow:'0 1px 3px rgba(20,60,25,.3)'}});}const flagColor={high:'#c0463f',low:'#c0463f',borderline:'#b8801f',ok:'#3a8a44'};const flagLabel={high:'High',low:'Low',borderline:'Borderline',ok:'Normal'};/* ----- the visit record: the facts of the consultation, nothing invented ----- */function ReportPage({rec,doctorName}){useT();const shared=rec.sharedExport||null;const own=!!rec.docName;/* the patient's own copy of the record */const Section=({n,title,children})=>/*#__PURE__*/React.createElement("div",{className:"rep-sec"},/*#__PURE__*/React.createElement("div",{className:"rep-h"},/*#__PURE__*/React.createElement("span",{className:"rep-h-n"},n),title),children);return/*#__PURE__*/React.createElement("div",{className:"pdf-page"},/*#__PURE__*/React.createElement("div",{className:"rep-head"},/*#__PURE__*/React.createElement("div",{style:{display:'flex',alignItems:'center',gap:10}},/*#__PURE__*/React.createElement(PdfMark,{size:34}),/*#__PURE__*/React.createElement("div",null,/*#__PURE__*/React.createElement("div",{className:"rep-brand"},"Chronic Friends"),/*#__PURE__*/React.createElement("div",{className:"rep-brand-sub"},tr('Telehealth consultation')))),/*#__PURE__*/React.createElement("div",{style:{display:'flex',flexDirection:'column',alignItems:'flex-end',textAlign:'right',flex:'none'}},/*#__PURE__*/React.createElement("div",{className:"rep-doctype"},tr('Consultation record')),/*#__PURE__*/React.createElement("div",{className:"rep-ref"},tr('Ref')," ",String(rec.id||'').toUpperCase().replace(/^(CS|PC)-/,'CF-').slice(0,14)))),/*#__PURE__*/React.createElement("div",{className:"rep-meta"},/*#__PURE__*/React.createElement("div",null,/*#__PURE__*/React.createElement("span",{className:"rep-meta-k"},tr('Patient')),/*#__PURE__*/React.createElement("span",{className:"rep-meta-v"},rec.patient)),/*#__PURE__*/React.createElement("div",null,/*#__PURE__*/React.createElement("span",{className:"rep-meta-k"},tr('Date')),/*#__PURE__*/React.createElement("span",{className:"rep-meta-v"},coFmtDateLong(rec.endedAt))),/*#__PURE__*/React.createElement("div",null,/*#__PURE__*/React.createElement("span",{className:"rep-meta-k"},tr('Call length')),/*#__PURE__*/React.createElement("span",{className:"rep-meta-v"},coFmtDur(rec.durationSec))),/*#__PURE__*/React.createElement("div",null,/*#__PURE__*/React.createElement("span",{className:"rep-meta-k"},tr('Clinician')),/*#__PURE__*/React.createElement("span",{className:"rep-meta-v"},doctorName))),/*#__PURE__*/React.createElement(Section,{n:"1",title:tr('Reason for visit')},/*#__PURE__*/React.createElement("p",{className:"rep-p"},tr(rec.reason))),/*#__PURE__*/React.createElement(Section,{n:"2",title:tr('Shared records')},shared?/*#__PURE__*/React.createElement(React.Fragment,null,/*#__PURE__*/React.createElement("p",{className:"rep-p"},trf('Chronic Friends report \u00b7 {range}, shared by the patient during the call.',{range:tr(shared.range||'Last 30 Days')})),/*#__PURE__*/React.createElement("div",{className:"rep-attach"},Ic.clip({width:15,height:15,style:{opacity:.7}}),/*#__PURE__*/React.createElement("span",null,shared.file||(window.cfReportFilename?cfReportFilename('Chronic-Friends-Report'):'Chronic-Friends-Report.pdf')))):/*#__PURE__*/React.createElement("p",{className:"rep-p"},own?tr('You didn\u2019t share any records in this visit.'):tr('This patient hasn\u2019t shared any records yet.'))),/*#__PURE__*/React.createElement("div",{className:"rep-foot"},/*#__PURE__*/React.createElement("span",null,tr('Chronic Friends \u00b7 Confidential medical record')),/*#__PURE__*/React.createElement("span",null,trf('Generated {t}',{t:coFmtDate(rec.endedAt)+', '+coFmtTime(rec.endedAt)}))));}/* ----- nothing shared: the honest page shown instead of an export ----- */function CoNothingShared({own}){useT();return/*#__PURE__*/React.createElement("div",{className:"pdf-page"},/*#__PURE__*/React.createElement("div",{className:"rep-head"},/*#__PURE__*/React.createElement("div",{style:{display:'flex',alignItems:'center',gap:10}},/*#__PURE__*/React.createElement(PdfMark,{size:34}),/*#__PURE__*/React.createElement("div",null,/*#__PURE__*/React.createElement("div",{className:"rep-brand"},"Chronic Friends"),/*#__PURE__*/React.createElement("div",{className:"rep-brand-sub"},tr('Patient health export'))))),/*#__PURE__*/React.createElement("div",{style:{display:'flex',flexDirection:'column',alignItems:'center',textAlign:'center',gap:10,padding:'54px 22px 60px'}},/*#__PURE__*/React.createElement("span",{style:{color:'#9aab9d',display:'flex'}},Ic.clip({width:26,height:26})),/*#__PURE__*/React.createElement("div",{style:{fontSize:14,fontWeight:800,color:'#2b3328',textWrap:'pretty'}},own?tr('You didn\u2019t share any records in this visit.'):tr('This patient hasn\u2019t shared any records yet.')),/*#__PURE__*/React.createElement("div",{style:{fontSize:12,fontWeight:500,color:'#6a7464',lineHeight:1.55,maxWidth:320,textWrap:'pretty'}},tr('Only what the patient chose to share appears here.'))));}function PatientExportPage({rec}){return/*#__PURE__*/React.createElement(CoNothingShared,{own:!!(rec&&rec.docName)});}/* ----- mini thumbnail of the report (for cards / rows) ----- */function ReportThumb({small}){const s=small?0.72:1;return/*#__PURE__*/React.createElement("div",{className:"rep-thumb",style:{width:46*s,height:60*s}},/*#__PURE__*/React.createElement("div",{className:"rep-thumb-bar"}),/*#__PURE__*/React.createElement("div",{className:"rep-thumb-lines"},[88,70,80,54,76,62].map((w,i)=>/*#__PURE__*/React.createElement("span",{key:i,style:{width:w+'%'}}))),/*#__PURE__*/React.createElement("span",{className:"rep-thumb-tag"},"PDF"));}/* ===================================================================
   PDF VIEWER OVERLAY — opens a record's report + patient export, with
   a tabbed switcher and a (simulated) download, like a real viewer.
   =================================================================== */function ConsultPdfViewer({rec,initial='report',onClose,doctorName:doctorNameProp}){useT();const[doc,setDoc]=useCo(initial);const[dl,setDl]=useCo('idle');/* idle | working | done */const rtl=!!(window.I18n&&I18n.isRTL&&I18n.isRTL());const prof=window.CFProfile&&CFProfile.get()||{};/* the doctor side passes nothing → falls back to the signed-in doctor's name;
     the patient hub passes the name of the doctor they consulted. */const doctorName=doctorNameProp||prof.name||tr('Doctor');const Back=Ic.chevL;/* turns round by itself in Arabic (RTL1, icons.jsx) *//* doctor side (no doctorNameProp) viewing a patient's export → render the SAME
     Chronic Friends report the patient generated, populated with THAT patient's
     data (not the doctor's own empty store). */const isDoctorSide=!doctorNameProp;/* 🔴 the doctor sees the patient's REAL shared report, or an honest empty
     page — never a generated one. The patient's own copy reads their own store. */const patientData=isDoctorSide?coSharedPatientData(rec):null;const canShow=!!(rec.sharedExport&&window.PdfDocument&&(!isDoctorSide||patientData));const download=()=>{if(dl!=='idle')return;setDl('working');setTimeout(()=>{setDl('done');setTimeout(()=>setDl('idle'),2200);},1300);};return/*#__PURE__*/React.createElement(SheetPortal,null,/*#__PURE__*/React.createElement("div",{className:"pdf-ov",dir:rtl?'rtl':'ltr'},/*#__PURE__*/React.createElement("div",{className:"pdf-topbar"},/*#__PURE__*/React.createElement("button",{className:"pdf-tbtn",onClick:onClose,"aria-label":tr('Close')},/*#__PURE__*/React.createElement(Back,{width:20,height:20})),/*#__PURE__*/React.createElement("div",{style:{flex:1,minWidth:0,textAlign:'center'}},/*#__PURE__*/React.createElement("div",{className:"pdf-title"},rec.patient),/*#__PURE__*/React.createElement("div",{className:"pdf-sub"},tr(rec.reason)," \xB7 ",coFmtDate(rec.endedAt))),/*#__PURE__*/React.createElement("button",{className:"pdf-tbtn",onClick:download,"aria-label":tr('Download')},dl==='working'?/*#__PURE__*/React.createElement("span",{className:"cf-spin",style:{width:17,height:17,borderRadius:'50%',border:'2px solid rgba(255,255,255,.4)',borderTopColor:'#fff',display:'inline-block'}}):dl==='done'?Ic.check({width:19,height:19}):Ic.download({width:19,height:19}))),/*#__PURE__*/React.createElement("div",{className:"pdf-tabs"},/*#__PURE__*/React.createElement("button",{className:'pdf-tab'+(doc==='report'?' on':''),onClick:()=>setDoc('report')},Ic.doc({width:15,height:15})," ",tr('Report')),/*#__PURE__*/React.createElement("button",{className:'pdf-tab'+(doc==='export'?' on':''),onClick:()=>setDoc('export')},Ic.clip({width:15,height:15})," ",tr('Patient export'))),/*#__PURE__*/React.createElement("div",{className:"pdf-scroll no-scrollbar",key:doc},doc==='report'?/*#__PURE__*/React.createElement(ReportPage,{rec:rec,doctorName:doctorName}):canShow?/*#__PURE__*/React.createElement(PdfDocument,{selKeys:rec.sharedExport.selKeys,rangeLabel:rec.sharedExport.range,days:rec.sharedExport.days,patientData:patientData}):/*#__PURE__*/React.createElement(PatientExportPage,{rec:rec}),/*#__PURE__*/React.createElement("div",{className:"pdf-pagecount"},tr('End of document'))),dl==='done'&&/*#__PURE__*/React.createElement("div",{className:"pdf-toast"},Ic.check({width:15,height:15})," ",tr('Saved to your device'))));}/* ===================================================================
   HISTORY SCREEN — 4th doctor tab. Lists every past visit, newest first.
   =================================================================== */function ConsultRow({rec,onOpen,first}){return/*#__PURE__*/React.createElement("button",{onClick:()=>onOpen(rec),className:"lrow",style:{width:'100%',border:'none',background:'none',cursor:'pointer',fontFamily:'inherit',textAlign:'start',display:'flex',alignItems:'center',gap:12,padding:'13px 0',borderTop:first?'none':'1px solid rgba(120,140,115,.16)'}},/*#__PURE__*/React.createElement(CoAvatar,{name:rec.patient,uid:rec.patientUid,photo:rec.photo,size:46}),/*#__PURE__*/React.createElement("div",{style:{flex:1,minWidth:0}},/*#__PURE__*/React.createElement("div",{style:{fontSize:14.5,fontWeight:800,color:'var(--ink)',whiteSpace:'nowrap',overflow:'hidden',textOverflow:'ellipsis'}},rec.patient),/*#__PURE__*/React.createElement("div",{style:{fontSize:12,fontWeight:600,color:'var(--muted)',whiteSpace:'nowrap',overflow:'hidden',textOverflow:'ellipsis'}},tr(rec.reason)," \xB7 ",coFmtDur(rec.durationSec)," \xB7 ",coRel(rec.endedAt)),/*#__PURE__*/React.createElement("div",{style:{display:'flex',alignItems:'center',gap:6,marginTop:6}},/*#__PURE__*/React.createElement("span",{className:"rec-pill"},Ic.doc({width:11,height:11})," ",tr('Report')),rec.sharedExport?/*#__PURE__*/React.createElement("span",{className:"rec-pill soft"},Ic.clip({width:11,height:11})," ",tr('Export')):null)),/*#__PURE__*/React.createElement("span",{style:{color:'var(--muted-2)',flex:'none',display:'flex'}},Ic.chevR({width:18,height:18})));}function DoctorHistoryScreen(){useT();cfEnsureConsults();const records=useConsults();const[open,setOpen]=useCo(null);/* record → record sheet */const[viewer,setViewer]=useCo(null);/* {rec, initial} → ConsultPdfViewer */const total=records.length;const totalMin=Math.round(records.reduce((s,r)=>s+r.durationSec,0)/60);/* group by month bucket for a tidy timeline */const groups=[];records.forEach(r=>{const key=new Date(r.endedAt).toLocaleDateString(coLocale(),{month:'long',year:'numeric'});let g=groups.find(x=>x.key===key);if(!g){g={key,items:[]};groups.push(g);}g.items.push(r);});return/*#__PURE__*/React.createElement("div",{className:"fade-in"},/*#__PURE__*/React.createElement(ForestSectionTop,{title:tr('Consultations'),filterId:"doc-hist-glow"},/*#__PURE__*/React.createElement("div",{style:{padding:'18px 22px 26px'}},/*#__PURE__*/React.createElement("div",{style:{display:'grid',gridTemplateColumns:'1fr 1fr',gap:12,marginBottom:16}},/*#__PURE__*/React.createElement("div",{className:"card",style:{padding:'14px 15px'}},/*#__PURE__*/React.createElement("div",{className:"med-chip c-green",style:{width:38,height:38,borderRadius:12}},Ic.doc({width:18,height:18})),/*#__PURE__*/React.createElement("div",{style:{fontSize:22,fontWeight:800,color:'var(--ink)',letterSpacing:'-.02em',lineHeight:1,marginTop:11}},total),/*#__PURE__*/React.createElement("div",{style:{fontSize:11,fontWeight:700,color:'var(--muted)',marginTop:5}},tr('Past consultations'))),/*#__PURE__*/React.createElement("div",{className:"card",style:{padding:'14px 15px'}},/*#__PURE__*/React.createElement("div",{className:"med-chip c-teal",style:{width:38,height:38,borderRadius:12}},Ic.clock({width:18,height:18})),/*#__PURE__*/React.createElement("div",{style:{fontSize:22,fontWeight:800,color:'var(--ink)',letterSpacing:'-.02em',lineHeight:1,marginTop:11}},totalMin),/*#__PURE__*/React.createElement("div",{style:{fontSize:11,fontWeight:700,color:'var(--muted)',marginTop:5}},tr('Minutes consulted')))),total===0?/*#__PURE__*/React.createElement("div",{className:"card",style:{padding:'30px 22px',textAlign:'center'}},/*#__PURE__*/React.createElement("div",{style:{width:56,height:56,borderRadius:18,margin:'0 auto 12px',display:'flex',alignItems:'center',justifyContent:'center',background:'var(--mint-50)',color:'var(--green-600)'}},Ic.doc({width:26,height:26})),/*#__PURE__*/React.createElement("div",{style:{fontSize:15,fontWeight:800,color:'var(--ink)'}},tr('No consultations yet')),/*#__PURE__*/React.createElement("div",{className:"muted",style:{fontSize:12.5,marginTop:5,lineHeight:1.5}},tr('When you finish a call, the consultation record appears here with the patient\u2019s shared documents.'))):groups.map(g=>/*#__PURE__*/React.createElement("div",{key:g.key,style:{marginBottom:14}},/*#__PURE__*/React.createElement("div",{className:"eyebrow",style:{margin:'2px 2px 8px'}},g.key),/*#__PURE__*/React.createElement("div",{className:"card",style:{padding:'4px 16px'}},g.items.map((r,i)=>/*#__PURE__*/React.createElement(ConsultRow,{key:r.id,rec:r,first:i===0,onOpen:rec=>setOpen(rec)}))))),/*#__PURE__*/React.createElement("p",{className:"muted",style:{fontSize:11.5,textAlign:'center',margin:'14px 10px 0',lineHeight:1.5}},tr('Records are confidential and stored only for your patients.')))),open&&/*#__PURE__*/React.createElement(ConsultRecordSheet,{rec:open,onClose:()=>setOpen(null),onView:initial=>{const r=open;setOpen(null);setViewer({rec:r,initial});}}),viewer&&/*#__PURE__*/React.createElement(ConsultPdfViewer,{rec:viewer.rec,initial:viewer.initial,onClose:()=>setViewer(null)}));}/* ----- record detail bottom sheet (summary + both documents) ----- */function ConsultRecordSheet({rec,onClose,onView}){useT();const shared=rec.sharedExport&&coHasShared(rec)?rec.sharedExport:null;return/*#__PURE__*/React.createElement(SheetPortal,null,/*#__PURE__*/React.createElement("div",{className:"sheet-backdrop",onClick:onClose},/*#__PURE__*/React.createElement("div",{className:"sheet",onClick:e=>e.stopPropagation(),style:{maxHeight:'90%',display:'flex',flexDirection:'column'}},/*#__PURE__*/React.createElement("div",{className:"sheet-grab",style:{flex:'none'}}),/*#__PURE__*/React.createElement("div",{style:{display:'flex',alignItems:'center',gap:12,marginBottom:14,flex:'none'}},/*#__PURE__*/React.createElement(CoAvatar,{name:rec.patient,uid:rec.patientUid,photo:rec.photo,size:48,border:"2px solid #fff"}),/*#__PURE__*/React.createElement("div",{style:{flex:1,minWidth:0}},/*#__PURE__*/React.createElement("div",{style:{fontSize:18,fontWeight:800,color:'var(--ink)',letterSpacing:'-.01em'}},rec.patient),/*#__PURE__*/React.createElement("div",{style:{fontSize:12.5,fontWeight:600,color:'var(--muted)'}},tr(rec.reason)," \xB7 ",coFmtDateLong(rec.endedAt))),/*#__PURE__*/React.createElement("button",{"aria-label":tr('Close'),className:"btn3d soft round",onClick:onClose,style:{width:40,height:40,flex:'none'}},Ic.x({width:18,height:18}))),/*#__PURE__*/React.createElement("div",{className:"no-scrollbar",style:{flex:'1 1 auto',minHeight:0,overflowY:'auto',margin:'0 -2px',padding:'0 2px 2px'}},/*#__PURE__*/React.createElement("div",{style:{display:'flex',gap:8,marginBottom:14}},/*#__PURE__*/React.createElement("span",{className:"rec-meta-chip"},Ic.clock({width:13,height:13})," ",coFmtDur(rec.durationSec)),/*#__PURE__*/React.createElement("span",{className:"rec-meta-chip"},Ic.check({width:13,height:13})," ",tr('Completed'))),/*#__PURE__*/React.createElement("div",{className:"eyebrow",style:{margin:'2px 2px 8px'}},tr('Shared records')),/*#__PURE__*/React.createElement("div",{className:"card-solid",style:{padding:'14px 16px',marginBottom:16}},/*#__PURE__*/React.createElement("p",{style:{margin:0,fontSize:13,fontWeight:500,lineHeight:1.6,color:'var(--ink-soft)',textWrap:'pretty'}},shared?trf('Chronic Friends report \u00b7 {range}, shared by the patient during the call.',{range:tr(shared.range||'Last 30 Days')}):tr('This patient hasn\u2019t shared any records yet.'))),/*#__PURE__*/React.createElement("div",{className:"eyebrow",style:{margin:'2px 2px 8px'}},tr('Documents')),/*#__PURE__*/React.createElement("button",{className:"rec-doc-btn",onClick:()=>onView('report')},/*#__PURE__*/React.createElement(ReportThumb,{small:true}),/*#__PURE__*/React.createElement("div",{style:{flex:1,minWidth:0,textAlign:'start'}},/*#__PURE__*/React.createElement("div",{style:{fontSize:13.5,fontWeight:800,color:'var(--ink)'}},tr('Consultation report')),/*#__PURE__*/React.createElement("div",{className:"muted",style:{fontSize:11.5,fontWeight:600,marginTop:1}},tr('1 page · PDF'))),/*#__PURE__*/React.createElement("span",{className:"rec-open"},tr('Open'),Ic.chevR({width:15,height:15}))),shared&&/*#__PURE__*/React.createElement("button",{className:"rec-doc-btn",onClick:()=>onView('export'),style:{marginTop:9}},/*#__PURE__*/React.createElement("div",{className:"rep-thumb alt",style:{width:33,height:43}},/*#__PURE__*/React.createElement("div",{className:"rep-thumb-bar",style:{background:'#cbb46a'}}),/*#__PURE__*/React.createElement("div",{className:"rep-thumb-lines"},/*#__PURE__*/React.createElement("span",{style:{width:'80%'}}),/*#__PURE__*/React.createElement("span",{style:{width:'60%'}}),/*#__PURE__*/React.createElement("span",{style:{width:'72%'}}))),/*#__PURE__*/React.createElement("div",{style:{flex:1,minWidth:0,textAlign:'start'}},/*#__PURE__*/React.createElement("div",{style:{fontSize:13.5,fontWeight:800,color:'var(--ink)',whiteSpace:'nowrap',overflow:'hidden',textOverflow:'ellipsis'}},tr('Patient export')),/*#__PURE__*/React.createElement("div",{className:"muted",style:{fontSize:11.5,fontWeight:600,marginTop:1,whiteSpace:'nowrap',overflow:'hidden',textOverflow:'ellipsis'}},tr('Shared in call \u00b7 PDF'))),/*#__PURE__*/React.createElement("span",{className:"rec-open"},tr('Open'),Ic.chevR({width:15,height:15})))),/*#__PURE__*/React.createElement("div",{style:{flex:'none',paddingTop:14}},/*#__PURE__*/React.createElement("button",{className:"btn3d",onClick:()=>onView('report'),style:{width:'100%',padding:'15px',fontSize:15,fontWeight:700,gap:9}},Ic.doc({width:18,height:18})," ",tr('Open full report'))))));}Object.assign(window,{CFConsults,useConsults,cfSaveConsult,cfEnsureConsults,coPhoto,CoAvatar,coFmtDur,coFmtDate,coFmtClock,coDefaultExport,coSharedPatientData,coHasShared,CoNothingShared,ConsultPdfViewer,ReportPage,PatientExportPage,ReportThumb,DoctorHistoryScreen,ConsultRecordSheet,CO_POOL});
})();
}catch(e){cfFallo(e)}
try{
(function(){/* ===================================================================
   FLARE RADAR — the doctor dashboard's signature instrument.

   THE IDEA (new to medicine, native to Chronic Friends): between visits,
   every patient keeps logging symptoms, calprotectin, medication
   adherence, sleep and weight in their diary. Flare Radar reads that
   stream and shows which patients are drifting away from their own
   usual pattern. The doctor opens their
   dashboard and instantly sees their whole panel as a live radar scope:
   patients pulled toward the centre are the ones who need them now.

   This turns the doctor from reactive (waiting for a booking) into
   proactive (reaching out first). Tap any blip to focus a patient; open
   the full panel for the ranked watch-list; invite anyone to a call in
   one tap. It is the thing a doctor has never seen and immediately wants.

   VISUAL: a dark "night-vision" forest scope inside the otherwise light
   dashboard — high-contrast, fluorescent-green sweep and glowing blips,
   echoing the video-call aesthetic and the doctor accent (--doc-fluo).
   =================================================================== */const{useState:useFR}=React;const frHash=s=>{let h=2166136261;for(let i=0;i<(s||'').length;i++){h^=s.charCodeAt(i);h=Math.imul(h,16777619);}return h>>>0;};/* §1 1.0.8b — demo photo generated on the device (components.jsx cfPfp); never a third-party server */const frPhoto=(seed,name)=>window.cfPfp?cfPfp('crohnfriends-'+seed,120,name):null;/* ---- patient privacy: show / hide myself on the doctor's Flare Radar ---------
   A patient can choose, for privacy, NOT to appear on any doctor's radar. The
   flag lives in the patient's OWN namespace (a cf_… key is auto-namespaced per
   account), default = visible. The doctor scan reads each account's flag and
   skips anyone who opted out — their journal data is never surfaced. */const CF_RADAR_OPTOUT_KEY='cf_radar_optout_v1';function cfRadarVisible(){try{return localStorage.getItem(CF_RADAR_OPTOUT_KEY)!=='1';}catch(e){return true;}}function cfSetRadarVisible(v){try{localStorage.setItem(CF_RADAR_OPTOUT_KEY,v?'0':'1');window.dispatchEvent(new Event('storage'));/* nudge live radars (doctor + patient) to recompute */}catch(e){}}function cfRadarOptedOut(uid){try{return localStorage.getItem('cfns:'+uid+':'+CF_RADAR_OPTOUT_KEY)==='1';}catch(e){return false;}}/* THE SHARED-RADAR RULE — one function, every patient (current + future):
   a patient surfaces on the doctor's radar ONLY when
     • their latest Journal entry is NOT a flare ('Having a flare-up?' = No)
       — a self-declared flare is handled directly in care, so it is taken
       OFF the early-warning radar — AND
     • their Journal graphs have trended badly for 10+ logged days running
       (a silent decline they haven't flagged themselves). A patient at
       elevated risk for only a few days does NOT surface — the bad trend
       must persist for at least 10 logged days first.
   Each row below carries `flare` (their latest answer) and `badDays` (the
   length of that downward streak); cfDocPanel() applies the rule to seed
   demo patients AND to every real account on the device. *//* Demo radar patients were removed — the radar now scans ONLY real patient
   accounts on this device (cfScanPatients), scored by the same engine. */const FR_PANEL=[];const FR_COLOR={urgent:'#ff5a4d',watch:'#ffc24a',stable:'#46e07e'};const FR_LABEL={urgent:'High',watch:'Elevated',stable:'Low'};/* RADAR1 (the founder, 11 Nov 2026) — a name and its category are read in WHOLE WORDS. `.screen`
   sets overflow-wrap:break-word for the whole app and it is inherited: once AUDIT1 §14 put a
   word (Driver · Watch · Helping / High · Elevated · Low) where a short number was, the word
   took the row and the name beside it was cut letter by letter («Se / nsi / bili / tat»).
   Now the two share ONE wrapping row — if they do not fit side by side the category goes
   UNDER the name, which then has the whole width — and neither text may be split inside a
   word (the same three declarations as styles.css › .seg). */const FR_WORDS={overflowWrap:'normal',wordBreak:'normal',hyphens:'none',WebkitHyphens:'none'};/* ===================================================================
   THE FLARE RADAR RULE — one source of truth, every account (now + future)
   -------------------------------------------------------------------
   1. SAME ENGINE, SAME NUMBER. A patient's flare-risk score on the
      doctor's radar is produced by the EXACT same engine (mfrCompute)
      and from the EXACT same data the patient sees in their own My Flare
      Radar. The two are always in sync — identical %, identical band/colour.
   2. EVERY JOURNAL SIGNAL EXCEPT THE FLARE QUESTION. The score reads all 21
      Journal charts plus medication adherence. Protective habits REST the
      score (pull it down); harmful ones SUM into it (push it up). The ONLY
      chart left out is "Having a flare-up?" (see rule 3). The per-chart logic
      — the patient's own stated reasoning, fixed here for good:
        • Health analytics — high pain pushes risk up; high energy rests it.
        • Food journal — gut-kind meals rest it; sugary / heavy food sums it.
        • Flare-ups — EXCLUDED from the radar entirely.
        • Bowel — 0–2/day is normal; more is a bad sign, escalating.
        • Water — ~2 L is best; dryness sums risk.
        • Sleep — ~8 h (7–9h) is best; short sleep sums most, oversleep mildly.
        • Activity — the more the better; None is worst.
        • Steps — more is protective; a low-step day nudges up only gently,
          never a Driver.
        • Time in nature — super positive.
        • Time with animals — positive.
        • Sun — depends on hours AND sun protection (1–2 h ideal; 3 h+ only
          fine if protected; none misses the daylight benefit).
        • TV / screen time — not good; escalates with hours.
        • Cigarettes — none is positive; the rest only negative, escalating.
        • Substances — None is the ONLY good one; everything else is just bad.
        • Mindset — very important; Fighter/Positive rest, Negative/Depressed sum.
        • Loved ones — very positive.
        • Toxic people — very bad.
        • Medication — not taking it sums risk (missed doses).
        • Meditation — very positive.
        • Relaxation — positive.
        • Music — always positive.
      Because this is an EARLY warning — it watches people who do NOT yet have
      a flare — the modifiable lifestyle signals that run AHEAD of a flare
      carry the most weight; pain & body symptoms are read but weigh less,
      since they're mostly felt once a flare has already begun. Missing days
      add nothing; a patient with NO journal data at all is ignored.
   3. SELF-REPORTED FLARE → OFF THE RADAR. If the patient's latest entry
      answers "Having a flare-up?" = Yes, they are handled directly in
      active care and taken off the early-warning radar.
   4. APPEARS AFTER A 10-DAY BAD TREND. A patient shows on the doctor
      radar only once their risk band has been Elevated (orange, ≥40%)
      or High (red, ≥62%) for at least 10 logged days in a row — a
      sustained, silent decline. A patient who just had a couple of bad
      days stays OFF until the streak reaches 10. Low (green) patients
      never surface. The band/colour the doctor sees is the SAME one
      shown in the patient's own account.
   This is the canonical radar contract. Both sides MUST stay on mfrCompute
   so the patient view and every doctor view can never drift apart.
   =================================================================== */const FR_SHOW=40;/* risk ≥ this (Elevated/High band) is needed to surface */const FR_MIN_BAD_DAYS=10;/* …and the bad trend must persist this many logged days *//* map a synced risk % to the doctor-radar category using the SAME bands the
   patient sees (mfrCat): high→urgent(red) · watch→watch(orange) · calm→stable(green).
   The hexes are identical, so the doctor's colour matches the patient's exactly. */function frCatFromRisk(risk){const c=mfrCat(risk);return c==='high'?'urgent':c==='watch'?'watch':'stable';}/* a day only counts when the patient actually ENTERED journal parameters that
   day. Missing days (no entry) and empty placeholder entries are ignored
   entirely — they never add to or change the score. */const FR_SIGNAL_KEYS=['flare','pain','energy','bowel','water','sleep','move','steps','nature','animals','sunlight','tv','tobacco','alcohol','subst','mindset','love','toxic','meditate','relaxed','music','sing','dance'];function cfDayLogged(raw){return!!raw&&typeof raw==='object'&&FR_SIGNAL_KEYS.some(k=>{const v=raw[k];if(Array.isArray(v))return v.length>0;return v!=null&&v!=='';});}/* ===================================================================
   CONSULT INVITES — doctor → patient, delivered into the patient's account
   -------------------------------------------------------------------
   When a doctor taps "Invite to consult" on a radar patient, we write the
   invitation straight into THAT patient's private namespace (a cfns: key
   passes the per-account isolation shim untouched). Next time the patient
   opens the app, their My Flare Radar reads cf_consult_invites_v1 from
   their own namespace and shows it. Keyed by doctor uid so re-inviting
   updates rather than duplicates. Only real accounts can receive — the
   seed demo patients have no account to deliver to. */const CF_INVITE_KEY='cf_consult_invites_v1';function cfSendRadarInvite(p){try{if(!p||!p.real||!p.uid)return false;/* demo patient → no account to reach */const docUid=window.CFNS&&CFNS.uid&&CFNS.uid()||'doc';const docName=window.CFProfile&&CFProfile.get&&CFProfile.get().name||tr('Your doctor');const key='cfns:'+p.uid+':'+CF_INVITE_KEY;/* the PATIENT's private namespace */let map={};try{map=JSON.parse(localStorage.getItem(key))||{};}catch(e){}map[docUid]={fromUid:docUid,fromName:docName,risk:p.risk,cat:p.cat||frCatFromRisk(p.risk),reason:p.reason||'',at:Date.now(),status:'pending'};localStorage.setItem(key,JSON.stringify(map));return true;}catch(e){return false;}}/* the signed-in patient's own pending invites (newest first) */function cfMyInvites(){try{const map=JSON.parse(localStorage.getItem(CF_INVITE_KEY))||{};/* drop leftover DEMO invites (from the removed cf-doc-* demo doctors) so they
       never reappear in a patient's consult hub */let changed=false;Object.keys(map).forEach(k=>{if(/^cf-doc-/.test(k)||/^cf-doc-/.test(String(map[k]&&map[k].fromUid))){delete map[k];changed=true;}});if(changed){try{localStorage.setItem(CF_INVITE_KEY,JSON.stringify(map));}catch(e){}}return Object.values(map).filter(i=>i&&i.status==='pending').sort((a,b)=>(b.at||0)-(a.at||0));}catch(e){return[];}}function cfDismissInvite(fromUid){try{const map=JSON.parse(localStorage.getItem(CF_INVITE_KEY))||{};if(map[fromUid]){map[fromUid].status='dismissed';localStorage.setItem(CF_INVITE_KEY,JSON.stringify(map));}}catch(e){}try{window.dispatchEvent(new Event('storage'));}catch(e){}}/* scan EVERY patient account on this device (current + future) and shape the
   ones with any journal history as radar rows — cfDocPanel applies the rule. */function cfScanPatients(){const out=[];try{const seen={};/* discover every patient account on the device via ANY namespaced key */for(let i=0;i<localStorage.length;i++){const k=localStorage.key(i);if(!k||k.indexOf('cfns:pat:')!==0)continue;const segs=k.slice(5).split(':');// ['pat', '<email>', '<appkey>']
if(segs.length<3||segs[0]!=='pat')continue;seen[segs.slice(0,-1).join(':')]=1;// 'pat:<email>'
}Object.keys(seen).forEach(uid=>{if(cfRadarOptedOut(uid))return;/* patient chose to stay private → off every radar *//* SAME engine the patient sees — identical score, band and colour */const d=mfrCompute(uid);if(!d||!d.days)return;// no journal data → ignored
const prof=window.cfProfileForUid&&cfProfileForUid(uid)||{};let name=(prof.name||'').trim();if(!name){const local=uid.replace(/^pat:/,'').split('@')[0]||'Patient';name=local.charAt(0).toUpperCase()+local.slice(1);}out.push({seed:uid,uid,name,risk:d.overall,flare:d.flare?'Yes':'No',reason:d.insight,trend:(d.overallSeries&&d.overallSeries.length?d.overallSeries:[d.overall]).map(v=>Math.round(v)),badDays:d.badStreak||0,factors:d.factors,real:true,photo:prof.avatarPhoto||null,color:prof.avatarColor||'#3f8a3f',initials:window.cfInitialsFor&&cfInitialsFor(name)||'?'});});}catch(e){}return out;}/* ---- demo-patient signal breakdown ---------------------------------------
   Seed demo patients have no journal account, so we synthesise the SAME shape
   mfrCompute() returns for real patients — a per-signal flare-risk breakdown —
   deterministically from the seed plus the row's headline risk + reason. The
   signals named in the reason become the drivers; the rest spread out below.
   Real accounts ALWAYS use their real mfrCompute factors instead (fully synced). */const FR_REASON_DRIVERS={symptom:['pain','symptom','flare'],bowel:['bowel'],meds:['dose','medic','adher'],food:['appetite','diet','food','meal'],mindset:['mood','mindset'],tobacco:['smok'],subst:['subst'],move:['activity','energy','move'],toxic:['toxic','people'],sleep:['sleep']};function frDemoFactors(p){const reason=(p.reason||'').toLowerCase();return MFR_FACTORS.map(f=>{const h=frHash(p.seed+':'+f.key);const driver=(FR_REASON_DRIVERS[f.key]||[]).some(w=>reason.indexOf(w)!==-1);let risk;if(driver){risk=mfrClamp(Math.round(p.risk-4+h%16));/* at / above the headline */}else{const lane=h%3;if(lane===0)risk=mfrClamp(Math.round(12+h%22));/* helping / low band */else if(lane===1)risk=mfrClamp(Math.round(p.risk*0.5+h%14));else risk=mfrClamp(Math.round(p.risk*0.74+h%12));}const cat=mfrCat(risk);const dir=cat==='calm'?-1:1;const start=mfrClamp(risk-dir*(8+h%10));const spark=[0,1,2,3,4,5,6].map(k=>mfrClamp(Math.round(start+(risk-start)*(k/6)+(frHash(p.seed+f.key+k)%5-2))));return{...f,risk,cat,noData:false,tip:MFR_TIP[f.key][cat],spark,reading:''};});}/* Build the doctor radar: seed demo patients + every real account, scored by
   the SAME engine the patient sees and filtered by the canonical rule (no
   self-reported flare + risk in the Elevated/High band). Returns the on-radar
   panel plus how many were intentionally hidden, and why. */function cfDocPanel(){const demo=FR_PANEL.map(p=>({...p,factors:frDemoFactors(p),badDays:p.badDays||0,photo:frPhoto(p.seed,p.name),color:null,initials:null,real:false}));const live=cfScanPatients();const all=[...live,...demo];const panel=all.filter(p=>p.flare!=='Yes'&&p.risk>=FR_SHOW&&(p.badDays||0)>=FR_MIN_BAD_DAYS).map(p=>({...p,cat:frCatFromRisk(p.risk)})).sort((a,b)=>b.risk-a.risk);const excluded={flaring:all.filter(p=>p.flare==='Yes').length,steady:all.filter(p=>p.flare!=='Yes'&&p.risk<FR_SHOW).length,early:all.filter(p=>p.flare!=='Yes'&&p.risk>=FR_SHOW&&(p.badDays||0)<FR_MIN_BAD_DAYS).length};return{panel,excluded,total:all.length};}/* live doctor panel — re-reads as patients log (their diaries change storage) */function useDocPanel(){const[d,setD]=useFR(()=>cfDocPanel());React.useEffect(()=>{const r=()=>setD(cfDocPanel());window.addEventListener('storage',r);const onVis=()=>{if(!document.hidden)r();};document.addEventListener('visibilitychange',onVis);const id=setInterval(r,4000);return()=>{window.removeEventListener('storage',r);document.removeEventListener('visibilitychange',onVis);clearInterval(id);};},[]);return d;}/* a patient face for the radar: their uploaded photo, else colour + initials
   (real accounts are never given a fabricated photo). */function FrFace({p,cat,cls,glow}){const col=FR_COLOR[cat];const ring=glow?`0 0 0 2px ${col}, 0 0 14px -2px ${col}`:`inset 0 0 0 2px ${col}`;if(p.photo)return/*#__PURE__*/React.createElement("div",{className:cls,style:{backgroundImage:`url(${p.photo})`,boxShadow:ring}});return/*#__PURE__*/React.createElement("div",{className:cls,style:{background:p.color||'#3f8a3f',boxShadow:ring,display:'flex',alignItems:'center',justifyContent:'center',color:'#fff',fontWeight:800,fontSize:cls==='fr-sheet-av'?18:cls==='fr-pri-av'?16:12,letterSpacing:'.02em'}},p.initials||'?');}/* radar geometry: higher risk → closer to centre. angle spread deterministically. */function frPlot(p,i,n){const ang=frHash(p.seed)%360*Math.PI/180;const r=(1-p.risk/100)*0.80+0.06;/* 0 (centre) .. ~0.86 (edge) */const x=50+Math.cos(ang)*r*46;const y=50+Math.sin(ang)*r*46;return{x,y};}/* tiny trend sparkline (a data polyline — not illustration) */function FrSpark({data,color,w=70,h=22}){const max=Math.max(...data),min=Math.min(...data),span=max-min||1;const pts=data.map((v,i)=>`${(i/(data.length-1)*(w-2)+1).toFixed(1)},${(h-2-(v-min)/span*(h-5)).toFixed(1)}`).join(' ');const last=data[data.length-1],lx=w-1,ly=h-2-(last-min)/span*(h-5);return/*#__PURE__*/React.createElement("svg",{width:w,height:h,viewBox:`0 0 ${w} ${h}`,style:{display:'block',overflow:'visible',maxWidth:'100%',height:'auto'}},/*#__PURE__*/React.createElement("polyline",{points:pts,fill:"none",stroke:color,strokeWidth:"2",strokeLinecap:"round",strokeLinejoin:"round"}),/*#__PURE__*/React.createElement("circle",{cx:lx,cy:ly,r:"2.6",fill:color}));}function FrRiskMeter({risk,cat,color}){return/*#__PURE__*/React.createElement("div",{style:{height:6,borderRadius:6,background:'rgba(120,140,115,.18)',overflow:'hidden',flex:1,minWidth:40}},/*#__PURE__*/React.createElement("div",{style:{height:'100%',width:Math.max(0,Math.min(100,risk))+'%',borderRadius:6,background:color||FR_COLOR[cat]||'#7b9a82'}}));}/* ===================================================================
   The radar card
   =================================================================== */function FlareRadar({onInvite}){useT();const{panel,excluded}=useDocPanel();const counts=panel.reduce((a,p)=>{a[p.cat]++;return a;},{urgent:0,watch:0,stable:0});const[selSeed,setSel]=useFR(null);const[sheet,setSheet]=useFR(false);const[detailSeed,setDetail]=useFR(null);const[invited,setInvited]=useFR({});const sel=panel.find(p=>p.seed===selSeed)||panel[0]||null;const detail=panel.find(p=>p.seed===detailSeed)||null;const hiddenN=excluded.flaring+excluded.steady+(excluded.early||0);const invite=p=>{if(!p||invited[p.seed])return;cfSendRadarInvite(p);/* deliver into the patient's account */setInvited(m=>({...m,[p.seed]:true}));if(onInvite)onInvite(p);};return/*#__PURE__*/React.createElement("div",{className:"fr-card",style:{margin:"50px 0px 0px",padding:"17px 17px 15px"}},/*#__PURE__*/React.createElement("div",{className:"fr-h"},/*#__PURE__*/React.createElement("div",{style:{display:'flex',alignItems:'center',gap:9,minWidth:0}},/*#__PURE__*/React.createElement("span",{className:"fr-scope-ic"},Ic.pulse({width:17,height:17})),/*#__PURE__*/React.createElement("div",{style:{minWidth:0}},/*#__PURE__*/React.createElement("div",{className:"fr-title"},tr('Flare Radar')),/*#__PURE__*/React.createElement("div",{className:"fr-sub"},tr('Patients trending toward a flare for 10+ days — synced live from their Journals')))),/*#__PURE__*/React.createElement("span",{className:"fr-live"},/*#__PURE__*/React.createElement("span",{className:"fr-livedot"}),tr('Live'))),panel.length===0?/*#__PURE__*/React.createElement(React.Fragment,null,/*#__PURE__*/React.createElement("div",{className:"fr-scope",style:{opacity:.55}},/*#__PURE__*/React.createElement("span",{className:"fr-ring",style:{inset:'6%'}}),/*#__PURE__*/React.createElement("span",{className:"fr-ring",style:{inset:'26%'}}),/*#__PURE__*/React.createElement("span",{className:"fr-ring",style:{inset:'46%'}}),/*#__PURE__*/React.createElement("span",{className:"fr-cross fr-cross-h"}),/*#__PURE__*/React.createElement("span",{className:"fr-cross fr-cross-v"}),/*#__PURE__*/React.createElement("span",{className:"fr-center"}),/*#__PURE__*/React.createElement("span",{className:"fr-bull"},tr('NOW'))),/*#__PURE__*/React.createElement("div",{className:"fr-foot",style:{marginTop:16}},Ic.bolt({width:13,height:13,style:{opacity:.8}}),hiddenN>0?trf('No patient has trended badly for 10+ days yet — {f} in active care for a flare, {e} flagged early (<10 days), {s} steady.',{f:excluded.flaring,e:excluded.early||0,s:excluded.steady}):tr('No patient has trended badly for 10+ days — nobody at sustained flare risk right now.'))):/*#__PURE__*/React.createElement(React.Fragment,null,/*#__PURE__*/React.createElement("div",{className:"fr-scope"},/*#__PURE__*/React.createElement("span",{className:"fr-ring",style:{inset:'6%'}}),/*#__PURE__*/React.createElement("span",{className:"fr-ring",style:{inset:'26%'}}),/*#__PURE__*/React.createElement("span",{className:"fr-ring",style:{inset:'46%'}}),/*#__PURE__*/React.createElement("span",{className:"fr-cross fr-cross-h"}),/*#__PURE__*/React.createElement("span",{className:"fr-cross fr-cross-v"}),/*#__PURE__*/React.createElement("span",{className:"fr-sweep"}),/*#__PURE__*/React.createElement("span",{className:"fr-center"}),/*#__PURE__*/React.createElement("span",{className:"fr-bull"},tr('NOW')),panel.map((p,i)=>{const{x,y}=frPlot(p,i,panel.length);const on=sel&&p.seed===sel.seed;return/*#__PURE__*/React.createElement("button",{key:p.seed,className:'fr-dot '+p.cat+(on?' on':''),onClick:()=>setSel(p.seed),"aria-label":p.name,style:{left:x+'%',top:y+'%','--frc':FR_COLOR[p.cat]}},on&&/*#__PURE__*/React.createElement("span",{className:"fr-dot-name",style:{color:FR_COLOR[p.cat]}},p.name.split(' ')[0]));})),/*#__PURE__*/React.createElement("div",{className:"fr-counts"},['urgent','watch','stable'].map(c=>/*#__PURE__*/React.createElement("div",{key:c+'-n',className:"fr-count"},/*#__PURE__*/React.createElement("span",{className:"fr-count-dot",style:{background:FR_COLOR[c],boxShadow:`0 0 8px ${FR_COLOR[c]}`}}),/*#__PURE__*/React.createElement("span",{className:"fr-count-n"},counts[c]))),['urgent','watch','stable'].map(c=>/*#__PURE__*/React.createElement("div",{key:c+'-k',className:"fr-count"},/*#__PURE__*/React.createElement("span",{className:"fr-count-k"},tr(FR_LABEL[c]))))),sel&&/*#__PURE__*/React.createElement("div",{className:"fr-pri",key:sel.seed},/*#__PURE__*/React.createElement("div",{style:{display:'flex',alignItems:'center',gap:12}},/*#__PURE__*/React.createElement("button",{className:"fr-pri-avbtn",onClick:()=>setDetail(sel.seed),"aria-label":tr('View patient signals')},/*#__PURE__*/React.createElement(FrFace,{p:sel,cat:sel.cat,cls:"fr-pri-av",glow:true})),/*#__PURE__*/React.createElement("button",{className:"fr-pri-infobtn",onClick:()=>setDetail(sel.seed),"aria-label":tr('View patient signals')},/*#__PURE__*/React.createElement("div",{className:"fr-pri-nrow",style:{alignSelf:'stretch',alignItems:'baseline',columnGap:10}},/*#__PURE__*/React.createElement("span",{className:"fr-pri-name",style:{...FR_WORDS,flex:'1 1 auto'}},sel.name),/*#__PURE__*/React.createElement("span",{className:"fr-pri-metric",style:{flex:'0 1 auto',maxWidth:'100%',padding:0}},/*#__PURE__*/React.createElement("span",{className:"fr-pri-pct",style:{...FR_WORDS,color:FR_COLOR[sel.cat],fontSize:19,lineHeight:1.1,letterSpacing:'-.01em'}},tr(FR_LABEL[sel.cat])))),/*#__PURE__*/React.createElement("div",{className:"fr-pri-spark"},/*#__PURE__*/React.createElement(FrSpark,{data:sel.trend,color:FR_COLOR[sel.cat],w:132,h:26})),/*#__PURE__*/React.createElement("span",{className:"fr-pri-view"},Ic.pulse({width:11,height:11}),tr('Tap for their signal breakdown')))),/*#__PURE__*/React.createElement("div",{className:"fr-actions fr-doc-actions"},/*#__PURE__*/React.createElement("button",{className:'fr-btn'+(invited[sel.seed]?' done':''),onClick:()=>invite(sel)},invited[sel.seed]?/*#__PURE__*/React.createElement(React.Fragment,null,Ic.check({width:16,height:16}),/*#__PURE__*/React.createElement("span",null,tr('Invitation sent'))):/*#__PURE__*/React.createElement(React.Fragment,null,Ic.cal({width:16,height:16}),/*#__PURE__*/React.createElement("span",null,tr('Invite to consult')))),/*#__PURE__*/React.createElement("button",{className:"fr-btn ghost",onClick:()=>setSheet(true)},Ic.pulse({width:16,height:16}),/*#__PURE__*/React.createElement("span",null,tr('Full panel')))))),sheet&&/*#__PURE__*/React.createElement(FlareRadarSheet,{panel:panel,excluded:excluded,invited:invited,onInvite:invite,onClose:()=>setSheet(false),onFocus:s=>{setSel(s);setSheet(false);},onDetail:s=>{setSheet(false);setDetail(s);}}),detail&&/*#__PURE__*/React.createElement(FlareRadarPatientSheet,{p:detail,invited:invited,onInvite:invite,onClose:()=>setDetail(null)}));}/* full ranked watch-list */function FlareRadarSheet({panel,excluded,invited,onInvite,onFocus,onDetail,onClose}){useT();return/*#__PURE__*/React.createElement(SheetPortal,null,/*#__PURE__*/React.createElement("div",{className:"sheet-backdrop",onClick:onClose},/*#__PURE__*/React.createElement("div",{className:"sheet",onClick:e=>e.stopPropagation(),style:{maxHeight:'90%',display:'flex',flexDirection:'column'}},/*#__PURE__*/React.createElement("div",{className:"sheet-grab",style:{flex:'none'}}),/*#__PURE__*/React.createElement("div",{style:{display:'flex',alignItems:'center',gap:12,marginBottom:6,flex:'none'}},/*#__PURE__*/React.createElement("span",{className:"med-chip c-coral",style:{width:44,height:44,borderRadius:14,flex:'none'}},Ic.pulse({width:21,height:21})),/*#__PURE__*/React.createElement("div",{style:{flex:1,minWidth:0}},/*#__PURE__*/React.createElement("div",{style:{fontSize:19,fontWeight:800,color:'var(--ink)',letterSpacing:'-.01em'}},tr('Flare Radar')),/*#__PURE__*/React.createElement("div",{style:{fontSize:12.5,fontWeight:600,color:'var(--muted)'}},tr('Elevated & High risk — the same scores patients see'))),/*#__PURE__*/React.createElement("button",{"aria-label":tr('Close'),className:"btn3d soft round",onClick:onClose,style:{width:40,height:40,flex:'none'}},Ic.x({width:18,height:18}))),/*#__PURE__*/React.createElement("div",{className:"no-scrollbar",style:{flex:'1 1 auto',minHeight:0,overflowY:'auto',margin:'0 -2px',padding:'6px 2px 2px'}},panel.map((p,i)=>/*#__PURE__*/React.createElement("div",{key:p.seed,className:"fr-row"},/*#__PURE__*/React.createElement("span",{className:"fr-rank"},i+1),/*#__PURE__*/React.createElement("button",{onClick:()=>onDetail?onDetail(p.seed):onFocus(p.seed),className:"fr-row-main","aria-label":p.name},/*#__PURE__*/React.createElement(FrFace,{p:p,cat:p.cat,cls:"fr-row-av"}),/*#__PURE__*/React.createElement("div",{style:{flex:1,minWidth:0}},/*#__PURE__*/React.createElement("div",{style:{display:'flex',alignItems:'center',gap:7}},/*#__PURE__*/React.createElement("span",{style:{fontSize:14,fontWeight:800,color:'var(--ink)',whiteSpace:'nowrap',overflow:'hidden',textOverflow:'ellipsis'}},p.name),/*#__PURE__*/React.createElement("span",{className:"fr-tag light",style:{color:FR_COLOR[p.cat],borderColor:FR_COLOR[p.cat]}},tr(FR_LABEL[p.cat]))),/*#__PURE__*/React.createElement("div",{style:{fontSize:11.5,fontWeight:600,color:'var(--muted)',margin:'3px 0 6px',whiteSpace:'nowrap',overflow:'hidden',textOverflow:'ellipsis'}},tr(p.reason)),/*#__PURE__*/React.createElement("div",{style:{display:'flex',alignItems:'center',gap:9}},/*#__PURE__*/React.createElement(FrRiskMeter,{risk:p.risk,cat:p.cat})))),p.cat!=='stable'&&/*#__PURE__*/React.createElement("button",{className:'fr-row-act'+(invited[p.seed]?' done':''),onClick:()=>onInvite(p),"aria-label":tr('Invite to consult')},invited[p.seed]?Ic.check({width:16,height:16}):Ic.cal({width:16,height:16})))),/*#__PURE__*/React.createElement("p",{className:"muted",style:{fontSize:11.5,textAlign:'center',margin:'12px 10px 4px',lineHeight:1.5}},excluded&&excluded.flaring+excluded.steady>0?trf('A flare you\u2019ve self-reported is handled directly, so it\u2019s kept off this radar — {f} patient(s) are in active care and {s} are holding steady, all hidden here.',{f:excluded.flaring,s:excluded.steady}):tr('Risk scores read every signal in each patient\u2019s Chronic Friends journal except the flare question itself — leaning hardest on the lifestyle that runs ahead of a flare (sleep, smoking, alcohol, substances, movement, mindset, the people around them). Pain and body symptoms count too, but weigh less in an early warning.'))))));}/* a doctor's read-only view of ONE patient's My Flare Radar — the EXACT same
   per-signal flare-risk breakdown the patient sees in their own app, synced
   live from their Journal (real accounts) or modelled from the seed (demo). */function FlareRadarPatientSheet({p,invited,onInvite,onClose}){useT();const factors=p&&p.factors||[];const ranked=[...factors].sort((a,b)=>(a.noData?-1:a.risk)<(b.noData?-1:b.risk)?1:-1);const cat=p.cat||frCatFromRisk(p.risk);const done=invited&&invited[p.seed];return/*#__PURE__*/React.createElement(SheetPortal,null,/*#__PURE__*/React.createElement("div",{className:"sheet-backdrop",onClick:onClose},/*#__PURE__*/React.createElement("div",{className:"sheet",onClick:e=>e.stopPropagation(),style:{maxHeight:'90%',display:'flex',flexDirection:'column'}},/*#__PURE__*/React.createElement("div",{className:"sheet-grab",style:{flex:'none'}}),/*#__PURE__*/React.createElement("div",{style:{display:'flex',alignItems:'center',gap:12,marginBottom:8,flex:'none'}},/*#__PURE__*/React.createElement(FrFace,{p:p,cat:cat,cls:"fr-sheet-av"}),/*#__PURE__*/React.createElement("div",{style:{flex:1,minWidth:0}},/*#__PURE__*/React.createElement("div",{style:{display:'flex',alignItems:'center',gap:8,flexWrap:'wrap',rowGap:4}},/*#__PURE__*/React.createElement("span",{style:{fontSize:18,fontWeight:800,color:'var(--ink)',letterSpacing:'-.01em'}},p.name),/*#__PURE__*/React.createElement("span",{className:"fr-tag",style:{color:FR_COLOR[cat],borderColor:FR_COLOR[cat]}},tr(FR_LABEL[cat])))),/*#__PURE__*/React.createElement("button",{"aria-label":tr('Close'),className:"btn3d soft round",onClick:onClose,style:{width:40,height:40,flex:'none'}},Ic.x({width:18,height:18}))),/*#__PURE__*/React.createElement("div",{className:"no-scrollbar",style:{flex:'1 1 auto',minHeight:0,overflowY:'auto',margin:'0 -2px',padding:'6px 2px 2px'}},ranked.map((f,i)=>{const col=MFR_COLOR[f.cat];return/*#__PURE__*/React.createElement("div",{key:f.key,className:"fr-row",style:{cursor:'default'}},/*#__PURE__*/React.createElement("span",{className:"fr-rank"},i+1),/*#__PURE__*/React.createElement("div",{className:"fr-row-main",style:{cursor:'default'}},/*#__PURE__*/React.createElement("div",{className:"mfr-row-ic",style:{color:col,background:hexa(col,.14),boxShadow:`inset 0 0 0 1.5px ${hexa(col,.4)}`}},f.icon({width:20,height:20})),/*#__PURE__*/React.createElement("div",{style:{flex:1,minWidth:0}},/*#__PURE__*/React.createElement("div",{className:"mfr-row-head",style:{display:'flex',flexWrap:'wrap',alignItems:'center',columnGap:7,rowGap:4}},/*#__PURE__*/React.createElement("span",{className:"mfr-row-name",style:{...FR_WORDS,minWidth:0,fontSize:14,fontWeight:800,color:'var(--ink)',lineHeight:1.25}},tr(f.label)),/*#__PURE__*/React.createElement("span",{className:"fr-tag light",style:{...FR_WORDS,whiteSpace:'nowrap',color:col,borderColor:col}},tr(MFR_FLABEL[f.cat]))),/*#__PURE__*/React.createElement("div",{style:{fontSize:11.5,fontWeight:600,color:'var(--muted)',margin:'3px 0 6px',lineHeight:1.45,display:'-webkit-box',WebkitBoxOrient:'vertical',WebkitLineClamp:4,overflow:'hidden'}},tr(f.tip)),/*#__PURE__*/React.createElement("div",{style:{display:'flex',alignItems:'center',gap:9}},/*#__PURE__*/React.createElement("div",{style:{height:6,borderRadius:6,background:'rgba(120,140,115,.18)',overflow:'hidden',flex:1,minWidth:40}},/*#__PURE__*/React.createElement("div",{style:{height:'100%',width:(f.noData?0:f.risk)+'%',borderRadius:6,background:col}})),f.noData&&/*#__PURE__*/React.createElement("span",{style:{fontSize:11,fontWeight:800,color:col,flex:'none'}},"\u2014")))));}),/*#__PURE__*/React.createElement("button",{className:'btn3d'+(done?' soft':''),onClick:()=>!done&&onInvite&&onInvite(p),style:{width:'100%',fontSize:14,fontWeight:700,borderRadius:18,padding:'13px',marginTop:14,gap:8}},done?/*#__PURE__*/React.createElement(React.Fragment,null,Ic.check({width:17,height:17})," ",tr('Invitation sent')):/*#__PURE__*/React.createElement(React.Fragment,null,Ic.cal({width:17,height:17})," ",tr('Invite to consult'))),/*#__PURE__*/React.createElement("p",{className:"muted",style:{fontSize:11.5,textAlign:'center',margin:'12px 10px 4px',lineHeight:1.5}},tr('These are the exact signals and scores this patient sees in their own Chronic Friends radar — synced live from their Journal. It’s guidance, not a diagnosis.'))))));}/* ===================================================================
   MY FLARE RADAR — the patient-side mirror of the doctor instrument.

   THE IDEA: the same radar a doctor uses to watch their panel, turned
   inward on ONE person — you. The app reads YOUR diary continuously
   (food scans, medication adherence, bowel visits, smoking, mindset,
   the people around you, substances, sleep, activity, symptoms) and
   detects the PATTERN building underneath. Each diary signal becomes a
   blip on your personal scope: signals dragging you toward a flare are
   pulled to the centre (red), the habits protecting you sit out at the
   calm green edge. The app names the pattern in plain language, built
   only from the days you logged yourself.

   It runs entirely on what the patient already logs in the Journal —
   nothing new to enter. Tap a blip to read that signal; open the full
   breakdown for every signal ranked by how hard it is pushing.
   =================================================================== */const MFR_COLOR={high:'#ff5a4d',watch:'#ffc24a',calm:'#46e07e',none:'#7b9a82'};const MFR_FLABEL={high:'Driver',watch:'Watch',calm:'Helping',none:'No data'};const MFR_OVERALL={high:'High',watch:'Elevated',calm:'Low'};function mfrCat(r){return r>=62?'high':r>=40?'watch':'calm';}const mfrClamp=v=>Math.max(0,Math.min(100,v));/* categorical diary answer → flare-risk contribution (0 calm … 100 driver).
   Strings match the Journal option labels EXACTLY (en-dash, etc.). */const MFR_RISK={/* ---- SYMPTOMS / BODY (read, but light — mostly felt once a flare is on) ----
     bowel: 0–2 is normal; more is a bad sign and escalates. */bowel:{'0–2':12,'2–4':40,'4–6':74,'+6':95},/* ---- LIFESTYLE / BEHAVIOUR (the early predictors that lead the score) ----
     water: ~2 L is best; dryness stresses the gut. */water:{'<0.5L':72,'0.5–1L':46,'1–2L':20,'+2L':8},/* sleep: ~8 h (7–9h) is best; short sleep inflames, oversleep mildly off. */sleep:{'<5h':84,'5–7h':44,'7–9h':10,'+9h':30},/* activity: the more the better — High best, None worst. */move:{'High':6,'Low':34,'Rest':56,'None':78},/* steps: movement is protective, so more is better — but a low-step day is
     usually a symptom of feeling unwell, not a cause, so it only nudges up
     gently and can never reach the Driver band or lead the score. */steps:{'500':46,'+2k':36,'+5k':24,'+8k':12,'+16k':6},/* time in nature: super positive. */nature:{'Yes':10,'No':50},/* time with animals: positive — more is better. */animals:{'0h':42,'1–2h':22,'+3h':10},/* TV / screen time: not good — escalates with hours. */tv:{'0h':10,'1–2h':26,'2–4h':52,'+4h':78},/* cigarettes: none is positive; the rest only negative and escalates. */tobacco:{'0':4,'1–5':46,'5–10':66,'10–20':86,'+20':97},/* alcohol: none is best; any drinking is a negative, heavier is worse. */alcohol:{'None':6,'Low':44,'High':84},/* substances: None is the ONLY good one — everything else is just bad. */subst:{'None':6,'CBD':48,'THC':64,'Other':80,'Keta':90,'MDMA':92,'Amph':94,'Coke':95},/* mindset: very important — from fighting-fit to depressed. */mindset:{'Fighter':8,'Positive':14,'Balanced':34,'Negative':78,'Depressed':96},/* time with loved ones: very positive. */love:{'Yes':8,'No':48},/* toxic people: very bad. */toxic:{'No':6,'Yes':88},/* meditation: very positive. */meditate:{'Yes':10,'No':38},/* relaxation: positive. */relaxed:{'Yes':18,'No':50},/* music: always positive. */music:{'Yes':10,'No':30},/* singing: positive — expressive, mood-lifting. */sing:{'Yes':10,'No':28},/* dancing: positive — movement + mood. */dance:{'Yes':10,'No':30}/* sun exposure: scored in mfrCompute — depends on hours AND sun protection. */};const MFR_GUT={easy:12,moderate:45,watch:85};/* the signals on the scope — EVERY Journal parameter the patient logs (the
   "Having a flare-up?" question is the only one left out — see the rule).
   Ordered by how strongly each weighs the score: the modifiable LIFESTYLE
   signals that run AHEAD of a flare lead, because the radar watches people
   who don't yet have a flare. Pain and the other body symptoms are read too,
   but weigh less — they're felt mostly once a flare has already begun. */const MFR_FACTORS=[{key:'sleep',label:'Sleep',icon:Ic.moon,weight:1.5},{key:'tobacco',label:'Smoking',icon:Ic.smoke,weight:1.5},{key:'subst',label:'Substances',icon:Ic.flask,weight:1.4},{key:'meds',label:'Medication',icon:Ic.pill,weight:1.4},{key:'mindset',label:'Mindset',icon:Ic.mind,weight:1.4},{key:'alcohol',label:'Alcohol',icon:Ic.glass,weight:1.3},{key:'move',label:'Activity',icon:Ic.run,weight:1.3},{key:'toxic',label:'People around',icon:Ic.toxic,weight:1.3},{key:'pain',label:'Pain',icon:Ic.flame,weight:1.2},{key:'food',label:'Diet',icon:Ic.meal,weight:1.2},{key:'water',label:'Hydration',icon:Ic.drop,weight:1.1},{key:'sunlight',label:'Sun exposure',icon:Ic.sun,weight:1.1},{key:'steps',label:'Steps',icon:Ic.pulse,weight:1.0},{key:'bowel',label:'Bowel visits',icon:Ic.gut,weight:1.0},{key:'energy',label:'Energy',icon:Ic.bolt,weight:1.0},{key:'tv',label:'Screen time',icon:Ic.tv,weight:1.0},{key:'love',label:'Loved ones',icon:Ic.lovePeople,weight:1.0},{key:'nature',label:'Time in nature',icon:Ic.leaf,weight:0.9},{key:'meditate',label:'Meditation',icon:Ic.mind,weight:0.9},{key:'relaxed',label:'Relaxation',icon:Ic.moon,weight:0.8},{key:'animals',label:'Time with animals',icon:Ic.paw,weight:0.8},{key:'music',label:'Music',icon:Ic.heart,weight:0.7},{key:'sing',label:'Singing',icon:Ic.mic,weight:0.7},{key:'dance',label:'Dancing',icon:Ic.dance,weight:0.7}];/* recency-weighted mean of a daily series (nulls ignored, recent days count more) */function mfrTrendMean(arr){let s=0,w=0;arr.forEach((v,i)=>{if(v==null)return;const wi=i+1;s+=v*wi;w+=wi;});return w?s/w:null;}/* HON1 (25 Dec 2026) — a question somebody answered. An empty list is an answer only
   for substances («None» is stored as []). */function mfrAns(v){return v!=null&&v!=='';}/* 26 Dec 2026 — alcohol and activity are answered with a WORD (High · Low), and the reading put it
   raw inside a translated sentence («High de actividad»). They are whole phrases now, so every
   language agrees with itself; a value of another age still goes through tx(). */const MFR_WORDS={alcohol:{Low:'Low alcohol today',High:'High alcohol today'},move:{Low:'Low activity',High:'High activity'}};/* friendly current-reading string for each signal — `e` is the last day that carries
   an answer to THIS signal, never a day filled up with defaults (see mfrCompute) */function mfrReading(key,e,foodToday,medsPct){switch(key){case'pain':return trf('Pain {p}/10 today',{p:Number(e.pain)||0});case'energy':{const v=Number(e.energy);return v<=3?trf('Energy {v}/10 — running low',{v}):trf('Energy {v}/10',{v});}case'bowel':return trf('{v} visits a day',{v:e.bowel});/* AUDIT1 §14 — no percentage on the radar: the doses in words, like the food line below */case'meds':return medsPct==null?tr('No doses logged yet'):medsPct>=90?tr('Doses taken as planned'):medsPct>=60?tr('A few doses missed lately'):tr('Several doses missed lately');case'food':return foodToday==null?tr('No meals scanned'):foodToday>=70?tr('Recent meals worth watching'):foodToday>=38?tr('Mixed plates lately'):tr('Gentle, gut-kind meals');case'mindset':return window.I18n&&I18n.lang!=='en'?tx(e.mindset):e.mindset+' headspace';/* the row already says Mindset: the answer alone, never two glued halves («Sin ánimo de ánimo») */case'tobacco':return e.tobacco==='0'?tr('Smoke-free today'):trf('{v} cigarettes today',{v:e.tobacco});case'alcohol':return e.alcohol==='None'||e.alcohol==null?tr('Alcohol-free today'):MFR_WORDS.alcohol[e.alcohol]?tr(MFR_WORDS.alcohol[e.alcohol]):trf('{v} alcohol today',{v:tx(e.alcohol)});case'subst':{const arr=window.cfSubstArr?cfSubstArr(e.subst):Array.isArray(e.subst)?e.subst.filter(x=>x&&x!=='None'):e.subst&&e.subst!=='None'?[e.subst]:[];return arr.length?trf('{v} logged',{v:arr.map(s=>tx(s)).join(', ')}):tr('No substances');}case'move':return e.move==='None'||e.move==='Rest'?tr('Barely moved'):MFR_WORDS.move[e.move]?tr(MFR_WORDS.move[e.move]):trf('{v} activity',{v:tx(e.move)});case'steps':return e.steps==null?tr('No steps logged'):trf('{v} steps today',{v:e.steps});case'water':return trf('{v} of water',{v:e.water});case'sleep':return trf('{v} of sleep',{v:e.sleep});case'sunlight':return e.sunlight==='0h'||e.sunlight==null?tr('No sun today'):trf('{v} of sun',{v:e.sunlight});case'nature':return e.nature==='Yes'?tr('Time in nature'):tr('No time in nature');case'animals':return e.animals==='0h'||e.animals==null?tr('No time with animals'):trf('{v} with animals',{v:e.animals});case'tv':return trf('{v} of screen time',{v:e.tv});case'love':return e.love==='Yes'?tr('Time with loved ones'):tr('No time with loved ones');case'toxic':return e.toxic==='Yes'?tr('Toxic people around'):tr('Good people around');case'meditate':return e.meditate==='Yes'?tr('Meditated today'):tr('No meditation today');case'relaxed':return e.relaxed==='Yes'?tr('Felt relaxed today'):tr('Tense today');case'music':return e.music==='Yes'?tr('Listened to music'):tr('No music today');case'sing':return e.sing==='Yes'?tr('Sang today'):tr('No singing today');case'dance':return e.dance==='Yes'?tr('Danced today'):tr('No dancing today');default:return'';}}/* the readings above that say «today»: read on a later day they would be false */const MFR_TODAY={pain:1,tobacco:1,alcohol:1,steps:1,meditate:1,relaxed:1,music:1,sing:1,dance:1};function mfrSaysToday(key,e){return!!MFR_TODAY[key]||key==='sunlight'&&e.sunlight==='0h';}/* short, kind OBSERVATION line per signal & band — tracking language only:
   describes what the user logged and invites tracking or a doctor chat.
   Never prescribes, never promises improvement, never claims causation. */const MFR_TIP={pain:{high:'Pain has been high in your log — worth sharing with your doctor.',watch:'Pain is showing up more in your log. Keep noting it.',calm:'Pain is low in your log right now.'},energy:{high:'Energy has been very low in your log — be gentle with yourself, and mention it to your doctor.',watch:'Energy is dipping in your log. Worth watching how the next days feel.',calm:'Your energy is holding steady in your log.'},bowel:{high:'Bathroom visits are up in your log — worth sharing with your doctor.',watch:'Bowel visits are climbing in your log. Keep noting them.',calm:'Bowel rhythm looks steady in your log.'},meds:{high:'Your log shows missed doses — a reminder can help you keep your record complete.',watch:'A few doses went unrecorded. Tap them in as you take them.',calm:'Your log shows you\u2019re on schedule with your medication.'},food:{high:'You\u2019ve marked several meals as harder to digest — track how different plates feel.',watch:'Some meals seem to sit less well, by your notes. Note how each one feels.',calm:'Your recent meals sat gently with you, by your own notes.'},mindset:{high:'Mood has been heavy in your log — you\u2019re not alone, and this is worth sharing with someone you trust.',watch:'Mood is dipping in your log. Worth noticing what those days have in common.',calm:'Your headspace looks steady in your log.'},tobacco:{high:'Smoking is high in your log — track how you feel on days with less, and talk to your doctor about it.',watch:'Smoking is creeping up in your log. Track how smoke-free days feel.',calm:'Smoking stays low in your log.'},alcohol:{high:'Alcohol has been high in your log — track how alcohol-free days feel, and mention it to your doctor.',watch:'Alcohol is creeping up in your log. Note how lighter days feel.',calm:'Alcohol stays low in your log.'},subst:{high:'Substances appear often in your log — an honest chat with your doctor is worth it. Your data stays private.',watch:'Substances are showing up in your log. Track how days without them feel.',calm:'Substance use stays low in your log.'},move:{high:'Little movement in your log lately — if you try a short walk, track how you feel after.',watch:'Movement has dipped in your log. Note how moving days feel.',calm:'Activity looks steady in your log.'},steps:{high:'Few steps in your log lately — if you add a short walk, note how the day feels.',watch:'Step count has dipped in your log this week.',calm:'You\u2019re logging steady steps.'},water:{high:'Water has been low in your log — track how better-hydrated days feel.',watch:'Hydration looks a little low in your log this week.',calm:'You\u2019re logging good hydration.'},sleep:{high:'Sleep has been short in your log — track how you feel after fuller nights.',watch:'Sleep is running a little short in your log.',calm:'You\u2019re logging solid sleep.'},sunlight:{high:'Little daylight in your log lately — if you get outside, track how those days feel.',watch:'Sun time is light in your log this week.',calm:'You\u2019re logging regular daylight.'},nature:{high:'No time outdoors in your log lately — if you get out, note how it feels.',watch:'Less time in nature in your log this week.',calm:'You\u2019re logging time outdoors.'},animals:{high:'No animal time in your log lately — if it\u2019s part of your life, track how those days feel.',watch:'A little less animal time in your log this week.',calm:'You\u2019re logging time with animals.'},tv:{high:'Long screen stretches in your log — track how lower-screen days feel.',watch:'Screen time is climbing in your log.',calm:'Screen time looks balanced in your log.'},love:{high:'Little time with loved ones in your log lately — track how connected days feel.',watch:'Less time with loved ones in your log this week.',calm:'You\u2019re logging time with your people.'},toxic:{high:'Draining company appears often in your log. Worth noticing how those days feel.',watch:'Some draining company in your log this week.',calm:'You\u2019re logging good company around you.'},meditate:{high:'No quiet practice in your log lately — if you try a few minutes, track how you feel after.',watch:'Less stillness in your log this week.',calm:'You\u2019re logging a steady calm practice.'},relaxed:{high:'Tense days are stacking up in your log. Worth noticing what the calmer ones share.',watch:'A bit on edge this week, by your log.',calm:'You\u2019re logging relaxed days.'},music:{high:'Little music in your log lately — track whether days with it feel different.',watch:'A little less music in your log this week.',calm:'You\u2019re making room for what you enjoy.'},sing:{high:'No singing in your log lately — if you sing, note how the day feels.',watch:'A little less singing in your log this week.',calm:'Some singing in your log — a small joy, noted.'},dance:{high:'No dancing in your log lately — if you dance, note how the day feels.',watch:'A little less dancing in your log this week.',calm:'Some dancing in your log — noted.'}};/* ---- the engine: read the diary + food + meds and score every signal ---- */function mfrCompute(uid){const today=window.CF_TODAY||cfDayKey();const other=!!uid;/* computing for ANOTHER patient account? */const ns=other?'cfns:'+uid+':':'';/* read THAT account's private namespace */const fresh=other?true:(()=>{try{return localStorage.getItem('cf_fresh_v1')==='1';}catch(e){return false;}})();const readJSON=k=>{try{return JSON.parse(localStorage.getItem(ns+k)||'null');}catch(e){return null;}};const rawC=readJSON('cf-checkins');/* demo seeds only ever back-fill the signed-in demo user, never another account */const store=rawC&&Object.keys(rawC).length?rawC:other?{}:fresh?{}:window.SEED||{};const rawF=readJSON('cf-foodlog');const food=rawF&&Object.keys(rawF).length?rawF:other?{}:fresh?{}:window.CF_FOOD_SEED||{};const meds=(()=>{const m=readJSON('cf_meds_v3');if(Array.isArray(m)&&m.length)return m;return other?[]:fresh?[]:window.CF_SEED_MEDS||[];})();const taken=readJSON('cf_taken_v2')||{};const nowM=(()=>{const d=new Date();return d.getHours()*60+d.getMinutes();})();/* the last (up to) 7 days the patient ACTUALLY logged, oldest → newest */let dates=Object.keys(store).filter(d=>d<=today&&cfDayLogged(store[d])).sort().slice(-7);const medsDay=ds=>{let scheduled=0,takenN=0,recorded=0;meds.forEach(m=>{if(m.active===false)return;if((m.period||'day')!=='day')return;(window.cfMedDayTimes?cfMedDayTimes(m,ds,taken,today):m.times||[]).forEach(t=>{if(ds===today){const[h,mn]=t.split(':').map(Number);if(h*60+mn>nowM)return;}scheduled++;/* [Med adherence P1] read via the medstate normalizer — new {s,at,src,snz}
           records and legacy strings score IDENTICALLY; formula untouched. */const s=window.cfDoseStatus?cfDoseStatus(taken[`${ds}|${m.id}|${t}`]):taken[`${ds}|${m.id}|${t}`];if(s==='taken'){takenN++;recorded++;}else if(s==='skip'||s==='skipped'){recorded++;}});});if(scheduled===0||recorded===0)return null;return mfrClamp((scheduled-takenN)/scheduled*100);};/* 🔴 HON2 (29 Dec 2026) — how a meal SAT is read only from a meal that says so (m.gut). Food Scan and
     «Add by hand» never ask it, so every logged meal used to weigh 45 and the radar told its owner
     «Some meals seem to sit less well, by your notes» — notes nobody had written. */const foodSat=m=>!!m&&MFR_GUT[m.gut]!=null;const foodDay=ds=>{const meals=(food[ds]||[]).filter(foodSat);if(!meals.length)return null;return meals.reduce((a,m)=>a+MFR_GUT[m.gut],0)/meals.length;};/* with no such meal, Diet has no row at all: «start logging this» would be a promise the journal cannot keep */const foodNoted=Object.keys(food).some(d=>(food[d]||[]).some(foodSat));const dayRisk=(key,ds)=>{/* 🔴 HON1 (25 Dec 2026) — the day AS IT WAS ANSWERED. It used to be merged with
       CF_DEFAULTS, so a day with pain and water put sixteen more dots on the scope
       (no smoking, no alcohol, little sun, tense…) and moved the score with answers
       nobody had given. A question left blank is null: no dot, no weight. Days saved
       before TAP20 (16 Sep 2026) hold every value themselves and score as always. */const e=store[ds]||{};if(key==='meds')return medsDay(ds);if(key==='food')return foodDay(ds);if(!mfrAns(e[key]))return null;if(key==='pain')return mfrClamp((Number(e.pain)||0)*9);if(key==='energy')return mfrClamp((10-Number(e.energy))*6);if(key==='sunlight'){const h=e.sunlight;if(h==='0h')return 44;/* no sun — missing the daylight benefit */if(h==='1–2h')return 12;/* ideal dose */return e.sunProtect==='Yes'?20:e.sunProtect==='No'?56:30;/* 3 h+: fine if protected, risky unprotected; not said → neither */}const table=MFR_RISK[key];let val=e[key];if(Array.isArray(val)){/* multi-select substances: empty → 'None'; otherwise the worst one scored. */const arr=val.filter(x=>x!=='None');if(!arr.length)val='None';else{const scores=arr.map(x=>table&&table[x]).filter(x=>x!=null);return scores.length?Math.max(...scores):null;}}const v=table?table[val]:null;return v==null?null:v;};const factors=MFR_FACTORS.filter(f=>f.key!=='food'||foodNoted).map(f=>{const series=dates.map(ds=>dayRisk(f.key,ds));let risk=mfrTrendMean(series);/* RELAXATION (25 Dec 2026): the nudge that put «Watch» on somebody who logs relaxed
       days four times out of five is gone. It read as an alarm for being well, nothing
       in the log backs it, and activity already has its own signal. */let asCalm=false;/* the band was raised by a rule, and its «watch» line would say the opposite of the log */const spark=series.filter(v=>v!=null);const noData=risk==null;/* the reading is the last answer GIVEN to this signal — and a line that says
       «today» is only used while that answer is today's */const lastDs=[...dates].reverse().find(ds=>mfrAns((store[ds]||{})[f.key]));const last=lastDs?store[lastDs]:{};const own=f.key==='meds'||f.key==='food'||f.key==='steps'&&!lastDs;/* these say it themselves when there is nothing */const foodToday=spark.length?spark[spark.length-1]:null;const medsPct=f.key==='meds'&&!noData?Math.round(100-risk):null;const cat=noData?'none':mfrCat(risk);/* long unprotected sun raises this axis too: «sun time is light» would be false */if(f.key==='sunlight'&&!noData){const n=t=>dates.filter(ds=>t(store[ds]||{})).length;if(n(e=>e.sunlight==='+3h'&&e.sunProtect==='No')>=Math.max(1,n(e=>e.sunlight==='0h')))asCalm=true;}return{...f,risk:noData?null:Math.round(risk),noData,cat,spark,reading:own?mfrReading(f.key,last,f.key==='food'?foodToday:null,medsPct):!lastDs?'':lastDs!==today&&mfrSaysToday(f.key,last)?tr('Logged recently'):mfrReading(f.key,last,null,null),tip:noData?tr('Start logging this in your Journal to bring it onto the radar.'):MFR_TIP[f.key][asCalm?'calm':cat]};});/* [Symptom Modules] append module axes — only when that module is ON and the
     user actually logged its tracker (default Crohn/UC radar stays identical) */if(window.CFModuleRadarFactors){try{factors.push(...CFModuleRadarFactors({dates,store}));}catch(e){}}/* overall score = weighted blend of the signals we actually have */let ws=0,wt=0;factors.forEach(f=>{if(f.noData)return;ws+=f.risk*f.weight;wt+=f.weight;});const overall=wt?Math.round(ws/wt):0;const cat=mfrCat(overall);/* per-day overall, for the headline trend sparkline */const overallSeries=dates.map(ds=>{let a=0,b=0;MFR_FACTORS.forEach(f=>{const r=dayRisk(f.key,ds);if(r==null)return;a+=r*f.weight;b+=f.weight;});return b?a/b:null;}).filter(v=>v!=null);/* the named pattern */const drivers=factors.filter(f=>!f.noData&&f.risk>=40).sort((a,b)=>b.risk-a.risk);const names=drivers.slice(0,3).map(f=>f.label.toLowerCase());const list=names.length===1?names[0]:names.length===2?`${names[0]} and ${names[1]}`:`${names[0]}, ${names[1]} and ${names[2]}`;let insight;if(!dates.length)insight=tr('Log your first day to switch on your radar.');else if(cat==='high')insight=trf('Pattern in your log — {list} have been running high lately. Worth a conversation with your doctor.',{list});else if(cat==='watch')insight=drivers.length?trf('A few things are trending up in your log: {list}. Worth keeping an eye on.',{list}):tr('Holding steady — keep an eye on the days ahead.');else insight=tr('No strong pattern in your log right now — your recent days look steady. \uD83C\uDF3F');const flare=dates.length?(store[dates[dates.length-1]]||{}).flare==='Yes':false;/* badStreak — how many of the MOST RECENT logged days, in a row, sat at
     Elevated/High overall risk (≥ FR_SHOW). This is the "10 days of a bad
     trend" the doctor radar gates on. We walk EVERY logged day (not just the
     last 7) from newest backwards, stopping at the first good/empty day. */const allDates=Object.keys(store).filter(d=>d<=today&&cfDayLogged(store[d])).sort();const dayOverall=ds=>{let a=0,b=0;MFR_FACTORS.forEach(f=>{const r=dayRisk(f.key,ds);if(r==null)return;a+=r*f.weight;b+=f.weight;});return b?a/b:null;};let badStreak=0;for(let i=allDates.length-1;i>=0;i--){const r=dayOverall(allDates[i]);if(r!=null&&r>=FR_SHOW)badStreak++;else break;}return{factors,overall,cat,insight,overallSeries,driverCount:drivers.length,days:dates.length,flare,badStreak};}/* live recompute: re-read whenever the diary changes (check-in, dose taken…) */function useMyRadar(){const[data,setData]=useFR(()=>mfrCompute());React.useEffect(()=>{const refresh=()=>setData(mfrCompute());window.addEventListener('storage',refresh);const onVis=()=>{if(!document.hidden)refresh();};document.addEventListener('visibilitychange',onVis);const id=setInterval(refresh,2500);return()=>{window.removeEventListener('storage',refresh);document.removeEventListener('visibilitychange',onVis);clearInterval(id);};},[]);return data;}/* live read of the patient's incoming consult invites */function useMyInvites(){const[inv,setInv]=useFR(()=>cfMyInvites());React.useEffect(()=>{const r=()=>setInv(cfMyInvites());window.addEventListener('storage',r);const onVis=()=>{if(!document.hidden)r();};document.addEventListener('visibilitychange',onVis);const id=setInterval(r,2500);return()=>{window.removeEventListener('storage',r);document.removeEventListener('visibilitychange',onVis);clearInterval(id);};},[]);return inv;}/* the invitation card shown at the top of My Flare Radar when a doctor has
   reached out from their radar. */function MfrInviteBanner({invites,onBook}){useT();if(!invites||!invites.length)return null;const inv=invites[0];const extra=invites.length-1;const accent='#46e07e';return/*#__PURE__*/React.createElement("div",{style:{display:'flex',alignItems:'center',gap:11,margin:'0 0 14px',padding:'12px 13px',borderRadius:16,background:'linear-gradient(180deg, rgba(70,224,126,.16), rgba(70,224,126,.07))',border:'1px solid rgba(70,224,126,.34)'}},/*#__PURE__*/React.createElement("div",{style:{width:38,height:38,borderRadius:12,flex:'none',display:'flex',alignItems:'center',justifyContent:'center',background:'rgba(70,224,126,.18)',color:accent,boxShadow:'inset 0 0 0 1px rgba(70,224,126,.4)'}},Ic.cal({width:18,height:18})),/*#__PURE__*/React.createElement("div",{style:{flex:1,minWidth:0}},/*#__PURE__*/React.createElement("div",{style:{fontSize:13,fontWeight:800,color:'#eafff0',letterSpacing:'-.01em'}},trf('{dr} invited you to a consult',{dr:inv.fromName})),/*#__PURE__*/React.createElement("div",{style:{fontSize:11.5,fontWeight:600,color:'rgba(223,240,212,.72)',lineHeight:1.4,marginTop:2}},tr('They saw your flare risk on the radar and want to check in.'),extra>0?' '+trf('+{n} more',{n:extra}):'')),/*#__PURE__*/React.createElement("div",{style:{display:'flex',flexDirection:'column',gap:6,flex:'none'}},/*#__PURE__*/React.createElement("button",{className:"fr-btn",style:{padding:'7px 14px',fontSize:12},onClick:()=>{if(onBook)onBook(inv);}},tr('Book')),/*#__PURE__*/React.createElement("button",{className:"fr-btn ghost",style:{padding:'6px 14px',fontSize:11.5},onClick:()=>cfDismissInvite(inv.fromUid)},tr('Dismiss'))));}/* small ring gauge for the headline score *//* AUDIT1 §10 — MfrGauge removed (S17: defined, never used) *//* ===================================================================
   My Flare Radar card
   =================================================================== */function MyFlareRadar({onOpenJournal,onOpenMeds,onBook}){useT();const data=useMyRadar();const invites=useMyInvites();const{factors,overall,cat,insight,overallSeries,driverCount,days}=data;const plotted=factors.filter(f=>!f.noData);const counts=factors.reduce((a,f)=>{a[f.cat]=(a[f.cat]||0)+1;return a;},{high:0,watch:0,calm:0});const ranked=[...factors].sort((a,b)=>(b.noData?-1:b.risk)-(a.noData?-1:a.risk));const[sel,setSel]=useFR(ranked[0].key);const[sheet,setSheet]=useFR(false);const selected=factors.find(f=>f.key===sel)||factors[0];/* radar privacy: am I visible to doctors? (kept in sync with Settings) */const[radarVis,setRadarVis]=useFR(()=>cfRadarVisible());React.useEffect(()=>{const r=()=>setRadarVis(cfRadarVisible());window.addEventListener('storage',r);return()=>window.removeEventListener('storage',r);},[]);const toggleRadarVis=()=>{const nv=!radarVis;setRadarVis(nv);cfSetRadarVisible(nv);};/* teleconsult not live → this stays OFF and tapping opens the same
     "coming soon" sheet as Settings, never flipping the flag */const[radarSoon,setRadarSoon]=useFR(false);const RadarComingSoonSheet=window.RadarComingSoonSheet;if(!days){return/*#__PURE__*/React.createElement("div",{className:"fr-card"},/*#__PURE__*/React.createElement("div",{className:"fr-h"},/*#__PURE__*/React.createElement("div",{style:{display:'flex',alignItems:'center',gap:9,minWidth:0}},/*#__PURE__*/React.createElement("span",{className:"fr-scope-ic"},Ic.pulse({width:17,height:17})),/*#__PURE__*/React.createElement("div",{style:{minWidth:0}},/*#__PURE__*/React.createElement("div",{className:"fr-title"},tr('Flare Radar')),/*#__PURE__*/React.createElement("div",{className:"fr-sub"},tr('One live picture of what you log'))))),/*#__PURE__*/React.createElement(MfrInviteBanner,{invites:invites,onBook:onBook}),/*#__PURE__*/React.createElement("div",{className:"fr-scope",style:{opacity:.5}},/*#__PURE__*/React.createElement("span",{className:"fr-ring",style:{inset:'6%'}}),/*#__PURE__*/React.createElement("span",{className:"fr-ring",style:{inset:'26%'}}),/*#__PURE__*/React.createElement("span",{className:"fr-ring",style:{inset:'46%'}}),/*#__PURE__*/React.createElement("span",{className:"fr-cross fr-cross-h"}),/*#__PURE__*/React.createElement("span",{className:"fr-cross fr-cross-v"}),/*#__PURE__*/React.createElement("span",{className:"fr-center"})),/*#__PURE__*/React.createElement("div",{className:"fr-foot",style:{marginTop:16}},Ic.bolt({width:13,height:13}),tr('Log your first day in the Journal and your radar comes alive — one picture of everything you track.')),/*#__PURE__*/React.createElement("div",{className:"fr-actions",style:{marginTop:13}},/*#__PURE__*/React.createElement("button",{className:"fr-btn",onClick:onOpenJournal},Ic.spark({width:15,height:15})," ",tr('Start my Journal'))));}return/*#__PURE__*/React.createElement("div",{className:"fr-card",style:{padding:"17px",margin:"0px -15px"}},/*#__PURE__*/React.createElement("div",{className:"fr-h",style:{marginBottom:6,justifyContent:'center'}},/*#__PURE__*/React.createElement("div",{className:"fr-title",style:{textAlign:'center'}},tr('Flare Radar'))),/*#__PURE__*/React.createElement("div",{className:"fr-sub",style:{marginBottom:7,whiteSpace:'normal',overflow:'visible',textAlign:'center'}},tr('Reading the days you log')),/*#__PURE__*/React.createElement(MfrInviteBanner,{invites:invites,onBook:onBook}),/*#__PURE__*/React.createElement("div",{style:{display:'flex',justifyContent:'flex-start',marginTop:4}},/*#__PURE__*/React.createElement("span",{className:"fr-live"},/*#__PURE__*/React.createElement("span",{className:"fr-livedot"}),tr('Live'))),/*#__PURE__*/React.createElement("div",{className:"fr-scope",style:{maxWidth:'none'}},/*#__PURE__*/React.createElement("span",{className:"fr-ring",style:{inset:'6%'}}),/*#__PURE__*/React.createElement("span",{className:"fr-ring",style:{inset:'26%'}}),/*#__PURE__*/React.createElement("span",{className:"fr-ring",style:{inset:'46%'}}),/*#__PURE__*/React.createElement("span",{className:"fr-cross fr-cross-h"}),/*#__PURE__*/React.createElement("span",{className:"fr-cross fr-cross-v"}),/*#__PURE__*/React.createElement("span",{className:"fr-sweep"}),/*#__PURE__*/React.createElement("span",{className:"fr-center",style:{background:MFR_COLOR[cat],boxShadow:`0 0 10px ${MFR_COLOR[cat]}`}}),/*#__PURE__*/React.createElement("span",{className:"fr-bull",style:{color:hexa(MFR_COLOR[cat],.8),fontSize:11,letterSpacing:'.16em'}},tr('FLARE')),plotted.map(f=>{const{x,y}=frPlot({seed:'mfr-'+f.key,risk:f.risk},0,plotted.length);const on=f.key===sel;const dotCat=f.cat==='high'?'urgent':f.cat==='watch'?'watch':'stable';return/*#__PURE__*/React.createElement("button",{key:f.key,className:'fr-dot '+dotCat+(on?' on':''),onClick:()=>setSel(f.key),"aria-label":tr(f.label),style:{left:x+'%',top:y+'%','--frc':MFR_COLOR[f.cat]}},on&&/*#__PURE__*/React.createElement("span",{className:"fr-dot-name",style:{color:MFR_COLOR[f.cat],fontSize:12}},tr(f.label)));})),/*#__PURE__*/React.createElement("div",{className:"fr-pri",key:selected.key,style:{marginTop:15}},/*#__PURE__*/React.createElement("div",{className:"mfr-fhead"},/*#__PURE__*/React.createElement("div",{className:"mfr-ic",style:{color:MFR_COLOR[selected.cat],background:hexa(MFR_COLOR[selected.cat],.14),boxShadow:`inset 0 0 0 1px ${hexa(MFR_COLOR[selected.cat],.4)}`}},selected.icon({width:22,height:22})),/*#__PURE__*/React.createElement("div",{className:"mfr-fmeta",style:{display:'flex',flexWrap:'wrap',alignItems:'baseline',columnGap:10,rowGap:5}},/*#__PURE__*/React.createElement("div",{className:"mfr-ftitle",style:{flex:'1 1 auto',minWidth:0}},/*#__PURE__*/React.createElement("span",{className:"fr-pri-name",style:FR_WORDS},tr(selected.label))),/*#__PURE__*/React.createElement("div",{className:"mfr-fmetric",style:{flex:'0 1 auto',maxWidth:'100%'}},/*#__PURE__*/React.createElement("span",{className:"mfr-fpct",style:{...FR_WORDS,lineHeight:1.1,color:selected.noData?'rgba(223,240,212,.5)':MFR_COLOR[selected.cat],fontSize:selected.noData?undefined:19,letterSpacing:selected.noData?undefined:'-.01em'}},selected.noData?'—':tr(MFR_FLABEL[selected.cat])),selected.noData&&/*#__PURE__*/React.createElement("span",{className:"mfr-fpctlab"},tr('not tracked'))))),selected.reading&&/*#__PURE__*/React.createElement("div",{className:"fr-pri-reason mfr-freading"},selected.reading),selected.spark.length>1&&/*#__PURE__*/React.createElement("div",{className:"mfr-fspark"},/*#__PURE__*/React.createElement(FrSpark,{data:selected.spark,color:MFR_COLOR[selected.cat],w:300,h:30})),/*#__PURE__*/React.createElement("div",{className:"fr-actions"},/*#__PURE__*/React.createElement("button",{className:"btn3d dark",onClick:()=>setSheet(true),style:{flex:1,fontSize:13,fontWeight:800,borderRadius:13,padding:'11px 10px',gap:7}},Ic.pulse({width:15,height:15})," ",tr('Full breakdown')))),/*#__PURE__*/React.createElement("button",{className:"mfr-vis",onClick:()=>setRadarSoon(true),role:"switch","aria-checked":false,style:{flexDirection:'column',alignItems:'stretch',gap:10}},/*#__PURE__*/React.createElement("span",{style:{display:'flex',alignItems:'center',justifyContent:'space-between',gap:11}},/*#__PURE__*/React.createElement("span",{className:"mfr-vis-ic"},Ic.lock({width:16,height:16})),/*#__PURE__*/React.createElement("span",{className:"mfr-sw"},/*#__PURE__*/React.createElement("span",{className:"mfr-sw-k"}))),/*#__PURE__*/React.createElement("span",{className:"mfr-vis-txt"},/*#__PURE__*/React.createElement("span",{className:"mfr-vis-t"},tr('Appear on my doctor’s radar')))),sheet&&/*#__PURE__*/React.createElement(MyFlareRadarSheet,{data:data,onClose:()=>setSheet(false),onFocus:k=>{setSel(k);setSheet(false);},onOpenJournal:onOpenJournal}),radarSoon&&RadarComingSoonSheet&&/*#__PURE__*/React.createElement(SheetPortal,null,/*#__PURE__*/React.createElement(RadarComingSoonSheet,{onClose:()=>setRadarSoon(false)})));}function hexa(hex,a){const n=hex.replace('#','');return`rgba(${parseInt(n.slice(0,2),16)},${parseInt(n.slice(2,4),16)},${parseInt(n.slice(4,6),16)},${a})`;}/* full ranked breakdown of every signal */function MyFlareRadarSheet({data,onClose,onFocus,onOpenJournal}){useT();const ranked=[...data.factors].sort((a,b)=>(a.noData?-1:a.risk)<(b.noData?-1:b.risk)?1:-1);return/*#__PURE__*/React.createElement(SheetPortal,null,/*#__PURE__*/React.createElement("div",{className:"sheet-backdrop",onClick:onClose},/*#__PURE__*/React.createElement("div",{className:"sheet",onClick:e=>e.stopPropagation(),style:{maxHeight:'96%',display:'flex',flexDirection:'column'}},/*#__PURE__*/React.createElement("div",{className:"sheet-grab",style:{flex:'none',margin:'6px auto 8px'}}),/*#__PURE__*/React.createElement("div",{style:{display:'flex',alignItems:'center',gap:10,marginBottom:4,flex:'none'}},/*#__PURE__*/React.createElement("span",{className:"med-chip c-coral",style:{width:38,height:38,borderRadius:12,flex:'none'}},Ic.pulse({width:18,height:18})),/*#__PURE__*/React.createElement("div",{style:{flex:1,minWidth:0}},/*#__PURE__*/React.createElement("div",{style:{fontSize:17,fontWeight:800,color:'var(--ink)',letterSpacing:'-.01em'}},tr('Flare Radar'))),/*#__PURE__*/React.createElement("button",{"aria-label":tr('Close'),className:"btn3d soft round",onClick:onClose,style:{width:38,height:38,flex:'none'}},Ic.x({width:17,height:17}))),/*#__PURE__*/React.createElement("p",{className:"muted",style:{flex:'none',fontSize:11.5,fontWeight:600,lineHeight:1.5,textAlign:'center',margin:'4px 0 6px',padding:'9px 12px',borderRadius:12,background:'rgba(120,140,115,.09)',border:'1px solid rgba(120,140,115,.2)'}},tr('These are personal things you can track — not medical advice. Talk to your doctor before changing anything about your treatment.')),/*#__PURE__*/React.createElement("div",{className:"no-scrollbar",style:{flex:'1 1 auto',minHeight:0,overflowY:'auto',margin:'0 -2px',padding:'6px 2px 2px'}},ranked.map((f,i)=>{const col=MFR_COLOR[f.cat];return/*#__PURE__*/React.createElement("div",{key:f.key,className:"fr-row"},/*#__PURE__*/React.createElement("span",{className:"fr-rank"},i+1),/*#__PURE__*/React.createElement("button",{onClick:()=>onFocus(f.key),className:"fr-row-main","aria-label":tr(f.label)},/*#__PURE__*/React.createElement("div",{style:{flex:1,minWidth:0}},/*#__PURE__*/React.createElement("div",{className:"mfr-row-head",style:{display:'flex',flexWrap:'wrap',alignItems:'center',columnGap:7,rowGap:4}},/*#__PURE__*/React.createElement("span",{className:"mfr-row-name",style:{...FR_WORDS,minWidth:0,fontSize:14,fontWeight:800,color:'var(--ink)',lineHeight:1.25}},tr(f.label)),/*#__PURE__*/React.createElement("span",{className:"fr-tag light",style:{...FR_WORDS,whiteSpace:'nowrap',color:col,borderColor:col}},tr(MFR_FLABEL[f.cat]))),/*#__PURE__*/React.createElement("div",{style:{fontSize:11.5,fontWeight:600,color:'var(--muted)',margin:'3px 0 6px',lineHeight:1.45,display:'-webkit-box',WebkitBoxOrient:'vertical',WebkitLineClamp:4,overflow:'hidden'}},tr(f.tip)),/*#__PURE__*/React.createElement("div",{style:{display:'flex',alignItems:'center',gap:9}},/*#__PURE__*/React.createElement(FrRiskMeter,{risk:f.noData?0:f.risk,cat:f.cat,color:col}),f.noData&&/*#__PURE__*/React.createElement("span",{style:{fontSize:11,fontWeight:800,color:col,flex:'none'}},"\u2014")))));}),/*#__PURE__*/React.createElement("button",{className:"btn3d",onClick:()=>{onClose();onOpenJournal&&onOpenJournal();},style:{width:'100%',fontSize:14,fontWeight:700,borderRadius:18,padding:'13px',marginTop:14,gap:8}},Ic.spark({width:17,height:17})," ",tr('Update today\u2019s Journal')),/*#__PURE__*/React.createElement("p",{className:"muted",style:{fontSize:11.5,textAlign:'center',margin:'12px 10px 4px',lineHeight:1.5}},tr('Your radar reflects every signal in your journal except the flare question, giving most weight to the day-to-day lifestyle you log — sleep, smoking, alcohol, substances, movement, sun, mindset and the people around you. It visualizes your own entries; it never diagnoses or prescribes.'))))));}Object.assign(window,{FlareRadar,FlareRadarSheet,FlareRadarPatientSheet,cfDocPanel,FR_COLOR,FR_LABEL,MyFlareRadar,mfrCompute,cfSendRadarInvite,cfMyInvites,cfDismissInvite,cfRadarVisible,cfSetRadarVisible});
})();
}catch(e){cfFallo(e)}
try{
(function(){function _extends(){return _extends=Object.assign?Object.assign.bind():function(n){for(var e=1;e<arguments.length;e++){var t=arguments[e];for(var r in t)({}).hasOwnProperty.call(t,r)&&(n[r]=t[r]);}return n;},_extends.apply(null,arguments);}/* ===================================================================
   VIDEO CALL — a 30-minute consultation between a patient and a doctor.
   • The LOCAL participant's real camera is shown (getUserMedia) in a
     small self-view; permission is requested on open. If denied/blocked
     we gracefully fall back to the user's avatar.
   • The REMOTE participant (the other party) is represented by their
     avatar on a calm forest backdrop — no fake peer stream.
   • A visible 30:00 timer counts down; controls toggle mic/camera and
     end the call. Ending (or the timer hitting 0) shows a warm close.
   Used by BOTH spaces: patients join from a paid appointment, doctors
   join from their dashboard. Layout uses logical props → mirrors in RTL.
   =================================================================== */const{useState:useVC,useEffect:useVCE,useRef:useVCR}=React;const CF_CALL_SECONDS=30*60;const MicIc=p=>/*#__PURE__*/React.createElement("svg",_extends({viewBox:"0 0 24 24",width:"24",height:"24",fill:"none",stroke:"currentColor",strokeWidth:"2",strokeLinecap:"round",strokeLinejoin:"round"},p),/*#__PURE__*/React.createElement("rect",{x:"9",y:"3",width:"6",height:"11",rx:"3"}),/*#__PURE__*/React.createElement("path",{d:"M5 11a7 7 0 0 0 14 0M12 18v3"}));const MicOffIc=p=>/*#__PURE__*/React.createElement("svg",_extends({viewBox:"0 0 24 24",width:"24",height:"24",fill:"none",stroke:"currentColor",strokeWidth:"2",strokeLinecap:"round",strokeLinejoin:"round"},p),/*#__PURE__*/React.createElement("path",{d:"M9 9v-3a3 3 0 0 1 6 0v5M15 12.3A3 3 0 0 1 9 12v-1M5 11a7 7 0 0 0 10.5 6.1M19 11a7 7 0 0 1-.5 2.6M12 18v3"}),/*#__PURE__*/React.createElement("path",{d:"M3 3l18 18"}));const CamIc=p=>/*#__PURE__*/React.createElement("svg",_extends({viewBox:"0 0 24 24",width:"24",height:"24",fill:"none",stroke:"currentColor",strokeWidth:"2",strokeLinecap:"round",strokeLinejoin:"round"},p),/*#__PURE__*/React.createElement("rect",{x:"3",y:"6",width:"13",height:"12",rx:"2.5"}),/*#__PURE__*/React.createElement("path",{d:"M16 10l5-3v10l-5-3z"}));const CamOffIc=p=>/*#__PURE__*/React.createElement("svg",_extends({viewBox:"0 0 24 24",width:"24",height:"24",fill:"none",stroke:"currentColor",strokeWidth:"2",strokeLinecap:"round",strokeLinejoin:"round"},p),/*#__PURE__*/React.createElement("path",{d:"M16 16H5a2 2 0 0 1-2-2V8M7.5 6H14a2 2 0 0 1 2 2v3l5-3v8M3 3l18 18"}));const EndIc=p=>/*#__PURE__*/React.createElement("svg",_extends({viewBox:"0 0 24 24",width:"26",height:"26",fill:"currentColor"},p),/*#__PURE__*/React.createElement("path",{d:"M12 9c-2 0-3.9.3-5.6.9-.6.2-1 .8-1 1.4v2.1c0 .5.3 1 .8 1.2l2.3.9c.5.2 1.1 0 1.4-.4l1-1.6c1.4-.3 2.8-.3 4.2 0l1 1.6c.3.5.9.6 1.4.4l2.3-.9c.5-.2.8-.7.8-1.2v-2.1c0-.6-.4-1.2-1-1.4C15.9 9.3 14 9 12 9z",transform:"rotate(135 12 12)"}));const ShareDocIc=p=>/*#__PURE__*/React.createElement("svg",_extends({viewBox:"0 0 24 24",width:"24",height:"24",fill:"none",stroke:"currentColor",strokeWidth:"2",strokeLinecap:"round",strokeLinejoin:"round"},p),/*#__PURE__*/React.createElement("path",{d:"M13 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-8"}),/*#__PURE__*/React.createElement("path",{d:"M17 8V2.5L22 7"}),/*#__PURE__*/React.createElement("path",{d:"M17 8h-3.5"}),/*#__PURE__*/React.createElement("path",{d:"M9 13h5M9 17h3"}));const fmtClock=s=>`${Math.floor(s/60)}:${String(s%60).padStart(2,'0')}`;function CFVideoCall({peer,viewerRole,onClose,receipt}){useT();peer=peer||{};const isDoctor=viewerRole==='doctor';const peerSeed=peer.seed||'pt-'+String(peer.name||'patient').toLowerCase().replace(/[^a-z0-9]+/g,'-');const rtl=!!(window.I18n&&I18n.isRTL&&I18n.isRTL());const videoRef=useVCR(null);const streamRef=useVCR(null);const[phase,setPhase]=useVC('connecting');/* connecting | live | ended */const[camOn,setCamOn]=useVC(true);const[micOn,setMicOn]=useVC(true);const[camReady,setCamReady]=useVC(false);const[camErr,setCamErr]=useVC(false);const[secs,setSecs]=useVC(CF_CALL_SECONDS);const[docShared,setDocShared]=useVC(false);/* patient sent their export */const[docDismissed,setDocDismissed]=useVC(false);const[docPreview,setDocPreview]=useVC(false);/* viewing the shared doc in-call */const[savedRec,setSavedRec]=useVC(null);/* the saved consultation record */const[reportPhase,setReportPhase]=useVC('building');/* building | ready */const[reportOpen,setReportOpen]=useVC(false);/* full report viewer after the call */const[endedDl,setEndedDl]=useVC('idle');/* patient → share their downloaded export with the doctor, mid-call */const[shareOpen,setShareOpen]=useVC(false);const[shareState,setShareState]=useVC('idle');/* idle | sending | sent */const[shareView,setShareView]=useVC(false);/* patient re-viewing what they sent */const[shareErr,setShareErr]=useVC(false);/* CFReport said ok:false — honest error, no fake "sent" */const shareRef=useVCR(null);/* the rendered PdfDocument to serialize (UX12) *//* the health report is FREE for everyone (founder, 26 Jul 2026) — no gate */const openShare=()=>{setShareErr(false);setShareOpen(true);};const savedOnce=useVCR(false);/* the export the patient will send: their last downloaded report, or a
     sensible default summary if they haven't downloaded one yet */const shareDoc=React.useMemo(()=>{const e=window.CF_loadLastExport&&CF_loadLastExport()||null;if(e&&Array.isArray(e.selKeys)&&e.selKeys.length)return e;const keys=['health','food',...(window.LIFE||[]).map(p=>p.key)];return{selKeys:keys,range:'Last 30 Days',days:30,file:window.cfReportFilename?cfReportFilename('Chronic-Friends-Report'):'Chronic-Friends-Report.pdf',at:null};},[shareOpen]);/* the real account behind this peer, when there is one — a doctor may only
     ever see records that belong to a real patient account (consults.jsx) */const peerUid=peer.uid||(/^pat:/.test(String(peer.seed||''))?peer.seed:null);const sharedRec=React.useMemo(()=>({patientUid:peerUid,patient:peer.name,sharedExport:{selKeys:['health','food',...(window.LIFE||[]).map(p=>p.key)],range:'Last 30 Days',days:30}}),[]);const sharedData=window.coSharedPatientData?coSharedPatientData(sharedRec):null;/* request the real camera + mic on mount */useVCE(()=>{let active=true;const md=navigator.mediaDevices;if(!md||!md.getUserMedia){setCamErr(true);const tt=setTimeout(()=>active&&setPhase('live'),1100);return()=>{active=false;clearTimeout(tt);};}md.getUserMedia({video:{facingMode:'user'},audio:true}).then(s=>{if(!active){s.getTracks().forEach(t=>t.stop());return;}streamRef.current=s;if(videoRef.current){videoRef.current.srcObject=s;videoRef.current.play&&videoRef.current.play().catch(()=>{});}setCamReady(true);setTimeout(()=>active&&setPhase('live'),1100);}).catch(()=>{if(!active)return;setCamErr(true);setTimeout(()=>active&&setPhase('live'),1100);});return()=>{active=false;const s=streamRef.current;if(s)s.getTracks().forEach(t=>t.stop());};},[]);/* keep the <video> wired if it remounts (cam toggled back on) */useVCE(()=>{if(videoRef.current&&streamRef.current&&camOn){videoRef.current.srcObject=streamRef.current;videoRef.current.play&&videoRef.current.play().catch(()=>{});}},[camOn,phase]);/* countdown */useVCE(()=>{if(phase!=='live')return;const id=setInterval(()=>setSecs(x=>{if(x<=1){clearInterval(id);setTimeout(()=>setPhase('ended'),400);return 0;}return x-1;}),1000);return()=>clearInterval(id);},[phase]);/* the patient shares their Chronic Friends export a little into the call
     (doctor view) — only ever announced when there is a REAL shared report
     behind it; with nothing real to show, no banner is drawn at all */useVCE(()=>{if(phase!=='live'||!isDoctor||docShared||!sharedData)return;const t=setTimeout(()=>setDocShared(true),6500);return()=>clearTimeout(t);},[phase]);/* on end (doctor): record the visit + generate the report once */useVCE(()=>{if(phase!=='ended'||!isDoctor||savedOnce.current)return;savedOnce.current=true;const dur=Math.max(60,CF_CALL_SECONDS-secs);const rec=window.cfSaveConsult?cfSaveConsult({name:peer.name,photo:peer.photo,seed:peerSeed,uid:peerUid,reason:peer.reason,sharedExport:sharedData?sharedRec.sharedExport:null},dur):null;setSavedRec(rec);const t=setTimeout(()=>setReportPhase('ready'),2000);return()=>clearTimeout(t);},[phase]);/* on end (patient): record the consultation into the patient's own history,
     so it appears under "Past consultations" with the doctor's report. */useVCE(()=>{if(phase!=='ended'||isDoctor||savedOnce.current)return;savedOnce.current=true;const dur=Math.max(60,CF_CALL_SECONDS-secs);if(window.cfSavePatientConsult)cfSavePatientConsult({name:peer.name,photo:peer.photo,seed:peer.seed,specialty:peer.specialty,reason:peer.reason,/* only recorded as shared when they really pressed Share in the call */sharedExport:shareState==='sent'?{selKeys:shareDoc.selKeys,range:shareDoc.range,days:shareDoc.days,file:shareDoc.file}:null},dur);},[phase]);const toggleMic=()=>{const s=streamRef.current;const next=!micOn;setMicOn(next);if(s)s.getAudioTracks().forEach(t=>{t.enabled=next;});};const toggleCam=()=>{const s=streamRef.current;const next=!camOn;setCamOn(next);if(s)s.getVideoTracks().forEach(t=>{t.enabled=next;});};const endCall=()=>{const s=streamRef.current;if(s)s.getTracks().forEach(t=>t.stop());setPhase('ended');};const color=peer.color||'#3f8a3f';const elapsed=CF_CALL_SECONDS-secs;const warn=secs<=120&&phase==='live';const Back=Ic.chevL;/* turns round by itself in Arabic (RTL1, icons.jsx) *//* ----- ended screen ----- */if(phase==='ended'){return/*#__PURE__*/React.createElement("div",{className:"vc-stage",style:{alignItems:'center',justifyContent:'center',padding:'34px 28px',textAlign:'center',gap:0,overflowY:'auto'},dir:rtl?'rtl':'ltr'},/*#__PURE__*/React.createElement("div",{style:{width:78,height:78,borderRadius:'50%',display:'flex',alignItems:'center',justifyContent:'center',marginBottom:18,background:'rgba(57,255,20,.16)',border:'1px solid rgba(57,255,20,.5)',color:'var(--doc-fluo)'}},Ic.check({width:38,height:38})),/*#__PURE__*/React.createElement("div",{style:{fontSize:23,fontWeight:800,letterSpacing:'-.01em'}},tr('Call ended')),/*#__PURE__*/React.createElement("div",{style:{fontSize:14,fontWeight:500,color:'rgba(223,240,212,.82)',marginTop:8,lineHeight:1.5,maxWidth:280}},isDoctor?trf('Thank you, your {min}-minute consultation with {name} is complete.',{min:30,name:peer.name||tr('your patient')}):trf('Take care! Your {min}-minute consultation with {name} is complete.',{min:30,name:peer.name||tr('your doctor')})),/*#__PURE__*/React.createElement("div",{style:{display:'flex',alignItems:'center',gap:8,marginTop:18,padding:'9px 16px',borderRadius:30,background:'rgba(8,24,14,.5)',border:'1px solid rgba(255,255,255,.14)',fontSize:13,fontWeight:700}},Ic.clock({width:16,height:16,style:{opacity:.8}})," ",trf('{t} on the call',{t:fmtClock(Math.max(CF_CALL_SECONDS-secs,1))})),!isDoctor&&receipt&&/*#__PURE__*/React.createElement(React.Fragment,null,/*#__PURE__*/React.createElement("div",{style:{display:'flex',alignItems:'center',gap:8,marginTop:12,padding:'9px 16px',borderRadius:30,background:'rgba(57,255,20,.12)',border:'1px solid rgba(57,255,20,.4)',color:'#eafff0',fontSize:12.5,fontWeight:800,maxWidth:'100%'}},Ic.check({width:15,height:15})," ",/*#__PURE__*/React.createElement("span",{style:{minWidth:0}},trf('Paid with card •••• {n}',{n:receipt.last4||'0000'})," \xB7 ",receipt.fee)),/*#__PURE__*/React.createElement("div",{style:{fontSize:11,fontWeight:600,color:'rgba(223,240,212,.62)',marginTop:7}},tr('Charged when your visit started')," \xB7 ",tr('Receipt emailed'))),isDoctor&&reportPhase==='building'&&/*#__PURE__*/React.createElement("div",{className:"vc-report-card",style:{marginTop:20,padding:'16px 16px'}},/*#__PURE__*/React.createElement("div",{style:{display:'flex',alignItems:'center',gap:11,marginBottom:13}},/*#__PURE__*/React.createElement("span",{className:"cf-spin",style:{width:20,height:20,borderRadius:'50%',border:'2.5px solid rgba(57,255,20,.3)',borderTopColor:'var(--doc-fluo)',display:'inline-block',flex:'none'}}),/*#__PURE__*/React.createElement("div",{style:{textAlign:'start'}},/*#__PURE__*/React.createElement("div",{style:{fontSize:14,fontWeight:800,color:'#fff'}},tr('Generating consultation report…')),/*#__PURE__*/React.createElement("div",{style:{fontSize:11.5,fontWeight:600,color:'rgba(223,240,212,.6)',marginTop:2}},tr('Merging the patient export')))),/*#__PURE__*/React.createElement("div",{style:{display:'flex',flexDirection:'column',gap:7}},/*#__PURE__*/React.createElement("div",{className:"vc-buildline"}),/*#__PURE__*/React.createElement("div",{className:"vc-buildline",style:{width:'78%'}}))),isDoctor&&reportPhase==='ready'&&savedRec&&/*#__PURE__*/React.createElement("div",{className:"vc-report-card",style:{marginTop:20}},/*#__PURE__*/React.createElement("div",{className:"vc-report-top"},window.ReportThumb?/*#__PURE__*/React.createElement(ReportThumb,null):null,/*#__PURE__*/React.createElement("div",{style:{flex:1,minWidth:0}},/*#__PURE__*/React.createElement("div",{style:{display:'inline-flex',alignItems:'center',gap:6,fontSize:10,fontWeight:800,letterSpacing:'.06em',textTransform:'uppercase',color:'var(--doc-fluo)',whiteSpace:'nowrap'}},/*#__PURE__*/React.createElement("span",{style:{width:6,height:6,borderRadius:'50%',background:'var(--doc-fluo)',flex:'none'}}),tr('Report ready')),/*#__PURE__*/React.createElement("div",{style:{fontSize:14.5,fontWeight:800,color:'#fff',marginTop:3}},tr('Consultation report')),/*#__PURE__*/React.createElement("div",{style:{fontSize:11.5,fontWeight:600,color:'rgba(223,240,212,.62)',marginTop:2}},tr('Saved to your history')))),/*#__PURE__*/React.createElement("div",{className:"vc-report-btns"},/*#__PURE__*/React.createElement("button",{className:"vc-rb-view",onClick:()=>setReportOpen(true)},Ic.eye({width:16,height:16})," ",tr('View report')),/*#__PURE__*/React.createElement("button",{className:"vc-rb-dl",onClick:()=>{if(endedDl!=='idle')return;setEndedDl('working');setTimeout(()=>{setEndedDl('done');setTimeout(()=>setEndedDl('idle'),2000);},1200);}},endedDl==='working'?/*#__PURE__*/React.createElement("span",{className:"cf-spin",style:{width:15,height:15,borderRadius:'50%',border:'2px solid rgba(255,255,255,.35)',borderTopColor:'#fff',display:'inline-block'}}):endedDl==='done'?Ic.check({width:16,height:16}):Ic.download({width:16,height:16}),endedDl==='done'?tr('Saved'):tr('Download')))),isDoctor&&reportPhase==='ready'&&/*#__PURE__*/React.createElement("div",{style:{display:'flex',alignItems:'center',gap:8,marginTop:12,padding:'9px 16px',borderRadius:30,background:'rgba(57,255,20,.12)',border:'1px solid rgba(57,255,20,.4)',color:'#eafff0',fontSize:13,fontWeight:800}},Ic.check({width:15,height:15})," ",trf('{fee} added to your earnings',{fee:'$79'})),!isDoctor&&/*#__PURE__*/React.createElement("div",{style:{marginTop:22}},/*#__PURE__*/React.createElement("div",{style:{fontSize:12.5,fontWeight:700,color:'rgba(223,240,212,.7)',marginBottom:9}},tr('How was your consultation?')),/*#__PURE__*/React.createElement(CallRating,null)),/*#__PURE__*/React.createElement("button",{className:"doc-btn block",onClick:onClose,style:{marginTop:22,maxWidth:300,background:'#fff',color:'var(--doc-accent-deep)',flex:'none'}},tr('Done')),reportOpen&&savedRec&&window.ConsultPdfViewer&&/*#__PURE__*/React.createElement(ConsultPdfViewer,{rec:savedRec,initial:"report",onClose:()=>setReportOpen(false)}));}/* ----- live / connecting ----- */return/*#__PURE__*/React.createElement("div",{className:"vc-stage",dir:rtl?'rtl':'ltr'},/*#__PURE__*/React.createElement("div",{className:"vc-remote"},/*#__PURE__*/React.createElement("div",{className:"vc-remote-portrait",style:{position:'relative',background:`radial-gradient(120% 120% at 50% 22%, ${color}, ${color})`}},/*#__PURE__*/React.createElement("span",null,peer.initials||(peer.name||'?').slice(0,2)),peer.photo&&/*#__PURE__*/React.createElement("img",{src:peer.photo,alt:"",style:{position:'absolute',inset:0,width:'100%',height:'100%',borderRadius:'50%',objectFit:'cover'}})),/*#__PURE__*/React.createElement("div",{style:{textAlign:'center'}},/*#__PURE__*/React.createElement("div",{style:{fontSize:20,fontWeight:800,letterSpacing:'-.01em'}},peer.name||tr('Connecting…')),peer.specialty&&/*#__PURE__*/React.createElement("div",{style:{fontSize:13,fontWeight:600,color:'rgba(223,240,212,.75)',marginTop:3}},tr(peer.specialty))),phase==='connecting'?/*#__PURE__*/React.createElement("div",{style:{display:'flex',alignItems:'center',gap:8,color:'rgba(223,240,212,.8)',fontSize:13,fontWeight:600}},/*#__PURE__*/React.createElement("span",{className:"cf-spin",style:{width:15,height:15,borderRadius:'50%',border:'2px solid rgba(255,255,255,.3)',borderTopColor:'#fff',display:'inline-block'}}),tr('Connecting securely…')):/*#__PURE__*/React.createElement("div",{style:{display:'flex',alignItems:'center',gap:7,color:'rgba(223,240,212,.85)',fontSize:12.5,fontWeight:700}},Ic.lock({width:13,height:13})," ",tr('End-to-end encrypted'))),/*#__PURE__*/React.createElement("div",{className:"vc-self"},camOn&&!camErr?/*#__PURE__*/React.createElement("video",{ref:videoRef,autoPlay:true,playsInline:true,muted:true}):/*#__PURE__*/React.createElement("div",{style:{width:'100%',height:'100%',display:'flex',flexDirection:'column',alignItems:'center',justifyContent:'center',gap:6,color:'rgba(234,253,227,.7)',textAlign:'center',padding:6}},/*#__PURE__*/React.createElement("span",{style:{color:'rgba(234,253,227,.55)'}},camErr?CamOffIc({width:24,height:24}):CamOffIc({width:24,height:24})),/*#__PURE__*/React.createElement("span",{style:{fontSize:9.5,fontWeight:700,lineHeight:1.3}},camErr?tr('Camera off'):tr('Camera off'))),/*#__PURE__*/React.createElement("span",{style:{position:'absolute',insetInlineStart:7,bottom:7,fontSize:9.5,fontWeight:800,color:'#fff',textShadow:'0 1px 3px rgba(0,0,0,.6)'}},tr('You'))),/*#__PURE__*/React.createElement("div",{className:"vc-topbar"},/*#__PURE__*/React.createElement("button",{className:"vc-ctrl",onClick:endCall,style:{width:42,height:42,background:'rgba(8,24,14,.5)'},"aria-label":tr('Minimize')},/*#__PURE__*/React.createElement(Back,{width:20,height:20})),/*#__PURE__*/React.createElement("div",{className:'vc-timer'+(warn?' warn':'')},/*#__PURE__*/React.createElement("span",{className:"doc-live-dot",style:warn?{background:'#ffd27a',boxShadow:'0 0 8px #ffd27a'}:null}),fmtClock(secs)),/*#__PURE__*/React.createElement("div",{style:{width:42}})),warn&&/*#__PURE__*/React.createElement("div",{style:{position:'absolute',insetInline:0,top:104,zIndex:4,display:'flex',justifyContent:'center',pointerEvents:'none'}},/*#__PURE__*/React.createElement("span",{style:{padding:'7px 14px',borderRadius:30,background:'rgba(8,24,14,.6)',border:'1px solid rgba(255,210,122,.4)',color:'#ffd27a',fontSize:12,fontWeight:700}},trf('{m} min remaining',{m:Math.ceil(secs/60)}))),isDoctor&&phase==='live'&&docShared&&!docDismissed&&/*#__PURE__*/React.createElement("div",{className:"vc-docin"},/*#__PURE__*/React.createElement("span",{className:"vc-docin-ic"},Ic.doc({width:19,height:19})),/*#__PURE__*/React.createElement("div",{style:{flex:1,minWidth:0}},/*#__PURE__*/React.createElement("div",{style:{fontSize:13,fontWeight:800,color:'#fff',whiteSpace:'nowrap',overflow:'hidden',textOverflow:'ellipsis'}},trf('{name} shared a document',{name:String(peer.name||tr('Patient')).split(' ')[0]})),/*#__PURE__*/React.createElement("div",{style:{fontSize:11,fontWeight:600,color:'rgba(223,240,212,.65)',whiteSpace:'nowrap',overflow:'hidden',textOverflow:'ellipsis'}},window.cfReportFilename?cfReportFilename('Chronic-Friends-Report'):'Chronic-Friends-Report.pdf')),/*#__PURE__*/React.createElement("button",{className:"vc-docin-view",onClick:()=>{setDocPreview(true);setDocDismissed(true);}},tr('View'))),isDoctor&&phase==='live'&&docShared&&docDismissed&&/*#__PURE__*/React.createElement("button",{className:"vc-attach-chip",onClick:()=>setDocPreview(true)},Ic.clip({width:13,height:13})," ",tr('Patient export')),!isDoctor&&phase==='live'&&shareState==='idle'&&!shareOpen&&/*#__PURE__*/React.createElement("button",{className:"vc-share-prompt",onClick:openShare},/*#__PURE__*/React.createElement("span",{className:"vc-share-prompt-ic"},ShareDocIc({width:18,height:18})),/*#__PURE__*/React.createElement("span",{style:{flex:1,minWidth:0,textAlign:'start'}},/*#__PURE__*/React.createElement("span",{style:{display:'flex',alignItems:'center',gap:6,fontSize:13,fontWeight:800,color:'#fff'}},tr('Share your health report')),/*#__PURE__*/React.createElement("span",{style:{display:'block',fontSize:11,fontWeight:600,color:'rgba(223,240,212,.66)'}},trf('Send your PDF to {name} now',{name:String(peer.name||tr('your doctor')).split(' ').slice(0,2).join(' ')}))),/*#__PURE__*/React.createElement("span",{className:"vc-share-prompt-go"},tr('Share'))),!isDoctor&&phase==='live'&&shareState==='sent'&&/*#__PURE__*/React.createElement("button",{className:"vc-attach-chip shared",onClick:()=>setShareView(true)},Ic.check({width:13,height:13})," ",tr('You shared your report')),/*#__PURE__*/React.createElement("div",{className:"vc-controls"},!isDoctor&&/*#__PURE__*/React.createElement("button",{className:'vc-ctrl'+(shareState==='sent'?' shared':''),onClick:openShare,"aria-label":tr('Share your health report'),style:{position:'relative'}},ShareDocIc()),/*#__PURE__*/React.createElement("button",{className:'vc-ctrl'+(micOn?'':' off'),onClick:toggleMic,"aria-label":micOn?tr('Mute microphone'):tr('Unmute microphone')},micOn?MicIc():MicOffIc()),/*#__PURE__*/React.createElement("button",{className:"vc-ctrl end",onClick:endCall,"aria-label":tr('End call')},EndIc()),/*#__PURE__*/React.createElement("button",{className:'vc-ctrl'+(camOn?'':' off'),onClick:toggleCam,"aria-label":camOn?tr('Turn camera off'):tr('Turn camera on')},camOn?CamIc():CamOffIc())),!isDoctor&&shareOpen&&window.PdfDocument&&/*#__PURE__*/React.createElement(SheetPortal,null,/*#__PURE__*/React.createElement("div",{className:"vc-share-back",onClick:()=>{if(shareState!=='sending')setShareOpen(false);}},/*#__PURE__*/React.createElement("div",{className:"vc-share",onClick:e=>e.stopPropagation(),dir:rtl?'rtl':'ltr'},/*#__PURE__*/React.createElement("div",{className:"vc-share-grab"}),shareState!=='sent'&&/*#__PURE__*/React.createElement(React.Fragment,null,/*#__PURE__*/React.createElement("div",{className:"vc-share-head"},/*#__PURE__*/React.createElement("span",{className:"vc-share-head-ic"},ShareDocIc({width:22,height:22})),/*#__PURE__*/React.createElement("div",{style:{flex:1,minWidth:0}},/*#__PURE__*/React.createElement("div",{style:{fontSize:17,fontWeight:800,letterSpacing:'-.01em',color:'#fff'}},trf('Share with {name}',{name:peer.name||tr('your doctor')})),/*#__PURE__*/React.createElement("div",{style:{fontSize:12,fontWeight:600,color:'rgba(223,240,212,.66)'}},tr("They'll see it on their screen right away."))),/*#__PURE__*/React.createElement("button",{className:"vc-share-x",onClick:()=>{if(shareState!=='sending')setShareOpen(false);},"aria-label":tr('Close')},Ic.x({width:18,height:18}))),/*#__PURE__*/React.createElement("div",{className:"vc-share-doc"},/*#__PURE__*/React.createElement("span",{className:"vc-share-doc-ic"},Ic.doc({width:20,height:20})),/*#__PURE__*/React.createElement("div",{style:{flex:1,minWidth:0}},/*#__PURE__*/React.createElement("div",{style:{fontSize:13.5,fontWeight:800,color:'#fff',whiteSpace:'nowrap',overflow:'hidden',textOverflow:'ellipsis'}},shareDoc.file),/*#__PURE__*/React.createElement("div",{style:{fontSize:11.5,fontWeight:600,color:'rgba(223,240,212,.6)'}},tr(shareDoc.range)," \xB7 ",trf('{n} sections',{n:shareDoc.selKeys.length}),shareDoc.at?' · '+tr('downloaded'):'')),!shareDoc.at&&/*#__PURE__*/React.createElement("span",{className:"vc-share-doc-tag"},tr('Latest'))),/*#__PURE__*/React.createElement("div",{className:"vc-share-preview no-scrollbar",ref:shareRef},/*#__PURE__*/React.createElement(PdfDocument,{selKeys:shareDoc.selKeys,rangeLabel:shareDoc.range,days:shareDoc.days})),/*#__PURE__*/React.createElement("button",{className:"vc-share-send",disabled:shareState==='sending',onClick:()=>{if(shareState!=='idle')return;setShareErr(false);setShareState('sending');/* UX13: print-first — a fresh A4-width print copy, not the phone preview */const node=shareRef.current?shareRef.current.firstElementChild||shareRef.current:null;(window.cfShareReportElement?cfShareReportElement(React.createElement(window.PdfDocument,{selKeys:shareDoc.selKeys,rangeLabel:shareDoc.range,days:shareDoc.days,print:true}),{filename:shareDoc.file,title:tr('Personal Health Report')}):window.cfShareReportNode?cfShareReportNode(node,{filename:shareDoc.file,title:tr('Personal Health Report')}):Promise.resolve({ok:false})).then(res=>{if(res&&res.ok)setShareState('sent');else{setShareState('idle');setShareErr(true);}}).catch(()=>{setShareState('idle');setShareErr(true);});}},shareState==='sending'?/*#__PURE__*/React.createElement(React.Fragment,null,/*#__PURE__*/React.createElement("span",{className:"cf-spin",style:{width:16,height:16,borderRadius:'50%',border:'2.5px solid rgba(12,58,19,.35)',borderTopColor:'#0c3a13',display:'inline-block'}})," ",tr('Sending…')):/*#__PURE__*/React.createElement(React.Fragment,null,ShareDocIc({width:18,height:18})," ",trf('Share with {name}',{name:String(peer.name||tr('doctor')).split(' ').slice(0,2).join(' ')}))),/*#__PURE__*/React.createElement("div",{className:"vc-share-foot"},Ic.lock({width:12,height:12})," ",tr('Shared securely · only visible during this call')),shareErr&&/*#__PURE__*/React.createElement("div",{role:"alert",style:{marginTop:8,fontSize:12,fontWeight:700,color:'#ffb3a1',textAlign:'center'}},tr("Couldn't prepare the report. Please try again."))),shareState==='sent'&&/*#__PURE__*/React.createElement("div",{style:{textAlign:'center',padding:'14px 6px 6px'}},/*#__PURE__*/React.createElement("div",{className:"vc-share-done-ring"},Ic.check({width:34,height:34})),/*#__PURE__*/React.createElement("div",{style:{fontSize:19,fontWeight:800,color:'#fff',marginTop:14}},tr('Report shared')),/*#__PURE__*/React.createElement("div",{style:{fontSize:13,fontWeight:600,color:'rgba(223,240,212,.74)',marginTop:7,lineHeight:1.5,maxWidth:280,marginInline:'auto'}},trf('{name} can now see your report on their screen.',{name:peer.name||tr('Your doctor')})),/*#__PURE__*/React.createElement("div",{className:"vc-share-viewing"},/*#__PURE__*/React.createElement("span",{className:"gv"},/*#__PURE__*/React.createElement("i",null),/*#__PURE__*/React.createElement("i",null),/*#__PURE__*/React.createElement("i",null),/*#__PURE__*/React.createElement("i",null))," ",trf('{name} is reviewing it…',{name:String(peer.name||tr('Doctor')).split(' ').slice(0,2).join(' ')})),/*#__PURE__*/React.createElement("div",{style:{display:'flex',gap:10,marginTop:18}},/*#__PURE__*/React.createElement("button",{className:"vc-share-secondary",onClick:()=>{setShareOpen(false);setShareView(true);}},Ic.eye({width:16,height:16})," ",tr('View')),/*#__PURE__*/React.createElement("button",{className:"vc-share-send",style:{flex:1,marginTop:0},onClick:()=>setShareOpen(false)},tr('Back to call'))))))),!isDoctor&&shareView&&window.PdfDocument&&/*#__PURE__*/React.createElement(SheetPortal,null,/*#__PURE__*/React.createElement("div",{className:"pdf-ov",dir:rtl?'rtl':'ltr'},/*#__PURE__*/React.createElement("div",{className:"pdf-topbar"},/*#__PURE__*/React.createElement("button",{className:"pdf-tbtn",onClick:()=>setShareView(false),"aria-label":tr('Close')},Ic.chevL({width:20,height:20})),/*#__PURE__*/React.createElement("div",{style:{flex:1,minWidth:0,textAlign:'center'}},/*#__PURE__*/React.createElement("div",{className:"pdf-title"},shareDoc.file),/*#__PURE__*/React.createElement("div",{className:"pdf-sub"},trf('Shared with {name}',{name:peer.name||tr('your doctor')}))),/*#__PURE__*/React.createElement("span",{style:{width:40,flex:'none',display:'inline-flex',justifyContent:'center',color:'var(--doc-fluo)'}},Ic.check({width:18,height:18}))),/*#__PURE__*/React.createElement("div",{className:"pdf-scroll no-scrollbar"},/*#__PURE__*/React.createElement(PdfDocument,{selKeys:shareDoc.selKeys,rangeLabel:shareDoc.range,days:shareDoc.days}),/*#__PURE__*/React.createElement("div",{className:"pdf-pagecount"},tr('End of document'))))),docPreview&&window.PdfDocument&&/*#__PURE__*/React.createElement(SheetPortal,null,/*#__PURE__*/React.createElement("div",{className:"pdf-ov",dir:rtl?'rtl':'ltr'},/*#__PURE__*/React.createElement("div",{className:"pdf-topbar"},/*#__PURE__*/React.createElement("button",{className:"pdf-tbtn",onClick:()=>setDocPreview(false),"aria-label":tr('Close')},Ic.chevL({width:20,height:20})),/*#__PURE__*/React.createElement("div",{style:{flex:1,minWidth:0,textAlign:'center'}},/*#__PURE__*/React.createElement("div",{className:"pdf-title"},tr('Patient export')),/*#__PURE__*/React.createElement("div",{className:"pdf-sub"},trf('Shared by {name} · in call',{name:peer.name||tr('patient')}))),/*#__PURE__*/React.createElement("span",{style:{width:40,flex:'none',display:'inline-flex',justifyContent:'center',color:'#ffd9d4'}},/*#__PURE__*/React.createElement("span",{className:"vc-recdot"}))),/*#__PURE__*/React.createElement("div",{className:"pdf-scroll no-scrollbar"},sharedData?/*#__PURE__*/React.createElement(PdfDocument,{selKeys:sharedRec.sharedExport.selKeys,rangeLabel:sharedRec.sharedExport.range,days:sharedRec.sharedExport.days,patientData:sharedData}):window.CoNothingShared?/*#__PURE__*/React.createElement(CoNothingShared,null):null,/*#__PURE__*/React.createElement("div",{className:"pdf-pagecount"},tr('End of document'))))));}/* small star rating shown to patients after a call */function CallRating(){const[n,setN]=useVC(0);return/*#__PURE__*/React.createElement("div",{style:{display:'flex',gap:8,justifyContent:'center'}},[1,2,3,4,5].map(i=>/*#__PURE__*/React.createElement("button",{key:i,onClick:()=>setN(i),"aria-label":trf('Rate {n} out of 5',{n:i}),style:{border:'none',background:'none',cursor:'pointer',padding:2,lineHeight:0}},/*#__PURE__*/React.createElement("svg",{width:"30",height:"30",viewBox:"0 0 24 24",fill:i<=n?'#39ff14':'none',stroke:i<=n?'#39ff14':'rgba(234,253,227,.5)',strokeWidth:"1.8",strokeLinejoin:"round"},/*#__PURE__*/React.createElement("path",{d:"M12 3.5l2.6 5.3 5.9.9-4.3 4.1 1 5.8L12 16.9 6.8 19.6l1-5.8-4.3-4.1 5.9-.9z"})))));}Object.assign(window,{CFVideoCall,CF_CALL_SECONDS});
})();
}catch(e){cfFallo(e)}
try{
(function(){function _extends(){return _extends=Object.assign?Object.assign.bind():function(n){for(var e=1;e<arguments.length;e++){var t=arguments[e];for(var r in t)({}).hasOwnProperty.call(t,r)&&(n[r]=t[r]);}return n;},_extends.apply(null,arguments);}/* ===================================================================
   PRE-CALL WAITING ROOM — payment at the START of the video call.
   THE RULE: a confirmed appointment is never charged up front. When the
   agreed day + time arrives, both parties can enter this waiting room
   (cameras/mics stay OFF). The patient pays HERE; the charge is tied to
   the actual start of the visit. Cancellation any time before the call
   starts → no charge. Payment done + both present → the call starts and
   BOTH sides auto-join (no extra "join" press).

   One component serves both roles:
     <CFPreCall viewerRole="patient" doctor={directoryDoc} …/>
     <CFPreCall viewerRole="doctor"  call={confirmedCall} …/>

   Live sync happens through the appointment record itself (the patient's
   namespaced cf-appointments store): presence heartbeats (pcPatientAt /
   pcDoctorAt), paidAt/payLast4/payAuthId, callStartedAt, completedAt,
   cancelledBy/cancelledAt. The doctor reads/writes via the raw storeKey.
   When the other party has no live session on this device, a DEMO
   simulation stands in (disable with localStorage cf_precall_sim='off'
   to demo the no-show states). Simulated doctors never fake real
   payments; simulated patients never write into a real patient's store.
   =================================================================== */const{useState:usePCl,useEffect:usePClE,useRef:usePClR}=React;const PC_PRESENCE_FRESH_MS=12000;/* heartbeat younger than this = "in the room" */const PC_HEARTBEAT_MS=4000;const PC_POLL_MS=1500;const PC_SIM_DOC_MS=5000;/* demo: doctor arrives ~5s after the patient */const PC_SIM_PAT_JOIN_MS=6000;/* demo: patient arrives ~6s after the doctor */const PC_SIM_PAT_PAYING_MS=10000;/* demo: … starts paying */const PC_SIM_PAT_PAID_MS=16000;/* demo: … payment confirmed */const PC_AUTOSTART_MS=1400;/* paid + both present → call starts *//* ---- glyphs scoped to this file (videocall's are IIFE-private) ---- */const PcCamOffIc=p=>/*#__PURE__*/React.createElement("svg",_extends({viewBox:"0 0 24 24",width:"20",height:"20",fill:"none",stroke:"currentColor",strokeWidth:"2",strokeLinecap:"round",strokeLinejoin:"round"},p),/*#__PURE__*/React.createElement("path",{d:"M16 16H5a2 2 0 0 1-2-2V8M7.5 6H14a2 2 0 0 1 2 2v3l5-3v8M3 3l18 18"}));const PcCardIc=p=>/*#__PURE__*/React.createElement("svg",_extends({viewBox:"0 0 24 24",width:"20",height:"20",fill:"none",stroke:"currentColor",strokeWidth:"2",strokeLinecap:"round",strokeLinejoin:"round"},p),/*#__PURE__*/React.createElement("rect",{x:"2.5",y:"5",width:"19",height:"14",rx:"2.5"}),/*#__PURE__*/React.createElement("path",{d:"M2.5 9.5h19"}));const PcVideoIc=p=>/*#__PURE__*/React.createElement("svg",_extends({viewBox:"0 0 24 24",width:"20",height:"20",fill:"none",stroke:"currentColor",strokeWidth:"2",strokeLinecap:"round",strokeLinejoin:"round"},p),/*#__PURE__*/React.createElement("rect",{x:"3",y:"6",width:"13",height:"12",rx:"2.5"}),/*#__PURE__*/React.createElement("path",{d:"M16 10l5-3v10l-5-3z"}));const PcGlobeIc=p=>/*#__PURE__*/React.createElement("svg",_extends({viewBox:"0 0 24 24",width:"14",height:"14",fill:"none",stroke:"currentColor",strokeWidth:"2",strokeLinecap:"round",strokeLinejoin:"round"},p),/*#__PURE__*/React.createElement("circle",{cx:"12",cy:"12",r:"9"}),/*#__PURE__*/React.createElement("path",{d:"M3 12h18M12 3a14 14 0 0 1 0 18M12 3a14 14 0 0 0 0 18"}));function pcClock(ms){ms=Math.max(0,ms);const m=Math.floor(ms/60000),s=Math.floor(ms/1000)%60;return m+':'+String(s).padStart(2,'0');}function pcFresh(ts){return!!ts&&Date.now()-ts<PC_PRESENCE_FRESH_MS;}function pcSimOn(){try{return localStorage.getItem('cf_precall_sim')!=='off';}catch(e){return true;}}/* ---- appointment store helpers ---------------------------------- *//* patient side — merge-patch their own (namespaced) appointment record */function cfApptPatch(docSeed,patch){try{const a=window.cfLoadAppts?cfLoadAppts():{};if(!a[docSeed])return null;a[docSeed]={...a[docSeed],...patch};window.cfSaveAppts&&cfSaveAppts(a);return a[docSeed];}catch(e){return null;}}/* doctor side — read/merge-patch through the raw cross-account storeKey */function pcRawRead(storeKey,uid){try{const s=JSON.parse(localStorage.getItem(storeKey))||{};return s[uid]||null;}catch(e){return null;}}function pcRawPatch(storeKey,uid,patch){try{const s=JSON.parse(localStorage.getItem(storeKey))||{};if(!s[uid])return null;s[uid]={...s[uid],...patch};localStorage.setItem(storeKey,JSON.stringify(s));return s[uid];}catch(e){return null;}}/* ================= shared little pieces ================= */function PcTZNote({style}){const tz=window.cfTZLabel?cfTZLabel():'';return/*#__PURE__*/React.createElement("div",{style:{display:'inline-flex',alignItems:'center',gap:6,fontSize:11,fontWeight:600,color:'rgba(223,240,212,.62)',...(style||{})}},PcGlobeIc({width:13,height:13})," ",trf('Times shown in your time zone · {tz}',{tz}));}/* presence pill — pulsing green when the other party is in the room */function PcPresence({name,here}){return/*#__PURE__*/React.createElement("div",{className:'pc-pill'+(here?' on':'')},here?/*#__PURE__*/React.createElement("span",{className:"doc-live-dot",style:{flex:'none'}}):/*#__PURE__*/React.createElement("span",{className:"cf-spin",style:{width:13,height:13,borderRadius:'50%',border:'2px solid rgba(255,255,255,.28)',borderTopColor:'#fff',display:'inline-block',flex:'none'}}),/*#__PURE__*/React.createElement("span",{style:{minWidth:0}},here?trf('{name} is in the waiting room',{name}):trf('Waiting for {name} to arrive…',{name})));}/* centered terminal-state panel (cancelled / expired / no-show / complete) */function PcPanel({tone,icon,title,body,chip,primary,onPrimary,secondary,onSecondary}){const tones={ok:{bg:'rgba(57,255,20,.16)',bd:'rgba(57,255,20,.5)',c:'var(--doc-fluo)'},warn:{bg:'rgba(255,196,102,.16)',bd:'rgba(255,196,102,.5)',c:'#ffd27a'},bad:{bg:'rgba(255,122,110,.14)',bd:'rgba(255,122,110,.45)',c:'#ffb3aa'}}[tone||'warn'];return/*#__PURE__*/React.createElement("div",{style:{flex:1,display:'flex',flexDirection:'column',alignItems:'center',justifyContent:'center',padding:'30px 28px',textAlign:'center',overflowY:'auto'},className:"no-scrollbar"},/*#__PURE__*/React.createElement("div",{style:{width:76,height:76,borderRadius:'50%',display:'flex',alignItems:'center',justifyContent:'center',marginBottom:18,background:tones.bg,border:'1px solid '+tones.bd,color:tones.c}},icon),/*#__PURE__*/React.createElement("div",{style:{fontSize:22,fontWeight:800,letterSpacing:'-.01em',lineHeight:1.25}},title),/*#__PURE__*/React.createElement("div",{style:{fontSize:13.5,fontWeight:500,color:'rgba(223,240,212,.82)',marginTop:9,lineHeight:1.55,maxWidth:296}},body),chip&&/*#__PURE__*/React.createElement("div",{style:{display:'inline-flex',alignItems:'center',gap:7,marginTop:16,padding:'8px 15px',borderRadius:30,background:'rgba(8,24,14,.5)',border:'1px solid rgba(255,255,255,.16)',fontSize:12.5,fontWeight:800}},Ic.shield({width:14,height:14,style:{opacity:.85}})," ",chip),/*#__PURE__*/React.createElement("div",{style:{display:'flex',flexDirection:'column',gap:10,width:'100%',maxWidth:300,marginTop:24}},primary&&/*#__PURE__*/React.createElement("button",{className:"doc-btn block",onClick:onPrimary,style:{background:'#fff',color:'var(--doc-accent-deep)'}},primary),secondary&&/*#__PURE__*/React.createElement("button",{onClick:onSecondary,style:{border:'1px solid rgba(255,255,255,.28)',background:'none',color:'#eafff0',cursor:'pointer',fontFamily:'inherit',fontSize:14,fontWeight:700,borderRadius:16,padding:'13px'}},secondary)));}/* ================= cancel confirmation (shared with the booking sheet) ================= */function CancelApptSheet({open,name,date,time,onKeep,onConfirm}){useT();if(!open)return null;let when='';try{when=cfFmtApptShort(date)+' · '+cf12h(time);}catch(e){}return/*#__PURE__*/React.createElement(SheetPortal,null,/*#__PURE__*/React.createElement("div",{className:"sheet-backdrop",onClick:onKeep,style:{zIndex:220}},/*#__PURE__*/React.createElement("div",{className:"sheet",onClick:e=>e.stopPropagation()},/*#__PURE__*/React.createElement("div",{className:"sheet-grab"}),/*#__PURE__*/React.createElement("div",{style:{textAlign:'center',padding:'4px 4px 2px'}},/*#__PURE__*/React.createElement("div",{style:{width:62,height:62,borderRadius:'50%',margin:'0 auto 13px',display:'flex',alignItems:'center',justifyContent:'center',background:'linear-gradient(180deg,#fbe2c6,#f3c79a)',color:'#9a5512'}},Ic.x({width:28,height:28})),/*#__PURE__*/React.createElement("div",{style:{fontWeight:800,fontSize:18,letterSpacing:'-.01em',color:'var(--ink)'}},tr('Cancel this appointment?')),/*#__PURE__*/React.createElement("div",{className:"muted",style:{fontSize:13,marginTop:7,lineHeight:1.5,padding:'0 6px'}},trf('Your visit with {name} on {date} at {time} will be cancelled. No charge will be made.',{name,date:when.split(' · ')[0]||date,time:when.split(' · ')[1]||time})),/*#__PURE__*/React.createElement("div",{style:{display:'flex',alignItems:'center',justifyContent:'center',gap:7,marginTop:13,fontSize:12,fontWeight:700,color:'var(--green-700)'}},Ic.shield({width:14,height:14})," ",tr("You won't be charged if this appointment is cancelled."))),/*#__PURE__*/React.createElement("div",{style:{display:'flex',flexDirection:'column',gap:10,marginTop:18}},/*#__PURE__*/React.createElement("button",{className:"btn3d pill",onClick:onKeep,style:{width:'100%',fontSize:15,fontWeight:700,padding:'15px',gap:8}},Ic.check({width:17,height:17})," ",tr('Keep appointment')),/*#__PURE__*/React.createElement("button",{onClick:onConfirm,style:{width:'100%',border:'none',background:'none',cursor:'pointer',fontFamily:'inherit',fontSize:13.5,fontWeight:800,color:'#b2483c',padding:'8px'}},tr('Yes, cancel'))))));}/* ================= the in-room payment card (patient) =================
   Charged at the START of the visit: the card is authorized here, and only
   captured when the call actually begins (backend contract). A card number
   ending in 0002 simulates a decline so the error + retry state is real. */function PCPayCard({doctor,appt,onPaid}){useT();const[stage,setStage]=usePCl('form');/* form | processing | error */const[num,setNum]=usePCl('');const[exp,setExp]=usePCl('');const[cvc,setCvc]=usePCl('');const[name,setName]=usePCl('');const profName=(window.CFProfile&&CFProfile.get&&CFProfile.get().name||'').trim();const fmtNum=v=>v.replace(/\D/g,'').slice(0,16).replace(/(.{4})/g,'$1 ').trim();const fmtExp=v=>{const d=v.replace(/\D/g,'').slice(0,4);return d.length>2?d.slice(0,2)+'/'+d.slice(2):d;};const valid=num.replace(/\s/g,'').length>=15&&exp.length===5&&cvc.length>=3&&name.trim().length>1;const fee=cfMoney(CF_FEE_USD);const pay=()=>{if(!valid||stage==='processing')return;setStage('processing');setTimeout(()=>{if(/0002$/.test(num.replace(/\s/g,''))){setStage('error');return;}onPaid({last4:num.replace(/\s/g,'').slice(-4)});},1600);};const inputStyle={width:'100%',boxSizing:'border-box',padding:'11px 12px',borderRadius:12,border:'none',fontFamily:'inherit',fontSize:14,fontWeight:600,color:'var(--ink)',background:'#f4f8f0',boxShadow:'inset 0 0 0 1.5px rgba(120,140,115,.28)'};const lbl={display:'block',fontSize:10,fontWeight:800,letterSpacing:'.05em',textTransform:'uppercase',color:'var(--muted-2)',marginBottom:5};return/*#__PURE__*/React.createElement("div",{className:"pc-card"},/*#__PURE__*/React.createElement("div",{style:{display:'flex',alignItems:'center',gap:11}},/*#__PURE__*/React.createElement("span",{style:{width:38,height:38,borderRadius:12,flex:'none',display:'flex',alignItems:'center',justifyContent:'center',background:'var(--mint-50)',color:'var(--green-600)'}},PcCardIc({width:19,height:19})),/*#__PURE__*/React.createElement("div",{style:{flex:1,minWidth:0}},/*#__PURE__*/React.createElement("div",{style:{fontWeight:800,fontSize:14.5,color:'var(--ink)',lineHeight:1.25}},tr('Complete payment to start the visit')),/*#__PURE__*/React.createElement("div",{className:"muted",style:{fontSize:11.5,fontWeight:600,marginTop:2}},trf('30-min consultation with {name}',{name:doctor.name}))),/*#__PURE__*/React.createElement("div",{style:{flex:'none',fontWeight:800,fontSize:19,color:'var(--green-700)'}},fee)),/*#__PURE__*/React.createElement("div",{style:{display:'flex',flexDirection:'column',gap:6,marginTop:12,paddingTop:12,borderTop:'1px solid rgba(120,140,115,.16)'}},/*#__PURE__*/React.createElement("div",{style:{display:'flex',justifyContent:'space-between',gap:10,fontSize:12,fontWeight:600,color:'var(--ink-soft)'}},/*#__PURE__*/React.createElement("span",{style:{minWidth:0,overflow:'hidden',textOverflow:'ellipsis',whiteSpace:'nowrap'}},trf("Doctor's fee · {name}",{name:doctor.name})),/*#__PURE__*/React.createElement("span",{style:{flex:'none',fontWeight:700}},cfMoney(CF_DOC_FEE))),/*#__PURE__*/React.createElement("div",{style:{display:'flex',justifyContent:'space-between',gap:10,fontSize:12,fontWeight:600,color:'var(--ink-soft)'}},/*#__PURE__*/React.createElement("span",null,tr('Chronic Friends platform fee')),/*#__PURE__*/React.createElement("span",{style:{flex:'none',fontWeight:700}},cfMoney(CF_PLATFORM_FEE)))),stage==='error'&&/*#__PURE__*/React.createElement("div",{className:"pc-err"},/*#__PURE__*/React.createElement("div",{style:{display:'flex',alignItems:'flex-start',gap:9}},/*#__PURE__*/React.createElement("span",{style:{flex:'none',display:'flex',marginTop:1}},Ic.x({width:16,height:16})),/*#__PURE__*/React.createElement("div",{style:{minWidth:0}},/*#__PURE__*/React.createElement("div",{style:{fontWeight:800,fontSize:13}},tr('Payment failed')),/*#__PURE__*/React.createElement("div",{style:{fontSize:11.5,fontWeight:600,marginTop:3,lineHeight:1.45,opacity:.9}},tr('Your card was declined. No charge was made — check the details or try another card.')),/*#__PURE__*/React.createElement("div",{style:{fontSize:11,fontWeight:700,marginTop:6}},tr('Your appointment is safe — you can retry until the window closes.')))),/*#__PURE__*/React.createElement("button",{className:"btn3d pill",onClick:()=>setStage('form'),style:{width:'100%',marginTop:10,fontSize:13,fontWeight:700,padding:'11px',gap:7}},Ic.arrowR({width:15,height:15})," ",tr('Try again'))),stage!=='error'&&/*#__PURE__*/React.createElement(React.Fragment,null,/*#__PURE__*/React.createElement("div",{style:{display:'flex',flexDirection:'column',gap:10,marginTop:14}},/*#__PURE__*/React.createElement("label",{style:{display:'block'}},/*#__PURE__*/React.createElement("span",{style:lbl},tr('Card number')),/*#__PURE__*/React.createElement("input",{value:num,onChange:e=>setNum(fmtNum(e.target.value)),placeholder:"1234 5678 9012 3456",inputMode:"numeric",style:inputStyle})),/*#__PURE__*/React.createElement("div",{style:{display:'flex',gap:10}},/*#__PURE__*/React.createElement("label",{style:{display:'block',width:'50%'}},/*#__PURE__*/React.createElement("span",{style:lbl},tr('Expiry')),/*#__PURE__*/React.createElement("input",{value:exp,onChange:e=>setExp(fmtExp(e.target.value)),placeholder:tr('MM/YY'),inputMode:"numeric",style:inputStyle})),/*#__PURE__*/React.createElement("label",{style:{display:'block',width:'50%'}},/*#__PURE__*/React.createElement("span",{style:lbl},tr('CVC')),/*#__PURE__*/React.createElement("input",{value:cvc,onChange:e=>setCvc(e.target.value.replace(/\D/g,'').slice(0,4)),placeholder:"123",inputMode:"numeric",style:inputStyle}))),/*#__PURE__*/React.createElement("label",{style:{display:'block'}},/*#__PURE__*/React.createElement("span",{style:lbl},tr('Name on card')),/*#__PURE__*/React.createElement("input",{value:name,onChange:e=>setName(e.target.value),placeholder:profName||tr('Name on card'),style:inputStyle}))),/*#__PURE__*/React.createElement("button",{className:"btn3d pill",disabled:!valid||stage==='processing',onClick:pay,style:{width:'100%',marginTop:14,fontSize:14.5,fontWeight:700,padding:'14px',gap:8,opacity:valid&&stage!=='processing'?1:.55}},stage==='processing'?/*#__PURE__*/React.createElement(React.Fragment,null,/*#__PURE__*/React.createElement("span",{className:"cf-spin",style:{width:16,height:16,borderRadius:'50%',border:'2.5px solid rgba(255,255,255,.45)',borderTopColor:'#fff',display:'inline-block'}})," ",tr('Processing…')):/*#__PURE__*/React.createElement(React.Fragment,null,Ic.lock({width:16,height:16})," ",trf('Pay {fee}',{fee})))),/*#__PURE__*/React.createElement("div",{style:{display:'flex',alignItems:'center',gap:7,marginTop:11,fontSize:10.5,fontWeight:700,color:'var(--muted)',lineHeight:1.4}},/*#__PURE__*/React.createElement("span",{style:{display:'flex',flex:'none',color:'var(--green-600)'}},Ic.shield({width:14,height:14})),tr('Your card is only charged when the visit actually starts.')));}/* the green "payment done, visit starting" card that replaces the form */function PCPaidCard({appt,otherHere}){useT();return/*#__PURE__*/React.createElement("div",{className:"pc-card",style:{background:'linear-gradient(180deg,#f2fbe9,#e6f6d6)'}},/*#__PURE__*/React.createElement("div",{style:{display:'flex',alignItems:'center',gap:11}},/*#__PURE__*/React.createElement("span",{style:{width:38,height:38,borderRadius:'50%',flex:'none',display:'flex',alignItems:'center',justifyContent:'center',background:'radial-gradient(120% 120% at 32% 26%,#7bd853,#3f8a3f)',color:'#fff'}},Ic.check({width:20,height:20})),/*#__PURE__*/React.createElement("div",{style:{flex:1,minWidth:0}},/*#__PURE__*/React.createElement("div",{style:{fontWeight:800,fontSize:14.5,color:'var(--ink)'}},tr('Payment confirmed')),/*#__PURE__*/React.createElement("div",{className:"muted",style:{fontSize:11.5,fontWeight:600,marginTop:2}},trf('Paid with card •••• {n}',{n:appt.payLast4||'0000'})," \xB7 ",cfMoney(CF_FEE_USD)))),/*#__PURE__*/React.createElement("div",{style:{display:'flex',alignItems:'center',gap:9,marginTop:12,padding:'10px 12px',borderRadius:13,background:'rgba(255,255,255,.75)'}},/*#__PURE__*/React.createElement("span",{className:"cf-spin",style:{width:15,height:15,borderRadius:'50%',border:'2.5px solid rgba(63,138,63,.3)',borderTopColor:'var(--green-600)',display:'inline-block',flex:'none'}}),/*#__PURE__*/React.createElement("div",{style:{minWidth:0}},/*#__PURE__*/React.createElement("div",{style:{fontSize:12.5,fontWeight:800,color:'var(--green-700)'}},otherHere?tr('Starting your visit…'):tr('Waiting for the visit to begin…')),/*#__PURE__*/React.createElement("div",{className:"muted",style:{fontSize:10.5,fontWeight:600,marginTop:1}},tr('Both of you join automatically when payment completes.')))));}/* ===================================================================
   CFPreCall — the room. Owns the whole D → E → F transition plus every
   terminal state (G cancel, expiry, no-shows, H completed).
   =================================================================== */function CFPreCall({viewerRole,doctor,call,onClose,onRebook}){useT();const isDoctor=viewerRole==='doctor';const rtl=!!(window.I18n&&I18n.isRTL&&I18n.isRTL());const me=window.CFNS&&CFNS.uid&&CFNS.uid()||null;const t0=usePClR(Date.now());const[,tick]=usePCl(0);/* doctor-side DEMO simulation state (in-memory only; never writes stores) */const[sim,setSim]=usePCl({patHere:false,paying:false,paid:false,started:false,cancelled:false});const simDead=usePClR(false);/* real events observed → sim off forever */const[patSimDoc,setPatSimDoc]=usePCl(false);/* patient-side: simulated doctor presence */const[inCall,setInCall]=usePCl(false);const[cancelAsk,setCancelAsk]=usePCl(false);const startedOnce=usePClR(false);/* ------- read the live appointment record ------- */const storeKey=isDoctor?call&&call.storeKey:null;const docSeed=!isDoctor?doctor&&doctor.seed:null;const readAppt=()=>{if(isDoctor)return storeKey&&me?pcRawRead(storeKey,me):null;const a=window.cfLoadAppts?cfLoadAppts():{};return a[docSeed]||null;};const appt=readAppt()||(isDoctor?{date:call&&call.date,time:call&&call.rawTime}:null);/* tick + heartbeat */usePClE(()=>{const id=setInterval(()=>tick(x=>x+1),PC_POLL_MS);return()=>clearInterval(id);},[]);usePClE(()=>{const beat=()=>{if(isDoctor){if(storeKey&&me)pcRawPatch(storeKey,me,{pcDoctorAt:Date.now()});}else if(docSeed)cfApptPatch(docSeed,{pcPatientAt:Date.now()});};beat();const id=setInterval(beat,PC_HEARTBEAT_MS);return()=>clearInterval(id);},[]);/* ------- derive the state ------- */const js=window.cfApptJoinState?cfApptJoinState(appt||{}):{joinable:true,ended:false,ms:0};const paid=!!(appt&&appt.paidAt)||sim.paid;const callStarted=!!(appt&&appt.callStartedAt)||sim.started;const completed=!!(appt&&(appt.status==='completed'||appt.completedAt));const cancelled=appt&&appt.status==='cancelled'?appt.cancelledBy||'patient':sim.cancelled?'patient':null;const realOtherHere=isDoctor?pcFresh(appt&&appt.pcPatientAt):pcFresh(appt&&appt.pcDoctorAt);if(realOtherHere||appt&&(appt.paidAt||appt.callStartedAt))simDead.current=isDoctor?true:simDead.current;/* patient-side demo: the doctor "arrives" a few seconds in */usePClE(()=>{if(isDoctor||!pcSimOn())return;const id=setTimeout(()=>setPatSimDoc(true),PC_SIM_DOC_MS);return()=>clearTimeout(id);},[]);/* doctor-side demo: the patient arrives, pays, and the call starts */usePClE(()=>{if(!isDoctor||!pcSimOn())return;const ids=[setTimeout(()=>{if(!simDead.current)setSim(s=>({...s,patHere:true}));},PC_SIM_PAT_JOIN_MS),setTimeout(()=>{if(!simDead.current)setSim(s=>({...s,paying:true}));},PC_SIM_PAT_PAYING_MS),setTimeout(()=>{if(!simDead.current)setSim(s=>({...s,paid:true,paying:false}));},PC_SIM_PAT_PAID_MS),setTimeout(()=>{if(!simDead.current)setSim(s=>({...s,started:true}));},PC_SIM_PAT_PAID_MS+PC_AUTOSTART_MS)];return()=>ids.forEach(clearTimeout);},[]);const otherHere=realOtherHere||(isDoctor?sim.patHere:patSimDoc);/* F — payment done + both present → the patient's side starts the call
     (writes callStartedAt); both sides auto-join the moment they see it. */usePClE(()=>{if(isDoctor||!appt||!appt.paidAt||appt.callStartedAt||js.ended||startedOnce.current)return;if(!otherHere)return;startedOnce.current=true;const id=setTimeout(()=>cfApptPatch(docSeed,{callStartedAt:Date.now()}),PC_AUTOSTART_MS);return()=>{clearTimeout(id);startedOnce.current=false;};},[appt&&appt.paidAt,otherHere,js.ended]);/* auto-join: render the call the moment it started */usePClE(()=>{if(callStarted&&paid&&!inCall&&!completed&&!cancelled)setInCall(true);},[callStarted,paid]);/* ------- actions ------- */const doCancel=()=>{setCancelAsk(false);if(isDoctor){if(storeKey&&me)pcRawPatch(storeKey,me,{status:'cancelled',cancelledBy:'doctor',cancelledAt:Date.now()});else setSim(s=>({...s,cancelled:true}));}else if(docSeed)cfApptPatch(docSeed,{status:'cancelled',cancelledBy:'patient',cancelledAt:Date.now()});};const onPaid=({last4})=>{if(docSeed)cfApptPatch(docSeed,{paidAt:Date.now(),payLast4:last4,payAuthId:'AUTH-'+Math.random().toString(36).slice(2,8).toUpperCase()});};const markCompleted=()=>{const patch={status:'completed',completedAt:Date.now(),done:true,doneAt:Date.now()};if(isDoctor){if(storeKey&&me&&appt&&appt.paidAt)pcRawPatch(storeKey,me,patch);}else if(docSeed)cfApptPatch(docSeed,patch);};/* ------- names / peers ------- */const otherName=isDoctor?call&&call.name||tr('Patient'):doctor&&doctor.name||tr('Doctor');const firstName=String(otherName).split(' ').slice(0,2).join(' ');const patientPeer=isDoctor?{name:call&&call.name,photo:call&&call.photo,seed:call&&(call.patUid||call.seed),reason:call&&call.reason}:null;const doctorPeer=!isDoctor?{name:doctor.name,initials:doctor.initials,color:'#2f6a33',specialty:doctor.spec,seed:doctor.seed}:null;/* ================= render ================= *//* F — ACTIVE CALL (auto-joined; cams/mics go live inside CFVideoCall) */if(inCall&&window.CFVideoCall){return/*#__PURE__*/React.createElement(CFVideoCall,{peer:isDoctor?patientPeer:doctorPeer,viewerRole:viewerRole,receipt:!isDoctor&&appt?{last4:appt.payLast4,fee:cfMoney(CF_FEE_USD)}:null,onClose:()=>{markCompleted();setInCall(false);onClose&&onClose();}});}const stage=children=>/*#__PURE__*/React.createElement("div",{className:"vc-stage",dir:rtl?'rtl':'ltr',"data-screen-label":isDoctor?'Doctor waiting room':'Patient waiting room',style:{display:'flex',flexDirection:'column'}},children);/* G — CANCELLED (either side, any moment before the call started) */if(cancelled){const byMe=isDoctor&&cancelled==='doctor'||!isDoctor&&cancelled==='patient';return stage(/*#__PURE__*/React.createElement(PcPanel,{tone:"warn",icon:Ic.x({width:34,height:34}),title:tr('Appointment cancelled'),body:byMe?tr('You cancelled this appointment. No charge was made.'):isDoctor?trf('{name} cancelled this appointment. No charge was made.',{name:firstName}):trf('{name} had to cancel this appointment. You have not been charged.',{name:firstName}),chip:tr('Not charged'),primary:!isDoctor&&!byMe?tr('Book a new time'):tr('Done'),onPrimary:()=>{if(!isDoctor&&!byMe&&onRebook)onRebook();else onClose&&onClose();},secondary:!isDoctor&&!byMe?tr('Done'):null,onSecondary:onClose}));}/* H (already completed elsewhere) */if(completed&&!inCall){return stage(/*#__PURE__*/React.createElement(PcPanel,{tone:"ok",icon:Ic.check({width:34,height:34}),title:tr('Visit complete'),body:isDoctor?trf('{fee} added to your earnings',{fee:cfMoney(CF_DOC_FEE)}):tr('Find the report in your Past consultations.'),primary:tr('Done'),onPrimary:onClose}));}/* window over without a call — expiry & no-shows */if(js.ended){if(!isDoctor&&appt&&appt.paidAt&&!appt.callStartedAt){/* doctor no-show: hold released, nothing captured */return stage(/*#__PURE__*/React.createElement(PcPanel,{tone:"bad",icon:PcCamOffIc({width:30,height:30}),title:trf("{name} didn't join",{name:firstName}),body:tr('Your payment hold was released — you have not been charged.'),chip:tr('Not charged'),primary:tr('Book a new time'),onPrimary:onRebook||onClose,secondary:tr('Done'),onSecondary:onClose}));}if(isDoctor){/* patient no-show: no payment happened, so no charge and no payout */return stage(/*#__PURE__*/React.createElement(PcPanel,{tone:"warn",icon:Ic.clock({width:32,height:32}),title:trf("{name} didn't join",{name:firstName}),body:tr("The visit didn't take place, so there is no charge and no payout."),chip:tr('Not charged'),primary:tr('Done'),onPrimary:onClose}));}/* patient, never paid → window expired */return stage(/*#__PURE__*/React.createElement(PcPanel,{tone:"warn",icon:Ic.clock({width:32,height:32}),title:tr('The visit window has passed'),body:tr('This appointment expired without payment. You were not charged.'),chip:tr('Not charged'),primary:tr('Book a new time'),onPrimary:onRebook||onClose,secondary:tr('Done'),onSecondary:onClose}));}/* ------- D / E — the live waiting room ------- */const start=window.cfApptStartDate?cfApptStartDate(appt||{}):null;const msTo=start?start.getTime()-Date.now():0;const preStart=msTo>0;let when='';try{when=cfFmtApptShort(appt.date)+' · '+cf12h(appt.time);}catch(e){}const Back=Ic.chevL;/* turns round by itself in Arabic (RTL1, icons.jsx) */return stage(/*#__PURE__*/React.createElement(React.Fragment,null,/*#__PURE__*/React.createElement("div",{className:"vc-topbar"},/*#__PURE__*/React.createElement("button",{className:"vc-ctrl",onClick:onClose,style:{width:42,height:42,background:'rgba(8,24,14,.5)'},"aria-label":tr('Leave waiting room')},/*#__PURE__*/React.createElement(Back,{width:20,height:20})),/*#__PURE__*/React.createElement("div",{className:'vc-timer'+(preStart?'':' warn')},Ic.clock({width:15,height:15}),preStart?trf('Starts in {t}',{t:pcClock(msTo)}):trf('Started {t} ago',{t:pcClock(-msTo)})),/*#__PURE__*/React.createElement("div",{style:{width:42}})),/*#__PURE__*/React.createElement("div",{style:{flex:1,minHeight:0,overflowY:'auto',display:'flex',flexDirection:'column',alignItems:'center',padding:'18px 22px 24px',gap:13},className:"no-scrollbar"},/*#__PURE__*/React.createElement("div",{style:{fontSize:11,fontWeight:800,letterSpacing:'.14em',textTransform:'uppercase',color:'rgba(223,240,212,.6)'}},tr('Waiting room')),/*#__PURE__*/React.createElement("div",{style:{display:'flex',flexDirection:'column',alignItems:'center',gap:9}},isDoctor?call&&call.real&&call.patUid&&window.PersonAvatar?/*#__PURE__*/React.createElement(PersonAvatar,{uid:call.patUid,name:otherName,size:84,ring:"3px solid rgba(255,255,255,.25)"}):/*#__PURE__*/React.createElement("div",{style:{width:84,height:84,borderRadius:'50%',backgroundImage:call&&call.photo?`url(${call.photo})`:'none',backgroundColor:'#2f6a33',backgroundSize:'cover',backgroundPosition:'center top',border:'3px solid rgba(255,255,255,.25)',display:'flex',alignItems:'center',justifyContent:'center',fontSize:28,fontWeight:800}},!call||!call.photo?String(otherName).slice(0,2):''):/*#__PURE__*/React.createElement("div",{style:{width:84,height:84,borderRadius:'50%',background:'radial-gradient(120% 120% at 32% 26%,#4e9a4e,#2f6a33)',border:'3px solid rgba(255,255,255,.25)',display:'flex',alignItems:'center',justifyContent:'center',fontSize:28,fontWeight:800}},doctor&&doctor.initials||'DR'),/*#__PURE__*/React.createElement("div",{style:{textAlign:'center'}},/*#__PURE__*/React.createElement("div",{style:{fontSize:19,fontWeight:800,letterSpacing:'-.01em'}},otherName),/*#__PURE__*/React.createElement("div",{style:{fontSize:12.5,fontWeight:600,color:'rgba(223,240,212,.75)',marginTop:2}},isDoctor?tr(call&&call.reason||'Consultation'):tr(doctor&&doctor.spec||'Doctor')))),/*#__PURE__*/React.createElement(PcPresence,{name:firstName,here:otherHere}),/*#__PURE__*/React.createElement("div",{style:{display:'flex',flexDirection:'column',alignItems:'center',gap:5}},/*#__PURE__*/React.createElement("div",{style:{display:'inline-flex',alignItems:'center',gap:8,padding:'8px 14px',borderRadius:30,background:'rgba(8,24,14,.5)',border:'1px solid rgba(255,255,255,.14)',fontSize:12.5,fontWeight:700}},Ic.cal({width:14,height:14,style:{opacity:.8}})," ",when," \xB7 ",tr('30-min call')),/*#__PURE__*/React.createElement(PcTZNote,null)),/*#__PURE__*/React.createElement("div",{style:{display:'flex',alignItems:'center',gap:8,fontSize:11.5,fontWeight:700,color:'rgba(223,240,212,.72)'}},PcCamOffIc({width:15,height:15})," ",tr('Cameras and microphones stay off until the visit starts.')),!isDoctor&&(appt&&appt.paidAt?/*#__PURE__*/React.createElement(PCPaidCard,{appt:appt,otherHere:otherHere}):/*#__PURE__*/React.createElement(PCPayCard,{doctor:doctor,appt:appt,onPaid:onPaid})),isDoctor&&/*#__PURE__*/React.createElement("div",{className:"pc-card",style:{background:'rgba(10,28,17,.86)',boxShadow:'inset 0 0 0 1px rgba(57,255,20,.28)'}},/*#__PURE__*/React.createElement("div",{style:{display:'flex',alignItems:'center',gap:11}},paid?/*#__PURE__*/React.createElement("span",{style:{width:38,height:38,borderRadius:'50%',flex:'none',display:'flex',alignItems:'center',justifyContent:'center',background:'rgba(57,255,20,.16)',border:'1px solid rgba(57,255,20,.5)',color:'var(--doc-fluo)'}},Ic.check({width:19,height:19})):/*#__PURE__*/React.createElement("span",{style:{width:38,height:38,borderRadius:'50%',flex:'none',display:'flex',alignItems:'center',justifyContent:'center',background:'rgba(255,255,255,.1)'}},PcCardIc({width:18,height:18,style:{color:'rgba(223,240,212,.8)'}})),/*#__PURE__*/React.createElement("div",{style:{flex:1,minWidth:0}},/*#__PURE__*/React.createElement("div",{style:{fontSize:13.5,fontWeight:800,color:'#fff',lineHeight:1.3}},paid?tr('Payment received — starting the visit…'):otherHere&&(sim.paying||pcFresh(appt&&appt.pcPatientAt))?trf('{name} is completing payment…',{name:firstName}):trf('Waiting for {name} to complete payment…',{name:firstName})),!paid&&/*#__PURE__*/React.createElement("div",{style:{display:'inline-flex',alignItems:'center',gap:6,marginTop:4}},/*#__PURE__*/React.createElement("span",{className:"pc-gv"},/*#__PURE__*/React.createElement("i",null),/*#__PURE__*/React.createElement("i",null),/*#__PURE__*/React.createElement("i",null),/*#__PURE__*/React.createElement("i",null)),/*#__PURE__*/React.createElement("span",{style:{fontSize:10.5,fontWeight:600,color:'rgba(223,240,212,.6)'}},tr('Both of you join automatically when payment completes.'))))),/*#__PURE__*/React.createElement("div",{style:{marginTop:12,paddingTop:11,borderTop:'1px solid rgba(255,255,255,.12)',display:'flex',flexDirection:'column',gap:5}},/*#__PURE__*/React.createElement("div",{style:{fontSize:11.5,fontWeight:700,color:'rgba(223,240,212,.8)'}},tr('The patient pays when the visit starts — never before.')),/*#__PURE__*/React.createElement("div",{style:{fontSize:11.5,fontWeight:600,color:'rgba(223,240,212,.6)'}},trf("You'll receive {fee} after the visit.",{fee:cfMoney(CF_DOC_FEE)})))),!callStarted&&/*#__PURE__*/React.createElement("button",{onClick:()=>setCancelAsk(true),style:{border:'1px solid rgba(255,150,138,.4)',background:'rgba(224,71,60,.12)',color:'#ffc9c2',cursor:'pointer',fontFamily:'inherit',fontSize:12.5,fontWeight:800,borderRadius:30,padding:'10px 18px',marginTop:2}},tr('Cancel appointment'))),/*#__PURE__*/React.createElement(CancelApptSheet,{open:cancelAsk,name:otherName,date:appt&&appt.date,time:appt&&appt.time,onKeep:()=>setCancelAsk(false),onConfirm:doCancel})));}Object.assign(window,{CFPreCall,CancelApptSheet,cfApptPatch});
})();
}catch(e){cfFallo(e)}
try{
(function(){/* ===================================================================
   PATIENT CONSULTATIONS HUB — the patient-side mirror of the doctor's
   consultation flow, shown in Community → Doctors, ABOVE "Verified
   Doctors". Surfaces, for the signed-in patient:

   1. Call requests a DOCTOR sent them (Flare-Radar invites) — accept
      (Book) or dismiss.
   2. Requests the PATIENT sent to doctors, with live status
      (awaiting reply · confirmed · declined).
   3. Upcoming appointments (paid 30-min video calls) — join.
   4. Past consultations already done — each opens the same report +
      health export the doctor sees in their own app (ConsultPdfViewer),
      authored by the doctor, about the patient.

   Completed calls are saved into a per-account store (auto-namespaced
   by the storage shim) when the patient leaves a paid video call.
   English source strings flow through tr(); reuses existing keys plus a
   few new ones added in i18nhub.jsx (all languages).
   =================================================================== */const{useState:usePC,useEffect:usePCE}=React;const CF_PT_CONSULTS_KEY='cf_pt_consults_v1';const CF_PT_SEED_FLAG='cf_pt_demo_seeded_v1';/* ---------- store (per-account via the namespace shim) ---------- */function pcLoad(){try{let arr=JSON.parse(localStorage.getItem(CF_PT_CONSULTS_KEY))||[];if(!Array.isArray(arr))return[];/* drop leftover DEMO consultations (old seeds: id 'pc-seed-*' or a cf-doc-*
       demo doctor) so removed demo people never reappear in a patient's history */const clean=arr.filter(r=>r&&!(String(r.id||'').indexOf('pc-seed-')===0||/^cf-doc-/.test(String(r.docSeed||''))));if(clean.length!==arr.length){try{localStorage.setItem(CF_PT_CONSULTS_KEY,JSON.stringify(clean));}catch(e){}}return clean;}catch(e){return[];}}const CFPatientConsults={data:pcLoad(),listeners:new Set(),subscribe(fn){this.listeners.add(fn);return()=>this.listeners.delete(fn);},all(){return this.data.slice().sort((a,b)=>b.endedAt-a.endedAt);},persist(){try{localStorage.setItem(CF_PT_CONSULTS_KEY,JSON.stringify(this.data));}catch(e){}},reload(){this.data=pcLoad();this.listeners.forEach(fn=>fn());},add(rec){this.data.unshift(rec);this.persist();this.listeners.forEach(fn=>fn());return rec;},has(docSeed,endedAt){return this.data.some(r=>r.docSeed===docSeed&&Math.abs(r.endedAt-endedAt)<60000);}};function usePatientConsults(){const[,f]=usePC(0);usePCE(()=>CFPatientConsults.subscribe(()=>f(x=>x+1)),[]);return CFPatientConsults.all();}/* ---------- the patient's own identity for the report ---------- */function pcIdentity(){const prof=window.CFProfile&&CFProfile.get&&CFProfile.get()||{};const name=(prof.name||'You').trim();return{name,age:prof.age||29,sex:prof.sex||'M',dxYear:prof.dxYear||2018};}/* 🔴 No report is generated. A consultation record holds the facts of the
   visit and, when the patient really pressed "Share your health report" in
   the call, the descriptor of THAT report — which is rendered from the
   patient's own journal. Nothing about their health is ever invented. *//* default reason for a booked call, from the doctor's specialty */function pcReasonForSpec(spec){const s=(spec||'').toLowerCase();if(/nutri|diet/.test(s))return'Diet & nutrition';if(/psych/.test(s))return'New symptoms review';return'Flare follow-up';}/* CHAT2 — no fabricated faces: a doctor is drawn from their own public avatar
   when they have one, and from their initials when they don't (CoAvatar). */function pcDocPhoto(){return'';}/* ---------- called from the video call's ended screen (patient) ---------- */function cfSavePatientConsult(peer,durationSec){try{peer=peer||{};const seed=peer.seed||'cf-doc-'+(peer.name||'doctor').toLowerCase().replace(/[^a-z0-9]+/g,'-');const reason=peer.reason||pcReasonForSpec(peer.specialty);const endedAt=Date.now();if(CFPatientConsults.has(seed,endedAt))return null;/* what they ACTUALLY shared in this call — null when they shared nothing.
       Never a stand-in descriptor: the record must not claim a share that
       never happened. */const sh=peer.sharedExport;const sharedExport=sh&&Array.isArray(sh.selKeys)&&sh.selKeys.length?{selKeys:sh.selKeys,range:sh.range||'Last 30 Days',days:sh.days||30,file:sh.file||null}:null;const rec={id:'pc-'+endedAt+'-'+Math.floor(Math.random()*9999),docSeed:seed,docName:peer.name||'Doctor',docSpec:peer.specialty||'',patient:pcIdentity().name,photo:peer.photo||'',reason,endedAt,/* UX19: no `recorded` flag — the app records nothing, and the Privacy
         Policy says video consultations are not recorded. Never write it back. */durationSec:durationSec||1800,sharedExport};CFPatientConsults.add(rec);/* mark the matching appointment as completed so it leaves "upcoming" —
       under pay-at-start, a call that ran IS the completed visit */try{const appts=window.cfLoadAppts?cfLoadAppts():{};const cur=appts[seed];if(cur&&cur.status!=='cancelled'){appts[seed]={...cur,status:'completed',done:true,doneAt:endedAt,completedAt:endedAt};window.cfSaveAppts&&cfSaveAppts(appts);}}catch(e){}return rec;}catch(e){return null;}}/* ---------- one-time demo seed so the hub is meaningful out of the box ---------- */function pcFutureDate(days){const d=new Date();d.setDate(d.getDate()+days);return cfDayKey(d);}/* Demo consultation history & appointment requests were removed. This is now a
   no-op so a patient's consult hub fills only from their real activity. */function cfSeedPatientDemo(){return;}/* ---------- formatters ---------- */function pcRel(ms){const d=Math.floor((Date.now()-ms)/86400000);if(d<=0)return tr('Today');if(d===1)return tr('Yesterday');if(d<7)return trf('{n} days ago',{n:d});if(d<14)return tr('Last week');if(d<31)return trf('{n} weeks ago',{n:Math.round(d/7)});return window.coFmtDate?coFmtDate(ms):new Date(ms).toLocaleDateString();}function pcApptWhen(a){try{return window.cfFmtApptShort(a.date)+' · '+window.cf12h(a.time);}catch(e){return a&&a.date||'';}}/* small round doctor glyph (avatar photo for real, initials chip for demo) */function PCDocGlyph({doc,size=44}){if(doc&&doc.real&&window.PersonAvatar)return/*#__PURE__*/React.createElement(PersonAvatar,{uid:doc.uid,name:doc.name,seed:doc.seed,size:size});const init=doc&&doc.initials||(doc&&doc.name||'?').replace(/^Dr\.?\s+/i,'').slice(0,2).toUpperCase();return/*#__PURE__*/React.createElement("div",{className:'med-chip '+(doc&&doc.color||'c-green'),style:{width:size,height:size,borderRadius:'50%',fontSize:size*0.32,fontWeight:800,letterSpacing:'.02em',flex:'none'}},init);}/* ===================================================================
   THE HUB — rendered above "Verified Doctors" on the specialization
   picker view. Hidden entirely when the patient has nothing pending.
   =================================================================== */function PatientConsultHub({appts,allDoctors,onOpenDoctor,onJoinCall}){useT();const records=usePatientConsults();const[invites,setInvites]=usePC(()=>window.cfMyInvites?cfMyInvites():[]);const[reportRec,setReportRec]=usePC(null);usePCE(()=>{cfSeedPatientDemo();CFPatientConsults.reload();/* strip what older versions generated: the invented clinical report, and a
       "shared export" back-filled onto a visit where nothing was shared */let ch=false;CFPatientConsults.data.forEach(r=>{if(r&&r.report){delete r.report;ch=true;}});if(ch)CFPatientConsults.persist();setInvites(window.cfMyInvites?cfMyInvites():[]);},[]);usePCE(()=>{const r=()=>setInvites(window.cfMyInvites?cfMyInvites():[]);window.addEventListener('storage',r);const onVis=()=>{if(!document.hidden)r();};document.addEventListener('visibilitychange',onVis);return()=>{window.removeEventListener('storage',r);document.removeEventListener('visibilitychange',onVis);};},[]);const docBySeed=(seed,fallbackName)=>allDoctors.find(d=>d.seed===seed)||{seed,name:fallbackName||tr('Doctor'),spec:'',initials:((fallbackName||'Dr').replace(/^Dr\.?\s+/i,'').slice(0,2)||'DR').toUpperCase(),color:'c-green',real:false};const phaseOf=a=>window.cfApptPhase&&cfApptPhase(a)||'pending';const entries=Object.keys(appts||{}).map(seed=>({seed,a:appts[seed],ph:phaseOf(appts[seed])}));/* requests & closed outcomes — anything that still needs an action or a
     "no charge" explanation. Completed visits live under Past consultations. */const requests=entries.filter(e=>['pending','declined','cancelled','expired','doc_noshow'].indexOf(e.ph)>=0);/* booked (unpaid — payment happens at the visit) & currently-open windows */const upcoming=entries.filter(e=>e.ph==='confirmed'||e.ph==='open');const hasAny=invites.length||requests.length||upcoming.length||records.length;if(!hasAny)return null;const Eyebrow=({icon,children,n})=>/*#__PURE__*/React.createElement("div",{style:{display:'flex',alignItems:'center',gap:8,margin:'0 2px 9px'}},/*#__PURE__*/React.createElement("span",{style:{display:'flex',color:'var(--green-600)'}},icon),/*#__PURE__*/React.createElement("span",{className:"eyebrow",style:{margin:0}},children),n?/*#__PURE__*/React.createElement("span",{style:{fontSize:10.5,fontWeight:800,color:'var(--green-700)',background:'var(--mint-50)',borderRadius:20,padding:'1px 8px'}},n):null);const statusChip=ph=>{const map={pending:{t:tr('Awaiting reply'),bg:'linear-gradient(180deg,#fdeed6,#f8ddb0)',c:'#8a5010'},confirmed:{t:tr('Confirmed'),bg:'linear-gradient(180deg,#eaf7e1,#d3edbf)',c:'var(--green-700)'},open:{t:tr('Open now'),bg:'linear-gradient(180deg,#dff3d2,#bfe5a6)',c:'var(--green-700)'},declined:{t:tr('Declined'),bg:'linear-gradient(180deg,#fbe2c6,#f3c79a)',c:'#9a5512'},proposed:{t:tr('New time suggested'),bg:'linear-gradient(180deg,#eaf7e1,#d3edbf)',c:'var(--green-700)'},cancelled:{t:tr('Cancelled'),bg:'linear-gradient(180deg,#fbe2c6,#f3c79a)',c:'#9a5512'},expired:{t:tr('Expired'),bg:'linear-gradient(180deg,#fbe2c6,#f3c79a)',c:'#9a5512'},doc_noshow:{t:tr('Not charged'),bg:'linear-gradient(180deg,#fbe2c6,#f3c79a)',c:'#9a5512'}}[ph]||{};return/*#__PURE__*/React.createElement("span",{style:{fontSize:10.5,fontWeight:800,padding:'2px 9px',borderRadius:20,background:map.bg,color:map.c,flex:'none'}},map.t);};return/*#__PURE__*/React.createElement("div",{style:{marginBottom:22}},/*#__PURE__*/React.createElement("div",{style:{display:'flex',alignItems:'flex-start',gap:12,marginBottom:16}},/*#__PURE__*/React.createElement("div",{className:"badge-ic",style:{flex:'none'}},Ic.cal({width:22,height:22})),/*#__PURE__*/React.createElement("div",{style:{minWidth:0}},/*#__PURE__*/React.createElement("div",{style:{fontSize:17,fontWeight:800,color:'var(--ink)',letterSpacing:'-.01em'}},tr('Your consultations')),/*#__PURE__*/React.createElement("div",{className:"muted",style:{fontSize:12.5,fontWeight:500,marginTop:3,lineHeight:1.45}},tr('Requests, appointments and your consultation reports.')))),invites.length>0&&/*#__PURE__*/React.createElement("div",{style:{marginBottom:16}},/*#__PURE__*/React.createElement(Eyebrow,{icon:Ic.phone({width:14,height:14}),n:invites.length},tr('Call requests from doctors')),/*#__PURE__*/React.createElement("div",{style:{display:'flex',flexDirection:'column',gap:10}},invites.map(inv=>{const doc=docBySeed(inv.fromUid,inv.fromName);return/*#__PURE__*/React.createElement("div",{key:inv.fromUid,className:"card",style:{padding:'13px 14px'}},/*#__PURE__*/React.createElement("div",{style:{display:'flex',alignItems:'center',gap:11}},/*#__PURE__*/React.createElement(PCDocGlyph,{doc:doc,size:44}),/*#__PURE__*/React.createElement("div",{style:{flex:1,minWidth:0}},/*#__PURE__*/React.createElement("div",{style:{fontSize:14.5,fontWeight:800,color:'var(--ink)'}},trf('{dr} invited you to a consult',{dr:inv.fromName})),/*#__PURE__*/React.createElement("div",{className:"muted",style:{fontSize:12,fontWeight:600,marginTop:2,lineHeight:1.4}},tr('They saw your flare risk on the radar and want to check in.')))),/*#__PURE__*/React.createElement("div",{style:{display:'flex',gap:9,marginTop:12}},/*#__PURE__*/React.createElement("button",{className:"btn3d pill",onClick:()=>onOpenDoctor(doc),style:{flex:1,fontSize:12.5,fontWeight:700,padding:'10px',gap:7}},Ic.cal({width:15,height:15})," ",tr('Book')),/*#__PURE__*/React.createElement("button",{className:"btn3d soft pill",onClick:()=>{window.cfDismissInvite&&cfDismissInvite(inv.fromUid);setInvites(window.cfMyInvites?cfMyInvites():[]);},style:{flex:'none',fontSize:12.5,fontWeight:700,padding:'10px 16px',color:'var(--ink-soft)'}},tr('Dismiss'))));}))),requests.length>0&&/*#__PURE__*/React.createElement("div",{style:{marginBottom:16}},/*#__PURE__*/React.createElement(Eyebrow,{icon:Ic.clock({width:14,height:14}),n:requests.length},tr('Your requests')),/*#__PURE__*/React.createElement("div",{className:"card",style:{padding:'4px 14px'}},requests.map((e,i)=>{const doc=docBySeed(e.seed,e.a.docName);return/*#__PURE__*/React.createElement("div",{key:e.seed,style:{display:'flex',alignItems:'center',gap:11,padding:'12px 0',borderTop:i===0?'none':'1px solid rgba(120,140,115,.16)'}},/*#__PURE__*/React.createElement(PCDocGlyph,{doc:doc,size:42}),/*#__PURE__*/React.createElement("div",{style:{flex:1,minWidth:0}},/*#__PURE__*/React.createElement("div",{style:{display:'flex',alignItems:'center',gap:7,flexWrap:'wrap'}},/*#__PURE__*/React.createElement("span",{style:{fontSize:14,fontWeight:800,color:'var(--ink)'}},doc.name),statusChip(e.ph==='declined'&&e.a.docProposed?'proposed':e.ph)),/*#__PURE__*/React.createElement("div",{className:"muted",style:{fontSize:11.5,fontWeight:600,marginTop:2}},e.ph==='declined'&&e.a.docProposed?window.cfFmtApptShort?cfFmtApptShort(e.a.docProposed.date)+' · '+cf12h(e.a.docProposed.time):pcApptWhen(e.a):pcApptWhen(e.a))),e.ph==='declined'?/*#__PURE__*/React.createElement("button",{className:"btn3d soft pill",onClick:()=>onOpenDoctor(doc),style:{flex:'none',fontSize:12,fontWeight:700,padding:'9px 14px',color:'var(--green-700)'}},e.a.docProposed?tr('See new time'):tr('Request a new time')):e.ph==='cancelled'||e.ph==='expired'||e.ph==='doc_noshow'?/*#__PURE__*/React.createElement("button",{className:"btn3d soft pill",onClick:()=>onOpenDoctor(doc),style:{flex:'none',fontSize:12,fontWeight:700,padding:'9px 14px',color:'var(--green-700)'}},tr('Book a new time')):/*#__PURE__*/React.createElement("button",{className:"btn3d soft pill",onClick:()=>onOpenDoctor(doc),style:{flex:'none',fontSize:12,fontWeight:700,padding:'9px 14px',color:'var(--green-700)'}},tr('Details')));}))),upcoming.length>0&&/*#__PURE__*/React.createElement("div",{style:{marginBottom:16}},/*#__PURE__*/React.createElement(Eyebrow,{icon:Ic.cal({width:14,height:14}),n:upcoming.length},tr('Upcoming appointments')),/*#__PURE__*/React.createElement("div",{style:{display:'flex',flexDirection:'column',gap:10}},upcoming.map(e=>{const doc=docBySeed(e.seed,e.a.docName);return/*#__PURE__*/React.createElement("div",{key:e.seed,className:"card",style:{padding:'13px 14px'}},/*#__PURE__*/React.createElement("div",{style:{display:'flex',alignItems:'center',gap:11}},/*#__PURE__*/React.createElement(PCDocGlyph,{doc:doc,size:44}),/*#__PURE__*/React.createElement("div",{style:{flex:1,minWidth:0}},/*#__PURE__*/React.createElement("div",{style:{display:'flex',alignItems:'center',gap:7,flexWrap:'wrap'}},/*#__PURE__*/React.createElement("span",{style:{fontSize:14.5,fontWeight:800,color:'var(--ink)'}},doc.name),statusChip(e.ph)),/*#__PURE__*/React.createElement("div",{style:{display:'inline-flex',alignItems:'center',gap:6,fontSize:11.5,fontWeight:700,color:'var(--green-700)',marginTop:3}},Ic.check({width:13,height:13})," ",trf('Booked · 30-min call on {date} at {time}',{date:window.cfFmtApptShort(e.a.date),time:window.cf12h(e.a.time)})),/*#__PURE__*/React.createElement("div",{className:"muted",style:{fontSize:10.5,fontWeight:600,marginTop:3,lineHeight:1.4}},trf('No charge now — you pay {fee} when the visit begins.',{fee:window.cfMoney?cfMoney(window.CF_FEE_USD):'$99'})))),window.PatientJoinButton?/*#__PURE__*/React.createElement(PatientJoinButton,{appt:e.a,onJoin:()=>onJoinCall(doc),style:{width:'100%',marginTop:11,fontSize:12.5,fontWeight:700,padding:'11px',gap:7}}):/*#__PURE__*/React.createElement("button",{className:"btn3d pill",onClick:()=>onJoinCall(doc),style:{width:'100%',marginTop:11,fontSize:12.5,fontWeight:700,padding:'11px',gap:7}},Ic.phone({width:15,height:15})," ",tr('Enter waiting room')));}))),records.length>0&&/*#__PURE__*/React.createElement("div",{style:{marginBottom:4}},/*#__PURE__*/React.createElement(Eyebrow,{icon:Ic.doc({width:14,height:14}),n:records.length},tr('Past consultations')),/*#__PURE__*/React.createElement("div",{className:"card",style:{padding:'4px 14px'}},records.map((rec,i)=>/*#__PURE__*/React.createElement("button",{key:rec.id,onClick:()=>setReportRec(rec),style:{width:'100%',border:'none',background:'none',cursor:'pointer',fontFamily:'inherit',textAlign:'start',display:'flex',alignItems:'center',gap:11,padding:'12px 0',borderTop:i===0?'none':'1px solid rgba(120,140,115,.16)'}},window.CoAvatar?/*#__PURE__*/React.createElement(CoAvatar,{name:rec.docName,uid:rec.docUid,photo:rec.photo,size:44}):/*#__PURE__*/React.createElement("div",{style:{width:44,height:44,borderRadius:'50%',flex:'none',background:'#7fae6a',border:'2px solid rgba(255,255,255,.9)'}}),/*#__PURE__*/React.createElement("div",{style:{flex:1,minWidth:0}},/*#__PURE__*/React.createElement("div",{style:{fontSize:14,fontWeight:800,color:'var(--ink)',whiteSpace:'nowrap',overflow:'hidden',textOverflow:'ellipsis'}},rec.docName),/*#__PURE__*/React.createElement("div",{className:"muted",style:{fontSize:11.5,fontWeight:600,whiteSpace:'nowrap',overflow:'hidden',textOverflow:'ellipsis'}},tr(rec.reason)," \xB7 ",window.coFmtDur?coFmtDur(rec.durationSec):''," \xB7 ",pcRel(rec.endedAt)),/*#__PURE__*/React.createElement("div",{style:{display:'flex',alignItems:'center',gap:6,marginTop:6}},/*#__PURE__*/React.createElement("span",{className:"rec-pill"},Ic.doc({width:11,height:11})," ",tr('Report')),rec.sharedExport?/*#__PURE__*/React.createElement("span",{className:"rec-pill soft"},Ic.clip({width:11,height:11})," ",tr('Export')):null)),/*#__PURE__*/React.createElement("span",{style:{color:'var(--muted-2)',flex:'none',display:'flex'}},Ic.chevR({width:18,height:18})))))),reportRec&&window.ConsultPdfViewer&&/*#__PURE__*/React.createElement(ConsultPdfViewer,{rec:reportRec,initial:"report",doctorName:reportRec.docName,onClose:()=>setReportRec(null)}),/*#__PURE__*/React.createElement("div",{style:{height:1,background:'rgba(120,140,115,.16)',margin:'6px 2px 0'}}));}Object.assign(window,{CFPatientConsults,usePatientConsults,cfSavePatientConsult,cfSeedPatientDemo,PatientConsultHub});
})();
}catch(e){cfFallo(e)}
try{
(function(){/* ===================================================================
   DOCTOR PRACTICE REPORT (PDF) — downloadable from the doctor's Profile.

   The doctor picks a window — Last 7 days · Last month · Last 6 months ·
   Last 12 months · Last 2 years — OR a single calendar month (e.g.
   "May 2026"), and gets a clean clinical-paper PDF of their practice
   numbers for that period: consultations, telehealth earnings, new
   patients, average rating, a month-by-month breakdown, and a payout
   summary. Rendered with the SAME PDF chrome + paper styling as the
   consultation reports (pdf-ov / pdf-page / rep-* classes) and the same
   simulated "Saved to your device" download, so it reads as one system.

   AUDIT1 §6 (8 Nov 2026, the audit of 5 Nov · M27) — only REAL records:
   the consultations are the doctor's own completed calls (consults.jsx ›
   CFConsults, written by cfSaveConsult when a call ends), the earnings those
   calls × the doctor's own fee, new patients those whose first real call
   falls in the period, the rating the average of real reviews (reviews.jsx;
   none yet → «No reviews yet»). Nothing comes from a hash or a stored
   baseline any more, and a figure with no record behind it reads «—».
   =================================================================== */const DR_RANGE_LABELS={'7d':'Last 7 days','1m':'Last month','6m':'Last 6 months','12m':'Last 12 months','2y':'Last 2 years'};const DR_RANGE_CFG={'7d':{days:7,months:0},'1m':{days:30,months:1},'6m':{days:182,months:6},'12m':{days:365,months:12},'2y':{days:730,months:24}};const drHash=s=>{let h=2166136261;for(let i=0;i<(s||'').length;i++){h^=s.charCodeAt(i);h=Math.imul(h,16777619);}return h>>>0;};const drMoney=n=>'$'+Number(n||0).toLocaleString('en-US');const drLocale=()=>{try{return window.cfLocale?cfLocale():'en-US';}catch(e){return'en-US';}};function drFmtDate(d){return d.toLocaleDateString(drLocale(),{day:'numeric',month:'short',year:'numeric'});}/* AUDIT1 §6 — the doctor's REAL completed consultations between two moments */function cfDocRealConsults(fromMs,toMs){try{const all=window.CFConsults&&CFConsults.all?CFConsults.all():[];return all.filter(r=>r&&Number(r.endedAt)>=fromMs&&Number(r.endedAt)<=toMs);}catch(e){return[];}}/* new patients = the patients whose FIRST real consultation falls in the window */function cfDocNewPatients(fromMs,toMs){try{const all=window.CFConsults&&CFConsults.all?CFConsults.all():[],first={};all.forEach(r=>{const k=r&&(r.patientUid||r.seed);if(!k)return;const t=Number(r.endedAt);if(!(k in first)||t<first[k])first[k]=t;});return Object.keys(first).filter(k=>first[k]>=fromMs&&first[k]<=toMs).length;}catch(e){return 0;}}/* APP RULE: a doctor's rating is the average of REAL reviews (reviews.jsx);
   with none, null. Same review identity (uid seed + specialty→category) the
   patient directory uses. */function drDoctorRating(doc){const rd={...doc,seed:window.CFNS&&CFNS.uid&&CFNS.uid()||doc.seed||doc.uid||doc.email||'doc',cat:typeof SPEC_TO_CAT!=='undefined'&&SPEC_TO_CAT[doc.specialty]||doc.cat||'gastro'};return window.cfDoctorRating?cfDoctorRating(rd):null;}/* a list of the last n calendar months, newest first */function drRecentMonths(n){const loc=drLocale();const out=[];const now=new Date();for(let i=0;i<n;i++){const dd=new Date(now.getFullYear(),now.getMonth()-i,1);out.push({key:dd.getFullYear()+'-'+String(dd.getMonth()+1).padStart(2,'0'),label:dd.toLocaleDateString(loc,{month:'long',year:'numeric'}),date:dd});}return out;}/* build a period object (range mode) */function drBuildRangePeriod(rangeId,doc){const loc=drLocale();const fee=doc.fee||79;const cfg=DR_RANGE_CFG[rangeId]||DR_RANGE_CFG['1m'];const now=new Date();const start=new Date(now);start.setDate(now.getDate()-cfg.days);let buckets=[],from=start.getTime();if(rangeId==='7d'){buckets=[{key:'7d',label:tr('Last 7 days'),consults:cfDocRealConsults(start.getTime(),now.getTime()).length}];}else{for(let i=0;i<cfg.months;i++){const dd=new Date(now.getFullYear(),now.getMonth()-i,1),end=new Date(now.getFullYear(),now.getMonth()-i+1,1);const key=dd.getFullYear()+'-'+String(dd.getMonth()+1).padStart(2,'0');buckets.push({key,label:dd.toLocaleDateString(loc,{month:'short',year:'numeric'}),consults:cfDocRealConsults(dd.getTime(),end.getTime()-1).length});from=dd.getTime();}}buckets.forEach(b=>{b.earnings=b.consults*fee;});return{mode:'range',id:rangeId,label:tr(DR_RANGE_LABELS[rangeId]),rangeStr:drFmtDate(start)+' – '+drFmtDate(now),buckets,from,to:now.getTime(),rating:drDoctorRating(doc)};}/* build a period object (single calendar month) */function drBuildMonthPeriod(key,doc){const loc=drLocale();const fee=doc.fee||79;const[y,m]=key.split('-').map(Number);const dd=new Date(y,m-1,1);const last=new Date(y,m,0);const to=new Date(y,m,1).getTime()-1;const consults=cfDocRealConsults(dd.getTime(),to).length;const short=dd.toLocaleDateString(loc,{month:'short',year:'numeric'});return{mode:'month',id:key,label:dd.toLocaleDateString(loc,{month:'long',year:'numeric'}),rangeStr:'1 – '+last.getDate()+' '+short,buckets:[{key,label:short,consults,earnings:consults*fee}],from:dd.getTime(),to,rating:drDoctorRating(doc)};}/* ===================================================================
   The clinical-paper report page
   =================================================================== */function DoctorPracticeReportPage({period,doc,prof}){const fee=doc.fee||79;const totalConsults=period.buckets.reduce((s,b)=>s+b.consults,0);const earnings=totalConsults*fee;const platform=totalConsults*20;const gross=totalConsults*(fee+20);const newPatients=cfDocNewPatients(period.from||0,period.to||Date.now());const none=!totalConsults;/* AUDIT1 §6 — no real record → «—» */const ref='CF-RP-'+(drHash(period.id+'|'+totalConsults)%100000).toString().padStart(5,'0');const showBreakdown=period.buckets.length>1;const Stat=({v,k})=>/*#__PURE__*/React.createElement("div",{className:"rep-stat"},/*#__PURE__*/React.createElement("span",{className:"rep-stat-v"},v),/*#__PURE__*/React.createElement("span",{className:"rep-stat-k"},k));return/*#__PURE__*/React.createElement("div",{className:"pdf-page"},/*#__PURE__*/React.createElement("div",{className:"rep-head"},/*#__PURE__*/React.createElement("div",{style:{display:'flex',alignItems:'center',gap:10}},/*#__PURE__*/React.createElement("img",{src:"assets/cf-logo-mark.png",alt:"Chronic Friends",style:{width:34,height:34*0.78,borderRadius:6,objectFit:'cover',flex:'none',boxShadow:'0 1px 3px rgba(20,60,25,.3)'}}),/*#__PURE__*/React.createElement("div",null,/*#__PURE__*/React.createElement("div",{className:"rep-brand"},"Chronic Friends"),/*#__PURE__*/React.createElement("div",{className:"rep-brand-sub"},tr('Practice report')))),/*#__PURE__*/React.createElement("div",{style:{display:'flex',flexDirection:'column',alignItems:'flex-end',textAlign:'right',flex:'none'}},/*#__PURE__*/React.createElement("div",{className:"rep-doctype"},tr('Activity summary')),/*#__PURE__*/React.createElement("div",{className:"rep-ref"},tr('Ref')," ",ref))),/*#__PURE__*/React.createElement("div",{className:"rep-meta"},/*#__PURE__*/React.createElement("div",null,/*#__PURE__*/React.createElement("span",{className:"rep-meta-k"},tr('Clinician')),/*#__PURE__*/React.createElement("span",{className:"rep-meta-v"},prof.name||tr('Doctor'))),/*#__PURE__*/React.createElement("div",null,/*#__PURE__*/React.createElement("span",{className:"rep-meta-k"},tr('Specialty')),/*#__PURE__*/React.createElement("span",{className:"rep-meta-v"},tr(doc.specialty||'Gastroenterologist'))),/*#__PURE__*/React.createElement("div",null,/*#__PURE__*/React.createElement("span",{className:"rep-meta-k"},tr('Period')),/*#__PURE__*/React.createElement("span",{className:"rep-meta-v"},period.label)),/*#__PURE__*/React.createElement("div",null,/*#__PURE__*/React.createElement("span",{className:"rep-meta-k"},tr('Dates')),/*#__PURE__*/React.createElement("span",{className:"rep-meta-v"},period.rangeStr)),/*#__PURE__*/React.createElement("div",null,/*#__PURE__*/React.createElement("span",{className:"rep-meta-k"},tr('Location')),/*#__PURE__*/React.createElement("span",{className:"rep-meta-v"},(doc.hospitalCity?doc.hospitalCity+', ':'')+tr(doc.country||'Spain'))),/*#__PURE__*/React.createElement("div",null,/*#__PURE__*/React.createElement("span",{className:"rep-meta-k"},tr('Generated')),/*#__PURE__*/React.createElement("span",{className:"rep-meta-v"},drFmtDate(new Date())))),/*#__PURE__*/React.createElement("div",{className:"rep-sec"},/*#__PURE__*/React.createElement("div",{className:"rep-h"},/*#__PURE__*/React.createElement("span",{className:"rep-h-n"},"1"),tr('Summary')),/*#__PURE__*/React.createElement("div",{className:"rep-stats"},/*#__PURE__*/React.createElement(Stat,{v:none?'—':totalConsults,k:tr('Consultations')}),/*#__PURE__*/React.createElement(Stat,{v:none?'—':drMoney(earnings),k:tr('Earnings')}),/*#__PURE__*/React.createElement(Stat,{v:newPatients?newPatients:'—',k:tr('New patients')}),/*#__PURE__*/React.createElement(Stat,{v:period.rating!=null?period.rating:tr('No reviews yet'),k:tr('Avg rating')}))),showBreakdown&&/*#__PURE__*/React.createElement("div",{className:"rep-sec"},/*#__PURE__*/React.createElement("div",{className:"rep-h"},/*#__PURE__*/React.createElement("span",{className:"rep-h-n"},"2"),tr('Month-by-month')),/*#__PURE__*/React.createElement("table",{className:"rep-labs"},/*#__PURE__*/React.createElement("thead",null,/*#__PURE__*/React.createElement("tr",null,/*#__PURE__*/React.createElement("th",null,tr('Month')),/*#__PURE__*/React.createElement("th",{style:{textAlign:'end'}},tr('Consultations')),/*#__PURE__*/React.createElement("th",{style:{textAlign:'end'}},tr('Earnings')))),/*#__PURE__*/React.createElement("tbody",null,period.buckets.map(b=>/*#__PURE__*/React.createElement("tr",{key:b.key},/*#__PURE__*/React.createElement("td",{style:{fontWeight:600}},b.label),/*#__PURE__*/React.createElement("td",{style:{textAlign:'end',fontWeight:700}},b.consults||'—'),/*#__PURE__*/React.createElement("td",{style:{textAlign:'end'}},b.consults?drMoney(b.earnings):'—')))))),/*#__PURE__*/React.createElement("div",{className:"rep-sec"},/*#__PURE__*/React.createElement("div",{className:"rep-h"},/*#__PURE__*/React.createElement("span",{className:"rep-h-n"},showBreakdown?'3':'2'),tr('Payout summary')),/*#__PURE__*/React.createElement("table",{className:"rep-table"},/*#__PURE__*/React.createElement("tbody",null,/*#__PURE__*/React.createElement("tr",null,/*#__PURE__*/React.createElement("td",{style:{fontWeight:600}},tr('Patients paid (gross)')),/*#__PURE__*/React.createElement("td",{style:{textAlign:'end',color:'#5a6b5e'}},none?'—':trf('{n} calls',{n:totalConsults})),/*#__PURE__*/React.createElement("td",{style:{textAlign:'end',fontWeight:700}},none?'—':drMoney(gross))),/*#__PURE__*/React.createElement("tr",null,/*#__PURE__*/React.createElement("td",{style:{fontWeight:600}},tr('Chronic Friends platform fee')),/*#__PURE__*/React.createElement("td",{style:{textAlign:'end',color:'#5a6b5e'}},trf('{p} / call',{p:'$20'})),/*#__PURE__*/React.createElement("td",{style:{textAlign:'end',color:'#c0463f',fontWeight:700}},none?'—':'−'+drMoney(platform))),/*#__PURE__*/React.createElement("tr",null,/*#__PURE__*/React.createElement("td",{style:{fontWeight:800}},tr('Your net payout')),/*#__PURE__*/React.createElement("td",null),/*#__PURE__*/React.createElement("td",{style:{textAlign:'end',fontWeight:800,color:'#1f7a34'}},none?'—':drMoney(earnings))))),/*#__PURE__*/React.createElement("div",{className:"rep-followup",style:{marginTop:12}},/*#__PURE__*/React.createElement("span",{className:"rep-fu-k"},tr('Paid to')),/*#__PURE__*/React.createElement("span",null,doc.payoutLast4?(doc.payoutBank?doc.payoutBank+' ':'')+'•••• '+doc.payoutLast4:'—'))),/*#__PURE__*/React.createElement("div",{className:"rep-foot"},/*#__PURE__*/React.createElement("span",null,tr('Chronic Friends · Confidential practice record')),/*#__PURE__*/React.createElement("span",null,prof.name||tr('Doctor'))));}/* ===================================================================
   PDF viewer overlay (single document + simulated download)
   =================================================================== */function DoctorReportPdfViewer({period,onClose}){useT();const[dl,setDl]=React.useState('idle');const rtl=!!(window.I18n&&I18n.isRTL&&I18n.isRTL());const doc=window.CFDoctor&&CFDoctor.get&&CFDoctor.get()||{};const prof=window.CFProfile&&CFProfile.get&&CFProfile.get()||{};const Back=Ic.chevL;/* turns round by itself in Arabic (RTL1, icons.jsx) */const download=()=>{if(dl!=='idle')return;setDl('working');setTimeout(()=>{setDl('done');setTimeout(()=>setDl('idle'),2200);},1300);};return/*#__PURE__*/React.createElement(SheetPortal,null,/*#__PURE__*/React.createElement("div",{className:"pdf-ov",dir:rtl?'rtl':'ltr'},/*#__PURE__*/React.createElement("div",{className:"pdf-topbar"},/*#__PURE__*/React.createElement("button",{className:"pdf-tbtn",onClick:onClose,"aria-label":tr('Close')},/*#__PURE__*/React.createElement(Back,{width:20,height:20})),/*#__PURE__*/React.createElement("div",{style:{flex:1,minWidth:0,textAlign:'center'}},/*#__PURE__*/React.createElement("div",{className:"pdf-title"},tr('Practice report')),/*#__PURE__*/React.createElement("div",{className:"pdf-sub"},period.label," \xB7 ",period.rangeStr)),/*#__PURE__*/React.createElement("button",{className:"pdf-tbtn",onClick:download,"aria-label":tr('Download')},dl==='working'?/*#__PURE__*/React.createElement("span",{className:"cf-spin",style:{width:17,height:17,borderRadius:'50%',border:'2px solid rgba(255,255,255,.4)',borderTopColor:'#fff',display:'inline-block'}}):dl==='done'?Ic.check({width:19,height:19}):Ic.download({width:19,height:19}))),/*#__PURE__*/React.createElement("div",{className:"pdf-scroll no-scrollbar"},/*#__PURE__*/React.createElement(DoctorPracticeReportPage,{period:period,doc:doc,prof:prof}),/*#__PURE__*/React.createElement("div",{className:"pdf-pagecount"},tr('End of document'))),dl==='done'&&/*#__PURE__*/React.createElement("div",{className:"pdf-toast"},Ic.check({width:15,height:15})," ",tr('Saved to your device'))));}/* ===================================================================
   Picker sheet — choose a range OR a specific month, then download
   =================================================================== */function DocReportSheet({initialRange,onClose,onGenerate}){useT();const doc=window.CFDoctor&&CFDoctor.get&&CFDoctor.get()||{};const[mode,setMode]=React.useState('range');/* 'range' | 'month' */const[rangeId,setRangeId]=React.useState(initialRange||'1m');const[monthKey,setMonthKey]=React.useState(null);const months=drRecentMonths(24);const RANGE_IDS=['7d','1m','6m','12m','2y'];const seg=(val,label)=>/*#__PURE__*/React.createElement("button",{key:val,onClick:()=>setMode(val),style:{flex:1,padding:'11px 6px',borderRadius:12,border:'none',cursor:'pointer',fontFamily:'inherit',fontSize:13,fontWeight:800,color:mode===val?'#fff':'var(--ink-soft)',background:mode===val?'linear-gradient(180deg,#7bd853,#54b035)':'#fff',boxShadow:mode===val?'0 5px 11px rgba(58,140,45,.38),inset 0 2px 2px rgba(255,255,255,.5)':'inset 0 0 0 1px rgba(120,150,115,.18)'}},label);const generate=()=>{if(mode==='range')onGenerate(drBuildRangePeriod(rangeId,doc));else if(monthKey)onGenerate(drBuildMonthPeriod(monthKey,doc));};const canGo=mode==='range'||!!monthKey;return/*#__PURE__*/React.createElement(SheetPortal,null,/*#__PURE__*/React.createElement("div",{className:"sheet-backdrop",onClick:onClose},/*#__PURE__*/React.createElement("div",{className:"sheet",onClick:e=>e.stopPropagation(),style:{maxHeight:'86%',display:'flex',flexDirection:'column'}},/*#__PURE__*/React.createElement("div",{className:"sheet-grab",style:{flex:'none'}}),/*#__PURE__*/React.createElement("div",{style:{display:'flex',alignItems:'center',gap:12,marginBottom:12,flex:'none'}},/*#__PURE__*/React.createElement("span",{className:"med-chip c-green",style:{width:42,height:42,borderRadius:13,flex:'none'}},Ic.download({width:20,height:20})),/*#__PURE__*/React.createElement("div",{style:{flex:1,minWidth:0}},/*#__PURE__*/React.createElement("div",{style:{fontSize:19,fontWeight:800,color:'var(--ink)',letterSpacing:'-.01em'}},tr('Download report')),/*#__PURE__*/React.createElement("div",{style:{fontSize:12.5,fontWeight:600,color:'var(--muted)'}},tr('Choose a period, then save the PDF'))),/*#__PURE__*/React.createElement("button",{"aria-label":tr('Close'),className:"btn3d soft round",onClick:onClose,style:{width:40,height:40,flex:'none'}},Ic.x({width:18,height:18}))),/*#__PURE__*/React.createElement("div",{style:{display:'flex',gap:8,marginBottom:14,flex:'none'}},seg('range',tr('By range')),seg('month',tr('By month'))),/*#__PURE__*/React.createElement("div",{className:"no-scrollbar",style:{flex:'1 1 auto',minHeight:0,overflowY:'auto',margin:'0 -2px',padding:'2px 2px'}},mode==='range'?/*#__PURE__*/React.createElement("div",{style:{display:'flex',flexDirection:'column',gap:9}},RANGE_IDS.map(id=>{const on=rangeId===id;return/*#__PURE__*/React.createElement("button",{key:id,onClick:()=>setRangeId(id),className:"lrow",style:{width:'100%',border:'none',cursor:'pointer',fontFamily:'inherit',textAlign:'start',display:'flex',alignItems:'center',gap:12,padding:'13px 15px',borderRadius:15,background:on?'linear-gradient(180deg,#eaf7e1,#dff0d2)':'#fff',boxShadow:on?'inset 0 0 0 1.5px rgba(86,184,63,.5)':'inset 0 0 0 1px rgba(120,150,115,.16)'}},/*#__PURE__*/React.createElement("span",{className:"med-chip c-teal",style:{width:36,height:36,borderRadius:11,flex:'none'}},Ic.cal({width:17,height:17})),/*#__PURE__*/React.createElement("span",{style:{flex:1,fontSize:14.5,fontWeight:700,color:'var(--ink)'}},tr(DR_RANGE_LABELS[id])),on&&/*#__PURE__*/React.createElement("span",{style:{color:'var(--green-600)',flex:'none',display:'flex'}},Ic.check({width:19,height:19})));})):/*#__PURE__*/React.createElement("div",{style:{display:'flex',flexDirection:'column',gap:8}},months.map(mo=>{const on=monthKey===mo.key;return/*#__PURE__*/React.createElement("button",{key:mo.key,onClick:()=>setMonthKey(mo.key),className:"lrow",style:{width:'100%',border:'none',cursor:'pointer',fontFamily:'inherit',textAlign:'start',display:'flex',alignItems:'center',gap:12,padding:'12px 15px',borderRadius:14,background:on?'linear-gradient(180deg,#eaf7e1,#dff0d2)':'#fff',boxShadow:on?'inset 0 0 0 1.5px rgba(86,184,63,.5)':'inset 0 0 0 1px rgba(120,150,115,.16)'}},/*#__PURE__*/React.createElement("span",{style:{flex:1,fontSize:14.5,fontWeight:700,color:'var(--ink)'}},mo.label),on&&/*#__PURE__*/React.createElement("span",{style:{color:'var(--green-600)',flex:'none',display:'flex'}},Ic.check({width:19,height:19})));}))),/*#__PURE__*/React.createElement("div",{style:{flex:'none',paddingTop:14}},/*#__PURE__*/React.createElement("button",{className:"btn3d",onClick:generate,disabled:!canGo,style:{width:'100%',padding:'15px',fontSize:15,fontWeight:700,gap:9,opacity:canGo?1:.5}},Ic.download({width:18,height:18})," ",tr('Download PDF'))))));}Object.assign(window,{DocReportSheet,DoctorReportPdfViewer,DoctorPracticeReportPage,drBuildRangePeriod,drBuildMonthPeriod,cfDocRealConsults,cfDocNewPatients});
})();
}catch(e){cfFallo(e)}
try{
(function(){/* ===================================================================
   DOCTOR SPACE — the verified doctor's experience (auth.role === 'doctor').
   Three tabs: Dashboard · Schedule · Profile. Doctors never see the
   patient diary, community or medication — their role is consulting.

   VISUAL SYSTEM: identical to the patient app. Same forest-image header
   with the fluorescent wavy seam + title below, same neumorphic 3D buttons,
   same glass cards, same green bottom tab bar and colours. Only the
   ARCHITECTURE (the three doctor tabs and their tools) differs.

   • CFDoctor   — the signed-in doctor's clinical profile (specialty,
                  country, licence, fee, bio, verified flag, availability),
                  stored per-account so each doctor keeps their own.
   • Name + avatar come from the shared CFProfile / UserAvatar
                  (project rule: the signed-in user is always UserAvatar).
   =================================================================== */const{useState:useDoc,useEffect:useDocE}=React;const CF_DOC_KEY='cf_doctor_v1';function cfLoadDoctor(){try{return JSON.parse(localStorage.getItem(CF_DOC_KEY))||null;}catch(e){return null;}}const CFDoctor={data:cfLoadDoctor(),listeners:new Set(),subscribe(fn){this.listeners.add(fn);return()=>this.listeners.delete(fn);},/* Self-heal: if the in-memory snapshot was captured before this account's
     namespace settled (e.g. a session switch), re-read from storage instead of
     reporting "no record" — that false negative is what let the seed below
     overwrite a doctor's saved availability with defaults. */get(){if(this.data==null)this.data=cfLoadDoctor();return this.data;},persist(){try{localStorage.setItem(CF_DOC_KEY,JSON.stringify(this.data));}catch(e){}},save(patch){this.data={...(this.data||{}),...patch};this.persist();this.listeners.forEach(fn=>fn());}};function useDoctor(){const[,f]=useDoc(0);useDocE(()=>CFDoctor.subscribe(()=>f(x=>x+1)),[]);return CFDoctor.get();}const DOC_SPECS=['Gastroenterologist','IBD Specialist','Colorectal Surgeon','Dietitian','Pediatric GI','Psychologist','Dermatologist','Rheumatologist'];const DOC_COUNTRIES=['Spain','France','Germany','Italy','Portugal','United Kingdom','United States','Mexico','Argentina','Morocco','Egypt','United Arab Emirates'];const DOC_DAYS=[['MO',1],['TU',2],['WE',3],['TH',4],['FR',5],['SA',6],['SU',0]];const DOC_DAY_FULL={0:'Sunday',1:'Monday',2:'Tuesday',3:'Wednesday',4:'Thursday',5:'Friday',6:'Saturday'};const DOC_SLOTS_ALL=['09:00','09:30','10:00','10:30','11:00','13:30','14:00','15:00','16:00','16:30','17:00'];/* ---- per-day availability ------------------------------------------------
   A doctor sets the times they offer ON EACH DAY independently (e.g. Friday
   3pm, Saturday 9am). The source of truth is doc.avail — a map of weekday
   number → [slots]. doc.days / doc.slots are kept as DERIVED fields so every
   older reader (booking, schedule summary, propose-time) keeps working.
   cfDocAvail() also upgrades a legacy doc (days[] + one shared slots[]) into
   the per-day map on the fly. */function cfDocAvail(doc){doc=doc||{};const out={};if(doc.avail&&typeof doc.avail==='object'&&!Array.isArray(doc.avail)){Object.keys(doc.avail).forEach(k=>{const arr=doc.avail[k];if(Array.isArray(arr)&&arr.length)out[+k]=arr.slice().sort();});return out;}const days=Array.isArray(doc.days)?doc.days:[];const slots=Array.isArray(doc.slots)&&doc.slots.length?doc.slots:[];days.forEach(n=>{if(slots.length)out[+n]=slots.slice();});return out;}/* flatten a per-day map back to days[] + union slots[] for back-compat readers */function cfAvailDerive(avail){const days=Object.keys(avail).map(Number).filter(n=>avail[n]&&avail[n].length).sort((a,b)=>a-b);const set={};days.forEach(n=>avail[n].forEach(s=>{set[s]=1;}));return{days,slots:Object.keys(set).sort()};}/* the slots a doctor offers on a specific date (its weekday), per-day aware */function cfDocSlotsForDate(doc,dateStr){try{const dow=new Date(dateStr+'T00:00:00').getDay();const m=cfDocAvail(doc);return m[dow]||[];}catch(e){return[];}}/* ---- pending appointment requests (the doctor's inbox) -------------------
   Patients ask for a slot from their app; the request lands in THEIR private
   `cf-appointments` store, keyed by this doctor's seed (= the doctor's uid).
   We scan every account's store for requests addressed to the signed-in
   doctor, and seed a couple of demo requests so the inbox is never empty.
   The doctor's confirm/decline decision is recorded per-account so it sticks. */const CF_DOC_REQ_STATE_KEY='cf_doc_req_state_v1';/* {reqId: 'confirmed'|'declined'} — namespaced to the doctor *//* No demo requests — a first-time doctor's inbox starts empty and fills only
   from REAL patient bookings (the cross-account scan in cfDocRequests). */const CF_DOC_REQ_POOL=[];function cfReqStateLoad(){try{return JSON.parse(localStorage.getItem(CF_DOC_REQ_STATE_KEY))||{};}catch(e){return{};}}function cfReqStateSave(m){try{localStorage.setItem(CF_DOC_REQ_STATE_KEY,JSON.stringify(m));}catch(e){}}function cfDocReqDate(daysOut){const d=new Date();d.setDate(d.getDate()+daysOut);return`${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`;}function cfReqAgo(ms){const m=Math.max(1,Math.round((Date.now()-(ms||Date.now()))/60000));if(m<60)return trf('{n} min ago',{n:m});const h=Math.round(m/60);if(h<24)return trf('{n}h ago',{n:h});return trf('{n}d ago',{n:Math.round(h/24)});}/* gather pending + handled requests for the signed-in doctor */function cfDocRequests(){const me=window.CFNS&&CFNS.uid&&CFNS.uid()||null;const handled=cfReqStateLoad();/* a recorded decision can be a legacy string or {state, at}. A decision only
     applies to the request version it was made on — if the patient later sends a
     NEWER request (bigger requestedAt), it supersedes the old decision. */const stateOf=id=>{const h=handled[id];return h&&typeof h==='object'?h.state:h;};const out=[];/* real cross-account requests addressed to this doctor */try{if(me){const suffix=':cf-appointments';for(let i=0;i<localStorage.length;i++){const k=localStorage.key(i);if(!k||k.indexOf('cfns:')!==0||k.lastIndexOf(suffix)!==k.length-suffix.length)continue;const patUid=k.slice(5,k.length-suffix.length);/* 'pat:<email>' */if(patUid.indexOf('doc:')===0)continue;/* skip doctor stores */let store=null;try{store=JSON.parse(localStorage.getItem(k));}catch(e){}const a=store&&store[me];/* closed appointments are not requests: completed visits, cancelled
           bookings (either side — no charge) and legacy 'paid' records */if(!a||a.status==='paid'||a.status==='completed'||a.status==='cancelled'||a.done)continue;const prof=window.cfProfileForUid?cfProfileForUid(patUid):null;const id='real:'+patUid;const reqAt=a.requestedAt||Date.now();const h=handled[id];let st=stateOf(id);if(st&&h&&typeof h==='object'&&h.at&&reqAt>h.at)st=null;/* newer request → reopen */if(!st)st=a.docConfirmed?'confirmed':a.docDeclined?'declined':'pending';out.push({id,real:true,patUid,storeKey:k,name:prof&&prof.name||a.patient||tr('Patient'),reason:a.reason||'Consultation',date:a.date,time:a.time,requestedAt:reqAt,state:st});}}}catch(e){}/* demo requests so the inbox demonstrates the flow */CF_DOC_REQ_POOL.forEach(p=>{const id='demo:'+p.seed;out.push({id,real:false,name:p.name,reason:p.reason,photo:window.cfPfp?cfPfp('crohnfriends-'+p.seed,120,p.name):null,/* §1 1.0.8b: on-device avatar */date:cfDocReqDate(p.daysOut),time:p.time,requestedAt:Date.now()-p.agoMin*60000,state:stateOf(id)||'pending'});});return out.filter(r=>r.state!=='declined').sort((a,b)=>(a.state==='pending'?0:1)-(b.state==='pending'?0:1)||a.requestedAt-b.requestedAt);}/* seed a doctor profile the first time the doctor space loads */function cfEnsureDoctor(){/* Source of truth is what's ACTUALLY in this account's storage right now —
     never the possibly-stale in-memory snapshot. Only seed defaults when this
     account has genuinely never saved a doctor profile; otherwise an existing
     doctor's specialty / availability / payout would be clobbered on reload. */const stored=cfLoadDoctor();if(stored){CFDoctor.data=stored;/* re-sync the cache to current storage *//* backfill fields added in later versions so existing doctors get them */const defaults={status:'Accepting new patients',years:12,practiceType:'both',hospital:'Hospital Universitari Vall d’Hebron',hospitalCity:'Barcelona',clinic:'Clínica Digestiva Sarrià'};const patch={};Object.keys(defaults).forEach(k=>{if(stored[k]===undefined)patch[k]=defaults[k];});if(Object.keys(patch).length)CFDoctor.save(patch);return;}const auth=window.CFAuth&&CFAuth.get()||{};const name=window.CFProfile&&CFProfile.get().name||auth.name||'Doctor';CFDoctor.save({specialty:auth.specialty||'Gastroenterologist',country:auth.country||'Spain',license:auth.license||'',fee:79,bio:"Gastroenterologist focused on inflammatory bowel disease. I work with each person to calm inflammation, simplify treatment and make living with Crohn's feel manageable.",status:'Accepting new patients',years:12,practiceType:'both',hospital:'Hospital Universitari Vall d’Hebron',hospitalCity:'Barcelona',clinic:'Clínica Digestiva Sarrià',verified:true,days:[1,2,3,4,5],slots:['09:00','09:30','10:00','11:00','14:00','15:00','16:30'],/* AUDIT1 §6 — no rating, no consultation baseline and no invented payout bank:
       the rating is the average of real reviews, the numbers come from real calls */payoutBank:'',payoutLast4:'',payoutHolder:name});}const cfDocLast=name=>(name||'Doctor').replace(/^Dr\.?\s+/i,'').trim().split(/\s+/).pop();const cfDhash=s=>{let h=2166136261;for(let i=0;i<(s||'').length;i++){h^=s.charCodeAt(i);h=Math.imul(h,16777619);}return h>>>0;};/* the doctor's upcoming consultations (demo data, deterministic per account).
   The first one is LIVE right now so the dashboard's "Join" CTA is meaningful;
   the rest are scheduled. Patients are OTHER people → on-device generated avatar (cfPfp). */function cfDocUpcoming(){/* No demo calls — a first-time doctor's schedule starts empty. Real upcoming
     calls come exclusively from confirmed patient requests (cfDocConfirmedCalls). */return[];}/* small money formatter */const docMoney=n=>'$'+Number(n).toLocaleString('en-US');/* #5 — confirmed appointment requests become real "Upcoming calls".
   The moment a doctor confirms a patient's request, that patient must appear in
   the schedule's Upcoming calls list. We read cfDocRequests(), keep the ones
   the doctor has confirmed (real cross-account requests AND demo ones), and
   shape each as a call object {name, reason, when, time, day, photo, real,
   patUid, seed} matching cfDocUpcoming so the same rows/markers render. */function cfDocConfirmedCalls(){const loc=window.cfLocale?cfLocale():'en-US';const now=new Date();const fmtT=d=>d.toLocaleTimeString(loc,{hour:'numeric',minute:'2-digit'});const fmtD=d=>d.toLocaleDateString(loc,{weekday:'short',month:'short',day:'numeric'});const sameDay=d=>d.toDateString()===now.toDateString();const tomorrow=new Date(now);tomorrow.setDate(now.getDate()+1);const rel=d=>sameDay(d)?tr('Today'):d.toDateString()===tomorrow.toDateString()?tr('Tomorrow'):fmtD(d);const reqs=window.cfDocRequests?cfDocRequests():[];return reqs.filter(r=>r.state==='confirmed'&&r.date&&r.time).map(r=>{const t=/^\d{2}:\d{2}/.test(r.time)?r.time.slice(0,5):'09:00';const when=new Date(r.date+'T'+t+':00');return{name:r.name,reason:r.reason||'Consultation',when,live:false,real:!!r.real,patUid:r.patUid,storeKey:r.storeKey||null,date:r.date,rawTime:t,photo:r.photo,seed:r.real?r.patUid:r.id,time:fmtT(when),day:rel(when),confirmed:true};}).filter(c=>c.when.getTime()>Date.now()-30*60000);}/* Stable start time for the demo "live now" call so the dashboard's waiting
   timer actually ticks up (a fresh at(-3) each render would freeze it). Anchors
   to ~3 min ago on first view and re-anchors only after a long gap, so a reload
   continues the wait instead of jumping to an absurd number. */function cfLiveStart(){const k='cf_doc_live_start_v1';try{let v=+localStorage.getItem(k);const now=Date.now();if(!v||isNaN(v)||now-v>60*60000){v=now-3*60000;localStorage.setItem(k,String(v));}return v;}catch(e){return Date.now()-3*60000;}}/* ===== verified-doctor badge — patient-app green gradient pill ===== */function VerifiedBadge({light,compact}){return/*#__PURE__*/React.createElement("span",{style:{display:'inline-flex',alignItems:'center',gap:5,flex:'none',whiteSpace:'nowrap',padding:'5px 12px 5px 8px',borderRadius:30,fontSize:11.5,fontWeight:800,letterSpacing:'.01em',background:'linear-gradient(180deg,#eaf7e1,#dcefce)',color:'var(--green-700)',boxShadow:'inset 0 0 0 1px rgba(86,184,63,.32)'}},/*#__PURE__*/React.createElement("span",{style:{width:16,height:16,borderRadius:'50%',flex:'none',display:'flex',alignItems:'center',justifyContent:'center',color:'#fff',background:'linear-gradient(180deg,#7bd853,#54b035)',boxShadow:'0 2px 5px rgba(58,140,45,.45)'}},/*#__PURE__*/React.createElement("svg",{width:"10",height:"10",viewBox:"0 0 16 16",fill:"currentColor"},/*#__PURE__*/React.createElement("path",{d:"M6.5 12.5l-4-4 1.4-1.4L6.5 9.7l5.6-5.6 1.4 1.4z"}))),compact?tr('Verified'):tr('Verified Doctor'));}/* amber "pending review" chip — matches the patient warm-chip vocabulary */function PendingChip({compact}){return/*#__PURE__*/React.createElement("span",{style:{display:'inline-flex',alignItems:'center',gap:5,flex:'none',whiteSpace:'nowrap',padding:'5px 12px',borderRadius:30,fontSize:11.5,fontWeight:800,background:'linear-gradient(180deg,#fdeed6,#f8ddb0)',color:'#8a5010',boxShadow:'inset 0 0 0 1px rgba(220,160,50,.35)'}},Ic.clock({width:13,height:13})," ",compact?tr('Pending'):tr('Pending review'));}/* ===== doctor welcome bar — mirrors the patient WelcomeBar:
   avatar (→ settings) · "Welcome, Dr. {name}" ===== */function DoctorWelcomeBar({onSettings,onProfile}){useProfile();useT();const prof=window.CFProfile&&CFProfile.get()||{};return/*#__PURE__*/React.createElement("div",{style:{display:'flex',alignItems:'center',gap:12,padding:'52px 24px 0'}},/*#__PURE__*/React.createElement("button",{className:"avatar-btn",onClick:onProfile||onSettings,"aria-label":tr('Profile')},/*#__PURE__*/React.createElement(UserAvatar,{name:prof.name,size:46}),/*#__PURE__*/React.createElement("span",{className:"gear-badge"},Ic.gear({width:11,height:11}))),/*#__PURE__*/React.createElement("div",{style:{display:'flex',flexDirection:'column',lineHeight:1.15,flex:1,minWidth:0}},/*#__PURE__*/React.createElement("span",{style:{color:'rgba(234,253,227,.82)',fontSize:12,fontWeight:600}},tr('Welcome,')),/*#__PURE__*/React.createElement("span",{style:{color:'#fff',fontSize:19,fontWeight:800,letterSpacing:'-.01em',textShadow:'0 1px 6px rgba(10,30,12,.45)',whiteSpace:'nowrap',overflow:'hidden',textOverflow:'ellipsis'}},window.cfDocTitledName?cfDocTitledName(prof,'last'):trf('Dr. {ln}',{ln:cfDocLast(prof.name)}))));}/* small reusable consultation row (avatar + name + meta + action) */function DocConsultRow({c,onJoin,first}){const avatar=c.real&&c.patUid&&window.PersonAvatar?/*#__PURE__*/React.createElement(PersonAvatar,{uid:c.patUid,name:c.name,size:44,ring:"2px solid rgba(255,255,255,.9)"}):/*#__PURE__*/React.createElement("div",{style:{width:44,height:44,borderRadius:'50%',flex:'none',backgroundImage:`url(${c.photo})`,backgroundSize:'cover',backgroundPosition:'center top',border:'2px solid rgba(255,255,255,.9)',boxShadow:'0 3px 8px -3px rgba(20,50,25,.45)'}});return/*#__PURE__*/React.createElement("div",{style:{display:'flex',alignItems:'center',gap:12,padding:'12px 0',borderTop:first?'none':'1px solid rgba(120,140,115,.16)'}},avatar,/*#__PURE__*/React.createElement("div",{style:{flex:1,minWidth:0}},/*#__PURE__*/React.createElement("div",{style:{fontSize:14,fontWeight:800,color:'var(--ink)',whiteSpace:'nowrap',overflow:'hidden',textOverflow:'ellipsis'}},c.name),/*#__PURE__*/React.createElement("div",{style:{fontSize:12,fontWeight:600,color:'var(--muted)',whiteSpace:'nowrap',overflow:'hidden',textOverflow:'ellipsis'}},c.day," \xB7 ",c.time," \xB7 ",tr(c.reason))),c.live?/*#__PURE__*/React.createElement("button",{className:"btn3d pill",onClick:()=>onJoin(c),style:{flex:'none',padding:'8px 16px',fontSize:12.5,fontWeight:700,gap:6}},Ic.phone({width:14,height:14})," ",tr('Join')):/*#__PURE__*/React.createElement("span",{className:"tchip",style:{flex:'none'}},c.day===tr('Today')?c.time:c.day));}/* ===== a single appointment-request row in the doctor's inbox ===== */function DocRequestRow({r,onConfirm,onDecline,first}){const pending=r.state==='pending';return/*#__PURE__*/React.createElement("div",{style:{padding:'14px 0',borderTop:first?'none':'1px solid rgba(120,140,115,.16)'}},/*#__PURE__*/React.createElement("div",{style:{display:'flex',alignItems:'center',gap:12}},r.real?/*#__PURE__*/React.createElement(PersonAvatar,{uid:r.patUid,name:r.name,size:44,ring:"2px solid rgba(255,255,255,.9)"}):/*#__PURE__*/React.createElement("div",{style:{width:44,height:44,borderRadius:'50%',flex:'none',backgroundImage:`url(${r.photo})`,backgroundSize:'cover',backgroundPosition:'center top',border:'2px solid rgba(255,255,255,.9)',boxShadow:'0 3px 8px -3px rgba(20,50,25,.45)'}}),/*#__PURE__*/React.createElement("div",{style:{flex:1,minWidth:0}},/*#__PURE__*/React.createElement("div",{style:{fontSize:14,fontWeight:800,color:'var(--ink)',whiteSpace:'nowrap',overflow:'hidden',textOverflow:'ellipsis'}},r.name),/*#__PURE__*/React.createElement("div",{style:{fontSize:12,fontWeight:600,color:'var(--muted)',whiteSpace:'nowrap',overflow:'hidden',textOverflow:'ellipsis'}},tr(r.reason)," \xB7 ",cfReqAgo(r.requestedAt))),!pending&&/*#__PURE__*/React.createElement("span",{className:'tchip'+(r.state==='confirmed'?' on':''),style:{flex:'none',gap:4}},r.state==='confirmed'?Ic.check({width:12,height:12}):null,r.state==='confirmed'?tr('Confirmed'):tr('Declined'))),/*#__PURE__*/React.createElement("div",{style:{display:'flex',alignItems:'center',gap:8,marginTop:10,paddingInlineStart:56}},/*#__PURE__*/React.createElement("span",{className:"tchip",style:{flex:'none',gap:5}},Ic.cal({width:13,height:13})," ",window.cfFmtApptShort?cfFmtApptShort(r.date):r.date),/*#__PURE__*/React.createElement("span",{className:"tchip",style:{flex:'none',gap:5}},Ic.clock({width:13,height:13})," ",window.cf12h?cf12h(r.time):r.time)),pending&&/*#__PURE__*/React.createElement("div",{style:{display:'flex',gap:9,marginTop:12,paddingInlineStart:56}},/*#__PURE__*/React.createElement("button",{className:"btn3d soft pill",onClick:()=>onDecline(r),style:{flex:'none',padding:'9px 18px',fontSize:12.5,fontWeight:700,color:'var(--ink-soft)'}},tr('Decline')),/*#__PURE__*/React.createElement("button",{className:"btn3d pill",onClick:()=>onConfirm(r),style:{flex:1,padding:'9px 14px',fontSize:12.5,fontWeight:700,gap:7}},Ic.check({width:15,height:15})," ",tr('Confirm'))));}/* upcoming dates (next 30 days) that fall on the doctor's working days */function cfDocProposableDates(doc,n){const out=[];const days=doc&&doc.days||[1,2,3,4,5];const base=new Date();base.setHours(0,0,0,0);for(let i=1;i<=30&&out.length<n;i++){const dd=new Date(base);dd.setDate(base.getDate()+i);if(days.includes(dd.getDay()))out.push(`${dd.getFullYear()}-${String(dd.getMonth()+1).padStart(2,'0')}-${String(dd.getDate()).padStart(2,'0')}`);}return out;}/* ===== #4 · Propose-a-new-time sheet — opens when the doctor declines a
   request. The doctor suggests another day + slot from their availability;
   the patient receives it in their app and accepts in one tap. They can also
   decline outright without suggesting a time. ===== */function DocRescheduleSheet({r,onClose,onPropose,onDeclineOnly}){useT();const doc=window.CFDoctor&&CFDoctor.get&&CFDoctor.get()||{};const dates=cfDocProposableDates(doc,8);const[date,setDate]=useDoc(dates[0]||'');const[time,setTime]=useDoc('');/* times offered depend on the chosen day's per-day availability */const daySlots=date&&cfDocSlotsForDate(doc,date)||[];const slots=daySlots.length?daySlots:doc.slots&&doc.slots.length?doc.slots:DOC_SLOTS_ALL;const pickDate=d=>{setDate(d);const ds=cfDocSlotsForDate(doc,d);if(time&&ds.length&&!ds.includes(time))setTime('');};const can=!!date&&!!time;const fmtChip=d=>{try{return new Date(d+'T00:00:00').toLocaleDateString(window.cfLocale?cfLocale():'en-US',{weekday:'short',month:'short',day:'numeric'});}catch(e){return d;}};const first=String(r.name||tr('the patient')).split(' ')[0];return/*#__PURE__*/React.createElement(DocSheetShell,{title:tr('Suggest a new time'),onClose:onClose,footer:/*#__PURE__*/React.createElement("div",{style:{display:'flex',flexDirection:'column',gap:10}},/*#__PURE__*/React.createElement("button",{className:"btn3d",onClick:()=>can&&onPropose(date,time),disabled:!can,style:{width:'100%',padding:'15px',fontSize:15,fontWeight:700,gap:9,opacity:can?1:.5}},Ic.send({width:17,height:17})," ",trf('Send new time to {name}',{name:first})),/*#__PURE__*/React.createElement("button",{onClick:onDeclineOnly,style:{width:'100%',border:'none',background:'none',cursor:'pointer',fontFamily:'inherit',fontSize:13,fontWeight:700,color:'var(--muted)',padding:'4px'}},tr('Decline without suggesting a time')))},/*#__PURE__*/React.createElement("div",{style:{display:'flex',alignItems:'flex-start',gap:10,padding:'12px 14px',borderRadius:15,background:'var(--card-soft)',marginBottom:16,fontSize:12.5,fontWeight:600,color:'var(--ink-soft)',lineHeight:1.5}},/*#__PURE__*/React.createElement("span",{style:{flex:'none',color:'var(--green-600)',marginTop:1}},Ic.info({width:17,height:17})),trf("This slot doesn't work — suggest another time and {name} can accept it in their app.",{name:first})),/*#__PURE__*/React.createElement("label",{style:docLabelStyle},tr('New day')),/*#__PURE__*/React.createElement("div",{style:{display:'flex',flexWrap:'wrap',gap:8,marginBottom:18}},dates.map(d=>/*#__PURE__*/React.createElement("button",{key:d,className:'tchip'+(date===d?' on':''),onClick:()=>pickDate(d),style:{cursor:'pointer',border:'none',fontFamily:'inherit'}},fmtChip(d)))),/*#__PURE__*/React.createElement("label",{style:docLabelStyle},tr('New time')),/*#__PURE__*/React.createElement("div",{style:{display:'flex',flexWrap:'wrap',gap:8}},slots.map(s=>/*#__PURE__*/React.createElement("button",{key:s,className:'tchip'+(time===s?' on':''),onClick:()=>setTime(s),style:{cursor:'pointer',border:'none',fontFamily:'inherit'}},window.cf12h?cf12h(s):s))));}/* ===== the doctor's "Appointment requests" inbox card (dashboard) ===== */function RequestedAppointments({onChange}){useT();const me=window.CFNS&&CFNS.uid&&CFNS.uid()||null;const[list,setList]=useDoc(()=>cfDocRequests());const[resched,setResched]=useDoc(null);/* request being declined → propose-a-new-time sheet */const pending=list.filter(r=>r.state==='pending');const decide=(r,state)=>{const handled=cfReqStateLoad();handled[r.id]={state,at:r.requestedAt||Date.now()};cfReqStateSave(handled);if(r.real&&r.storeKey&&me){try{const store=JSON.parse(localStorage.getItem(r.storeKey))||{};if(store[me]){store[me]=state==='confirmed'?{...store[me],status:store[me].status==='paid'?'paid':'confirmed',docConfirmed:true,docDeclined:false,docProposed:null,confirmedAt:Date.now()}:{...store[me],docDeclined:true};localStorage.setItem(r.storeKey,JSON.stringify(store));}}catch(e){}}setList(cfDocRequests());if(onChange)onChange();/* let the Schedule screen pull the new confirmed call into Upcoming immediately */};/* #4 — the doctor couldn't take the requested slot, so they propose another
     date + time. We mark the request handled (declined → leaves the inbox) and,
     for a real patient, write the suggestion into THEIR appointment so it shows
     up in their app as "Dr X suggested a new time" to accept in one tap. */const proposeNewTime=(r,date,time)=>{const handled=cfReqStateLoad();handled[r.id]={state:'declined',at:r.requestedAt||Date.now()};cfReqStateSave(handled);if(r.real&&r.storeKey&&me){try{const store=JSON.parse(localStorage.getItem(r.storeKey))||{};if(store[me]){const by=window.CFProfile&&CFProfile.get&&CFProfile.get().name||tr('Your doctor');store[me]={...store[me],docDeclined:true,docConfirmed:false,status:store[me].status==='paid'?'paid':'pending',docProposed:{date,time,at:Date.now(),by}};localStorage.setItem(r.storeKey,JSON.stringify(store));}}catch(e){}}setList(cfDocRequests());if(onChange)onChange();};if(!list.length)return null;return/*#__PURE__*/React.createElement("div",{className:"card",style:{padding:'16px 17px 10px',marginTop:16}},/*#__PURE__*/React.createElement("div",{style:{display:'flex',alignItems:'center',gap:9}},/*#__PURE__*/React.createElement("span",{style:{flex:'none',width:30,height:30,borderRadius:10,display:'flex',alignItems:'center',justifyContent:'center',color:'#fff',background:'linear-gradient(180deg,#7bd853,#54b035)',boxShadow:'0 4px 9px rgba(58,140,45,.35)'}},Ic.bellRing({width:16,height:16})),/*#__PURE__*/React.createElement("span",{style:{flex:1,minWidth:0,fontSize:16,fontWeight:800,color:'var(--ink)',letterSpacing:'-.01em'}},tr('Appointment requests')),pending.length>0&&/*#__PURE__*/React.createElement("span",{style:{flex:'none',fontSize:11.5,fontWeight:800,padding:'3px 10px',borderRadius:20,color:'#8a5010',background:'linear-gradient(180deg,#fdeed6,#f8ddb0)'}},trf('{n} new',{n:pending.length}))),/*#__PURE__*/React.createElement("p",{className:"muted",style:{fontSize:12,fontWeight:500,margin:'5px 0 2px',lineHeight:1.4}},tr('Patients waiting for you to confirm a time.')),list.map((r,i)=>/*#__PURE__*/React.createElement(DocRequestRow,{key:r.id,r:r,first:i===0,onConfirm:x=>decide(x,'confirmed'),onDecline:x=>setResched(x)})),resched&&/*#__PURE__*/React.createElement(DocRescheduleSheet,{r:resched,onClose:()=>setResched(null),onPropose:(date,time)=>{proposeNewTime(resched,date,time);setResched(null);},onDeclineOnly:()=>{decide(resched,'declined');setResched(null);}}));}/* ===================================================================
   SHELL — three patient-style tabs + call overlay + sheets
   =================================================================== */function DoctorApp(){useT();cfEnsureDoctor();if(window.cfEnsureConsults)cfEnsureConsults();const[tab,setTab]=useDoc('dashboard');const[call,setCall]=useDoc(null);/* peer object → opens CFVideoCall */const[pre,setPre]=useDoc(null);/* confirmed booking → waiting room (payment at visit start) */const[sheet,setSheet]=useDoc(null);/* 'edit' | 'avail' | 'payout' */const[settings,setSettings]=useDoc(false);const[profileOpen,setProfileOpen]=useDoc(false);/* full profile hub — opened from the dashboard avatar */const[community,setCommunity]=useDoc(false);/* the shared community blog (same feed patients use) *//* Booked consultations go through the PRE-CALL waiting room: cameras stay
     off, the patient pays there at the visit start, and both sides auto-join
     when payment lands. Only then does CFVideoCall open. */const join=c=>{if(c&&c.confirmed&&window.CFPreCall){setPre(c);return;}setCall({name:c.name,initials:(c.name||'?').split(' ').map(p=>p[0]).slice(0,2).join(''),color:'#3f8a3f',photo:c.photo,specialty:tr('Patient'),seed:c.seed,reason:c.reason});};const screen={dashboard:/*#__PURE__*/React.createElement(DoctorDashboard,{onJoin:join,onSettings:()=>setSettings(true),onProfile:()=>setProfileOpen(true),onPayout:()=>setSheet('payout'),onCommunity:()=>setCommunity(true),go:setTab}),schedule:/*#__PURE__*/React.createElement(DoctorScheduleScreen,{onJoin:join,onEditAvail:()=>setSheet('avail')}),history:/*#__PURE__*/React.createElement(DoctorHistoryScreen,null)}[tab];/* Profile is no longer a bottom-bar tab — every profile function now lives
     behind the dashboard avatar (top-left), which opens the full profile hub. */const tabs=[['dashboard',tr('Dashboard'),Ic.home],['schedule',tr('Schedule'),Ic.cal],['history',tr('History'),Ic.book]];return/*#__PURE__*/React.createElement("div",{className:"phone"},/*#__PURE__*/React.createElement("div",{className:"notch"}),/*#__PURE__*/React.createElement("div",{className:"screen"},/*#__PURE__*/React.createElement("div",{className:"screen-scroll",key:tab},screen),/*#__PURE__*/React.createElement("div",{className:"tabbar"},tabs.map(([id,lbl,ic])=>/*#__PURE__*/React.createElement("button",{key:id,className:'tab'+(tab===id?' active':''),onClick:()=>setTab(id)},/*#__PURE__*/React.createElement("span",{className:"tab-ic"},ic({width:22,height:22})),/*#__PURE__*/React.createElement("span",null,lbl)))),profileOpen&&/*#__PURE__*/React.createElement(DoctorProfilePanel,{onClose:()=>setProfileOpen(false),onEdit:()=>setSheet('edit'),onEditAvail:()=>setSheet('avail'),onPayout:()=>setSheet('payout'),onSettings:()=>setSettings(true)}),sheet==='edit'&&/*#__PURE__*/React.createElement(DocEditSheet,{onClose:()=>setSheet(null)}),sheet==='avail'&&/*#__PURE__*/React.createElement(DocAvailabilitySheet,{onClose:()=>setSheet(null)}),sheet==='payout'&&/*#__PURE__*/React.createElement(DocPayoutSheet,{onClose:()=>setSheet(null)}),settings&&/*#__PURE__*/React.createElement(DoctorSettingsPanel,{onClose:()=>setSettings(false)}),community&&/*#__PURE__*/React.createElement(DoctorCommunityPanel,{onClose:()=>setCommunity(false)}),call&&/*#__PURE__*/React.createElement(CFVideoCall,{peer:call,viewerRole:"doctor",onClose:()=>setCall(null)}),pre&&window.CFPreCall&&/*#__PURE__*/React.createElement(CFPreCall,{viewerRole:"doctor",call:pre,onClose:()=>setPre(null)}),/*#__PURE__*/React.createElement(FriendProfileCard,null)));}/* ===================================================================
   1 · DASHBOARD — mirrors the patient Home: forest header + WelcomeBar +
   fluorescent seam + centred title below, then the doctor's tools.
   =================================================================== *//* How far ahead of the start time the "next call" window pops up. */const CF_NEXT_WINDOW_MIN=10;const cfCallStart=c=>c&&(c.when instanceof Date?c.when:new Date(c.when))||null;function cfNextImminent(call){const s=cfCallStart(call);if(!s)return false;return s.getTime()-Date.now()<=CF_NEXT_WINDOW_MIN*60000;/* ongoing or ≤10 min away */}/* The prominent "next call" window — the same Live-Now treatment, but it only
   appears when the call is ongoing or about to start (≤10 min). It sits at the
   TOP of the Upcoming calls list so the doctor clearly sees who's next, and
   ticks every second to keep the waiting / countdown live. */function NextCallCard({call,onJoin}){useT();const[,tick]=useDoc(0);useDocE(()=>{const id=setInterval(()=>tick(x=>x+1),1000);return()=>clearInterval(id);},[]);const start=cfCallStart(call);const ms=start.getTime()-Date.now();const ongoing=ms<=0;const waitMs=Math.max(0,-ms);const waitMin=Math.floor(waitMs/60000);const waitClock=`${waitMin}:${String(Math.floor(waitMs/1000)%60).padStart(2,'0')}`;const late=waitMin>=1;const inMin=Math.max(1,Math.ceil(ms/60000));const accent=ongoing?'rgba(86,184,63,.45)':'rgba(217,138,38,.45)';return/*#__PURE__*/React.createElement("div",{className:"card",style:{padding:0,overflow:'hidden',margin:'12px 0 4px',border:`1px solid ${accent}`,boxShadow:ongoing?'0 9px 22px -11px rgba(40,150,40,.55)':'0 9px 22px -11px rgba(190,114,44,.45)'}},/*#__PURE__*/React.createElement("div",{style:{padding:'14px 16px',display:'flex',alignItems:'center',gap:13}},call.real&&call.patUid&&window.PersonAvatar?/*#__PURE__*/React.createElement("span",{style:{flex:'none'}},/*#__PURE__*/React.createElement(PersonAvatar,{uid:call.patUid,name:call.name,size:54,ring:"2.5px solid #fff"})):/*#__PURE__*/React.createElement("div",{style:{width:54,height:54,borderRadius:'50%',flex:'none',backgroundImage:`url(${call.photo})`,backgroundSize:'cover',backgroundPosition:'center top',border:'2.5px solid #fff',boxShadow:'0 3px 9px -3px rgba(20,50,25,.5)'}}),/*#__PURE__*/React.createElement("div",{style:{flex:1,minWidth:0}},/*#__PURE__*/React.createElement("div",{style:{display:'flex',alignItems:'center',gap:7}},/*#__PURE__*/React.createElement("span",{style:{width:8,height:8,borderRadius:'50%',flex:'none',background:ongoing?'#27d367':'#f0a93a',boxShadow:`0 0 8px ${ongoing?'#27d367':'#f0a93a'}`}}),/*#__PURE__*/React.createElement("span",{style:{fontSize:11,fontWeight:800,letterSpacing:'.08em',textTransform:'uppercase',whiteSpace:'nowrap',color:ongoing?'var(--green-600)':'#b9722c'}},ongoing?tr('Live now'):tr('Up next'))),/*#__PURE__*/React.createElement("div",{style:{fontSize:15.5,fontWeight:800,color:'var(--ink)',marginTop:2}},call.name),/*#__PURE__*/React.createElement("div",{style:{fontSize:12.5,fontWeight:600,color:'var(--muted)'}},tr(call.reason)," \xB7 ",tr('30-min call')),/*#__PURE__*/React.createElement("div",{style:{display:'flex',alignItems:'center',gap:6,marginTop:6,flexWrap:'wrap'}},/*#__PURE__*/React.createElement("span",{style:{display:'inline-flex',alignItems:'center',gap:5,padding:'3px 9px',borderRadius:20,fontSize:10.5,fontWeight:800,whiteSpace:'nowrap',background:ongoing?late?'linear-gradient(180deg,#fdeed6,#f8ddb0)':'linear-gradient(180deg,#eaf7e1,#dcefce)':'linear-gradient(180deg,#fdeed6,#f8ddb0)',color:ongoing?late?'#8a5010':'var(--green-700)':'#8a5010'}},Ic.clock({width:12,height:12})," ",ongoing?late?trf('{n} min late',{n:waitMin}):tr('On time'):trf('In {n} min',{n:inMin})),/*#__PURE__*/React.createElement("span",{style:{fontSize:11,fontWeight:600,color:'var(--muted)',whiteSpace:'nowrap'}},ongoing?`${trf('Started {t}',{t:call.time})} · ${trf('waiting {c}',{c:waitClock})}`:trf('Starts {t}',{t:call.time}))))),/*#__PURE__*/React.createElement("button",{className:"btn3d",onClick:()=>onJoin(call),style:{width:'100%',borderRadius:0,padding:'15px',fontSize:14.5,fontWeight:700,gap:9}},Ic.phone({width:18,height:18})," ",tr('Enter waiting room')));}function DoctorDashboard({onJoin,onSettings,onProfile,onPayout,onCommunity,go}){useT();const doc=useDoctor()||{};return/*#__PURE__*/React.createElement("div",{className:"fade-in"},/*#__PURE__*/React.createElement(ForestImageTop,{sceneH:360,img:"assets/forest-bg.png",pos:"center 20%",imgH:600,panelPad:8,alive:true,header:/*#__PURE__*/React.createElement(DoctorWelcomeBar,{onSettings:onSettings,onProfile:onProfile})},/*#__PURE__*/React.createElement("div",{style:{padding:'8px 24px 26px'}},/*#__PURE__*/React.createElement("h1",{className:"h-screen",style:{textAlign:'center',fontWeight:800,margin:'10px 0 6px',fontSize:'23px',color:'rgb(10, 65, 0)',lineHeight:1.35}},tr('Building good days')),/*#__PURE__*/React.createElement("p",{className:"muted",style:{fontSize:'14px',fontWeight:400,textAlign:'center',lineHeight:1.45,margin:'0 0 16px',padding:'0 8px'}},tr('Your verified space to consult and care.')),/*#__PURE__*/React.createElement(RequestedAppointments,null),/*#__PURE__*/React.createElement("div",{style:{marginTop:16}},/*#__PURE__*/React.createElement(FlareRadar,null)),/*#__PURE__*/React.createElement("button",{className:"btn3d pill",onClick:onCommunity,style:{width:'100%',marginTop:14,fontSize:14.5,fontWeight:700,padding:'14px 12px',gap:9}},Ic.chat({width:19,height:19})," ",tr('Open Community blog')))));}/* ===================================================================
   2 · SCHEDULE — availability + booked consultations
   =================================================================== */function DoctorScheduleScreen({onJoin,onEditAvail}){useT();const doc=useDoctor()||{};/* re-render every 30s so a call crossing the 10-min threshold pops up, AND
     immediately when a request is confirmed (bump) so the patient lands in
     Upcoming calls right away. */const[,tickWin]=useDoc(0);/* demo upcoming calls + any patient whose request the doctor just confirmed */const upcoming=[...cfDocUpcoming(),...cfDocConfirmedCalls()];const days=doc.days||[];/* soonest call first; if it's ongoing or ≤10 min away, it pops up as the
     marked card at the top of the list (and is removed from the rows). */const sorted=upcoming.slice().sort((a,b)=>cfCallStart(a)-cfCallStart(b));const next=sorted[0];const showNext=cfNextImminent(next);const rest=showNext?sorted.filter(c=>c!==next):sorted;/* re-render every 30s so a call crossing the 10-min threshold pops up */useDocE(()=>{const id=setInterval(()=>tickWin(x=>x+1),30000);return()=>clearInterval(id);},[]);return/*#__PURE__*/React.createElement("div",{className:"fade-in"},/*#__PURE__*/React.createElement(ForestSectionTop,{title:tr('Schedule'),filterId:"doc-sched-glow"},/*#__PURE__*/React.createElement("div",{style:{padding:'18px 22px 26px'}},/*#__PURE__*/React.createElement("div",{className:"card",style:{padding:'16px 17px'}},/*#__PURE__*/React.createElement("div",{style:{display:'flex',alignItems:'center',justifyContent:'space-between',marginBottom:14}},/*#__PURE__*/React.createElement("span",{style:{fontSize:16,fontWeight:800,color:'var(--ink)',letterSpacing:'-.01em'}},tr('Your availability')),/*#__PURE__*/React.createElement("button",{onClick:onEditAvail,style:{border:'none',background:'none',cursor:'pointer',fontFamily:'inherit',fontSize:12.5,fontWeight:700,color:'var(--green-600)',display:'inline-flex',alignItems:'center',gap:5}},Ic.edit({width:15,height:15})," ",tr('Edit'))),/*#__PURE__*/React.createElement("div",{style:{display:'flex',flexDirection:'column',gap:9}},(()=>{const av=cfDocAvail(doc);const working=DOC_DAYS.filter(([lbl,n])=>av[n]&&av[n].length);if(!working.length)return/*#__PURE__*/React.createElement("span",{className:"muted",style:{fontSize:12.5,fontWeight:600}},tr('No availability set yet — tap Edit to add your days and times.'));return working.map(([lbl,n])=>/*#__PURE__*/React.createElement("div",{key:n,style:{display:'flex',alignItems:'flex-start',gap:10}},/*#__PURE__*/React.createElement("span",{style:{width:38,height:38,borderRadius:12,flex:'none',display:'flex',alignItems:'center',justifyContent:'center',fontSize:12,fontWeight:800,color:'#fff',background:'linear-gradient(180deg,#7bd853,#54b035)',boxShadow:'0 5px 11px rgba(58,140,45,.4),inset 0 2px 2px rgba(255,255,255,.5)'}},tr(lbl)),/*#__PURE__*/React.createElement("div",{style:{flex:1,minWidth:0,display:'flex',flexWrap:'wrap',gap:7,paddingTop:3}},av[n].map(s=>/*#__PURE__*/React.createElement("span",{key:s,className:"tchip on"},window.cf12h?cf12h(s):s)))));})())),/*#__PURE__*/React.createElement("div",{className:"card",style:{padding:'16px 17px 8px',marginTop:16}},/*#__PURE__*/React.createElement("span",{style:{fontSize:16,fontWeight:800,color:'var(--ink)',letterSpacing:'-.01em'}},tr('Upcoming calls')),upcoming.length===0?/*#__PURE__*/React.createElement("div",{style:{padding:'18px 6px 14px',textAlign:'center'}},/*#__PURE__*/React.createElement("div",{style:{width:48,height:48,borderRadius:15,margin:'0 auto 10px',display:'flex',alignItems:'center',justifyContent:'center',background:'var(--card-soft)',color:'var(--green-600)'}},Ic.cal({width:23,height:23})),/*#__PURE__*/React.createElement("div",{style:{fontSize:14,fontWeight:800,color:'var(--ink)'}},tr('No upcoming calls')),/*#__PURE__*/React.createElement("div",{className:"muted",style:{fontSize:12.5,marginTop:4,lineHeight:1.5}},tr('When you confirm a patient\u2019s request, their call will appear here.'))):/*#__PURE__*/React.createElement(React.Fragment,null,showNext&&/*#__PURE__*/React.createElement(NextCallCard,{call:next,onJoin:onJoin}),/*#__PURE__*/React.createElement("div",{style:{marginTop:showNext?0:2}},rest.map((c,i)=>/*#__PURE__*/React.createElement(DocConsultRow,{key:i,c:c,onJoin:onJoin,first:i===0&&!showNext}))))),/*#__PURE__*/React.createElement(RequestedAppointments,{onChange:()=>tickWin(x=>x+1)}),/*#__PURE__*/React.createElement("button",{className:"btn3d soft pill",onClick:onEditAvail,style:{width:'100%',marginTop:16,fontSize:14,fontWeight:700,gap:9,padding:'14px'}},Ic.cal({width:18,height:18})," ",tr('Edit availability')))));}/* ===================================================================
   3 · PROFILE — public preview + editable fields + account
   =================================================================== */function DoctorProfileScreen({onEdit,onEditAvail,onPayout,onSettings}){useT();const[outWeb,setOutWeb]=useDoc(false);/* AUDIT1 §15 — the web log-out sheet */const doc=useDoctor()||{};/* APP RULE: a doctor's rating is the average of their reviews. Build the same
     review identity (uid seed + specialty→category) the patient directory uses,
     so this doctor sees exactly the average their patients see. */const myReviewDoc={...doc,seed:window.CFNS&&CFNS.uid&&CFNS.uid()||doc.seed||doc.uid||doc.email||'doc',cat:typeof SPEC_TO_CAT!=='undefined'&&SPEC_TO_CAT[doc.specialty]||doc.cat||'gastro'};const prof=window.CFProfile&&CFProfile.get()||{};const upcoming=window.cfDocUpcoming?cfDocUpcoming():[];const loc=window.cfLocale?cfLocale():'en-US';const monthName=new Date().toLocaleDateString(loc,{month:'long'});const[langOpen,setLangOpen]=useDoc(false);const[pwOpen,setPwOpen]=useDoc(false);const[delPhase,setDelPhase]=useDoc('idle');/* idle | confirm | done */const confirmDelete=()=>{setDelPhase('done');setTimeout(()=>{try{if(window.CFAuth)CFAuth.logout();location.reload();}catch(e){}},2400);};const rtl=!!(window.I18n&&I18n.isRTL&&I18n.isRTL());const curLang=(window.CF_LANGS||[]).find(l=>l.code===I18n.lang)||{name:'English'};const[range,setRange]=useDoc('1m');/* the doctor's numbers across a selectable window — AUDIT1 §6: only REAL
     records (the completed calls of consults.jsx › CFConsults, through
     doctorreport.jsx › cfDocRealConsults); none → «—». The rating is the
     average of real reviews (reviews.jsx): none → «No reviews yet». */const PROF_RANGES=[{id:'7d',label:tr('Last 7 days'),months:7/30},{id:'1m',label:tr('Last month'),months:1},{id:'6m',label:tr('Last 6 months'),months:6},{id:'12m',label:tr('Last 12 months'),months:12},{id:'2y',label:tr('Last 2 years'),months:24}];const selRange=PROF_RANGES.find(r=>r.id===range)||PROF_RANGES[1];const winTo=Date.now(),winFrom=winTo-Math.round(selRange.months*30*86400000);const consultsN=window.cfDocRealConsults?cfDocRealConsults(winFrom,winTo).length:0;const earningsN=consultsN*(doc.fee||79);const newPatientsN=window.cfDocNewPatients?cfDocNewPatients(winFrom,winTo):0;/* Rating = average of this doctor's REAL reviews (the same across every range,
     a star average isn't a per-window metric); none → null, never a number */const ratingN=window.cfDoctorRating?cfDoctorRating(myReviewDoc):null;const[reportSheet,setReportSheet]=useDoc(false);const[reportPeriod,setReportPeriod]=useDoc(null);const Kpi=({color,icon,value,label})=>/*#__PURE__*/React.createElement("div",{className:"card",style:{padding:'14px 15px 15px'}},/*#__PURE__*/React.createElement("div",{className:'med-chip '+color,style:{width:38,height:38,borderRadius:12}},icon),/*#__PURE__*/React.createElement("div",{style:{fontSize:22,fontWeight:800,color:'var(--ink)',letterSpacing:'-.02em',lineHeight:1,marginTop:11}},value),/*#__PURE__*/React.createElement("div",{style:{fontSize:11,fontWeight:700,color:'var(--muted)',marginTop:5,letterSpacing:'.01em'}},label));const Row=({color,icon,label,onClick,danger,value,noChev})=>/*#__PURE__*/React.createElement("button",{onClick:onClick,className:"lrow",style:{width:'100%',border:'none',background:'none',cursor:onClick?'pointer':'default',fontFamily:'inherit',textAlign:'start',padding:'13px 2px'}},/*#__PURE__*/React.createElement("span",{className:'med-chip '+(danger?'c-rose':color),style:{width:40,height:40,borderRadius:12,flex:'none'}},icon),/*#__PURE__*/React.createElement("span",{style:{flex:1,minWidth:0,fontSize:14.5,fontWeight:700,color:danger?'#c24f54':'var(--ink)'}},label),value!=null&&/*#__PURE__*/React.createElement("span",{style:{flex:'none',fontSize:13,fontWeight:600,color:'var(--muted)',whiteSpace:'nowrap'}},value),!noChev&&/*#__PURE__*/React.createElement("span",{style:{color:'var(--muted-2)',flex:'none',display:'flex'}},Ic.chevR({width:18,height:18,style:{transform:rtl?'scaleX(-1)':'none'}})));return/*#__PURE__*/React.createElement("div",{className:"fade-in"},/*#__PURE__*/React.createElement(ForestSectionTop,{title:tr('Profile'),filterId:"doc-prof-glow"},/*#__PURE__*/React.createElement("div",{style:{padding:'18px 22px 26px'}},/*#__PURE__*/React.createElement("div",{className:"card",style:{padding:'16px 17px'}},/*#__PURE__*/React.createElement("div",{className:"eyebrow",style:{marginBottom:12}},tr('How patients see you')),/*#__PURE__*/React.createElement("div",{style:{display:'flex',alignItems:'center',gap:14}},/*#__PURE__*/React.createElement(UserAvatar,{name:prof.name,size:64}),/*#__PURE__*/React.createElement("div",{style:{flex:1,minWidth:0}},/*#__PURE__*/React.createElement("div",{style:{fontSize:18,fontWeight:800,color:'var(--ink)',letterSpacing:'-.01em'}},(window.cfDocTitledName?cfDocTitledName(prof,'full'):prof.name)||tr('Doctor')),/*#__PURE__*/React.createElement("div",{style:{fontSize:13,fontWeight:600,color:'var(--green-600)',margin:'2px 0 9px'}},tr(doc.specialty||'Gastroenterologist')),doc.verified?/*#__PURE__*/React.createElement(VerifiedBadge,{compact:true}):/*#__PURE__*/React.createElement(PendingChip,{compact:true}))),doc.status&&/*#__PURE__*/React.createElement("div",{style:{display:'inline-flex',alignItems:'center',gap:6,marginTop:13,padding:'6px 13px 6px 10px',borderRadius:30,fontSize:12,fontWeight:700,background:'linear-gradient(180deg,#eaf7e1,#dcefce)',color:'var(--green-700)',boxShadow:'inset 0 0 0 1px rgba(86,184,63,.28)'}},/*#__PURE__*/React.createElement("span",{style:{width:7,height:7,borderRadius:'50%',flex:'none',background:'#27d367',boxShadow:'0 0 6px #27d367'}}),tr(doc.status)),/*#__PURE__*/React.createElement("div",{style:{display:'flex',flexWrap:'wrap',gap:'7px 16px',margin:'14px 0',fontSize:12.5,fontWeight:600,color:'var(--ink-soft)'}},ratingN!=null?/*#__PURE__*/React.createElement("span",{style:{display:'inline-flex',alignItems:'center',gap:5}},/*#__PURE__*/React.createElement("svg",{width:"14",height:"14",viewBox:"0 0 24 24",fill:"#f5a623"},/*#__PURE__*/React.createElement("path",{d:"M12 3.5l2.6 5.3 5.9.9-4.3 4.1 1 5.8L12 16.9 6.8 19.6l1-5.8-4.3-4.1 5.9-.9z"})),ratingN):/*#__PURE__*/React.createElement("span",{style:{display:'inline-flex',alignItems:'center',color:'var(--muted)'}},tr('No reviews yet')),doc.years!=null&&doc.years!==''&&/*#__PURE__*/React.createElement("span",{style:{display:'inline-flex',alignItems:'center',gap:5}},/*#__PURE__*/React.createElement("span",{style:{color:'var(--green-600)',display:'flex'}},Ic.award({width:15,height:15})),trf('{n} yrs experience',{n:doc.years})),/*#__PURE__*/React.createElement("span",{style:{display:'inline-flex',alignItems:'center',gap:5}},Ic.globe({width:14,height:14,style:{opacity:.6}}),tr(doc.country||'Spain'))),(doc.hospital||doc.clinic)&&/*#__PURE__*/React.createElement("div",{style:{display:'flex',flexDirection:'column',gap:9,margin:'0 0 14px',padding:'12px 14px',borderRadius:16,background:'var(--card-soft)',boxShadow:'inset 0 0 0 1px rgba(120,150,115,.14)'}},doc.hospital&&/*#__PURE__*/React.createElement("div",{style:{display:'flex',alignItems:'center',gap:10}},/*#__PURE__*/React.createElement("span",{style:{flex:'none',color:'var(--green-600)',display:'flex'}},Ic.hospital({width:18,height:18})),/*#__PURE__*/React.createElement("div",{style:{minWidth:0}},/*#__PURE__*/React.createElement("div",{style:{fontSize:13,fontWeight:700,color:'var(--ink)',whiteSpace:'nowrap',overflow:'hidden',textOverflow:'ellipsis'}},doc.hospital),/*#__PURE__*/React.createElement("div",{style:{fontSize:11,fontWeight:600,color:'var(--muted)'}},doc.hospitalCity?doc.hospitalCity+' · '+tr('Hospital'):tr('Hospital')))),doc.clinic&&/*#__PURE__*/React.createElement("div",{style:{display:'flex',alignItems:'center',gap:10}},/*#__PURE__*/React.createElement("span",{style:{flex:'none',color:'var(--green-600)',display:'flex'}},Ic.briefcase({width:18,height:18})),/*#__PURE__*/React.createElement("div",{style:{minWidth:0}},/*#__PURE__*/React.createElement("div",{style:{fontSize:13,fontWeight:700,color:'var(--ink)',whiteSpace:'nowrap',overflow:'hidden',textOverflow:'ellipsis'}},doc.clinic),/*#__PURE__*/React.createElement("div",{style:{fontSize:11,fontWeight:600,color:'var(--muted)'}},tr('Private practice'))))),/*#__PURE__*/React.createElement("p",{style:{margin:'0 0 14px',fontSize:13,fontWeight:500,lineHeight:1.6,color:'var(--ink-soft)',textWrap:'pretty'}},tr(doc.bio||'')),/*#__PURE__*/React.createElement("div",{style:{display:'flex',alignItems:'center',justifyContent:'space-between',padding:'13px 15px',borderRadius:16,background:'var(--card-soft)',boxShadow:'inset 0 0 0 1px rgba(120,150,115,.14)'}},/*#__PURE__*/React.createElement("div",null,/*#__PURE__*/React.createElement("div",{style:{fontSize:11,fontWeight:700,color:'var(--muted)',letterSpacing:'.02em'}},tr('Your fee · 30-min call')),/*#__PURE__*/React.createElement("div",{style:{fontSize:12,fontWeight:600,color:'var(--muted)',marginTop:2}},trf('Patients pay {total} ({fee} + {plat} platform)',{total:'$'+((doc.fee||79)+20),fee:'$'+(doc.fee||79),plat:'$20'}))),/*#__PURE__*/React.createElement("div",{style:{fontSize:24,fontWeight:800,color:'var(--green-700)'}},"$",doc.fee||79))),/*#__PURE__*/React.createElement("div",{className:"eyebrow",style:{margin:'18px 2px 10px'}},tr('Your numbers')),/*#__PURE__*/React.createElement("div",{className:"no-scrollbar",style:{display:'flex',gap:8,overflowX:'auto',padding:'0 2px 12px',margin:'0 -2px'}},PROF_RANGES.map(r=>/*#__PURE__*/React.createElement("button",{key:r.id,onClick:()=>setRange(r.id),className:'tchip'+(range===r.id?' on':''),style:{flex:'none',cursor:'pointer',border:'none',fontFamily:'inherit'}},r.label))),/*#__PURE__*/React.createElement("div",{style:{display:'grid',gridTemplateColumns:'1fr 1fr',gap:12}},/*#__PURE__*/React.createElement(Kpi,{color:"c-green",icon:Ic.scale({width:19,height:19}),value:consultsN?docMoney(earningsN):'—',label:tr('Earnings')}),/*#__PURE__*/React.createElement(Kpi,{color:"c-teal",icon:Ic.chat({width:18,height:18}),value:consultsN||'—',label:tr('Consultations')}),/*#__PURE__*/React.createElement(Kpi,{color:"c-amber",icon:Ic.star({width:18,height:18}),value:ratingN!=null?ratingN:/*#__PURE__*/React.createElement("span",{style:{fontSize:14,fontWeight:700,letterSpacing:0}},tr('No reviews yet')),label:tr('Average rating')}),/*#__PURE__*/React.createElement(Kpi,{color:"c-violet",icon:Ic.users?Ic.users({width:18,height:18}):Ic.cal({width:18,height:18}),value:newPatientsN||'—',label:tr('New patients')})),/*#__PURE__*/React.createElement("button",{className:"btn3d soft pill",onClick:()=>setReportSheet(true),style:{width:'100%',marginTop:12,fontSize:14,fontWeight:700,gap:9,padding:'14px',color:'var(--green-700)'}},Ic.download({width:18,height:18})," ",tr('Download report (PDF)')),/*#__PURE__*/React.createElement("div",{className:"card",style:{marginTop:16,padding:'6px 15px'}},/*#__PURE__*/React.createElement(Row,{color:"c-green",icon:Ic.edit({width:19,height:19}),label:tr('Edit profile & fee'),onClick:onEdit}),/*#__PURE__*/React.createElement(Row,{color:"c-teal",icon:Ic.cal({width:19,height:19}),label:tr('Edit availability'),onClick:onEditAvail}),/*#__PURE__*/React.createElement(Row,{color:"c-amber",icon:Ic.lock({width:19,height:19}),label:tr('Payout account'),onClick:onPayout})),/*#__PURE__*/React.createElement("div",{className:"eyebrow",style:{margin:'18px 2px 10px'}},tr('Account')),/*#__PURE__*/React.createElement("div",{className:"card",style:{padding:'6px 15px'}},/*#__PURE__*/React.createElement(Row,{color:"c-teal",icon:Ic.globe({width:19,height:19}),label:tr('Language'),value:curLang.name,onClick:()=>setLangOpen(true)}),/*#__PURE__*/React.createElement(Row,{color:"c-green",icon:Ic.key({width:19,height:19}),label:tr('Change password'),onClick:()=>setPwOpen(true)}),/*#__PURE__*/React.createElement(Row,{icon:Ic.trash({width:19,height:19}),label:tr('Delete account'),danger:true,noChev:true,onClick:()=>setDelPhase('confirm')}),/*#__PURE__*/React.createElement(Row,{color:"c-violet",icon:Ic.shield({width:19,height:19}),label:tr('Verification'),value:doc.verified?tr('Verified'):tr('Pending'),noChev:true}),/*#__PURE__*/React.createElement(Row,{color:"c-amber",icon:Ic.qmark({width:19,height:19}),label:tr('Help & support'),onClick:()=>{}})),/*#__PURE__*/React.createElement("div",{className:"card",style:{marginTop:16,padding:'6px 15px'}},/*#__PURE__*/React.createElement(Row,{icon:Ic.logout({width:19,height:19}),label:tr('Log out'),danger:true,onClick:()=>{if(window.cfLogoutOnWeb&&cfLogoutOnWeb()&&window.CFLogoutSheet){setOutWeb(true);return;}if(window.CFAuthFB&&CFAuthFB.logoutFull){try{CFAuthFB.logoutFull();return;}catch(e){}}if(window.CFAuth){CFAuth.logout();location.reload();}}}),outWeb&&/*#__PURE__*/React.createElement(CFLogoutSheet,{doctor:true,onClose:()=>setOutWeb(false)})),delPhase==='done'?/*#__PURE__*/React.createElement("div",{className:"note-card",style:{background:'linear-gradient(180deg,#fdeceb,#fbe0de)',marginTop:16}},/*#__PURE__*/React.createElement("span",{className:"nic",style:{background:'radial-gradient(120% 120% at 30% 25%,#e8707a,#bf3f4c)'}},Ic.check({width:17,height:17})),/*#__PURE__*/React.createElement("div",{className:"ntxt",style:{color:'#9a3640',fontWeight:600}},tr('Deletion requested. Your account and data will be erased within 30 days. Signing you out…'))):delPhase==='confirm'?/*#__PURE__*/React.createElement("div",{style:{marginTop:16}},/*#__PURE__*/React.createElement("p",{className:"muted",style:{fontSize:11.5,textAlign:'center',margin:'0 10px 12px',lineHeight:1.5}},tr('Deleting your account permanently removes your doctor profile, availability, payout details and consultation history. This cannot be undone.')),/*#__PURE__*/React.createElement("p",{style:{fontWeight:700,color:'var(--ink)',fontSize:13.5,textAlign:'center',margin:'0 0 12px'}},tr('Are you sure? This cannot be undone.')),/*#__PURE__*/React.createElement("div",{style:{display:'flex',gap:10}},/*#__PURE__*/React.createElement("button",{className:"btn3d soft pill",onClick:()=>setDelPhase('idle'),style:{flex:1,padding:'14px',fontSize:14.5}},tr('Cancel')),/*#__PURE__*/React.createElement("button",{className:"btn3d pill",onClick:confirmDelete,style:{flex:1,padding:'14px',fontSize:14.5,background:'linear-gradient(180deg,#e8707a,#bf3f4c)',boxShadow:'0 8px 16px rgba(150,40,50,.4),inset 0 2px 2px rgba(255,255,255,.4)'}},tr('Yes, delete')))):null)),reportSheet&&window.DocReportSheet&&/*#__PURE__*/React.createElement(DocReportSheet,{initialRange:range,onClose:()=>setReportSheet(false),onGenerate:p=>{setReportSheet(false);setReportPeriod(p);}}),reportPeriod&&window.DoctorReportPdfViewer&&/*#__PURE__*/React.createElement(DoctorReportPdfViewer,{period:reportPeriod,onClose:()=>setReportPeriod(null)}),pwOpen&&window.ChangePasswordView&&/*#__PURE__*/React.createElement(ChangePasswordView,{onBack:()=>setPwOpen(false)}),langOpen&&/*#__PURE__*/React.createElement(SheetPortal,null,/*#__PURE__*/React.createElement("div",{className:"sheet-backdrop",onClick:()=>setLangOpen(false)},/*#__PURE__*/React.createElement("div",{className:"sheet",onClick:e=>e.stopPropagation(),style:{maxHeight:'80%'}},/*#__PURE__*/React.createElement("div",{className:"sheet-grab"}),/*#__PURE__*/React.createElement("div",{style:{fontSize:18,fontWeight:800,color:'var(--ink)',marginBottom:12,letterSpacing:'-.01em'}},tr('Language')),/*#__PURE__*/React.createElement("div",{className:"no-scrollbar",style:{overflowY:'auto',maxHeight:540,WebkitOverflowScrolling:'touch',overscrollBehavior:'contain'}},(window.CF_LANGS||[]).slice().sort((a,b)=>a.en.localeCompare(b.en)).map(l=>{const on=l.code===I18n.lang;return/*#__PURE__*/React.createElement("button",{key:l.code,onClick:()=>{I18n.setLang(l.code);setLangOpen(false);},className:'lang-row'+(on?' on':'')},/*#__PURE__*/React.createElement("span",{className:"lang-glyph"},l.glyph),/*#__PURE__*/React.createElement("span",{className:"lang-name"},/*#__PURE__*/React.createElement("span",{className:"n1"},l.name),/*#__PURE__*/React.createElement("span",{className:"n2"},l.en)),on&&/*#__PURE__*/React.createElement("span",{className:"lang-check"},Ic.check({width:18,height:18})));}))))));}/* ===================================================================
   PROFILE PANEL — full-screen overlay opened from the dashboard avatar.
   The Profile tab was removed from the bottom bar; every profile function
   (public preview, this-month numbers, edit, availability, payout, settings,
   log out) now lives here, reached by tapping the avatar top-left. A floating
   back button (matching the settings panel) returns to the dashboard.
   =================================================================== */function DoctorProfilePanel({onClose,onEdit,onEditAvail,onPayout,onSettings}){useT();const rtl=!!(window.I18n&&I18n.isRTL&&I18n.isRTL());const Back=Ic.chevL;/* turns round by itself in Arabic (RTL1, icons.jsx) */return/*#__PURE__*/React.createElement("div",{className:"settings-panel"},/*#__PURE__*/React.createElement("button",{className:"set-back",onClick:onClose,"aria-label":tr('Back'),style:{position:'absolute',top:50,insetInlineStart:16,zIndex:20}},/*#__PURE__*/React.createElement(Back,{width:20,height:20})),/*#__PURE__*/React.createElement("div",{className:"screen-scroll"},/*#__PURE__*/React.createElement(DoctorProfileScreen,{onEdit:onEdit,onEditAvail:onEditAvail,onPayout:onPayout,onSettings:onSettings})));}/* ===================================================================
   SHEETS — patient-styled bottom sheets (edit · availability · payout)
   =================================================================== */function DocSheetShell({title,onClose,children,footer}){return/*#__PURE__*/React.createElement(SheetPortal,null,/*#__PURE__*/React.createElement("div",{className:"sheet-backdrop",onClick:onClose},/*#__PURE__*/React.createElement("div",{className:"sheet",onClick:e=>e.stopPropagation(),style:{maxHeight:'88%',display:'flex',flexDirection:'column'}},/*#__PURE__*/React.createElement("div",{className:"sheet-grab",style:{flex:'none'}}),/*#__PURE__*/React.createElement("div",{style:{display:'flex',alignItems:'center',gap:12,marginBottom:10,flex:'none'}},/*#__PURE__*/React.createElement("span",{style:{flex:1,minWidth:0,fontSize:19,fontWeight:800,color:'var(--ink)',letterSpacing:'-.01em'}},title),/*#__PURE__*/React.createElement("button",{"aria-label":tr('Close'),className:"btn3d soft round",onClick:onClose,style:{width:40,height:40,flex:'none'}},Ic.x({width:18,height:18}))),/*#__PURE__*/React.createElement("div",{className:"no-scrollbar",style:{flex:'1 1 auto',minHeight:0,overflowY:'auto',margin:'0 -2px',padding:'4px 2px 2px'}},children),footer&&/*#__PURE__*/React.createElement("div",{style:{flex:'none',paddingTop:14}},footer))));}/* shared field-label style for the doctor sheets */const docLabelStyle={display:'block',fontSize:12,fontWeight:700,color:'var(--ink-soft)',margin:'0 0 7px 3px',letterSpacing:'.01em'};const docInputStyle={width:'100%',boxSizing:'border-box',border:'none',outline:'none',fontFamily:'inherit',fontSize:15,fontWeight:600,color:'var(--ink)',background:'#fff',borderRadius:15,padding:'13px 15px',boxShadow:'inset 0 2px 5px rgba(60,80,55,.12),inset 0 0 0 1px rgba(120,150,115,.14)'};/* preset professional statuses a doctor can tap, plus free text */const DOC_STATUS_PRESETS=['Accepting new patients','Limited availability','Waitlist only','Online consultations only'];function DocEditSheet({onClose}){useProfile();useT();const doc=CFDoctor.get()||{};const prof=window.CFProfile&&CFProfile.get()||{};/* avatar (lives on the shared CFProfile so UserAvatar reflects it everywhere) */const[photo,setPhoto]=useDoc(prof.avatarPhoto||null);const[color,setColor]=useDoc(prof.avatarColor||null);const fileRef=React.useRef(null);/* clinical fields (CFDoctor) */const[status,setStatus]=useDoc(doc.status||'');const[bio,setBio]=useDoc(doc.bio||'');const[fee,setFee]=useDoc(doc.fee||79);const[spec,setSpec]=useDoc(doc.specialty||'Gastroenterologist');const[country,setCountry]=useDoc(doc.country||'Spain');const[years,setYears]=useDoc(doc.years!=null?doc.years:10);const[ptype,setPtype]=useDoc(doc.practiceType||'hospital');const[hospital,setHospital]=useDoc(doc.hospital||'');const[hospitalCity,setHospitalCity]=useDoc(doc.hospitalCity||'');const[clinic,setClinic]=useDoc(doc.clinic||'');const onFile=e=>{const f=e.target.files&&e.target.files[0];if(!f)return;const apply=dataUrl=>{setPhoto(dataUrl);setColor(null);};if(window.cfDownscaleImage){cfDownscaleImage(f,320,0.82).then(apply).catch(()=>{const r=new FileReader();r.onload=()=>apply(r.result);r.readAsDataURL(f);});}else{const r=new FileReader();r.onload=()=>apply(r.result);r.readAsDataURL(f);}e.target.value='';};const pickColor=c=>{setColor(c);setPhoto(null);};const initials=window.CFProfile&&CFProfile.initials&&CFProfile.initials()||'DR';const showHosp=ptype==='hospital'||ptype==='both';const showClinic=ptype==='private'||ptype==='both';const save=()=>{CFProfile.update({avatarPhoto:photo,avatarColor:color});CFDoctor.save({status:status.trim(),bio:bio.trim(),fee:Math.max(20,Number(fee)||79),specialty:spec,country,years:Math.max(0,Number(years)||0),practiceType:ptype,hospital:showHosp?hospital.trim():'',hospitalCity:showHosp?hospitalCity.trim():'',clinic:showClinic?clinic.trim():''});onClose();};/* live avatar preview */let preview;if(photo){preview=/*#__PURE__*/React.createElement("div",{style:{width:92,height:92,borderRadius:'50%',backgroundImage:`url(${photo})`,backgroundSize:'cover',backgroundPosition:'center',boxShadow:'0 8px 22px -8px rgba(20,60,25,.5)'}});}else if(color){preview=/*#__PURE__*/React.createElement("div",{style:{width:92,height:92,borderRadius:'50%',background:color,display:'flex',alignItems:'center',justifyContent:'center',color:'#fff',fontWeight:800,fontSize:36,boxShadow:'0 8px 22px -8px rgba(20,60,25,.5)'}},initials);}else{preview=/*#__PURE__*/React.createElement("div",{style:{boxShadow:'0 8px 22px -8px rgba(20,60,25,.5)',borderRadius:'50%'}},/*#__PURE__*/React.createElement(UserAvatar,{name:prof.name,size:92}));}const segBtn=(val,label)=>/*#__PURE__*/React.createElement("button",{key:val,onClick:()=>setPtype(val),style:{flex:1,padding:'11px 6px',borderRadius:12,border:'none',cursor:'pointer',fontFamily:'inherit',fontSize:12.5,fontWeight:800,color:ptype===val?'#fff':'var(--ink-soft)',background:ptype===val?'linear-gradient(180deg,#7bd853,#54b035)':'#fff',boxShadow:ptype===val?'0 5px 11px rgba(58,140,45,.38),inset 0 2px 2px rgba(255,255,255,.5)':'inset 0 0 0 1px rgba(120,150,115,.18)'}},tr(label));return/*#__PURE__*/React.createElement(DocSheetShell,{title:tr('Edit profile'),onClose:onClose,footer:/*#__PURE__*/React.createElement("button",{className:"btn3d",onClick:save,style:{width:'100%',padding:'15px',fontSize:15,fontWeight:700,gap:9}},Ic.check({width:18,height:18})," ",tr('Save changes'))},/*#__PURE__*/React.createElement("div",{style:{display:'flex',flexDirection:'column',alignItems:'center',gap:13,margin:'2px 0 18px'}},preview,/*#__PURE__*/React.createElement("div",{style:{display:'flex',gap:9,flexWrap:'wrap',justifyContent:'center'}},/*#__PURE__*/React.createElement("button",{className:"btn3d pill",onClick:()=>fileRef.current&&fileRef.current.click(),style:{padding:'9px 16px',fontSize:12.5,fontWeight:700,gap:7}},Ic.cam({width:16,height:16})," ",photo?tr('Change photo'):tr('Upload a photo')),(photo||color)&&/*#__PURE__*/React.createElement("button",{className:"btn3d soft pill",onClick:()=>{setPhoto(null);setColor(null);},style:{padding:'9px 16px',fontSize:12.5,fontWeight:700,color:'var(--green-700)'}},tr('Remove photo'))),/*#__PURE__*/React.createElement("input",{ref:fileRef,type:"file",accept:"image/*",onChange:onFile,style:{display:'none'}}),/*#__PURE__*/React.createElement("div",{style:{display:'flex',flexWrap:'wrap',gap:10,justifyContent:'center',maxWidth:280}},(window.CF_AVATAR_COLORS||[]).map((c,ci)=>{const on=color===c&&!photo;return/*#__PURE__*/React.createElement("button",{key:c,onClick:()=>pickColor(c),"aria-label":trf('Colour {n} of {total}',{n:ci+1,total:(window.CF_AVATAR_COLORS||[]).length}),style:{width:34,height:34,borderRadius:'50%',background:c,border:'none',cursor:'pointer',flex:'none',display:'flex',alignItems:'center',justifyContent:'center',color:'#fff',boxShadow:on?'0 0 0 3px var(--card,#fff), 0 0 0 5px '+c:'0 4px 10px -4px rgba(20,50,25,.5)'}},on?Ic.check({width:15,height:15}):null);}))),/*#__PURE__*/React.createElement("div",{style:{marginBottom:15}},/*#__PURE__*/React.createElement("label",{style:docLabelStyle},tr('Status')),/*#__PURE__*/React.createElement("div",{style:{display:'flex',flexWrap:'wrap',gap:8,marginBottom:9}},DOC_STATUS_PRESETS.map(s=>/*#__PURE__*/React.createElement("button",{key:s,className:'tchip'+(status===s?' on':''),onClick:()=>setStatus(s),style:{cursor:'pointer',border:'none',fontFamily:'inherit'}},status===s&&Ic.check({width:13,height:13}),tr(s)))),/*#__PURE__*/React.createElement("input",{value:status,maxLength:48,onChange:e=>setStatus(e.target.value),placeholder:tr('e.g. Accepting new patients 🌿'),style:docInputStyle})),/*#__PURE__*/React.createElement("div",{style:{marginBottom:15}},/*#__PURE__*/React.createElement("label",{style:docLabelStyle},tr('Specialty')),/*#__PURE__*/React.createElement("div",{style:{display:'flex',flexWrap:'wrap',gap:8}},DOC_SPECS.map(s=>/*#__PURE__*/React.createElement("button",{key:s,className:'tchip'+(spec===s?' on':''),onClick:()=>setSpec(s),style:{cursor:'pointer',border:'none',fontFamily:'inherit'}},spec===s&&Ic.check({width:13,height:13}),tr(s))))),/*#__PURE__*/React.createElement("div",{style:{marginBottom:15}},/*#__PURE__*/React.createElement("label",{style:docLabelStyle},tr('Years of experience')),/*#__PURE__*/React.createElement("div",{style:{display:'flex',alignItems:'center',gap:12}},/*#__PURE__*/React.createElement("button",{className:"btn3d soft",onClick:()=>setYears(y=>Math.max(0,Number(y)-1)),style:{width:52,padding:'11px 0',fontSize:22,borderRadius:15}},"\u2212"),/*#__PURE__*/React.createElement("div",{style:{flex:1,textAlign:'center',lineHeight:1}},/*#__PURE__*/React.createElement("span",{style:{fontSize:28,fontWeight:800,color:'var(--green-700)'}},Number(years)||0),/*#__PURE__*/React.createElement("span",{style:{fontSize:13,fontWeight:700,color:'var(--muted)',marginInlineStart:6}},Number(years)===1?tr('year'):tr('years'))),/*#__PURE__*/React.createElement("button",{className:"btn3d soft",onClick:()=>setYears(y=>Number(y)+1),style:{width:52,padding:'11px 0',fontSize:22,borderRadius:15}},"+"))),/*#__PURE__*/React.createElement("div",{style:{marginBottom:15}},/*#__PURE__*/React.createElement("label",{style:docLabelStyle},tr('Country')),/*#__PURE__*/React.createElement("select",{value:country,onChange:e=>setCountry(e.target.value),style:docInputStyle},DOC_COUNTRIES.map(c=>/*#__PURE__*/React.createElement("option",{key:c,value:c},tr(c))))),/*#__PURE__*/React.createElement("div",{style:{marginBottom:15}},/*#__PURE__*/React.createElement("label",{style:docLabelStyle},tr('Where you practice')),/*#__PURE__*/React.createElement("div",{style:{display:'flex',gap:8,marginBottom:showHosp||showClinic?11:0}},segBtn('hospital','Hospital'),segBtn('private','Private'),segBtn('both','Both')),showHosp&&/*#__PURE__*/React.createElement("div",{style:{marginBottom:showClinic?11:0}},/*#__PURE__*/React.createElement("div",{style:{position:'relative',marginBottom:9}},/*#__PURE__*/React.createElement("span",{style:{position:'absolute',insetInlineStart:13,top:'50%',transform:'translateY(-50%)',color:'var(--green-600)',pointerEvents:'none'}},Ic.hospital({width:18,height:18})),/*#__PURE__*/React.createElement("input",{value:hospital,onChange:e=>setHospital(e.target.value),placeholder:tr('Hospital name'),style:{...docInputStyle,paddingInlineStart:42}})),/*#__PURE__*/React.createElement("div",{style:{position:'relative'}},/*#__PURE__*/React.createElement("span",{style:{position:'absolute',insetInlineStart:13,top:'50%',transform:'translateY(-50%)',color:'var(--muted-2)',pointerEvents:'none'}},Ic.pin({width:17,height:17})),/*#__PURE__*/React.createElement("input",{value:hospitalCity,onChange:e=>setHospitalCity(e.target.value),placeholder:tr('City (optional)'),style:{...docInputStyle,paddingInlineStart:42}}))),showClinic&&/*#__PURE__*/React.createElement("div",{style:{position:'relative'}},/*#__PURE__*/React.createElement("span",{style:{position:'absolute',insetInlineStart:13,top:'50%',transform:'translateY(-50%)',color:'var(--green-600)',pointerEvents:'none'}},Ic.briefcase({width:18,height:18})),/*#__PURE__*/React.createElement("input",{value:clinic,onChange:e=>setClinic(e.target.value),placeholder:tr('Private practice / clinic name'),style:{...docInputStyle,paddingInlineStart:42}}))),/*#__PURE__*/React.createElement("div",{style:{marginBottom:15}},/*#__PURE__*/React.createElement("label",{style:docLabelStyle},tr('About you')),/*#__PURE__*/React.createElement("textarea",{rows:4,value:bio,onChange:e=>setBio(e.target.value),placeholder:tr('Tell patients how you help…'),style:{...docInputStyle,resize:'none',lineHeight:1.5,fontWeight:500}})),/*#__PURE__*/React.createElement("div",{style:{marginBottom:6}},/*#__PURE__*/React.createElement("label",{style:docLabelStyle},tr('Your fee · 30-min call')),/*#__PURE__*/React.createElement("div",{style:{display:'flex',alignItems:'center',gap:12}},/*#__PURE__*/React.createElement("button",{className:"btn3d soft",onClick:()=>setFee(f=>Math.max(20,Number(f)-5)),style:{width:52,padding:'12px 0',fontSize:22,borderRadius:15}},"\u2212"),/*#__PURE__*/React.createElement("div",{style:{flex:1,textAlign:'center',fontSize:30,fontWeight:800,color:'var(--green-700)'}},"$",fee),/*#__PURE__*/React.createElement("button",{className:"btn3d soft",onClick:()=>setFee(f=>Number(f)+5),style:{width:52,padding:'12px 0',fontSize:22,borderRadius:15}},"+")),/*#__PURE__*/React.createElement("div",{style:{marginTop:12,padding:'11px 14px',borderRadius:14,background:'var(--card-soft)',fontSize:12.5,fontWeight:600,color:'var(--ink-soft)',lineHeight:1.5}},trf('Patients pay {total}: your {fee} fee + a {plat} platform fee. You keep your full fee.',{total:'$'+(Number(fee)+20),fee:'$'+fee,plat:'$20'}))));}function DocAvailabilitySheet({onClose}){useT();const doc=CFDoctor.get()||{};const[avail,setAvail]=useDoc(()=>cfDocAvail(doc));const toggleDay=n=>setAvail(a=>{const c={...a};if(c[n])delete c[n];else c[n]=[];return c;});const toggleSlot=(n,s)=>setAvail(a=>{const cur=a[n]||[];const next=cur.includes(s)?cur.filter(x=>x!==s):[...cur,s].sort();return{...a,[n]:next};});const save=()=>{const{days,slots}=cfAvailDerive(avail);CFDoctor.save({avail,days,slots});onClose();};return/*#__PURE__*/React.createElement(DocSheetShell,{title:tr('Edit availability'),onClose:onClose,footer:/*#__PURE__*/React.createElement("button",{className:"btn3d",onClick:save,style:{width:'100%',padding:'15px',fontSize:15,fontWeight:700,gap:9}},Ic.check({width:18,height:18})," ",tr('Save availability'))},/*#__PURE__*/React.createElement("p",{className:"muted",style:{fontSize:12.5,fontWeight:600,margin:'0 2px 16px',lineHeight:1.5}},tr('Turn on the days you work, then pick the times you offer on each day — they can be different.')),/*#__PURE__*/React.createElement("div",{style:{display:'flex',flexDirection:'column',gap:11}},DOC_DAYS.map(([lbl,n])=>{const on=!!avail[n];const daySlots=avail[n]||[];return/*#__PURE__*/React.createElement("div",{key:n,className:"card",style:{padding:'12px 14px'}},/*#__PURE__*/React.createElement("button",{onClick:()=>toggleDay(n),style:{width:'100%',display:'flex',alignItems:'center',gap:11,border:'none',background:'none',cursor:'pointer',fontFamily:'inherit',padding:0}},/*#__PURE__*/React.createElement("span",{style:{width:30,height:30,borderRadius:9,flex:'none',display:'flex',alignItems:'center',justifyContent:'center',color:on?'#fff':'var(--muted-2)',background:on?'linear-gradient(180deg,#7bd853,#54b035)':'#fff',boxShadow:on?'0 4px 9px rgba(58,140,45,.4),inset 0 2px 2px rgba(255,255,255,.5)':'inset 0 0 0 1px rgba(120,150,115,.22)'}},on?Ic.check({width:17,height:17}):null),/*#__PURE__*/React.createElement("span",{style:{flex:1,textAlign:'start',fontSize:14.5,fontWeight:800,color:on?'var(--ink)':'var(--muted)'}},tr(DOC_DAY_FULL[n])),/*#__PURE__*/React.createElement("span",{className:"muted",style:{fontSize:11.5,fontWeight:700,color:on?'var(--green-600)':'var(--muted-2)'}},on?daySlots.length?trf(daySlots.length===1?'{n} time':'{n} times',{n:daySlots.length}):tr('Pick times'):tr('Off'))),on&&/*#__PURE__*/React.createElement("div",{style:{display:'flex',flexWrap:'wrap',gap:7,marginTop:11,paddingTop:11,borderTop:'1px solid rgba(120,140,115,.14)'}},DOC_SLOTS_ALL.map(s=>/*#__PURE__*/React.createElement("button",{key:s,className:'tchip'+(daySlots.includes(s)?' on':''),onClick:()=>toggleSlot(n,s),style:{cursor:'pointer',border:'none',fontFamily:'inherit'}},window.cf12h?cf12h(s):s))));})));}function DocPayoutSheet({onClose}){useT();const doc=CFDoctor.get()||{};const[holder,setHolder]=useDoc(doc.payoutHolder||'');const[bank,setBank]=useDoc(doc.payoutBank||'');const[iban,setIban]=useDoc(doc.payoutLast4?'•••• •••• •••• '+doc.payoutLast4:'');const last4=iban.replace(/\D/g,'').slice(-4)||doc.payoutLast4||'';const save=()=>{CFDoctor.save({payoutHolder:holder.trim(),payoutBank:bank.trim(),payoutLast4:last4});onClose();};return/*#__PURE__*/React.createElement(DocSheetShell,{title:tr('Payout account'),onClose:onClose,footer:/*#__PURE__*/React.createElement("button",{className:"btn3d",onClick:save,style:{width:'100%',padding:'15px',fontSize:15,fontWeight:700,gap:9}},Ic.lock({width:17,height:17})," ",tr('Save payout details'))},/*#__PURE__*/React.createElement("div",{style:{display:'flex',alignItems:'flex-start',gap:10,padding:'13px 15px',borderRadius:16,background:'var(--card-soft)',marginBottom:16,fontSize:12.5,fontWeight:600,color:'var(--ink-soft)',lineHeight:1.5}},/*#__PURE__*/React.createElement("span",{style:{flex:'none',color:'var(--green-600)',marginTop:1}},Ic.info({width:17,height:17})),tr('Your earnings are paid out here every Friday. No subscription, no joining fee — only a platform fee per paid call.')),/*#__PURE__*/React.createElement("div",{style:{marginBottom:15}},/*#__PURE__*/React.createElement("label",{style:docLabelStyle},tr('Account holder')),/*#__PURE__*/React.createElement("input",{value:holder,onChange:e=>setHolder(e.target.value),placeholder:tr('Full name'),style:docInputStyle})),/*#__PURE__*/React.createElement("div",{style:{marginBottom:15}},/*#__PURE__*/React.createElement("label",{style:docLabelStyle},tr('Bank')),/*#__PURE__*/React.createElement("input",{value:bank,onChange:e=>setBank(e.target.value),style:docInputStyle})),/*#__PURE__*/React.createElement("div",{style:{marginBottom:4}},/*#__PURE__*/React.createElement("label",{style:docLabelStyle},tr('IBAN / account number')),/*#__PURE__*/React.createElement("input",{value:iban,onChange:e=>setIban(e.target.value),placeholder:"ES00 0000 0000 0000 0000",style:docInputStyle})));}/* ===================================================================
   ACCOUNT & SETTINGS — patient settings-panel styling
   =================================================================== */function DoctorSettingsPanel({onClose}){useT();const[outWeb,setOutWeb]=useDoc(false);/* AUDIT1 §15 — the web log-out sheet */const doc=useDoctor()||{};const prof=window.CFProfile&&CFProfile.get()||{};const[langOpen,setLangOpen]=useDoc(false);const[pwOpen,setPwOpen]=useDoc(false);const[manualOpen,setManualOpen]=useDoc(false);const[ppOpen,setPpOpen]=useDoc(false);const[termsOpen,setTermsOpen]=useDoc(false);const[delPhase,setDelPhase]=useDoc('idle');/* idle | confirm | done */const confirmDelete=()=>{setDelPhase('done');setTimeout(()=>{try{if(window.CFAuth)CFAuth.logout();location.reload();}catch(e){}},2400);};const rtl=!!(window.I18n&&I18n.isRTL&&I18n.isRTL());const cur=(window.CF_LANGS||[]).find(l=>l.code===I18n.lang)||{name:'English'};const Back=Ic.chevL;/* turns round by itself in Arabic (RTL1, icons.jsx) */return/*#__PURE__*/React.createElement("div",{className:"settings-panel"},/*#__PURE__*/React.createElement("div",{className:"set-head"},/*#__PURE__*/React.createElement("div",{className:"row"},/*#__PURE__*/React.createElement("button",{className:"set-back",onClick:onClose,"aria-label":tr('Back')},/*#__PURE__*/React.createElement(Back,{width:20,height:20})),/*#__PURE__*/React.createElement("div",{style:{flex:1,minWidth:0}},/*#__PURE__*/React.createElement("div",{className:"set-title"},tr('Account & settings')),/*#__PURE__*/React.createElement("div",{className:"set-sub"},tr('Chronic Friends · Doctor space').split('Chronic Friends').join('Chronic Friends'))))),/*#__PURE__*/React.createElement("div",{className:"set-scroll"},/*#__PURE__*/React.createElement("div",{className:"set-card",style:{padding:'14px 15px',display:'flex',alignItems:'center',gap:13,marginTop:14}},/*#__PURE__*/React.createElement(UserAvatar,{name:prof.name,size:52}),/*#__PURE__*/React.createElement("div",{style:{flex:1,minWidth:0}},/*#__PURE__*/React.createElement("div",{style:{fontSize:15.5,fontWeight:800,color:'var(--ink)'}},window.cfDocTitledName?cfDocTitledName(prof,'full'):prof.name),/*#__PURE__*/React.createElement("div",{style:{fontSize:12.5,fontWeight:600,color:'var(--muted)'}},tr(doc.specialty||'Gastroenterologist'))),doc.verified?/*#__PURE__*/React.createElement(VerifiedBadge,{compact:true}):/*#__PURE__*/React.createElement(PendingChip,{compact:true})),/*#__PURE__*/React.createElement("div",{className:"set-group-label"},tr('Account')),/*#__PURE__*/React.createElement("div",{className:"set-card"},/*#__PURE__*/React.createElement("button",{className:"set-row",onClick:()=>setLangOpen(true)},/*#__PURE__*/React.createElement("span",{className:"ic"},Ic.globe({width:18,height:18})),/*#__PURE__*/React.createElement("span",{className:"lbl"},tr('Language')),/*#__PURE__*/React.createElement("span",{className:"val"},cur.name),/*#__PURE__*/React.createElement("span",{className:"chev"},Ic.chevR({width:18,height:18,style:{transform:rtl?'scaleX(-1)':'none'}}))),/*#__PURE__*/React.createElement("button",{className:"set-row",onClick:()=>setPwOpen(true)},/*#__PURE__*/React.createElement("span",{className:"ic teal"},Ic.key({width:18,height:18})),/*#__PURE__*/React.createElement("span",{className:"lbl"},tr('Change password')),/*#__PURE__*/React.createElement("span",{className:"chev"},Ic.chevR({width:18,height:18,style:{transform:rtl?'scaleX(-1)':'none'}}))),/*#__PURE__*/React.createElement("button",{className:"set-row danger",onClick:()=>setDelPhase('confirm')},/*#__PURE__*/React.createElement("span",{className:"ic"},Ic.trash({width:18,height:18})),/*#__PURE__*/React.createElement("span",{className:"lbl"},tr('Delete account'))),/*#__PURE__*/React.createElement("button",{className:"set-row",onClick:onClose},/*#__PURE__*/React.createElement("span",{className:"ic teal"},Ic.lock({width:18,height:18})),/*#__PURE__*/React.createElement("span",{className:"lbl"},tr('Payout account')),/*#__PURE__*/React.createElement("span",{className:"val"},doc.payoutLast4?'•••• '+doc.payoutLast4:'—'),/*#__PURE__*/React.createElement("span",{className:"chev"},Ic.chevR({width:18,height:18,style:{transform:rtl?'scaleX(-1)':'none'}}))),/*#__PURE__*/React.createElement("div",{className:"set-row",style:{cursor:'default'}},/*#__PURE__*/React.createElement("span",{className:"ic violet"},Ic.shield({width:18,height:18})),/*#__PURE__*/React.createElement("span",{className:"lbl"},tr('Verification')),/*#__PURE__*/React.createElement("span",{className:"val"},doc.verified?tr('Verified'):tr('Pending'))),/*#__PURE__*/React.createElement("button",{className:"set-row",onClick:()=>setManualOpen(true)},/*#__PURE__*/React.createElement("span",{className:"ic teal"},Ic.book({width:18,height:18})),/*#__PURE__*/React.createElement("span",{className:"lbl"},tr('User manual')),/*#__PURE__*/React.createElement("span",{className:"chev"},Ic.chevR({width:18,height:18,style:{transform:rtl?'scaleX(-1)':'none'}}))),/*#__PURE__*/React.createElement("button",{className:"set-row",onClick:()=>{}},/*#__PURE__*/React.createElement("span",{className:"ic amber"},Ic.qmark({width:18,height:18})),/*#__PURE__*/React.createElement("span",{className:"lbl"},tr('Help & support')),/*#__PURE__*/React.createElement("span",{className:"chev"},Ic.chevR({width:18,height:18,style:{transform:rtl?'scaleX(-1)':'none'}}))),/*#__PURE__*/React.createElement("button",{className:"set-row",onClick:()=>setPpOpen(true)},/*#__PURE__*/React.createElement("span",{className:"ic"},Ic.lock({width:18,height:18})),/*#__PURE__*/React.createElement("span",{className:"lbl"},tr('Privacy Policy')),/*#__PURE__*/React.createElement("span",{className:"chev"},Ic.chevR({width:18,height:18,style:{transform:rtl?'scaleX(-1)':'none'}}))),/*#__PURE__*/React.createElement("button",{className:"set-row",onClick:()=>setTermsOpen(true)},/*#__PURE__*/React.createElement("span",{className:"ic violet"},Ic.shield({width:18,height:18})),/*#__PURE__*/React.createElement("span",{className:"lbl"},tr('Terms of Service')),/*#__PURE__*/React.createElement("span",{className:"chev"},Ic.chevR({width:18,height:18,style:{transform:rtl?'scaleX(-1)':'none'}})))),/*#__PURE__*/React.createElement("div",{className:"set-card",style:{marginTop:14}},/*#__PURE__*/React.createElement("button",{className:"set-row danger",onClick:()=>{if(window.cfLogoutOnWeb&&cfLogoutOnWeb()&&window.CFLogoutSheet){setOutWeb(true);return;}if(window.CFAuthFB&&CFAuthFB.logoutFull){try{CFAuthFB.logoutFull();return;}catch(e){}}CFAuth.logout();location.reload();}},/*#__PURE__*/React.createElement("span",{className:"ic"},Ic.logout({width:18,height:18})),/*#__PURE__*/React.createElement("span",{className:"lbl"},tr('Log out'))),outWeb&&/*#__PURE__*/React.createElement(CFLogoutSheet,{doctor:true,onClose:()=>setOutWeb(false)})),delPhase==='done'?/*#__PURE__*/React.createElement("div",{className:"note-card",style:{background:'linear-gradient(180deg,#fdeceb,#fbe0de)',marginTop:14}},/*#__PURE__*/React.createElement("span",{className:"nic",style:{background:'radial-gradient(120% 120% at 30% 25%,#e8707a,#bf3f4c)'}},Ic.check({width:17,height:17})),/*#__PURE__*/React.createElement("div",{className:"ntxt",style:{color:'#9a3640',fontWeight:600}},tr('Deletion requested. Your account and data will be erased within 30 days. Signing you out…'))):delPhase==='confirm'?/*#__PURE__*/React.createElement("div",{style:{marginTop:14}},/*#__PURE__*/React.createElement("p",{className:"muted",style:{fontSize:11.5,textAlign:'center',margin:'0 10px 12px',lineHeight:1.5}},tr('Deleting your account permanently removes your doctor profile, availability, payout details and consultation history. This cannot be undone.')),/*#__PURE__*/React.createElement("p",{style:{fontWeight:700,color:'var(--ink)',fontSize:13.5,textAlign:'center',margin:'0 0 12px'}},tr('Are you sure? This cannot be undone.')),/*#__PURE__*/React.createElement("div",{style:{display:'flex',gap:10}},/*#__PURE__*/React.createElement("button",{className:"btn3d soft pill",onClick:()=>setDelPhase('idle'),style:{flex:1,padding:'14px',fontSize:14.5}},tr('Cancel')),/*#__PURE__*/React.createElement("button",{className:"btn3d pill",onClick:confirmDelete,style:{flex:1,padding:'14px',fontSize:14.5,background:'linear-gradient(180deg,#e8707a,#bf3f4c)',boxShadow:'0 8px 16px rgba(150,40,50,.4),inset 0 2px 2px rgba(255,255,255,.4)'}},tr('Yes, delete')))):null,/*#__PURE__*/React.createElement("p",{className:"muted",style:{fontSize:11.5,textAlign:'center',margin:'20px 10px 0',lineHeight:1.5}},tr('Chronic Friends · Doctor space').split('Chronic Friends').join('Chronic Friends'))),pwOpen&&window.ChangePasswordView&&/*#__PURE__*/React.createElement(ChangePasswordView,{onBack:()=>setPwOpen(false)}),manualOpen&&window.UserManualView&&/*#__PURE__*/React.createElement(UserManualView,{role:"doctor",onBack:()=>setManualOpen(false)}),ppOpen&&/*#__PURE__*/React.createElement("div",{className:"settings-panel sub"},/*#__PURE__*/React.createElement("div",{className:"set-head"},/*#__PURE__*/React.createElement("div",{className:"row"},/*#__PURE__*/React.createElement("button",{className:"set-back",onClick:()=>setPpOpen(false),"aria-label":tr('Back')},/*#__PURE__*/React.createElement(Back,{width:20,height:20})),/*#__PURE__*/React.createElement("div",{style:{flex:1,minWidth:0}},/*#__PURE__*/React.createElement("div",{className:"set-title"},tr('Privacy Policy')),/*#__PURE__*/React.createElement("div",{className:"set-sub"},"Chronic Friends")),/*#__PURE__*/React.createElement("span",{style:{color:'rgba(234,253,227,.85)'}},Ic.lock({width:22,height:22})))),/*#__PURE__*/React.createElement("div",{className:"set-scroll"},/*#__PURE__*/React.createElement("div",{style:{marginTop:16}},window.PrivacyPolicyDoc?/*#__PURE__*/React.createElement(PrivacyPolicyDoc,null):null))),termsOpen&&/*#__PURE__*/React.createElement("div",{className:"settings-panel sub"},/*#__PURE__*/React.createElement("div",{className:"set-head"},/*#__PURE__*/React.createElement("div",{className:"row"},/*#__PURE__*/React.createElement("button",{className:"set-back",onClick:()=>setTermsOpen(false),"aria-label":tr('Back')},/*#__PURE__*/React.createElement(Back,{width:20,height:20})),/*#__PURE__*/React.createElement("div",{style:{flex:1,minWidth:0}},/*#__PURE__*/React.createElement("div",{className:"set-title"},tr('Terms of Service')),/*#__PURE__*/React.createElement("div",{className:"set-sub"},"Chronic Friends")),/*#__PURE__*/React.createElement("span",{style:{color:'rgba(234,253,227,.85)'}},Ic.shield({width:22,height:22})))),/*#__PURE__*/React.createElement("div",{className:"set-scroll"},/*#__PURE__*/React.createElement("div",{style:{marginTop:16}},window.TermsOfServiceDoc?/*#__PURE__*/React.createElement(TermsOfServiceDoc,null):null))),langOpen&&/*#__PURE__*/React.createElement(SheetPortal,null,/*#__PURE__*/React.createElement("div",{className:"sheet-backdrop",onClick:()=>setLangOpen(false)},/*#__PURE__*/React.createElement("div",{className:"sheet",onClick:e=>e.stopPropagation(),style:{maxHeight:'80%'}},/*#__PURE__*/React.createElement("div",{className:"sheet-grab"}),/*#__PURE__*/React.createElement("div",{style:{fontSize:18,fontWeight:800,color:'var(--ink)',marginBottom:12,letterSpacing:'-.01em'}},tr('Language')),/*#__PURE__*/React.createElement("div",{className:"no-scrollbar",style:{overflowY:'auto',maxHeight:540,WebkitOverflowScrolling:'touch',overscrollBehavior:'contain'}},(window.CF_LANGS||[]).slice().sort((a,b)=>a.en.localeCompare(b.en)).map(l=>{const on=l.code===I18n.lang;return/*#__PURE__*/React.createElement("button",{key:l.code,onClick:()=>{I18n.setLang(l.code);setLangOpen(false);},className:'lang-row'+(on?' on':'')},/*#__PURE__*/React.createElement("span",{className:"lang-glyph"},l.glyph),/*#__PURE__*/React.createElement("span",{className:"lang-name"},/*#__PURE__*/React.createElement("span",{className:"n1"},l.name),/*#__PURE__*/React.createElement("span",{className:"n2"},l.en)),on&&/*#__PURE__*/React.createElement("span",{className:"lang-check"},Ic.check({width:18,height:18})));}))))));}Object.assign(window,{CFDoctor,useDoctor,cfEnsureDoctor,DoctorApp,VerifiedBadge,cfDocLast,DOC_SPECS,DOC_COUNTRIES,cfDocRequests,cfDocConfirmedCalls,RequestedAppointments,cfDocAvail,cfAvailDerive,cfDocSlotsForDate});
})();
}catch(e){cfFallo(e)}
try{
(function(){/* ===================================================================
   DOCTOR LICENSE VERIFICATION — the real gate that stops a non-doctor
   from becoming a bookable "verified" specialist.

   Design-phase / simulated (same philosophy as Health Sync): the real
   medical-board lookup drops in later and maps 1:1 to the three outcomes
   below. Until then a small simulated national register stands in, and a
   clearly-labelled prototype helper shows a registered example number so
   the doctor flow can still be walked end to end.

   Two gates, applied in order by check(country, license):

   1. FORMAT   — a universal shape check. A registration number is
                 digit-heavy and longer than a PIN, so trivial fakes
                 ("1234", "test", "aaaa") are rejected instantly, inline,
                 before the form can advance.
   2. REGISTER — a format-valid number is looked up in the (simulated)
                 national medical register:
                   • found      → 'verified'  badge goes live, can be booked
                   • not found  → 'review'    application accepted but PENDING
                                              a human check — NO doctor access
                                              is granted until it is approved.

   The single source of truth is window.CFDocVerify — never re-derive the
   check anywhere else.
   =================================================================== */(function(){/* strip separators / case so "ES-28-2846617" == "es282846617" */function normalize(s){return String(s==null?'':s).toUpperCase().replace(/[^A-Z0-9]/g,'');}function digitCount(s){return(String(s).match(/\d/g)||[]).length;}/* universal format gate: real registration numbers are ≥8 chars and
     carry ≥6 digits — a "1234" PIN or a word can never pass. */function formatOk(license){const n=normalize(license);return n.length>=8&&digitCount(n)>=6;}/* per-country helper text + one registered EXAMPLE (shown in the
     prototype helper). Every example satisfies formatOk. */const COUNTRY={'Spain':{ex:'ES-28-2846617',hint:'Colegiado no. — province + digits'},'France':{ex:'RPPS-10101234576',hint:'RPPS — 11 digits'},'Germany':{ex:'LANR-918273645',hint:'Arztnummer (LANR) — 9 digits'},'Italy':{ex:'OMCEO-RM-183746',hint:'Ordine dei Medici registration'},'Portugal':{ex:'OM-5827361',hint:'Ordem dos Médicos no.'},'United Kingdom':{ex:'GMC-7418529',hint:'GMC reference — 7 digits'},'United States':{ex:'NPI-1902384756',hint:'NPI — 10 digits'},'Mexico':{ex:'CED-8273645',hint:'Cédula profesional'},'Argentina':{ex:'MN-1283746',hint:'Matrícula nacional'},'Morocco':{ex:'CNOM-3827186',hint:"Conseil de l'Ordre no."},'Egypt':{ex:'EMS-4728163',hint:'Medical Syndicate no.'},'United Arab Emirates':{ex:'DHA-38274655',hint:'DHA / DOH / MOH licence no.'}};const DEFAULT={ex:'REG-10273846',hint:'your national medical-registration number'};function info(country){return COUNTRY[country]||DEFAULT;}/* simulated national register. In production this is a live medical-board
     lookup; here a number is "registered" when it matches the country's
     seeded example (the number shown in the prototype helper). Everything
     else that is well-formed is unknown → routed to manual review. */function inRegister(country,license){const n=normalize(license);if(!n)return false;return n===normalize(info(country).ex);}/* the one decision function. Returns { status, hint, example }. */function check(country,license){const meta=info(country);if(!formatOk(license))return{status:'format',hint:meta.hint,example:meta.ex};if(inRegister(country,license))return{status:'verified',hint:meta.hint,example:meta.ex};return{status:'review',hint:meta.hint,example:meta.ex};}window.CFDocVerify={check,formatOk,info,example:c=>info(c).ex,hint:c=>info(c).hint};})();
})();
}catch(e){cfFallo(e)}
try{
(function(){/* ===================================================================
   DOCTOR ONBOARDING — a friendly, 5-step setup for a NEW doctor.
   Same shape & feel as the patient onboarding (green progress header,
   soft cards, step dots) but tuned to a clinician's first run:

   0  Welcome       — what the doctor space is
   1  About you     — name + avatar colour              → CFProfile ("Dr. …")
   2  Your practice — specialty + country + fee         → CFDoctor
   3  Credentials   — license upload + registration no. → CFDoctor (gating)
   4  Availability  — working days + time slots         → CFDoctor
   5  Payout        — bank details (optional)           → CFDoctor
   6  Verifying ✓   — simulated license review → enter dashboard

   On finish: CFDoctor is saved (verified: true), the profile name becomes
   "Dr. <name>", and onboarding is marked done so the doctor lands in their
   dashboard. Everything is namespaced per account (doc:<email>).
   =================================================================== */const{useState:useDob}=React;const DOB_TOTAL=5;/* numbered steps (1..5) shown in the progress bar */const DOB_SPECS=['Gastroenterologist','IBD Specialist','Colorectal Surgeon','Dietitian','Pediatric GI','Psychologist','Dermatologist','Rheumatologist'];const DOB_COUNTRIES=['Spain','France','Germany','Italy','Portugal','United Kingdom','United States','Mexico','Argentina','Morocco','Egypt','United Arab Emirates'];const DOB_DAYS=[['MO',1],['TU',2],['WE',3],['TH',4],['FR',5],['SA',6],['SU',0]];const DOB_SLOTS=['09:00','09:30','10:00','10:30','11:00','13:30','14:00','15:00','16:00','16:30','17:00'];const dob12h=s=>window.cf12h?cf12h(s):s;/* one feature row used on the welcome screen */function DobWelcomeRow({icon,title,line}){return/*#__PURE__*/React.createElement("div",{style:{display:'flex',alignItems:'center',gap:13,width:'100%',padding:'13px 15px',borderRadius:18,background:'rgba(255,255,255,.12)',boxShadow:'inset 0 0 0 1px rgba(255,255,255,.16)'}},/*#__PURE__*/React.createElement("span",{style:{width:42,height:42,borderRadius:13,flex:'none',display:'flex',alignItems:'center',justifyContent:'center',color:'#fff',background:'rgba(255,255,255,.16)'}},icon),/*#__PURE__*/React.createElement("div",{style:{flex:1,minWidth:0,textAlign:'start'}},/*#__PURE__*/React.createElement("div",{style:{fontSize:14.5,fontWeight:800,color:'#fff'}},title),/*#__PURE__*/React.createElement("div",{style:{fontSize:11.5,fontWeight:600,color:'rgba(223,240,212,.82)',lineHeight:1.4,marginTop:1}},line)));}/* pending-review marker, namespaced per doctor account. A doctor whose
   license could not be auto-verified sits here — signing back in resumes
   at the review screen, and the doctor space stays locked until approved. */function dobPendingKey(){try{const a=window.CFAuth&&CFAuth.get();return'cf_doc_pending_'+(a&&a.email||'anon');}catch(e){return'cf_doc_pending_anon';}}function dobIsPending(){try{return localStorage.getItem(dobPendingKey())==='1';}catch(e){return false;}}function dobSetPending(v){try{if(v)localStorage.setItem(dobPendingKey(),'1');else localStorage.removeItem(dobPendingKey());}catch(e){}}function DoctorOnboardingFlow(){useT();const[outWeb,setOutWeb]=React.useState(false);/* AUDIT1 §15 — the web log-out sheet */const pending0=dobIsPending();const[step,setStep]=useDob(()=>pending0?6:0);/* 1 */const[firstName,setFirstName]=useDob('');/* 1 */const[lastName,setLastName]=useDob('');/* 1 */const[docTitle,setDocTitle]=useDob('doctor');/* 'none' | 'doctor' — a clinician defaults to a title, but can turn it off *//* 1 */const[gender,setGender]=useDob('x');/* 'm' | 'f' | 'x' (prefer not to say) *//* 1 */const[color,setColor]=useDob(CF_AVATAR_COLORS[0]);/* 2 */const[spec,setSpec]=useDob('Gastroenterologist');/* 2 */const[otherSpec,setOtherSpec]=useDob(false);/* "Other" chip → type your own specialty *//* 2 */const[customSpec,setCustomSpec]=useDob('');/* 2 */const[country,setCountry]=useDob('Spain');/* 2 */const[fee,setFee]=useDob(79);/* 3 */const[credName,setCredName]=useDob('');/* 3 */const[license,setLicense]=useDob('');/* 4 */const[days,setDays]=useDob([1,2,3,4,5]);/* 4 */const[slots,setSlots]=useDob(['09:00','09:30','10:00','11:00','14:00','15:00','16:30']);/* 5 */const[holder,setHolder]=useDob('');/* 5 */const[bank,setBank]=useDob('');/* 5 */const[iban,setIban]=useDob('');/* 6 */const[vstep,setVstep]=useDob(()=>pending0?'review':'busy');/* busy | review | done */const fullName=[firstName.trim(),lastName.trim()].filter(Boolean).join(' ');const previewName=window.cfDocTitledName?cfDocTitledName({name:fullName,lastName:lastName.trim(),docTitle,docGender:gender},'full'):fullName;const toggleDay=n=>setDays(d=>d.includes(n)?d.filter(x=>x!==n):[...d,n]);const toggleSlot=sl=>setSlots(a=>a.includes(sl)?a.filter(x=>x!==sl):[...a,sl].sort());/* when "Other" is chosen, the typed value is the specialty */const effSpec=otherSpec?customSpec.trim():spec;/* step 3 can only advance once the license LOOKS like a real registration
     number — trivial fakes ("1234", "test") are blocked here, before submit. */const licFmtOk=!!(window.CFDocVerify&&CFDocVerify.formatOk(license));const canNext={0:true,1:firstName.trim().length>0,2:!!effSpec&&!!country,3:licFmtOk,4:days.length>0&&slots.length>0,5:true}[step];/* THE GATE — run the license through the medical-register check, then
     persist ONLY on a genuine verify. A non-doctor cannot slip through:
     an unknown (but well-formed) number is accepted as a PENDING application
     that saves no doctor record and never completes onboarding, so the
     doctor space stays locked until a human approves it. */function startVerification(){const verdict=window.CFDocVerify?CFDocVerify.check(country,license):{status:'verified'};if(verdict.status!=='verified'){dobSetPending(true);/* no CFProfile, no CFDoctor, onboarding stays incomplete */setVstep('review');setStep(6);return;}/* verified against the register → profile + doctor record go live */try{CFProfile.update({name:fullName,firstName:firstName.trim(),lastName:lastName.trim(),docTitle,docGender:gender,avatarColor:color,avatarPhoto:null});}catch(e){}const last4=iban.replace(/\D/g,'').slice(-4)||'';try{/* AUDIT1 §6 — no rating, no consultation baseline, no invented bank or card digits
         and no biography written in the doctor's name */CFDoctor.save({specialty:effSpec,country,license:license.trim(),fee:Math.max(20,Number(fee)||79),verified:true,days,slots,payoutBank:bank.trim(),payoutLast4:last4,payoutHolder:holder.trim()||fullName});}catch(e){}dobSetPending(false);setVstep('busy');setStep(6);setTimeout(()=>setVstep('done'),2600);}/* a pending doctor chooses to correct & resubmit → clear the marker and
     restart the form from the top (earlier answers may be gone after sign-out). */function editAndResubmit(){dobSetPending(false);setVstep('busy');setStep(1);}function next(){if(!canNext)return;if(step===5){startVerification();return;}setStep(step+1);}function back(){if(step>0)setStep(step-1);}function enterDashboard(){dobSetPending(false);try{localStorage.setItem('cf_onboarded_v1','1');}catch(e){}CFAuth.setOnboarded(true);}const num=Math.min(step,DOB_TOTAL);/* ---------- welcome ---------- */if(step===0)return/*#__PURE__*/React.createElement("div",{className:"screen-scroll",style:{background:LOGIN_BG,display:'flex',flexDirection:'column'}},/*#__PURE__*/React.createElement("div",{style:{flex:1,display:'flex',flexDirection:'column',alignItems:'center',justifyContent:'center',gap:16,padding:'40px 28px 14px',textAlign:'center'}},/*#__PURE__*/React.createElement(CFLogoTile,{size:80}),/*#__PURE__*/React.createElement("div",null,/*#__PURE__*/React.createElement("div",{style:{fontSize:14,fontWeight:700,color:'rgba(214,245,205,.82)'}},tr('Welcome to the')),/*#__PURE__*/React.createElement("div",{style:{fontSize:26,fontWeight:800,color:'#fff',letterSpacing:'-.02em',lineHeight:1.15}},tr('Chronic Friends · Doctor space'))),/*#__PURE__*/React.createElement("div",{style:{fontSize:13,fontWeight:600,color:'rgba(223,240,212,.9)',lineHeight:1.55,maxWidth:300}},tr("Let's set up your practice. It takes about a minute — then your verified badge goes live and patients can book you.")),/*#__PURE__*/React.createElement("div",{style:{display:'flex',flexDirection:'column',gap:9,width:'100%',marginTop:4}},/*#__PURE__*/React.createElement(DobWelcomeRow,{icon:Ic.shield({width:21,height:21}),title:tr('Get verified'),line:tr('We check your license against the medical register.')}),/*#__PURE__*/React.createElement(DobWelcomeRow,{icon:Ic.cal({width:21,height:21}),title:tr('Set your hours'),line:tr('Choose the days and time slots you consult.')}),/*#__PURE__*/React.createElement(DobWelcomeRow,{icon:Ic.lock({width:21,height:21}),title:tr('Free to join'),line:tr('No subscription — you only get paid per call.')}))),/*#__PURE__*/React.createElement("div",{style:{padding:'10px 24px 34px',display:'flex',flexDirection:'column',gap:11}},/*#__PURE__*/React.createElement("button",{className:"btn3d pill",onClick:next,style:{width:'100%',padding:'16px',fontSize:16,fontWeight:700,gap:9}},Ic.arrowR({width:19,height:19})," ",tr("Set up my practice")),/*#__PURE__*/React.createElement("div",{style:{textAlign:'center',fontSize:12,fontWeight:600,color:'rgba(214,245,205,.7)'}},tr('About a minute · 5 quick steps'))));/* ---------- application under review (license not auto-verified) ---------- */if(step===6&&vstep==='review'){const dn=(window.cfDocTitledName?cfDocTitledName({name:fullName,lastName:lastName.trim(),docTitle,docGender:gender},'last'):fullName)||tr('Doctor');return/*#__PURE__*/React.createElement("div",{className:"screen-scroll",style:{background:LOGIN_BG,display:'flex',flexDirection:'column'}},/*#__PURE__*/React.createElement("div",{style:{flex:1,display:'flex',flexDirection:'column',alignItems:'center',justifyContent:'center',gap:15,padding:'40px 30px 20px',textAlign:'center'}},/*#__PURE__*/React.createElement("div",{style:{width:78,height:78,borderRadius:'50%',display:'flex',alignItems:'center',justifyContent:'center',color:'#fff',background:'radial-gradient(120% 120% at 30% 25%,#f2c14e,#d98a26)',boxShadow:'0 16px 34px rgba(40,25,0,.4), inset 0 2px 2px rgba(255,255,255,.4)'}},Ic.clock?Ic.clock({width:36,height:36}):Ic.shield({width:36,height:36})),/*#__PURE__*/React.createElement("div",{style:{fontSize:23,fontWeight:800,color:'#fff',letterSpacing:'-.02em'}},tr('Application under review')),/*#__PURE__*/React.createElement("div",{style:{fontSize:13.5,fontWeight:600,color:'rgba(223,240,212,.92)',lineHeight:1.55,maxWidth:300}},trf('Thanks, {dn} — your application is in.',{dn})),/*#__PURE__*/React.createElement("div",{style:{fontSize:12.5,fontWeight:600,color:'rgba(223,240,212,.82)',lineHeight:1.55,maxWidth:300}},tr("We're checking your registration number against the medical register. Until it's approved, your profile stays private and no patient can book you.")),/*#__PURE__*/React.createElement("div",{style:{display:'flex',flexDirection:'column',gap:10,margin:'6px auto 0',maxWidth:280,textAlign:'start',width:'100%'}},[[tr('Application received'),'done'],[tr('Reviewing your license'),'active'],[tr('Awaiting approval'),'todo']].map(([lbl,st],i)=>/*#__PURE__*/React.createElement("div",{key:i,style:{display:'flex',alignItems:'center',gap:11}},/*#__PURE__*/React.createElement("span",{style:{width:26,height:26,borderRadius:'50%',flex:'none',display:'flex',alignItems:'center',justifyContent:'center',color:'#fff',background:st==='done'?'linear-gradient(180deg,#7bd853,#54b035)':st==='active'?'linear-gradient(180deg,#f2c14e,#d98a26)':'rgba(255,255,255,.18)'}},st==='done'?Ic.check({width:14,height:14}):/*#__PURE__*/React.createElement("span",{style:{width:7,height:7,borderRadius:'50%',background:st==='active'?'#fff':'rgba(255,255,255,.5)'}})),/*#__PURE__*/React.createElement("span",{style:{fontSize:13,fontWeight:700,color:st==='todo'?'rgba(223,240,212,.7)':'#fff'}},lbl)))),/*#__PURE__*/React.createElement("div",{style:{fontSize:12,fontWeight:600,color:'rgba(223,240,212,.8)',lineHeight:1.5,maxWidth:290,marginTop:2}},tr("You'll be notified the moment you're verified — usually within 1–2 business days."))),/*#__PURE__*/React.createElement("div",{style:{padding:'10px 24px 34px',display:'flex',flexDirection:'column',gap:10}},/*#__PURE__*/React.createElement("button",{className:"btn3d pill",onClick:()=>{if(window.cfLogoutOnWeb&&cfLogoutOnWeb()&&window.CFLogoutSheet){setOutWeb(true);return;}if(window.CFAuthFB&&CFAuthFB.logoutFull){try{CFAuthFB.logoutFull();return;}catch(e){}}CFAuth.logout();},style:{width:'100%',padding:'16px',fontSize:16,fontWeight:700,gap:9}},Ic.back({width:18,height:18})," ",tr('Back to sign in')),/*#__PURE__*/React.createElement("button",{onClick:editAndResubmit,style:{background:'none',border:'none',cursor:'pointer',fontFamily:'inherit',fontSize:12.5,fontWeight:700,color:'rgba(223,240,212,.85)'}},tr('Edit my details & resubmit')),outWeb&&/*#__PURE__*/React.createElement(CFLogoutSheet,{doctor:true,reload:false,onClose:()=>setOutWeb(false)})));}/* ---------- verifying / done ---------- */if(step===6)return/*#__PURE__*/React.createElement("div",{className:"screen-scroll",style:{background:LOGIN_BG,display:'flex',flexDirection:'column'}},/*#__PURE__*/React.createElement("div",{style:{flex:1,display:'flex',flexDirection:'column',alignItems:'center',justifyContent:'center',gap:16,padding:'40px 30px 20px',textAlign:'center'}},vstep==='busy'?/*#__PURE__*/React.createElement(React.Fragment,null,/*#__PURE__*/React.createElement("div",{className:"pdf-spin",style:{margin:'0 auto 4px'}}),/*#__PURE__*/React.createElement("div",{style:{fontSize:22,fontWeight:800,color:'#fff',letterSpacing:'-.01em'}},tr('Verifying your credentials…')),/*#__PURE__*/React.createElement("div",{style:{fontSize:13,fontWeight:600,color:'rgba(223,240,212,.9)',lineHeight:1.5,maxWidth:280}},tr('Checking your license against the medical register. This usually takes moments.')),/*#__PURE__*/React.createElement("div",{style:{display:'flex',flexDirection:'column',gap:10,margin:'6px auto 0',maxWidth:280,textAlign:'start',width:'100%'}},[[tr('Credentials submitted'),true],[tr('Reviewing license'),true],[tr('Verified Doctor badge'),false]].map(([lbl,done],i)=>/*#__PURE__*/React.createElement("div",{key:i,style:{display:'flex',alignItems:'center',gap:11}},/*#__PURE__*/React.createElement("span",{style:{width:26,height:26,borderRadius:'50%',flex:'none',display:'flex',alignItems:'center',justifyContent:'center',color:'#fff',background:done?'linear-gradient(180deg,#7bd853,#54b035)':'rgba(255,255,255,.18)'}},done?Ic.check({width:14,height:14}):/*#__PURE__*/React.createElement("span",{style:{width:7,height:7,borderRadius:'50%',background:'rgba(255,255,255,.5)'}})),/*#__PURE__*/React.createElement("span",{style:{fontSize:13,fontWeight:700,color:done?'#fff':'rgba(223,240,212,.7)'}},lbl))))):/*#__PURE__*/React.createElement(React.Fragment,null,/*#__PURE__*/React.createElement("div",{style:{width:78,height:78,borderRadius:'50%',display:'flex',alignItems:'center',justifyContent:'center',color:'#fff',background:'radial-gradient(120% 120% at 30% 25%,#7bd853,#3f8a3f)',boxShadow:'0 16px 34px rgba(10,40,10,.55), inset 0 2px 2px rgba(255,255,255,.4)'}},Ic.shield({width:38,height:38})),/*#__PURE__*/React.createElement("div",{style:{fontSize:24,fontWeight:800,color:'#fff',letterSpacing:'-.02em'}},trf("{dn}, you're verified!",{dn:window.cfDocTitledName?cfDocTitledName({name:fullName,lastName:lastName.trim(),docTitle,docGender:gender},'last'):fullName})),/*#__PURE__*/React.createElement("div",{style:{fontSize:13.5,fontWeight:600,color:'rgba(223,240,212,.9)',lineHeight:1.5,maxWidth:280}},tr('Your badge is live and patients can now book you.')),/*#__PURE__*/React.createElement("span",{style:{display:'inline-flex',alignItems:'center',gap:7,padding:'7px 14px 7px 9px',borderRadius:30,fontSize:13,fontWeight:800,background:'rgba(255,255,255,.16)',color:'#eafde3',boxShadow:'inset 0 0 0 1.5px rgba(255,255,255,.3)'}},/*#__PURE__*/React.createElement("span",{style:{width:20,height:20,borderRadius:'50%',flex:'none',display:'flex',alignItems:'center',justifyContent:'center',background:'linear-gradient(180deg,#7bd853,#54b035)',color:'#fff'}},/*#__PURE__*/React.createElement("svg",{width:"12",height:"12",viewBox:"0 0 16 16",fill:"currentColor"},/*#__PURE__*/React.createElement("path",{d:"M6.5 12.5l-4-4 1.4-1.4L6.5 9.7l5.6-5.6 1.4 1.4z"}))),tr('Verified Doctor')))),vstep==='done'&&/*#__PURE__*/React.createElement("div",{style:{padding:'10px 24px 36px'}},/*#__PURE__*/React.createElement("button",{className:"btn3d pill",onClick:enterDashboard,style:{width:'100%',padding:'16px',fontSize:16,fontWeight:700,gap:9}},Ic.arrowR({width:19,height:19})," ",tr('Enter your dashboard'))));/* ---------- numbered steps 1..5 ---------- */return/*#__PURE__*/React.createElement("div",{className:"screen-scroll",style:{background:'var(--card)',display:'flex',flexDirection:'column'}},/*#__PURE__*/React.createElement("div",{style:{padding:'36px 20px 14px',background:LOGIN_BG,borderRadius:'0 0 26px 26px',boxShadow:'0 12px 26px -16px rgba(8,30,8,.6)'}},/*#__PURE__*/React.createElement("div",{style:{display:'flex',alignItems:'center',gap:12}},/*#__PURE__*/React.createElement("button",{onClick:back,"aria-label":tr('Back'),style:{width:36,height:36,borderRadius:'50%',border:'none',cursor:'pointer',flex:'none',background:'rgba(255,255,255,.16)',color:'#eafde3',display:'flex',alignItems:'center',justifyContent:'center'}},Ic.back({width:18,height:18})),/*#__PURE__*/React.createElement("div",{style:{flex:1}},/*#__PURE__*/React.createElement("div",{style:{fontSize:11,fontWeight:800,letterSpacing:'.12em',textTransform:'uppercase',color:'rgba(214,245,205,.85)'}},trf('Step {a} of {b}',{a:num,b:DOB_TOTAL})),/*#__PURE__*/React.createElement("div",{style:{display:'flex',gap:5,marginTop:7}},Array.from({length:DOB_TOTAL}).map((_,i)=>/*#__PURE__*/React.createElement("span",{key:i,style:{flex:1,height:5,borderRadius:4,background:i<num?'linear-gradient(90deg,#9fe07a,#74d64c)':'rgba(255,255,255,.22)',transition:'background .25s ease'}})))),/*#__PURE__*/React.createElement(CFLogoTile,{size:36}))),/*#__PURE__*/React.createElement("div",{style:{flex:1,padding:'20px 20px 10px'}},step===1&&/*#__PURE__*/React.createElement("div",null,/*#__PURE__*/React.createElement("div",{className:"h-screen",style:{fontSize:22}},tr('What should patients call you?')," \uD83D\uDC4B"),/*#__PURE__*/React.createElement("div",{className:"muted",style:{fontSize:13,fontWeight:600,margin:'4px 0 18px'}},tr('This is how you’ll appear across Chronic Friends.')),/*#__PURE__*/React.createElement("div",{className:"card-solid",style:{padding:'18px 17px'}},/*#__PURE__*/React.createElement("div",{style:{display:'flex',alignItems:'flex-start',gap:14}},/*#__PURE__*/React.createElement("div",{"aria-hidden":"true",style:{width:54,height:54,borderRadius:'50%',flex:'none',display:'flex',alignItems:'center',justifyContent:'center',fontSize:20,fontWeight:800,color:'#fff',background:color,boxShadow:'0 8px 18px -6px rgba(30,60,30,.45), inset 0 2px 2px rgba(255,255,255,.35)'}},(firstName.trim()||'Dr').slice(0,1).toUpperCase()),/*#__PURE__*/React.createElement("div",{style:{flex:1,minWidth:0,display:'flex',flexDirection:'column',gap:12}},/*#__PURE__*/React.createElement("div",{className:"fld",style:{marginBottom:0}},/*#__PURE__*/React.createElement("label",null,tr('First name')),/*#__PURE__*/React.createElement("input",{type:"text",value:firstName,autoFocus:true,maxLength:40,placeholder:"Laura",autoComplete:"given-name",onChange:e=>setFirstName(e.target.value)})),/*#__PURE__*/React.createElement("div",{className:"fld",style:{marginBottom:0}},/*#__PURE__*/React.createElement("label",null,tr('Last name')," ",/*#__PURE__*/React.createElement("span",{style:{color:'var(--muted-2)',fontWeight:600}},"(",tr('optional'),")")),/*#__PURE__*/React.createElement("input",{type:"text",value:lastName,maxLength:40,placeholder:"Mart\xEDnez",autoComplete:"family-name",onChange:e=>setLastName(e.target.value)})))),/*#__PURE__*/React.createElement("div",{className:"eyebrow",style:{margin:'18px 0 9px'}},tr('Professional title')," ",/*#__PURE__*/React.createElement("span",{style:{textTransform:'none',letterSpacing:0,color:'var(--muted-2)',fontWeight:600}},"\xB7 ",tr('optional'))),/*#__PURE__*/React.createElement("div",{role:"radiogroup","aria-label":tr('Professional title'),style:{display:'flex',gap:8}},[['none',tr('No title')],['doctor',tr('Doctor')]].map(([v,lbl])=>{const on=docTitle===v;return/*#__PURE__*/React.createElement("button",{key:v,role:"radio","aria-checked":on,onClick:()=>setDocTitle(v),style:{flex:1,minHeight:44,borderRadius:13,border:'none',cursor:'pointer',fontFamily:'inherit',fontSize:13.5,fontWeight:700,display:'inline-flex',alignItems:'center',justifyContent:'center',gap:7,color:on?'var(--green-700)':'var(--ink-soft)',background:on?'linear-gradient(180deg,#eaf7e1,#dff0d2)':'#fff',boxShadow:on?'inset 0 0 0 1.5px rgba(86,184,63,.45), 0 5px 12px -7px rgba(58,140,45,.4)':'inset 0 0 0 1.5px rgba(120,150,115,.2)',transition:'all .15s ease'}},on?Ic.check({width:14,height:14}):null,lbl);})),docTitle==='doctor'&&/*#__PURE__*/React.createElement("div",{style:{marginTop:13}},/*#__PURE__*/React.createElement("div",{className:"eyebrow",style:{marginBottom:9}},tr('How should the title read?')),/*#__PURE__*/React.createElement("div",{role:"radiogroup","aria-label":tr('How should the title read?'),style:{display:'flex',flexWrap:'wrap',gap:8}},[['m',tr('Masculine')],['f',tr('Feminine')],['x',tr('Prefer not to say')]].map(([v,lbl])=>{const on=gender===v;return/*#__PURE__*/React.createElement("button",{key:v,role:"radio","aria-checked":on,onClick:()=>setGender(v),className:'tchip'+(on?' on':''),style:{cursor:'pointer',border:'none',fontFamily:'inherit',fontSize:12,minHeight:38}},on?Ic.check({width:12,height:12}):null,lbl);}))),/*#__PURE__*/React.createElement("div",{"aria-live":"polite",style:{marginTop:16,padding:'13px 15px',borderRadius:14,background:'rgba(86,184,63,.08)',boxShadow:'inset 0 0 0 1.5px rgba(86,184,63,.18)'}},/*#__PURE__*/React.createElement("div",{className:"eyebrow",style:{marginBottom:4}},tr('Preview')),/*#__PURE__*/React.createElement("div",{style:{fontSize:19,fontWeight:800,color:'var(--ink)',letterSpacing:'-.01em',minHeight:24}},previewName||tr('Your name')),/*#__PURE__*/React.createElement("div",{className:"muted",style:{fontSize:11,fontWeight:600,marginTop:2}},tr('How your name appears in the community'))),/*#__PURE__*/React.createElement("div",{className:"eyebrow",style:{margin:'18px 0 10px'}},tr('Choose a colour')),/*#__PURE__*/React.createElement("div",{style:{display:'flex',flexWrap:'wrap',gap:11}},CF_AVATAR_COLORS.map((c,ci)=>/*#__PURE__*/React.createElement("button",{key:c,onClick:()=>setColor(c),"aria-label":trf('Colour {n} of {total}',{n:ci+1,total:CF_AVATAR_COLORS.length}),style:{width:38,height:38,borderRadius:'50%',border:'none',cursor:'pointer',background:c,boxShadow:color===c?'0 0 0 3px #fff, 0 0 0 6px '+c:'inset 0 -3px 6px rgba(0,0,0,.18)',transition:'box-shadow .15s ease'}}))))),step===2&&/*#__PURE__*/React.createElement("div",null,/*#__PURE__*/React.createElement("div",{className:"h-screen",style:{fontSize:22}},tr('Your practice')),/*#__PURE__*/React.createElement("div",{className:"muted",style:{fontSize:13,fontWeight:600,margin:'4px 0 18px'}},tr('What you do and what you charge.')),/*#__PURE__*/React.createElement("div",{className:"card-solid",style:{padding:'18px 17px',display:'flex',flexDirection:'column',gap:18}},/*#__PURE__*/React.createElement("div",null,/*#__PURE__*/React.createElement("div",{className:"eyebrow",style:{marginBottom:10}},tr('Specialty')),/*#__PURE__*/React.createElement("div",{style:{display:'flex',flexWrap:'wrap',gap:8}},DOB_SPECS.map(sp=>/*#__PURE__*/React.createElement("button",{key:sp,onClick:()=>{setOtherSpec(false);setSpec(sp);},className:'tchip'+(!otherSpec&&spec===sp?' on':''),style:{cursor:'pointer',border:'none',fontFamily:'inherit',fontSize:12}},!otherSpec&&spec===sp?Ic.check({width:12,height:12}):null,tr(sp))),/*#__PURE__*/React.createElement("button",{key:"__other",onClick:()=>setOtherSpec(true),className:'tchip'+(otherSpec?' on':''),style:{cursor:'pointer',border:'none',fontFamily:'inherit',fontSize:12}},otherSpec?Ic.check({width:12,height:12}):null,tr('Other'))),otherSpec&&/*#__PURE__*/React.createElement("div",{className:"fld",style:{marginTop:12,marginBottom:0}},/*#__PURE__*/React.createElement("input",{autoFocus:true,value:customSpec,onChange:e=>setCustomSpec(e.target.value),placeholder:tr('Type your specialty'),style:{width:'100%',border:'none',outline:'none',fontFamily:'inherit',fontSize:15,fontWeight:600,color:'var(--ink)',background:'#fff',borderRadius:15,padding:'13px 15px',boxShadow:'inset 0 2px 5px rgba(60,80,55,.12),inset 0 0 0 1px rgba(120,150,115,.14)'}}))),/*#__PURE__*/React.createElement("div",{className:"fld",style:{marginBottom:0}},/*#__PURE__*/React.createElement("label",null,tr('Country')),/*#__PURE__*/React.createElement("select",{value:country,onChange:e=>setCountry(e.target.value),style:{width:'100%',border:'none',outline:'none',fontFamily:'inherit',fontSize:15,fontWeight:600,color:'var(--ink)',background:'#fff',borderRadius:15,padding:'13px 15px',boxShadow:'inset 0 2px 5px rgba(60,80,55,.12),inset 0 0 0 1px rgba(120,150,115,.14)'}},DOB_COUNTRIES.map(c=>/*#__PURE__*/React.createElement("option",{key:c,value:c},tr(c))))),/*#__PURE__*/React.createElement("div",null,/*#__PURE__*/React.createElement("div",{className:"eyebrow",style:{marginBottom:10}},tr('Your fee · 30-min call')),/*#__PURE__*/React.createElement("div",{style:{display:'flex',alignItems:'center',gap:12}},/*#__PURE__*/React.createElement("button",{className:"btn3d soft round",onClick:()=>setFee(f=>Math.max(20,Number(f)-5)),style:{width:48,height:48,flex:'none',fontSize:22,fontWeight:800}},"\u2212"),/*#__PURE__*/React.createElement("div",{style:{flex:1,textAlign:'center',fontSize:30,fontWeight:800,color:'var(--ink)'}},"$",fee),/*#__PURE__*/React.createElement("button",{className:"btn3d soft round",onClick:()=>setFee(f=>Number(f)+5),style:{width:48,height:48,flex:'none',fontSize:22,fontWeight:800}},"+")),/*#__PURE__*/React.createElement("div",{className:"muted",style:{fontSize:11.5,fontWeight:600,lineHeight:1.45,marginTop:10}},trf('Patients pay {total}: your {fee} fee + a {plat} platform fee. You keep your full fee.',{total:'$'+(Number(fee)+20),fee:'$'+fee,plat:'$20'})))),/*#__PURE__*/React.createElement("div",{style:{display:'flex',alignItems:'flex-start',gap:10,marginTop:14,padding:'13px 15px',borderRadius:16,background:'rgba(86,184,63,.08)',boxShadow:'inset 0 0 0 1.5px rgba(86,184,63,.2)'}},/*#__PURE__*/React.createElement("span",{style:{width:34,height:34,borderRadius:11,flex:'none',display:'flex',alignItems:'center',justifyContent:'center',color:'#fff',background:'radial-gradient(120% 120% at 30% 25%,#7bd853,#3f8a3f)'}},Ic.heart({width:17,height:17})),/*#__PURE__*/React.createElement("div",{style:{flex:1,minWidth:0}},/*#__PURE__*/React.createElement("div",{style:{fontSize:13.5,fontWeight:800,color:'var(--green-700)'}},tr('Every call gives back')," \uD83C\uDF3F"),/*#__PURE__*/React.createElement("div",{className:"muted",style:{fontSize:11.5,fontWeight:600,marginTop:2,lineHeight:1.45}},tr("Chronic Friends donates part of every call fee to research centres and hospitals fighting Crohn's disease and ulcerative colitis."))))),step===3&&/*#__PURE__*/React.createElement("div",null,/*#__PURE__*/React.createElement("div",{className:"h-screen",style:{fontSize:22}},tr('Verify your credentials')),/*#__PURE__*/React.createElement("div",{className:"muted",style:{fontSize:13,fontWeight:600,margin:'4px 0 16px'}},tr('Only verified doctors can receive calls and payments.')),/*#__PURE__*/React.createElement("div",{className:"card-solid",style:{padding:'18px 17px'}},/*#__PURE__*/React.createElement("div",{className:"fld"},/*#__PURE__*/React.createElement("label",null,tr('Medical license / credentials')),/*#__PURE__*/React.createElement("label",{style:{display:'block',cursor:'pointer'}},/*#__PURE__*/React.createElement("input",{type:"file",accept:"image/*,.pdf",style:{display:'none'},onChange:e=>{const f=e.target.files&&e.target.files[0];if(f)setCredName(f.name);}}),/*#__PURE__*/React.createElement("div",{style:{border:'1.5px dashed '+(credName?'var(--green-500)':'rgba(120,140,115,.4)'),borderRadius:16,background:credName?'rgba(86,184,63,.08)':'#f6f8f2',padding:'20px 16px',textAlign:'center',transition:'all .15s'}},/*#__PURE__*/React.createElement("span",{style:{display:'inline-flex',width:42,height:42,borderRadius:12,alignItems:'center',justifyContent:'center',color:'#fff',marginBottom:8,background:credName?'radial-gradient(120% 120% at 30% 25%,#7bd853,#3f8a3f)':'#b6c6b0'}},credName?Ic.check({width:22,height:22}):Ic.download({width:22,height:22,style:{transform:'rotate(180deg)'}})),/*#__PURE__*/React.createElement("div",{style:{fontSize:13.5,fontWeight:800,color:credName?'var(--green-700)':'var(--ink-soft)',wordBreak:'break-word'}},credName||tr('Upload your medical license')),/*#__PURE__*/React.createElement("div",{className:"muted",style:{fontSize:11.5,fontWeight:600,marginTop:2}},credName?tr('Tap to replace'):tr('PDF or photo · diploma or registration card'))))),/*#__PURE__*/React.createElement("div",{className:"fld",style:{marginBottom:0}},/*#__PURE__*/React.createElement("label",null,tr('Registration (colegiado) number')),/*#__PURE__*/React.createElement("input",{type:"text",value:license,placeholder:window.CFDocVerify&&CFDocVerify.example(country)||'ES-28-2846617',onChange:e=>setLicense(e.target.value)}),license.trim().length>0&&!licFmtOk&&/*#__PURE__*/React.createElement("div",{style:{fontSize:11.5,fontWeight:700,color:'#b9722c',marginTop:6,lineHeight:1.4}},tr("That number doesn't match the register format. Check your medical registration number.")))),/*#__PURE__*/React.createElement("div",{style:{display:'flex',alignItems:'flex-start',gap:8,marginTop:12,padding:'10px 13px',borderRadius:12,border:'1.5px dashed rgba(120,140,115,.4)',background:'#f6f8f2'}},/*#__PURE__*/React.createElement("span",{style:{flex:'none',display:'flex',marginTop:1,color:'var(--green-600)'}},Ic.spark({width:13,height:13})),/*#__PURE__*/React.createElement("span",{style:{fontSize:11,fontWeight:600,color:'var(--muted)',lineHeight:1.45}},trf('Prototype — a registered number you can use is {ex}. Any other well-formed number goes to manual review.',{ex:window.CFDocVerify&&CFDocVerify.example(country)||''}))),/*#__PURE__*/React.createElement("div",{style:{display:'flex',alignItems:'center',justifyContent:'center',gap:7,marginTop:12,fontSize:11.5,fontWeight:600,color:'var(--muted-2)'}},Ic.shield({width:13,height:13})," ",tr('Identity- and license-verified by Chronic Friends.'))),step===4&&/*#__PURE__*/React.createElement("div",null,/*#__PURE__*/React.createElement("div",{className:"h-screen",style:{fontSize:22}},tr('Your availability')),/*#__PURE__*/React.createElement("div",{className:"muted",style:{fontSize:13,fontWeight:600,margin:'4px 0 16px'}},tr('When can patients book you?')),/*#__PURE__*/React.createElement("div",{className:"card-solid",style:{padding:'18px 17px',display:'flex',flexDirection:'column',gap:18}},/*#__PURE__*/React.createElement("div",null,/*#__PURE__*/React.createElement("div",{className:"eyebrow",style:{marginBottom:10}},tr('Working days')),/*#__PURE__*/React.createElement("div",{style:{display:'flex',gap:7,flexWrap:'wrap'}},DOB_DAYS.map(([lbl,n])=>/*#__PURE__*/React.createElement("button",{key:n,onClick:()=>toggleDay(n),style:{width:42,height:42,borderRadius:12,flex:'none',border:'none',cursor:'pointer',fontFamily:'inherit',fontSize:12.5,fontWeight:800,background:days.includes(n)?'linear-gradient(180deg,#7bd853,#54b035)':'#eef2ea',color:days.includes(n)?'#fff':'var(--muted-2)',boxShadow:days.includes(n)?'0 4px 10px -4px rgba(58,140,45,.5)':'inset 0 0 0 1.5px rgba(120,150,115,.2)',transition:'all .15s'}},tr(lbl))))),/*#__PURE__*/React.createElement("div",null,/*#__PURE__*/React.createElement("div",{className:"eyebrow",style:{marginBottom:10}},tr('Time slots offered')),/*#__PURE__*/React.createElement("div",{style:{display:'flex',flexWrap:'wrap',gap:8}},DOB_SLOTS.map(sl=>/*#__PURE__*/React.createElement("button",{key:sl,onClick:()=>toggleSlot(sl),className:'tchip'+(slots.includes(sl)?' on':''),style:{cursor:'pointer',border:'none',fontFamily:'inherit',fontSize:12}},slots.includes(sl)?Ic.check({width:12,height:12}):null,dob12h(sl))))))),step===5&&/*#__PURE__*/React.createElement("div",null,/*#__PURE__*/React.createElement("div",{className:"h-screen",style:{fontSize:22}},tr('Where should we pay you?')),/*#__PURE__*/React.createElement("div",{className:"muted",style:{fontSize:13,fontWeight:600,margin:'4px 0 16px'}},tr('Earnings are paid out here every Friday. You can add this later.')),/*#__PURE__*/React.createElement("div",{className:"card-solid",style:{padding:'18px 17px',display:'flex',flexDirection:'column',gap:14}},/*#__PURE__*/React.createElement("div",{className:"fld",style:{marginBottom:0}},/*#__PURE__*/React.createElement("label",null,tr('Account holder')),/*#__PURE__*/React.createElement("input",{type:"text",value:holder,placeholder:fullName||tr('Full name'),onChange:e=>setHolder(e.target.value)})),/*#__PURE__*/React.createElement("div",{className:"fld",style:{marginBottom:0}},/*#__PURE__*/React.createElement("label",null,tr('Bank')),/*#__PURE__*/React.createElement("input",{type:"text",value:bank,onChange:e=>setBank(e.target.value)})),/*#__PURE__*/React.createElement("div",{className:"fld",style:{marginBottom:0}},/*#__PURE__*/React.createElement("label",null,tr('IBAN / account number')),/*#__PURE__*/React.createElement("input",{type:"text",value:iban,placeholder:"ES00 0000 0000 0000 0000",onChange:e=>setIban(e.target.value)}))),/*#__PURE__*/React.createElement("div",{style:{display:'flex',alignItems:'flex-start',gap:9,marginTop:14,padding:'12px 14px',borderRadius:14,background:'#f6f8f2',fontSize:11.5,fontWeight:600,color:'var(--muted)',lineHeight:1.5}},/*#__PURE__*/React.createElement("span",{style:{flex:'none',color:'var(--green-600)',marginTop:1}},Ic.lock({width:15,height:15})),tr('No subscription and no joining fee — Chronic Friends only earns a platform fee when you get paid.')))),/*#__PURE__*/React.createElement("div",{style:{padding:'12px 20px 26px',display:'flex',flexDirection:'column',gap:9}},/*#__PURE__*/React.createElement("button",{className:"btn3d pill",onClick:next,disabled:!canNext,style:{width:'100%',padding:'15px',fontSize:15.5,fontWeight:700,gap:9,opacity:canNext?1:.55}},step===5?/*#__PURE__*/React.createElement(React.Fragment,null,Ic.shield({width:18,height:18})," ",tr('Submit for verification')):/*#__PURE__*/React.createElement(React.Fragment,null,tr('Continue')," ",Ic.arrowR({width:18,height:18}))),step===5&&/*#__PURE__*/React.createElement("button",{onClick:startVerification,style:{background:'none',border:'none',cursor:'pointer',fontFamily:'inherit',fontSize:12.5,fontWeight:700,color:'var(--muted-2)'}},tr('Add payout details later'))));}Object.assign(window,{DoctorOnboardingFlow});
})();
}catch(e){cfFallo(e)}
