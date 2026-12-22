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
