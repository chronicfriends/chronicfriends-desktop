try{
(function(){/* MED2: dia y mes SIEMPRE en la hora local del paciente, nunca en UTC.
   Cargado como PRIMER script de build/ para que todos los modulos lo vean.
   Mismo formato que antes (YYYY-MM-DD) - las claves ya guardadas siguen valiendo. */function cfDayKey(x){const d=x==null?new Date():x instanceof Date?x:new Date(x);if(isNaN(d.getTime()))return'';const p=n=>String(n).padStart(2,'0');return d.getFullYear()+'-'+p(d.getMonth()+1)+'-'+p(d.getDate());}function cfMonthKey(x){return cfDayKey(x).slice(0,7);}window.cfDayKey=cfDayKey;window.cfMonthKey=cfMonthKey;
})();
}catch(e){cfFallo(e)}
try{
/* local-avatars.js — avatares generados EN EL DISPOSITIVO (sin red).
 *
 * Sustituye el CDN de terceros i.pravatar.cc (que filtraba nombre visible + IP)
 * por un avatar SVG determinista (iniciales + color por hash del seed),
 * devuelto como data: URI. Así la app queda 100% autocontenida y la
 * "Seguridad de los datos" de Google Play puede declarar "no se recopilan datos".
 *
 * API: window.cfPfp(pathq)
 *   pathq = el path+query original de pravatar, p.ej. "240?u=crohnfriends-maria"
 *           o "120?u=" (+seed concatenado). Se parsea el tamaño y el seed.
 *   -> devuelve "data:image/svg+xml,<svg iniciales>".
 *
 * Coherente con el sistema de avatares locales existente (UserAvatar/initials)
 * que ya usan las cuentas reales.
 */
(function () {
  if (window.cfPfp) return;

  // Paleta bosque, en línea con la marca (#33492f / verdes).
  var PAL = ['#3f8a3f', '#2e5a35', '#4a7c59', '#5b8c5a', '#6b9b7a', '#7a9e6e',
             '#8aab6a', '#c4863f', '#b5654a', '#7d6b9e', '#5a8fa8', '#9a7b4f'];

  function hash(s) {
    var h = 2166136261; s = String(s || '');
    for (var i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
    return h >>> 0;
  }

  function initials(seed) {
    var n = String(seed || '')
      .replace(/^crohnfriends-/i, '')
      .replace(/^(best|cf|dr)-/i, '')
      .replace(/[_\-]+/g, ' ')
      .replace(/[^0-9A-Za-zÀ-ÿ ]/g, ' ')
      .trim();
    if (!n) return '·';
    var parts = n.split(/\s+/);
    var a = parts[0] ? parts[0].charAt(0) : '';
    var b = parts.length > 1 ? parts[parts.length - 1].charAt(0) : '';
    var out = (a + b).toUpperCase();
    return out || n.charAt(0).toUpperCase();
  }

  window.cfPfp = function (pathq) {
    pathq = String(pathq || '');
    var size = parseInt(pathq, 10);
    if (!size || size < 16) size = 96;
    if (size > 512) size = 512;
    var qi = pathq.indexOf('u=');
    var seed = qi >= 0 ? pathq.slice(qi + 2) : pathq;
    var ini = initials(seed);
    var bg = PAL[hash(seed) % PAL.length];
    var fs = Math.round(size * 0.42);
    var r = Math.round(size * 0.5); // círculo
    var svg =
      '<svg xmlns="http://www.w3.org/2000/svg" width="' + size + '" height="' + size +
      '" viewBox="0 0 ' + size + ' ' + size + '">' +
      '<rect width="' + size + '" height="' + size + '" rx="' + r + '" ry="' + r + '" fill="' + bg + '"/>' +
      '<text x="50%" y="50%" dy=".35em" text-anchor="middle" ' +
      'font-family="Poppins,Montserrat,Arial,sans-serif" font-size="' + fs +
      '" font-weight="700" fill="#ffffff">' + ini + '</text></svg>';
    return 'data:image/svg+xml,' + encodeURIComponent(svg);
  };
})();

}catch(e){cfFallo(e)}
try{
/* cf-post-tr.js — TRAD1 (29 sep 2026): window.CFPostTr, la capa que pide el desplegable
   «Translate ▾» de Claude Design (design/postcard.jsx, CICLO 1.0.7f/g).

   Traduce con el traductor del PROPIO móvil (Apple en iPhone con iOS 18+, Google ML Kit
   en Android) a través de native/App.js: mensaje 'tr:translate' → evento del DOM
   'cf-tr-native-result' (native/vendor/trbridge.js). El texto de un post NUNCA sale del
   teléfono.

   🔴 Solo existe dentro de la app que sabe traducir: window.CFTranslateNative.available,
   que pone native/App.js antes de cargar la página (desde la 1.0.8). En el navegador, en
   la 1.0.7 y en un iPhone con iOS 17 → window.CFPostTr NO se define → Claude Design no
   pinta ni el desplegable ni su entrada del manual. Nunca un botón que solo puede fallar.
   (Si el anuncio del nativo llegara tarde, se vuelve a mirar al cargar la página.)

   Contrato (postcard.jsx, ptRead/usePostTr):
     get(post, lang) → {status:'ready', title, body, from} | {status:'pending'}
                     | {status:'same'} | {status:'unavailable'}
     onChange(fn)    → devuelve la función para darse de baja
   · get() se llama en CADA pintado: pide la traducción UNA sola vez y contesta 'pending'
     hasta que llega; nunca dos peticiones iguales a la vez.
   · La clave lleva el texto (título + cuerpo): si el post se edita, se traduce de nuevo.
   · 'unavailable' se reintenta pasados 30 s (p. ej., sin red para bajarse el idioma).
   · Sin respuesta del móvil en 150 s → 'unavailable' (nunca «Translating…» eterno).
   · Solo en memoria (300 entradas como mucho): no se guarda ni se sube nada. */
(function () {
  'use strict';

  var LANGS = ['en', 'es', 'ca', 'fr', 'de', 'it', 'pt', 'zh', 'ja', 'ko', 'hi', 'id', 'tr', 'ru', 'vi', 'ar'];
  var MAX = 300;            /* entradas en memoria */
  var RETRY_MS = 30000;     /* un 'unavailable' se vuelve a intentar pasado esto */
  var WAIT_MS = 150000;     /* sin respuesta del móvil en este tiempo → 'unavailable' */

  function now() { return Date.now(); }

  function puedo() {
    var nat = window.CFTranslateNative;
    var rn = window.ReactNativeWebView;
    return !!(nat && nat.available === true && rn && typeof rn.postMessage === 'function');
  }

  function montar() {
    if (window.CFPostTr || !puedo()) return;

    var cache = {};       /* clave → resultado */
    var orden = [];       /* orden de llegada, para el tope de memoria */
    var enVuelo = {};     /* clave → id de la petición que está esperando */
    var porId = {};       /* id → clave */
    var subs = [];
    var seq = 0;

    function huella(s) {
      var h = 5381;
      for (var i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0;
      return (h >>> 0).toString(36) + ':' + s.length;
    }
    function clave(post, lang) {
      return String(post._cid) + '|' + lang + '|' + huella(String(post.title || '') + '\u0001' + String(post.body || ''));
    }
    function avisar() {
      var l = subs.slice();
      for (var i = 0; i < l.length; i++) { try { l[i](); } catch (e) {} }
    }
    function guardar(k, v) {
      if (!Object.prototype.hasOwnProperty.call(cache, k)) {
        orden.push(k);
        if (orden.length > MAX) delete cache[orden.shift()];
      }
      cache[k] = v;
    }
    /* cierra la petición `id` con lo que haya llegado (null = nada) → true si seguía abierta */
    function cerrar(id, d) {
      var k = porId[id];
      if (!k) return false;
      delete porId[id];
      if (enVuelo[k] === id) delete enVuelo[k];
      if (d && d.status === 'ready' && d.texts && d.texts.length === 2
          && typeof d.texts[0] === 'string' && typeof d.texts[1] === 'string') {
        guardar(k, { status: 'ready', title: d.texts[0], body: d.texts[1], from: LANGS.indexOf(d.from) >= 0 ? d.from : undefined });
      } else if (d && d.status === 'same') {
        guardar(k, { status: 'same' });
      } else {
        guardar(k, { status: 'unavailable', at: now() });
      }
      return true;
    }
    function pedir(k, post, lang) {
      var id = 'tr' + (++seq) + '-' + now().toString(36);
      enVuelo[k] = id;
      porId[id] = k;
      try {
        window.ReactNativeWebView.postMessage(JSON.stringify({
          t: 'tr:translate', id: id, to: lang,
          texts: [String(post.title || ''), String(post.body || '')],
        }));
      } catch (e) {
        cerrar(id, null);
        setTimeout(avisar, 0);
        return;
      }
      setTimeout(function () { if (cerrar(id, null)) avisar(); }, WAIT_MS);
    }

    window.addEventListener('cf-tr-native-result', function (ev) {
      var d = ev && ev.detail;
      if (!d || typeof d.id !== 'string') return;
      if (cerrar(d.id, d)) avisar();
    });

    window.CFPostTr = {
      get: function (post, lang) {
        if (!post || !post._cid || LANGS.indexOf(lang) < 0) return { status: 'unavailable' };
        var k = clave(post, lang);
        var c = cache[k];
        if (c && !(c.status === 'unavailable' && now() - c.at > RETRY_MS)) {
          return c.status === 'ready'
            ? { status: 'ready', title: c.title, body: c.body, from: c.from }
            : { status: c.status };
        }
        if (!enVuelo[k]) pedir(k, post, lang);
        return { status: 'pending' };
      },
      onChange: function (fn) {
        if (typeof fn !== 'function') return function () {};
        subs.push(fn);
        return function () { subs = subs.filter(function (f) { return f !== fn; }); };
      },
    };
  }

  montar();
  /* por si el anuncio del nativo llega después de este script (WebView de Android sin
     «document start»): se vuelve a mirar al terminar de cargar. Sin anuncio, no hace nada. */
  if (!window.CFPostTr && typeof window.addEventListener === 'function') {
    window.addEventListener('DOMContentLoaded', montar);
    window.addEventListener('load', montar);
    /* BOOT2 (22 oct 2026): la repesca del nativo (native/App.js, BOOT2_REPESCA) avisa con este
       evento cuando las marcas llegan DESPUÉS de cargar. montar() no hace nada si ya está montado. */
    window.addEventListener('cf-native-ready', montar);
  }
})();

}catch(e){cfFallo(e)}
try{
(function(){// @ds-adherence-ignore -- omelette starter scaffold (raw elements/hex/px by design)
/* BEGIN USAGE */// tweaks-panel.jsx
// Reusable Tweaks shell + form-control helpers.
// Exports (to window): useTweaks, TweaksPanel, TweakSection, TweakRow, TweakSlider,
//   TweakToggle, TweakRadio, TweakSelect, TweakText, TweakNumber, TweakColor, TweakButton.
//
// Owns the host protocol (listens for __activate_edit_mode / __deactivate_edit_mode,
// posts __edit_mode_available / __edit_mode_set_keys / __edit_mode_dismissed) so
// individual prototypes don't re-roll it. Ships a consistent set of controls so you
// don't hand-draw <input type="range">, segmented radios, steppers, etc.
//
// Usage (in an HTML file that loads React + Babel):
//
//   const TWEAK_DEFAULTS = /*EDITMODE-BEGIN*/{
//     "primaryColor": "#D97757",
//     "palette": ["#D97757", "#29261b", "#f6f4ef"],
//     "fontSize": 16,
//     "density": "regular",
//     "dark": false
//   }/*EDITMODE-END*/;
//
//   function App() {
//     const [t, setTweak] = useTweaks(TWEAK_DEFAULTS);
//     return (
//       <div style={{ fontSize: t.fontSize, color: t.primaryColor }}>
//         Hello
//         <TweaksPanel>
//           <TweakSection label="Typography" />
//           <TweakSlider label="Font size" value={t.fontSize} min={10} max={32} unit="px"
//                        onChange={(v) => setTweak('fontSize', v)} />
//           <TweakRadio  label="Density" value={t.density}
//                        options={['compact', 'regular', 'comfy']}
//                        onChange={(v) => setTweak('density', v)} />
//           <TweakSection label="Theme" />
//           <TweakColor  label="Primary" value={t.primaryColor}
//                        options={['#D97757', '#2A6FDB', '#1F8A5B', '#7A5AE0']}
//                        onChange={(v) => setTweak('primaryColor', v)} />
//           <TweakColor  label="Palette" value={t.palette}
//                        options={[['#D97757', '#29261b', '#f6f4ef'],
//                                  ['#475569', '#0f172a', '#f1f5f9']]}
//                        onChange={(v) => setTweak('palette', v)} />
//           <TweakToggle label="Dark mode" value={t.dark}
//                        onChange={(v) => setTweak('dark', v)} />
//         </TweaksPanel>
//       </div>
//     );
//   }
//
// TweakRadio is the segmented control for 2–3 short options (auto-falls-back to
// TweakSelect past ~16/~10 chars per label); reach for TweakSelect directly when
// options are many or long. For color tweaks always curate 3-4 options rather than
// a free picker; an option can also be a whole 2–5 color palette (the stored value
// is the array). The Tweak* controls are a floor, not a ceiling — build custom
// controls inside the panel if a tweak calls for UI they don't cover.
/* END USAGE */// ─────────────────────────────────────────────────────────────────────────────
const __TWEAKS_STYLE=`
  .twk-panel{position:fixed;right:16px;bottom:16px;z-index:2147483646;width:280px;
    max-height:calc(100vh - 32px);display:flex;flex-direction:column;
    transform:scale(var(--dc-inv-zoom,1));transform-origin:bottom right;
    background:rgba(250,249,247,.78);color:#29261b;
    -webkit-backdrop-filter:blur(24px) saturate(160%);backdrop-filter:blur(24px) saturate(160%);
    border:.5px solid rgba(255,255,255,.6);border-radius:14px;
    box-shadow:0 1px 0 rgba(255,255,255,.5) inset,0 12px 40px rgba(0,0,0,.18);
    font:11.5px/1.4 ui-sans-serif,system-ui,-apple-system,sans-serif;overflow:hidden}
  .twk-hd{display:flex;align-items:center;justify-content:space-between;
    padding:10px 8px 10px 14px;cursor:move;user-select:none}
  .twk-hd b{font-size:12px;font-weight:600;letter-spacing:.01em}
  .twk-x{appearance:none;border:0;background:transparent;color:rgba(41,38,27,.55);
    width:22px;height:22px;border-radius:6px;cursor:default;font-size:13px;line-height:1}
  .twk-x:hover{background:rgba(0,0,0,.06);color:#29261b}
  .twk-body{padding:2px 14px 14px;display:flex;flex-direction:column;gap:10px;
    overflow-y:auto;overflow-x:hidden;min-height:0;
    scrollbar-width:thin;scrollbar-color:rgba(0,0,0,.15) transparent}
  .twk-body::-webkit-scrollbar{width:8px}
  .twk-body::-webkit-scrollbar-track{background:transparent;margin:2px}
  .twk-body::-webkit-scrollbar-thumb{background:rgba(0,0,0,.15);border-radius:4px;
    border:2px solid transparent;background-clip:content-box}
  .twk-body::-webkit-scrollbar-thumb:hover{background:rgba(0,0,0,.25);
    border:2px solid transparent;background-clip:content-box}
  .twk-row{display:flex;flex-direction:column;gap:5px}
  .twk-row-h{flex-direction:row;align-items:center;justify-content:space-between;gap:10px}
  .twk-lbl{display:flex;justify-content:space-between;align-items:baseline;
    color:rgba(41,38,27,.72)}
  .twk-lbl>span:first-child{font-weight:500}
  .twk-val{color:rgba(41,38,27,.5);font-variant-numeric:tabular-nums}

  .twk-sect{font-size:10px;font-weight:600;letter-spacing:.06em;text-transform:uppercase;
    color:rgba(41,38,27,.45);padding:10px 0 0}
  .twk-sect:first-child{padding-top:0}

  .twk-field{appearance:none;box-sizing:border-box;width:100%;min-width:0;height:26px;padding:0 8px;
    border:.5px solid rgba(0,0,0,.1);border-radius:7px;
    background:rgba(255,255,255,.6);color:inherit;font:inherit;outline:none}
  .twk-field:focus{border-color:rgba(0,0,0,.25);background:rgba(255,255,255,.85)}
  select.twk-field{padding-right:22px;
    background-image:url("data:image/svg+xml;utf8,<svg xmlns='http://www.w3.org/2000/svg' width='10' height='6' viewBox='0 0 10 6'><path fill='rgba(0,0,0,.5)' d='M0 0h10L5 6z'/></svg>");
    background-repeat:no-repeat;background-position:right 8px center}

  .twk-slider{appearance:none;-webkit-appearance:none;width:100%;height:4px;margin:6px 0;
    border-radius:999px;background:rgba(0,0,0,.12);outline:none}
  .twk-slider::-webkit-slider-thumb{-webkit-appearance:none;appearance:none;
    width:14px;height:14px;border-radius:50%;background:#fff;
    border:.5px solid rgba(0,0,0,.12);box-shadow:0 1px 3px rgba(0,0,0,.2);cursor:default}
  .twk-slider::-moz-range-thumb{width:14px;height:14px;border-radius:50%;
    background:#fff;border:.5px solid rgba(0,0,0,.12);box-shadow:0 1px 3px rgba(0,0,0,.2);cursor:default}

  .twk-seg{position:relative;display:flex;padding:2px;border-radius:8px;
    background:rgba(0,0,0,.06);user-select:none}
  .twk-seg-thumb{position:absolute;top:2px;bottom:2px;border-radius:6px;
    background:rgba(255,255,255,.9);box-shadow:0 1px 2px rgba(0,0,0,.12);
    transition:left .15s cubic-bezier(.3,.7,.4,1),width .15s}
  .twk-seg.dragging .twk-seg-thumb{transition:none}
  .twk-seg button{appearance:none;position:relative;z-index:1;flex:1;border:0;
    background:transparent;color:inherit;font:inherit;font-weight:500;min-height:22px;
    border-radius:6px;cursor:default;padding:4px 6px;line-height:1.2;
    overflow-wrap:anywhere}

  .twk-toggle{position:relative;width:32px;height:18px;border:0;border-radius:999px;
    background:rgba(0,0,0,.15);transition:background .15s;cursor:default;padding:0}
  .twk-toggle[data-on="1"]{background:#34c759}
  .twk-toggle i{position:absolute;top:2px;left:2px;width:14px;height:14px;border-radius:50%;
    background:#fff;box-shadow:0 1px 2px rgba(0,0,0,.25);transition:transform .15s}
  .twk-toggle[data-on="1"] i{transform:translateX(14px)}

  .twk-num{display:flex;align-items:center;box-sizing:border-box;min-width:0;height:26px;padding:0 0 0 8px;
    border:.5px solid rgba(0,0,0,.1);border-radius:7px;background:rgba(255,255,255,.6)}
  .twk-num-lbl{font-weight:500;color:rgba(41,38,27,.6);cursor:ew-resize;
    user-select:none;padding-right:8px}
  .twk-num input{flex:1;min-width:0;height:100%;border:0;background:transparent;
    font:inherit;font-variant-numeric:tabular-nums;text-align:right;padding:0 8px 0 0;
    outline:none;color:inherit;-moz-appearance:textfield}
  .twk-num input::-webkit-inner-spin-button,.twk-num input::-webkit-outer-spin-button{
    -webkit-appearance:none;margin:0}
  .twk-num-unit{padding-right:8px;color:rgba(41,38,27,.45)}

  .twk-btn{appearance:none;height:26px;padding:0 12px;border:0;border-radius:7px;
    background:rgba(0,0,0,.78);color:#fff;font:inherit;font-weight:500;cursor:default}
  .twk-btn:hover{background:rgba(0,0,0,.88)}
  .twk-btn.secondary{background:rgba(0,0,0,.06);color:inherit}
  .twk-btn.secondary:hover{background:rgba(0,0,0,.1)}

  .twk-swatch{appearance:none;-webkit-appearance:none;width:56px;height:22px;
    border:.5px solid rgba(0,0,0,.1);border-radius:6px;padding:0;cursor:default;
    background:transparent;flex-shrink:0}
  .twk-swatch::-webkit-color-swatch-wrapper{padding:0}
  .twk-swatch::-webkit-color-swatch{border:0;border-radius:5.5px}
  .twk-swatch::-moz-color-swatch{border:0;border-radius:5.5px}

  .twk-chips{display:flex;gap:6px}
  .twk-chip{position:relative;appearance:none;flex:1;min-width:0;height:46px;
    padding:0;border:0;border-radius:6px;overflow:hidden;cursor:default;
    box-shadow:0 0 0 .5px rgba(0,0,0,.12),0 1px 2px rgba(0,0,0,.06);
    transition:transform .12s cubic-bezier(.3,.7,.4,1),box-shadow .12s}
  .twk-chip:hover{transform:translateY(-1px);
    box-shadow:0 0 0 .5px rgba(0,0,0,.18),0 4px 10px rgba(0,0,0,.12)}
  .twk-chip[data-on="1"]{box-shadow:0 0 0 1.5px rgba(0,0,0,.85),
    0 2px 6px rgba(0,0,0,.15)}
  .twk-chip>span{position:absolute;top:0;bottom:0;right:0;width:34%;
    display:flex;flex-direction:column;box-shadow:-1px 0 0 rgba(0,0,0,.1)}
  .twk-chip>span>i{flex:1;box-shadow:0 -1px 0 rgba(0,0,0,.1)}
  .twk-chip>span>i:first-child{box-shadow:none}
  .twk-chip svg{position:absolute;top:6px;left:6px;width:13px;height:13px;
    filter:drop-shadow(0 1px 1px rgba(0,0,0,.3))}
`;// ── useTweaks ───────────────────────────────────────────────────────────────
// Single source of truth for tweak values. setTweak persists via the host
// (__edit_mode_set_keys → host rewrites the EDITMODE block on disk).
function useTweaks(defaults){const[values,setValues]=React.useState(defaults);// Accepts either setTweak('key', value) or setTweak({ key: value, ... }) so a
// useState-style call doesn't write a "[object Object]" key into the persisted
// JSON block.
const setTweak=React.useCallback((keyOrEdits,val)=>{const edits=typeof keyOrEdits==='object'&&keyOrEdits!==null?keyOrEdits:{[keyOrEdits]:val};setValues(prev=>({...prev,...edits}));window.parent.postMessage({type:'__edit_mode_set_keys',edits},'*');// Same-window signal so in-page listeners (deck-stage rail thumbnails)
// can react — the parent message only reaches the host, not peers.
window.dispatchEvent(new CustomEvent('tweakchange',{detail:edits}));},[]);return[values,setTweak];}// ── TweaksPanel ─────────────────────────────────────────────────────────────
// Floating shell. Registers the protocol listener BEFORE announcing
// availability — if the announce ran first, the host's activate could land
// before our handler exists and the toolbar toggle would silently no-op.
// The close button posts __edit_mode_dismissed so the host's toolbar toggle
// flips off in lockstep; the host echoes __deactivate_edit_mode back which
// is what actually hides the panel.
function TweaksPanel({title='Tweaks',children}){const[open,setOpen]=React.useState(false);const dragRef=React.useRef(null);const offsetRef=React.useRef({x:16,y:16});const PAD=16;const clampToViewport=React.useCallback(()=>{const panel=dragRef.current;if(!panel)return;const w=panel.offsetWidth,h=panel.offsetHeight;const maxRight=Math.max(PAD,window.innerWidth-w-PAD);const maxBottom=Math.max(PAD,window.innerHeight-h-PAD);offsetRef.current={x:Math.min(maxRight,Math.max(PAD,offsetRef.current.x)),y:Math.min(maxBottom,Math.max(PAD,offsetRef.current.y))};panel.style.right=offsetRef.current.x+'px';panel.style.bottom=offsetRef.current.y+'px';},[]);React.useEffect(()=>{if(!open)return;clampToViewport();if(typeof ResizeObserver==='undefined'){window.addEventListener('resize',clampToViewport);return()=>window.removeEventListener('resize',clampToViewport);}const ro=new ResizeObserver(clampToViewport);ro.observe(document.documentElement);return()=>ro.disconnect();},[open,clampToViewport]);React.useEffect(()=>{const onMsg=e=>{const t=e?.data?.type;if(t==='__activate_edit_mode')setOpen(true);else if(t==='__deactivate_edit_mode')setOpen(false);};window.addEventListener('message',onMsg);window.parent.postMessage({type:'__edit_mode_available'},'*');return()=>window.removeEventListener('message',onMsg);},[]);const dismiss=()=>{setOpen(false);window.parent.postMessage({type:'__edit_mode_dismissed'},'*');};const onDragStart=e=>{const panel=dragRef.current;if(!panel)return;const r=panel.getBoundingClientRect();const sx=e.clientX,sy=e.clientY;const startRight=window.innerWidth-r.right;const startBottom=window.innerHeight-r.bottom;const move=ev=>{offsetRef.current={x:startRight-(ev.clientX-sx),y:startBottom-(ev.clientY-sy)};clampToViewport();};const up=()=>{window.removeEventListener('mousemove',move);window.removeEventListener('mouseup',up);};window.addEventListener('mousemove',move);window.addEventListener('mouseup',up);};if(!open)return null;return/*#__PURE__*/React.createElement(React.Fragment,null,/*#__PURE__*/React.createElement("style",null,__TWEAKS_STYLE),/*#__PURE__*/React.createElement("div",{ref:dragRef,className:"twk-panel","data-omelette-chrome":"",style:{right:offsetRef.current.x,bottom:offsetRef.current.y}},/*#__PURE__*/React.createElement("div",{className:"twk-hd",onMouseDown:onDragStart},/*#__PURE__*/React.createElement("b",null,title),/*#__PURE__*/React.createElement("button",{className:"twk-x","aria-label":"Close tweaks",onMouseDown:e=>e.stopPropagation(),onClick:dismiss},"\u2715")),/*#__PURE__*/React.createElement("div",{className:"twk-body"},children)));}// ── Layout helpers ──────────────────────────────────────────────────────────
function TweakSection({label,children}){return/*#__PURE__*/React.createElement(React.Fragment,null,/*#__PURE__*/React.createElement("div",{className:"twk-sect"},label),children);}function TweakRow({label,value,children,inline=false}){return/*#__PURE__*/React.createElement("div",{className:inline?'twk-row twk-row-h':'twk-row'},/*#__PURE__*/React.createElement("div",{className:"twk-lbl"},/*#__PURE__*/React.createElement("span",null,label),value!=null&&/*#__PURE__*/React.createElement("span",{className:"twk-val"},value)),children);}// ── Controls ────────────────────────────────────────────────────────────────
function TweakSlider({label,value,min=0,max=100,step=1,unit='',onChange}){return/*#__PURE__*/React.createElement(TweakRow,{label:label,value:`${value}${unit}`},/*#__PURE__*/React.createElement("input",{type:"range",className:"twk-slider",min:min,max:max,step:step,value:value,onChange:e=>onChange(Number(e.target.value))}));}function TweakToggle({label,value,onChange}){return/*#__PURE__*/React.createElement("div",{className:"twk-row twk-row-h"},/*#__PURE__*/React.createElement("div",{className:"twk-lbl"},/*#__PURE__*/React.createElement("span",null,label)),/*#__PURE__*/React.createElement("button",{type:"button",className:"twk-toggle","data-on":value?'1':'0',role:"switch","aria-checked":!!value,onClick:()=>onChange(!value)},/*#__PURE__*/React.createElement("i",null)));}function TweakRadio({label,value,options,onChange}){const trackRef=React.useRef(null);const[dragging,setDragging]=React.useState(false);// The active value is read by pointer-move handlers attached for the lifetime
// of a drag — ref it so a stale closure doesn't fire onChange for every move.
const valueRef=React.useRef(value);valueRef.current=value;// Segments wrap mid-word once per-segment width runs out. The track is
// ~248px (280 panel − 28 body pad − 4 seg pad), each button loses 12px
// to its own padding, and 11.5px system-ui averages ~6.3px/char — so 2
// options fit ~16 chars each, 3 fit ~10. Past that (or >3 options), fall
// back to a dropdown rather than wrap.
const labelLen=o=>String(typeof o==='object'?o.label:o).length;const maxLen=options.reduce((m,o)=>Math.max(m,labelLen(o)),0);const fitsAsSegments=maxLen<=({2:16,3:10}[options.length]??0);if(!fitsAsSegments){// <select> emits strings — map back to the original option value so the
// fallback stays type-preserving (numbers, booleans) like the segment path.
const resolve=s=>{const m=options.find(o=>String(typeof o==='object'?o.value:o)===s);return m===undefined?s:typeof m==='object'?m.value:m;};return/*#__PURE__*/React.createElement(TweakSelect,{label:label,value:value,options:options,onChange:s=>onChange(resolve(s))});}const opts=options.map(o=>typeof o==='object'?o:{value:o,label:o});const idx=Math.max(0,opts.findIndex(o=>o.value===value));const n=opts.length;const segAt=clientX=>{const r=trackRef.current.getBoundingClientRect();const inner=r.width-4;const i=Math.floor((clientX-r.left-2)/inner*n);return opts[Math.max(0,Math.min(n-1,i))].value;};const onPointerDown=e=>{setDragging(true);const v0=segAt(e.clientX);if(v0!==valueRef.current)onChange(v0);const move=ev=>{if(!trackRef.current)return;const v=segAt(ev.clientX);if(v!==valueRef.current)onChange(v);};const up=()=>{setDragging(false);window.removeEventListener('pointermove',move);window.removeEventListener('pointerup',up);};window.addEventListener('pointermove',move);window.addEventListener('pointerup',up);};return/*#__PURE__*/React.createElement(TweakRow,{label:label},/*#__PURE__*/React.createElement("div",{ref:trackRef,role:"radiogroup",onPointerDown:onPointerDown,className:dragging?'twk-seg dragging':'twk-seg'},/*#__PURE__*/React.createElement("div",{className:"twk-seg-thumb",style:{left:`calc(2px + ${idx} * (100% - 4px) / ${n})`,width:`calc((100% - 4px) / ${n})`}}),opts.map(o=>/*#__PURE__*/React.createElement("button",{key:o.value,type:"button",role:"radio","aria-checked":o.value===value},o.label))));}function TweakSelect({label,value,options,onChange}){return/*#__PURE__*/React.createElement(TweakRow,{label:label},/*#__PURE__*/React.createElement("select",{className:"twk-field",value:value,onChange:e=>onChange(e.target.value)},options.map(o=>{const v=typeof o==='object'?o.value:o;const l=typeof o==='object'?o.label:o;return/*#__PURE__*/React.createElement("option",{key:v,value:v},l);})));}function TweakText({label,value,placeholder,onChange}){return/*#__PURE__*/React.createElement(TweakRow,{label:label},/*#__PURE__*/React.createElement("input",{className:"twk-field",type:"text",value:value,placeholder:placeholder,onChange:e=>onChange(e.target.value)}));}function TweakNumber({label,value,min,max,step=1,unit='',onChange}){const clamp=n=>{if(min!=null&&n<min)return min;if(max!=null&&n>max)return max;return n;};const startRef=React.useRef({x:0,val:0});const onScrubStart=e=>{e.preventDefault();startRef.current={x:e.clientX,val:value};const decimals=(String(step).split('.')[1]||'').length;const move=ev=>{const dx=ev.clientX-startRef.current.x;const raw=startRef.current.val+dx*step;const snapped=Math.round(raw/step)*step;onChange(clamp(Number(snapped.toFixed(decimals))));};const up=()=>{window.removeEventListener('pointermove',move);window.removeEventListener('pointerup',up);};window.addEventListener('pointermove',move);window.addEventListener('pointerup',up);};return/*#__PURE__*/React.createElement("div",{className:"twk-num"},/*#__PURE__*/React.createElement("span",{className:"twk-num-lbl",onPointerDown:onScrubStart},label),/*#__PURE__*/React.createElement("input",{type:"number",value:value,min:min,max:max,step:step,onChange:e=>onChange(clamp(Number(e.target.value)))}),unit&&/*#__PURE__*/React.createElement("span",{className:"twk-num-unit"},unit));}// Relative-luminance contrast pick — checkmarks drawn over a swatch need to
// read on both #111 and #fafafa without per-option configuration. Hex input
// only (#rgb / #rrggbb); named or rgb()/hsl() colors fall through to "light".
function __twkIsLight(hex){const h=String(hex).replace('#','');const x=h.length===3?h.replace(/./g,c=>c+c):h.padEnd(6,'0');const n=parseInt(x.slice(0,6),16);if(Number.isNaN(n))return true;const r=n>>16&255,g=n>>8&255,b=n&255;return r*299+g*587+b*114>148000;}const __TwkCheck=({light})=>/*#__PURE__*/React.createElement("svg",{viewBox:"0 0 14 14","aria-hidden":"true"},/*#__PURE__*/React.createElement("path",{d:"M3 7.2 5.8 10 11 4.2",fill:"none",strokeWidth:"2.2",strokeLinecap:"round",strokeLinejoin:"round",stroke:light?'rgba(0,0,0,.78)':'#fff'}));// TweakColor — curated color/palette picker. Each option is either a single
// hex string or an array of 1-5 hex strings; the card adapts — a lone color
// renders solid, a palette renders colors[0] as the hero (left ~2/3) with the
// rest stacked in a sharp column on the right. onChange emits the
// option in the shape it was passed (string stays string, array stays array).
// Without options it falls back to the native color input for back-compat.
function TweakColor({label,value,options,onChange}){if(!options||!options.length){return/*#__PURE__*/React.createElement("div",{className:"twk-row twk-row-h"},/*#__PURE__*/React.createElement("div",{className:"twk-lbl"},/*#__PURE__*/React.createElement("span",null,label)),/*#__PURE__*/React.createElement("input",{type:"color",className:"twk-swatch",value:value,onChange:e=>onChange(e.target.value)}));}// Native <input type=color> emits lowercase hex per the HTML spec, so
// compare case-insensitively. String() guards JSON.stringify(undefined),
// which returns the primitive undefined (no .toLowerCase).
const key=o=>String(JSON.stringify(o)).toLowerCase();const cur=key(value);return/*#__PURE__*/React.createElement(TweakRow,{label:label},/*#__PURE__*/React.createElement("div",{className:"twk-chips",role:"radiogroup"},options.map((o,i)=>{const colors=Array.isArray(o)?o:[o];const[hero,...rest]=colors;const sup=rest.slice(0,4);const on=key(o)===cur;return/*#__PURE__*/React.createElement("button",{key:i,type:"button",className:"twk-chip",role:"radio","aria-checked":on,"data-on":on?'1':'0',"aria-label":colors.join(', '),title:colors.join(' · '),style:{background:hero},onClick:()=>onChange(o)},sup.length>0&&/*#__PURE__*/React.createElement("span",null,sup.map((c,j)=>/*#__PURE__*/React.createElement("i",{key:j,style:{background:c}}))),on&&/*#__PURE__*/React.createElement(__TwkCheck,{light:__twkIsLight(hero)}));})));}function TweakButton({label,onClick,secondary=false}){return/*#__PURE__*/React.createElement("button",{type:"button",className:secondary?'twk-btn secondary':'twk-btn',onClick:onClick},label);}Object.assign(window,{useTweaks,TweaksPanel,TweakSection,TweakRow,TweakSlider,TweakToggle,TweakRadio,TweakSelect,TweakText,TweakNumber,TweakColor,TweakButton});
})();
}catch(e){cfFallo(e)}
try{
/* ===================================================================
   cf-crisis-lines.js — window.CFCrisis · motor de Claude Code (webapp/vendor) · GENERADO
   por tools/crisis/generar-cf-crisis-lines.py el 2026-11-05. No se edita a mano: se regenera.

   AUD1 (auditoría del 5 nov 2026, crítico C2): la hoja «You're not alone» (build/crisissafety.js)
   pide forCountryName(país del perfil) e international, que el motor de julio no tenía → no se
   abría o salía «Something went wrong», también desde la pregunta 9 del PHQ-9.

   Directorio independiente de líneas de ayuda en crisis y del número de emergencias de cada país
   del perfil (51 países + el bloque internacional). Cada teléfono se comprobó en su fuente
   OFICIAL y lo volvió a comprobar un verificador independiente (5 nov 2026); lo que no se pudo
   confirmar se quitó. Cada línea lleva su fuente (campo source). NO es consejo médico ni un servicio
   de Chronic Friends. Los números cambian: se revisan cada 6 meses.

   API:  all · international · forCountry(códigoISO) · forCountryName(nombre en inglés, el del perfil)
         · intl() (compatibilidad con el motor de julio) · verified (fecha de la comprobación)
   Los textos (hours, notes, emergencyNote) van en inglés y sus traducciones se registran en
   CF_UI_MAP (las que ya tenga la app mandan) para que tr() las pinte en los 16 idiomas.
   =================================================================== */
(function () {
  'use strict';
  var VERIFICADO = "2026-11-05";
  var INTERNATIONAL = {
  "country": "International",
  "code": "INT",
  "flag": "🌍",
  "emergency": "112",
  "emergencyNote": "In the US & Canada call 911 · in Australia 000 · or your local emergency number.",
  "lines": [
    {
      "name": "Find a Helpline",
      "phone": "",
      "hours": "Anytime",
      "notes": "Free, confidential helplines in your country and language.",
      "web": "https://findahelpline.com"
    },
    {
      "name": "Befrienders Worldwide",
      "phone": "",
      "hours": "Anytime",
      "notes": "A global network of emotional-support centres. Find the nearest one.",
      "web": "https://befrienders.org"
    },
    {
      "name": "IASP Crisis Centres",
      "phone": "",
      "hours": "Anytime",
      "notes": "International directory of crisis centres by country.",
      "web": "https://www.iasp.info/resources/Crisis_Centres/"
    }
  ]
};
  var COUNTRIES = [
 {
  "country": "Spain",
  "code": "ES",
  "flag": "🇪🇸",
  "emergency": "112",
  "emergencySource": "https://www.sanidad.gob.es/linea024/home.htm",
  "lines": [
   {
    "name": "Línea 024 · Atención a la conducta suicida",
    "phone": "024",
    "hours": "24 hours, every day",
    "notes": "Free, confidential, run by the Ministry of Health.",
    "web": "https://www.sanidad.gob.es/linea024/home.htm",
    "source": "https://www.sanidad.gob.es/linea024/home.htm"
   },
   {
    "name": "Teléfono de la Esperanza",
    "phone": "717 003 717",
    "hours": "24 hours, every day",
    "notes": "Confidential.",
    "web": "https://telefonodelaesperanza.org",
    "source": "https://telefonodelaesperanza.org/"
   }
  ]
 },
 {
  "country": "Portugal",
  "code": "PT",
  "flag": "🇵🇹",
  "emergency": "112",
  "emergencySource": "https://www.gov.pt/linhas-uteis",
  "lines": [
   {
    "name": "Linha Nacional de Prevenção do Suicídio · 1411",
    "phone": "1411",
    "hours": "24 hours, every day",
    "notes": "Free, run by the Ministry of Health.",
    "web": "https://www.sns24.gov.pt/pt/servico/linha-nacional-de-prevencao-do-suicidio",
    "source": "https://www.sns24.gov.pt/pt/servico/linha-nacional-de-prevencao-do-suicidio"
   },
   {
    "name": "SNS 24 · Aconselhamento Psicológico",
    "phone": "808 24 24 24",
    "hours": "24 hours, every day",
    "notes": "National health line: ask for psychological counselling.",
    "web": "https://www.sns24.gov.pt",
    "source": "https://www.sns24.gov.pt/pt/sobre-nos/"
   }
  ]
 },
 {
  "country": "Italy",
  "code": "IT",
  "flag": "🇮🇹",
  "emergency": "112",
  "emergencyNote": "Ambulance 118",
  "emergencySource": "https://prefettura.interno.gov.it/it/prefetture/brescia/notizie/giornata-europea-numero-unico-emergenza-europeo-112",
  "lines": [
   {
    "name": "Telefono Amico Italia",
    "phone": "02 2327 2327",
    "hours": "24 hours, every day",
    "notes": "Anonymous. WhatsApp: 324 011 72 52, every day 18:00–21:00.",
    "web": "https://www.telefonoamico.it",
    "source": "https://www.telefonoamico.it/cosa-facciamo/come-contattarci/"
   },
   {
    "name": "Samaritans OdV",
    "phone": "06 77208977",
    "hours": "Every day, 13:00–22:00",
    "notes": "",
    "source": "http://www.samaritansonlus.org/"
   }
  ]
 },
 {
  "country": "France",
  "code": "FR",
  "flag": "🇫🇷",
  "emergency": "112",
  "emergencyNote": "Ambulance 15 (SAMU)",
  "emergencySource": "https://www.service-public.gouv.fr/particuliers/vosdroits/F33954",
  "lines": [
   {
    "name": "3114 · Numéro national de prévention du suicide",
    "phone": "3114",
    "hours": "24 hours, every day",
    "notes": "Free, run by the Ministry of Health.",
    "web": "https://3114.fr",
    "source": "https://3114.fr/"
   },
   {
    "name": "SOS Amitié",
    "phone": "09 72 39 40 50",
    "hours": "24 hours, every day",
    "notes": "Anonymous.",
    "web": "https://www.sosamitie.org",
    "source": "https://www.sosamitie.org/"
   }
  ]
 },
 {
  "country": "Belgium",
  "code": "BE",
  "flag": "🇧🇪",
  "emergency": "112",
  "emergencyNote": "Police 101",
  "emergencySource": "https://112.be/fr",
  "lines": [
   {
    "name": "Centre de Prévention du Suicide",
    "phone": "0800 32 123",
    "hours": "24 hours, every day",
    "notes": "Free and anonymous, in French.",
    "web": "https://www.preventionsuicide.be",
    "source": "https://www.preventionsuicide.be/la-ligne-decoute-0800-32-123"
   },
   {
    "name": "Zelfmoordlijn 1813",
    "phone": "1813",
    "hours": "24 hours, every day",
    "notes": "Free and anonymous, in Dutch.",
    "web": "https://www.zelfmoord1813.be",
    "source": "https://www.zelfmoord1813.be/"
   }
  ]
 },
 {
  "country": "Germany",
  "code": "DE",
  "flag": "🇩🇪",
  "emergency": "112",
  "emergencyNote": "Police 110",
  "emergencySource": "https://gesund.bund.de/wege-im-gesundheitswesen/jugend/psychische-gesundheit/soforthilfe",
  "lines": [
   {
    "name": "TelefonSeelsorge",
    "phone": "0800 111 0 111",
    "hours": "24 hours, every day",
    "notes": "Free and anonymous. Also 0800 111 0 222 or 116 123.",
    "web": "https://www.telefonseelsorge.de",
    "source": "https://www.telefonseelsorge.de/telefon/"
   }
  ]
 },
 {
  "country": "Austria",
  "code": "AT",
  "flag": "🇦🇹",
  "emergency": "144",
  "emergencyNote": "Police 133 · 112 also works",
  "emergencySource": "https://www.oesterreich.gv.at/de/themen/notfaelle_unfaelle_und_kriminalitaet/notrufnummern",
  "lines": [
   {
    "name": "TelefonSeelsorge · Notruf 142",
    "phone": "142",
    "hours": "24 hours, every day",
    "notes": "Free and confidential.",
    "web": "https://www.telefonseelsorge.at",
    "source": "https://www.telefonseelsorge.at/notruf-142"
   },
   {
    "name": "Ö3-Kummernummer (Rotes Kreuz)",
    "phone": "116 123",
    "hours": "Every day, 16:00–24:00",
    "notes": "Free and anonymous.",
    "web": "https://oe3.orf.at/kummernummer",
    "source": "https://www.roteskreuz.at/wien/ich-brauche-hilfe/telefonische-beratung"
   }
  ]
 },
 {
  "country": "Switzerland",
  "code": "CH",
  "flag": "🇨🇭",
  "emergency": "144",
  "emergencyNote": "Police 117 · 112 also works",
  "emergencySource": "https://bern.ch/en/topics/health-age-social-well-being/emergency",
  "lines": [
   {
    "name": "Die Dargebotene Hand / La Main Tendue / Telefono Amico · 143",
    "phone": "143",
    "hours": "24 hours, every day",
    "notes": "Anonymous, in German, French and Italian. In English: 0800 143 000, 18:00–23:00.",
    "web": "https://www.143.ch",
    "source": "https://www.143.ch/hilfesuchende/hilfesuchende-kontakt"
   }
  ]
 },
 {
  "country": "Netherlands",
  "code": "NL",
  "flag": "🇳🇱",
  "emergency": "112",
  "emergencySource": "https://www.rijksoverheid.nl/onderwerpen/alarmnummer-112/vraag-en-antwoord/wanneer-112-bellen",
  "lines": [
   {
    "name": "113 Zelfmoordpreventie",
    "phone": "113",
    "hours": "24 hours, every day",
    "notes": "Free and anonymous. From abroad, use the chat on the website.",
    "web": "https://www.113.nl",
    "source": "https://www.113.nl/english"
   },
   {
    "name": "De Luisterlijn",
    "phone": "088 0767 000",
    "hours": "24 hours, every day",
    "notes": "Anonymous.",
    "web": "https://www.deluisterlijn.nl",
    "source": "https://www.deluisterlijn.nl/"
   }
  ]
 },
 {
  "country": "Poland",
  "code": "PL",
  "flag": "🇵🇱",
  "emergency": "112",
  "emergencyNote": "Ambulance 999 · Police 997",
  "emergencySource": "https://www.gov.pl/web/zdrowie/gdzie-uzyskac-pomoc-psychologiczna-i-psychiatryczna",
  "lines": [
   {
    "name": "116 123 · Telefon wsparcia emocjonalnego",
    "phone": "116 123",
    "hours": "24 hours, every day",
    "notes": "Free and anonymous.",
    "web": "https://www.116sos.pl",
    "source": "https://www.116sos.pl/"
   },
   {
    "name": "Centrum Wsparcia dla Osób Dorosłych w Kryzysie Psychicznym",
    "phone": "800 70 2222",
    "hours": "24 hours, every day",
    "notes": "Free, for adults in crisis.",
    "web": "https://centrumwsparcia.pl",
    "source": "https://centrumwsparcia.pl/"
   }
  ]
 },
 {
  "country": "United Kingdom",
  "code": "GB",
  "flag": "🇬🇧",
  "emergency": "999",
  "emergencySource": "https://www.nhs.uk/mental-health/feelings-symptoms-behaviours/behaviours/help-for-suicidal-thoughts/",
  "lines": [
   {
    "name": "Samaritans",
    "phone": "116 123",
    "hours": "24 hours, every day",
    "notes": "Free from any phone.",
    "web": "https://www.samaritans.org",
    "source": "https://www.samaritans.org/how-we-can-help/contact-samaritan/"
   },
   {
    "name": "Shout",
    "phone": "",
    "hours": "24 hours, every day",
    "notes": "Text SHOUT to 85258. Free and confidential.",
    "web": "https://giveusashout.org",
    "source": "https://giveusashout.org/get-help/"
   }
  ]
 },
 {
  "country": "Ireland",
  "code": "IE",
  "flag": "🇮🇪",
  "emergency": "112",
  "emergencyNote": "999 also works",
  "emergencySource": "https://www2.hse.ie/mental-health/services-support/get-urgent-help/",
  "lines": [
   {
    "name": "Samaritans Ireland",
    "phone": "116 123",
    "hours": "24 hours, every day",
    "notes": "Free from any phone.",
    "web": "https://www.samaritans.org/ireland/",
    "source": "https://www.samaritans.org/ireland/how-we-can-help/contact-samaritan/"
   },
   {
    "name": "Pieta",
    "phone": "1800 247 247",
    "hours": "24 hours, every day",
    "notes": "Free. Suicide and self-harm support. Text HELP to 51444 (standard SMS rates).",
    "web": "https://www.pieta.ie",
    "source": "https://www2.hse.ie/mental-health/services-support/supports-services/"
   }
  ]
 },
 {
  "country": "Sweden",
  "code": "SE",
  "flag": "🇸🇪",
  "emergency": "112",
  "emergencySource": "https://ki.se/nasp/information-och-stod/hjalplinjer-och-stod",
  "lines": [
   {
    "name": "Mind Självmordslinjen",
    "phone": "90101",
    "hours": "24 hours, every day",
    "notes": "Suicide prevention line.",
    "web": "https://mind.se",
    "source": "https://ki.se/nasp/information-och-stod/hjalplinjer-och-stod"
   },
   {
    "name": "Hjälplinjen",
    "phone": "90390",
    "hours": "24 hours, every day",
    "notes": "Free and anonymous.",
    "web": "https://hjalplinjen.se",
    "source": "https://hjalplinjen.se/"
   }
  ]
 },
 {
  "country": "Norway",
  "code": "NO",
  "flag": "🇳🇴",
  "emergency": "113",
  "emergencyNote": "Police 112 · Fire 110",
  "emergencySource": "https://www.helsenorge.no/en/psykisk-helse/do-you-need-someone-to-talk-to/",
  "lines": [
   {
    "name": "Mental Helse Hjelpetelefonen",
    "phone": "116 123",
    "hours": "24 hours, every day",
    "notes": "Free.",
    "web": "https://mentalhelse.no",
    "source": "https://mentalhelse.no/fa-hjelp/hjelpetelefonen"
   },
   {
    "name": "Kirkens SOS",
    "phone": "22 40 00 40",
    "hours": "24 hours, every day",
    "notes": "",
    "web": "https://www.kirkens-sos.no",
    "source": "https://www.kirkens-sos.no/telefon"
   }
  ]
 },
 {
  "country": "Denmark",
  "code": "DK",
  "flag": "🇩🇰",
  "emergency": "112",
  "emergencyNote": "112 also gives quick access to psychiatric advice.",
  "emergencySource": "https://via.ritzau.dk/pressemeddelelse/15093586",
  "lines": [
   {
    "name": "Livslinien",
    "phone": "70 201 201",
    "hours": "Every day, 09:00–05:00",
    "notes": "Anonymous.",
    "web": "https://www.livslinien.dk",
    "source": "https://www.livslinien.dk/raadgivning/telefonraadgivning"
   }
  ]
 },
 {
  "country": "Finland",
  "code": "FI",
  "flag": "🇫🇮",
  "emergency": "112",
  "emergencySource": "https://112.fi/",
  "lines": [
   {
    "name": "MIELI Kriisipuhelin",
    "phone": "09 2525 0111",
    "hours": "24 hours, every day",
    "notes": "In Finnish.",
    "web": "https://mieli.fi",
    "source": "https://mieli.fi/tukea-ja-apua/kriisipuhelin/"
   },
   {
    "name": "Palveleva puhelin",
    "phone": "0400 22 11 80",
    "hours": "Every day, 18:00–24:00",
    "notes": "In Finnish.",
    "web": "https://evl.fi/apua-ja-tukea/palveleva-puhelin/",
    "source": "https://evl.fi/apua-ja-tukea/palveleva-puhelin/"
   }
  ]
 },
 {
  "country": "Greece",
  "code": "GR",
  "flag": "🇬🇷",
  "emergency": "112",
  "emergencyNote": "Ambulance 166",
  "emergencySource": "https://www.gov.uk/foreign-travel-advice/greece/getting-help",
  "lines": [
   {
    "name": "Klimaka · Suicide Helpline 1018 (Κλίμακα)",
    "phone": "1018",
    "hours": "24 hours, every day",
    "notes": "Anonymous.",
    "web": "https://www.klimaka.org.gr/kentro-imeras-gia-tin-prolipsi-tis-autoktonias/",
    "source": "https://www.klimaka.org.gr/kentro-imeras-gia-tin-prolipsi-tis-autoktonias/"
   },
   {
    "name": "Psychosocial Support Line 10306 (Γραμμή Ψυχοκοινωνικής Υποστήριξης)",
    "phone": "10306",
    "hours": "24 hours, every day",
    "notes": "Free and anonymous, in Greek and English.",
    "source": "https://www.moh.gov.gr/articles/newspaper/promhtheies-symbaseis/prokhrykseis-tomeakoy-programmatos-anaptykshs/14433-apofash-entakshs-ths-prakshs-laquo-leitoyrgia-ths-dwrean-thlefwnikhs-grammhs-psyxokoinwnikhs-yposthrikshs-10306-raquo-me-kwdiko-ops-5229281-sto-laquo-tpa-ypoyrgeioy-ygeias-2026-2030-raquo"
   }
  ]
 },
 {
  "country": "Croatia",
  "code": "HR",
  "flag": "🇭🇷",
  "emergency": "112",
  "emergencyNote": "Ambulance 194",
  "emergencySource": "https://www.gov.hr/hr/112-jedinstveni-europski-broj-za-hitne-sluzbe/1184",
  "lines": [
   {
    "name": "Telefon za krizna stanja i prevenciju suicida · KBC Zagreb",
    "phone": "01 2376 335",
    "hours": "24 hours, every day",
    "notes": "Run by Zagreb University Hospital. Also 01 2376 470.",
    "web": "https://www.kbc-zagreb.hr/klinika-za-psihijatriju-i-psiholosku-medicinu.aspx",
    "source": "https://www.kbc-zagreb.hr/klinika-za-psihijatriju-i-psiholosku-medicinu.aspx"
   },
   {
    "name": "Plavi telefon",
    "phone": "01 4833 888",
    "hours": "Mon–Fri, 09:00–20:00",
    "notes": "For people of all ages.",
    "web": "https://www.plavi-telefon.hr",
    "source": "https://www.plavi-telefon.hr/"
   }
  ]
 },
 {
  "country": "Hungary",
  "code": "HU",
  "flag": "🇭🇺",
  "emergency": "112",
  "emergencySource": "https://www.police.hu/hu/112",
  "lines": [
   {
    "name": "Lelki Elsősegély Telefonszolgálat 116-123",
    "phone": "116 123",
    "hours": "24 hours, every day",
    "notes": "Free.",
    "web": "https://sos116-123.hu",
    "source": "https://sos116-123.hu/"
   },
   {
    "name": "Kék Vonal 116-111",
    "phone": "116 111",
    "hours": "24 hours, every day",
    "notes": "Free and anonymous, for people under 24.",
    "web": "https://kek-vonal.hu",
    "source": "https://kek-vonal.hu/"
   }
  ]
 },
 {
  "country": "Romania",
  "code": "RO",
  "flag": "🇷🇴",
  "emergency": "112",
  "emergencySource": "https://www.gov.uk/foreign-travel-advice/romania/getting-help",
  "lines": [
   {
    "name": "depreHUB Helpline",
    "phone": "0374 456 420",
    "hours": "24 hours, every day",
    "notes": "Volunteer psychologists and psychology students.",
    "web": "https://deprehub.ro",
    "source": "https://deprehub.ro/"
   },
   {
    "name": "TelVerde Antisuicid",
    "phone": "0800 801 200",
    "hours": "Fri–Sun, 19:00–07:00",
    "notes": "Free, for adults in crisis.",
    "web": "https://www.antisuicid.ro",
    "source": "https://www.antisuicid.ro/"
   }
  ]
 },
 {
  "country": "Turkey",
  "code": "TR",
  "flag": "🇹🇷",
  "emergency": "112",
  "emergencySource": "https://www.gov.uk/foreign-travel-advice/turkey/getting-help",
  "lines": []
 },
 {
  "country": "Russia",
  "code": "RU",
  "flag": "🇷🇺",
  "emergency": "112",
  "emergencyNote": "Ambulance 103",
  "emergencySource": "https://mchs.gov.ru/deyatelnost/press-centr/novosti/1431843",
  "lines": [
   {
    "name": "Экстренная психологическая помощь МЧС России (EMERCOM)",
    "phone": "8 495 989 50 50",
    "hours": "24 hours, every day",
    "notes": "Run by the Ministry of Emergency Situations.",
    "web": "https://mchs.gov.ru/ministerstvo/uchrezhdeniya-mchs-rossii/federalnye-gosudarstvennye-byudzhetnye-uchrezhdeniya/fku-centr-ekstrennoy-psihologicheskoy-pomoshchi-mchs-rossii",
    "source": "https://www.mos.ru/otvet-ekstrennie-situacii/kak-poluchit-ekstrennuyu-suicidologicheskuyu-pomosch"
   }
  ]
 },
 {
  "country": "United States",
  "code": "US",
  "flag": "🇺🇸",
  "emergency": "911",
  "emergencySource": "https://www.nimh.nih.gov/health/topics/suicide-prevention",
  "lines": [
   {
    "name": "988 Suicide & Crisis Lifeline",
    "phone": "988",
    "hours": "24 hours, every day",
    "notes": "Free and confidential. You can also text 988. Spanish: press 2. Veterans: press 1.",
    "web": "https://988lifeline.org",
    "source": "https://988lifeline.org/talk-to-someone-now/"
   },
   {
    "name": "Crisis Text Line",
    "phone": "",
    "hours": "24 hours, every day",
    "notes": "Text HOME (or HOLA, in Spanish) to 741741. Free on AT&T, T-Mobile, Sprint and Verizon.",
    "web": "https://www.crisistextline.org",
    "source": "https://www.crisistextline.org/faq/"
   }
  ]
 },
 {
  "country": "Canada",
  "code": "CA",
  "flag": "🇨🇦",
  "emergency": "911",
  "emergencySource": "https://www.canada.ca/en/public-health/services/mental-health-services/mental-health-get-help.html",
  "lines": [
   {
    "name": "9-8-8: Suicide Crisis Helpline",
    "phone": "988",
    "hours": "24 hours, every day",
    "notes": "Free to call, in English and French. You can also text 988.",
    "web": "https://988.ca",
    "source": "https://988.ca/get-help/what-to-expect"
   },
   {
    "name": "Kids Help Phone",
    "phone": "1 800 668 6868",
    "hours": "24 hours, every day",
    "notes": "Free, for young people aged 5 to 29. Text CONNECT to 686868.",
    "web": "https://kidshelpphone.ca",
    "source": "https://www.canada.ca/en/public-health/services/mental-health-services/mental-health-get-help.html"
   }
  ]
 },
 {
  "country": "Mexico",
  "code": "MX",
  "flag": "🇲🇽",
  "emergency": "911",
  "emergencySource": "https://www.gob.mx/911/articulos/que-es-el-911emergencias?idiom=es",
  "lines": [
   {
    "name": "Línea de la Vida (CONASAMA)",
    "phone": "800 911 2000",
    "hours": "24 hours, every day",
    "notes": "Free, run by the Ministry of Health.",
    "web": "https://www.gob.mx/conasama/articulos/linea-de-la-vida-800-911-2000",
    "source": "https://www.gob.mx/conasama/articulos/linea-de-la-vida-800-911-2000"
   },
   {
    "name": "SAPTEL",
    "phone": "55 5259 8121",
    "hours": "24 hours, every day",
    "notes": "Crisis support by trained psychologists.",
    "web": "https://www.saptel.org.mx",
    "source": "https://www.saptel.org.mx/"
   }
  ]
 },
 {
  "country": "Argentina",
  "code": "AR",
  "flag": "🇦🇷",
  "emergency": "911",
  "emergencyNote": "Ambulance 107 (SAME) in Buenos Aires",
  "emergencySource": "https://www.argentina.gob.ar/tema/emergencias",
  "lines": [
   {
    "name": "Línea Nacional de Orientación y Apoyo en la Urgencia de Salud Mental",
    "phone": "0800 999 0091",
    "hours": "24 hours, every day",
    "notes": "Free, confidential, run by the Ministry of Health.",
    "web": "https://www.argentina.gob.ar/dispositivo-0800",
    "source": "https://www.argentina.gob.ar/node/513585"
   },
   {
    "name": "Centro de Asistencia al Suicida (CAS)",
    "phone": "0800 345 1435",
    "hours": "Every day, 08:00–24:00",
    "notes": "Volunteers. From Buenos Aires City and Greater Buenos Aires, dial 135 for free.",
    "web": "https://www.asistenciaalsuicida.org.ar",
    "source": "https://www.asistenciaalsuicida.org.ar/horarios-de-atencion"
   }
  ]
 },
 {
  "country": "Brazil",
  "code": "BR",
  "flag": "🇧🇷",
  "emergency": "192",
  "emergencyNote": "Police 190 · Fire 193",
  "emergencySource": "https://www.gov.br/saude/pt-br/assuntos/saude-de-a-a-z/s/samu-192",
  "lines": [
   {
    "name": "CVV · Centro de Valorização da Vida",
    "phone": "188",
    "hours": "24 hours, every day",
    "notes": "Free from any phone.",
    "web": "https://cvv.org.br",
    "source": "https://www.gov.br/saude/pt-br/assuntos/saude-de-a-a-z/s/suicidio-prevencao"
   }
  ]
 },
 {
  "country": "Chile",
  "code": "CL",
  "flag": "🇨🇱",
  "emergency": "131",
  "emergencyNote": "Police 133 · Fire 132",
  "emergencySource": "https://www.gov.uk/foreign-travel-advice/chile/getting-help",
  "lines": [
   {
    "name": "Línea de Prevención del Suicidio *4141",
    "phone": "",
    "hours": "24 hours, every day",
    "notes": "Free, run by the Ministry of Health. Dial *4141 from a mobile phone.",
    "web": "https://www.minsal.cl/linea-de-atencion-4141-no-estas-solo-no-estas-sola/",
    "source": "https://www.crececontigo.gob.cl/noticias/no-estas-solo-no-estas-sola-ministerio-de-salud-tiene-disponible-el-fono-4141-linea-prevencion-del-suicidio/"
   },
   {
    "name": "Salud Responde (Minsal)",
    "phone": "600 360 7777",
    "hours": "24 hours, every day",
    "notes": "General health line, not a crisis line.",
    "web": "https://saludresponde.minsal.cl/",
    "source": "https://chileatiende.gob.cl/fichas/2467-salud-responde"
   }
  ]
 },
 {
  "country": "Colombia",
  "code": "CO",
  "flag": "🇨🇴",
  "emergency": "123",
  "emergencySource": "https://www.gov.uk/foreign-travel-advice/colombia/getting-help",
  "lines": [
   {
    "name": "Línea 106 · Línea Nacional de Salud Mental",
    "phone": "106",
    "hours": "24 hours, every day",
    "notes": "Free public mental health line. If no one answers, call 123.",
    "web": "https://www.minsalud.gov.co/salud/publica/salud-mental/Paginas/linea-106.aspx",
    "source": "https://www.fomag.gov.co/wp-content/uploads/2026/06/directorio-salud-mental-prevencion-suicidio-minsalud-4-11.pdf"
   }
  ]
 },
 {
  "country": "Peru",
  "code": "PE",
  "flag": "🇵🇪",
  "emergency": "106",
  "emergencyNote": "Fire and rescue 116 · Police 105",
  "emergencySource": "https://www.gov.uk/foreign-travel-advice/peru/getting-help",
  "lines": [
   {
    "name": "Línea 113 Salud (Minsa)",
    "phone": "113",
    "hours": "24 hours, every day",
    "notes": "Free, run by the Ministry of Health. Mental health: press 5 (or 3, then 5).",
    "web": "https://www.gob.pe/555",
    "source": "https://busquedas.elperuano.pe/dispositivo/NL/2415136-1"
   },
   {
    "name": "La Voz Amiga",
    "phone": "0800 4 1212",
    "hours": "24 hours, every day",
    "notes": "Free and anonymous.",
    "web": "https://www.lavozamigaperu.org/",
    "source": "https://www.lavozamigaperu.org/contactanos/"
   }
  ]
 },
 {
  "country": "Saudi Arabia",
  "code": "SA",
  "flag": "🇸🇦",
  "emergency": "997",
  "emergencyNote": "Police 999 · 911 in Riyadh, Makkah, Madinah and the Eastern Province",
  "emergencySource": "https://www.stc.com.sa/en/personal/support/support-library/emergency-numbers.html",
  "lines": [
   {
    "name": "Psychological Consultation Center (National Center for Mental Health Promotion)",
    "phone": "9200 33360",
    "hours": "Sun–Thu, 08:00–20:00 · Sat, 13:00–20:00",
    "notes": "",
    "web": "https://ncmh.org.sa",
    "source": "https://www.moh.gov.sa/en/Ministry/Information-and-services/Pages/psychiatry.aspx"
   },
   {
    "name": "937 · Ministry of Health",
    "phone": "937",
    "hours": "24 hours, every day",
    "notes": "General health line, not a crisis line.",
    "web": "https://www.moh.gov.sa/en/937/Pages/default.aspx",
    "source": "https://www.moh.gov.sa/en/937/Pages/default.aspx"
   }
  ]
 },
 {
  "country": "United Arab Emirates",
  "code": "AE",
  "flag": "🇦🇪",
  "emergency": "998",
  "emergencyNote": "Police 999",
  "emergencySource": "https://www.ajman.ae/en/node/416",
  "lines": [
   {
    "name": "Itma'en Mental Wellbeing Hotline (Dubai)",
    "phone": "800 506",
    "hours": "Every day, 09:00–24:00",
    "notes": "Free and confidential, in Arabic and English.",
    "web": "https://dubaihealth.ae",
    "source": "https://dubaihealth.ae/w/dubai-health-community-development-authority-and-dubai-health-authority-introduce-the-itma-en-service-to-support-mental-wellbeing-and-quality-of-life-in-dubai"
   },
   {
    "name": "800-SAKINA (Abu Dhabi)",
    "phone": "800 725462",
    "hours": "24 hours, every day",
    "notes": "In Arabic and English.",
    "source": "https://www.mediaoffice.abudhabi/en/health/department-of-health-abu-dhabi-activates-24-7-mental-health-support-hotline-800-sakina/"
   }
  ]
 },
 {
  "country": "Egypt",
  "code": "EG",
  "flag": "🇪🇬",
  "emergency": "123",
  "emergencyNote": "Police 122",
  "emergencySource": "https://www.gov.uk/foreign-travel-advice/egypt/getting-help",
  "lines": [
   {
    "name": "Psychological Support Hotline · Ministry of Health and Population",
    "phone": "16328",
    "hours": "24 hours, every day",
    "notes": "",
    "source": "https://www.egyptindependent.com/egypt-prioritizes-mental-health-support-expands-services-nationwide/"
   }
  ]
 },
 {
  "country": "Morocco",
  "code": "MA",
  "flag": "🇲🇦",
  "emergency": "150",
  "emergencyNote": "Police 190 · Gendarmerie 177",
  "emergencySource": "https://travel.gc.ca/destinations/morocco",
  "lines": []
 },
 {
  "country": "Israel",
  "code": "IL",
  "flag": "🇮🇱",
  "emergency": "101",
  "emergencyNote": "Police 100",
  "emergencySource": "https://www.gov.uk/foreign-travel-advice/israel/getting-help",
  "lines": [
   {
    "name": "ERAN (ער״ן) · Emotional First Aid",
    "phone": "1201",
    "hours": "24 hours, every day",
    "notes": "Free and anonymous. Arabic: press 7. WhatsApp (Hebrew): 052-845-1201, 08:00–02:00.",
    "web": "https://en.eran.org.il",
    "source": "https://en.eran.org.il/emotional-first-aid/"
   },
   {
    "name": "SAHAR (סה״ר) · Online emotional support",
    "phone": "",
    "hours": "Sun–Thu, 16:00–03:00 · Fri, Sat and holiday eves, 18:00–24:00",
    "notes": "Free, anonymous chat on the website. WhatsApp: 055-957-1399.",
    "web": "https://sahar.org.il",
    "source": "https://sahar.org.il/"
   }
  ]
 },
 {
  "country": "India",
  "code": "IN",
  "flag": "🇮🇳",
  "emergency": "112",
  "emergencyNote": "Ambulance 108 in many states",
  "emergencySource": "https://keralapolice.gov.in/home/page/award/10",
  "lines": [
   {
    "name": "Tele MANAS",
    "phone": "14416",
    "hours": "24 hours, every day",
    "notes": "Free, run by the Ministry of Health. 20 Indian languages. They may call you back.",
    "web": "https://telemanas.mohfw.gov.in",
    "source": "https://telemanas.mohfw.gov.in/"
   },
   {
    "name": "Vandrevala Foundation Helpline",
    "phone": "9999 666 555",
    "hours": "24 hours, every day",
    "notes": "Free, by call or WhatsApp.",
    "web": "https://www.vandrevalafoundation.com",
    "source": "https://www.vandrevalafoundation.com/free-counseling"
   }
  ]
 },
 {
  "country": "Pakistan",
  "code": "PK",
  "flag": "🇵🇰",
  "emergency": "1122",
  "emergencyNote": "Police 15 · Edhi ambulance 115",
  "emergencySource": "https://rescue.gov.pk/",
  "lines": [
   {
    "name": "Taskeen Helpline",
    "phone": "0316 8275336",
    "hours": "Mon–Sat, 11:00–23:00",
    "notes": "Free.",
    "web": "https://taskeen.org",
    "source": "https://taskeen.org/seek-help/"
   },
   {
    "name": "Rozan Counseling Helpline",
    "phone": "0304 111 1741",
    "hours": "Mon–Fri, 09:30–17:00",
    "notes": "Open to everyone. Toll-free landline: 0800 22 444.",
    "web": "https://rozan.org",
    "source": "https://rozan.org/rozan-counseling-helpline/"
   }
  ]
 },
 {
  "country": "Indonesia",
  "code": "ID",
  "flag": "🇮🇩",
  "emergency": "119",
  "emergencyNote": "Police 110 · 112 in some cities",
  "emergencySource": "https://kemkes.go.id/id/akses-darurat-medis-119-kini-bisa-melalui-satusehat-mobile",
  "lines": [
   {
    "name": "Healing119 (Kementerian Kesehatan)",
    "phone": "119",
    "hours": "24 hours, every day",
    "notes": "Free, run by the Ministry of Health. Call 119 and press 8.",
    "web": "https://www.healing119.id",
    "source": "https://kesprimkom.kemkes.go.id/assets/uploads/contents/others/FAQ_Cegah_Bunuh_Diri%2C_Dukung_Kesehatan_Jiwa__Kenali_Layanan_Healing119.id.pdf"
   }
  ]
 },
 {
  "country": "Philippines",
  "code": "PH",
  "flag": "🇵🇭",
  "emergency": "911",
  "emergencySource": "https://calabarzon.dilg.gov.ph/one-number-for-all-emergencies-unified-911-to-launch-nationwide/",
  "lines": [
   {
    "name": "NCMH Crisis Hotline (National Center for Mental Health)",
    "phone": "0917 899 8727",
    "hours": "24 hours, every day",
    "notes": "Government line. From landlines, 1553 is toll-free. Smart/TNT: 0919 057 1553.",
    "web": "https://ncmh.gov.ph",
    "source": "https://quezoncity.gov.ph/national-mental-health-week-3/"
   },
   {
    "name": "In Touch Crisis Line",
    "phone": "02 8893 7603",
    "hours": "24 hours, every day",
    "notes": "Free and anonymous. Also 0917 800 1123 or 0919 056 0709.",
    "web": "https://in-touch.org",
    "source": "https://in-touch.org/"
   }
  ]
 },
 {
  "country": "Thailand",
  "code": "TH",
  "flag": "🇹🇭",
  "emergency": "1669",
  "emergencyNote": "General emergency 191",
  "emergencySource": "https://www.gov.uk/foreign-travel-advice/thailand/getting-help",
  "lines": [
   {
    "name": "Mental Health Hotline 1323 (Department of Mental Health)",
    "phone": "1323",
    "hours": "24 hours, every day",
    "notes": "Free, confidential, run by the Ministry of Health.",
    "web": "https://www.dmh.go.th",
    "source": "https://www.dmh.go.th/"
   },
   {
    "name": "Samaritans of Thailand",
    "phone": "02 113 6789",
    "hours": "Every day, 12:00–22:00",
    "notes": "Thai: press 1. English: press 2 and they call you back.",
    "web": "https://www.samaritansthai.com",
    "source": "https://www.samaritansthai.com/contactus/"
   }
  ]
 },
 {
  "country": "China",
  "code": "CN",
  "flag": "🇨🇳",
  "emergency": "120",
  "emergencyNote": "Police 110",
  "emergencySource": "https://www.gov.cn/zhengce/2013-11/29/content_5713800.htm",
  "lines": [
   {
    "name": "12356 心理援助热线 (National Psychological Assistance Hotline)",
    "phone": "12356",
    "hours": "Every day",
    "notes": "National line, open at least 18 hours a day; 24 hours in some cities.",
    "source": "https://www.gov.cn/zhengce/zhengceku/202412/content_6994470.htm"
   },
   {
    "name": "Lifeline Shanghai",
    "phone": "400 821 1215",
    "hours": "Every day, 10:00–22:00",
    "notes": "Anonymous and confidential, in English.",
    "web": "https://www.lifeline-shanghai.com",
    "source": "https://www.gov.uk/government/publications/china-mental-health-support-abroad/mental-health-support-for-british-nationals-in-china"
   }
  ]
 },
 {
  "country": "Hong Kong",
  "code": "HK",
  "flag": "🇭🇰",
  "emergency": "999",
  "emergencySource": "https://www.hkengage.gov.hk/en/essentials/basics/emergency-ambulance-services",
  "lines": [
   {
    "name": "18111 Mental Health Support Hotline (情緒通)",
    "phone": "18111",
    "hours": "24 hours, every day",
    "notes": "Government line in 12 languages, including English. Also on WhatsApp.",
    "web": "https://www.shallwetalk.hk/en/get-help/mental-health-support-hotline-18111/",
    "source": "https://www.shallwetalk.hk/en/get-help/mental-health-support-hotline-18111/"
   },
   {
    "name": "The Samaritans Hong Kong (撒瑪利亞會)",
    "phone": "2896 0000",
    "hours": "24 hours, every day",
    "notes": "Multilingual suicide prevention line.",
    "web": "https://samaritans.org.hk",
    "source": "https://www.shallwetalk.hk/en/get-help/emergency-helplines/"
   }
  ]
 },
 {
  "country": "Japan",
  "code": "JP",
  "flag": "🇯🇵",
  "emergency": "119",
  "emergencyNote": "Police 110",
  "emergencySource": "https://www.fdma.go.jp/publication/portal/items/portal001_pamphiet_english.pdf",
  "lines": [
   {
    "name": "Yorisoi Hotline (よりそいホットライン)",
    "phone": "0120 279 338",
    "hours": "24 hours, every day",
    "notes": "Free. English and other languages: press 2 (10:00–22:00). If you feel suicidal: press 5.",
    "web": "https://www.since2011.net/yorisoi/",
    "source": "https://www.mhlw.go.jp/stf/seisakunitsuite/bunya/hukushi_kaigo/seikatsuhogo/jisatsu/soudan_tel.html"
   },
   {
    "name": "TELL Lifeline",
    "phone": "0800 300 8355",
    "hours": "Sun and Mon, 05:30–23:00 · Tue–Fri, 09:00–16:00 and 19:30–23:00 · Sat, 09:00–23:00",
    "notes": "Free, in English.",
    "web": "https://telljp.com/lifeline/",
    "source": "https://telljp.com/tell-hours/"
   }
  ]
 },
 {
  "country": "South Korea",
  "code": "KR",
  "flag": "🇰🇷",
  "emergency": "119",
  "emergencyNote": "Police 112",
  "emergencySource": "https://www.korea.kr/news/policyNewsView.do?newsId=156034566",
  "lines": [
   {
    "name": "자살예방상담전화 109 (Suicide Prevention Hotline)",
    "phone": "109",
    "hours": "24 hours, every day",
    "notes": "Free, run by the Ministry of Health.",
    "web": "https://www.129.go.kr/109",
    "source": "https://mohw.go.kr/board.es?act=view&bid=0027&list_no=1491820&mid=a10503010100&nPage=1&tag="
   },
   {
    "name": "정신건강 위기상담전화 (Mental Health Crisis Line)",
    "phone": "1577 0199",
    "hours": "24 hours, every day",
    "notes": "Connects you to a mental health centre near you.",
    "source": "https://www.129.go.kr/109"
   }
  ]
 },
 {
  "country": "Singapore",
  "code": "SG",
  "flag": "🇸🇬",
  "emergency": "995",
  "emergencyNote": "Police 999",
  "emergencySource": "https://www.scdf.gov.sg/home/about-scdf/emergency-medical-services",
  "lines": [
   {
    "name": "Samaritans of Singapore (SOS)",
    "phone": "1767",
    "hours": "24 hours, every day",
    "notes": "Trained volunteers. WhatsApp: 9151 1767.",
    "web": "https://www.sos.org.sg",
    "source": "https://www.sos.org.sg/"
   },
   {
    "name": "national mindline 1771",
    "phone": "1771",
    "hours": "24 hours, every day",
    "notes": "Run by the Ministry of Health. WhatsApp: 6669 1771.",
    "web": "https://www.mindline.sg",
    "source": "https://www.moh.gov.sg/newsroom/national-mindline-1771-to-provide--round-the-clock-support-for-mental-health/"
   }
  ]
 },
 {
  "country": "Vietnam",
  "code": "VN",
  "flag": "🇻🇳",
  "emergency": "115",
  "emergencyNote": "Police 113 · Fire 114",
  "emergencySource": "https://congan.dienbien.gov.vn/Danh-muc-tin-tuc/tong-hop-cac-so-dien-thoai-khan-cap-quoc-gia-ghi-nho-de-bao-ve-minh-va-ho-tro-nguoi-khac-13182.html",
  "lines": [
   {
    "name": "HOPE – Hy Vọng Sống",
    "phone": "086 50 444 00",
    "hours": "Every day, 12:00–24:00",
    "notes": "Suicide prevention line, in Vietnamese and English.",
    "web": "https://hyvongsong.com",
    "source": "https://hyvongsong.com/"
   },
   {
    "name": "Đường dây nóng Ngày Mai",
    "phone": "096 306 1414",
    "hours": "Wed–Sun, 13:00–20:30",
    "notes": "Psychological first aid by volunteers.",
    "web": "https://duongdaynongngaymai.vn",
    "source": "https://duongdaynongngaymai.vn/"
   }
  ]
 },
 {
  "country": "Australia",
  "code": "AU",
  "flag": "🇦🇺",
  "emergency": "000",
  "emergencySource": "https://www.healthdirect.gov.au/calling-triple-zero",
  "lines": [
   {
    "name": "Lifeline",
    "phone": "13 11 14",
    "hours": "24 hours, every day",
    "notes": "Free from mobiles. You can also text 0477 13 11 14.",
    "web": "https://www.lifeline.org.au",
    "source": "https://www.lifeline.org.au/131114/"
   },
   {
    "name": "Suicide Call Back Service",
    "phone": "1300 659 467",
    "hours": "24 hours, every day",
    "notes": "Counselling if you feel suicidal or are worried about someone.",
    "web": "https://www.suicidecallbackservice.org.au",
    "source": "https://www.suicidecallbackservice.org.au/"
   }
  ]
 },
 {
  "country": "New Zealand",
  "code": "NZ",
  "flag": "🇳🇿",
  "emergency": "111",
  "emergencySource": "https://www.police.govt.nz/contact-us/111-police-emergency",
  "lines": [
   {
    "name": "1737 Need to Talk?",
    "phone": "1737",
    "hours": "24 hours, every day",
    "notes": "Free and confidential. You can also text 1737.",
    "web": "https://1737.org.nz",
    "source": "https://1737.org.nz/"
   },
   {
    "name": "Samaritans",
    "phone": "0800 726 666",
    "hours": "24 hours, every day",
    "notes": "Free.",
    "web": "https://www.samaritans.org.nz",
    "source": "https://www.mhwc.govt.nz/where-to-get-support/"
   }
  ]
 },
 {
  "country": "South Africa",
  "code": "ZA",
  "flag": "🇿🇦",
  "emergency": "112",
  "emergencyNote": "Ambulance 10177 · Police 10111",
  "emergencySource": "https://www.westerncape.gov.za/know-who-you-can-call-emergency",
  "lines": [
   {
    "name": "SADAG Suicide Crisis Helpline",
    "phone": "0800 567 567",
    "hours": "24 hours, every day",
    "notes": "Free.",
    "web": "https://www.sadag.org",
    "source": "https://www.sadag.org/"
   },
   {
    "name": "SADAG Cipla Mental Health Helpline",
    "phone": "0800 456 789",
    "hours": "24 hours, every day",
    "notes": "Free. You can also text 31393.",
    "web": "https://www.sadag.org",
    "source": "https://www.sadag.org/"
   }
  ]
 },
 {
  "country": "Kenya",
  "code": "KE",
  "flag": "🇰🇪",
  "emergency": "999",
  "emergencyNote": "Ambulance 112",
  "emergencySource": "https://www.ca.go.ke/sites/default/files/2026-04/Numbering%20Plan%20Kenya%20April%202026.pdf",
  "lines": [
   {
    "name": "Befrienders Kenya",
    "phone": "0722 178 177",
    "hours": "Mon–Fri, 09:00–17:00",
    "notes": "Confidential support by call, SMS or WhatsApp.",
    "source": "https://findahelpline.com/organizations/befrienders-kenya"
   }
  ]
 },
 {
  "country": "Nigeria",
  "code": "NG",
  "flag": "🇳🇬",
  "emergency": "112",
  "emergencySource": "https://ncc.gov.ng/node/1397",
  "lines": [
   {
    "name": "SURPIN Suicide Prevention Helpline",
    "phone": "0800 078 7746",
    "hours": "24 hours, every day",
    "notes": "Free.",
    "web": "https://surpinng.com",
    "source": "https://surpinng.com/"
   },
   {
    "name": "She Writes Woman Mental Health Helpline",
    "phone": "0800 800 2000",
    "hours": "24 hours, every day",
    "notes": "Free.",
    "web": "https://shewriteswoman.org",
    "source": "https://shewriteswoman.org/"
   }
  ]
 }
];
  var TEXTOS = {
 "112 also gives quick access to psychiatric advice.": {
  "es": "El 112 también te da acceso rápido a asesoramiento psiquiátrico.",
  "ca": "El 112 també et dona accés ràpid a assessorament psiquiàtric.",
  "fr": "Le 112 permet aussi d'obtenir rapidement un avis psychiatrique.",
  "de": "Über 112 bekommst du auch schnell psychiatrische Beratung.",
  "it": "Chiamando il 112 puoi anche ricevere rapidamente una consulenza psichiatrica.",
  "pt": "O 112 também dá acesso rápido a aconselhamento psiquiátrico.",
  "ja": "112 に電話すると、精神科の助言にもすぐつないでもらえます。",
  "zh": "拨打 112 也能快速获得精神科咨询。",
  "ko": "112로 전화하면 정신과 상담에도 빠르게 연결돼요.",
  "hi": "112 पर आप जल्दी मनोचिकित्सकीय सलाह भी ले सकते हैं।",
  "id": "112 juga memberi akses cepat ke konsultasi psikiatri.",
  "tr": "112 üzerinden psikiyatrik danışmanlığa da hızla ulaşabilirsin.",
  "ru": "По номеру 112 также можно быстро получить консультацию психиатра.",
  "vi": "Gọi 112 cũng giúp bạn nhanh chóng được tư vấn chuyên khoa tâm thần.",
  "ar": "يتيح لك الرقم 112 أيضًا الوصول بسرعة إلى استشارة في الطب النفسي."
 },
 "24 hours, every day": {
  "es": "24 horas, todos los días",
  "ca": "24 hores, cada dia",
  "fr": "24 h/24, tous les jours",
  "de": "Rund um die Uhr, jeden Tag",
  "it": "24 ore su 24, ogni giorno",
  "pt": "24 horas, todos os dias",
  "ja": "毎日24時間",
  "zh": "每天 24 小时",
  "ko": "24시간 연중무휴",
  "hi": "24 घंटे, हर दिन",
  "id": "24 jam, setiap hari",
  "tr": "Her gün, 24 saat",
  "ru": "Круглосуточно, без выходных",
  "vi": "24 giờ, hằng ngày",
  "ar": "على مدار 24 ساعة طوال أيام الأسبوع"
 },
 "999 also works": {
  "es": "También puedes llamar al 999",
  "ca": "També pots trucar al 999",
  "fr": "Vous pouvez aussi appeler le 999",
  "de": "Du kannst auch 999 wählen",
  "it": "Puoi chiamare anche il 999",
  "pt": "Também podes ligar para o 999",
  "ja": "999 でもつながります",
  "zh": "也可拨打 999",
  "ko": "999로도 연결돼요",
  "hi": "999 पर भी कॉल कर सकते हैं",
  "id": "999 juga bisa dihubungi",
  "tr": "999'u da arayabilirsin",
  "ru": "Также работает номер 999",
  "vi": "Cũng có thể gọi 999",
  "ar": "يعمل الرقم 999 أيضًا"
 },
 "A global network of emotional-support centres. Find the nearest one.": {
  "es": "Una red mundial de centros de apoyo emocional. Encuentra el más cercano.",
  "ca": "Una xarxa mundial de centres de suport emocional. Troba el més proper.",
  "fr": "Un réseau mondial de centres de soutien émotionnel. Trouvez le centre le plus proche.",
  "de": "Ein weltweites Netzwerk von Anlaufstellen für emotionale Unterstützung. Finde die nächstgelegene.",
  "it": "Una rete mondiale di centri di sostegno emotivo. Trova quello più vicino a te.",
  "pt": "Uma rede mundial de centros de apoio emocional. Encontra o mais próximo de ti.",
  "ja": "心のサポートを行うセンターの世界的なネットワーク。最寄りのセンターを探してみてください。",
  "zh": "一个遍布全球的情绪支持中心网络。查找离你最近的中心。",
  "ko": "전 세계 정서 지원 센터 네트워크. 가장 가까운 센터를 찾아보세요.",
  "hi": "भावनात्मक सहायता केंद्रों का एक वैश्विक नेटवर्क। अपना सबसे नज़दीकी केंद्र खोजें।",
  "id": "Jaringan global pusat dukungan emosional. Temukan yang terdekat denganmu.",
  "tr": "Dünya çapında duygusal destek merkezlerinden oluşan bir ağ. Sana en yakın olanı bul.",
  "ru": "Всемирная сеть центров эмоциональной поддержки. Найдите ближайший к вам.",
  "vi": "Mạng lưới toàn cầu các trung tâm hỗ trợ tinh thần. Hãy tìm trung tâm gần bạn nhất.",
  "ar": "شبكة عالمية من مراكز الدعم العاطفي. ابحث عن أقرب مركز إليك."
 },
 "Ambulance 10177 · Police 10111": {
  "es": "Ambulancia 10177 · Policía 10111",
  "ca": "Ambulància 10177 · Policia 10111",
  "fr": "Ambulance 10177 · Police 10111",
  "de": "Rettungsdienst 10177 · Polizei 10111",
  "it": "Ambulanza 10177 · Polizia 10111",
  "pt": "Ambulância 10177 · Polícia 10111",
  "ja": "救急車 10177 · 警察 10111",
  "zh": "急救 10177 · 报警 10111",
  "ko": "구급차 10177 · 경찰 10111",
  "hi": "एंबुलेंस 10177 · पुलिस 10111",
  "id": "Ambulans 10177 · Polisi 10111",
  "tr": "Ambulans 10177 · Polis 10111",
  "ru": "Скорая помощь 10177 · Полиция 10111",
  "vi": "Cấp cứu 10177 · Cảnh sát 10111",
  "ar": "الإسعاف 10177 · الشرطة 10111"
 },
 "Ambulance 103": {
  "es": "Ambulancia 103",
  "ca": "Ambulància 103",
  "fr": "Ambulance 103",
  "de": "Rettungsdienst 103",
  "it": "Ambulanza 103",
  "pt": "Ambulância 103",
  "ja": "救急車 103",
  "zh": "急救 103",
  "ko": "구급차 103",
  "hi": "एंबुलेंस 103",
  "id": "Ambulans 103",
  "tr": "Ambulans 103",
  "ru": "Скорая помощь 103",
  "vi": "Cấp cứu 103",
  "ar": "الإسعاف 103"
 },
 "Ambulance 107 (SAME) in Buenos Aires": {
  "es": "Ambulancia 107 (SAME) en Buenos Aires",
  "ca": "Ambulància 107 (SAME) a Buenos Aires",
  "fr": "Ambulance 107 (SAME) à Buenos Aires",
  "de": "Rettungsdienst 107 (SAME) in Buenos Aires",
  "it": "Ambulanza 107 (SAME) a Buenos Aires",
  "pt": "Ambulância 107 (SAME) em Buenos Aires",
  "ja": "ブエノスアイレスでは救急車 107（SAME）",
  "zh": "布宜诺斯艾利斯急救 107（SAME）",
  "ko": "부에노스아이레스에서는 구급차 107(SAME)",
  "hi": "ब्यूनस आयर्स में एंबुलेंस 107 (SAME)",
  "id": "Ambulans 107 (SAME) di Buenos Aires",
  "tr": "Buenos Aires'te ambulans 107 (SAME)",
  "ru": "Скорая помощь 107 (SAME) в Буэнос-Айресе",
  "vi": "Cấp cứu 107 (SAME) ở Buenos Aires",
  "ar": "الإسعاف 107 (SAME) في بوينس آيرس"
 },
 "Ambulance 108 in many states": {
  "es": "Ambulancia 108 en muchos estados",
  "ca": "Ambulància 108 en molts estats",
  "fr": "Ambulance 108 dans de nombreux États",
  "de": "Rettungsdienst 108 in vielen Bundesstaaten",
  "it": "Ambulanza 108 in molti Stati",
  "pt": "Ambulância 108 em muitos estados",
  "ja": "多くの州では救急車 108",
  "zh": "急救 108（许多邦适用）",
  "ko": "많은 주에서는 구급차 108",
  "hi": "कई राज्यों में एंबुलेंस 108",
  "id": "Ambulans 108 di banyak negara bagian",
  "tr": "Birçok eyalette ambulans 108",
  "ru": "Скорая помощь 108 во многих штатах",
  "vi": "Cấp cứu 108 ở nhiều bang",
  "ar": "الإسعاف 108 في كثير من الولايات"
 },
 "Ambulance 112": {
  "es": "Ambulancia 112",
  "ca": "Ambulància 112",
  "fr": "Ambulance 112",
  "de": "Rettungsdienst 112",
  "it": "Ambulanza 112",
  "pt": "Ambulância 112",
  "ja": "救急車 112",
  "zh": "急救 112",
  "ko": "구급차 112",
  "hi": "एंबुलेंस 112",
  "id": "Ambulans 112",
  "tr": "Ambulans 112",
  "ru": "Скорая помощь 112",
  "vi": "Cấp cứu 112",
  "ar": "الإسعاف 112"
 },
 "Ambulance 118": {
  "es": "Ambulancia 118",
  "ca": "Ambulància 118",
  "fr": "Ambulance 118",
  "de": "Rettungsdienst 118",
  "it": "Ambulanza 118",
  "pt": "Ambulância 118",
  "ja": "救急車 118",
  "zh": "急救 118",
  "ko": "구급차 118",
  "hi": "एंबुलेंस 118",
  "id": "Ambulans 118",
  "tr": "Ambulans 118",
  "ru": "Скорая помощь 118",
  "vi": "Cấp cứu 118",
  "ar": "الإسعاف 118"
 },
 "Ambulance 15 (SAMU)": {
  "es": "Ambulancia 15 (SAMU)",
  "ca": "Ambulància 15 (SAMU)",
  "fr": "Urgence médicale 15 (SAMU)",
  "de": "Rettungsdienst 15 (SAMU)",
  "it": "Ambulanza 15 (SAMU)",
  "pt": "Ambulância 15 (SAMU)",
  "ja": "救急車 15（SAMU）",
  "zh": "急救 15（SAMU）",
  "ko": "구급차 15(SAMU)",
  "hi": "एंबुलेंस 15 (SAMU)",
  "id": "Ambulans 15 (SAMU)",
  "tr": "Ambulans 15 (SAMU)",
  "ru": "Скорая помощь 15 (SAMU)",
  "vi": "Cấp cứu 15 (SAMU)",
  "ar": "الإسعاف 15 (SAMU)"
 },
 "Ambulance 166": {
  "es": "Ambulancia 166",
  "ca": "Ambulància 166",
  "fr": "Ambulance 166",
  "de": "Rettungsdienst 166",
  "it": "Ambulanza 166",
  "pt": "Ambulância 166",
  "ja": "救急車 166",
  "zh": "急救 166",
  "ko": "구급차 166",
  "hi": "एंबुलेंस 166",
  "id": "Ambulans 166",
  "tr": "Ambulans 166",
  "ru": "Скорая помощь 166",
  "vi": "Cấp cứu 166",
  "ar": "الإسعاف 166"
 },
 "Ambulance 194": {
  "es": "Ambulancia 194",
  "ca": "Ambulància 194",
  "fr": "Ambulance 194",
  "de": "Rettungsdienst 194",
  "it": "Ambulanza 194",
  "pt": "Ambulância 194",
  "ja": "救急車 194",
  "zh": "急救 194",
  "ko": "구급차 194",
  "hi": "एंबुलेंस 194",
  "id": "Ambulans 194",
  "tr": "Ambulans 194",
  "ru": "Скорая помощь 194",
  "vi": "Cấp cứu 194",
  "ar": "الإسعاف 194"
 },
 "Ambulance 999 · Police 997": {
  "es": "Ambulancia 999 · Policía 997",
  "ca": "Ambulància 999 · Policia 997",
  "fr": "Ambulance 999 · Police 997",
  "de": "Rettungsdienst 999 · Polizei 997",
  "it": "Ambulanza 999 · Polizia 997",
  "pt": "Ambulância 999 · Polícia 997",
  "ja": "救急車 999 · 警察 997",
  "zh": "急救 999 · 报警 997",
  "ko": "구급차 999 · 경찰 997",
  "hi": "एंबुलेंस 999 · पुलिस 997",
  "id": "Ambulans 999 · Polisi 997",
  "tr": "Ambulans 999 · Polis 997",
  "ru": "Скорая помощь 999 · Полиция 997",
  "vi": "Cấp cứu 999 · Cảnh sát 997",
  "ar": "الإسعاف 999 · الشرطة 997"
 },
 "Anonymous and confidential, in English.": {
  "es": "Anónimo y confidencial, en inglés.",
  "ca": "Anònim i confidencial, en anglès.",
  "fr": "Anonyme et confidentiel, en anglais.",
  "de": "Anonym und vertraulich, auf Englisch.",
  "it": "Anonimo e riservato, in inglese.",
  "pt": "Anónimo e confidencial, em inglês.",
  "ja": "匿名で相談でき、秘密は守られます。英語で対応しています。",
  "zh": "匿名、保密，提供英语服务。",
  "ko": "영어로 익명 상담을 받을 수 있고, 비밀이 보장돼요.",
  "hi": "गुमनाम और गोपनीय, अंग्रेज़ी में।",
  "id": "Anonim dan rahasia, dalam bahasa Inggris.",
  "tr": "Anonim ve gizli. İngilizce hizmet verir.",
  "ru": "Анонимно и конфиденциально, на английском языке.",
  "vi": "Ẩn danh và bảo mật, bằng tiếng Anh.",
  "ar": "سرّي ودون الكشف عن هويتك، بالإنجليزية."
 },
 "Anonymous, in German, French and Italian. In English: 0800 143 000, 18:00–23:00.": {
  "es": "Anónimo, en alemán, francés e italiano. En inglés: 0800 143 000, de 18:00 a 23:00.",
  "ca": "Anònim, en alemany, francès i italià. En anglès: 0800 143 000, de 18:00 a 23:00.",
  "fr": "Anonyme, en allemand, en français et en italien. En anglais : 0800 143 000, de 18 h à 23 h.",
  "de": "Anonym, auf Deutsch, Französisch und Italienisch. Auf Englisch: 0800 143 000, 18:00–23:00 Uhr.",
  "it": "Anonimo, in tedesco, francese e italiano. In inglese: 0800 143 000, dalle 18:00 alle 23:00.",
  "pt": "Anónimo, em alemão, francês e italiano. Em inglês: 0800 143 000, das 18h às 23h.",
  "ja": "匿名で相談できます。ドイツ語・フランス語・イタリア語で対応しています。英語での相談は 0800 143 000（18:00〜23:00）。",
  "zh": "可匿名，提供德语、法语和意大利语服务。英语服务：0800 143 000，18:00–23:00。",
  "ko": "독일어, 프랑스어, 이탈리아어로 익명 상담을 받을 수 있어요. 영어 상담: 0800 143 000, 18:00~23:00.",
  "hi": "गुमनाम सेवा, जर्मन, फ़्रेंच और इतालवी में। अंग्रेज़ी में: 0800 143 000, 18:00–23:00।",
  "id": "Anonim, dalam bahasa Jerman, Prancis, dan Italia. Dalam bahasa Inggris: 0800 143 000, pukul 18.00–23.00.",
  "tr": "Anonim. Almanca, Fransızca ve İtalyanca hizmet verir. İngilizce için: 0800 143 000, 18:00–23:00.",
  "ru": "Анонимно, на немецком, французском и итальянском языках. На английском: 0800 143 000, 18:00–23:00.",
  "vi": "Bạn có thể giữ ẩn danh. Hỗ trợ bằng tiếng Đức, tiếng Pháp và tiếng Ý. Tiếng Anh: 0800 143 000, 18:00–23:00.",
  "ar": "دون الكشف عن هويتك، بالألمانية والفرنسية والإيطالية. بالإنجليزية: ‎0800 143 000، من 18:00 إلى 23:00."
 },
 "Anonymous.": {
  "es": "Anónimo.",
  "ca": "Anònim.",
  "fr": "Anonyme.",
  "de": "Anonym.",
  "it": "Anonimo.",
  "pt": "Anónimo.",
  "ja": "匿名で相談できます。",
  "zh": "可匿名。",
  "ko": "익명으로 상담할 수 있어요.",
  "hi": "गुमनाम।",
  "id": "Anonim.",
  "tr": "Anonim.",
  "ru": "Анонимно.",
  "vi": "Bạn có thể giữ ẩn danh.",
  "ar": "دون الكشف عن هويتك."
 },
 "Anonymous. WhatsApp: 324 011 72 52, every day 18:00–21:00.": {
  "es": "Anónimo. WhatsApp: 324 011 72 52, todos los días de 18:00 a 21:00.",
  "ca": "Anònim. WhatsApp: 324 011 72 52, cada dia de 18:00 a 21:00.",
  "fr": "Anonyme. WhatsApp : 324 011 72 52, tous les jours de 18 h à 21 h.",
  "de": "Anonym. WhatsApp: 324 011 72 52, jeden Tag 18:00–21:00 Uhr.",
  "it": "Anonimo. WhatsApp: 324 011 72 52, ogni giorno dalle 18:00 alle 21:00.",
  "pt": "Anónimo. WhatsApp: 324 011 72 52, todos os dias, das 18h às 21h.",
  "ja": "匿名で相談できます。WhatsApp：324 011 72 52（毎日 18:00〜21:00）。",
  "zh": "可匿名。WhatsApp：324 011 72 52，每天 18:00–21:00。",
  "ko": "익명으로 상담할 수 있어요. WhatsApp: 324 011 72 52, 매일 18:00~21:00.",
  "hi": "गुमनाम। WhatsApp: 324 011 72 52, हर दिन 18:00–21:00।",
  "id": "Anonim. WhatsApp: 324 011 72 52, setiap hari pukul 18.00–21.00.",
  "tr": "Anonim. WhatsApp: 324 011 72 52, her gün 18:00–21:00.",
  "ru": "Анонимно. WhatsApp: 324 011 72 52, ежедневно 18:00–21:00.",
  "vi": "Bạn có thể giữ ẩn danh. WhatsApp: 324 011 72 52, hằng ngày 18:00–21:00.",
  "ar": "دون الكشف عن هويتك. WhatsApp: ‎324 011 72 52، يوميًا من 18:00 إلى 21:00."
 },
 "Anytime": {
  "es": "En cualquier momento",
  "ca": "En qualsevol moment",
  "fr": "À tout moment",
  "de": "Jederzeit",
  "it": "In qualsiasi momento",
  "pt": "A qualquer hora",
  "ja": "いつでも",
  "zh": "任何时间",
  "ko": "언제든지",
  "hi": "कभी भी",
  "id": "Kapan saja",
  "tr": "Her zaman",
  "ru": "В любое время",
  "vi": "Bất cứ lúc nào",
  "ar": "في أي وقت"
 },
 "Confidential support by call, SMS or WhatsApp.": {
  "es": "Apoyo confidencial por llamada, SMS o WhatsApp.",
  "ca": "Suport confidencial per telèfon, SMS o WhatsApp.",
  "fr": "Soutien confidentiel par téléphone, SMS ou WhatsApp.",
  "de": "Vertrauliche Unterstützung per Anruf, SMS oder WhatsApp.",
  "it": "Sostegno riservato per telefono, SMS o WhatsApp.",
  "pt": "Apoio confidencial por telefone, SMS ou WhatsApp.",
  "ja": "電話、SMS、WhatsApp で相談でき、秘密は守られます。",
  "zh": "通过电话、短信或 WhatsApp 提供保密支持。",
  "ko": "전화, 문자, WhatsApp으로 상담할 수 있고 비밀이 보장돼요.",
  "hi": "कॉल, SMS या WhatsApp के ज़रिए गोपनीय सहायता।",
  "id": "Dukungan yang terjamin kerahasiaannya, lewat telepon, SMS, atau WhatsApp.",
  "tr": "Telefon, SMS veya WhatsApp üzerinden gizli destek.",
  "ru": "Конфиденциальная поддержка по телефону, SMS или в WhatsApp.",
  "vi": "Hỗ trợ qua cuộc gọi, SMS hoặc WhatsApp. Mọi thông tin đều được bảo mật.",
  "ar": "دعم سرّي عبر الاتصال أو الرسائل النصية أو WhatsApp."
 },
 "Confidential.": {
  "es": "Confidencial.",
  "ca": "Confidencial.",
  "fr": "Confidentiel.",
  "de": "Vertraulich.",
  "it": "Riservatezza garantita.",
  "pt": "Confidencial.",
  "ja": "秘密は守られます。",
  "zh": "保密。",
  "ko": "비밀이 보장돼요.",
  "hi": "गोपनीय।",
  "id": "Kerahasiaan terjamin.",
  "tr": "Görüşmeler gizlidir.",
  "ru": "Конфиденциально.",
  "vi": "Thông tin được bảo mật.",
  "ar": "سرّي."
 },
 "Connects you to a mental health centre near you.": {
  "es": "Te pone en contacto con un centro de salud mental cerca de ti.",
  "ca": "Et posa en contacte amb un centre de salut mental a prop teu.",
  "fr": "Vous met en relation avec un centre de santé mentale près de chez vous.",
  "de": "Verbindet dich mit einem Zentrum für psychische Gesundheit in deiner Nähe.",
  "it": "Ti mette in contatto con un centro di salute mentale vicino a te.",
  "pt": "Põe-te em contacto com um centro de saúde mental perto de ti.",
  "ja": "お近くの精神保健センターにつながります。",
  "zh": "为你转接附近的心理健康中心。",
  "ko": "가까운 정신건강복지센터로 연결돼요.",
  "hi": "यह हेल्पलाइन आपको आपके नज़दीकी मानसिक स्वास्थ्य केंद्र से जोड़ती है।",
  "id": "Menghubungkanmu ke pusat kesehatan jiwa terdekat.",
  "tr": "Seni yakınındaki bir ruh sağlığı merkezine bağlar.",
  "ru": "Соединяет с ближайшим к вам центром психического здоровья.",
  "vi": "Kết nối bạn với trung tâm sức khỏe tâm thần gần nơi bạn ở.",
  "ar": "يوصلك بمركز للصحة النفسية قريب منك."
 },
 "Counselling if you feel suicidal or are worried about someone.": {
  "es": "Apoyo psicológico si tienes pensamientos de suicidio o te preocupa alguien.",
  "ca": "Atenció psicològica si tens pensaments de suïcidi o et preocupa algú.",
  "fr": "Soutien psychologique si vous avez des idées suicidaires ou si vous vous inquiétez pour quelqu'un.",
  "de": "Beratung, wenn du Suizidgedanken hast oder dir Sorgen um jemanden machst.",
  "it": "Sostegno psicologico se hai pensieri suicidi o se sei in pensiero per qualcuno.",
  "pt": "Aconselhamento se tens pensamentos suicidas ou se alguém te preocupa.",
  "ja": "死にたいほどつらいときや、誰かのことが心配なときに、カウンセリングを受けられます。",
  "zh": "如果你有自杀的念头，或正在为某个人担心，可以在这里获得心理咨询。",
  "ko": "죽고 싶은 마음이 들거나 누군가가 걱정될 때 상담을 받을 수 있어요.",
  "hi": "परामर्श, अगर आपके मन में आत्महत्या के विचार आ रहे हैं या आप किसी को लेकर चिंतित हैं।",
  "id": "Konseling jika kamu punya pikiran untuk mengakhiri hidup atau mengkhawatirkan seseorang.",
  "tr": "İntihar düşüncelerin varsa ya da biri için endişeleniyorsan psikolojik danışmanlık verir.",
  "ru": "Консультации, если вы думаете о самоубийстве или беспокоитесь за кого-то.",
  "vi": "Tư vấn khi bạn có ý nghĩ tự tử hoặc đang lo lắng cho một ai đó.",
  "ar": "استشارة نفسية إذا راودتك أفكار انتحارية أو ساورك القلق على شخص ما."
 },
 "Crisis support by trained psychologists.": {
  "es": "Apoyo en crisis a cargo de psicólogos especializados.",
  "ca": "Suport en situacions de crisi a càrrec de psicòlegs especialitzats.",
  "fr": "Soutien en cas de crise, assuré par des psychologues spécialement formés.",
  "de": "Krisenhilfe durch geschulte Psychologinnen und Psychologen.",
  "it": "Sostegno nelle situazioni di crisi, a cura di psicologi con formazione specifica.",
  "pt": "Apoio em situações de crise, prestado por psicólogos com formação específica.",
  "ja": "訓練を受けた心理士が、危機のときの相談に応じます。",
  "zh": "由受过专业培训的心理咨询师提供危机干预。",
  "ko": "훈련받은 심리 전문가가 위기 상담을 해 드려요.",
  "hi": "प्रशिक्षित मनोवैज्ञानिकों द्वारा संकट में सहायता।",
  "id": "Dukungan krisis oleh psikolog terlatih.",
  "tr": "Kriz müdahalesi eğitimi almış psikologlar destek verir.",
  "ru": "Кризисную помощь оказывают специально подготовленные психологи.",
  "vi": "Hỗ trợ khủng hoảng do các nhà tâm lý học đã qua đào tạo thực hiện.",
  "ar": "دعم في الأزمات يقدّمه أخصائيون نفسيون مدرَّبون."
 },
 "Every day": {
  "es": "Todos los días",
  "ca": "Cada dia",
  "fr": "Tous les jours",
  "de": "Jeden Tag",
  "it": "Ogni giorno",
  "pt": "Todos os dias",
  "ja": "毎日",
  "zh": "每天",
  "ko": "매일",
  "hi": "हर दिन",
  "id": "Setiap hari",
  "tr": "Her gün",
  "ru": "Ежедневно",
  "vi": "Hằng ngày",
  "ar": "يوميًا"
 },
 "Every day, 08:00–24:00": {
  "es": "Todos los días, de 08:00 a 24:00",
  "ca": "Cada dia, de 8:00 a 24:00",
  "fr": "Tous les jours, de 8 h à minuit",
  "de": "Jeden Tag, 08:00–24:00 Uhr",
  "it": "Ogni giorno, dalle 08:00 alle 24:00",
  "pt": "Todos os dias, das 8h às 24h",
  "ja": "毎日 8:00〜24:00",
  "zh": "每天 08:00–24:00",
  "ko": "매일 08:00~24:00",
  "hi": "हर दिन, 08:00–24:00",
  "id": "Setiap hari, 08.00–24.00",
  "tr": "Her gün, 08:00–24:00",
  "ru": "Ежедневно, 08:00–24:00",
  "vi": "Hằng ngày, 08:00–24:00",
  "ar": "يوميًا، من 08:00 إلى 24:00"
 },
 "Every day, 09:00–05:00": {
  "es": "Todos los días, de 09:00 a 05:00",
  "ca": "Cada dia, de 9:00 a 5:00",
  "fr": "Tous les jours, de 9 h à 5 h du matin",
  "de": "Jeden Tag, 09:00–05:00 Uhr",
  "it": "Ogni giorno, dalle 09:00 alle 05:00 del mattino",
  "pt": "Todos os dias, das 9h às 5h da madrugada",
  "ja": "毎日 9:00〜翌5:00",
  "zh": "每天 09:00–次日 05:00",
  "ko": "매일 09:00~다음 날 05:00",
  "hi": "हर दिन, 09:00–05:00",
  "id": "Setiap hari, 09.00–05.00",
  "tr": "Her gün, 09:00–05:00",
  "ru": "Ежедневно, 09:00–05:00",
  "vi": "Hằng ngày, 09:00–05:00 sáng hôm sau",
  "ar": "يوميًا، من 09:00 إلى 05:00"
 },
 "Every day, 09:00–24:00": {
  "es": "Todos los días, de 09:00 a 24:00",
  "ca": "Cada dia, de 9:00 a 24:00",
  "fr": "Tous les jours, de 9 h à minuit",
  "de": "Jeden Tag, 09:00–24:00 Uhr",
  "it": "Ogni giorno, dalle 09:00 alle 24:00",
  "pt": "Todos os dias, das 9h às 24h",
  "ja": "毎日 9:00〜24:00",
  "zh": "每天 09:00–24:00",
  "ko": "매일 09:00~24:00",
  "hi": "हर दिन, 09:00–24:00",
  "id": "Setiap hari, 09.00–24.00",
  "tr": "Her gün, 09:00–24:00",
  "ru": "Ежедневно, 09:00–24:00",
  "vi": "Hằng ngày, 09:00–24:00",
  "ar": "يوميًا، من 09:00 إلى 24:00"
 },
 "Every day, 10:00–22:00": {
  "es": "Todos los días, de 10:00 a 22:00",
  "ca": "Cada dia, de 10:00 a 22:00",
  "fr": "Tous les jours, de 10 h à 22 h",
  "de": "Jeden Tag, 10:00–22:00 Uhr",
  "it": "Ogni giorno, dalle 10:00 alle 22:00",
  "pt": "Todos os dias, das 10h às 22h",
  "ja": "毎日 10:00〜22:00",
  "zh": "每天 10:00–22:00",
  "ko": "매일 10:00~22:00",
  "hi": "हर दिन, 10:00–22:00",
  "id": "Setiap hari, 10.00–22.00",
  "tr": "Her gün, 10:00–22:00",
  "ru": "Ежедневно, 10:00–22:00",
  "vi": "Hằng ngày, 10:00–22:00",
  "ar": "يوميًا، من 10:00 إلى 22:00"
 },
 "Every day, 12:00–22:00": {
  "es": "Todos los días, de 12:00 a 22:00",
  "ca": "Cada dia, de 12:00 a 22:00",
  "fr": "Tous les jours, de 12 h à 22 h",
  "de": "Jeden Tag, 12:00–22:00 Uhr",
  "it": "Ogni giorno, dalle 12:00 alle 22:00",
  "pt": "Todos os dias, das 12h às 22h",
  "ja": "毎日 12:00〜22:00",
  "zh": "每天 12:00–22:00",
  "ko": "매일 12:00~22:00",
  "hi": "हर दिन, 12:00–22:00",
  "id": "Setiap hari, 12.00–22.00",
  "tr": "Her gün, 12:00–22:00",
  "ru": "Ежедневно, 12:00–22:00",
  "vi": "Hằng ngày, 12:00–22:00",
  "ar": "يوميًا، من 12:00 إلى 22:00"
 },
 "Every day, 12:00–24:00": {
  "es": "Todos los días, de 12:00 a 24:00",
  "ca": "Cada dia, de 12:00 a 24:00",
  "fr": "Tous les jours, de 12 h à minuit",
  "de": "Jeden Tag, 12:00–24:00 Uhr",
  "it": "Ogni giorno, dalle 12:00 alle 24:00",
  "pt": "Todos os dias, das 12h às 24h",
  "ja": "毎日 12:00〜24:00",
  "zh": "每天 12:00–24:00",
  "ko": "매일 12:00~24:00",
  "hi": "हर दिन, 12:00–24:00",
  "id": "Setiap hari, 12.00–24.00",
  "tr": "Her gün, 12:00–24:00",
  "ru": "Ежедневно, 12:00–24:00",
  "vi": "Hằng ngày, 12:00–24:00",
  "ar": "يوميًا، من 12:00 إلى 24:00"
 },
 "Every day, 13:00–22:00": {
  "es": "Todos los días, de 13:00 a 22:00",
  "ca": "Cada dia, de 13:00 a 22:00",
  "fr": "Tous les jours, de 13 h à 22 h",
  "de": "Jeden Tag, 13:00–22:00 Uhr",
  "it": "Ogni giorno, dalle 13:00 alle 22:00",
  "pt": "Todos os dias, das 13h às 22h",
  "ja": "毎日 13:00〜22:00",
  "zh": "每天 13:00–22:00",
  "ko": "매일 13:00~22:00",
  "hi": "हर दिन, 13:00–22:00",
  "id": "Setiap hari, 13.00–22.00",
  "tr": "Her gün, 13:00–22:00",
  "ru": "Ежедневно, 13:00–22:00",
  "vi": "Hằng ngày, 13:00–22:00",
  "ar": "يوميًا، من 13:00 إلى 22:00"
 },
 "Every day, 16:00–24:00": {
  "es": "Todos los días, de 16:00 a 24:00",
  "ca": "Cada dia, de 16:00 a 24:00",
  "fr": "Tous les jours, de 16 h à minuit",
  "de": "Jeden Tag, 16:00–24:00 Uhr",
  "it": "Ogni giorno, dalle 16:00 alle 24:00",
  "pt": "Todos os dias, das 16h às 24h",
  "ja": "毎日 16:00〜24:00",
  "zh": "每天 16:00–24:00",
  "ko": "매일 16:00~24:00",
  "hi": "हर दिन, 16:00–24:00",
  "id": "Setiap hari, 16.00–24.00",
  "tr": "Her gün, 16:00–24:00",
  "ru": "Ежедневно, 16:00–24:00",
  "vi": "Hằng ngày, 16:00–24:00",
  "ar": "يوميًا، من 16:00 إلى 24:00"
 },
 "Every day, 18:00–24:00": {
  "es": "Todos los días, de 18:00 a 24:00",
  "ca": "Cada dia, de 18:00 a 24:00",
  "fr": "Tous les jours, de 18 h à minuit",
  "de": "Jeden Tag, 18:00–24:00 Uhr",
  "it": "Ogni giorno, dalle 18:00 alle 24:00",
  "pt": "Todos os dias, das 18h às 24h",
  "ja": "毎日 18:00〜24:00",
  "zh": "每天 18:00–24:00",
  "ko": "매일 18:00~24:00",
  "hi": "हर दिन, 18:00–24:00",
  "id": "Setiap hari, 18.00–24.00",
  "tr": "Her gün, 18:00–24:00",
  "ru": "Ежедневно, 18:00–24:00",
  "vi": "Hằng ngày, 18:00–24:00",
  "ar": "يوميًا، من 18:00 إلى 24:00"
 },
 "Fire and rescue 116 · Police 105": {
  "es": "Bomberos y rescate 116 · Policía 105",
  "ca": "Bombers i rescat 116 · Policia 105",
  "fr": "Pompiers et secours 116 · Police 105",
  "de": "Feuerwehr und Rettung 116 · Polizei 105",
  "it": "Vigili del fuoco e soccorso 116 · Polizia 105",
  "pt": "Bombeiros e resgate 116 · Polícia 105",
  "ja": "消防・救助 116 · 警察 105",
  "zh": "消防救援 116 · 报警 105",
  "ko": "소방구조대 116 · 경찰 105",
  "hi": "अग्निशमन और बचाव 116 · पुलिस 105",
  "id": "Pemadam kebakaran dan penyelamatan 116 · Polisi 105",
  "tr": "İtfaiye ve kurtarma 116 · Polis 105",
  "ru": "Пожарно-спасательная служба 116 · Полиция 105",
  "vi": "Cứu hỏa và cứu nạn 116 · Cảnh sát 105",
  "ar": "الإطفاء والإنقاذ 116 · الشرطة 105"
 },
 "For people of all ages.": {
  "es": "Para personas de todas las edades.",
  "ca": "Per a persones de totes les edats.",
  "fr": "Pour les personnes de tout âge.",
  "de": "Für Menschen jeden Alters.",
  "it": "Per persone di tutte le età.",
  "pt": "Para pessoas de todas as idades.",
  "ja": "年齢を問わず、どなたでも相談できます。",
  "zh": "面向所有年龄段的人。",
  "ko": "나이와 관계없이 누구나 이용할 수 있어요.",
  "hi": "हर उम्र के लोगों के लिए।",
  "id": "Untuk semua usia.",
  "tr": "Her yaştan insan için.",
  "ru": "Для людей любого возраста.",
  "vi": "Dành cho mọi lứa tuổi.",
  "ar": "لجميع الأعمار."
 },
 "Free and anonymous, for people under 24.": {
  "es": "Gratuito y anónimo, para personas menores de 24 años.",
  "ca": "Gratuït i anònim, per a persones de menys de 24 anys.",
  "fr": "Gratuit et anonyme, pour les moins de 24 ans.",
  "de": "Kostenlos und anonym, für Menschen unter 24 Jahren.",
  "it": "Gratuito e anonimo, per chi ha meno di 24 anni.",
  "pt": "Gratuito e anónimo, para pessoas com menos de 24 anos.",
  "ja": "24歳未満の方のための、無料・匿名の相談窓口です。",
  "zh": "免费、匿名，面向未满 24 岁的儿童和年轻人。",
  "ko": "24세 미만을 위한 무료 익명 상담전화예요.",
  "hi": "मुफ़्त और गुमनाम, 24 साल से कम उम्र के लोगों के लिए।",
  "id": "Gratis dan anonim, untuk yang berusia di bawah 24 tahun.",
  "tr": "Ücretsiz ve anonim. 24 yaşın altındakiler için.",
  "ru": "Бесплатно и анонимно, для людей младше 24 лет.",
  "vi": "Miễn phí và ẩn danh, dành cho người dưới 24 tuổi.",
  "ar": "مجاني ودون الكشف عن هويتك، لمن تقلّ أعمارهم عن 24 عامًا."
 },
 "Free and anonymous, in Dutch.": {
  "es": "Gratuito y anónimo, en neerlandés.",
  "ca": "Gratuït i anònim, en neerlandès.",
  "fr": "Gratuit et anonyme, en néerlandais.",
  "de": "Kostenlos und anonym, auf Niederländisch.",
  "it": "Gratuito e anonimo, in neerlandese.",
  "pt": "Gratuito e anónimo, em neerlandês.",
  "ja": "無料・匿名で相談できます。オランダ語で対応しています。",
  "zh": "免费、匿名，提供荷兰语服务。",
  "ko": "네덜란드어로 무료 익명 상담을 받을 수 있어요.",
  "hi": "मुफ़्त और गुमनाम, डच में।",
  "id": "Gratis dan anonim, dalam bahasa Belanda.",
  "tr": "Ücretsiz ve anonim. Felemenkçe hizmet verir.",
  "ru": "Бесплатно и анонимно, на нидерландском языке.",
  "vi": "Miễn phí và ẩn danh, bằng tiếng Hà Lan.",
  "ar": "مجاني ودون الكشف عن هويتك، بالهولندية."
 },
 "Free and anonymous, in French.": {
  "es": "Gratuito y anónimo, en francés.",
  "ca": "Gratuït i anònim, en francès.",
  "fr": "Gratuit et anonyme, en français.",
  "de": "Kostenlos und anonym, auf Französisch.",
  "it": "Gratuito e anonimo, in francese.",
  "pt": "Gratuito e anónimo, em francês.",
  "ja": "無料・匿名で相談できます。フランス語で対応しています。",
  "zh": "免费、匿名，提供法语服务。",
  "ko": "프랑스어로 무료 익명 상담을 받을 수 있어요.",
  "hi": "मुफ़्त और गुमनाम, फ़्रेंच में।",
  "id": "Gratis dan anonim, dalam bahasa Prancis.",
  "tr": "Ücretsiz ve anonim. Fransızca hizmet verir.",
  "ru": "Бесплатно и анонимно, на французском языке.",
  "vi": "Miễn phí và ẩn danh, bằng tiếng Pháp.",
  "ar": "مجاني ودون الكشف عن هويتك، بالفرنسية."
 },
 "Free and anonymous, in Greek and English.": {
  "es": "Gratuito y anónimo, en griego e inglés.",
  "ca": "Gratuït i anònim, en grec i en anglès.",
  "fr": "Gratuit et anonyme, en grec et en anglais.",
  "de": "Kostenlos und anonym, auf Griechisch und Englisch.",
  "it": "Gratuito e anonimo, in greco e inglese.",
  "pt": "Gratuito e anónimo, em grego e inglês.",
  "ja": "無料・匿名で相談できます。ギリシャ語と英語で対応しています。",
  "zh": "免费、匿名，提供希腊语和英语服务。",
  "ko": "그리스어와 영어로 무료 익명 상담을 받을 수 있어요.",
  "hi": "मुफ़्त और गुमनाम, यूनानी और अंग्रेज़ी में।",
  "id": "Gratis dan anonim, dalam bahasa Yunani dan Inggris.",
  "tr": "Ücretsiz ve anonim. Yunanca ve İngilizce hizmet verir.",
  "ru": "Бесплатно и анонимно, на греческом и английском языках.",
  "vi": "Miễn phí và ẩn danh, bằng tiếng Hy Lạp và tiếng Anh.",
  "ar": "مجاني ودون الكشف عن هويتك، باليونانية والإنجليزية."
 },
 "Free and anonymous.": {
  "es": "Gratuito y anónimo.",
  "ca": "Gratuït i anònim.",
  "fr": "Gratuit et anonyme.",
  "de": "Kostenlos und anonym.",
  "it": "Gratuito e anonimo.",
  "pt": "Gratuito e anónimo.",
  "ja": "無料・匿名で相談できます。",
  "zh": "免费、匿名。",
  "ko": "무료로 익명 상담을 받을 수 있어요.",
  "hi": "मुफ़्त और गुमनाम।",
  "id": "Gratis dan anonim.",
  "tr": "Ücretsiz ve anonim.",
  "ru": "Бесплатно и анонимно.",
  "vi": "Miễn phí và ẩn danh.",
  "ar": "مجاني ودون الكشف عن هويتك."
 },
 "Free and anonymous. Also 0800 111 0 222 or 116 123.": {
  "es": "Gratuito y anónimo. También en el 0800 111 0 222 o el 116 123.",
  "ca": "Gratuït i anònim. També al 0800 111 0 222 o al 116 123.",
  "fr": "Gratuit et anonyme. Également au 0800 111 0 222 ou au 116 123.",
  "de": "Kostenlos und anonym. Auch unter 0800 111 0 222 oder 116 123.",
  "it": "Gratuito e anonimo. Anche ai numeri 0800 111 0 222 o 116 123.",
  "pt": "Gratuito e anónimo. Também podes ligar para o 0800 111 0 222 ou para o 116 123.",
  "ja": "無料・匿名で相談できます。0800 111 0 222 または 116 123 でもつながります。",
  "zh": "免费、匿名。也可拨打 0800 111 0 222 或 116 123。",
  "ko": "무료로 익명 상담을 받을 수 있어요. 0800 111 0 222 또는 116 123으로도 전화할 수 있어요.",
  "hi": "मुफ़्त और गुमनाम। आप 0800 111 0 222 या 116 123 पर भी कॉल कर सकते हैं।",
  "id": "Gratis dan anonim. Juga bisa dihubungi di 0800 111 0 222 atau 116 123.",
  "tr": "Ücretsiz ve anonim. 0800 111 0 222 veya 116 123 numaralarından da ulaşabilirsin.",
  "ru": "Бесплатно и анонимно. Также можно звонить по номеру 0800 111 0 222 или 116 123.",
  "vi": "Miễn phí và ẩn danh. Bạn cũng có thể gọi 0800 111 0 222 hoặc 116 123.",
  "ar": "مجاني ودون الكشف عن هويتك. ويمكنك أيضًا الاتصال بالرقم ‎0800 111 0 222 أو ‎116 123."
 },
 "Free and anonymous. Also 0917 800 1123 or 0919 056 0709.": {
  "es": "Gratuito y anónimo. También en el 0917 800 1123 o el 0919 056 0709.",
  "ca": "Gratuït i anònim. També al 0917 800 1123 o al 0919 056 0709.",
  "fr": "Gratuit et anonyme. Également au 0917 800 1123 ou au 0919 056 0709.",
  "de": "Kostenlos und anonym. Auch unter 0917 800 1123 oder 0919 056 0709.",
  "it": "Gratuito e anonimo. Anche ai numeri 0917 800 1123 o 0919 056 0709.",
  "pt": "Gratuito e anónimo. Também podes ligar para o 0917 800 1123 ou para o 0919 056 0709.",
  "ja": "無料・匿名で相談できます。0917 800 1123 または 0919 056 0709 でもつながります。",
  "zh": "免费、匿名。也可拨打 0917 800 1123 或 0919 056 0709。",
  "ko": "무료로 익명 상담을 받을 수 있어요. 0917 800 1123 또는 0919 056 0709로도 전화할 수 있어요.",
  "hi": "मुफ़्त और गुमनाम। आप 0917 800 1123 या 0919 056 0709 पर भी कॉल कर सकते हैं।",
  "id": "Gratis dan anonim. Juga bisa dihubungi di 0917 800 1123 atau 0919 056 0709.",
  "tr": "Ücretsiz ve anonim. 0917 800 1123 veya 0919 056 0709 numaralarından da ulaşabilirsin.",
  "ru": "Бесплатно и анонимно. Также можно звонить по номеру 0917 800 1123 или 0919 056 0709.",
  "vi": "Miễn phí và ẩn danh. Bạn cũng có thể gọi 0917 800 1123 hoặc 0919 056 0709.",
  "ar": "مجاني ودون الكشف عن هويتك. ويمكنك أيضًا الاتصال بالرقم ‎0917 800 1123 أو ‎0919 056 0709."
 },
 "Free and anonymous. Arabic: press 7. WhatsApp (Hebrew): 052-845-1201, 08:00–02:00.": {
  "es": "Gratuito y anónimo. En árabe: marca el 7. WhatsApp (en hebreo): 052-845-1201, de 08:00 a 02:00.",
  "ca": "Gratuït i anònim. En àrab: prem el 7. WhatsApp (en hebreu): 052-845-1201, de 8:00 a 2:00.",
  "fr": "Gratuit et anonyme. Pour l'arabe, tapez 7. WhatsApp (en hébreu) : 052-845-1201, de 8 h à 2 h du matin.",
  "de": "Kostenlos und anonym. Auf Arabisch: Taste 7. WhatsApp (auf Hebräisch): 052-845-1201, 08:00–02:00 Uhr.",
  "it": "Gratuito e anonimo. Per l'arabo, premi 7. WhatsApp (in ebraico): 052-845-1201, dalle 08:00 alle 02:00 di notte.",
  "pt": "Gratuito e anónimo. Em árabe: marca a opção 7. WhatsApp (em hebraico): 052-845-1201, das 8h às 2h da madrugada.",
  "ja": "無料・匿名で相談できます。アラビア語は 7 を押してください。WhatsApp（ヘブライ語）：052-845-1201（8:00〜翌2:00）。",
  "zh": "免费、匿名。阿拉伯语服务请按 7。WhatsApp（希伯来语）：052-845-1201，08:00–次日 02:00。",
  "ko": "무료로 익명 상담을 받을 수 있어요. 아랍어는 7번을 누르세요. WhatsApp(히브리어): 052-845-1201, 08:00~다음 날 02:00.",
  "hi": "मुफ़्त और गुमनाम। अरबी के लिए 7 दबाएँ। WhatsApp (हिब्रू): 052-845-1201, 08:00–02:00।",
  "id": "Gratis dan anonim. Bahasa Arab: tekan 7. WhatsApp (bahasa Ibrani): 052-845-1201, pukul 08.00–02.00.",
  "tr": "Ücretsiz ve anonim. Arapça için 7'yi tuşla. WhatsApp (İbranice): 052-845-1201, 08:00–02:00.",
  "ru": "Бесплатно и анонимно. На арабском: нажмите 7. WhatsApp (на иврите): 052-845-1201, 08:00–02:00.",
  "vi": "Miễn phí và ẩn danh. Tiếng Ả Rập: nhấn phím 7. WhatsApp (tiếng Do Thái): 052-845-1201, 08:00–02:00 sáng hôm sau.",
  "ar": "مجاني ودون الكشف عن هويتك. للعربية: اضغط 7. WhatsApp (بالعبرية): ‎052-845-1201، من 08:00 إلى 02:00."
 },
 "Free and anonymous. From abroad, use the chat on the website.": {
  "es": "Gratuito y anónimo. Desde el extranjero, usa el chat de su web.",
  "ca": "Gratuït i anònim. Des de l'estranger, fes servir el xat del lloc web.",
  "fr": "Gratuit et anonyme. Depuis l'étranger, utilisez le chat du site web.",
  "de": "Kostenlos und anonym. Aus dem Ausland nutze bitte den Chat auf der Website.",
  "it": "Gratuito e anonimo. Dall'estero, usa la chat sul sito web.",
  "pt": "Gratuito e anónimo. A partir do estrangeiro, usa o chat do site.",
  "ja": "無料・匿名で相談できます。海外からは、ウェブサイトのチャットをご利用ください。",
  "zh": "免费、匿名。如果你在国外，请使用网站上的在线聊天。",
  "ko": "무료로 익명 상담을 받을 수 있어요. 해외에서는 웹사이트의 채팅을 이용하세요.",
  "hi": "मुफ़्त और गुमनाम। विदेश से संपर्क करने के लिए वेबसाइट पर चैट का इस्तेमाल करें।",
  "id": "Gratis dan anonim. Dari luar negeri, gunakan chat di situs webnya.",
  "tr": "Ücretsiz ve anonim. Hollanda dışındaysan web sitesindeki canlı sohbeti kullan.",
  "ru": "Бесплатно и анонимно. Если вы за пределами Нидерландов, воспользуйтесь чатом на сайте.",
  "vi": "Miễn phí và ẩn danh. Nếu bạn ở nước ngoài, hãy dùng khung chat trên trang web.",
  "ar": "مجاني ودون الكشف عن هويتك. من الخارج، استخدم الدردشة على الموقع الإلكتروني."
 },
 "Free and confidential, in Arabic and English.": {
  "es": "Gratuito y confidencial, en árabe e inglés.",
  "ca": "Gratuït i confidencial, en àrab i en anglès.",
  "fr": "Gratuit et confidentiel, en arabe et en anglais.",
  "de": "Kostenlos und vertraulich, auf Arabisch und Englisch.",
  "it": "Gratuito e riservato, in arabo e inglese.",
  "pt": "Gratuito e confidencial, em árabe e inglês.",
  "ja": "無料で、秘密は守られます。アラビア語と英語で対応しています。",
  "zh": "免费、保密，提供阿拉伯语和英语服务。",
  "ko": "무료이고 비밀이 보장돼요. 아랍어와 영어로 상담할 수 있어요.",
  "hi": "मुफ़्त और गोपनीय, अरबी और अंग्रेज़ी में।",
  "id": "Gratis dan rahasia, dalam bahasa Arab dan Inggris.",
  "tr": "Ücretsiz ve gizli. Arapça ve İngilizce hizmet verir.",
  "ru": "Бесплатно и конфиденциально, на арабском и английском языках.",
  "vi": "Miễn phí và bảo mật, bằng tiếng Ả Rập và tiếng Anh.",
  "ar": "مجاني وسرّي، بالعربية والإنجليزية."
 },
 "Free and confidential.": {
  "es": "Gratuito y confidencial.",
  "ca": "Gratuït i confidencial.",
  "fr": "Gratuit et confidentiel.",
  "de": "Kostenlos und vertraulich.",
  "it": "Gratuito e riservato.",
  "pt": "Gratuito e confidencial.",
  "ja": "無料で、秘密は守られます。",
  "zh": "免费、保密。",
  "ko": "무료이고 비밀이 보장돼요.",
  "hi": "मुफ़्त और गोपनीय।",
  "id": "Gratis dan rahasia.",
  "tr": "Ücretsiz ve gizli.",
  "ru": "Бесплатно и конфиденциально.",
  "vi": "Miễn phí và bảo mật.",
  "ar": "مجاني وسرّي."
 },
 "Free and confidential. You can also text 1737.": {
  "es": "Gratuito y confidencial. También puedes enviar un SMS al 1737.",
  "ca": "Gratuït i confidencial. També pots enviar un SMS al 1737.",
  "fr": "Gratuit et confidentiel. Vous pouvez aussi envoyer un SMS au 1737.",
  "de": "Kostenlos und vertraulich. Du kannst auch eine SMS an 1737 schreiben.",
  "it": "Gratuito e riservato. Puoi anche inviare un SMS al 1737.",
  "pt": "Gratuito e confidencial. Também podes enviar SMS para o 1737.",
  "ja": "無料で、秘密は守られます。1737 に SMS を送ることもできます。",
  "zh": "免费、保密。也可发送短信至 1737。",
  "ko": "무료이고 비밀이 보장돼요. 1737로 문자를 보낼 수도 있어요.",
  "hi": "मुफ़्त और गोपनीय। आप 1737 पर SMS भी भेज सकते हैं।",
  "id": "Gratis dan rahasia. Kamu juga bisa mengirim SMS ke 1737.",
  "tr": "Ücretsiz ve gizli. 1737'ye SMS de gönderebilirsin.",
  "ru": "Бесплатно и конфиденциально. Можно также отправить SMS на номер 1737.",
  "vi": "Miễn phí và bảo mật. Bạn cũng có thể nhắn tin đến số 1737.",
  "ar": "مجاني وسرّي. يمكنك أيضًا إرسال رسالة نصية إلى 1737."
 },
 "Free and confidential. You can also text 988. Spanish: press 2. Veterans: press 1.": {
  "es": "Gratuito y confidencial. También puedes enviar un SMS al 988. En español: marca el 2. Veteranos militares: marca el 1.",
  "ca": "Gratuït i confidencial. També pots enviar un SMS al 988. En espanyol: prem el 2. Veterans de l'exèrcit: prem l'1.",
  "fr": "Gratuit et confidentiel. Vous pouvez aussi envoyer un SMS au 988. Pour l'espagnol, tapez 2. Pour les anciens combattants, tapez 1.",
  "de": "Kostenlos und vertraulich. Du kannst auch eine SMS an 988 schreiben. Auf Spanisch: Taste 2. Für Veteraninnen und Veteranen: Taste 1.",
  "it": "Gratuito e riservato. Puoi anche inviare un SMS al 988. Per lo spagnolo, premi 2. Per i veterani delle forze armate, premi 1.",
  "pt": "Gratuito e confidencial. Também podes enviar SMS para o 988. Em espanhol: marca a opção 2. Veteranos das Forças Armadas: marca a opção 1.",
  "ja": "無料で、秘密は守られます。988 に SMS を送ることもできます。スペイン語は 2、退役軍人の方は 1 を押してください。",
  "zh": "免费、保密。也可发送短信至 988。西班牙语服务请按 2。退伍军人请按 1。",
  "ko": "무료이고 비밀이 보장돼요. 988로 문자를 보낼 수도 있어요. 스페인어는 2번, 퇴역 군인은 1번을 누르세요.",
  "hi": "मुफ़्त और गोपनीय। आप 988 पर SMS भी भेज सकते हैं। स्पेनिश के लिए 2 दबाएँ। पूर्व सैनिकों के लिए 1 दबाएँ।",
  "id": "Gratis dan rahasia. Kamu juga bisa mengirim SMS ke 988. Bahasa Spanyol: tekan 2. Veteran: tekan 1.",
  "tr": "Ücretsiz ve gizli. 988'e SMS de gönderebilirsin. İspanyolca için 2'yi, gaziler için 1'i tuşla.",
  "ru": "Бесплатно и конфиденциально. Можно также отправить SMS на номер 988. На испанском: нажмите 2. Для ветеранов: нажмите 1.",
  "vi": "Miễn phí và bảo mật. Bạn cũng có thể nhắn tin đến số 988. Tiếng Tây Ban Nha: nhấn phím 2. Cựu chiến binh: nhấn phím 1.",
  "ar": "مجاني وسرّي. يمكنك أيضًا إرسال رسالة نصية إلى 988. للإسبانية: اضغط 2. للمحاربين القدامى: اضغط 1."
 },
 "Free from any phone.": {
  "es": "Llamada gratuita desde cualquier teléfono.",
  "ca": "Trucada gratuïta des de qualsevol telèfon.",
  "fr": "Appel gratuit depuis n'importe quel téléphone.",
  "de": "Kostenlos von jedem Telefon aus.",
  "it": "Chiamata gratuita da qualsiasi telefono.",
  "pt": "Gratuito a partir de qualquer telefone.",
  "ja": "どの電話からでも通話無料です。",
  "zh": "任何电话均可免费拨打。",
  "ko": "어느 전화로 걸어도 무료예요.",
  "hi": "किसी भी फ़ोन से कॉल मुफ़्त है।",
  "id": "Gratis dari telepon mana pun.",
  "tr": "Her telefondan ücretsiz arayabilirsin.",
  "ru": "Бесплатно с любого телефона.",
  "vi": "Gọi miễn phí từ mọi điện thoại.",
  "ar": "الاتصال مجاني من أي هاتف."
 },
 "Free from mobiles. You can also text 0477 13 11 14.": {
  "es": "Llamada gratuita desde el móvil. También puedes enviar un SMS al 0477 13 11 14.",
  "ca": "Trucada gratuïta des de mòbils. També pots enviar un SMS al 0477 13 11 14.",
  "fr": "Appel gratuit depuis un mobile. Vous pouvez aussi envoyer un SMS au 0477 13 11 14.",
  "de": "Kostenlos vom Handy aus. Du kannst auch eine SMS an 0477 13 11 14 schreiben.",
  "it": "Chiamata gratuita da cellulare. Puoi anche inviare un SMS al numero 0477 13 11 14.",
  "pt": "Gratuito a partir de telemóveis. Também podes enviar SMS para o 0477 13 11 14.",
  "ja": "携帯電話からは通話無料です。0477 13 11 14 に SMS を送ることもできます。",
  "zh": "用手机拨打免费。也可发送短信至 0477 13 11 14。",
  "ko": "휴대전화로 걸면 무료예요. 0477 13 11 14로 문자를 보낼 수도 있어요.",
  "hi": "मोबाइल से कॉल मुफ़्त है। आप 0477 13 11 14 पर SMS भी भेज सकते हैं।",
  "id": "Gratis dari ponsel. Kamu juga bisa mengirim SMS ke 0477 13 11 14.",
  "tr": "Cep telefonlarından ücretsiz. 0477 13 11 14 numarasına SMS de gönderebilirsin.",
  "ru": "Бесплатно с мобильных телефонов. Можно также отправить SMS на номер 0477 13 11 14.",
  "vi": "Gọi miễn phí từ điện thoại di động. Bạn cũng có thể nhắn tin đến số 0477 13 11 14.",
  "ar": "الاتصال مجاني من الهواتف المحمولة. يمكنك أيضًا إرسال رسالة نصية إلى ‎0477 13 11 14."
 },
 "Free public mental health line. If no one answers, call 123.": {
  "es": "Línea pública y gratuita de salud mental. Si nadie contesta, llama al 123.",
  "ca": "Línia pública i gratuïta de salut mental. Si no et responen, truca al 123.",
  "fr": "Ligne publique et gratuite de santé mentale. Si personne ne répond, appelez le 123.",
  "de": "Kostenloses öffentliches Hilfetelefon für psychische Gesundheit. Wenn niemand abnimmt, ruf 123 an.",
  "it": "Linea pubblica e gratuita per la salute mentale. Se nessuno risponde, chiama il 123.",
  "pt": "Linha pública e gratuita de saúde mental. Se ninguém atender, liga para o 123.",
  "ja": "公的機関による、無料のこころの健康相談電話です。つながらないときは 123 に電話してください。",
  "zh": "免费的公共心理健康热线。如果无人接听，请拨打 123。",
  "ko": "무료 공공 정신건강 상담전화예요. 아무도 받지 않으면 123에 전화하세요.",
  "hi": "मुफ़्त सरकारी मानसिक स्वास्थ्य हेल्पलाइन। अगर कोई फ़ोन न उठाए, तो 123 पर कॉल करें।",
  "id": "Layanan telepon kesehatan jiwa publik yang gratis. Jika tidak ada yang mengangkat, hubungi 123.",
  "tr": "Ücretsiz, kamuya ait ruh sağlığı hattı. Yanıt veren olmazsa 123'ü ara.",
  "ru": "Бесплатная государственная горячая линия по вопросам психического здоровья. Если никто не ответит, звоните по номеру 123.",
  "vi": "Đường dây nóng sức khỏe tâm thần miễn phí của nhà nước. Nếu không ai nghe máy, hãy gọi 123.",
  "ar": "خط عام ومجاني للصحة النفسية. إذا لم يردّ أحد، اتصل بالرقم 123."
 },
 "Free to call, in English and French. You can also text 988.": {
  "es": "Llamada gratuita, en inglés y francés. También puedes enviar un SMS al 988.",
  "ca": "Trucada gratuïta, en anglès i en francès. També pots enviar un SMS al 988.",
  "fr": "Appel gratuit, en anglais et en français. Vous pouvez aussi envoyer un SMS au 988.",
  "de": "Kostenlos erreichbar, auf Englisch und Französisch. Du kannst auch eine SMS an 988 schreiben.",
  "it": "Chiamata gratuita, in inglese e francese. Puoi anche inviare un SMS al 988.",
  "pt": "Chamada gratuita, em inglês e francês. Também podes enviar SMS para o 988.",
  "ja": "通話無料です。英語とフランス語で対応しています。988 に SMS を送ることもできます。",
  "zh": "免费拨打，提供英语和法语服务。也可发送短信至 988。",
  "ko": "영어와 프랑스어로 무료 전화 상담을 받을 수 있어요. 988로 문자를 보낼 수도 있어요.",
  "hi": "मुफ़्त कॉल, अंग्रेज़ी और फ़्रेंच में। आप 988 पर SMS भी भेज सकते हैं।",
  "id": "Panggilan gratis, dalam bahasa Inggris dan Prancis. Kamu juga bisa mengirim SMS ke 988.",
  "tr": "Arama ücretsiz; İngilizce ve Fransızca hizmet verir. 988'e SMS de gönderebilirsin.",
  "ru": "Звонок бесплатный, помощь на английском и французском языках. Можно также отправить SMS на номер 988.",
  "vi": "Gọi miễn phí, bằng tiếng Anh và tiếng Pháp. Bạn cũng có thể nhắn tin đến số 988.",
  "ar": "الاتصال مجاني، بالإنجليزية والفرنسية. يمكنك أيضًا إرسال رسالة نصية إلى 988."
 },
 "Free, anonymous chat on the website. WhatsApp: 055-957-1399.": {
  "es": "Chat gratuito y anónimo en su web. WhatsApp: 055-957-1399.",
  "ca": "Xat gratuït i anònim al lloc web. WhatsApp: 055-957-1399.",
  "fr": "Chat gratuit et anonyme sur le site web. WhatsApp : 055-957-1399.",
  "de": "Kostenloser, anonymer Chat auf der Website. WhatsApp: 055-957-1399.",
  "it": "Chat gratuita e anonima sul sito web. WhatsApp: 055-957-1399.",
  "pt": "Chat gratuito e anónimo no site. WhatsApp: 055-957-1399.",
  "ja": "ウェブサイトで、無料・匿名のチャット相談ができます。WhatsApp：055-957-1399。",
  "zh": "网站上提供免费、匿名的在线聊天。WhatsApp：055-957-1399。",
  "ko": "웹사이트에서 무료 익명 채팅 상담을 받을 수 있어요. WhatsApp: 055-957-1399.",
  "hi": "वेबसाइट पर मुफ़्त, गुमनाम चैट। WhatsApp: 055-957-1399।",
  "id": "Chat gratis dan anonim di situs webnya. WhatsApp: 055-957-1399.",
  "tr": "Web sitesinde ücretsiz ve anonim canlı sohbet. WhatsApp: 055-957-1399.",
  "ru": "Бесплатный анонимный чат на сайте. WhatsApp: 055-957-1399.",
  "vi": "Chat miễn phí và ẩn danh trên trang web. WhatsApp: 055-957-1399.",
  "ar": "دردشة مجانية على الموقع الإلكتروني دون الكشف عن هويتك. WhatsApp: ‎055-957-1399."
 },
 "Free, by call or WhatsApp.": {
  "es": "Gratuito, por llamada o WhatsApp.",
  "ca": "Gratuït, per telèfon o per WhatsApp.",
  "fr": "Gratuit, par téléphone ou WhatsApp.",
  "de": "Kostenlos, per Anruf oder WhatsApp.",
  "it": "Gratuito, per telefono o WhatsApp.",
  "pt": "Gratuito, por telefone ou WhatsApp.",
  "ja": "電話でも WhatsApp でも、無料で相談できます。",
  "zh": "免费，可通过电话或 WhatsApp 联系。",
  "ko": "전화나 WhatsApp으로 무료 상담을 받을 수 있어요.",
  "hi": "मुफ़्त, कॉल या WhatsApp के ज़रिए।",
  "id": "Gratis, lewat telepon atau WhatsApp.",
  "tr": "Ücretsiz; arayarak ya da WhatsApp üzerinden ulaşabilirsin.",
  "ru": "Бесплатно, по телефону или в WhatsApp.",
  "vi": "Miễn phí, qua cuộc gọi hoặc WhatsApp.",
  "ar": "مجاني، عبر الاتصال أو WhatsApp."
 },
 "Free, confidential helplines in your country and language.": {
  "es": "Líneas de ayuda gratuitas y confidenciales en tu país y en tu idioma.",
  "ca": "Línies d'ajuda gratuïtes i confidencials al teu país i en el teu idioma.",
  "fr": "Lignes d'écoute gratuites et confidentielles dans votre pays et dans votre langue.",
  "de": "Kostenlose, vertrauliche Hilfetelefone in deinem Land und in deiner Sprache.",
  "it": "Linee di ascolto gratuite e riservate nel tuo paese e nella tua lingua.",
  "pt": "Linhas de apoio gratuitas e confidenciais no teu país e na tua língua.",
  "ja": "お住まいの国で、あなたの言語で利用できる、無料で秘密厳守の相談窓口。",
  "zh": "你所在国家的免费、保密求助热线，可用你的语言沟通。",
  "ko": "계신 나라에서, 사용하시는 언어로 이용할 수 있는 무료·비밀 보장 상담전화.",
  "hi": "आपके देश में, आपकी भाषा में निःशुल्क और गोपनीय हेल्पलाइन।",
  "id": "Saluran bantuan gratis dan terjamin kerahasiaannya, di negaramu dan dalam bahasamu.",
  "tr": "Ülkende ve kendi dilinde ücretsiz ve gizli destek hatları.",
  "ru": "Бесплатные и конфиденциальные телефоны доверия в вашей стране и на вашем языке.",
  "vi": "Các đường dây hỗ trợ miễn phí và bảo mật tại quốc gia của bạn, bằng ngôn ngữ của bạn.",
  "ar": "خطوط مساعدة مجانية وسرية في بلدك وبلغتك."
 },
 "Free, confidential, run by the Ministry of Health.": {
  "es": "Servicio público, gratuito y confidencial.",
  "ca": "Gratuït, confidencial i a càrrec del Ministeri de Sanitat.",
  "fr": "Ligne gratuite et confidentielle du ministère de la Santé.",
  "de": "Kostenloses, vertrauliches Angebot des Gesundheitsministeriums.",
  "it": "Servizio gratuito e riservato del Ministero della Salute.",
  "pt": "Linha gratuita e confidencial do Ministério da Saúde.",
  "ja": "無料で、秘密は守られます。保健省が運営しています。",
  "zh": "免费、保密，由卫生部运营。",
  "ko": "무료이고 비밀이 보장돼요. 보건부에서 운영해요.",
  "hi": "मुफ़्त, गोपनीय, स्वास्थ्य मंत्रालय द्वारा संचालित।",
  "id": "Gratis dan rahasia, dikelola oleh Kementerian Kesehatan.",
  "tr": "Sağlık Bakanlığının ücretsiz ve gizli hattı.",
  "ru": "Бесплатная и конфиденциальная горячая линия Министерства здравоохранения.",
  "vi": "Miễn phí, bảo mật, do Bộ Y tế vận hành.",
  "ar": "مجاني وسرّي، وتديره وزارة الصحة."
 },
 "Free, for adults in crisis.": {
  "es": "Gratuito, para personas adultas en crisis.",
  "ca": "Gratuït, per a persones adultes en crisi.",
  "fr": "Gratuit, pour les adultes en situation de crise.",
  "de": "Kostenlos, für Erwachsene in Krisensituationen.",
  "it": "Gratuito, per adulti in situazioni di crisi.",
  "pt": "Gratuito, para adultos em crise.",
  "ja": "こころの危機にある大人のための、無料の相談窓口です。",
  "zh": "免费，面向正处于心理危机中的成年人。",
  "ko": "위기를 겪고 있는 성인을 위한 무료 상담전화예요.",
  "hi": "मुफ़्त, संकट से गुज़र रहे वयस्कों के लिए।",
  "id": "Gratis, untuk orang dewasa yang sedang mengalami krisis.",
  "tr": "Kriz yaşayan yetişkinler için ücretsiz destek.",
  "ru": "Бесплатно, для взрослых в кризисной ситуации.",
  "vi": "Miễn phí, dành cho người trưởng thành đang gặp khủng hoảng.",
  "ar": "مجاني، للبالغين الذين يمرّون بأزمة."
 },
 "Free, for young people aged 5 to 29. Text CONNECT to 686868.": {
  "es": "Gratuito, para niños y jóvenes de 5 a 29 años. Envía CONNECT por SMS al 686868.",
  "ca": "Gratuït, per a infants i joves de 5 a 29 anys. Envia un SMS amb la paraula CONNECT al 686868.",
  "fr": "Gratuit, pour les jeunes de 5 à 29 ans. Envoyez PARLER (ou CONNECT) par SMS au 686868.",
  "de": "Kostenlos, für Kinder und junge Menschen von 5 bis 29 Jahren. Schreib CONNECT per SMS an 686868.",
  "it": "Gratuito, per bambini e giovani dai 5 ai 29 anni. Invia un SMS con la parola CONNECT al numero 686868.",
  "pt": "Gratuito, para crianças e jovens dos 5 aos 29 anos. Envia a palavra CONNECT por SMS para o 686868.",
  "ja": "5〜29歳の子ども・若者のための、無料の相談窓口です。SMS なら 686868 に「CONNECT」と送ってください。",
  "zh": "免费，面向 5 至 29 岁的儿童和年轻人。编辑短信 CONNECT 发送至 686868。",
  "ko": "5세부터 29세까지 아동, 청소년, 청년을 위한 무료 상담전화예요. 686868로 CONNECT라고 문자를 보내세요.",
  "hi": "मुफ़्त, 5 से 29 साल के बच्चों और युवाओं के लिए। 686868 पर CONNECT लिखकर SMS भेजें।",
  "id": "Gratis, untuk anak dan anak muda berusia 5 hingga 29 tahun. Kirim SMS berisi CONNECT ke 686868.",
  "tr": "5 ile 29 yaş arası çocuk ve gençler için ücretsiz. CONNECT yazıp 686868'e SMS gönder.",
  "ru": "Бесплатно, для детей и молодёжи от 5 до 29 лет. Отправьте SMS со словом CONNECT на номер 686868.",
  "vi": "Miễn phí, dành cho trẻ em và người trẻ từ 5 đến 29 tuổi. Nhắn tin CONNECT đến số 686868.",
  "ar": "مجاني، للأطفال والشباب من 5 إلى 29 عامًا. أرسل كلمة CONNECT في رسالة نصية إلى 686868."
 },
 "Free, in English.": {
  "es": "Gratuito, en inglés.",
  "ca": "Gratuït, en anglès.",
  "fr": "Gratuit, en anglais.",
  "de": "Kostenlos, auf Englisch.",
  "it": "Gratuito, in inglese.",
  "pt": "Gratuito, em inglês.",
  "ja": "無料です。英語で対応しています。",
  "zh": "免费，提供英语服务。",
  "ko": "영어로 무료 상담을 받을 수 있어요.",
  "hi": "मुफ़्त, अंग्रेज़ी में।",
  "id": "Gratis, dalam bahasa Inggris.",
  "tr": "Ücretsiz. İngilizce hizmet verir.",
  "ru": "Бесплатно, на английском языке.",
  "vi": "Miễn phí, bằng tiếng Anh.",
  "ar": "مجاني، بالإنجليزية."
 },
 "Free, run by the Ministry of Health.": {
  "es": "Servicio público y gratuito.",
  "ca": "Gratuït, a càrrec del Ministeri de Salut.",
  "fr": "Ligne gratuite du ministère de la Santé.",
  "de": "Kostenloses Angebot des Gesundheitsministeriums.",
  "it": "Servizio gratuito del Ministero della Salute.",
  "pt": "Linha gratuita do Ministério da Saúde.",
  "ja": "無料です。保健省が運営しています。",
  "zh": "免费，由卫生部运营。",
  "ko": "무료예요. 보건 당국에서 운영해요.",
  "hi": "मुफ़्त, स्वास्थ्य मंत्रालय द्वारा संचालित।",
  "id": "Gratis, dikelola oleh Kementerian Kesehatan.",
  "tr": "Sağlık Bakanlığının ücretsiz hattı.",
  "ru": "Бесплатная горячая линия Министерства здравоохранения.",
  "vi": "Miễn phí, do Bộ Y tế vận hành.",
  "ar": "مجاني، وتديره وزارة الصحة."
 },
 "Free, run by the Ministry of Health. 20 Indian languages. They may call you back.": {
  "es": "Servicio gratuito del Ministerio de Sanidad. En 20 idiomas de la India. Puede que te devuelvan la llamada.",
  "ca": "Gratuït, a càrrec del Ministeri de Salut. En 20 llengües de l'Índia. És possible que et tornin la trucada.",
  "fr": "Ligne gratuite du ministère de la Santé. En 20 langues indiennes. Il se peut qu'on vous rappelle.",
  "de": "Kostenloses Angebot des Gesundheitsministeriums. In 20 indischen Sprachen. Möglicherweise wirst du zurückgerufen.",
  "it": "Servizio gratuito del Ministero della Salute. In 20 lingue indiane. Potrebbero richiamarti.",
  "pt": "Linha gratuita do Ministério da Saúde. Em 20 línguas indianas. Podem ligar-te de volta.",
  "ja": "無料です。保健省が運営しています。インドの20言語で対応しています。折り返し電話がかかってくることがあります。",
  "zh": "免费，由卫生部运营。提供 20 种印度语言服务。工作人员可能会给你回电。",
  "ko": "무료예요. 보건부에서 운영해요. 인도의 20개 언어로 상담할 수 있어요. 상담원이 다시 전화해 줄 수도 있어요.",
  "hi": "मुफ़्त, स्वास्थ्य मंत्रालय द्वारा संचालित। 20 भारतीय भाषाओं में। हो सकता है वे आपको वापस कॉल करें।",
  "id": "Gratis, dikelola oleh Kementerian Kesehatan. Tersedia dalam 20 bahasa India. Mereka mungkin akan meneleponmu kembali.",
  "tr": "Sağlık Bakanlığının ücretsiz hattı. Hindistan'da konuşulan 20 dilde hizmet verir. Seni geri arayabilirler.",
  "ru": "Бесплатная горячая линия Министерства здравоохранения. Помощь на 20 языках Индии. Вам могут перезвонить.",
  "vi": "Miễn phí, do Bộ Y tế vận hành. Hỗ trợ 20 ngôn ngữ của Ấn Độ. Họ có thể gọi lại cho bạn.",
  "ar": "مجاني، وتديره وزارة الصحة. متاح بـ20 لغة من لغات الهند. وقد يعاودون الاتصال بك."
 },
 "Free, run by the Ministry of Health. Call 119 and press 8.": {
  "es": "Servicio gratuito del Ministerio de Sanidad. Llama al 119 y marca el 8.",
  "ca": "Gratuït, a càrrec del Ministeri de Salut. Truca al 119 i prem el 8.",
  "fr": "Ligne gratuite du ministère de la Santé. Appelez le 119 et tapez 8.",
  "de": "Kostenloses Angebot des Gesundheitsministeriums. Ruf 119 an und drück die Taste 8.",
  "it": "Servizio gratuito del Ministero della Salute. Chiama il 119 e premi 8.",
  "pt": "Linha gratuita do Ministério da Saúde. Liga para o 119 e marca a opção 8.",
  "ja": "無料です。保健省が運営しています。119 に電話して 8 を押してください。",
  "zh": "免费，由卫生部运营。拨打 119 后按 8。",
  "ko": "무료예요. 보건부에서 운영해요. 119에 전화한 뒤 8번을 누르세요.",
  "hi": "मुफ़्त, स्वास्थ्य मंत्रालय द्वारा संचालित। 119 पर कॉल करें और 8 दबाएँ।",
  "id": "Gratis, dikelola oleh Kementerian Kesehatan. Hubungi 119, lalu tekan 8.",
  "tr": "Sağlık Bakanlığının ücretsiz hattı. 119'u ara ve 8'i tuşla.",
  "ru": "Бесплатная горячая линия Министерства здравоохранения. Позвоните по номеру 119 и нажмите 8.",
  "vi": "Miễn phí, do Bộ Y tế vận hành. Gọi 119 rồi nhấn phím 8.",
  "ar": "مجاني، وتديره وزارة الصحة. اتصل بالرقم 119 واضغط 8."
 },
 "Free, run by the Ministry of Health. Dial *4141 from a mobile phone.": {
  "es": "Servicio gratuito del Ministerio de Salud. Marca el *4141 desde un teléfono móvil.",
  "ca": "Gratuït, a càrrec del Ministeri de Salut. Marca el *4141 des d'un mòbil.",
  "fr": "Ligne gratuite du ministère de la Santé. Composez le *4141 depuis un téléphone mobile.",
  "de": "Kostenloses Angebot des Gesundheitsministeriums. Wähl vom Handy aus *4141.",
  "it": "Servizio gratuito del Ministero della Salute. Dal cellulare, componi il numero *4141.",
  "pt": "Linha gratuita do Ministério da Saúde. A partir de um telemóvel, liga para o *4141.",
  "ja": "無料です。保健省が運営しています。携帯電話から *4141 にかけてください。",
  "zh": "免费，由卫生部运营。请用手机拨打 *4141。",
  "ko": "무료예요. 보건부에서 운영해요. 휴대전화로 *4141에 전화하세요.",
  "hi": "मुफ़्त, स्वास्थ्य मंत्रालय द्वारा संचालित। मोबाइल फ़ोन से *4141 डायल करें।",
  "id": "Gratis, dikelola oleh Kementerian Kesehatan. Hubungi *4141 dari ponsel.",
  "tr": "Sağlık Bakanlığının ücretsiz hattı. Cep telefonundan *4141'i tuşla.",
  "ru": "Бесплатная горячая линия Министерства здравоохранения. Наберите *4141 с мобильного телефона.",
  "vi": "Miễn phí, do Bộ Y tế vận hành. Gọi *4141 từ điện thoại di động.",
  "ar": "مجاني، وتديره وزارة الصحة. اطلب ‎*4141 من هاتف محمول."
 },
 "Free, run by the Ministry of Health. Mental health: press 5 (or 3, then 5).": {
  "es": "Servicio gratuito del Ministerio de Salud. Para salud mental, marca el 5 (o el 3 y después el 5).",
  "ca": "Gratuït, a càrrec del Ministeri de Salut. Salut mental: prem el 5 (o el 3 i després el 5).",
  "fr": "Ligne gratuite du ministère de la Santé. Pour la santé mentale, tapez 5 (ou 3, puis 5).",
  "de": "Kostenloses Angebot des Gesundheitsministeriums. Psychische Gesundheit: Taste 5 (oder 3, dann 5).",
  "it": "Servizio gratuito del Ministero della Salute. Per la salute mentale, premi 5 (oppure 3 e poi 5).",
  "pt": "Linha gratuita do Ministério da Saúde. Saúde mental: marca a opção 5 (ou a 3 e depois a 5).",
  "ja": "無料です。保健省が運営しています。こころの相談は 5（または 3 のあと 5）を押してください。",
  "zh": "免费，由卫生部运营。心理健康服务请按 5（或先按 3 再按 5）。",
  "ko": "무료예요. 보건부에서 운영해요. 정신건강 상담은 5번(또는 3번 다음 5번)을 누르세요.",
  "hi": "मुफ़्त, स्वास्थ्य मंत्रालय द्वारा संचालित। मानसिक स्वास्थ्य के लिए 5 दबाएँ (या 3, फिर 5)।",
  "id": "Gratis, dikelola oleh Kementerian Kesehatan. Kesehatan jiwa: tekan 5 (atau 3, lalu 5).",
  "tr": "Sağlık Bakanlığının ücretsiz hattı. Ruh sağlığı için 5'i tuşla (ya da önce 3'ü, sonra 5'i).",
  "ru": "Бесплатная горячая линия Министерства здравоохранения. По вопросам психического здоровья нажмите 5 (или 3, затем 5).",
  "vi": "Miễn phí, do Bộ Y tế vận hành. Sức khỏe tâm thần: nhấn phím 5 (hoặc phím 3, rồi phím 5).",
  "ar": "مجاني، وتديره وزارة الصحة. للصحة النفسية: اضغط 5 (أو 3 ثم 5)."
 },
 "Free.": {
  "es": "Gratuito.",
  "ca": "Gratuït.",
  "fr": "Gratuit.",
  "de": "Kostenlos.",
  "it": "Gratuito.",
  "pt": "Gratuito.",
  "ja": "無料です。",
  "zh": "免费。",
  "ko": "무료예요.",
  "hi": "मुफ़्त।",
  "id": "Gratis.",
  "tr": "Ücretsiz.",
  "ru": "Бесплатно.",
  "vi": "Miễn phí.",
  "ar": "مجاني."
 },
 "Free. English and other languages: press 2 (10:00–22:00). If you feel suicidal: press 5.": {
  "es": "Gratuito. En inglés y otros idiomas: marca el 2 (de 10:00 a 22:00). Si tienes pensamientos de suicidio: marca el 5.",
  "ca": "Gratuït. En anglès i altres idiomes: prem el 2 (de 10:00 a 22:00). Si tens pensaments de suïcidi, prem el 5.",
  "fr": "Gratuit. Pour l'anglais et d'autres langues, tapez 2 (de 10 h à 22 h). Si vous avez des idées suicidaires, tapez 5.",
  "de": "Kostenlos. Auf Englisch und in anderen Sprachen: Taste 2 (10:00–22:00 Uhr). Wenn du Suizidgedanken hast: Taste 5.",
  "it": "Gratuito. Per l'inglese e altre lingue, premi 2 (dalle 10:00 alle 22:00). Se hai pensieri suicidi, premi 5.",
  "pt": "Gratuito. Em inglês e noutras línguas: marca a opção 2 (das 10h às 22h). Se tens pensamentos suicidas, marca a opção 5.",
  "ja": "無料です。英語などの外国語は 2 を押してください（10:00〜22:00）。死にたいほどつらいときは 5 を押してください。",
  "zh": "免费。英语及其他语言服务请按 2（10:00–22:00）。如果你有自杀的念头，请按 5。",
  "ko": "무료예요. 영어 등 다른 언어는 2번을 누르세요(10:00~22:00). 죽고 싶을 만큼 힘들다면 5번을 누르세요.",
  "hi": "मुफ़्त। अंग्रेज़ी और अन्य भाषाओं के लिए 2 दबाएँ (10:00–22:00)। अगर आपके मन में आत्महत्या के विचार आ रहे हैं, तो 5 दबाएँ।",
  "id": "Gratis. Bahasa Inggris dan bahasa lain: tekan 2 (10.00–22.00). Jika kamu punya pikiran untuk mengakhiri hidup: tekan 5.",
  "tr": "Ücretsiz. İngilizce ve diğer diller için 2'yi tuşla (10:00–22:00). İntihar düşüncelerin varsa 5'i tuşla.",
  "ru": "Бесплатно. На английском и других языках: нажмите 2 (10:00–22:00). Если вы думаете о самоубийстве, нажмите 5.",
  "vi": "Miễn phí. Tiếng Anh và các ngôn ngữ khác: nhấn phím 2 (10:00–22:00). Nếu bạn có ý nghĩ tự tử: nhấn phím 5.",
  "ar": "مجاني. للإنجليزية ولغات أخرى: اضغط 2 (من 10:00 إلى 22:00). إذا راودتك أفكار انتحارية: اضغط 5."
 },
 "Free. Suicide and self-harm support. Text HELP to 51444 (standard SMS rates).": {
  "es": "Gratuito. Apoyo si tienes pensamientos de suicidio o te autolesionas. Envía HELP por SMS al 51444 (coste de un SMS normal).",
  "ca": "Gratuït. Suport davant el risc de suïcidi i les autolesions. Envia un SMS amb la paraula HELP al 51444 (al preu habitual d'un SMS).",
  "fr": "Gratuit. Soutien en cas d'idées suicidaires ou d'automutilation. Envoyez HELP par SMS au 51444 (prix d'un SMS standard).",
  "de": "Kostenlos. Hilfe bei Suizidgedanken und Selbstverletzung. Schreib HELP per SMS an 51444 (zum normalen SMS-Tarif).",
  "it": "Gratuito. Sostegno in caso di pensieri suicidi e autolesionismo. Invia un SMS con la parola HELP al numero 51444 (al costo di un normale SMS).",
  "pt": "Gratuito. Apoio em caso de risco de suicídio ou autolesão. Envia a palavra HELP por SMS para o 51444 (ao preço normal de SMS).",
  "ja": "無料です。自殺や自傷行為に悩む人を支えます。SMS なら 51444 に「HELP」と送ってください（通常の SMS 料金がかかります）。",
  "zh": "免费。为有自杀念头或自伤行为的人提供支持。编辑短信 HELP 发送至 51444（收取标准短信费用）。",
  "ko": "무료예요. 자살 생각이나 자해로 힘든 분을 지원해요. 51444로 HELP라고 문자를 보내세요(일반 문자 요금이 부과돼요).",
  "hi": "मुफ़्त। आत्महत्या और ख़ुद को नुक़सान पहुँचाने से जुड़ी सहायता। 51444 पर HELP लिखकर SMS भेजें (सामान्य SMS शुल्क लागू)।",
  "id": "Gratis. Dukungan terkait bunuh diri dan menyakiti diri sendiri. Kirim SMS berisi HELP ke 51444 (dikenakan tarif SMS biasa).",
  "tr": "Ücretsiz. İntihar ve kendine zarar verme konusunda destek. HELP yazıp 51444'e SMS gönder (standart SMS ücreti uygulanır).",
  "ru": "Бесплатно. Поддержка при мыслях о самоубийстве и самоповреждениях. Отправьте SMS со словом HELP на номер 51444 (по стандартному тарифу за SMS).",
  "vi": "Miễn phí. Hỗ trợ khi có ý nghĩ tự tử hoặc tự làm hại bản thân. Nhắn tin HELP đến số 51444 (tính cước SMS thông thường).",
  "ar": "مجاني. دعم لمن تراودهم أفكار انتحارية أو يؤذون أنفسهم. أرسل كلمة HELP في رسالة نصية إلى 51444 (بالسعر العادي للرسائل النصية)."
 },
 "Free. You can also text 31393.": {
  "es": "Gratuito. También puedes enviar un SMS al 31393.",
  "ca": "Gratuït. També pots enviar un SMS al 31393.",
  "fr": "Gratuit. Vous pouvez aussi envoyer un SMS au 31393.",
  "de": "Kostenlos. Du kannst auch eine SMS an 31393 schreiben.",
  "it": "Gratuito. Puoi anche inviare un SMS al 31393.",
  "pt": "Gratuito. Também podes enviar SMS para o 31393.",
  "ja": "無料です。31393 に SMS を送ることもできます。",
  "zh": "免费。也可发送短信至 31393。",
  "ko": "무료예요. 31393으로 문자를 보낼 수도 있어요.",
  "hi": "मुफ़्त। आप 31393 पर SMS भी भेज सकते हैं।",
  "id": "Gratis. Kamu juga bisa mengirim SMS ke 31393.",
  "tr": "Ücretsiz. 31393'e SMS de gönderebilirsin.",
  "ru": "Бесплатно. Можно также отправить SMS на номер 31393.",
  "vi": "Miễn phí. Bạn cũng có thể nhắn tin đến số 31393.",
  "ar": "مجاني. يمكنك أيضًا إرسال رسالة نصية إلى 31393."
 },
 "Fri–Sun, 19:00–07:00": {
  "es": "De viernes a domingo, de 19:00 a 07:00",
  "ca": "De divendres a diumenge, de 19:00 a 7:00",
  "fr": "Du vendredi au dimanche, de 19 h à 7 h du matin",
  "de": "Fr.–So., 19:00–07:00 Uhr",
  "it": "Dal venerdì alla domenica, dalle 19:00 alle 07:00 del mattino",
  "pt": "De sexta a domingo, das 19h às 7h da manhã",
  "ja": "金〜日曜 19:00〜翌7:00",
  "zh": "周五至周日 19:00–次日 07:00",
  "ko": "금~일요일 19:00~다음 날 07:00",
  "hi": "शुक्र–रवि, 19:00–07:00",
  "id": "Jumat–Minggu, 19.00–07.00",
  "tr": "Cuma–Pazar, 19:00–07:00",
  "ru": "Пт–Вс, 19:00–07:00",
  "vi": "Thứ Sáu đến Chủ Nhật, 19:00–07:00 sáng hôm sau",
  "ar": "من الجمعة إلى الأحد، من 19:00 إلى 07:00"
 },
 "General emergency 191": {
  "es": "Emergencias generales 191",
  "ca": "Emergències generals 191",
  "fr": "Urgences générales 191",
  "de": "Allgemeiner Notruf 191",
  "it": "Numero di emergenza generale 191",
  "pt": "Emergência geral 191",
  "ja": "緊急通報 191",
  "zh": "紧急求助 191",
  "ko": "일반 긴급전화 191",
  "hi": "सामान्य आपातकालीन नंबर 191",
  "id": "Darurat umum 191",
  "tr": "Genel acil çağrı 191",
  "ru": "Общий экстренный номер 191",
  "vi": "Khẩn cấp chung 191",
  "ar": "الطوارئ العامة 191"
 },
 "General health line, not a crisis line.": {
  "es": "Línea de salud general; no es una línea de atención en crisis.",
  "ca": "Línia de salut general, no especialitzada en crisis.",
  "fr": "Ligne de santé générale, et non une ligne d'aide en cas de crise.",
  "de": "Allgemeines Gesundheitstelefon, kein Krisentelefon.",
  "it": "Linea di assistenza sanitaria generale, non dedicata alle situazioni di crisi.",
  "pt": "Linha geral de saúde, não é uma linha de apoio em crise.",
  "ja": "一般的な健康相談の電話で、危機対応の窓口ではありません。",
  "zh": "综合健康热线，并非危机干预热线。",
  "ko": "일반 건강 상담전화로, 위기 상담전화는 아니에요.",
  "hi": "यह सामान्य स्वास्थ्य हेल्पलाइन है, संकट हेल्पलाइन नहीं।",
  "id": "Layanan telepon kesehatan umum, bukan layanan krisis.",
  "tr": "Genel sağlık hattıdır, kriz hattı değildir.",
  "ru": "Общая горячая линия по вопросам здоровья, а не линия кризисной помощи.",
  "vi": "Tổng đài y tế chung, không phải đường dây nóng hỗ trợ khủng hoảng.",
  "ar": "خط صحي عام، وليس خطًا للأزمات."
 },
 "Government line in 12 languages, including English. Also on WhatsApp.": {
  "es": "Línea del Gobierno en 12 idiomas, incluido el inglés. También por WhatsApp.",
  "ca": "Línia governamental en 12 idiomes, inclòs l'anglès. També per WhatsApp.",
  "fr": "Ligne gouvernementale en 12 langues, dont l'anglais. Également sur WhatsApp.",
  "de": "Staatliches Hilfetelefon in 12 Sprachen, darunter Englisch. Auch per WhatsApp.",
  "it": "Linea governativa in 12 lingue, tra cui l'inglese. Anche su WhatsApp.",
  "pt": "Linha do Governo em 12 línguas, incluindo o inglês. Também por WhatsApp.",
  "ja": "政府の相談窓口で、英語を含む12言語で対応しています。WhatsApp でも相談できます。",
  "zh": "政府热线，提供包括英语在内的 12 种语言服务。也可通过 WhatsApp 联系。",
  "ko": "정부가 운영하는 상담전화로, 영어를 포함한 12개 언어로 상담해요. WhatsApp으로도 이용할 수 있어요.",
  "hi": "सरकारी हेल्पलाइन, अंग्रेज़ी सहित 12 भाषाओं में। WhatsApp पर भी उपलब्ध।",
  "id": "Layanan pemerintah dalam 12 bahasa, termasuk bahasa Inggris. Juga tersedia lewat WhatsApp.",
  "tr": "İngilizce dâhil 12 dilde hizmet veren devlet hattı. WhatsApp üzerinden de ulaşabilirsin.",
  "ru": "Государственная горячая линия на 12 языках, включая английский. Также доступна в WhatsApp.",
  "vi": "Đường dây nóng của chính phủ, hỗ trợ 12 ngôn ngữ, trong đó có tiếng Anh. Cũng có trên WhatsApp.",
  "ar": "خط حكومي بـ12 لغة، منها الإنجليزية. ويمكن التواصل معه أيضًا عبر WhatsApp."
 },
 "Government line. From landlines, 1553 is toll-free. Smart/TNT: 0919 057 1553.": {
  "es": "Línea del Gobierno. Desde un teléfono fijo, la llamada al 1553 es gratuita. Smart/TNT: 0919 057 1553.",
  "ca": "Línia governamental. Des de telèfons fixos, el 1553 és gratuït. Smart/TNT: 0919 057 1553.",
  "fr": "Ligne gouvernementale. Depuis un fixe, le 1553 est gratuit. Abonnés Smart/TNT : 0919 057 1553.",
  "de": "Staatliches Hilfetelefon. Aus dem Festnetz ist 1553 gebührenfrei. Smart/TNT: 0919 057 1553.",
  "it": "Linea governativa. Da rete fissa, il 1553 è gratuito. Clienti Smart/TNT: 0919 057 1553.",
  "pt": "Linha do Governo. A partir da rede fixa, o 1553 é gratuito. Smart/TNT: 0919 057 1553.",
  "ja": "政府の相談窓口です。固定電話からは 1553 が通話無料です。Smart/TNT の携帯電話からは 0919 057 1553 にかけてください。",
  "zh": "政府热线。用座机拨打 1553 免费。Smart/TNT 用户：0919 057 1553。",
  "ko": "정부가 운영하는 상담전화예요. 유선전화에서는 1553번이 무료예요. Smart/TNT 휴대전화: 0919 057 1553.",
  "hi": "सरकारी हेल्पलाइन। लैंडलाइन से 1553 टोल-फ़्री है। Smart/TNT: 0919 057 1553।",
  "id": "Layanan pemerintah. Dari telepon rumah, 1553 bebas pulsa. Smart/TNT: 0919 057 1553.",
  "tr": "Devlet hattı. Sabit hatlardan 1553 ücretsizdir. Smart/TNT: 0919 057 1553.",
  "ru": "Государственная горячая линия. Со стационарных телефонов звонок на номер 1553 бесплатный. Абонентам Smart/TNT: 0919 057 1553.",
  "vi": "Đường dây nóng của chính phủ. Từ điện thoại cố định, gọi 1553 được miễn cước. Thuê bao Smart/TNT: 0919 057 1553.",
  "ar": "خط حكومي. من الهاتف الأرضي، الاتصال بالرقم 1553 مجاني. لمشتركي Smart/TNT: ‎0919 057 1553."
 },
 "In Arabic and English.": {
  "es": "En árabe e inglés.",
  "ca": "En àrab i en anglès.",
  "fr": "En arabe et en anglais.",
  "de": "Auf Arabisch und Englisch.",
  "it": "In arabo e inglese.",
  "pt": "Em árabe e inglês.",
  "ja": "アラビア語と英語で対応しています。",
  "zh": "提供阿拉伯语和英语服务。",
  "ko": "아랍어와 영어로 상담할 수 있어요.",
  "hi": "अरबी और अंग्रेज़ी में।",
  "id": "Dalam bahasa Arab dan Inggris.",
  "tr": "Arapça ve İngilizce hizmet verir.",
  "ru": "На арабском и английском языках.",
  "vi": "Hỗ trợ bằng tiếng Ả Rập và tiếng Anh.",
  "ar": "بالعربية والإنجليزية."
 },
 "In Finnish.": {
  "es": "En finlandés.",
  "ca": "En finès.",
  "fr": "En finnois.",
  "de": "Auf Finnisch.",
  "it": "In finlandese.",
  "pt": "Em finlandês.",
  "ja": "フィンランド語で対応しています。",
  "zh": "提供芬兰语服务。",
  "ko": "핀란드어로 상담할 수 있어요.",
  "hi": "फ़िनिश में।",
  "id": "Dalam bahasa Finlandia.",
  "tr": "Fince hizmet verir.",
  "ru": "На финском языке.",
  "vi": "Hỗ trợ bằng tiếng Phần Lan.",
  "ar": "بالفنلندية."
 },
 "In the US & Canada call 911 · in Australia 000 · or your local emergency number.": {
  "es": "En EE. UU. y Canadá, llama al 911 · en Australia, al 000 · o al número de emergencias local.",
  "ca": "Als EUA i al Canadà, truca al 911 · a Austràlia, al 000 · o al número d'emergències local.",
  "fr": "Aux États-Unis et au Canada, appelez le 911 · en Australie, le 000 · ou le numéro d'urgence local.",
  "de": "In den USA und in Kanada wähle die 911 · in Australien die 000 · oder deine örtliche Notrufnummer.",
  "it": "Negli Stati Uniti e in Canada chiama il 911 · in Australia lo 000 · oppure il numero di emergenza locale.",
  "pt": "Nos EUA e no Canadá, liga para o 911 · na Austrália, para o 000 · ou para o número de emergência local.",
  "ja": "アメリカとカナダでは911 · オーストラリアでは000 · または現地の緊急通報番号に電話してください。",
  "zh": "在美国和加拿大请拨打911 · 在澳大利亚请拨打000 · 或拨打当地的紧急电话。",
  "ko": "미국과 캐나다에서는 911 · 호주에서는 000 · 또는 현지 긴급전화번호로 전화하세요.",
  "hi": "अमेरिका और कनाडा में 911 पर कॉल करें · ऑस्ट्रेलिया में 000 पर · या अपने स्थानीय आपातकालीन नंबर पर।",
  "id": "Di Amerika Serikat dan Kanada, hubungi 911 · di Australia, 000 · atau nomor darurat setempat.",
  "tr": "ABD ve Kanada'da 911'i ara · Avustralya'da 000'ı · ya da bulunduğun yerdeki acil durum numarasını.",
  "ru": "В США и Канаде звоните по номеру 911 · в Австралии — 000 · или по местному номеру экстренных служб.",
  "vi": "Tại Hoa Kỳ và Canada, hãy gọi 911 · tại Úc, gọi 000 · hoặc gọi số khẩn cấp tại địa phương của bạn.",
  "ar": "في الولايات المتحدة وكندا، اتصل بالرقم 911 · وفي أستراليا بالرقم 000 · أو برقم الطوارئ في منطقتك."
 },
 "International directory of crisis centres by country.": {
  "es": "Directorio internacional de centros de atención en crisis, por país.",
  "ca": "Directori internacional de centres d'atenció en crisi, per països.",
  "fr": "Annuaire international des centres de crise, par pays.",
  "de": "Internationales Verzeichnis von Krisenzentren, nach Ländern geordnet.",
  "it": "Elenco internazionale dei centri di crisi, per paese.",
  "pt": "Diretório internacional de centros de intervenção em crise, por país.",
  "ja": "世界各国の危機介入センターを国別にまとめた一覧。",
  "zh": "按国家分类的国际危机干预中心名录。",
  "ko": "국가별로 정리한 국제 위기상담센터 목록.",
  "hi": "संकट सहायता केंद्रों की देशवार अंतरराष्ट्रीय सूची।",
  "id": "Direktori internasional pusat krisis, berdasarkan negara.",
  "tr": "Ülkelere göre uluslararası kriz merkezleri rehberi.",
  "ru": "Международный справочник кризисных центров по странам.",
  "vi": "Danh bạ quốc tế các trung tâm hỗ trợ khủng hoảng theo quốc gia.",
  "ar": "دليل دولي لمراكز التدخل في الأزمات، حسب البلد."
 },
 "Mon–Fri, 09:00–17:00": {
  "es": "De lunes a viernes, de 09:00 a 17:00",
  "ca": "De dilluns a divendres, de 9:00 a 17:00",
  "fr": "Du lundi au vendredi, de 9 h à 17 h",
  "de": "Mo.–Fr., 09:00–17:00 Uhr",
  "it": "Dal lunedì al venerdì, dalle 09:00 alle 17:00",
  "pt": "De segunda a sexta, das 9h às 17h",
  "ja": "月〜金曜 9:00〜17:00",
  "zh": "周一至周五 09:00–17:00",
  "ko": "월~금요일 09:00~17:00",
  "hi": "सोम–शुक्र, 09:00–17:00",
  "id": "Senin–Jumat, 09.00–17.00",
  "tr": "Pazartesi–Cuma, 09:00–17:00",
  "ru": "Пн–Пт, 09:00–17:00",
  "vi": "Thứ Hai đến Thứ Sáu, 09:00–17:00",
  "ar": "من الاثنين إلى الجمعة، من 09:00 إلى 17:00"
 },
 "Mon–Fri, 09:00–20:00": {
  "es": "De lunes a viernes, de 09:00 a 20:00",
  "ca": "De dilluns a divendres, de 9:00 a 20:00",
  "fr": "Du lundi au vendredi, de 9 h à 20 h",
  "de": "Mo.–Fr., 09:00–20:00 Uhr",
  "it": "Dal lunedì al venerdì, dalle 09:00 alle 20:00",
  "pt": "De segunda a sexta, das 9h às 20h",
  "ja": "月〜金曜 9:00〜20:00",
  "zh": "周一至周五 09:00–20:00",
  "ko": "월~금요일 09:00~20:00",
  "hi": "सोम–शुक्र, 09:00–20:00",
  "id": "Senin–Jumat, 09.00–20.00",
  "tr": "Pazartesi–Cuma, 09:00–20:00",
  "ru": "Пн–Пт, 09:00–20:00",
  "vi": "Thứ Hai đến Thứ Sáu, 09:00–20:00",
  "ar": "من الاثنين إلى الجمعة، من 09:00 إلى 20:00"
 },
 "Mon–Fri, 09:30–17:00": {
  "es": "De lunes a viernes, de 09:30 a 17:00",
  "ca": "De dilluns a divendres, de 9:30 a 17:00",
  "fr": "Du lundi au vendredi, de 9 h 30 à 17 h",
  "de": "Mo.–Fr., 09:30–17:00 Uhr",
  "it": "Dal lunedì al venerdì, dalle 09:30 alle 17:00",
  "pt": "De segunda a sexta, das 9h30 às 17h",
  "ja": "月〜金曜 9:30〜17:00",
  "zh": "周一至周五 09:30–17:00",
  "ko": "월~금요일 09:30~17:00",
  "hi": "सोम–शुक्र, 09:30–17:00",
  "id": "Senin–Jumat, 09.30–17.00",
  "tr": "Pazartesi–Cuma, 09:30–17:00",
  "ru": "Пн–Пт, 09:30–17:00",
  "vi": "Thứ Hai đến Thứ Sáu, 09:30–17:00",
  "ar": "من الاثنين إلى الجمعة، من 09:30 إلى 17:00"
 },
 "Mon–Sat, 11:00–23:00": {
  "es": "De lunes a sábado, de 11:00 a 23:00",
  "ca": "De dilluns a dissabte, d'11:00 a 23:00",
  "fr": "Du lundi au samedi, de 11 h à 23 h",
  "de": "Mo.–Sa., 11:00–23:00 Uhr",
  "it": "Dal lunedì al sabato, dalle 11:00 alle 23:00",
  "pt": "De segunda a sábado, das 11h às 23h",
  "ja": "月〜土曜 11:00〜23:00",
  "zh": "周一至周六 11:00–23:00",
  "ko": "월~토요일 11:00~23:00",
  "hi": "सोम–शनि, 11:00–23:00",
  "id": "Senin–Sabtu, 11.00–23.00",
  "tr": "Pazartesi–Cumartesi, 11:00–23:00",
  "ru": "Пн–Сб, 11:00–23:00",
  "vi": "Thứ Hai đến Thứ Bảy, 11:00–23:00",
  "ar": "من الاثنين إلى السبت، من 11:00 إلى 23:00"
 },
 "Multilingual suicide prevention line.": {
  "es": "Línea de prevención del suicidio en varios idiomas.",
  "ca": "Línia multilingüe de prevenció del suïcidi.",
  "fr": "Ligne multilingue de prévention du suicide.",
  "de": "Mehrsprachiges Krisentelefon zur Suizidprävention.",
  "it": "Linea multilingue per la prevenzione del suicidio.",
  "pt": "Linha de prevenção do suicídio em várias línguas.",
  "ja": "多言語で対応する自殺予防の相談電話です。",
  "zh": "多语种自杀预防热线。",
  "ko": "여러 언어로 상담하는 자살 예방 상담전화예요.",
  "hi": "बहुभाषी आत्महत्या रोकथाम हेल्पलाइन।",
  "id": "Layanan pencegahan bunuh diri multibahasa.",
  "tr": "Birçok dilde hizmet veren intihar önleme hattı.",
  "ru": "Многоязычная горячая линия по предотвращению самоубийств.",
  "vi": "Đường dây nóng phòng chống tự tử đa ngôn ngữ.",
  "ar": "خط للوقاية من الانتحار بلغات متعددة."
 },
 "National health line: ask for psychological counselling.": {
  "es": "Línea nacional de salud: pide asesoramiento psicológico.",
  "ca": "Línia nacional de salut: demana assessorament psicològic.",
  "fr": "Ligne nationale de santé : demandez le service de soutien psychologique.",
  "de": "Nationales Gesundheitstelefon: Frag nach psychologischer Beratung.",
  "it": "Linea nazionale di assistenza sanitaria: chiedi una consulenza psicologica.",
  "pt": "Linha nacional de saúde: pede aconselhamento psicológico.",
  "ja": "国の健康相談ダイヤルです。「心理カウンセリング」を希望すると伝えてください。",
  "zh": "全国健康热线：来电时请说明你需要心理咨询。",
  "ko": "국가 건강 상담전화예요. 전화해서 심리 상담을 요청하세요.",
  "hi": "राष्ट्रीय स्वास्थ्य हेल्पलाइन: मनोवैज्ञानिक परामर्श के लिए कहें।",
  "id": "Layanan telepon kesehatan nasional: mintalah konseling psikologis.",
  "tr": "Ulusal sağlık hattı: psikolojik danışmanlık istediğini söyle.",
  "ru": "Национальная горячая линия по вопросам здоровья: попросите консультацию психолога.",
  "vi": "Tổng đài y tế quốc gia: hãy nói rằng bạn cần tư vấn tâm lý.",
  "ar": "الخط الوطني للصحة: اطلب خدمة الاستشارة النفسية."
 },
 "National line, open at least 18 hours a day; 24 hours in some cities.": {
  "es": "Línea nacional, abierta al menos 18 horas al día; 24 horas en algunas ciudades.",
  "ca": "Línia nacional, oberta com a mínim 18 hores al dia; 24 hores en algunes ciutats.",
  "fr": "Ligne nationale, ouverte au moins 18 heures par jour, et 24 h/24 dans certaines villes.",
  "de": "Landesweites Hilfetelefon, mindestens 18 Stunden am Tag erreichbar; in einigen Städten 24 Stunden.",
  "it": "Linea nazionale, attiva almeno 18 ore al giorno; 24 ore su 24 in alcune città.",
  "pt": "Linha nacional, disponível pelo menos 18 horas por dia; 24 horas em algumas cidades.",
  "ja": "全国共通の相談電話です。毎日18時間以上つながり、一部の都市では24時間対応です。",
  "zh": "全国统一热线，每天服务不少于 18 小时；部分城市提供 24 小时服务。",
  "ko": "전국 상담전화로, 하루 18시간 이상 운영해요. 일부 도시에서는 24시간 운영해요.",
  "hi": "राष्ट्रीय हेल्पलाइन, रोज़ कम से कम 18 घंटे उपलब्ध; कुछ शहरों में 24 घंटे।",
  "id": "Layanan nasional, buka minimal 18 jam sehari; 24 jam di beberapa kota.",
  "tr": "Ulusal hat; günde en az 18 saat açık, bazı şehirlerde 24 saat.",
  "ru": "Национальная горячая линия: работает не менее 18 часов в сутки, а в некоторых городах — круглосуточно.",
  "vi": "Đường dây nóng quốc gia, hoạt động ít nhất 18 giờ mỗi ngày; ở một số thành phố là 24 giờ.",
  "ar": "خط وطني يعمل 18 ساعة يوميًا على الأقل، وعلى مدار 24 ساعة في بعض المدن."
 },
 "Open to everyone. Toll-free landline: 0800 22 444.": {
  "es": "Abierto a todo el mundo. Llamada gratuita desde un teléfono fijo: 0800 22 444.",
  "ca": "Obert a tothom. Des de telèfons fixos, el 0800 22 444 és gratuït.",
  "fr": "Ouvert à tous. Numéro gratuit depuis un fixe : 0800 22 444.",
  "de": "Offen für alle. Gebührenfrei aus dem Festnetz: 0800 22 444.",
  "it": "Aperto a tutti. Numero verde da rete fissa: 0800 22 444.",
  "pt": "Aberto a todas as pessoas. Linha fixa gratuita: 0800 22 444.",
  "ja": "どなたでも相談できます。固定電話からは、通話無料の 0800 22 444 にかけられます。",
  "zh": "面向所有人开放。座机免费号码：0800 22 444。",
  "ko": "누구나 이용할 수 있어요. 유선전화 무료 번호: 0800 22 444.",
  "hi": "सभी के लिए उपलब्ध। टोल-फ़्री लैंडलाइन नंबर: 0800 22 444।",
  "id": "Terbuka untuk siapa saja. Bebas pulsa dari telepon rumah: 0800 22 444.",
  "tr": "Herkese açık. Ücretsiz sabit hat: 0800 22 444.",
  "ru": "Обратиться может каждый. Бесплатный номер для стационарных телефонов: 0800 22 444.",
  "vi": "Dành cho tất cả mọi người. Số miễn cước cho điện thoại cố định: 0800 22 444.",
  "ar": "متاح للجميع. رقم أرضي مجاني: ‎0800 22 444."
 },
 "Police 100": {
  "es": "Policía 100",
  "ca": "Policia 100",
  "fr": "Police 100",
  "de": "Polizei 100",
  "it": "Polizia 100",
  "pt": "Polícia 100",
  "ja": "警察 100",
  "zh": "报警 100",
  "ko": "경찰 100",
  "hi": "पुलिस 100",
  "id": "Polisi 100",
  "tr": "Polis 100",
  "ru": "Полиция 100",
  "vi": "Cảnh sát 100",
  "ar": "الشرطة 100"
 },
 "Police 101": {
  "es": "Policía 101",
  "ca": "Policia 101",
  "fr": "Police 101",
  "de": "Polizei 101",
  "it": "Polizia 101",
  "pt": "Polícia 101",
  "ja": "警察 101",
  "zh": "报警 101",
  "ko": "경찰 101",
  "hi": "पुलिस 101",
  "id": "Polisi 101",
  "tr": "Polis 101",
  "ru": "Полиция 101",
  "vi": "Cảnh sát 101",
  "ar": "الشرطة 101"
 },
 "Police 110": {
  "es": "Policía 110",
  "ca": "Policia 110",
  "fr": "Police 110",
  "de": "Polizei 110",
  "it": "Polizia 110",
  "pt": "Polícia 110",
  "ja": "警察 110",
  "zh": "报警 110",
  "ko": "경찰 110",
  "hi": "पुलिस 110",
  "id": "Polisi 110",
  "tr": "Polis 110",
  "ru": "Полиция 110",
  "vi": "Cảnh sát 110",
  "ar": "الشرطة 110"
 },
 "Police 110 · 112 in some cities": {
  "es": "Policía 110 · 112 en algunas ciudades",
  "ca": "Policia 110 · 112 en algunes ciutats",
  "fr": "Police 110 · 112 dans certaines villes",
  "de": "Polizei 110 · 112 in einigen Städten",
  "it": "Polizia 110 · 112 in alcune città",
  "pt": "Polícia 110 · 112 em algumas cidades",
  "ja": "警察 110 · 一部の都市では 112",
  "zh": "报警 110 · 部分城市可拨打 112",
  "ko": "경찰 110 · 일부 도시에서는 112",
  "hi": "पुलिस 110 · कुछ शहरों में 112",
  "id": "Polisi 110 · 112 di beberapa kota",
  "tr": "Polis 110 · bazı şehirlerde 112",
  "ru": "Полиция 110 · 112 в некоторых городах",
  "vi": "Cảnh sát 110 · 112 ở một số thành phố",
  "ar": "الشرطة 110 · الرقم 112 في بعض المدن"
 },
 "Police 112": {
  "es": "Policía 112",
  "ca": "Policia 112",
  "fr": "Police 112",
  "de": "Polizei 112",
  "it": "Polizia 112",
  "pt": "Polícia 112",
  "ja": "警察 112",
  "zh": "报警 112",
  "ko": "경찰 112",
  "hi": "पुलिस 112",
  "id": "Polisi 112",
  "tr": "Polis 112",
  "ru": "Полиция 112",
  "vi": "Cảnh sát 112",
  "ar": "الشرطة 112"
 },
 "Police 112 · Fire 110": {
  "es": "Policía 112 · Bomberos 110",
  "ca": "Policia 112 · Bombers 110",
  "fr": "Police 112 · Pompiers 110",
  "de": "Polizei 112 · Feuerwehr 110",
  "it": "Polizia 112 · Vigili del fuoco 110",
  "pt": "Polícia 112 · Bombeiros 110",
  "ja": "警察 112 · 消防 110",
  "zh": "报警 112 · 火警 110",
  "ko": "경찰 112 · 소방 110",
  "hi": "पुलिस 112 · अग्निशमन 110",
  "id": "Polisi 112 · Pemadam kebakaran 110",
  "tr": "Polis 112 · İtfaiye 110",
  "ru": "Полиция 112 · Пожарная служба 110",
  "vi": "Cảnh sát 112 · Cứu hỏa 110",
  "ar": "الشرطة 112 · الإطفاء 110"
 },
 "Police 113 · Fire 114": {
  "es": "Policía 113 · Bomberos 114",
  "ca": "Policia 113 · Bombers 114",
  "fr": "Police 113 · Pompiers 114",
  "de": "Polizei 113 · Feuerwehr 114",
  "it": "Polizia 113 · Vigili del fuoco 114",
  "pt": "Polícia 113 · Bombeiros 114",
  "ja": "警察 113 · 消防 114",
  "zh": "报警 113 · 火警 114",
  "ko": "경찰 113 · 소방 114",
  "hi": "पुलिस 113 · अग्निशमन 114",
  "id": "Polisi 113 · Pemadam kebakaran 114",
  "tr": "Polis 113 · İtfaiye 114",
  "ru": "Полиция 113 · Пожарная служба 114",
  "vi": "Cảnh sát 113 · Cứu hỏa 114",
  "ar": "الشرطة 113 · الإطفاء 114"
 },
 "Police 117 · 112 also works": {
  "es": "Policía 117 · También puedes llamar al 112",
  "ca": "Policia 117 · També pots trucar al 112",
  "fr": "Police 117 · Vous pouvez aussi appeler le 112",
  "de": "Polizei 117 · Du kannst auch 112 wählen",
  "it": "Polizia 117 · Puoi chiamare anche il 112",
  "pt": "Polícia 117 · Também podes ligar para o 112",
  "ja": "警察 117 · 112 でもつながります",
  "zh": "报警 117 · 也可拨打 112",
  "ko": "경찰 117 · 112로도 연결돼요",
  "hi": "पुलिस 117 · 112 पर भी कॉल कर सकते हैं",
  "id": "Polisi 117 · 112 juga bisa dihubungi",
  "tr": "Polis 117 · 112'yi de arayabilirsin",
  "ru": "Полиция 117 · также работает номер 112",
  "vi": "Cảnh sát 117 · Cũng có thể gọi 112",
  "ar": "الشرطة 117 · يعمل الرقم 112 أيضًا"
 },
 "Police 122": {
  "es": "Policía 122",
  "ca": "Policia 122",
  "fr": "Police 122",
  "de": "Polizei 122",
  "it": "Polizia 122",
  "pt": "Polícia 122",
  "ja": "警察 122",
  "zh": "报警 122",
  "ko": "경찰 122",
  "hi": "पुलिस 122",
  "id": "Polisi 122",
  "tr": "Polis 122",
  "ru": "Полиция 122",
  "vi": "Cảnh sát 122",
  "ar": "الشرطة 122"
 },
 "Police 133 · 112 also works": {
  "es": "Policía 133 · También puedes llamar al 112",
  "ca": "Policia 133 · També pots trucar al 112",
  "fr": "Police 133 · Vous pouvez aussi appeler le 112",
  "de": "Polizei 133 · Du kannst auch 112 wählen",
  "it": "Polizia 133 · Puoi chiamare anche il 112",
  "pt": "Polícia 133 · Também podes ligar para o 112",
  "ja": "警察 133 · 112 でもつながります",
  "zh": "报警 133 · 也可拨打 112",
  "ko": "경찰 133 · 112로도 연결돼요",
  "hi": "पुलिस 133 · 112 पर भी कॉल कर सकते हैं",
  "id": "Polisi 133 · 112 juga bisa dihubungi",
  "tr": "Polis 133 · 112'yi de arayabilirsin",
  "ru": "Полиция 133 · также работает номер 112",
  "vi": "Cảnh sát 133 · Cũng có thể gọi 112",
  "ar": "الشرطة 133 · يعمل الرقم 112 أيضًا"
 },
 "Police 133 · Fire 132": {
  "es": "Policía 133 · Bomberos 132",
  "ca": "Policia 133 · Bombers 132",
  "fr": "Police 133 · Pompiers 132",
  "de": "Polizei 133 · Feuerwehr 132",
  "it": "Polizia 133 · Vigili del fuoco 132",
  "pt": "Polícia 133 · Bombeiros 132",
  "ja": "警察 133 · 消防 132",
  "zh": "报警 133 · 火警 132",
  "ko": "경찰 133 · 소방 132",
  "hi": "पुलिस 133 · अग्निशमन 132",
  "id": "Polisi 133 · Pemadam kebakaran 132",
  "tr": "Polis 133 · İtfaiye 132",
  "ru": "Полиция 133 · Пожарная служба 132",
  "vi": "Cảnh sát 133 · Cứu hỏa 132",
  "ar": "الشرطة 133 · الإطفاء 132"
 },
 "Police 15 · Edhi ambulance 115": {
  "es": "Policía 15 · Ambulancia Edhi 115",
  "ca": "Policia 15 · Ambulància Edhi 115",
  "fr": "Police 15 · Ambulance Edhi 115",
  "de": "Polizei 15 · Edhi-Rettungsdienst 115",
  "it": "Polizia 15 · Ambulanza Edhi 115",
  "pt": "Polícia 15 · Ambulância Edhi 115",
  "ja": "警察 15 · Edhi の救急車 115",
  "zh": "报警 15 · Edhi 救护车 115",
  "ko": "경찰 15 · Edhi 구급차 115",
  "hi": "पुलिस 15 · Edhi एंबुलेंस 115",
  "id": "Polisi 15 · Ambulans Edhi 115",
  "tr": "Polis 15 · Edhi ambulansı 115",
  "ru": "Полиция 15 · Скорая помощь Edhi 115",
  "vi": "Cảnh sát 15 · Cấp cứu Edhi 115",
  "ar": "الشرطة 15 · إسعاف Edhi 115"
 },
 "Police 190 · Fire 193": {
  "es": "Policía 190 · Bomberos 193",
  "ca": "Policia 190 · Bombers 193",
  "fr": "Police 190 · Pompiers 193",
  "de": "Polizei 190 · Feuerwehr 193",
  "it": "Polizia 190 · Vigili del fuoco 193",
  "pt": "Polícia 190 · Bombeiros 193",
  "ja": "警察 190 · 消防 193",
  "zh": "报警 190 · 火警 193",
  "ko": "경찰 190 · 소방 193",
  "hi": "पुलिस 190 · अग्निशमन 193",
  "id": "Polisi 190 · Pemadam kebakaran 193",
  "tr": "Polis 190 · İtfaiye 193",
  "ru": "Полиция 190 · Пожарная служба 193",
  "vi": "Cảnh sát 190 · Cứu hỏa 193",
  "ar": "الشرطة 190 · الإطفاء 193"
 },
 "Police 190 · Gendarmerie 177": {
  "es": "Policía 190 · Gendarmería 177",
  "ca": "Policia 190 · Gendarmeria 177",
  "fr": "Police 190 · Gendarmerie 177",
  "de": "Polizei 190 · Gendarmerie 177",
  "it": "Polizia 190 · Gendarmeria 177",
  "pt": "Polícia 190 · Gendarmaria 177",
  "ja": "警察 190 · 憲兵隊 177",
  "zh": "报警 190 · 宪兵 177",
  "ko": "경찰 190 · 헌병대 177",
  "hi": "पुलिस 190 · जेंडरमेरी 177",
  "id": "Polisi 190 · Gendarmeri 177",
  "tr": "Polis 190 · Jandarma 177",
  "ru": "Полиция 190 · Жандармерия 177",
  "vi": "Cảnh sát 190 · Hiến binh 177",
  "ar": "الشرطة 190 · الدرك الملكي 177"
 },
 "Police 999": {
  "es": "Policía 999",
  "ca": "Policia 999",
  "fr": "Police 999",
  "de": "Polizei 999",
  "it": "Polizia 999",
  "pt": "Polícia 999",
  "ja": "警察 999",
  "zh": "报警 999",
  "ko": "경찰 999",
  "hi": "पुलिस 999",
  "id": "Polisi 999",
  "tr": "Polis 999",
  "ru": "Полиция 999",
  "vi": "Cảnh sát 999",
  "ar": "الشرطة 999"
 },
 "Police 999 · 911 in Riyadh, Makkah, Madinah and the Eastern Province": {
  "es": "Policía 999 · 911 en Riad, La Meca, Medina y la Provincia Oriental",
  "ca": "Policia 999 · 911 a Riad, la Meca, Medina i la Província Oriental",
  "fr": "Police 999 · 911 à Riyad, à La Mecque, à Médine et dans la province orientale",
  "de": "Polizei 999 · 911 in Riad, Mekka, Medina und der Ostprovinz",
  "it": "Polizia 999 · 911 a Riad, alla Mecca, a Medina e nella Provincia Orientale",
  "pt": "Polícia 999 · 911 em Riade, Meca, Medina e na Província Oriental",
  "ja": "警察 999 · リヤド、メッカ、メディナ、東部州では 911",
  "zh": "报警 999 · 利雅得、麦加、麦地那和东部省可拨打 911",
  "ko": "경찰 999 · 리야드, 메카, 메디나, 동부주에서는 911",
  "hi": "पुलिस 999 · रियाद, मक्का, मदीना और पूर्वी प्रांत में 911",
  "id": "Polisi 999 · 911 di Riyadh, Makkah, Madinah, dan Provinsi Timur",
  "tr": "Polis 999 · Riyad, Mekke, Medine ve Doğu Bölgesi'nde 911",
  "ru": "Полиция 999 · 911 в Эр-Рияде, Мекке, Медине и Восточной провинции",
  "vi": "Cảnh sát 999 · 911 ở Riyadh, Makkah, Madinah và Tỉnh Đông",
  "ar": "الشرطة 999 · الرقم 911 في الرياض ومكة المكرمة والمدينة المنورة والمنطقة الشرقية"
 },
 "Psychological first aid by volunteers.": {
  "es": "Primeros auxilios psicológicos a cargo de voluntarios.",
  "ca": "Primers auxilis psicològics a càrrec de voluntaris.",
  "fr": "Premiers secours psychologiques, assurés par des bénévoles.",
  "de": "Psychologische Erste Hilfe durch Ehrenamtliche.",
  "it": "Primo soccorso psicologico offerto da volontari.",
  "pt": "Primeiros socorros psicológicos, prestados por voluntários.",
  "ja": "ボランティアによる心理的応急処置です。",
  "zh": "由志愿者提供心理急救。",
  "ko": "자원봉사자가 심리적 응급처치를 해 드려요.",
  "hi": "स्वयंसेवकों द्वारा मनोवैज्ञानिक प्राथमिक सहायता।",
  "id": "Pertolongan pertama psikologis oleh relawan.",
  "tr": "Gönüllüler psikolojik ilk yardım sunar.",
  "ru": "Первую психологическую помощь оказывают волонтёры.",
  "vi": "Sơ cứu tâm lý do tình nguyện viên thực hiện.",
  "ar": "إسعافات أولية نفسية يقدّمها متطوعون."
 },
 "Run by Zagreb University Hospital. Also 01 2376 470.": {
  "es": "Servicio del Hospital Universitario de Zagreb. También en el 01 2376 470.",
  "ca": "A càrrec de l'Hospital Universitari de Zagreb. També al 01 2376 470.",
  "fr": "Ligne du CHU de Zagreb. Également au 01 2376 470.",
  "de": "Ein Angebot des Universitätsklinikums Zagreb. Auch unter 01 2376 470.",
  "it": "Servizio dell'Ospedale universitario di Zagabria. Anche al numero 01 2376 470.",
  "pt": "Linha do Hospital Universitário de Zagreb. Também podes ligar para o 01 2376 470.",
  "ja": "ザグレブ大学病院が運営しています。01 2376 470 でもつながります。",
  "zh": "由萨格勒布大学医院运营。也可拨打 01 2376 470。",
  "ko": "자그레브 대학병원에서 운영해요. 01 2376 470으로도 전화할 수 있어요.",
  "hi": "ज़ाग्रेब विश्वविद्यालय अस्पताल द्वारा संचालित। आप 01 2376 470 पर भी कॉल कर सकते हैं।",
  "id": "Dikelola oleh Rumah Sakit Universitas Zagreb. Juga bisa dihubungi di 01 2376 470.",
  "tr": "Zagreb Üniversite Hastanesi tarafından yürütülür. 01 2376 470 numarasından da ulaşabilirsin.",
  "ru": "Работает при Университетской больнице Загреба. Также можно звонить по номеру 01 2376 470.",
  "vi": "Do Bệnh viện Đại học Zagreb vận hành. Bạn cũng có thể gọi 01 2376 470.",
  "ar": "يديره مستشفى زغرب الجامعي. ويمكنك أيضًا الاتصال بالرقم ‎01 2376 470."
 },
 "Run by the Ministry of Emergency Situations.": {
  "es": "Servicio del Ministerio de Situaciones de Emergencia.",
  "ca": "A càrrec del Ministeri de Situacions d'Emergència.",
  "fr": "Ligne du ministère des Situations d'urgence.",
  "de": "Ein Angebot des Katastrophenschutzministeriums.",
  "it": "Servizio del Ministero per le Situazioni di Emergenza.",
  "pt": "Linha do Ministério de Situações de Emergência.",
  "ja": "非常事態省が運営しています。",
  "zh": "由紧急情况部运营。",
  "ko": "비상사태부에서 운영해요.",
  "hi": "आपातकालीन स्थिति मंत्रालय द्वारा संचालित।",
  "id": "Dikelola oleh Kementerian Situasi Darurat.",
  "tr": "Acil Durumlar Bakanlığı tarafından yürütülür.",
  "ru": "Служба МЧС России.",
  "vi": "Do Bộ Tình trạng Khẩn cấp vận hành.",
  "ar": "تديره وزارة الطوارئ."
 },
 "Run by the Ministry of Health. WhatsApp: 6669 1771.": {
  "es": "Servicio del Ministerio de Sanidad. WhatsApp: 6669 1771.",
  "ca": "A càrrec del Ministeri de Salut. WhatsApp: 6669 1771.",
  "fr": "Ligne du ministère de la Santé. WhatsApp : 6669 1771.",
  "de": "Ein Angebot des Gesundheitsministeriums. WhatsApp: 6669 1771.",
  "it": "Servizio del Ministero della Salute. WhatsApp: 6669 1771.",
  "pt": "Linha do Ministério da Saúde. WhatsApp: 6669 1771.",
  "ja": "保健省が運営しています。WhatsApp：6669 1771。",
  "zh": "由卫生部运营。WhatsApp：6669 1771。",
  "ko": "보건부에서 운영해요. WhatsApp: 6669 1771.",
  "hi": "स्वास्थ्य मंत्रालय द्वारा संचालित। WhatsApp: 6669 1771।",
  "id": "Dikelola oleh Kementerian Kesehatan. WhatsApp: 6669 1771.",
  "tr": "Sağlık Bakanlığı tarafından yürütülür. WhatsApp: 6669 1771.",
  "ru": "Горячая линия Министерства здравоохранения. WhatsApp: 6669 1771.",
  "vi": "Do Bộ Y tế vận hành. WhatsApp: 6669 1771.",
  "ar": "تديره وزارة الصحة. WhatsApp: ‎6669 1771."
 },
 "Suicide prevention line, in Vietnamese and English.": {
  "es": "Línea de prevención del suicidio, en vietnamita e inglés.",
  "ca": "Línia de prevenció del suïcidi, en vietnamita i en anglès.",
  "fr": "Ligne de prévention du suicide, en vietnamien et en anglais.",
  "de": "Krisentelefon zur Suizidprävention, auf Vietnamesisch und Englisch.",
  "it": "Linea per la prevenzione del suicidio, in vietnamita e inglese.",
  "pt": "Linha de prevenção do suicídio, em vietnamita e inglês.",
  "ja": "自殺予防の相談電話です。ベトナム語と英語で対応しています。",
  "zh": "自杀预防热线，提供越南语和英语服务。",
  "ko": "베트남어와 영어로 상담하는 자살 예방 상담전화예요.",
  "hi": "आत्महत्या रोकथाम हेल्पलाइन, वियतनामी और अंग्रेज़ी में।",
  "id": "Layanan pencegahan bunuh diri, dalam bahasa Vietnam dan Inggris.",
  "tr": "İntihar önleme hattı. Vietnamca ve İngilizce hizmet verir.",
  "ru": "Горячая линия по предотвращению самоубийств, на вьетнамском и английском языках.",
  "vi": "Đường dây nóng phòng chống tự tử, hỗ trợ bằng tiếng Việt và tiếng Anh.",
  "ar": "خط للوقاية من الانتحار، بالفيتنامية والإنجليزية."
 },
 "Suicide prevention line.": {
  "es": "Línea de prevención del suicidio.",
  "ca": "Línia de prevenció del suïcidi.",
  "fr": "Ligne de prévention du suicide.",
  "de": "Krisentelefon zur Suizidprävention.",
  "it": "Linea per la prevenzione del suicidio.",
  "pt": "Linha de prevenção do suicídio.",
  "ja": "自殺予防の相談電話です。",
  "zh": "自杀预防热线。",
  "ko": "자살 예방 상담전화예요.",
  "hi": "आत्महत्या रोकथाम हेल्पलाइन।",
  "id": "Layanan pencegahan bunuh diri.",
  "tr": "İntihar önleme hattı.",
  "ru": "Горячая линия по предотвращению самоубийств.",
  "vi": "Đường dây nóng phòng chống tự tử.",
  "ar": "خط للوقاية من الانتحار."
 },
 "Sun and Mon, 05:30–23:00 · Tue–Fri, 09:00–16:00 and 19:30–23:00 · Sat, 09:00–23:00": {
  "es": "Domingos y lunes, de 05:30 a 23:00 · De martes a viernes, de 09:00 a 16:00 y de 19:30 a 23:00 · Sábados, de 09:00 a 23:00",
  "ca": "Diumenges i dilluns, de 5:30 a 23:00 · De dimarts a divendres, de 9:00 a 16:00 i de 19:30 a 23:00 · Dissabtes, de 9:00 a 23:00",
  "fr": "Dimanche et lundi, de 5 h 30 à 23 h · Du mardi au vendredi, de 9 h à 16 h et de 19 h 30 à 23 h · Samedi, de 9 h à 23 h",
  "de": "So. und Mo., 05:30–23:00 Uhr · Di.–Fr., 09:00–16:00 und 19:30–23:00 Uhr · Sa., 09:00–23:00 Uhr",
  "it": "Domenica e lunedì, dalle 05:30 alle 23:00 · Dal martedì al venerdì, dalle 09:00 alle 16:00 e dalle 19:30 alle 23:00 · Sabato, dalle 09:00 alle 23:00",
  "pt": "Ao domingo e à segunda, das 5h30 às 23h · De terça a sexta, das 9h às 16h e das 19h30 às 23h · Ao sábado, das 9h às 23h",
  "ja": "日・月曜 5:30〜23:00 · 火〜金曜 9:00〜16:00、19:30〜23:00 · 土曜 9:00〜23:00",
  "zh": "周日和周一 05:30–23:00 · 周二至周五 09:00–16:00 和 19:30–23:00 · 周六 09:00–23:00",
  "ko": "일요일과 월요일 05:30~23:00 · 화~금요일 09:00~16:00, 19:30~23:00 · 토요일 09:00~23:00",
  "hi": "रवि और सोम, 05:30–23:00 · मंगल–शुक्र, 09:00–16:00 और 19:30–23:00 · शनि, 09:00–23:00",
  "id": "Minggu dan Senin, 05.30–23.00 · Selasa–Jumat, 09.00–16.00 dan 19.30–23.00 · Sabtu, 09.00–23.00",
  "tr": "Pazar ve Pazartesi, 05:30–23:00 · Salı–Cuma, 09:00–16:00 ve 19:30–23:00 · Cumartesi, 09:00–23:00",
  "ru": "Вс и Пн, 05:30–23:00 · Вт–Пт, 09:00–16:00 и 19:30–23:00 · Сб, 09:00–23:00",
  "vi": "Chủ Nhật và Thứ Hai, 05:30–23:00 · Thứ Ba đến Thứ Sáu, 09:00–16:00 và 19:30–23:00 · Thứ Bảy, 09:00–23:00",
  "ar": "الأحد والاثنين، من 05:30 إلى 23:00 · من الثلاثاء إلى الجمعة، من 09:00 إلى 16:00 ومن 19:30 إلى 23:00 · السبت، من 09:00 إلى 23:00"
 },
 "Sun–Thu, 08:00–20:00 · Sat, 13:00–20:00": {
  "es": "De domingo a jueves, de 08:00 a 20:00 · Sábados, de 13:00 a 20:00",
  "ca": "De diumenge a dijous, de 8:00 a 20:00 · Dissabtes, de 13:00 a 20:00",
  "fr": "Du dimanche au jeudi, de 8 h à 20 h · Samedi, de 13 h à 20 h",
  "de": "So.–Do., 08:00–20:00 Uhr · Sa., 13:00–20:00 Uhr",
  "it": "Dalla domenica al giovedì, dalle 08:00 alle 20:00 · Sabato, dalle 13:00 alle 20:00",
  "pt": "De domingo a quinta, das 8h às 20h · Ao sábado, das 13h às 20h",
  "ja": "日〜木曜 8:00〜20:00 · 土曜 13:00〜20:00",
  "zh": "周日至周四 08:00–20:00 · 周六 13:00–20:00",
  "ko": "일~목요일 08:00~20:00 · 토요일 13:00~20:00",
  "hi": "रवि–गुरु, 08:00–20:00 · शनि, 13:00–20:00",
  "id": "Minggu–Kamis, 08.00–20.00 · Sabtu, 13.00–20.00",
  "tr": "Pazar–Perşembe, 08:00–20:00 · Cumartesi, 13:00–20:00",
  "ru": "Вс–Чт, 08:00–20:00 · Сб, 13:00–20:00",
  "vi": "Chủ Nhật đến Thứ Năm, 08:00–20:00 · Thứ Bảy, 13:00–20:00",
  "ar": "من الأحد إلى الخميس، من 08:00 إلى 20:00 · السبت، من 13:00 إلى 20:00"
 },
 "Sun–Thu, 16:00–03:00 · Fri, Sat and holiday eves, 18:00–24:00": {
  "es": "De domingo a jueves, de 16:00 a 03:00 · Viernes, sábados y vísperas de festivo, de 18:00 a 24:00",
  "ca": "De diumenge a dijous, de 16:00 a 3:00 · Divendres, dissabtes i vigílies de festius, de 18:00 a 24:00",
  "fr": "Du dimanche au jeudi, de 16 h à 3 h du matin · Vendredi, samedi et veilles de fêtes, de 18 h à minuit",
  "de": "So.–Do., 16:00–03:00 Uhr · Fr., Sa. und am Vorabend von Feiertagen, 18:00–24:00 Uhr",
  "it": "Dalla domenica al giovedì, dalle 16:00 alle 03:00 di notte · Venerdì, sabato e prefestivi, dalle 18:00 alle 24:00",
  "pt": "De domingo a quinta, das 16h às 3h da madrugada · À sexta, ao sábado e em vésperas de feriado, das 18h às 24h",
  "ja": "日〜木曜 16:00〜翌3:00 · 金・土曜、祝前日 18:00〜24:00",
  "zh": "周日至周四 16:00–次日 03:00 · 周五、周六及节日前夕 18:00–24:00",
  "ko": "일~목요일 16:00~다음 날 03:00 · 금요일, 토요일, 공휴일 전날 18:00~24:00",
  "hi": "रवि–गुरु, 16:00–03:00 · शुक्र, शनि और छुट्टियों की पूर्व संध्या, 18:00–24:00",
  "id": "Minggu–Kamis, 16.00–03.00 · Jumat, Sabtu, dan sehari sebelum hari raya, 18.00–24.00",
  "tr": "Pazar–Perşembe, 16:00–03:00 · Cuma, Cumartesi ve bayram arifeleri, 18:00–24:00",
  "ru": "Вс–Чт, 16:00–03:00 · Пт, Сб и предпраздничные дни, 18:00–24:00",
  "vi": "Chủ Nhật đến Thứ Năm, 16:00–03:00 sáng hôm sau · Thứ Sáu, Thứ Bảy và đêm trước ngày lễ, 18:00–24:00",
  "ar": "من الأحد إلى الخميس، من 16:00 إلى 03:00 · الجمعة والسبت وعشية الأعياد، من 18:00 إلى 24:00"
 },
 "Text HOME (or HOLA, in Spanish) to 741741. Free on AT&T, T-Mobile, Sprint and Verizon.": {
  "es": "Envía HOME (o HOLA, en español) por SMS al 741741. Es gratuito con AT&T, T-Mobile, Sprint y Verizon.",
  "ca": "Envia un SMS amb la paraula HOME (o HOLA, en espanyol) al 741741. Gratuït amb AT&T, T-Mobile, Sprint i Verizon.",
  "fr": "Envoyez HOME (ou HOLA, en espagnol) par SMS au 741741. Gratuit chez AT&T, T-Mobile, Sprint et Verizon.",
  "de": "Schreib HOME (oder HOLA, auf Spanisch) per SMS an 741741. Kostenlos bei AT&T, T-Mobile, Sprint und Verizon.",
  "it": "Invia un SMS con la parola HOME (o HOLA, in spagnolo) al numero 741741. Gratuito per i clienti AT&T, T-Mobile, Sprint e Verizon.",
  "pt": "Envia a palavra HOME (ou HOLA, em espanhol) por SMS para o 741741. Gratuito para clientes da AT&T, T-Mobile, Sprint e Verizon.",
  "ja": "741741 に「HOME」（スペイン語なら「HOLA」）と SMS を送ってください。AT&T、T-Mobile、Sprint、Verizon の回線なら無料です。",
  "zh": "编辑短信 HOME（西班牙语请用 HOLA）发送至 741741。AT&T、T-Mobile、Sprint 和 Verizon 用户免费。",
  "ko": "741741로 HOME이라고 문자를 보내세요. 스페인어는 HOLA라고 보내면 돼요. AT&T, T-Mobile, Sprint, Verizon 가입자는 무료예요.",
  "hi": "741741 पर HOME (या स्पेनिश में HOLA) लिखकर SMS भेजें। AT&T, T-Mobile, Sprint और Verizon नेटवर्क पर मुफ़्त।",
  "id": "Kirim SMS berisi HOME (atau HOLA, dalam bahasa Spanyol) ke 741741. Gratis untuk pengguna AT&T, T-Mobile, Sprint, dan Verizon.",
  "tr": "HOME (İspanyolca için HOLA) yazıp 741741'e SMS gönder. AT&T, T-Mobile, Sprint ve Verizon abonelerine ücretsiz.",
  "ru": "Отправьте SMS со словом HOME (или HOLA — на испанском) на номер 741741. Бесплатно для абонентов AT&T, T-Mobile, Sprint и Verizon.",
  "vi": "Nhắn tin HOME (hoặc HOLA để nhắn bằng tiếng Tây Ban Nha) đến số 741741. Miễn phí với các nhà mạng AT&T, T-Mobile, Sprint và Verizon.",
  "ar": "أرسل كلمة HOME (أو HOLA بالإسبانية) في رسالة نصية إلى 741741. مجاني لمشتركي AT&T وT-Mobile وSprint وVerizon."
 },
 "Text SHOUT to 85258. Free and confidential.": {
  "es": "Envía SHOUT por SMS al 85258. Gratuito y confidencial.",
  "ca": "Envia un SMS amb la paraula SHOUT al 85258. Gratuït i confidencial.",
  "fr": "Envoyez SHOUT par SMS au 85258. Gratuit et confidentiel.",
  "de": "Schreib SHOUT per SMS an 85258. Kostenlos und vertraulich.",
  "it": "Invia un SMS con la parola SHOUT al numero 85258. Gratuito e riservato.",
  "pt": "Envia a palavra SHOUT por SMS para o 85258. Gratuito e confidencial.",
  "ja": "85258 に「SHOUT」と SMS を送ってください。無料で、秘密は守られます。",
  "zh": "编辑短信 SHOUT 发送至 85258。免费、保密。",
  "ko": "85258로 SHOUT라고 문자를 보내세요. 무료이고 비밀이 보장돼요.",
  "hi": "85258 पर SHOUT लिखकर SMS भेजें। मुफ़्त और गोपनीय।",
  "id": "Kirim SMS berisi SHOUT ke 85258. Gratis dan rahasia.",
  "tr": "SHOUT yazıp 85258'e SMS gönder. Ücretsiz ve gizli.",
  "ru": "Отправьте SMS со словом SHOUT на номер 85258. Бесплатно и конфиденциально.",
  "vi": "Nhắn tin SHOUT đến số 85258. Miễn phí và bảo mật.",
  "ar": "أرسل كلمة SHOUT في رسالة نصية إلى 85258. مجاني وسرّي."
 },
 "Thai: press 1. English: press 2 and they call you back.": {
  "es": "En tailandés: marca el 1. En inglés: marca el 2 y te devuelven la llamada.",
  "ca": "En tailandès: prem l'1. En anglès: prem el 2 i et tornaran la trucada.",
  "fr": "Pour le thaï, tapez 1. Pour l'anglais, tapez 2 et on vous rappelle.",
  "de": "Auf Thai: Taste 1. Auf Englisch: Taste 2, dann wirst du zurückgerufen.",
  "it": "Per il thailandese, premi 1. Per l'inglese, premi 2 e ti richiameranno.",
  "pt": "Em tailandês: marca a opção 1. Em inglês: marca a opção 2 e ligam-te de volta.",
  "ja": "タイ語は 1 を押してください。英語は 2 を押すと、折り返し電話がかかってきます。",
  "zh": "泰语服务请按 1。英语服务请按 2，工作人员会给你回电。",
  "ko": "태국어는 1번을 누르세요. 영어는 2번을 누르면 상담원이 다시 전화해 줘요.",
  "hi": "थाई के लिए 1 दबाएँ। अंग्रेज़ी के लिए 2 दबाएँ, वे आपको वापस कॉल करेंगे।",
  "id": "Bahasa Thai: tekan 1. Bahasa Inggris: tekan 2, lalu mereka akan meneleponmu kembali.",
  "tr": "Tayca için 1'i tuşla. İngilizce için 2'yi tuşla; seni geri ararlar.",
  "ru": "На тайском: нажмите 1. На английском: нажмите 2, и вам перезвонят.",
  "vi": "Tiếng Thái: nhấn phím 1. Tiếng Anh: nhấn phím 2, họ sẽ gọi lại cho bạn.",
  "ar": "للتايلاندية: اضغط 1. للإنجليزية: اضغط 2 وسيعاودون الاتصال بك."
 },
 "Trained volunteers. WhatsApp: 9151 1767.": {
  "es": "Te atienden voluntarios con formación. WhatsApp: 9151 1767.",
  "ca": "T'atenen voluntaris amb formació. WhatsApp: 9151 1767.",
  "fr": "Des bénévoles formés vous répondent. WhatsApp : 9151 1767.",
  "de": "Geschulte Ehrenamtliche. WhatsApp: 9151 1767.",
  "it": "Rispondono volontari formati. WhatsApp: 9151 1767.",
  "pt": "Atendimento por voluntários com formação. WhatsApp: 9151 1767.",
  "ja": "訓練を受けたボランティアが対応します。WhatsApp：9151 1767。",
  "zh": "由受过培训的志愿者接听。WhatsApp：9151 1767。",
  "ko": "교육받은 자원봉사자가 상담해요. WhatsApp: 9151 1767.",
  "hi": "प्रशिक्षित स्वयंसेवक। WhatsApp: 9151 1767।",
  "id": "Dilayani oleh relawan terlatih. WhatsApp: 9151 1767.",
  "tr": "Aramaları eğitim almış gönüllüler yanıtlar. WhatsApp: 9151 1767.",
  "ru": "Отвечают обученные волонтёры. WhatsApp: 9151 1767.",
  "vi": "Do tình nguyện viên đã qua đào tạo hỗ trợ. WhatsApp: 9151 1767.",
  "ar": "يقدّم الدعم متطوعون مدرَّبون. WhatsApp: ‎9151 1767."
 },
 "Volunteer psychologists and psychology students.": {
  "es": "Te atienden voluntarios: psicólogos y estudiantes de psicología.",
  "ca": "T'atenen psicòlegs voluntaris i estudiants de psicologia.",
  "fr": "Des bénévoles vous répondent : des psychologues et des étudiants en psychologie.",
  "de": "Ehrenamtliche Psychologinnen und Psychologen sowie Psychologiestudierende.",
  "it": "Rispondono volontari: psicologi e studenti di psicologia.",
  "pt": "Atendimento por voluntários: psicólogos e estudantes de psicologia.",
  "ja": "ボランティアの心理士と、心理学を学ぶ学生が対応します。",
  "zh": "由心理咨询师和心理学专业学生志愿接听。",
  "ko": "심리 전문가와 심리학 전공 학생들이 자원봉사로 상담해요.",
  "hi": "स्वयंसेवी मनोवैज्ञानिक और मनोविज्ञान के छात्र।",
  "id": "Dilayani oleh psikolog relawan dan mahasiswa psikologi.",
  "tr": "Aramaları gönüllü psikologlar ve psikoloji öğrencileri yanıtlar.",
  "ru": "Отвечают психологи-волонтёры и студенты-психологи.",
  "vi": "Do các nhà tâm lý học và sinh viên ngành tâm lý tình nguyện hỗ trợ.",
  "ar": "يقدّم الدعم أخصائيون نفسيون متطوعون وطلاب علم النفس."
 },
 "Volunteers. From Buenos Aires City and Greater Buenos Aires, dial 135 for free.": {
  "es": "Te atienden voluntarios. Desde la Ciudad de Buenos Aires y el Gran Buenos Aires, marca el 135 (llamada gratuita).",
  "ca": "T'atenen voluntaris. Des de la Ciutat de Buenos Aires i el Gran Buenos Aires, truca gratuïtament al 135.",
  "fr": "Des bénévoles vous répondent. Depuis la ville de Buenos Aires et le Grand Buenos Aires, composez le 135 (appel gratuit).",
  "de": "Hier helfen Ehrenamtliche. Aus der Stadt und dem Großraum Buenos Aires kannst du kostenlos 135 wählen.",
  "it": "Rispondono volontari. Dalla città di Buenos Aires e dalla Grande Buenos Aires, chiama gratuitamente il 135.",
  "pt": "Atendimento por voluntários. A partir da cidade de Buenos Aires e da Grande Buenos Aires, liga gratuitamente para o 135.",
  "ja": "ボランティアが対応します。ブエノスアイレス市と大ブエノスアイレス圏からは、135 に無料でかけられます。",
  "zh": "由志愿者接听。在布宜诺斯艾利斯市和大布宜诺斯艾利斯地区，可免费拨打 135。",
  "ko": "자원봉사자가 상담해요. 부에노스아이레스시와 부에노스아이레스 광역권에서는 135번에 무료로 전화할 수 있어요.",
  "hi": "स्वयंसेवकों द्वारा संचालित। ब्यूनस आयर्स शहर और ग्रेटर ब्यूनस आयर्स से 135 पर मुफ़्त कॉल करें।",
  "id": "Dilayani oleh relawan. Dari Kota Buenos Aires dan Buenos Aires Raya, hubungi 135 secara gratis.",
  "tr": "Aramaları gönüllüler yanıtlar. Buenos Aires şehrinden ve Büyük Buenos Aires'ten 135'i ücretsiz arayabilirsin.",
  "ru": "Отвечают волонтёры. Из города Буэнос-Айрес и Большого Буэнос-Айреса наберите 135 — это бесплатно.",
  "vi": "Do tình nguyện viên hỗ trợ. Từ Thành phố Buenos Aires và vùng đô thị Buenos Aires, bạn có thể gọi miễn phí số 135.",
  "ar": "يديره متطوعون. من مدينة بوينس آيرس ومنطقة بوينس آيرس الكبرى، اطلب 135 مجانًا."
 },
 "Wed–Sun, 13:00–20:30": {
  "es": "De miércoles a domingo, de 13:00 a 20:30",
  "ca": "De dimecres a diumenge, de 13:00 a 20:30",
  "fr": "Du mercredi au dimanche, de 13 h à 20 h 30",
  "de": "Mi.–So., 13:00–20:30 Uhr",
  "it": "Dal mercoledì alla domenica, dalle 13:00 alle 20:30",
  "pt": "De quarta a domingo, das 13h às 20h30",
  "ja": "水〜日曜 13:00〜20:30",
  "zh": "周三至周日 13:00–20:30",
  "ko": "수~일요일 13:00~20:30",
  "hi": "बुध–रवि, 13:00–20:30",
  "id": "Rabu–Minggu, 13.00–20.30",
  "tr": "Çarşamba–Pazar, 13:00–20:30",
  "ru": "Ср–Вс, 13:00–20:30",
  "vi": "Thứ Tư đến Chủ Nhật, 13:00–20:30",
  "ar": "من الأربعاء إلى الأحد، من 13:00 إلى 20:30"
 }
};

  var registrado = false;
  function registrar() {
    if (registrado) return;
    try {
      if (typeof CF_UI_MAP === 'undefined' || !CF_UI_MAP) return;     /* build/i18n4.js aún no ha cargado */
      Object.keys(TEXTOS).forEach(function (en) {
        var ya = CF_UI_MAP[en] || {}, fila = {};
        Object.keys(TEXTOS[en]).forEach(function (l) { fila[l] = TEXTOS[en][l]; });
        Object.keys(ya).forEach(function (l) { fila[l] = ya[l]; });  /* lo que ya traduce la app, manda */
        CF_UI_MAP[en] = fila;
      });
      registrado = true;
    } catch (e) {}
  }
  try {
    window.addEventListener('DOMContentLoaded', registrar);
    window.addEventListener('load', registrar);
  } catch (e) {}

  function norm(s) { return String(s == null ? '' : s).trim().toLowerCase(); }
  var BY_CODE = {}, BY_NAME = {};
  COUNTRIES.forEach(function (b) { BY_CODE[b.code] = b; BY_NAME[norm(b.country)] = b; });

  var API = {
    verified: VERIFICADO,
    forCountry: function (code) { registrar(); return BY_CODE[String(code == null ? '' : code).trim().toUpperCase()] || INTERNATIONAL; },
    forCountryName: function (name) { registrar(); return (name && BY_NAME[norm(name)]) || INTERNATIONAL; },
    intl: function () { registrar(); return INTERNATIONAL; }
  };
  /* all e international se leen como propiedades (la hoja hace CFC.international y [CFC.international].concat(CFC.all)):
     al leerlas también se registran los textos */
  Object.defineProperty(API, 'all', { enumerable: true, get: function () { registrar(); return COUNTRIES; } });
  Object.defineProperty(API, 'international', { enumerable: true, get: function () { registrar(); return INTERNATIONAL; } });
  window.CFCrisis = API;
})();

}catch(e){cfFallo(e)}
try{
/* ===== Chronic Friends · SL18 — Espejo local de contraseña ROBUSTO ===========
   Capa persistente (webapp/vendor/): sobrevive a los reexports de Claude Design.

   PROBLEMA que resuelve: el login offline guardaba un "eco" de la contraseña con
   djb2 (un hash NO criptográfico y SIN sal): rápido de romper por fuerza bruta si
   alguien accede al almacenamiento del móvil. Esto lo sustituye por PBKDF2-SHA256
   con sal aleatoria y muchas iteraciones (Web Crypto del propio navegador/WebView).

   IMPORTANTE: la autenticación REAL es Firebase Auth (en el servidor). Este espejo
   es SOLO para desbloquear la app sin conexión; nunca es la seguridad principal.

   API (async, devuelven Promise):
     CFHash.make(password)            -> "pbkdf2$<iter>$<saltB64>$<hashB64>"  (o "weak$..." si no hay Web Crypto)
     CFHash.verify(password, stored)  -> true/false   (compara en tiempo ~constante)
     CFHash.available                 -> true si Web Crypto está disponible (hash fuerte)

   Uso desde la app (cuando se aplique el prompt SL18 en Claude Design):
     var rec = await CFHash.make(pass);   // guardar `rec` en vez del djb2
     if (await CFHash.verify(intento, rec)) { ...desbloquear... }
   ===================================================================== */
(function () {
  'use strict';

  var ITER = 150000;                 /* iteraciones PBKDF2 (coste de fuerza bruta) */
  var subtle = null;
  try { subtle = (window.crypto && window.crypto.subtle) || null; } catch (e) { subtle = null; }
  function getRandom(n) {
    try { var a = new Uint8Array(n); window.crypto.getRandomValues(a); return a; } catch (e) { return null; }
  }

  /* ---- utilidades base64 <-> bytes ------------------------------------- */
  function bytesToB64(bytes) {
    var bin = ''; for (var i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
    return btoa(bin);
  }
  function b64ToBytes(b64) {
    var bin = atob(b64), out = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }
  function enc(str) { return new TextEncoder().encode(str); }

  /* ---- PBKDF2-SHA256 (fuerte, si hay Web Crypto) ----------------------- */
  function pbkdf2(password, saltBytes, iter) {
    return subtle.importKey('raw', enc(password), { name: 'PBKDF2' }, false, ['deriveBits'])
      .then(function (key) {
        return subtle.deriveBits(
          { name: 'PBKDF2', salt: saltBytes, iterations: iter, hash: 'SHA-256' },
          key, 256
        );
      })
      .then(function (bits) { return new Uint8Array(bits); });
  }

  /* ---- fallback SIN Web Crypto: sha-256 propio con sal (mejor que djb2,
          pero sin las iteraciones; se marca "weak$" para poder migrar luego) --- */
  function weakHash(password, salt) {
    /* FNV-1a de 64 bits (2×32) sobre salt+password: no es criptográfico, pero
       rompe la trivialidad del djb2 sin sal. Solo se usa si NO hay Web Crypto. */
    var s = salt + '|' + password;
    var h1 = 0x811c9dc5, h2 = 0xcbf29ce4;
    for (var i = 0; i < s.length; i++) {
      var c = s.charCodeAt(i);
      h1 = (h1 ^ c) >>> 0; h1 = (h1 * 0x01000193) >>> 0;
      h2 = (h2 ^ ((c * 7 + i) & 0xff)) >>> 0; h2 = (h2 * 0x01000193) >>> 0;
    }
    return ('00000000' + h1.toString(16)).slice(-8) + ('00000000' + h2.toString(16)).slice(-8);
  }

  /* comparación en tiempo aproximadamente constante (evita timing attacks) */
  function slowEq(a, b) {
    if (a.length !== b.length) return false;
    var r = 0; for (var i = 0; i < a.length; i++) r |= (a.charCodeAt(i) ^ b.charCodeAt(i));
    return r === 0;
  }

  window.CFHash = {
    available: !!(subtle && getRandom(1)),

    make: function (password) {
      password = String(password == null ? '' : password);
      if (subtle && getRandom(1)) {
        var salt = getRandom(16);
        return pbkdf2(password, salt, ITER).then(function (hash) {
          return 'pbkdf2$' + ITER + '$' + bytesToB64(salt) + '$' + bytesToB64(hash);
        }).catch(function () {
          var s = Math.abs(0 | (Date.parse('2020-01-01'))).toString(36); /* sal débil determinista de respaldo */
          return 'weak$' + s + '$' + weakHash(password, s);
        });
      }
      var salt = (getRandom(6) ? bytesToB64(getRandom(6)) : 'nosalt');
      return Promise.resolve('weak$' + salt + '$' + weakHash(password, salt));
    },

    verify: function (password, stored) {
      password = String(password == null ? '' : password);
      stored = String(stored == null ? '' : stored);
      var parts = stored.split('$');
      if (parts[0] === 'pbkdf2' && parts.length === 4 && subtle) {
        var iter = parseInt(parts[1], 10) || ITER;
        var salt = b64ToBytes(parts[2]);
        return pbkdf2(password, salt, iter).then(function (hash) {
          return slowEq(bytesToB64(hash), parts[3]);
        }).catch(function () { return false; });
      }
      if (parts[0] === 'weak' && parts.length === 3) {
        return Promise.resolve(slowEq(weakHash(password, parts[1]), parts[2]));
      }
      return Promise.resolve(false);   /* formato desconocido (p.ej. djb2 viejo) → obliga a re-login online */
    }
  };
  try { console.log('[CFHash] espejo de contraseña cargado · Web Crypto=' + window.CFHash.available); } catch (e) {}
})();

}catch(e){cfFallo(e)}
try{
(function(){function _extends(){return _extends=Object.assign?Object.assign.bind():function(n){for(var e=1;e<arguments.length;e++){var t=arguments[e];for(var r in t)({}).hasOwnProperty.call(t,r)&&(n[r]=t[r]);}return n;},_extends.apply(null,arguments);}/* ===== Icons (functional UI glyphs) + Forest scene ===== */const Ic={menu:p=>/*#__PURE__*/React.createElement("svg",_extends({viewBox:"0 0 24 24",width:"22",height:"22",fill:"none",stroke:"currentColor",strokeWidth:"2.2",strokeLinecap:"round"},p),/*#__PURE__*/React.createElement("path",{d:"M4 7h16M4 12h16M4 17h10"})),arrowR:p=>/*#__PURE__*/React.createElement("svg",_extends({viewBox:"0 0 24 24",width:"22",height:"22",fill:"none",stroke:"currentColor",strokeWidth:"2.2",strokeLinecap:"round",strokeLinejoin:"round"},p),/*#__PURE__*/React.createElement("path",{d:"M5 12h14M13 6l6 6-6 6"})),back:p=>/*#__PURE__*/React.createElement("svg",_extends({viewBox:"0 0 24 24",width:"22",height:"22",fill:"none",stroke:"currentColor",strokeWidth:"2.2",strokeLinecap:"round",strokeLinejoin:"round"},p),/*#__PURE__*/React.createElement("path",{d:"M15 18l-6-6 6-6"})),mail:p=>/*#__PURE__*/React.createElement("svg",_extends({viewBox:"0 0 24 24",width:"22",height:"22",fill:"none",stroke:"currentColor",strokeWidth:"2",strokeLinecap:"round",strokeLinejoin:"round"},p),/*#__PURE__*/React.createElement("rect",{x:"3",y:"5",width:"18",height:"14",rx:"2.5"}),/*#__PURE__*/React.createElement("path",{d:"M4.5 7.5l7.5 5.5 7.5-5.5"})),dots:p=>/*#__PURE__*/React.createElement("svg",_extends({viewBox:"0 0 24 24",width:"22",height:"22",fill:"currentColor"},p),/*#__PURE__*/React.createElement("circle",{cx:"12",cy:"5",r:"2"}),/*#__PURE__*/React.createElement("circle",{cx:"12",cy:"12",r:"2"}),/*#__PURE__*/React.createElement("circle",{cx:"12",cy:"19",r:"2"})),pill:p=>/*#__PURE__*/React.createElement("svg",_extends({viewBox:"0 0 24 24",width:"22",height:"22",fill:"none",stroke:"currentColor",strokeWidth:"2",strokeLinecap:"round",strokeLinejoin:"round"},p),/*#__PURE__*/React.createElement("rect",{x:"3",y:"8",width:"18",height:"8",rx:"4",transform:"rotate(45 12 12)"}),/*#__PURE__*/React.createElement("path",{d:"M8.5 8.5l7 7"})),capsule:p=>/*#__PURE__*/React.createElement("svg",_extends({viewBox:"0 0 24 24",width:"22",height:"22",fill:"none",stroke:"currentColor",strokeWidth:"2",strokeLinecap:"round",strokeLinejoin:"round"},p),/*#__PURE__*/React.createElement("rect",{x:"3",y:"8",width:"18",height:"8",rx:"4",transform:"rotate(45 12 12)"})),syringe:p=>/*#__PURE__*/React.createElement("svg",_extends({viewBox:"0 0 24 24",width:"22",height:"22",fill:"none",stroke:"currentColor",strokeWidth:"2",strokeLinecap:"round",strokeLinejoin:"round"},p),/*#__PURE__*/React.createElement("path",{d:"m18 2 4 4"}),/*#__PURE__*/React.createElement("path",{d:"m17 7 3-3"}),/*#__PURE__*/React.createElement("path",{d:"M19 9 8.7 19.3c-1 1-2.5 1-3.4 0l-.6-.6c-1-1-1-2.5 0-3.4L15 5"}),/*#__PURE__*/React.createElement("path",{d:"m9 11 4 4"}),/*#__PURE__*/React.createElement("path",{d:"m5 19-3 3"}),/*#__PURE__*/React.createElement("path",{d:"m14 4 6 6"})),meal:p=>/*#__PURE__*/React.createElement("svg",_extends({viewBox:"0 0 24 24",width:"22",height:"22",fill:"none",stroke:"currentColor",strokeWidth:"2",strokeLinecap:"round",strokeLinejoin:"round"},p),/*#__PURE__*/React.createElement("path",{d:"M5 3v8M8 3v8M6.5 11v10M16 3c-2 0-3 2-3 5s1 5 3 5m0-10v18"})),drop:p=>/*#__PURE__*/React.createElement("svg",_extends({viewBox:"0 0 24 24",width:"22",height:"22",fill:"none",stroke:"currentColor",strokeWidth:"2",strokeLinecap:"round",strokeLinejoin:"round"},p),/*#__PURE__*/React.createElement("path",{d:"M12 3c3 4 6 7 6 10.5a6 6 0 1 1-12 0C6 10 9 7 12 3z"})),pulse:p=>/*#__PURE__*/React.createElement("svg",_extends({viewBox:"0 0 24 24",width:"22",height:"22",fill:"none",stroke:"currentColor",strokeWidth:"2",strokeLinecap:"round",strokeLinejoin:"round"},p),/*#__PURE__*/React.createElement("path",{d:"M3 12h4l2-6 4 14 2-8h6"})),sun:p=>/*#__PURE__*/React.createElement("svg",_extends({viewBox:"0 0 24 24",width:"22",height:"22",fill:"none",stroke:"currentColor",strokeWidth:"2",strokeLinecap:"round",strokeLinejoin:"round"},p),/*#__PURE__*/React.createElement("circle",{cx:"12",cy:"12",r:"4"}),/*#__PURE__*/React.createElement("path",{d:"M12 2v2M12 20v2M4 12H2M22 12h-2M5 5l1.5 1.5M17.5 17.5L19 19M19 5l-1.5 1.5M6.5 17.5L5 19"})),cam:p=>/*#__PURE__*/React.createElement("svg",_extends({viewBox:"0 0 24 24",width:"22",height:"22",fill:"none",stroke:"currentColor",strokeWidth:"2",strokeLinecap:"round",strokeLinejoin:"round"},p),/*#__PURE__*/React.createElement("path",{d:"M3 8a2 2 0 0 1 2-2h2l1.5-2h7L17 6h2a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"}),/*#__PURE__*/React.createElement("circle",{cx:"12",cy:"12.5",r:"3.5"})),plus:p=>/*#__PURE__*/React.createElement("svg",_extends({viewBox:"0 0 24 24",width:"22",height:"22",fill:"none",stroke:"currentColor",strokeWidth:"2.4",strokeLinecap:"round"},p),/*#__PURE__*/React.createElement("path",{d:"M12 5v14M5 12h14"})),search:p=>/*#__PURE__*/React.createElement("svg",_extends({viewBox:"0 0 24 24",width:"22",height:"22",fill:"none",stroke:"currentColor",strokeWidth:"2.2",strokeLinecap:"round",strokeLinejoin:"round"},p),/*#__PURE__*/React.createElement("circle",{cx:"11",cy:"11",r:"7"}),/*#__PURE__*/React.createElement("path",{d:"M21 21l-4.3-4.3"})),copy:p=>/*#__PURE__*/React.createElement("svg",_extends({viewBox:"0 0 24 24",width:"22",height:"22",fill:"none",stroke:"currentColor",strokeWidth:"2",strokeLinecap:"round",strokeLinejoin:"round"},p),/*#__PURE__*/React.createElement("rect",{x:"9",y:"9",width:"11",height:"11",rx:"2.2"}),/*#__PURE__*/React.createElement("path",{d:"M5 15V5a2 2 0 0 1 2-2h8"})),send:p=>/*#__PURE__*/React.createElement("svg",_extends({viewBox:"0 0 24 24",width:"22",height:"22",fill:"currentColor"},p),/*#__PURE__*/React.createElement("path",{d:"M3.4 20.4l17.4-7.5c.9-.4.9-1.6 0-2L3.4 3.6c-.7-.3-1.5.3-1.3 1.1L3.8 11 13 12l-9.2 1-1.7 5.3c-.2.8.6 1.4 1.3 1.1z"})),users:p=>/*#__PURE__*/React.createElement("svg",_extends({viewBox:"0 0 24 24",width:"27",height:"27",fill:"none",stroke:"currentColor",strokeWidth:"1.7",strokeLinecap:"round",strokeLinejoin:"round"},p),/*#__PURE__*/React.createElement("circle",{cx:"12",cy:"8.6",r:"3"}),/*#__PURE__*/React.createElement("path",{d:"M6.4 19.2a5.6 5.6 0 0 1 11.2 0"}),/*#__PURE__*/React.createElement("circle",{cx:"4.8",cy:"8",r:"2.2"}),/*#__PURE__*/React.createElement("path",{d:"M1 17.4a4 4 0 0 1 4.3-3.8"}),/*#__PURE__*/React.createElement("circle",{cx:"19.2",cy:"8",r:"2.2"}),/*#__PURE__*/React.createElement("path",{d:"M23 17.4a4 4 0 0 0-4.3-3.8"})),heart:p=>/*#__PURE__*/React.createElement("svg",_extends({viewBox:"0 0 24 24",width:"22",height:"22",fill:"none",stroke:"currentColor",strokeWidth:"2",strokeLinecap:"round",strokeLinejoin:"round"},p),/*#__PURE__*/React.createElement("path",{d:"M12 20s-7-4.6-9.2-9C1.3 8 2.7 4.5 6 4.5c2 0 3.2 1.3 4 2.5.8-1.2 2-2.5 4-2.5 3.3 0 4.7 3.5 3.2 6.5C19 15.4 12 20 12 20z"})),hand:p=>/*#__PURE__*/React.createElement("svg",_extends({viewBox:"0 0 24 24",width:"22",height:"22",fill:"none",stroke:"currentColor",strokeWidth:"2",strokeLinecap:"round",strokeLinejoin:"round"},p),/*#__PURE__*/React.createElement("path",{d:"M8 11V5.5a1.5 1.5 0 0 1 3 0V11m0-1.5v-3a1.5 1.5 0 0 1 3 0V11m0-1.5a1.5 1.5 0 0 1 3 0V13c0 3.5-2 6.5-5.5 6.5S8 16.5 8 14l-2-3a1.4 1.4 0 0 1 2-2z"})),clip:p=>/*#__PURE__*/React.createElement("svg",_extends({viewBox:"0 0 24 24",width:"22",height:"22",fill:"none",stroke:"currentColor",strokeWidth:"2",strokeLinecap:"round",strokeLinejoin:"round"},p),/*#__PURE__*/React.createElement("rect",{x:"5",y:"4",width:"14",height:"17",rx:"2.5"}),/*#__PURE__*/React.createElement("path",{d:"M9 4.5h6V3H9zM8.5 11l2 2 4-4"})),eye:p=>/*#__PURE__*/React.createElement("svg",_extends({viewBox:"0 0 24 24",width:"22",height:"22",fill:"none",stroke:"currentColor",strokeWidth:"2",strokeLinecap:"round",strokeLinejoin:"round"},p),/*#__PURE__*/React.createElement("path",{d:"M2 12s4-7 10-7 10 7 10 7-4 7-10 7S2 12 2 12z"}),/*#__PURE__*/React.createElement("circle",{cx:"12",cy:"12",r:"3"})),home:p=>/*#__PURE__*/React.createElement("svg",_extends({viewBox:"0 0 24 24",width:"22",height:"22",fill:"none",stroke:"currentColor",strokeWidth:"2",strokeLinecap:"round",strokeLinejoin:"round"},p),/*#__PURE__*/React.createElement("path",{d:"M4 11.5L12 4l8 7.5M6 10v9h12v-9"})),cal:p=>/*#__PURE__*/React.createElement("svg",_extends({viewBox:"0 0 24 24",width:"22",height:"22",fill:"none",stroke:"currentColor",strokeWidth:"2",strokeLinecap:"round",strokeLinejoin:"round"},p),/*#__PURE__*/React.createElement("rect",{x:"3.5",y:"5",width:"17",height:"16",rx:"3"}),/*#__PURE__*/React.createElement("path",{d:"M3.5 9.5h17M8 3v4M16 3v4"})),chat:p=>/*#__PURE__*/React.createElement("svg",_extends({viewBox:"0 0 24 24",width:"22",height:"22",fill:"none",stroke:"currentColor",strokeWidth:"2",strokeLinecap:"round",strokeLinejoin:"round"},p),/*#__PURE__*/React.createElement("path",{d:"M4 5.5h16a1.5 1.5 0 0 1 1.5 1.5v8A1.5 1.5 0 0 1 20 16.5H9l-4.5 4v-4H4A1.5 1.5 0 0 1 2.5 15V7A1.5 1.5 0 0 1 4 5.5z"})),leaf:p=>/*#__PURE__*/React.createElement("svg",_extends({viewBox:"0 0 24 24",width:"22",height:"22",fill:"none",stroke:"currentColor",strokeWidth:"2",strokeLinecap:"round",strokeLinejoin:"round"},p),/*#__PURE__*/React.createElement("path",{d:"M4 20c0-9 6-15 16-15 0 10-6 16-15 15M4 20c2-6 5-9 10-11"})),paw:p=>/*#__PURE__*/React.createElement("svg",_extends({viewBox:"0 0 24 24",width:"22",height:"22",fill:"none",stroke:"currentColor",strokeWidth:"2",strokeLinecap:"round",strokeLinejoin:"round"},p),/*#__PURE__*/React.createElement("ellipse",{cx:"6",cy:"9.5",rx:"1.7",ry:"2.3"}),/*#__PURE__*/React.createElement("ellipse",{cx:"10",cy:"6.5",rx:"1.7",ry:"2.4"}),/*#__PURE__*/React.createElement("ellipse",{cx:"14",cy:"6.5",rx:"1.7",ry:"2.4"}),/*#__PURE__*/React.createElement("ellipse",{cx:"18",cy:"9.5",rx:"1.7",ry:"2.3"}),/*#__PURE__*/React.createElement("path",{d:"M12 12.5c-2.6 0-4.6 1.7-5.2 3.7-.5 1.7.8 3.3 2.6 3.3.9 0 1.7-.4 2.6-.4s1.7.4 2.6.4c1.8 0 3.1-1.6 2.6-3.3-.6-2-2.6-3.7-5.2-3.7z"})),shuffle:p=>/*#__PURE__*/React.createElement("svg",_extends({viewBox:"0 0 24 24",width:"22",height:"22",fill:"none",stroke:"currentColor",strokeWidth:"2",strokeLinecap:"round",strokeLinejoin:"round"},p),/*#__PURE__*/React.createElement("path",{d:"M16 4h4v4M20 4l-6 6M4 20l5-5M16 20h4v-4M4 4l16 16"})),book:p=>/*#__PURE__*/React.createElement("svg",_extends({viewBox:"0 0 24 24",width:"22",height:"22",fill:"none",stroke:"currentColor",strokeWidth:"2",strokeLinecap:"round",strokeLinejoin:"round"},p),/*#__PURE__*/React.createElement("path",{d:"M4 19.5A2.5 2.5 0 0 1 6.5 17H20"}),/*#__PURE__*/React.createElement("path",{d:"M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z"}),/*#__PURE__*/React.createElement("path",{d:"M8 7h7M8 11h5"})),flame:p=>/*#__PURE__*/React.createElement("svg",_extends({viewBox:"0 0 24 24",width:"22",height:"22",fill:"none",stroke:"currentColor",strokeWidth:"2",strokeLinecap:"round",strokeLinejoin:"round"},p),/*#__PURE__*/React.createElement("path",{d:"M12 3c1 3 4 4.5 4 8a4 4 0 0 1-8 0c0-1.4.5-2.4 1.2-3.2C9.6 9 11 7.5 12 3z"}),/*#__PURE__*/React.createElement("path",{d:"M12 21a5 5 0 0 1-5-5c0-3 2-4.5 2-4.5"})),bolt:p=>/*#__PURE__*/React.createElement("svg",_extends({viewBox:"0 0 24 24",width:"22",height:"22",fill:"none",stroke:"currentColor",strokeWidth:"2",strokeLinecap:"round",strokeLinejoin:"round"},p),/*#__PURE__*/React.createElement("path",{d:"M13 2L4 14h7l-1 8 9-12h-7z"})),moon:p=>/*#__PURE__*/React.createElement("svg",_extends({viewBox:"0 0 24 24",width:"22",height:"22",fill:"none",stroke:"currentColor",strokeWidth:"2",strokeLinecap:"round",strokeLinejoin:"round"},p),/*#__PURE__*/React.createElement("path",{d:"M21 12.8A8.5 8.5 0 0 1 11.2 3 7 7 0 1 0 21 12.8z"})),bed:p=>/*#__PURE__*/React.createElement("svg",_extends({viewBox:"0 0 24 24",width:"22",height:"22",fill:"none",stroke:"currentColor",strokeWidth:"2",strokeLinecap:"round",strokeLinejoin:"round"},p),/*#__PURE__*/React.createElement("path",{d:"M3 18V8M3 12h13a4 4 0 0 1 4 4v2M3 18h18M7 11h0"}),/*#__PURE__*/React.createElement("circle",{cx:"7.5",cy:"11",r:"1.6"})),run:p=>/*#__PURE__*/React.createElement("svg",_extends({viewBox:"0 0 24 24",width:"22",height:"22",fill:"none",stroke:"currentColor",strokeWidth:"2",strokeLinecap:"round",strokeLinejoin:"round"},p),/*#__PURE__*/React.createElement("circle",{cx:"15",cy:"5",r:"2"}),/*#__PURE__*/React.createElement("path",{d:"M13 8l-4 3 3 3 1 6M9 11l-3 1-2 4M12 14l4 1 2 4"})),spark:p=>/*#__PURE__*/React.createElement("svg",_extends({viewBox:"0 0 24 24",width:"22",height:"22",fill:"none",stroke:"currentColor",strokeWidth:"2",strokeLinecap:"round",strokeLinejoin:"round"},p),/*#__PURE__*/React.createElement("path",{d:"M12 2v4M12 18v4M2 12h4M18 12h4M5 5l2.6 2.6M16.4 16.4 19 19M19 5l-2.6 2.6M7.6 16.4 5 19"}),/*#__PURE__*/React.createElement("circle",{cx:"12",cy:"12",r:"3.2"})),gut:p=>/*#__PURE__*/React.createElement("svg",_extends({viewBox:"0 0 24 24",width:"22",height:"22",fill:"none",stroke:"currentColor",strokeWidth:"2",strokeLinecap:"round",strokeLinejoin:"round"},p),/*#__PURE__*/React.createElement("path",{d:"M6 4v5a3 3 0 0 0 3 3 3 3 0 0 1 3 3 3 3 0 0 0 6 0V8"}),/*#__PURE__*/React.createElement("path",{d:"M6 4H3.5M18 8h2.5"})),tv:p=>/*#__PURE__*/React.createElement("svg",_extends({viewBox:"0 0 24 24",width:"22",height:"22",fill:"none",stroke:"currentColor",strokeWidth:"2",strokeLinecap:"round",strokeLinejoin:"round"},p),/*#__PURE__*/React.createElement("rect",{x:"2.5",y:"5.5",width:"19",height:"12",rx:"2"}),/*#__PURE__*/React.createElement("path",{d:"M8 21h8M12 17.5V21"})),smoke:p=>/*#__PURE__*/React.createElement("svg",_extends({viewBox:"0 0 24 24",width:"22",height:"22",fill:"none",stroke:"currentColor",strokeWidth:"2",strokeLinecap:"round",strokeLinejoin:"round"},p),/*#__PURE__*/React.createElement("rect",{x:"2.5",y:"13.5",width:"14",height:"4",rx:"1"}),/*#__PURE__*/React.createElement("path",{d:"M12.5 13.5v4"}),/*#__PURE__*/React.createElement("path",{d:"M18.5 6c.9.9.9 2 0 2.9M15.5 5c.9.9.9 2 0 2.9M21 13.5v4"})),glass:p=>/*#__PURE__*/React.createElement("svg",_extends({viewBox:"0 0 24 24",width:"22",height:"22",fill:"none",stroke:"currentColor",strokeWidth:"2",strokeLinecap:"round",strokeLinejoin:"round"},p),/*#__PURE__*/React.createElement("path",{d:"M7 3h10l-1.2 7.6a3.9 3.9 0 0 1-7.6 0z"}),/*#__PURE__*/React.createElement("path",{d:"M12 16.6V21M8.5 21h7"})),flask:p=>/*#__PURE__*/React.createElement("svg",_extends({viewBox:"0 0 24 24",width:"22",height:"22",fill:"none",stroke:"currentColor",strokeWidth:"2",strokeLinecap:"round",strokeLinejoin:"round"},p),/*#__PURE__*/React.createElement("path",{d:"M9.5 3h5M10.5 3v6.2l-5 8.4A1.6 1.6 0 0 0 6.9 20h10.2a1.6 1.6 0 0 0 1.4-2.4l-5-8.4V3"}),/*#__PURE__*/React.createElement("path",{d:"M7.6 14.5h8.8"})),mind:p=>/*#__PURE__*/React.createElement("svg",_extends({viewBox:"0 0 24 24",width:"22",height:"22",fill:"none",stroke:"currentColor",strokeWidth:"2",strokeLinecap:"round",strokeLinejoin:"round"},p),/*#__PURE__*/React.createElement("path",{d:"M9.5 18h5M10 21h4"}),/*#__PURE__*/React.createElement("path",{d:"M12 3a6 6 0 0 0-3.8 10.7c.5.4.8 1 .8 1.6v.2h6v-.2c0-.6.3-1.2.8-1.6A6 6 0 0 0 12 3z"})),lovePeople:p=>/*#__PURE__*/React.createElement("svg",_extends({viewBox:"0 0 24 24",width:"22",height:"22",fill:"none",stroke:"currentColor",strokeWidth:"2",strokeLinecap:"round",strokeLinejoin:"round"},p),/*#__PURE__*/React.createElement("circle",{cx:"8",cy:"8",r:"3"}),/*#__PURE__*/React.createElement("path",{d:"M2.5 20a5.5 5.5 0 0 1 11 0"}),/*#__PURE__*/React.createElement("path",{d:"M17.5 11.4c1.1-1.3 3.5-.6 3.5 1.1 0 1.7-3.5 3.6-3.5 3.6S14 14.2 14 12.5c0-1.7 2.4-2.4 3.5-1.1z"})),toxic:p=>/*#__PURE__*/React.createElement("svg",_extends({viewBox:"0 0 24 24",width:"22",height:"22",fill:"none",stroke:"currentColor",strokeWidth:"2",strokeLinecap:"round",strokeLinejoin:"round"},p),/*#__PURE__*/React.createElement("path",{d:"M10.3 4.3 2.6 17.9A2 2 0 0 0 4.3 21h15.4a2 2 0 0 0 1.7-3.1L13.7 4.3a2 2 0 0 0-3.4 0z"}),/*#__PURE__*/React.createElement("path",{d:"M12 9.5v4.2M12 17.2h.01"})),download:p=>/*#__PURE__*/React.createElement("svg",_extends({viewBox:"0 0 24 24",width:"22",height:"22",fill:"none",stroke:"currentColor",strokeWidth:"2",strokeLinecap:"round",strokeLinejoin:"round"},p),/*#__PURE__*/React.createElement("path",{d:"M12 3v11M8 10l4 4 4-4"}),/*#__PURE__*/React.createElement("path",{d:"M4 17v1.5A2.5 2.5 0 0 0 6.5 21h11a2.5 2.5 0 0 0 2.5-2.5V17"})),chevL:p=>/*#__PURE__*/React.createElement("svg",_extends({viewBox:"0 0 24 24",width:"22",height:"22",fill:"none",stroke:"currentColor",strokeWidth:"2.4",strokeLinecap:"round",strokeLinejoin:"round"},p),/*#__PURE__*/React.createElement("path",{d:"M15 18l-6-6 6-6"})),chevR:p=>/*#__PURE__*/React.createElement("svg",_extends({viewBox:"0 0 24 24",width:"22",height:"22",fill:"none",stroke:"currentColor",strokeWidth:"2.4",strokeLinecap:"round",strokeLinejoin:"round"},p),/*#__PURE__*/React.createElement("path",{d:"M9 18l6-6-6-6"})),bell:p=>/*#__PURE__*/React.createElement("svg",_extends({viewBox:"0 0 24 24",width:"22",height:"22",fill:"none",stroke:"currentColor",strokeWidth:"2",strokeLinecap:"round",strokeLinejoin:"round"},p),/*#__PURE__*/React.createElement("path",{d:"M18 8a6 6 0 1 0-12 0c0 6-2.2 7.5-2.2 7.5h16.4S18 14 18 8z"}),/*#__PURE__*/React.createElement("path",{d:"M10.3 20a2 2 0 0 0 3.4 0"})),bellRing:p=>/*#__PURE__*/React.createElement("svg",_extends({viewBox:"0 0 24 24",width:"22",height:"22",fill:"currentColor"},p),/*#__PURE__*/React.createElement("path",{d:"M12 2a6 6 0 0 0-6 6c0 5-2 6.4-2 6.4-.4.4-.1 1.1.5 1.1h15c.6 0 .9-.7.5-1.1 0 0-2-1.4-2-6.4a6 6 0 0 0-6-6z"}),/*#__PURE__*/React.createElement("path",{d:"M10 20a2 2 0 0 0 4 0z"}),/*#__PURE__*/React.createElement("path",{d:"M3.5 4.2 5 5.7M20.5 4.2 19 5.7",stroke:"currentColor",strokeWidth:"2",strokeLinecap:"round",fill:"none"})),clock:p=>/*#__PURE__*/React.createElement("svg",_extends({viewBox:"0 0 24 24",width:"22",height:"22",fill:"none",stroke:"currentColor",strokeWidth:"2",strokeLinecap:"round",strokeLinejoin:"round"},p),/*#__PURE__*/React.createElement("circle",{cx:"12",cy:"12",r:"9"}),/*#__PURE__*/React.createElement("path",{d:"M12 7.5V12l3 2"})),edit:p=>/*#__PURE__*/React.createElement("svg",_extends({viewBox:"0 0 24 24",width:"22",height:"22",fill:"none",stroke:"currentColor",strokeWidth:"2",strokeLinecap:"round",strokeLinejoin:"round"},p),/*#__PURE__*/React.createElement("path",{d:"M4 20h4L18.5 9.5a2.1 2.1 0 0 0-3-3L5 17v3z"}),/*#__PURE__*/React.createElement("path",{d:"M13.5 6.5l3 3"})),trash:p=>/*#__PURE__*/React.createElement("svg",_extends({viewBox:"0 0 24 24",width:"22",height:"22",fill:"none",stroke:"currentColor",strokeWidth:"2",strokeLinecap:"round",strokeLinejoin:"round"},p),/*#__PURE__*/React.createElement("path",{d:"M4 6.5h16M9 6.5V4.5h6v2M6.5 6.5 7.5 20a1 1 0 0 0 1 1h7a1 1 0 0 0 1-1l1-13.5M10 10v7M14 10v7"})),snooze:p=>/*#__PURE__*/React.createElement("svg",_extends({viewBox:"0 0 24 24",width:"22",height:"22",fill:"none",stroke:"currentColor",strokeWidth:"2",strokeLinecap:"round",strokeLinejoin:"round"},p),/*#__PURE__*/React.createElement("circle",{cx:"12",cy:"13",r:"8"}),/*#__PURE__*/React.createElement("path",{d:"M9.5 10h5l-5 6h5M12 5V2.5M8 2.5h8"})),check:p=>/*#__PURE__*/React.createElement("svg",_extends({viewBox:"0 0 24 24",width:"22",height:"22",fill:"none",stroke:"currentColor",strokeWidth:"2.6",strokeLinecap:"round",strokeLinejoin:"round"},p),/*#__PURE__*/React.createElement("path",{d:"M5 12.5l4.5 4.5L19 7"})),x:p=>/*#__PURE__*/React.createElement("svg",_extends({viewBox:"0 0 24 24",width:"22",height:"22",fill:"none",stroke:"currentColor",strokeWidth:"2.4",strokeLinecap:"round",strokeLinejoin:"round"},p),/*#__PURE__*/React.createElement("path",{d:"M6 6l12 12M18 6 6 18"})),skip:p=>/*#__PURE__*/React.createElement("svg",_extends({viewBox:"0 0 24 24",width:"22",height:"22",fill:"none",stroke:"currentColor",strokeWidth:"2.2",strokeLinecap:"round",strokeLinejoin:"round"},p),/*#__PURE__*/React.createElement("path",{d:"M7 5v14M19 5v14M7 12l12-7v14z",transform:"scale(-1,1) translate(-24,0)"})),refill:p=>/*#__PURE__*/React.createElement("svg",_extends({viewBox:"0 0 24 24",width:"22",height:"22",fill:"none",stroke:"currentColor",strokeWidth:"2",strokeLinecap:"round",strokeLinejoin:"round"},p),/*#__PURE__*/React.createElement("path",{d:"M20 11A8 8 0 1 0 19 15"}),/*#__PURE__*/React.createElement("path",{d:"M20 5v6h-6"})),flame2:p=>/*#__PURE__*/React.createElement("svg",_extends({viewBox:"0 0 24 24",width:"22",height:"22",fill:"currentColor"},p),/*#__PURE__*/React.createElement("path",{d:"M12 2c1 3.5 4.2 4.6 4.2 8.5A4.2 4.2 0 0 1 12 15a2.4 2.4 0 0 1-2.4-2.4c0-1.3 1-2 1-2-2.6.4-4.6 2.6-4.6 5.3A6 6 0 0 0 12 22a6.4 6.4 0 0 0 6.4-6.4C18.4 9 14 7 12 2z"})),globe:p=>/*#__PURE__*/React.createElement("svg",_extends({viewBox:"0 0 24 24",width:"22",height:"22",fill:"none",stroke:"currentColor",strokeWidth:"2",strokeLinecap:"round",strokeLinejoin:"round"},p),/*#__PURE__*/React.createElement("circle",{cx:"12",cy:"12",r:"9"}),/*#__PURE__*/React.createElement("path",{d:"M3 12h18M12 3c2.5 2.5 2.5 15 0 18M12 3c-2.5 2.5-2.5 15 0 18"})),shield:p=>/*#__PURE__*/React.createElement("svg",_extends({viewBox:"0 0 24 24",width:"22",height:"22",fill:"none",stroke:"currentColor",strokeWidth:"2",strokeLinecap:"round",strokeLinejoin:"round"},p),/*#__PURE__*/React.createElement("path",{d:"M12 3l7 3v5.5c0 4.5-3 7.8-7 9.5-4-1.7-7-5-7-9.5V6z"}),/*#__PURE__*/React.createElement("path",{d:"M9 12l2 2 4-4"})),doc:p=>/*#__PURE__*/React.createElement("svg",_extends({viewBox:"0 0 24 24",width:"22",height:"22",fill:"none",stroke:"currentColor",strokeWidth:"2",strokeLinecap:"round",strokeLinejoin:"round"},p),/*#__PURE__*/React.createElement("path",{d:"M7 3h7l5 5v13H7z"}),/*#__PURE__*/React.createElement("path",{d:"M14 3v5h5M9.5 13h6M9.5 16.5h6"})),scale:p=>/*#__PURE__*/React.createElement("svg",_extends({viewBox:"0 0 24 24",width:"22",height:"22",fill:"none",stroke:"currentColor",strokeWidth:"2",strokeLinecap:"round",strokeLinejoin:"round"},p),/*#__PURE__*/React.createElement("path",{d:"M12 3v18M7 21h10M5 7h14M5 7l-3 6a3 3 0 0 0 6 0zM19 7l-3 6a3 3 0 0 0 6 0zM12 7 6 5.5M12 7l6-1.5"})),info:p=>/*#__PURE__*/React.createElement("svg",_extends({viewBox:"0 0 24 24",width:"22",height:"22",fill:"none",stroke:"currentColor",strokeWidth:"2",strokeLinecap:"round",strokeLinejoin:"round"},p),/*#__PURE__*/React.createElement("circle",{cx:"12",cy:"12",r:"9"}),/*#__PURE__*/React.createElement("path",{d:"M12 11v5M12 7.5h.01"})),qmark:p=>/*#__PURE__*/React.createElement("svg",_extends({viewBox:"0 0 24 24",width:"22",height:"22",fill:"none",stroke:"currentColor",strokeWidth:"2",strokeLinecap:"round",strokeLinejoin:"round"},p),/*#__PURE__*/React.createElement("circle",{cx:"12",cy:"12",r:"9"}),/*#__PURE__*/React.createElement("path",{d:"M9.2 9.3a2.8 2.8 0 0 1 5.4 1c0 1.8-2.6 2.2-2.6 4M12 17.5h.01"})),star:p=>/*#__PURE__*/React.createElement("svg",_extends({viewBox:"0 0 24 24",width:"22",height:"22",fill:"none",stroke:"currentColor",strokeWidth:"2",strokeLinecap:"round",strokeLinejoin:"round"},p),/*#__PURE__*/React.createElement("path",{d:"M12 3.5l2.6 5.3 5.9.9-4.3 4.1 1 5.8L12 16.9 6.8 19.6l1-5.8-4.3-4.1 5.9-.9z"})),logout:p=>/*#__PURE__*/React.createElement("svg",_extends({viewBox:"0 0 24 24",width:"22",height:"22",fill:"none",stroke:"currentColor",strokeWidth:"2",strokeLinecap:"round",strokeLinejoin:"round"},p),/*#__PURE__*/React.createElement("path",{d:"M14 4h4a1.5 1.5 0 0 1 1.5 1.5v13A1.5 1.5 0 0 1 18 20h-4M10 8l-4 4 4 4M6 12h10"})),phone:p=>/*#__PURE__*/React.createElement("svg",_extends({viewBox:"0 0 24 24",width:"22",height:"22",fill:"none",stroke:"currentColor",strokeWidth:"2",strokeLinecap:"round",strokeLinejoin:"round"},p),/*#__PURE__*/React.createElement("path",{d:"M5 4h3l1.5 4-2 1.5a11 11 0 0 0 5 5l1.5-2 4 1.5v3a2 2 0 0 1-2 2A15 15 0 0 1 3 6a2 2 0 0 1 2-2z"})),cookie:p=>/*#__PURE__*/React.createElement("svg",_extends({viewBox:"0 0 24 24",width:"22",height:"22",fill:"none",stroke:"currentColor",strokeWidth:"2",strokeLinecap:"round",strokeLinejoin:"round"},p),/*#__PURE__*/React.createElement("path",{d:"M12 3a9 9 0 1 0 9 9 3.5 3.5 0 0 1-4-4 3.5 3.5 0 0 1-5-5z"}),/*#__PURE__*/React.createElement("path",{d:"M9 10h.01M14 13h.01M10 15h.01"})),sliders:p=>/*#__PURE__*/React.createElement("svg",_extends({viewBox:"0 0 24 24",width:"22",height:"22",fill:"none",stroke:"currentColor",strokeWidth:"2",strokeLinecap:"round",strokeLinejoin:"round"},p),/*#__PURE__*/React.createElement("path",{d:"M5 5v6M5 15v4M12 5v3M12 12v7M19 5v9M19 18v1"}),/*#__PURE__*/React.createElement("circle",{cx:"5",cy:"13",r:"2"}),/*#__PURE__*/React.createElement("circle",{cx:"12",cy:"10",r:"2"}),/*#__PURE__*/React.createElement("circle",{cx:"19",cy:"16",r:"2"})),ruler:p=>/*#__PURE__*/React.createElement("svg",_extends({viewBox:"0 0 24 24",width:"22",height:"22",fill:"none",stroke:"currentColor",strokeWidth:"2",strokeLinecap:"round",strokeLinejoin:"round"},p),/*#__PURE__*/React.createElement("rect",{x:"2.5",y:"8",width:"19",height:"8",rx:"1.5",transform:"rotate(0 12 12)"}),/*#__PURE__*/React.createElement("path",{d:"M6.5 8v3M10 8v4M13.5 8v3M17 8v4"})),lock:p=>/*#__PURE__*/React.createElement("svg",_extends({viewBox:"0 0 24 24",width:"22",height:"22",fill:"none",stroke:"currentColor",strokeWidth:"2",strokeLinecap:"round",strokeLinejoin:"round"},p),/*#__PURE__*/React.createElement("rect",{x:"5",y:"10.5",width:"14",height:"10",rx:"2.5"}),/*#__PURE__*/React.createElement("path",{d:"M8 10.5V7.5a4 4 0 0 1 8 0v3M12 14.5v2"})),eye:p=>/*#__PURE__*/React.createElement("svg",_extends({viewBox:"0 0 24 24",width:"22",height:"22",fill:"none",stroke:"currentColor",strokeWidth:"2",strokeLinecap:"round",strokeLinejoin:"round"},p),/*#__PURE__*/React.createElement("path",{d:"M1 12s4-7 11-7 11 7 11 7-4 7-11 7-11-7-11-7z"}),/*#__PURE__*/React.createElement("circle",{cx:"12",cy:"12",r:"3"})),eyeOff:p=>/*#__PURE__*/React.createElement("svg",_extends({viewBox:"0 0 24 24",width:"22",height:"22",fill:"none",stroke:"currentColor",strokeWidth:"2",strokeLinecap:"round",strokeLinejoin:"round"},p),/*#__PURE__*/React.createElement("path",{d:"M1 12s4-7 11-7 11 7 11 7-4 7-11 7-11-7-11-7z"}),/*#__PURE__*/React.createElement("circle",{cx:"12",cy:"12",r:"3"}),/*#__PURE__*/React.createElement("path",{d:"M4 4l16 16"})),gear:p=>/*#__PURE__*/React.createElement("svg",_extends({viewBox:"0 0 24 24",width:"22",height:"22",fill:"none",stroke:"currentColor",strokeWidth:"2",strokeLinecap:"round",strokeLinejoin:"round"},p),/*#__PURE__*/React.createElement("circle",{cx:"12",cy:"12",r:"3.2"}),/*#__PURE__*/React.createElement("path",{d:"M12 2v3M12 19v3M4.2 4.2l2.1 2.1M17.7 17.7l2.1 2.1M2 12h3M19 12h3M4.2 19.8l2.1-2.1M17.7 6.3l2.1-2.1"})),key:p=>/*#__PURE__*/React.createElement("svg",_extends({viewBox:"0 0 24 24",width:"22",height:"22",fill:"none",stroke:"currentColor",strokeWidth:"2",strokeLinecap:"round",strokeLinejoin:"round"},p),/*#__PURE__*/React.createElement("circle",{cx:"8",cy:"8",r:"4.5"}),/*#__PURE__*/React.createElement("path",{d:"M11.2 11.2 20 20M16.5 16.5l2.2-2.2M14.3 14.3l1.8-1.8"})),hospital:p=>/*#__PURE__*/React.createElement("svg",_extends({viewBox:"0 0 24 24",width:"22",height:"22",fill:"none",stroke:"currentColor",strokeWidth:"2",strokeLinecap:"round",strokeLinejoin:"round"},p),/*#__PURE__*/React.createElement("path",{d:"M4 21V6a2 2 0 0 1 2-2h12a2 2 0 0 1 2 2v15M2.5 21h19"}),/*#__PURE__*/React.createElement("path",{d:"M12 7v5M9.5 9.5h5"}),/*#__PURE__*/React.createElement("path",{d:"M9 21v-3.5h6V21"})),briefcase:p=>/*#__PURE__*/React.createElement("svg",_extends({viewBox:"0 0 24 24",width:"22",height:"22",fill:"none",stroke:"currentColor",strokeWidth:"2",strokeLinecap:"round",strokeLinejoin:"round"},p),/*#__PURE__*/React.createElement("rect",{x:"3",y:"7.5",width:"18",height:"12",rx:"2.5"}),/*#__PURE__*/React.createElement("path",{d:"M8.5 7.5V6a2 2 0 0 1 2-2h3a2 2 0 0 1 2 2v1.5M3 12.5h18"})),award:p=>/*#__PURE__*/React.createElement("svg",_extends({viewBox:"0 0 24 24",width:"22",height:"22",fill:"none",stroke:"currentColor",strokeWidth:"2",strokeLinecap:"round",strokeLinejoin:"round"},p),/*#__PURE__*/React.createElement("circle",{cx:"12",cy:"9",r:"5.5"}),/*#__PURE__*/React.createElement("path",{d:"M9 13.5 7.5 21l4.5-2.5L16.5 21 15 13.5"})),pin:p=>/*#__PURE__*/React.createElement("svg",_extends({viewBox:"0 0 24 24",width:"22",height:"22",fill:"none",stroke:"currentColor",strokeWidth:"2",strokeLinecap:"round",strokeLinejoin:"round"},p),/*#__PURE__*/React.createElement("path",{d:"M12 21s-6.5-5.5-6.5-11a6.5 6.5 0 0 1 13 0c0 5.5-6.5 11-6.5 11Z"}),/*#__PURE__*/React.createElement("circle",{cx:"12",cy:"10",r:"2.4"})),mic:p=>/*#__PURE__*/React.createElement("svg",_extends({viewBox:"0 0 24 24",width:"22",height:"22",fill:"none",stroke:"currentColor",strokeWidth:"2",strokeLinecap:"round",strokeLinejoin:"round"},p),/*#__PURE__*/React.createElement("rect",{x:"9",y:"2.5",width:"6",height:"11",rx:"3"}),/*#__PURE__*/React.createElement("path",{d:"M5 11a7 7 0 0 0 14 0M12 18v3M8.5 21h7"})),dance:p=>/*#__PURE__*/React.createElement("svg",_extends({viewBox:"0 0 24 24",width:"22",height:"22",fill:"none",stroke:"currentColor",strokeWidth:"2",strokeLinecap:"round",strokeLinejoin:"round"},p),/*#__PURE__*/React.createElement("path",{d:"M9 17V4l10-1.5V14"}),/*#__PURE__*/React.createElement("circle",{cx:"6",cy:"17",r:"3"}),/*#__PURE__*/React.createElement("circle",{cx:"16",cy:"14",r:"3"})),ban:p=>/*#__PURE__*/React.createElement("svg",_extends({viewBox:"0 0 24 24",width:"22",height:"22",fill:"none",stroke:"currentColor",strokeWidth:"2",strokeLinecap:"round",strokeLinejoin:"round"},p),/*#__PURE__*/React.createElement("circle",{cx:"12",cy:"12",r:"9"}),/*#__PURE__*/React.createElement("path",{d:"M5.6 5.6l12.8 12.8"}))};/* CF monogram logo */function CFLogo({size=40,color="#fff"}){return/*#__PURE__*/React.createElement("svg",{width:size,height:size,viewBox:"0 0 48 48",fill:"none"},/*#__PURE__*/React.createElement("path",{d:"M33 14.5C30.7 12.4 27.6 11 24 11c-7.2 0-13 5.8-13 13s5.8 13 13 13c3.6 0 6.7-1.4 9-3.5",stroke:color,strokeWidth:"3.4",strokeLinecap:"round"}),/*#__PURE__*/React.createElement("path",{d:"M22 18h13M22 24.5h10",stroke:color,strokeWidth:"3.4",strokeLinecap:"round"}));}/* Exact CF monogram (recreated) with green→white vertical fade */function CFMark({size=92}){const gid='cfm-'+React.useId().replace(/:/g,'');return/*#__PURE__*/React.createElement("svg",{width:size,height:size,viewBox:"0 0 120 120",fill:"none","aria-label":"Chronic Friends"},/*#__PURE__*/React.createElement("defs",null,/*#__PURE__*/React.createElement("linearGradient",{id:gid,gradientUnits:"userSpaceOnUse",x1:"60",y1:"20",x2:"60",y2:"104"},/*#__PURE__*/React.createElement("stop",{offset:"0",stopColor:"#1f9d3a"}),/*#__PURE__*/React.createElement("stop",{offset:"0.55",stopColor:"#43b24a"}),/*#__PURE__*/React.createElement("stop",{offset:"0.82",stopColor:"#7fce77"}),/*#__PURE__*/React.createElement("stop",{offset:"1",stopColor:"#ffffff"}))),/*#__PURE__*/React.createElement("g",{stroke:`url(#${gid})`,strokeWidth:"14",strokeLinecap:"round",strokeLinejoin:"round",fill:"none"},/*#__PURE__*/React.createElement("path",{d:"M68 26 L46 26 A37 37 0 0 0 46 100 L68 100"}),/*#__PURE__*/React.createElement("path",{d:"M86 26 L108 26"}),/*#__PURE__*/React.createElement("path",{d:"M86 26 L86 100"}),/*#__PURE__*/React.createElement("path",{d:"M86 63 L106 63"})));}/* Layered CSS/SVG forest scene */function ForestScene({height=360,flip=false}){return/*#__PURE__*/React.createElement("div",{style:{position:'relative',width:'100%',height,overflow:'hidden'}},/*#__PURE__*/React.createElement("div",{style:{position:'absolute',inset:0,background:'linear-gradient(180deg,#bfe6a8 0%,#7cc36a 30%,#3f8a3f 75%,#2c6730 100%)'}}),/*#__PURE__*/React.createElement("svg",{viewBox:"0 0 393 360",preserveAspectRatio:"xMidYMid slice",style:{position:'absolute',inset:0,width:'100%',height:'100%'}},/*#__PURE__*/React.createElement("defs",null,/*#__PURE__*/React.createElement("linearGradient",{id:"h1",x1:"0",y1:"0",x2:"0",y2:"1"},/*#__PURE__*/React.createElement("stop",{offset:"0",stopColor:"#8fcf78"}),/*#__PURE__*/React.createElement("stop",{offset:"1",stopColor:"#5aa84f"})),/*#__PURE__*/React.createElement("linearGradient",{id:"h2",x1:"0",y1:"0",x2:"0",y2:"1"},/*#__PURE__*/React.createElement("stop",{offset:"0",stopColor:"#4f9846"}),/*#__PURE__*/React.createElement("stop",{offset:"1",stopColor:"#2f6e34"})),/*#__PURE__*/React.createElement("linearGradient",{id:"h3",x1:"0",y1:"0",x2:"0",y2:"1"},/*#__PURE__*/React.createElement("stop",{offset:"0",stopColor:"#347438"}),/*#__PURE__*/React.createElement("stop",{offset:"1",stopColor:"#1d4a24"})),/*#__PURE__*/React.createElement("linearGradient",{id:"h4",x1:"0",y1:"0",x2:"0",y2:"1"},/*#__PURE__*/React.createElement("stop",{offset:"0",stopColor:"#3f8c3f"}),/*#__PURE__*/React.createElement("stop",{offset:"1",stopColor:"#1a3d1f"}))),/*#__PURE__*/React.createElement("path",{d:"M0 120 Q90 70 180 110 T393 95 V360 H0 Z",fill:"url(#h1)",opacity:".9"}),/*#__PURE__*/React.createElement("path",{d:"M0 175 Q120 120 230 160 T393 150 V360 H0 Z",fill:"url(#h2)"}),/*#__PURE__*/React.createElement("g",{fill:"url(#h3)"},/*#__PURE__*/React.createElement("path",{d:"M70 250 l22 -85 22 85 z"}),/*#__PURE__*/React.createElement("path",{d:"M50 270 l18 -64 18 64 z"})),/*#__PURE__*/React.createElement("path",{d:"M0 230 Q100 185 210 220 T393 205 V360 H0 Z",fill:"url(#h3)"}),/*#__PURE__*/React.createElement("path",{d:"M0 290 Q60 250 120 285 Q170 250 230 288 Q300 255 393 295 V360 H0 Z",fill:"url(#h4)"}),/*#__PURE__*/React.createElement("g",{fill:"#1f4a26"},/*#__PURE__*/React.createElement("path",{d:"M250 300 l30 -150 30 150 z"}),/*#__PURE__*/React.createElement("path",{d:"M258 285 l22 -95 22 95 z",fill:"#2c6230"})),/*#__PURE__*/React.createElement("g",{stroke:"#2bd14a",strokeWidth:"3",strokeLinecap:"round",opacity:".85"},/*#__PURE__*/React.createElement("path",{d:"M20 360 C24 320 30 310 26 300"}),/*#__PURE__*/React.createElement("path",{d:"M40 360 C44 326 52 312 46 302"}),/*#__PURE__*/React.createElement("path",{d:"M340 360 C344 320 352 308 346 298"}),/*#__PURE__*/React.createElement("path",{d:"M366 360 C370 330 378 316 372 306"}))),/*#__PURE__*/React.createElement("div",{style:{position:'absolute',inset:0,background:'radial-gradient(80% 50% at 70% 18%, rgba(190,255,170,.5), transparent 60%)'}}));}/* RTL1 (25 Dec 2026) — Arabic reads from right to left: «back» points right and «forward»
   points left. Half of the screens turned these four drawings round by hand and the other
   half showed them the wrong way. Now they turn by themselves, everywhere. A caller that
   gives its own `style.transform` (a chevron that points down, one that turns when a list
   opens) keeps exactly that. Outside Arabic nothing changes. */['back','arrowR','chevL','chevR'].forEach(k=>{const draw=Ic[k];Ic[k]=p=>window.I18n&&I18n.isRTL&&I18n.isRTL()&&!(p&&p.style&&p.style.transform)?draw({...p,style:{...(p&&p.style),transform:'scaleX(-1)'}}):draw(p);});Object.assign(window,{Ic,CFLogo,CFMark,ForestScene});
})();
}catch(e){cfFallo(e)}
try{
(function(){/* ===================================================================
   i18n — lightweight translation store + useT() hook
   Languages: English, Spanish, Catalan, French, German, Italian,
   Portuguese, Mandarin Chinese, Japanese, Korean, Hindi, Indonesian,
   Turkish, Russian, Vietnamese.
   =================================================================== */const CF_LANGS=[{code:'en',name:'English',en:'English',glyph:'EN'},{code:'es',name:'Español',en:'Spanish',glyph:'ES'},{code:'ca',name:'Català',en:'Catalan',glyph:'CA'},{code:'fr',name:'Français',en:'French',glyph:'FR'},{code:'de',name:'Deutsch',en:'German',glyph:'DE'},{code:'it',name:'Italiano',en:'Italian',glyph:'IT'},{code:'pt',name:'Português',en:'Portuguese',glyph:'PT'},{code:'zh',name:'中文（简体）',en:'Mandarin Chinese',glyph:'中'},{code:'ja',name:'日本語',en:'Japanese',glyph:'あ'},{code:'ko',name:'한국어',en:'Korean',glyph:'한'},{code:'hi',name:'हिन्दी',en:'Hindi',glyph:'हि'},{code:'id',name:'Bahasa Indonesia',en:'Indonesian',glyph:'ID'},{code:'tr',name:'Türkçe',en:'Turkish',glyph:'TR'},{code:'ru',name:'Русский',en:'Russian',glyph:'Ру'},{code:'vi',name:'Tiếng Việt',en:'Vietnamese',glyph:'VI'},{code:'ar',name:'العربية',en:'Arabic',glyph:'ع'}];/* BCP-47 locales for date formatting (calendar, weekdays, chart axes) */const CF_LOCALE={en:'en-US',es:'es-ES',ca:'ca-ES',fr:'fr-FR',de:'de-DE',it:'it-IT',pt:'pt-PT',zh:'zh-CN',ja:'ja-JP',ko:'ko-KR',hi:'hi-IN',id:'id-ID',tr:'tr-TR',ru:'ru-RU',vi:'vi-VN',ar:'ar'};const CF_DICT={en:{nav_home:"Home",nav_community:"Community",nav_journal:"Journal",nav_meds:"Medication",welcome:"Welcome,",hero:"You are not fighting alone",hero_sub:"Connect with people who truly understand.",connected:"Chronic Friends Connected",best_connected:"Best Chronic Friends Connected",online:"online",see_all:"see all",offline:"offline",members:"members",no_best_yet:"No Best Chronic Friends yet",add_best_hint:"Tap the star on a friend to add them here",add_to_best:"Add to Best",remove_from_best:"Remove from Best",all_friends:"All Chronic Friends",daily_journal:"Daily Journal",today_at:"Today at",settings:"Settings",settings_sub:"Manage your account & preferences",grp_account:"Account",grp_prefs:"Preferences",grp_privacy:"Privacy & Data",grp_legal:"Legal",grp_support:"Support",grp_about:"About",health_details:"Health Details",edit_profile:"Edit profile",member_since:"Member since {y}",language:"Language",notifications:"Notifications",appearance:"Appearance",units:"Units & measurements",privacy_policy:"Privacy Policy",export_data:"Export my data",delete_account:"Delete my account",consent:"Consent preferences",terms:"Terms & Conditions",disclaimer:"Medical Disclaimer",cookies:"Cookie Policy",licenses:"Open-source licenses",help:"Help centre & FAQ",contact:"Contact support",emergency:"Emergency information",version:"Version",rate:"Rate Chronic Friends",logout:"Log out",choose_language:"Choose language",done:"Done",cancel:"Cancel",disclaimer_body:"Chronic Friends provides general wellbeing support and is not a medical device. It does not provide medical advice, diagnosis or treatment. Always consult a qualified healthcare professional about your condition and before changing any medication.",emergency_banner:"In a medical emergency, call your local emergency number immediately.",logout_confirm:"Are you sure you want to log out?"},es:{nav_home:"Inicio",nav_community:"Comunidad",nav_journal:"Diario",nav_meds:"Medicación",welcome:"Bienvenido,",hero:"No estás luchando solo",hero_sub:"Conecta con personas que de verdad te entienden.",connected:"Chronic Friends conectados",best_connected:"Mejores Chronic Friends conectados",online:"en línea",see_all:"ver todo",daily_journal:"Diario del día",today_at:"Hoy a las",settings:"Ajustes",settings_sub:"Gestiona tu cuenta y preferencias",grp_account:"Cuenta",grp_prefs:"Preferencias",grp_privacy:"Privacidad y datos",grp_legal:"Legal",grp_support:"Soporte",grp_about:"Acerca de",health_details:"Datos de salud",edit_profile:"Editar perfil",member_since:"Miembro desde {y}",language:"Idioma",notifications:"Notificaciones",appearance:"Apariencia",units:"Unidades y medidas",privacy_policy:"Política de privacidad",export_data:"Exportar mis datos",delete_account:"Eliminar mi cuenta",consent:"Preferencias de consentimiento",terms:"Términos y condiciones",disclaimer:"Aviso médico",cookies:"Política de cookies",licenses:"Licencias de código abierto",help:"Centro de ayuda y preguntas frecuentes",contact:"Contactar con soporte",emergency:"Información de emergencia",version:"Versión",rate:"Valorar Chronic Friends",logout:"Cerrar sesión",choose_language:"Elegir idioma",done:"Hecho",cancel:"Cancelar",disclaimer_body:"Chronic Friends ofrece apoyo general al bienestar y no es un dispositivo médico. No proporciona consejo, diagnóstico ni tratamiento médico. Consulta siempre a un profesional sanitario cualificado sobre tu enfermedad y antes de cambiar cualquier medicación.",emergency_banner:"En caso de emergencia médica, llama de inmediato al número de emergencias local.",logout_confirm:"¿Quieres cerrar sesión?"},ca:{nav_home:"Inici",nav_community:"Comunitat",nav_journal:"Diari",nav_meds:"Medicació",welcome:"Benvingut,",hero:"No estàs lluitant sol",hero_sub:"Connecta amb persones que t'entenen de veritat.",connected:"Chronic Friends connectats",best_connected:"Millors Chronic Friends connectats",online:"en línia",see_all:"veure-ho tot",daily_journal:"Diari del dia",today_at:"Avui a les",settings:"Configuració",settings_sub:"Gestiona el teu compte i les preferències",grp_account:"Compte",grp_prefs:"Preferències",grp_privacy:"Privadesa i dades",grp_legal:"Legal",grp_support:"Suport",grp_about:"Quant a",health_details:"Dades de salut",edit_profile:"Edita el perfil",member_since:"Membre des del {y}",language:"Idioma",notifications:"Notificacions",appearance:"Aparença",units:"Unitats i mesures",privacy_policy:"Política de privadesa",export_data:"Exporta les meves dades",delete_account:"Elimina el meu compte",consent:"Preferències de consentiment",terms:"Termes i condicions",disclaimer:"Avís mèdic",cookies:"Política de galetes",licenses:"Llicències de codi obert",help:"Centre d'ajuda i PMF",contact:"Contacta amb el suport",emergency:"Informació d'emergència",version:"Versió",rate:"Valora Chronic Friends",logout:"Tanca la sessió",choose_language:"Tria l'idioma",done:"Fet",cancel:"Cancel·la",disclaimer_body:"Chronic Friends ofereix suport general al benestar i no és un dispositiu mèdic. No proporciona consells, diagnòstics ni tractaments mèdics. Consulta sempre un professional sanitari qualificat sobre la teva malaltia i abans de canviar qualsevol medicació.",emergency_banner:"En cas d'emergència mèdica, truca immediatament al número d'emergències local.",logout_confirm:"Vols tancar la sessió?"},fr:{nav_home:"Accueil",nav_community:"Communauté",nav_journal:"Journal",nav_meds:"Médicaments",welcome:"Bienvenue,",hero:"Vous ne combattez pas seul",hero_sub:"Connectez-vous avec des personnes qui vous comprennent vraiment.",connected:"Chronic Friends connectés",best_connected:"Meilleurs Chronic Friends connectés",online:"en ligne",see_all:"tout voir",daily_journal:"Journal quotidien",today_at:"Aujourd'hui à",settings:"Paramètres",settings_sub:"Gérez votre compte et vos préférences",grp_account:"Compte",grp_prefs:"Préférences",grp_privacy:"Confidentialité et données",grp_legal:"Mentions légales",grp_support:"Assistance",grp_about:"À propos",health_details:"Données de santé",edit_profile:"Modifier le profil",member_since:"Membre depuis {y}",language:"Langue",notifications:"Notifications",appearance:"Apparence",units:"Unités et mesures",privacy_policy:"Politique de confidentialité",export_data:"Exporter mes données",delete_account:"Supprimer mon compte",consent:"Préférences de consentement",terms:"Conditions générales",disclaimer:"Avertissement médical",cookies:"Politique relative aux cookies",licenses:"Licences open source",help:"Centre d'aide et FAQ",contact:"Contacter l'assistance",emergency:"Informations d'urgence",version:"Version",rate:"Évaluer Chronic Friends",logout:"Se déconnecter",choose_language:"Choisir la langue",done:"Terminé",cancel:"Annuler",disclaimer_body:"Chronic Friends offre un soutien général au bien-être et n'est pas un dispositif médical. L'application ne fournit aucun conseil, diagnostic ni traitement médical. Consultez toujours un professionnel de santé qualifié au sujet de votre maladie et avant de modifier tout traitement.",emergency_banner:"En cas d'urgence médicale, appelez immédiatement votre numéro d'urgence local.",logout_confirm:"Voulez-vous vraiment vous déconnecter ?"},de:{nav_home:"Start",nav_community:"Community",nav_journal:"Tagebuch",nav_meds:"Medikamente",welcome:"Willkommen,",hero:"Du kämpfst nicht allein",hero_sub:"Vernetze dich mit Menschen, die dich wirklich verstehen.",connected:"Verbundene Chronic Friends",best_connected:"Beste verbundene Chronic Friends",online:"online",see_all:"alle ansehen",daily_journal:"Tägliches Tagebuch",today_at:"Heute um",settings:"Einstellungen",settings_sub:"Konto und Einstellungen verwalten",grp_account:"Konto",grp_prefs:"Einstellungen",grp_privacy:"Datenschutz & Daten",grp_legal:"Rechtliches",grp_support:"Support",grp_about:"Über",health_details:"Gesundheitsdaten",edit_profile:"Profil bearbeiten",member_since:"Mitglied seit {y}",language:"Sprache",notifications:"Benachrichtigungen",appearance:"Darstellung",units:"Einheiten & Maße",privacy_policy:"Datenschutzerklärung",export_data:"Meine Daten exportieren",delete_account:"Mein Konto löschen",consent:"Einwilligungseinstellungen",terms:"Allgemeine Geschäftsbedingungen",disclaimer:"Medizinischer Haftungsausschluss",cookies:"Cookie-Richtlinie",licenses:"Open-Source-Lizenzen",help:"Hilfecenter & FAQ",contact:"Support kontaktieren",emergency:"Notfallinformationen",version:"Version",rate:"Chronic Friends bewerten",logout:"Abmelden",choose_language:"Sprache wählen",done:"Fertig",cancel:"Abbrechen",disclaimer_body:"Chronic Friends bietet allgemeine Unterstützung für das Wohlbefinden und ist kein Medizinprodukt. Die App bietet keine medizinische Beratung, Diagnose oder Behandlung. Wende dich bei Fragen zu deiner Erkrankung und vor jeder Änderung der Medikamente immer an qualifiziertes medizinisches Fachpersonal.",emergency_banner:"Wähle bei einem medizinischen Notfall sofort deine örtliche Notrufnummer.",logout_confirm:"Möchtest du dich wirklich abmelden?"},it:{nav_home:"Home",nav_community:"Comunità",nav_journal:"Diario",nav_meds:"Farmaci",welcome:"Benvenuto,",hero:"Non stai lottando da solo",hero_sub:"Connettiti con persone che ti capiscono davvero.",connected:"Chronic Friends connessi",best_connected:"Migliori Chronic Friends connessi",online:"online",see_all:"vedi tutto",offline:"offline",members:"membri",no_best_yet:"Ancora nessun Miglior Chronic Friend",add_best_hint:"Tocca la stella su un amico per aggiungerlo qui",add_to_best:"Aggiungi ai migliori",remove_from_best:"Rimuovi dai migliori",all_friends:"Tutti i Chronic Friends",daily_journal:"Diario giornaliero",today_at:"Oggi alle",settings:"Impostazioni",settings_sub:"Gestisci account e preferenze",grp_account:"Account",grp_prefs:"Preferenze",grp_privacy:"Privacy e dati",grp_legal:"Note legali",grp_support:"Assistenza",grp_about:"Informazioni",health_details:"Dati di salute",edit_profile:"Modifica profilo",member_since:"Membro dal {y}",language:"Lingua",notifications:"Notifiche",appearance:"Aspetto",units:"Unità e misure",privacy_policy:"Informativa sulla privacy",export_data:"Esporta i miei dati",delete_account:"Elimina il mio account",consent:"Preferenze di consenso",terms:"Termini e condizioni",disclaimer:"Avviso medico",cookies:"Informativa sui cookie",licenses:"Licenze open source",help:"Centro assistenza e FAQ",contact:"Contatta l'assistenza",emergency:"Informazioni di emergenza",version:"Versione",rate:"Valuta Chronic Friends",logout:"Esci",choose_language:"Scegli la lingua",done:"Fatto",cancel:"Annulla",disclaimer_body:"Chronic Friends offre un supporto generale al benessere e non è un dispositivo medico. Non fornisce consigli, diagnosi o trattamenti medici. Consulta sempre un professionista sanitario qualificato riguardo alla tua malattia e prima di modificare qualsiasi terapia.",emergency_banner:"In caso di emergenza medica, chiama immediatamente il numero di emergenza locale.",logout_confirm:"Vuoi davvero uscire?"},pt:{nav_home:"Início",nav_community:"Comunidade",nav_journal:"Diário",nav_meds:"Medicação",welcome:"Bem-vindo,",hero:"Não estás a lutar sozinho",hero_sub:"Liga-te a pessoas que entendem de verdade.",connected:"Chronic Friends conectados",best_connected:"Melhores Chronic Friends conectados",online:"online",see_all:"ver tudo",offline:"offline",members:"membros",no_best_yet:"Ainda sem Melhores Chronic Friends",add_best_hint:"Toca na estrela de um amigo para o adicionares aqui",add_to_best:"Adicionar aos Melhores",remove_from_best:"Remover dos Melhores",all_friends:"Todos os Chronic Friends",daily_journal:"Diário do dia",today_at:"Hoje às",settings:"Definições",settings_sub:"Gere a tua conta e preferências",grp_account:"Conta",grp_prefs:"Preferências",grp_privacy:"Privacidade e dados",grp_legal:"Jurídico",grp_support:"Suporte",grp_about:"Sobre",health_details:"Dados de saúde",edit_profile:"Editar perfil",member_since:"Membro desde {y}",language:"Idioma",notifications:"Notificações",appearance:"Aparência",units:"Unidades e medidas",privacy_policy:"Política de Privacidade",export_data:"Exportar os meus dados",delete_account:"Eliminar a minha conta",consent:"Preferências de consentimento",terms:"Termos e Condições",disclaimer:"Aviso médico",cookies:"Política de Cookies",licenses:"Licenças de código aberto",help:"Central de ajuda e FAQ",contact:"Falar com o suporte",emergency:"Informações de emergência",version:"Versão",rate:"Avaliar o Chronic Friends",logout:"Sair",choose_language:"Escolher idioma",done:"Concluído",cancel:"Cancelar",disclaimer_body:"O Chronic Friends oferece apoio geral ao bem-estar e não é um dispositivo médico. Não fornece aconselhamento, diagnóstico ou tratamento médico. Consulta sempre um profissional de saúde qualificado sobre a tua doença e antes de alterares qualquer medicação.",emergency_banner:"Em caso de emergência médica, liga imediatamente para o número de emergência local.",logout_confirm:"Tem certeza de que deseja sair?"},zh:{nav_home:"首页",nav_community:"社区",nav_journal:"日记",nav_meds:"用药",welcome:"欢迎，",hero:"你并非独自抗争",hero_sub:"与真正理解你的人建立联系。",connected:"已连接的 Chronic Friends",best_connected:"最亲密的 Chronic Friends",online:"在线",see_all:"查看全部",offline:"离线",members:"成员",no_best_yet:"还没有最亲密的 Chronic Friends",add_best_hint:"点击好友上的星标即可添加到这里",add_to_best:"加入最亲密",remove_from_best:"从最亲密中移除",all_friends:"所有 Chronic Friends",daily_journal:"每日日记",today_at:"今天",settings:"设置",settings_sub:"管理你的账户和偏好设置",grp_account:"账户",grp_prefs:"偏好设置",grp_privacy:"隐私与数据",grp_legal:"法律",grp_support:"支持",grp_about:"关于",health_details:"健康详情",edit_profile:"编辑资料",member_since:"{y} 年加入",language:"语言",notifications:"通知",appearance:"外观",units:"单位与计量",privacy_policy:"隐私政策",export_data:"导出我的数据",delete_account:"删除我的账户",consent:"同意偏好设置",terms:"条款与条件",disclaimer:"医疗免责声明",cookies:"Cookie 政策",licenses:"开源许可",help:"帮助中心与常见问题",contact:"联系支持",emergency:"紧急信息",version:"版本",rate:"为 Chronic Friends 评分",logout:"退出登录",choose_language:"选择语言",done:"完成",cancel:"取消",disclaimer_body:"Chronic Friends 提供一般健康支持，并非医疗器械。本应用不提供医疗建议、诊断或治疗。有关您的病情，以及在更改任何药物之前，请务必咨询合格的医疗专业人员。",emergency_banner:"如遇医疗紧急情况，请立即拨打当地急救电话。",logout_confirm:"确定要退出登录吗？"},ja:{nav_home:"ホーム",nav_community:"コミュニティ",nav_journal:"日記",nav_meds:"服薬",welcome:"ようこそ、",hero:"あなたは一人で闘っていません",hero_sub:"本当に理解してくれる仲間とつながりましょう。",connected:"つながっている Chronic Friends",best_connected:"親しい Chronic Friends",online:"オンライン",see_all:"すべて見る",offline:"オフライン",members:"メンバー",no_best_yet:"親しい Chronic Friends はまだいません",add_best_hint:"友達の星マークをタップしてここに追加しましょう",add_to_best:"親しいに追加",remove_from_best:"親しいから削除",all_friends:"すべての Chronic Friends",daily_journal:"毎日の日記",today_at:"今日",settings:"設定",settings_sub:"アカウントと設定を管理",grp_account:"アカウント",grp_prefs:"環境設定",grp_privacy:"プライバシーとデータ",grp_legal:"法的事項",grp_support:"サポート",grp_about:"アプリについて",health_details:"健康の詳細",edit_profile:"プロフィールを編集",member_since:"{y}年から利用",language:"言語",notifications:"通知",appearance:"外観",units:"単位と測定",privacy_policy:"プライバシーポリシー",export_data:"データをエクスポート",delete_account:"アカウントを削除",consent:"同意設定",terms:"利用規約",disclaimer:"医療免責事項",cookies:"Cookie ポリシー",licenses:"オープンソースライセンス",help:"ヘルプセンターとよくある質問",contact:"サポートに問い合わせ",emergency:"緊急時の情報",version:"バージョン",rate:"Chronic Friends を評価",logout:"ログアウト",choose_language:"言語を選択",done:"完了",cancel:"キャンセル",disclaimer_body:"Chronic Friends は一般的な健康サポートを提供するものであり、医療機器ではありません。医学的な助言、診断、治療を提供するものではありません。ご自身の症状について、また薬を変更する前には、必ず資格のある医療専門家にご相談ください。",emergency_banner:"医療上の緊急時には、直ちにお住まいの地域の緊急電話番号に連絡してください。",logout_confirm:"本当にログアウトしますか？"},ko:{nav_home:"홈",nav_community:"커뮤니티",nav_journal:"일지",nav_meds:"복약",welcome:"환영합니다,",hero:"당신은 혼자 싸우는 게 아닙니다",hero_sub:"진심으로 이해해 주는 사람들과 연결하세요.",connected:"연결된 Chronic Friends",best_connected:"베스트 Chronic Friends",online:"온라인",see_all:"모두 보기",offline:"오프라인",members:"회원",no_best_yet:"아직 베스트 Chronic Friends가 없습니다",add_best_hint:"친구의 별표를 눌러 여기에 추가하세요",add_to_best:"베스트에 추가",remove_from_best:"베스트에서 제거",all_friends:"모든 Chronic Friends",daily_journal:"매일 일지",today_at:"오늘",settings:"설정",settings_sub:"계정 및 환경설정 관리",grp_account:"계정",grp_prefs:"환경설정",grp_privacy:"개인정보 및 데이터",grp_legal:"법적 고지",grp_support:"지원",grp_about:"정보",health_details:"건강 세부정보",edit_profile:"프로필 편집",member_since:"{y}년부터 함께함",language:"언어",notifications:"알림",appearance:"화면",units:"단위 및 측정",privacy_policy:"개인정보 처리방침",export_data:"내 데이터 내보내기",delete_account:"계정 삭제",consent:"동의 설정",terms:"이용약관",disclaimer:"의료 면책 조항",cookies:"쿠키 정책",licenses:"오픈소스 라이선스",help:"고객센터 및 FAQ",contact:"고객 지원 문의",emergency:"응급 정보",version:"버전",rate:"Chronic Friends 평가하기",logout:"로그아웃",choose_language:"언어 선택",done:"완료",cancel:"취소",disclaimer_body:"Chronic Friends는 일반적인 건강 지원을 제공하며 의료기기가 아닙니다. 의학적 조언, 진단 또는 치료를 제공하지 않습니다. 질환에 관해서나 약물을 변경하기 전에는 항상 자격을 갖춘 의료 전문가와 상담하세요.",emergency_banner:"의료 응급 상황에서는 즉시 현지 응급 전화번호로 전화하세요.",logout_confirm:"정말 로그아웃하시겠습니까?"},hi:{nav_home:"होम",nav_community:"समुदाय",nav_journal:"डायरी",nav_meds:"दवा",welcome:"स्वागत है,",hero:"आप अकेले नहीं लड़ रहे हैं",hero_sub:"उन लोगों से जुड़ें जो वाकई आपको समझते हैं।",connected:"जुड़े हुए Chronic Friends",best_connected:"सबसे करीबी Chronic Friends",online:"ऑनलाइन",see_all:"सभी देखें",daily_journal:"दैनिक डायरी",today_at:"आज",settings:"सेटिंग्स",settings_sub:"अपना खाता और प्राथमिकताएँ प्रबंधित करें",grp_account:"खाता",grp_prefs:"प्राथमिकताएँ",grp_privacy:"गोपनीयता और डेटा",grp_legal:"कानूनी",grp_support:"सहायता",grp_about:"के बारे में",health_details:"स्वास्थ्य विवरण",edit_profile:"प्रोफ़ाइल संपादित करें",member_since:"{y} से सदस्य",language:"भाषा",notifications:"सूचनाएँ",appearance:"रूप-रंग",units:"इकाइयाँ और माप",privacy_policy:"गोपनीयता नीति",export_data:"मेरा डेटा निर्यात करें",delete_account:"मेरा खाता हटाएँ",consent:"सहमति प्राथमिकताएँ",terms:"नियम और शर्तें",disclaimer:"चिकित्सा अस्वीकरण",cookies:"कुकी नीति",licenses:"ओपन-सोर्स लाइसेंस",help:"सहायता केंद्र और सामान्य प्रश्न",contact:"सहायता से संपर्क करें",emergency:"आपातकालीन जानकारी",version:"संस्करण",rate:"Chronic Friends को रेट करें",logout:"लॉग आउट",choose_language:"भाषा चुनें",done:"हो गया",cancel:"रद्द करें",disclaimer_body:"Chronic Friends सामान्य स्वास्थ्य सहायता प्रदान करता है और यह कोई चिकित्सा उपकरण नहीं है। यह चिकित्सा सलाह, निदान या उपचार प्रदान नहीं करता। अपनी बीमारी के बारे में और कोई भी दवा बदलने से पहले हमेशा किसी योग्य स्वास्थ्य पेशेवर से सलाह लें।",emergency_banner:"चिकित्सा आपात स्थिति में तुरंत अपने स्थानीय आपातकालीन नंबर पर कॉल करें।",logout_confirm:"क्या आप वाकई लॉग आउट करना चाहते हैं?"},id:{nav_home:"Beranda",nav_community:"Komunitas",nav_journal:"Jurnal",nav_meds:"Obat",welcome:"Selamat datang,",hero:"Kamu tidak berjuang sendiri",hero_sub:"Terhubung dengan orang-orang yang benar-benar memahami.",connected:"Chronic Friends terhubung",best_connected:"Chronic Friends terdekat",online:"daring",see_all:"lihat semua",offline:"luring",members:"anggota",no_best_yet:"Belum ada Chronic Friends terdekat",add_best_hint:"Ketuk bintang pada seorang teman untuk menambahkannya di sini",add_to_best:"Tambah ke Terdekat",remove_from_best:"Hapus dari Terdekat",all_friends:"Semua Chronic Friends",daily_journal:"Jurnal harian",today_at:"Hari ini pukul",settings:"Pengaturan",settings_sub:"Kelola akun dan preferensimu",grp_account:"Akun",grp_prefs:"Preferensi",grp_privacy:"Privasi & Data",grp_legal:"Hukum",grp_support:"Dukungan",grp_about:"Tentang",health_details:"Detail kesehatan",edit_profile:"Edit profil",member_since:"Anggota sejak {y}",language:"Bahasa",notifications:"Notifikasi",appearance:"Tampilan",units:"Satuan & ukuran",privacy_policy:"Kebijakan Privasi",export_data:"Ekspor data saya",delete_account:"Hapus akun saya",consent:"Preferensi persetujuan",terms:"Syarat & Ketentuan",disclaimer:"Penafian medis",cookies:"Kebijakan Cookie",licenses:"Lisensi sumber terbuka",help:"Pusat bantuan & FAQ",contact:"Hubungi dukungan",emergency:"Informasi darurat",version:"Versi",rate:"Beri nilai Chronic Friends",logout:"Keluar",choose_language:"Pilih bahasa",done:"Selesai",cancel:"Batal",disclaimer_body:"Chronic Friends memberikan dukungan kesejahteraan umum dan bukan alat medis. Aplikasi ini tidak memberikan nasihat, diagnosis, atau pengobatan medis. Selalu konsultasikan dengan tenaga kesehatan yang berkualifikasi tentang kondisimu dan sebelum mengubah obat apa pun.",emergency_banner:"Dalam keadaan darurat medis, segera hubungi nomor darurat setempat.",logout_confirm:"Yakin ingin keluar?"},tr:{nav_home:"Ana Sayfa",nav_community:"Topluluk",nav_journal:"Günlük",nav_meds:"İlaç",welcome:"Hoş geldin,",hero:"Bu mücadelede yalnız değilsin",hero_sub:"Seni gerçekten anlayan insanlarla bağlantı kur.",connected:"Bağlı Chronic Friends",best_connected:"En yakın Chronic Friends",online:"çevrimiçi",see_all:"tümünü gör",daily_journal:"Günlük kayıt",today_at:"Bugün saat",settings:"Ayarlar",settings_sub:"Hesabını ve tercihlerini yönet",grp_account:"Hesap",grp_prefs:"Tercihler",grp_privacy:"Gizlilik ve Veriler",grp_legal:"Yasal",grp_support:"Destek",grp_about:"Hakkında",health_details:"Sağlık bilgileri",edit_profile:"Profili düzenle",member_since:"{y}'ten beri üye",language:"Dil",notifications:"Bildirimler",appearance:"Görünüm",units:"Birimler ve ölçüler",privacy_policy:"Gizlilik Politikası",export_data:"Verilerimi dışa aktar",delete_account:"Hesabımı sil",consent:"Onay tercihleri",terms:"Şartlar ve Koşullar",disclaimer:"Tıbbi sorumluluk reddi",cookies:"Çerez Politikası",licenses:"Açık kaynak lisansları",help:"Yardım merkezi ve SSS",contact:"Desteğe başvur",emergency:"Acil durum bilgileri",version:"Sürüm",rate:"Chronic Friends'i değerlendir",logout:"Çıkış yap",choose_language:"Dil seç",done:"Bitti",cancel:"İptal",disclaimer_body:"Chronic Friends genel bir esenlik desteği sunar ve bir tıbbi cihaz değildir. Tıbbi tavsiye, teşhis veya tedavi sağlamaz. Hastalığın hakkında ve herhangi bir ilacı değiştirmeden önce her zaman nitelikli bir sağlık uzmanına danış.",emergency_banner:"Tıbbi acil durumda hemen yerel acil durum numaranı ara.",logout_confirm:"Çıkış yapmak istediğine emin misin?"},ru:{nav_home:"Главная",nav_community:"Сообщество",nav_journal:"Дневник",nav_meds:"Лекарства",welcome:"Добро пожаловать,",hero:"Вы боретесь не в одиночку",hero_sub:"Общайтесь с людьми, которые действительно понимают.",connected:"Chronic Friends в сети",best_connected:"Лучшие Chronic Friends в сети",online:"в сети",see_all:"смотреть все",daily_journal:"Ежедневный дневник",today_at:"Сегодня в",settings:"Настройки",settings_sub:"Управление аккаунтом и настройками",grp_account:"Аккаунт",grp_prefs:"Настройки",grp_privacy:"Конфиденциальность и данные",grp_legal:"Правовая информация",grp_support:"Поддержка",grp_about:"О приложении",health_details:"Медицинские данные",edit_profile:"Редактировать профиль",member_since:"Участник с {y} года",language:"Язык",notifications:"Уведомления",appearance:"Оформление",units:"Единицы измерения",privacy_policy:"Политика конфиденциальности",export_data:"Экспортировать мои данные",delete_account:"Удалить мой аккаунт",consent:"Настройки согласия",terms:"Условия использования",disclaimer:"Медицинский дисклеймер",cookies:"Политика использования файлов cookie",licenses:"Лицензии с открытым исходным кодом",help:"Центр помощи и FAQ",contact:"Связаться с поддержкой",emergency:"Экстренная информация",version:"Версия",rate:"Оценить Chronic Friends",logout:"Выйти",choose_language:"Выбрать язык",done:"Готово",cancel:"Отмена",disclaimer_body:"Chronic Friends предоставляет общую поддержку благополучия и не является медицинским изделием. Приложение не предоставляет медицинских советов, диагнозов или лечения. Всегда консультируйтесь с квалифицированным медицинским специалистом по поводу вашего заболевания и перед изменением любого лекарства.",emergency_banner:"При неотложной медицинской ситуации немедленно звоните по местному номеру экстренных служб.",logout_confirm:"Вы действительно хотите выйти?"},vi:{nav_home:"Trang chủ",nav_community:"Cộng đồng",nav_journal:"Nhật ký",nav_meds:"Thuốc",welcome:"Chào mừng,",hero:"Bạn không chiến đấu một mình",hero_sub:"Kết nối với những người thực sự thấu hiểu bạn.",connected:"Chronic Friends đang kết nối",best_connected:"Chronic Friends thân thiết nhất",online:"trực tuyến",see_all:"xem tất cả",offline:"ngoại tuyến",members:"thành viên",no_best_yet:"Chưa có Best Chronic Friends nào",add_best_hint:"Chạm vào ngôi sao trên một người bạn để thêm họ vào đây",add_to_best:"Thêm vào Best",remove_from_best:"Xóa khỏi Best",all_friends:"Tất cả Chronic Friends",daily_journal:"Nhật ký hằng ngày",today_at:"Hôm nay lúc",settings:"Cài đặt",settings_sub:"Quản lý tài khoản và tùy chọn của bạn",grp_account:"Tài khoản",grp_prefs:"Tùy chọn",grp_privacy:"Quyền riêng tư & Dữ liệu",grp_legal:"Pháp lý",grp_support:"Hỗ trợ",grp_about:"Giới thiệu",health_details:"Thông tin sức khỏe",edit_profile:"Chỉnh sửa hồ sơ",member_since:"Thành viên từ {y}",language:"Ngôn ngữ",notifications:"Thông báo",appearance:"Giao diện",units:"Đơn vị & số đo",privacy_policy:"Chính sách quyền riêng tư",export_data:"Xuất dữ liệu của tôi",delete_account:"Xóa tài khoản của tôi",consent:"Tùy chọn đồng ý",terms:"Điều khoản & Điều kiện",disclaimer:"Tuyên bố miễn trừ y tế",cookies:"Chính sách cookie",licenses:"Giấy phép nguồn mở",help:"Trung tâm trợ giúp & FAQ",contact:"Liên hệ hỗ trợ",emergency:"Thông tin khẩn cấp",version:"Phiên bản",rate:"Đánh giá Chronic Friends",logout:"Đăng xuất",choose_language:"Chọn ngôn ngữ",done:"Xong",cancel:"Hủy",disclaimer_body:"Chronic Friends cung cấp hỗ trợ sức khỏe tổng quát và không phải là thiết bị y tế. Ứng dụng không cung cấp lời khuyên, chẩn đoán hoặc điều trị y tế. Hãy luôn tham khảo ý kiến chuyên gia y tế có chuyên môn về tình trạng của bạn và trước khi thay đổi bất kỳ loại thuốc nào.",emergency_banner:"Trong trường hợp khẩn cấp y tế, hãy gọi ngay số khẩn cấp tại địa phương.",logout_confirm:"Bạn có chắc muốn đăng xuất?"},ar:{nav_home:"الرئيسية",nav_community:"المجتمع",nav_journal:"اليوميات",nav_meds:"الدواء",welcome:"مرحبًا،",hero:"أنت لا تحارب وحدك",hero_sub:"تواصل مع أشخاص يفهمونك حقًا.",connected:"Chronic Friends المتصلون",best_connected:"أقرب Chronic Friends المتصلون",online:"متصل",see_all:"عرض الكل",daily_journal:"اليوميات اليومية",today_at:"اليوم في",settings:"الإعدادات",settings_sub:"إدارة حسابك وتفضيلاتك",grp_account:"الحساب",grp_prefs:"التفضيلات",grp_privacy:"الخصوصية والبيانات",grp_legal:"قانوني",grp_support:"الدعم",grp_about:"حول",health_details:"التفاصيل الصحية",edit_profile:"تعديل الملف الشخصي",member_since:"عضو منذ {y}",language:"اللغة",notifications:"الإشعارات",appearance:"المظهر",units:"الوحدات والقياسات",privacy_policy:"سياسة الخصوصية",export_data:"تصدير بياناتي",delete_account:"حذف حسابي",consent:"تفضيلات الموافقة",terms:"الشروط والأحكام",disclaimer:"إخلاء المسؤولية الطبية",cookies:"سياسة ملفات تعريف الارتباط",licenses:"تراخيص المصدر المفتوح",help:"مركز المساعدة والأسئلة الشائعة",contact:"التواصل مع الدعم",emergency:"معلومات الطوارئ",version:"الإصدار",rate:"قيّم Chronic Friends",logout:"تسجيل الخروج",choose_language:"اختر اللغة",done:"تم",cancel:"إلغاء",disclaimer_body:"يقدّم Chronic Friends دعمًا عامًا للعافية وليس جهازًا طبيًا. لا يقدّم التطبيق نصيحة طبية أو تشخيصًا أو علاجًا. استشر دائمًا أخصائي رعاية صحية مؤهلًا بشأن حالتك وقبل تغيير أي دواء.",emergency_banner:"في حالة الطوارئ الطبية، اتصل فورًا برقم الطوارئ المحلي.",logout_confirm:"هل أنت متأكد أنك تريد تسجيل الخروج؟"}};const I18n={lang:'en',listeners:new Set(),init(){let saved=null;try{saved=localStorage.getItem('cf_lang');}catch(e){}const nav=(navigator.language||'en').slice(0,2);this.lang=saved&&CF_DICT[saved]?saved:CF_DICT[nav]?nav:'en';this.applyDir();},applyDir(){try{const rtl=this.lang==='ar';document.documentElement.lang=this.lang;document.documentElement.dir=rtl?'rtl':'ltr';}catch(e){}},setLang(l){if(!CF_DICT[l])return;this.lang=l;try{localStorage.setItem('cf_lang',l);}catch(e){}this.applyDir();this.listeners.forEach(fn=>fn());},t(k){const d=CF_DICT[this.lang]||CF_DICT.en;return d&&d[k]!=null?d[k]:CF_DICT.en[k]!=null?CF_DICT.en[k]:k;},locale(){return CF_LOCALE[this.lang]||'en-US';},isRTL(){return this.lang==='ar';}};I18n.init();/* map a stored English option value to a translation key (numbers/units stay as-is) */const CF_OPT_KEY={'Yes':'o_yes','No':'o_no','Partial':'o_partial','None':'o_none','Low':'o_low','Moderate':'o_moderate','High':'o_high','Extremely Active':'o_extremely_active','Very Active':'o_very_active','Active':'o_active','Slightly Active':'o_slightly_active','Inactive':'o_inactive','Resting':'o_resting','Fighter':'o_fighter','Positive':'o_positive','Balanced':'o_balanced','Negative':'o_negative','Depressed':'o_depressed','THC / cannabis':'o_thc','CBD':'o_cbd','MDMA / ecstasy':'o_mdma','Amphetamines':'o_amph','Ketamine':'o_ketamine','Opioids':'o_opioids','Other':'o_other',/* SUB2 (27 Sep 2026, the founder) — the chip stores 'Coke' (records, charts and the radar read that
     value) but SHOWS the substance's real name in every language: Cocaine · Cocaína · Kokain… */'Coke':'o_cocaine','Uveitis':'ft_uveitis','Diarrhea':'ft_diarrhea','Arthritis':'ft_arthritis','Dermatitis':'ft_dermatitis','Psoriasis':'ft_psoriasis','Fewer':'ml_fewer','More':'ml_more','Less':'ml_less','Most active':'ml_most_active','A lot':'ml_a_lot'/* 'Heavy' left on 26 Dec 2026: it is the answer of the bleeding question and tx() gave it the word
     of the cigarettes scale («Intenso»). Its words live in i18ncontext.jsx; the cigarettes say 'A lot'. */};function tOpt(v){const k=CF_OPT_KEY[v];return k?I18n.t(k):v;}/* hook: returns a t() fn and re-renders the component on language change */function useT(){const[,force]=React.useState(0);React.useEffect(()=>{const fn=()=>force(x=>x+1);I18n.listeners.add(fn);return()=>I18n.listeners.delete(fn);},[]);return React.useCallback(k=>I18n.t(k),[]);}Object.assign(window,{CF_DICT,CF_LANGS,CF_LOCALE,I18n,useT,tOpt,CF_OPT_KEY});
})();
}catch(e){cfFallo(e)}
try{
(function(){/* ===================================================================
   i18n4 — wiring layer that makes the rest of the app translatable.

   Two mechanisms, one helper tr():
   • CF_EN2KEY — a reverse index (English text → dict key) built from
     CF_DICT.en after i18n / i18n2 / i18n3 have merged. Lets us reach the
     ~16-language strings already in the dictionary just by their English
     source text.
   • CF_UI_MAP — fresh translations (es, ca, fr, de, it, pt) for the many
     UI strings that were hard-coded in English across the app
     (Medication, Community, Journal chrome, Home, the retired assistant…).

   tr(en)  → translated string for the current language (English passthrough)
   trf(en, vars) → tr() then fills {placeholders}
   =================================================================== *//* English source → translations for the 6 requested languages. */const CF_UI_MAP={/* ---------------- MEDICATION ---------------- */"Tablet":{es:"Comprimido",ca:"Comprimit",fr:"Comprimé",de:"Tablette",it:"Compressa",pt:"Comprimido"},"Capsule":{es:"Cápsula",ca:"Càpsula",fr:"Gélule",de:"Kapsel",it:"Capsula",pt:"Cápsula"},"Injection":{es:"Inyección",ca:"Injecció",fr:"Injection",de:"Injektion",it:"Iniezione",pt:"Injeção"},"Eye drops":{es:"Colirio",ca:"Col·liri",fr:"Gouttes",de:"Augentropfen",it:"Collirio",pt:"Colírio"},"Tablets in stock":{es:"Comprimidos disponibles",ca:"Comprimits disponibles",fr:"Comprimés en stock",de:"Tabletten vorrätig",it:"Compresse disponibili",pt:"Comprimidos em estoque"},"Capsules in stock":{es:"Cápsulas disponibles",ca:"Càpsules disponibles",fr:"Gélules en stock",de:"Kapseln vorrätig",it:"Capsule disponibili",pt:"Cápsulas em estoque"},"Doses (pens) in stock":{es:"Dosis (plumas) disponibles",ca:"Dosis (plomes) disponibles",fr:"Doses (stylos) en stock",de:"Dosen (Pens) vorrätig",it:"Dosi (penne) disponibili",pt:"Doses (canetas) em estoque"},"Drops (ml) remaining":{es:"Gotas (ml) restantes",ca:"Gotes (ml) restants",fr:"Gouttes (ml) restantes",de:"Tropfen (ml) übrig",it:"Gocce (ml) rimaste",pt:"Gotas (ml) restantes"},"now":{es:"ahora",ca:"ara",fr:"maintenant",de:"jetzt",it:"adesso",pt:"agora"},"1h ago":{es:"hace 1 h",ca:"fa 1 h",fr:"il y a 1 h",de:"vor 1 Std.",it:"1 h fa",pt:"há 1 h"},"2h ago":{es:"hace 2 h",ca:"fa 2 h",fr:"il y a 2 h",de:"vor 2 Std.",it:"2 h fa",pt:"há 2 h"},"3h ago":{es:"hace 3 h",ca:"fa 3 h",fr:"il y a 3 h",de:"vor 3 Std.",it:"3 h fa",pt:"há 3 h"},"4h ago":{es:"hace 4 h",ca:"fa 4 h",fr:"il y a 4 h",de:"vor 4 Std.",it:"4 h fa",pt:"há 4 h"},"My medications":{es:"Mis medicamentos",ca:"Els meus medicaments",fr:"Mes médicaments",de:"Meine Medikamente",it:"I miei farmaci",pt:"Meus medicamentos"},"Add":{es:"Añadir",ca:"Afegeix",fr:"Ajouter",de:"Hinzufügen",it:"Aggiungi",pt:"Adicionar"},"with food":{es:"con comida",ca:"amb menjar",fr:"avec repas",de:"mit Essen",it:"con cibo",pt:"com comida"},"Reminders":{es:"Recordatorios",ca:"Recordatoris",fr:"Rappels",de:"Erinnerungen",it:"Promemoria",pt:"Lembretes"},"Reminders ring at each scheduled time. Tap a dose to mark it taken.":{es:"Los recordatorios suenan a cada hora programada. Toca una dosis para marcarla como tomada.",ca:"Els recordatoris sonen a cada hora programada. Toca una dosi per marcar-la com a presa.",fr:"Les rappels sonnent à chaque heure programmée. Touchez une dose pour la marquer comme prise.",de:"Erinnerungen klingeln zu jeder geplanten Zeit. Tippe auf eine Dosis, um sie als eingenommen zu markieren.",it:"I promemoria suonano a ogni orario programmato. Tocca una dose per segnarla come presa.",pt:"Os lembretes tocam em cada horário programado. Toca numa dose para a marcar como tomada."},"Running low on {name}":{es:"Te queda poco de {name}",ca:"Et queda poc de {name}",fr:"Stock faible de {name}",de:"{name} wird knapp",it:"{name} sta per finire",pt:"{name} está a acabar"},"{stock} left · about {days} days · tap to update":{es:"Quedan {stock} · unos {days} días · toca para actualizar",ca:"En queden {stock} · uns {days} dies · toca per actualitzar",fr:"Reste {stock} · environ {days} jours · touchez pour mettre à jour",de:"Noch {stock} · ca. {days} Tage · zum Aktualisieren tippen",it:"Rimangono {stock} · circa {days} giorni · tocca per aggiornare",pt:"Restam {stock} · cerca de {days} dias · toque para atualizar"},"Next dose":{es:"Próxima dosis",ca:"Pròxima dosi",fr:"Prochaine dose",de:"Nächste Dosis",it:"Prossima dose",pt:"Próxima dose"},"TODAY":{es:"HOY",ca:"AVUI",fr:"AUJOURD'HUI",de:"HEUTE",it:"OGGI",pt:"HOJE"},"Take now":{es:"Tomar ahora",ca:"Pren ara",fr:"Prendre",de:"Jetzt nehmen",it:"Prendi ora",pt:"Tomar agora"},"All doses taken 🌿":{es:"Todas las dosis tomadas 🌿",ca:"Totes les dosis preses 🌿",fr:"Toutes les doses prises 🌿",de:"Alle Dosen eingenommen 🌿",it:"Tutte le dosi prese 🌿",pt:"Todas as doses tomadas 🌿"},"Nothing scheduled":{es:"Nada programado",ca:"Res programat",fr:"Rien de prévu",de:"Nichts geplant",it:"Niente in programma",pt:"Nada agendado"},"Great job staying on track today.":{es:"¡Buen trabajo manteniéndote al día hoy!",ca:"Bona feina mantenint-te al dia avui!",fr:"Bravo d'avoir tout suivi aujourd'hui.",de:"Gut gemacht, heute alles eingehalten.",it:"Ottimo lavoro oggi, sei in regola.",pt:"Ótimo trabalho em dia hoje."},"Add a medication to get reminders.":{es:"Añade un medicamento para recibir recordatorios.",ca:"Afegeix un medicament per rebre recordatoris.",fr:"Ajoutez un médicament pour recevoir des rappels.",de:"Füge ein Medikament hinzu, um Erinnerungen zu erhalten.",it:"Aggiungi un farmaco per ricevere promemoria.",pt:"Adiciona um medicamento para receberes lembretes."},"MEDICATION REMINDER":{es:"RECORDATORIO DE MEDICACIÓN",ca:"RECORDATORI DE MEDICACIÓ",fr:"RAPPEL DE MÉDICAMENT",de:"MEDIKAMENTEN-ERINNERUNG",it:"PROMEMORIA FARMACO",pt:"LEMBRETE DE MEDICAÇÃO"},"Mark as taken":{es:"Marcar como tomada",ca:"Marca com a presa",fr:"Marquer comme prise",de:"Als eingenommen markieren",it:"Segna come presa",pt:"Marcar como tomada"},"Snooze 10 min":{es:"Posponer 10 min",ca:"Posposa 10 min",fr:"Reporter 10 min",de:"10 Min. später",it:"Posticipa 10 min",pt:"Adiar 10 min"},"Take {dose} with food & water":{es:"Toma {dose} con comida y agua",ca:"Pren {dose} amb menjar i aigua",fr:"Prenez {dose} avec repas et eau",de:"Nimm {dose} mit Essen & Wasser",it:"Prendi {dose} con cibo e acqua",pt:"Toma {dose} com comida e água"},"Take {dose}":{es:"Toma {dose}",ca:"Pren {dose}",fr:"Prenez {dose}",de:"Nimm {dose}",it:"Prendi {dose}",pt:"Toma {dose}"},"Daily alarm":{es:"Alarma diaria",ca:"Alarma diària",fr:"Alarme quotidienne",de:"Tägliche Erinnerung",it:"Sveglia giornaliera",pt:"Alarme diário"},"Scheduled alarm":{es:"Alarma programada",ca:"Alarma programada",fr:"Alarme programmée",de:"Geplante Erinnerung",it:"Sveglia programmata",pt:"Alarme agendado"},"Ringing at each time below":{es:"Suena a cada hora de abajo",ca:"Sona a cada hora de sota",fr:"Sonne à chaque heure ci-dessous",de:"Klingelt zu jeder Zeit unten",it:"Suona a ogni orario qui sotto",pt:"Toca em cada horário abaixo"},"Reminders are off":{es:"Los recordatorios están desactivados",ca:"Els recordatoris estan desactivats",fr:"Les rappels sont désactivés",de:"Erinnerungen sind aus",it:"I promemoria sono disattivati",pt:"Os lembretes estão desativados"},"How often?":{es:"¿Con qué frecuencia?",ca:"Amb quina freqüència?",fr:"À quelle fréquence ?",de:"Wie oft?",it:"Ogni quanto?",pt:"Com que frequência?"},"Reminder times":{es:"Horas de recordatorio",ca:"Hores de recordatori",fr:"Heures de rappel",de:"Erinnerungszeiten",it:"Orari dei promemoria",pt:"Horários de lembrete"},"Reminder time":{es:"Hora de recordatorio",ca:"Hora de recordatori",fr:"Heure de rappel",de:"Erinnerungszeit",it:"Orario del promemoria",pt:"Horário de lembrete"},"Dose {i}":{es:"Dosis {i}",ca:"Dosi {i}",fr:"Dose {i}",de:"Dosis {i}",it:"Dose {i}",pt:"Dose {i}"},"Time of dose":{es:"Hora de la dosis",ca:"Hora de la dosi",fr:"Heure de la dose",de:"Zeit der Dosis",it:"Orario della dose",pt:"Hora da dose"},"Time":{es:"Hora",ca:"Hora",fr:"Heure",de:"Zeit",it:"Orario",pt:"Hora"},"Times":{es:"Horas",ca:"Hores",fr:"Heures",de:"Zeiten",it:"Orari",pt:"Horários"},"Rings once a week at this time.":{es:"Suena una vez por semana a esta hora.",ca:"Sona un cop per setmana a aquesta hora.",fr:"Sonne une fois par semaine à cette heure.",de:"Klingelt einmal pro Woche zu dieser Zeit.",it:"Suona una volta a settimana a quest'ora.",pt:"Toca uma vez por semana neste horário."},"Rings once every 15 days at this time.":{es:"Suena una vez cada 15 días a esta hora.",ca:"Sona un cop cada 15 dies a aquesta hora.",fr:"Sonne une fois tous les 15 jours à cette heure.",de:"Klingelt alle 15 Tage zu dieser Zeit.",it:"Suona ogni 15 giorni a quest'ora.",pt:"Toca a cada 15 dias neste horário."},"Alarm sound":{es:"Sonido de alarma",ca:"So de l'alarma",fr:"Son de l'alarme",de:"Alarmton",it:"Suono della sveglia",pt:"Som do alarme"},"Save reminders":{es:"Guardar recordatorios",ca:"Desa els recordatoris",fr:"Enregistrer les rappels",de:"Erinnerungen speichern",it:"Salva promemoria",pt:"Guardar lembretes"},"Save changes":{es:"Guardar cambios",ca:"Desa els canvis",fr:"Enregistrer",de:"Änderungen speichern",it:"Salva modifiche",pt:"Guardar alterações"},"Forest chime":{es:"Campanas del bosque",ca:"Campanes del bosc",fr:"Carillon forêt",de:"Waldglocke",it:"Carillon bosco",pt:"Sino da floresta"},"Soft bell":{es:"Campana suave",ca:"Campana suau",fr:"Cloche douce",de:"Sanfte Glocke",it:"Campana dolce",pt:"Sino suave"},"Marimba":{es:"Marimba",ca:"Marimba",fr:"Marimba",de:"Marimba",it:"Marimba",pt:"Marimba"},"Birdsong":{es:"Canto de pájaros",ca:"Cant d'ocells",fr:"Chant d'oiseaux",de:"Vogelgesang",it:"Canto degli uccelli",pt:"Canto de pássaros"},"Edit medication":{es:"Editar medicamento",ca:"Edita el medicament",fr:"Modifier le médicament",de:"Medikament bearbeiten",it:"Modifica farmaco",pt:"Editar medicamento"},"Add medication":{es:"Añadir medicamento",ca:"Afegeix un medicament",fr:"Ajouter un médicament",de:"Medikament hinzufügen",it:"Aggiungi farmaco",pt:"Adicionar medicamento"},"New entry":{es:"Nueva entrada",ca:"Nova entrada",fr:"Nouvelle entrée",de:"Neuer Eintrag",it:"Nuova voce",pt:"Nova entrada"},"Name":{es:"Nombre",ca:"Nom",fr:"Nom",de:"Name",it:"Nome",pt:"Nome"},"Strength":{es:"Dosificación",ca:"Dosificació",fr:"Dosage",de:"Stärke",it:"Dosaggio",pt:"Dosagem"},"Type":{es:"Tipo",ca:"Tipus",fr:"Type",de:"Typ",it:"Tipo",pt:"Tipo"},"Dose":{es:"Dosis",ca:"Dosi",fr:"Dose",de:"Dosis",it:"Dose",pt:"Dose"},"With food":{es:"Con comida",ca:"Amb menjar",fr:"Avec repas",de:"Mit Essen",it:"Con cibo",pt:"Com comida"},"Delete":{es:"Eliminar",ca:"Elimina",fr:"Supprimer",de:"Löschen",it:"Elimina",pt:"Eliminar"},"{n}× daily":{es:"{n}× al día",ca:"{n}× al dia",fr:"{n}× par jour",de:"{n}× täglich",it:"{n}× al giorno",pt:"{n}× por dia"},"1× / week":{es:"1× / semana",ca:"1× / setmana",fr:"1× / semaine",de:"1× / Woche",it:"1× / settimana",pt:"1× / semana"},"1× / 15 days":{es:"1× / 15 días",ca:"1× / 15 dies",fr:"1× / 15 jours",de:"1× / 15 Tage",it:"1× / 15 giorni",pt:"1× / 15 dias"},"left":{es:"restantes",ca:"restants",fr:"restant",de:"übrig",it:"rimaste",pt:"restantes"},"in {d}d":{es:"en {d}d",ca:"en {d}d",fr:"dans {d}j",de:"in {d}T",it:"tra {d}g",pt:"em {d}d"},"in {h}h {m}m":{es:"en {h}h {m}m",ca:"en {h}h {m}m",fr:"dans {h}h {m}m",de:"in {h}h {m}m",it:"tra {h}h {m}m",pt:"em {h}h {m}m"},"in {m} min":{es:"en {m} min",ca:"en {m} min",fr:"dans {m} min",de:"in {m} Min",it:"tra {m} min",pt:"em {m} min"},/* ---------------- COMMUNITY ---------------- */"Posts":{es:"Publicaciones",ca:"Publicacions",fr:"Posts",de:"Beiträge",it:"Post",pt:"Posts"},"CF Online":{es:"CF en línea",ca:"CF en línia",fr:"CF en ligne",de:"CF online",it:"CF online",pt:"CF online"},"Best CF Online":{es:"Mejores CF en línea",ca:"Millors CF en línia",fr:"Meilleurs CF en ligne",de:"Beste CF online",it:"Migliori CF online",pt:"Melhores CF online"},"Doctors":{es:"Médicos",ca:"Metges",fr:"Médecins",de:"Ärzte",it:"Medici",pt:"Médicos"},"New Post":{es:"Nueva publicación",ca:"Nova publicació",fr:"Nouveau post",de:"Neuer Beitrag",it:"Nuovo post",pt:"Novo post"},"Patient":{es:"Paciente",ca:"Pacient",fr:"Patient",de:"Patient",it:"Paziente",pt:"Paciente"},"Doctor":{es:"Médico",ca:"Metge",fr:"Médecin",de:"Arzt",it:"Medico",pt:"Médico"},"Verified Doctors":{es:"Médicos verificados",ca:"Metges verificats",fr:"Médecins vérifiés",de:"Verifizierte Ärzte",it:"Medici verificati",pt:"Médicos verificados"},"A network of verified doctors supporting Chronic Friends. Pick a specialty below and we'll show you the right experts. 🌿":{es:"Una red de médicos verificados que apoyan a Chronic Friends. Elige una especialidad abajo y te mostraremos los expertos adecuados. 🌿",ca:"Una xarxa de metges verificats que donen suport a Chronic Friends. Tria una especialitat a sota i et mostrarem els experts adequats. 🌿",fr:"Un réseau de médecins vérifiés qui soutiennent Chronic Friends. Choisissez une spécialité ci-dessous et nous vous montrerons les bons experts. 🌿",de:"Ein Netzwerk verifizierter Ärzte für Chronic Friends. Wähle unten eine Fachrichtung und wir zeigen dir die passenden Experten. 🌿",it:"Una rete di medici verificati a supporto di Chronic Friends. Scegli una specialità qui sotto e ti mostreremo gli esperti giusti. 🌿",pt:"Uma rede de médicos verificados que apoiam o Chronic Friends. Escolhe uma especialidade abaixo e mostramos-te os especialistas certos. 🌿"},"Choose a specialization":{es:"Elige una especialización",ca:"Tria una especialització",fr:"Choisissez une spécialisation",de:"Wähle eine Fachrichtung",it:"Scegli una specializzazione",pt:"Escolhe uma especialização"},"Gastroenterologist":{es:"Gastroenterólogo",ca:"Gastroenteròleg",fr:"Gastro-entérologue",de:"Gastroenterologe",it:"Gastroenterologo",pt:"Gastroenterologista"},"IBD Specialist":{es:"Especialista en EII",ca:"Especialista en MII",fr:"Spécialiste MICI",de:"CED-Spezialist",it:"Specialista MICI",pt:"Especialista em DII"},"Colorectal Surgeon":{es:"Cirujano colorrectal",ca:"Cirurgià colorectal",fr:"Chirurgien colorectal",de:"Kolorektalchirurg",it:"Chirurgo colorettale",pt:"Cirurgião colorretal"},"IBD & Nutrition":{es:"EII y nutrición",ca:"MII i nutrició",fr:"MICI & nutrition",de:"CED & Ernährung",it:"MICI e nutrizione",pt:"DII e nutrição"},"Dietitian":{es:"Dietista",ca:"Dietista",fr:"Diététicien",de:"Diätassistent",it:"Dietista",pt:"Nutricionista"},"Pediatric GI":{es:"Gastro pediátrico",ca:"Gastro pediàtric",fr:"Gastro-pédiatre",de:"Kinder-Gastro",it:"Gastro pediatrico",pt:"Gastro pediátrico"},"Psychologist":{es:"Psicólogo",ca:"Psicòleg",fr:"Psychologue",de:"Psychologe",it:"Psicologo",pt:"Psicólogo"},"Psychiatrist":{es:"Psiquiatra",ca:"Psiquiatre",fr:"Psychiatre",de:"Psychiater",it:"Psichiatra",pt:"Psiquiatra"},"Dermatologist":{es:"Dermatólogo",ca:"Dermatòleg",fr:"Dermatologue",de:"Dermatologe",it:"Dermatologo",pt:"Dermatologista"},"Rheumatologist":{es:"Reumatólogo",ca:"Reumatòleg",fr:"Rhumatologue",de:"Rheumatologe",it:"Reumatologo",pt:"Reumatologista"},"Ophthalmologist":{es:"Oftalmólogo",ca:"Oftalmòleg",fr:"Ophtalmologue",de:"Augenarzt",it:"Oculista",pt:"Oftalmologista"},"Pain Specialist":{es:"Especialista del dolor",ca:"Especialista del dolor",fr:"Spécialiste de la douleur",de:"Schmerzspezialist",it:"Specialista del dolore",pt:"Especialista em dor"},"Gut, digestion & Crohn's care":{es:"Intestino, digestión y cuidado del Crohn",ca:"Intestí, digestió i cura del Crohn",fr:"Intestin, digestion & soin de Crohn",de:"Darm, Verdauung & Crohn-Versorgung",it:"Intestino, digestione e cura del Crohn",pt:"Intestino, digestão e cuidado do Crohn"},"Crohn's & colitis experts":{es:"Expertos en Crohn y colitis",ca:"Experts en Crohn i colitis",fr:"Experts Crohn & colite",de:"Crohn- & Colitis-Experten",it:"Esperti di Crohn e colite",pt:"Especialistas em Crohn e colite"},"Surgery & bowel resections":{es:"Cirugía y resecciones intestinales",ca:"Cirurgia i reseccions intestinals",fr:"Chirurgie & résections intestinales",de:"Operation & Darmresektionen",it:"Chirurgia e resezioni intestinali",pt:"Cirurgia e ressecções intestinais"},"Diet plans built for IBD":{es:"Planes de dieta para la EII",ca:"Plans de dieta per a la MII",fr:"Plans alimentaires pour MICI",de:"Ernährungspläne für CED",it:"Piani alimentari per MICI",pt:"Planos alimentares para DII"},"Everyday eating & gut health":{es:"Alimentación diaria y salud intestinal",ca:"Alimentació diària i salut intestinal",fr:"Alimentation quotidienne & santé intestinale",de:"Alltagsernährung & Darmgesundheit",it:"Alimentazione quotidiana e salute intestinale",pt:"Alimentação diária e saúde intestinal"},"Care for children & teens":{es:"Atención a niños y adolescentes",ca:"Atenció a infants i adolescents",fr:"Soins pour enfants & ados",de:"Versorgung für Kinder & Jugendliche",it:"Cura per bambini e adolescenti",pt:"Cuidado para crianças e adolescentes"},"Mental & emotional support":{es:"Apoyo mental y emocional",ca:"Suport mental i emocional",fr:"Soutien mental & émotionnel",de:"Mentale & emotionale Unterstützung",it:"Supporto mentale ed emotivo",pt:"Apoio mental e emocional"},"Mood, anxiety & medication":{es:"Ánimo, ansiedad y medicación",ca:"Ànim, ansietat i medicació",fr:"Humeur, anxiété & médicaments",de:"Stimmung, Angst & Medikamente",it:"Umore, ansia e farmaci",pt:"Humor, ansiedade e medicação"},"Skin flare-ups & rashes":{es:"Brotes cutáneos y erupciones",ca:"Brots cutanis i erupcions",fr:"Poussées cutanées & éruptions",de:"Hautschübe & Ausschläge",it:"Manifestazioni cutanee ed eruzioni",pt:"Surtos de pele e erupções"},"Joints & arthritis":{es:"Articulaciones y artritis",ca:"Articulacions i artritis",fr:"Articulations & arthrite",de:"Gelenke & Arthritis",it:"Articolazioni e artrite",pt:"Articulações e artrite"},"Eyes & uveitis":{es:"Ojos y uveítis",ca:"Ulls i uveïtis",fr:"Yeux & uvéite",de:"Augen & Uveitis",it:"Occhi e uveite",pt:"Olhos e uveíte"},"Chronic pain management":{es:"Manejo del dolor crónico",ca:"Maneig del dolor crònic",fr:"Gestion de la douleur chronique",de:"Behandlung chronischer Schmerzen",it:"Gestione del dolore cronico",pt:"Controle da dor crônica"},"All listed specialists are identity- and license-verified by Chronic Friends.":{es:"Todos los especialistas tienen identidad y licencia verificadas por Chronic Friends.",ca:"Tots els especialistes tenen identitat i llicència verificades per Chronic Friends.",fr:"Tous les spécialistes ont une identité et une licence vérifiées par Chronic Friends.",de:"Alle Spezialisten sind von Chronic Friends identitäts- und lizenzgeprüft.",it:"Tutti gli specialisti hanno identità e licenza verificate da Chronic Friends.",pt:"Todos os especialistas têm identidade e licença verificadas pelo Chronic Friends."},"Verified":{es:"Verificado",ca:"Verificat",fr:"Vérifié",de:"Verifiziert",it:"Verificato",pt:"Verificado"},"Speaks:":{es:"Habla:",ca:"Parla:",fr:"Parle :",de:"Spricht:",it:"Parla:",pt:"Fala:"},"yrs":{es:"años",ca:"anys",fr:"ans",de:"J.",it:"anni",pt:"anos"},"Ask for appointment":{es:"Pedir cita",ca:"Demana cita",fr:"Demander un RDV",de:"Termin anfragen",it:"Chiedi appuntamento",pt:"Pedir consulta"},"View request":{es:"Ver solicitud",ca:"Veure sol·licitud",fr:"Voir la demande",de:"Anfrage ansehen",it:"Vedi richiesta",pt:"Ver solicitação"},"Chat":{es:"Chat",ca:"Xat",fr:"Discuter",de:"Chat",it:"Chat",pt:"Chat"},"{n} verified doctor":{es:"{n} médico verificado",ca:"{n} metge verificat",fr:"{n} médecin vérifié",de:"{n} verifizierter Arzt",it:"{n} medico verificato",pt:"{n} médico verificado"},"{n} verified doctors":{es:"{n} médicos verificados",ca:"{n} metges verificats",fr:"{n} médecins vérifiés",de:"{n} verifizierte Ärzte",it:"{n} medici verificati",pt:"{n} médicos verificados"},"Recent Chats":{es:"Chats recientes",ca:"Xats recents",fr:"Discussions récentes",de:"Letzte Chats",it:"Chat recenti",pt:"Chats recentes"},"{n} open conversation":{es:"{n} conversación abierta",ca:"{n} conversa oberta",fr:"{n} conversation ouverte",de:"{n} offene Unterhaltung",it:"{n} conversazione aperta",pt:"{n} conversa aberta"},"{n} open conversations":{es:"{n} conversaciones abiertas",ca:"{n} converses obertes",fr:"{n} conversations ouvertes",de:"{n} offene Unterhaltungen",it:"{n} conversazioni aperte",pt:"{n} conversas abertas"},"Start a new chat":{es:"Iniciar un chat nuevo",ca:"Inicia un xat nou",fr:"Démarrer une discussion",de:"Neuen Chat starten",it:"Avvia una nuova chat",pt:"Iniciar um novo chat"},"No chats yet":{es:"Aún no tienes chats",ca:"Encara no tens xats",fr:"Pas encore de discussions",de:"Noch keine Chats",it:"Ancora nessuna chat",pt:"Ainda sem chats"},"Connect with a Chronic Friend below to start your first conversation — your chats will appear here.":{es:"Conecta con un Chronic Friend abajo para iniciar tu primera conversación; tus chats aparecerán aquí.",ca:"Connecta amb un Chronic Friend a sota per iniciar la teva primera conversa; els teus xats apareixeran aquí.",fr:"Connectez-vous avec un Chronic Friend ci-dessous pour démarrer votre première conversation — vos discussions apparaîtront ici.",de:"Verbinde dich unten mit einem Chronic Friend, um dein erstes Gespräch zu beginnen — deine Chats erscheinen hier.",it:"Connettiti con un Chronic Friend qui sotto per iniziare la tua prima conversazione: le tue chat appariranno qui.",pt:"Liga-te a um Chronic Friend abaixo para começares a tua primeira conversa — os teus chats vão aparecer aqui."},"Send to a friend":{es:"Enviar a un amigo",ca:"Envia a un amic",fr:"Envoyer à un ami",de:"An einen Freund senden",it:"Invia a un amico",pt:"Enviar a um amigo"},"Say hi 👋":{es:"Saluda 👋",ca:"Saluda 👋",fr:"Dites bonjour 👋",de:"Sag Hallo 👋",it:"Saluta 👋",pt:"Diz olá 👋"},"You: ":{es:"Tú: ",ca:"Tu: ",fr:"Vous : ",de:"Du: ",it:"Tu: ",pt:"Tu: "},"Title":{es:"Título",ca:"Títol",fr:"Titre",de:"Titel",it:"Titolo",pt:"Título"},"A short, clear headline":{es:"Un titular breve y claro",ca:"Un titular breu i clar",fr:"Un titre court et clair",de:"Eine kurze, klare Überschrift",it:"Un titolo breve e chiaro",pt:"Um título curto e claro"},"What would you like to share?":{es:"¿Qué te gustaría compartir?",ca:"Què t'agradaria compartir?",fr:"Que voulez-vous partager ?",de:"Was möchtest du teilen?",it:"Cosa vuoi condividere?",pt:"O que gostarias de partilhar?"},"Share an experience, a tip, or ask the community a question…":{es:"Comparte una experiencia, un consejo o pregunta a la comunidad…",ca:"Comparteix una experiència, un consell o pregunta a la comunitat…",fr:"Partagez une expérience, un conseil ou posez une question à la communauté…",de:"Teile eine Erfahrung, einen Tipp oder stelle der Community eine Frage…",it:"Condividi un'esperienza, un consiglio o fai una domanda alla comunità…",pt:"Partilha uma experiência, uma dica ou faz uma pergunta à comunidade…"},"Publish post":{es:"Publicar",ca:"Publica",fr:"Publier",de:"Beitrag veröffentlichen",it:"Pubblica",pt:"Publicar"},"Share with the community":{es:"Comparte con la comunidad",ca:"Comparteix amb la comunitat",fr:"Partagez avec la communauté",de:"Mit der Community teilen",it:"Condividi con la comunità",pt:"Partilha com a comunidade"},"Posting as a community member":{es:"Publicando como miembro de la comunidad",ca:"Publicant com a membre de la comunitat",fr:"Publication en tant que membre",de:"Beitrag als Community-Mitglied",it:"Pubblichi come membro della comunità",pt:"A publicar como membro da comunidade"},"Category":{es:"Categoría",ca:"Categoria",fr:"Catégorie",de:"Kategorie",it:"Categoria",pt:"Categoria"},"Requested {date} · {time} — awaiting reply (within 48h)":{es:"Solicitado {date} · {time} — esperando respuesta (en 48 h)",ca:"Sol·licitat {date} · {time} — esperant resposta (en 48 h)",fr:"Demandé {date} · {time} — en attente de réponse (sous 48 h)",de:"Angefragt {date} · {time} — Antwort ausstehend (innerhalb 48 h)",it:"Richiesto {date} · {time} — in attesa di risposta (entro 48 h)",pt:"Solicitado {date} · {time} — aguardando resposta (em 48 h)"},"Comments":{es:"Comentarios",ca:"Comentaris",fr:"Commentaires",de:"Kommentare",it:"Commenti",pt:"Comentários"},"No comments yet — be the first!":{es:"Aún no hay comentarios. ¡Sé el primero!",ca:"Encara no hi ha comentaris. Sigues el primer!",fr:"Pas encore de commentaires — soyez le premier !",de:"Noch keine Kommentare — sei der Erste!",it:"Ancora nessun commento — sii il primo!",pt:"Ainda sem comentários — seja o primeiro!"},"Write a comment…":{es:"Escribe un comentario…",ca:"Escriu un comentari…",fr:"Écrire un commentaire…",de:"Kommentar schreiben…",it:"Scrivi un commento…",pt:"Escreve um comentário…"},"Nutrition":{es:"Nutrición",ca:"Nutrició",fr:"Nutrition",de:"Ernährung",it:"Nutrizione",pt:"Nutrição"},"Medications":{es:"Medicación",ca:"Medicació",fr:"Médicaments",de:"Medikamente",it:"Farmaci",pt:"Medicação"},"Medical Advice":{es:"Consejo médico",ca:"Consell mèdic",fr:"Conseil médical",de:"Medizinischer Rat",it:"Consiglio medico",pt:"Conselho médico"},"Holistic":{es:"Holístico",ca:"Holístic",fr:"Holistique",de:"Ganzheitlich",it:"Olistico",pt:"Holístico"},"General":{es:"General",ca:"General",fr:"Général",de:"Allgemein",it:"Generale",pt:"Geral"},"Thanks for sharing — this really helped me! 🙏":{es:"Gracias por compartir, ¡esto me ayudó mucho! 🙏",ca:"Gràcies per compartir, això m'ha ajudat molt! 🙏",fr:"Merci d'avoir partagé — ça m'a vraiment aidé ! 🙏",de:"Danke fürs Teilen — das hat mir sehr geholfen! 🙏",it:"Grazie per aver condiviso — mi ha aiutato molto! 🙏",pt:"Obrigado por partilhares — isto ajudou-me muito! 🙏"},"I experienced exactly the same thing.":{es:"Me pasó exactamente lo mismo.",ca:"Em va passar exactament el mateix.",fr:"J'ai vécu exactement la même chose.",de:"Mir ist genau dasselbe passiert.",it:"Ho vissuto esattamente la stessa cosa.",pt:"Passei exatamente pela mesma coisa."},"Really useful, saving this post!":{es:"Muy útil, ¡guardo esta publicación!",ca:"Molt útil, deso aquesta publicació!",fr:"Très utile, je sauvegarde ce post !",de:"Sehr nützlich, ich speichere diesen Beitrag!",it:"Molto utile, salvo questo post!",pt:"Muito útil, vou guardar esta publicação!"},"Appreciate you speaking up about this 💚":{es:"Gracias por hablar de esto 💚",ca:"Gràcies per parlar-ne 💚",fr:"Merci d'en parler 💚",de:"Danke, dass du das ansprichst 💚",it:"Grazie per averne parlato 💚",pt:"Agradeço por falar sobre isso 💚"},/* ---------------- HOME ---------------- */"How was your day?":{es:"¿Cómo ha ido tu día?",ca:"Com ha anat el teu dia?",fr:"Comment s'est passée votre journée ?",de:"Wie war dein Tag?",it:"Com'è andata la tua giornata?",pt:"Como foi o teu dia?"},"You checked in today ✓":{es:"Has registrado hoy ✓",ca:"Has registrat avui ✓",fr:"Enregistré aujourd'hui ✓",de:"Heute eingecheckt ✓",it:"Registrato oggi ✓",pt:"Registaste hoje ✓"},"Great job! · View your entry":{es:"¡Buen trabajo! · Ver tu registro",ca:"Bona feina! · Veure el registre",fr:"Bravo ! · Voir votre saisie",de:"Gut gemacht! · Eintrag ansehen",it:"Ottimo! · Vedi la voce",pt:"Bom trabalho! · Ver registo"},"10 seconds · tonight at 21:00":{es:"10 segundos · hoy a las 21:00",ca:"10 segons · avui a les 21:00",fr:"10 secondes · ce soir à 21h00",de:"10 Sekunden · heute um 21:00",it:"10 secondi · stasera alle 21:00",pt:"10 segundos · hoje às 21:00"},/* ---------------- JOURNAL extras ---------------- */"Bowel mov. today?":{es:"¿Deposiciones hoy?",ca:"Deposicions avui?",fr:"Selles aujourd'hui ?",de:"Stuhlgang heute?",it:"Evacuazioni oggi?",pt:"Evacuações hoje?"},"Steps done today?":{es:"¿Pasos hoy?",ca:"Passos avui?",fr:"Pas aujourd'hui ?",de:"Schritte heute?",it:"Passi oggi?",pt:"Passos hoje?"},"Time with loved ones today?":{es:"¿Tiempo con seres queridos hoy?",ca:"Temps amb éssers estimats avui?",fr:"Temps avec vos proches aujourd'hui ?",de:"Zeit mit Liebsten heute?",it:"Tempo con i cari oggi?",pt:"Tempo com pessoas queridas hoje?"},"Toxic people around today?":{es:"¿Personas tóxicas hoy?",ca:"Persones tòxiques avui?",fr:"Personnes toxiques aujourd'hui ?",de:"Toxische Menschen heute?",it:"Persone tossiche oggi?",pt:"Pessoas tóxicas hoje?"},"Sun protection used?":{es:"¿Has usado protección solar?",ca:"Has fet servir protecció solar?",fr:"Protection solaire utilisée ?",de:"Sonnenschutz benutzt?",it:"Protezione solare usata?",pt:"Usou proteção solar?"},"Flare-ups":{es:"Brotes",ca:"Brots",fr:"Poussées",de:"Schübe",it:"Riacutizzazioni",pt:"Crises"},"Bowel movements":{es:"Deposiciones",ca:"Deposicions",fr:"Selles",de:"Stuhlgang",it:"Evacuazioni",pt:"Evacuações"},"Water intake":{es:"Consumo de agua",ca:"Consum d'aigua",fr:"Hydratation",de:"Wasseraufnahme",it:"Acqua bevuta",pt:"Consumo de água"},"Sleep hours":{es:"Horas de sueño",ca:"Hores de son",fr:"Heures de sommeil",de:"Schlafstunden",it:"Ore di sonno",pt:"Horas de sono"},"Activity level":{es:"Nivel de actividad",ca:"Nivell d'activitat",fr:"Niveau d'activité",de:"Aktivitätsniveau",it:"Livello di attività",pt:"Nível de atividade"},"Steps today":{es:"Pasos hoy",ca:"Passos avui",fr:"Pas aujourd'hui",de:"Schritte heute",it:"Passi oggi",pt:"Passos hoje"},"Time in nature":{es:"Tiempo en la naturaleza",ca:"Temps a la natura",fr:"Temps dans la nature",de:"Zeit in der Natur",it:"Tempo in natura",pt:"Tempo na natureza"},"Time with animals":{es:"Tiempo con animales",ca:"Temps amb animals",fr:"Temps avec les animaux",de:"Zeit mit Tieren",it:"Tempo con gli animali",pt:"Tempo com animais"},"Sun exposure":{es:"Exposición al sol",ca:"Exposició al sol",fr:"Exposition au soleil",de:"Sonneneinstrahlung",it:"Esposizione al sole",pt:"Exposição ao sol"},"Cigarettes today":{es:"Cigarrillos hoy",ca:"Cigarrets avui",fr:"Cigarettes aujourd'hui",de:"Zigaretten heute",it:"Sigarette oggi",pt:"Cigarros hoje"},"Alcohol today":{es:"Alcohol hoy",ca:"Alcohol avui",fr:"Alcool aujourd'hui",de:"Alkohol heute",it:"Alcol oggi",pt:"Álcool hoje"},"Substances used":{es:"Sustancias usadas",ca:"Substàncies usades",fr:"Substances utilisées",de:"Verwendete Substanzen",it:"Sostanze usate",pt:"Substâncias usadas"},"Mindset":{es:"Mentalidad",ca:"Mentalitat",fr:"État d'esprit",de:"Einstellung",it:"Mentalità",pt:"Mentalidade"},"Time with loved ones":{es:"Tiempo con seres queridos",ca:"Temps amb éssers estimats",fr:"Temps avec les proches",de:"Zeit mit Liebsten",it:"Tempo con i cari",pt:"Tempo com pessoas queridas"},"Toxic people around":{es:"Personas tóxicas cerca",ca:"Persones tòxiques a prop",fr:"Personnes toxiques",de:"Toxische Menschen",it:"Persone tossiche",pt:"Pessoas tóxicas"},"Meditation":{es:"Meditación",ca:"Meditació",fr:"Méditation",de:"Meditation",it:"Meditazione",pt:"Meditação"},"Relaxation":{es:"Relajación",ca:"Relaxació",fr:"Détente",de:"Entspannung",it:"Relax",pt:"Relaxamento"},"Music listening":{es:"Escuchar música",ca:"Escoltar música",fr:"Écoute de musique",de:"Musik hören",it:"Ascolto di musica",pt:"Ouvir música"},"Few":{es:"Pocos",ca:"Pocs",fr:"Peu",de:"Wenige",it:"Pochi",pt:"Poucos"},"Rest":{es:"Reposo",ca:"Repòs",fr:"Repos",de:"Ruhe",it:"Riposo",pt:"Repouso"},"Logging for":{es:"Registrando",ca:"Registrant",fr:"Saisie du",de:"Eintrag für",it:"Registrazione del",pt:"A registar"},"saved automatically":{es:"guardado automáticamente",ca:"desat automàticament",fr:"enregistré automatiquement",de:"automatisch gespeichert",it:"salvata automaticamente",pt:"guardado automaticamente"},"Food Journal":{es:"Diario de comidas",ca:"Diari de menjars",fr:"Journal alimentaire",de:"Ernährungstagebuch",it:"Diario alimentare",pt:"Diário alimentar"},"Snap your plate — we read the portion, calories & nutrients, then forget the photo.":{es:"Fotografía tu plato: leemos la ración, calorías y nutrientes, y luego olvidamos la foto.",ca:"Fotografia el teu plat: llegim la ració, calories i nutrients, i després oblidem la foto.",fr:"Photographiez votre assiette : on lit la portion, les calories et les nutriments, puis on oublie la photo.",de:"Fotografiere deinen Teller — wir erfassen Portion, Kalorien & Nährstoffe und vergessen das Foto.",it:"Fotografa il piatto: leggiamo porzione, calorie e nutrienti, poi dimentichiamo la foto.",pt:"Fotografa o teu prato — lemos a porção, as calorias e os nutrientes, e esquecemos a foto."},"Your details":{es:"Tus datos",ca:"Les teves dades",fr:"Vos informations",de:"Deine Angaben",it:"I tuoi dati",pt:"Os teus dados"},"Used to personalise your insights. Your age and your years with the condition can also appear on your profile — only if you turn that on in Privacy & Data.":{es:"Se usa para personalizar tus análisis. Tu edad y tus años con la enfermedad también pueden aparecer en tu perfil, solo si lo enciendes en Privacidad y datos.",ca:"S'usa per personalitzar els teus anàlisis. La teva edat i els teus anys amb la malaltia també poden aparèixer al teu perfil, només si ho encens a Privadesa i dades.",fr:"Sert à personnaliser vos analyses. Votre âge et vos années avec la maladie peuvent aussi apparaître sur votre profil, uniquement si vous l'activez dans Confidentialité et données.",de:"Dient zur Personalisierung deiner Auswertungen. Dein Alter und deine Jahre mit der Erkrankung können auch in deinem Profil erscheinen — nur wenn du das unter Datenschutz & Daten einschaltest.",it:"Serve a personalizzare le tue analisi. La tua età e i tuoi anni con la malattia possono apparire anche nel tuo profilo, solo se lo attivi in Privacy e dati.",pt:"Usado para personalizar as tuas análises. A tua idade e os teus anos com a doença também podem aparecer no teu perfil, só se ativares isso em Privacidade e dados."},"Edit":{es:"Editar",ca:"Edita",fr:"Modifier",de:"Bearbeiten",it:"Modifica",pt:"Editar"},"Weight":{es:"Peso",ca:"Pes",fr:"Poids",de:"Gewicht",it:"Peso",pt:"Peso"},"Height":{es:"Altura",ca:"Alçada",fr:"Taille",de:"Größe",it:"Altezza",pt:"Altura"},"Age":{es:"Edad",ca:"Edat",fr:"Âge",de:"Alter",it:"Età",pt:"Idade"},"With Crohn":{es:"Con Crohn",ca:"Amb Crohn",fr:"Avec Crohn",de:"Mit Crohn",it:"Con Crohn",pt:"Com Crohn"},"Years with Crohn":{es:"Años con Crohn",ca:"Anys amb Crohn",fr:"Années avec Crohn",de:"Jahre mit Crohn",it:"Anni con Crohn",pt:"Anos com Crohn"},"Edit your details":{es:"Edita tus datos",ca:"Edita les teves dades",fr:"Modifier vos informations",de:"Deine Angaben bearbeiten",it:"Modifica i tuoi dati",pt:"Editar os teus dados"},"Keep these up to date for better insights.":{es:"Mantenlos actualizados para mejores análisis.",ca:"Mantén-los actualitzats per a millors anàlisis.",fr:"Gardez-les à jour pour de meilleures analyses.",de:"Halte sie aktuell für bessere Auswertungen.",it:"Tienili aggiornati per analisi migliori.",pt:"Mantém-nos atualizados para análises melhores."},"Save details":{es:"Guardar datos",ca:"Desa les dades",fr:"Enregistrer",de:"Angaben speichern",it:"Salva dati",pt:"Guardar dados"},"Food calendar":{es:"Calendario de comidas",ca:"Calendari de menjars",fr:"Calendrier alimentaire",de:"Ernährungskalender",it:"Calendario alimentare",pt:"Calendário alimentar"},"Take a photo":{es:"Hacer una foto",ca:"Fes una foto",fr:"Prendre une photo",de:"Foto aufnehmen",it:"Scatta una foto",pt:"Tirar uma foto"},"Food calendar track":{es:"Seguimiento por calendario",ca:"Seguiment per calendari",fr:"Suivi par calendrier",de:"Kalender-Verlauf",it:"Monitoraggio a calendario",pt:"Acompanhar por calendário"},"point camera at your plate":{es:"apunta la cámara a tu plato",ca:"apunta la càmera al teu plat",fr:"pointez la caméra sur votre assiette",de:"Kamera auf deinen Teller richten",it:"punta la fotocamera sul piatto",pt:"aponte a câmera para o prato"},"Best results: good light, plate filling most of the frame.":{es:"Mejores resultados: buena luz y el plato llenando casi todo el encuadre.",ca:"Millors resultats: bona llum i el plat omplint gairebé tot l'enquadrament.",fr:"Meilleurs résultats : bonne lumière, assiette remplissant le cadre.",de:"Beste Ergebnisse: gutes Licht, Teller füllt den Rahmen.",it:"Risultati migliori: buona luce e piatto che riempie l'inquadratura.",pt:"Melhores resultados: boa luz e o prato a preencher o enquadramento."},"Reading your plate…":{es:"Leyendo tu plato…",ca:"Llegint el teu plat…",fr:"Lecture de votre assiette…",de:"Teller wird gelesen…",it:"Lettura del piatto…",pt:"A ler o teu prato…"},"Estimating portion, calories & nutrients":{es:"Estimando ración, calorías y nutrientes",ca:"Estimant ració, calories i nutrients",fr:"Estimation portion, calories & nutriments",de:"Portion, Kalorien & Nährstoffe werden geschätzt",it:"Stima di porzione, calorie e nutrienti",pt:"A estimar a porção, as calorias e os nutrientes"},"Scan another":{es:"Escanear otro",ca:"Escaneja un altre",fr:"Scanner un autre",de:"Weiteren scannen",it:"Scansiona un altro",pt:"Escanear outro"},"Save summary":{es:"Guardar resumen",ca:"Desa el resum",fr:"Enregistrer le résumé",de:"Zusammenfassung speichern",it:"Salva riepilogo",pt:"Guardar resumo"},"Estimates only — not medical or dietary advice.":{es:"Solo estimaciones, no es consejo médico ni dietético.",ca:"Només estimacions, no és consell mèdic ni dietètic.",fr:"Estimations seulement — pas un avis médical ou diététique.",de:"Nur Schätzungen — keine medizinische oder Ernährungsberatung.",it:"Solo stime — non è un consiglio medico o dietetico.",pt:"Apenas estimativas — não é conselho médico ou dietético."},"Quantity on the plate:":{es:"Cantidad en el plato:",ca:"Quantitat al plat:",fr:"Quantité dans l'assiette :",de:"Menge auf dem Teller:",it:"Quantità nel piatto:",pt:"Quantidade no prato:"},"kcal · estimated":{es:"kcal · estimadas",ca:"kcal · estimades",fr:"kcal · estimées",de:"kcal · geschätzt",it:"kcal · stimate",pt:"kcal · estimadas"},"Vitamins":{es:"Vitaminas",ca:"Vitamines",fr:"Vitamines",de:"Vitamine",it:"Vitamine",pt:"Vitaminas"},"Minerals":{es:"Minerales",ca:"Minerals",fr:"Minéraux",de:"Mineralstoffe",it:"Minerali",pt:"Minerais"},"No meals logged this day":{es:"No hay comidas registradas este día",ca:"No hi ha menjars registrats aquest dia",fr:"Aucun repas enregistré ce jour",de:"An diesem Tag keine Mahlzeiten erfasst",it:"Nessun pasto registrato in questo giorno",pt:"Nenhuma refeição registada neste dia"},"Snap a plate to start tracking.":{es:"Fotografía un plato para empezar.",ca:"Fotografia un plat per començar.",fr:"Photographiez une assiette pour commencer.",de:"Fotografiere einen Teller, um zu starten.",it:"Fotografa un piatto per iniziare.",pt:"Fotografa um prato para começar."},"What you logged that day.":{es:"Lo que registraste ese día.",ca:"El que vas registrar aquell dia.",fr:"Ce que vous avez enregistré ce jour-là.",de:"Was du an dem Tag erfasst hast.",it:"Ciò che hai registrato quel giorno.",pt:"O que registaste nesse dia."},"Tap a highlighted day to see your meals.":{es:"Toca un día resaltado para ver tus comidas.",ca:"Toca un dia ressaltat per veure els teus menjars.",fr:"Touchez un jour mis en évidence pour voir vos repas.",de:"Tippe auf einen markierten Tag, um deine Mahlzeiten zu sehen.",it:"Tocca un giorno evidenziato per vedere i pasti.",pt:"Toca num dia destacado para veres as tuas refeições."},"Snap your plate — we read it, then forget the photo.":{es:"Fotografía tu plato: lo leemos y luego olvidamos la foto.",ca:"Fotografia el teu plat: el llegim i després oblidem la foto.",fr:"Photographiez votre assiette : on la lit, puis on oublie la photo.",de:"Fotografiere deinen Teller — wir lesen ihn und vergessen das Foto.",it:"Fotografa il piatto: lo leggiamo e poi dimentichiamo la foto.",pt:"Fotografa o teu prato — lemos e esquecemos a foto."},/* ---------------- SETTINGS / misc ---------------- */"About Us":{es:"Sobre nosotros",ca:"Sobre nosaltres",fr:"À propos",de:"Über uns",it:"Chi siamo",pt:"Sobre nós"},"{n} languages":{es:"{n} idiomas",ca:"{n} idiomes",fr:"{n} langues",de:"{n} Sprachen",it:"{n} lingue",pt:"{n} idiomas"},/* ---------------- DR. CF ---------------- */"New conversation":{es:"Nueva conversación",ca:"Nova conversa",fr:"Nouvelle conversation",de:"Neue Unterhaltung",it:"Nuova conversazione",pt:"Nova conversa"},"New":{es:"Nueva",ca:"Nova",fr:"Nouvelle",de:"Neu",it:"Nuova",pt:"Nova"},"Previous conversations":{es:"Conversaciones anteriores",ca:"Converses anteriors",fr:"Conversations précédentes",de:"Frühere Unterhaltungen",it:"Conversazioni precedenti",pt:"Conversas anteriores"},"No conversations yet":{es:"Aún no hay conversaciones",ca:"Encara no hi ha converses",fr:"Pas encore de conversations",de:"Noch keine Unterhaltungen",it:"Ancora nessuna conversazione",pt:"Ainda sem conversas"},'Tap "New conversation" to start.':{es:'Toca "Nueva conversación" para empezar.',ca:'Toca "Nova conversa" per començar.',fr:'Touchez « Nouvelle conversation » pour commencer.',de:'Tippe auf „Neue Unterhaltung", um zu starten.',it:'Tocca "Nuova conversazione" per iniziare.',pt:'Toca em "Nova conversa" para começar.'},"{n} saved conversation":{es:"{n} conversación guardada",ca:"{n} conversa desada",fr:"{n} conversation enregistrée",de:"{n} gespeicherte Unterhaltung",it:"{n} conversazione salvata",pt:"{n} conversa guardada"},"{n} saved conversations":{es:"{n} conversaciones guardadas",ca:"{n} converses desades",fr:"{n} conversations enregistrées",de:"{n} gespeicherte Unterhaltungen",it:"{n} conversazioni salvate",pt:"{n} conversas guardadas"},"analysing your data…":{es:"analizando tus datos…",ca:"analitzant les teves dades…",fr:"analyse de vos données…",de:"deine Daten werden analysiert…",it:"analisi dei tuoi dati…",pt:"a analisar os teus dados…"},"How has my health been this week?":{es:"¿Cómo ha estado mi salud esta semana?",ca:"Com ha estat la meva salut aquesta setmana?",fr:"Comment va ma santé cette semaine ?",de:"Wie war meine Gesundheit diese Woche?",it:"Com'è stata la mia salute questa settimana?",pt:"Como esteve minha saúde esta semana?"},"Any patterns between my lifestyle and flares?":{es:"¿Hay patrones entre mi estilo de vida y los brotes?",ca:"Hi ha patrons entre el meu estil de vida i els brots?",fr:"Y a-t-il des liens entre mon mode de vie et mes poussées ?",de:"Gibt es Muster zwischen meinem Lebensstil und Schüben?",it:"Ci sono schemi tra il mio stile di vita e le riacutizzazioni?",pt:"Há padrões entre meu estilo de vida e as crises?"},"Tell me about my medications":{es:"Háblame de mis medicamentos",ca:"Parla'm dels meus medicaments",fr:"Parle-moi de mes médicaments",de:"Erzähl mir von meinen Medikamenten",it:"Parlami dei miei farmaci",pt:"Fala-me dos meus medicamentos"},/* ---------------- EDIT PROFILE ---------------- */"Change photo":{es:"Cambiar foto",ca:"Canvia la foto",fr:"Changer la photo",de:"Foto ändern",it:"Cambia foto",pt:"Mudar foto"},"Upload a photo":{es:"Subir una foto",ca:"Puja una foto",fr:"Importer une photo",de:"Foto hochladen",it:"Carica una foto",pt:"Enviar uma foto"},"Or pick a colour":{es:"O elige un color",ca:"O tria un color",fr:"Ou choisissez une couleur",de:"Oder eine Farbe wählen",it:"Oppure scegli un colore",pt:"Ou escolha uma cor"},"Remove photo":{es:"Quitar foto",ca:"Treu la foto",fr:"Retirer la photo",de:"Foto entfernen",it:"Rimuovi foto",pt:"Remover foto"},"Display name":{es:"Nombre visible",ca:"Nom visible",fr:"Nom affiché",de:"Anzeigename",it:"Nome visualizzato",pt:"Nome de exibição"},"Status":{es:"Estado",ca:"Estat",fr:"Statut",de:"Status",it:"Stato",pt:"Status"},"A short line about you":{es:"Una frase corta sobre ti",ca:"Una frase curta sobre tu",fr:"Une courte phrase sur vous",de:"Eine kurze Zeile über dich",it:"Una breve frase su di te",pt:"Uma frase curta sobre ti"},"e.g. Crohn's warrior since 2012 🌿":{es:"p. ej. Guerrero del Crohn desde 2012 🌿",ca:"p. ex. Guerrer del Crohn des del 2012 🌿",fr:"ex. Combattant de Crohn depuis 2012 🌿",de:"z. B. Crohn-Kämpfer seit 2012 🌿",it:"es. Guerriero del Crohn dal 2012 🌿",pt:"ex. Guerreiro do Crohn desde 2012 🌿"}};/* Build reverse index English text → dict key (after i18n/i18n2/i18n3). */const CF_EN2KEY={};(function buildEn2Key(){try{const en=window.CF_DICT&&CF_DICT.en||{};Object.keys(en).forEach(k=>{const v=en[k];if(typeof v==='string'&&v.length&&CF_EN2KEY[v]===undefined)CF_EN2KEY[v]=k;});}catch(e){}})();/* main helper — translate an English UI string for the active language */function tr(en){if(en==null)return en;const lang=window.I18n&&I18n.lang||'en';if(lang==='en')return en;const m=CF_UI_MAP[en];if(m&&m[lang])return m[lang];const key=CF_EN2KEY[en];if(key)return I18n.t(key);return en;}/* 26 Dec 2026 — ONE ENGLISH WORD, TWO MEANINGS. «Heavy» is a bleeding and also a day; «Rest» is a
   level of activity and also a phase of the breathing. The plain key says what the JOURNAL asks;
   the other place calls trc(word, context) and reads the key «word (context)» (i18ncontext.jsx),
   falling back to tr(word). English prints the word itself. What is stored never changes. */function trc(en,ctx){const lang=window.I18n&&I18n.lang||'en';if(en==null||lang==='en')return en;const m=CF_UI_MAP[en+' ('+ctx+')'];return m&&m[lang]||tr(en);}/* 26 Dec 2026 — AN ANSWER IN THE WORDS OF ITS QUESTION. «None» is «Nada» after «¿Alcohol?», «Ninguna»
   after «¿Tos?» and «Gar nicht» after the television; «Low» of alcohol is «Poco», not «Bajo». The question
   passes its FIELD: txq('None', 'bhCough') reads «None (bhCough)» (i18ncontext.jsx) and, where nobody wrote
   one, gives the usual word. English prints the word itself and what is stored never changes. */function txq(en,field,usual){const lang=window.I18n&&I18n.lang||'en';const m=en!=null&&field&&lang!=='en'?CF_UI_MAP[en+' ('+field+')']:null;return m&&m[lang]||(usual!==undefined?usual:tx(en));}/* template helper — tr() then substitute {placeholders}
   CICLO 1.0.7b §5.1 — A NUMBER THAT AGREES. Where a language changes the
   noun with the number (Arabic: «قبل دقيقة» · «قبل دقيقتين» · «قبل 5 دقائق» ·
   «قبل 11 دقيقة»), window.CF_UI_PLURAL[en][lang] holds one sentence per
   CLDR category (zero · one · two · few · many · other) and the category is
   asked of Intl.PluralRules with the value of {n} — never worked out by
   hand. No table for that key and language (every other case) → exactly
   what trf always did. The tables live in i18nplural.jsx. */function cfPluralCat(lang,n){try{return new Intl.PluralRules(lang).select(n);}catch(e){}if(lang!=='ar')return'other';const m=Math.abs(n)%100;/* CLDR Arabic, for a phone without Intl.PluralRules */return n===0?'zero':n===1?'one':n===2?'two':m>=3&&m<=10?'few':m>=11&&m<=99?'many':'other';}function cfPluralOf(en,vars){try{const lang=window.I18n&&I18n.lang||'en';const row=window.CF_UI_PLURAL&&CF_UI_PLURAL[en]&&CF_UI_PLURAL[en][lang];if(!row||!vars||vars.n==null||vars.n==='')return null;const n=Number(vars.n);if(!Number.isFinite(n))return null;const s=row[cfPluralCat(lang,n)];return typeof s==='string'?s:typeof row.other==='string'?row.other:null;}catch(e){return null;}}function trf(en,vars){const pl=cfPluralOf(en,vars);let s=pl!=null?pl:tr(en);if(vars)Object.keys(vars).forEach(k=>{s=s.split('{'+k+'}').join(vars[k]);});return s;}Object.assign(window,{CF_UI_MAP,CF_EN2KEY,tr,trc,txq,trf,cfPluralCat});
})();
}catch(e){cfFallo(e)}
