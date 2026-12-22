(function(){/* ===================================================================
   PUBLIC MINI-PROFILE — what THIS module publishes about a user.
   Firestore doc (server-enforced): users/{uid}/public/profile. This
   module writes EXACTLY { name(≤80), avatar(≤512), lang(≤8), updatedAt }
   and NOTHING else: cfPubSanitize is its hard whitelist and stays that
   way, so nothing clinical (a diagnosis, the journal, medications,
   symptoms) can ever be published from here.

   IDS-2 (31 Aug 2026) — THE SAME DOC ALSO CARRIES FOUR MORE FIELDS, AND
   THEY ARE NOT OURS: country · age · crohnYears · bio are written by
   another module, webapp/vendor/cf-profile-share.js (outside this tree),
   under its own permission — the «Show my details on my profile» switch
   in Settings › Privacy & Data, born OFF — and the security rules accept
   those four since 31 Aug 2026, by the founder's express decision. This
   header used to say the rules take EXACTLY our four and that the care
   country therefore «can never be published»: that is no longer true.
   Nobody may «restore» this whitelist into the server rules believing it
   closes a leak — that would break IDS-2. What this module must keep
   doing is writing only its own four.

   Why the two modules do not wipe each other: CFStore.set without
   {overwrite:true} MERGES, and cfPublicProfileSync calls it without that
   option. Adding {overwrite:true} here would delete the other module's
   four fields on the next sync — whoever touches that call has to know.

   Design build: window.CFStore isn't wired yet, so the doc is mirrored
   into a GLOBAL localStorage map (cf_public_profiles_v1) that plays the
   role of the Firestore collection — community authors are rendered
   ONLY from it. When CFStore exists, the same sanitized doc is written
   via CFStore.set('users/'+uid+'/public/profile', doc).

   Avatar field (≤512 chars) is a URL or reference, never image bytes:
     https://…        — hosted avatar URL (native: Storage download URL)
     cfavatar:<uid>   — design-build reference into cf_public_avatars_v1
                        (simulates the Storage upload; image only)
     color:<hex>      — chosen colour avatar (rendered with initials)
     default          — default procedural portrait
   =================================================================== */const CF_PUB_MIRROR_KEY='cf_public_profiles_v1';/* global: simulated users/{uid}/public/profile collection */const CF_PUB_AVATARS_KEY='cf_public_avatars_v1';/* global: simulated avatar Storage bucket (image only) */function cfPubLoad(key){try{const r=JSON.parse(localStorage.getItem(key));if(r&&typeof r==='object'&&!Array.isArray(r))return r;}catch(e){}return{};}/* HARD whitelist — the only fields that may leave the device. Returns null
   when there is nothing public to show. */function cfPubSanitize(d){if(!d||typeof d!=='object')return null;const out={};if(typeof d.name==='string'&&d.name.trim())out.name=d.name.trim().slice(0,80);if(typeof d.avatar==='string'&&d.avatar)out.avatar=String(d.avatar).slice(0,512);if(typeof d.lang==='string'&&d.lang)out.lang=String(d.lang).slice(0,8);if(d.updatedAt!=null)out.updatedAt=d.updatedAt;return out.name||out.avatar?out:null;}/* Firebase uid when live (same pattern as reports.jsx), namespace uid in the design build */function cfPubFirebaseUid(){try{if(window.CFStore&&CFStore.uid){const u=CFStore.uid();if(u)return u;}}catch(e){}try{if(window.firebase&&firebase.auth){const u=firebase.auth().currentUser;if(u&&u.uid)return u.uid;}}catch(e){}try{return window.CFNS&&CFNS.uid()||null;}catch(e){return null;}}/* ≤512-char avatar reference for the contract's `avatar` field */function cfPubAvatarRef(prof,uid){const photo=prof&&prof.avatarPhoto;if(photo){if(/^https?:/i.test(photo)&&photo.length<=512)return photo;/* dataURL photo: too big for the field — park the image in the simulated
       Storage bucket and reference it (native build: upload → download URL) */try{const store=cfPubLoad(CF_PUB_AVATARS_KEY);if(store[uid]!==photo){store[uid]=photo;localStorage.setItem(CF_PUB_AVATARS_KEY,JSON.stringify(store));}}catch(e){}return('cfavatar:'+uid).slice(0,512);}if(prof&&prof.avatarColor)return('color:'+prof.avatarColor).slice(0,512);return'default';}/* Publish/refresh MY mini-profile whenever I have a visible name and/or avatar.
   Idempotent: skips the write when nothing changed. */function cfPublicProfileSync(){try{const uid=window.CFNS&&CFNS.uid()||null;if(!uid||uid==='anon')return;const prof=window.CFProfile&&CFProfile.get()||{};const name=(prof.name||'').trim();if(!name&&!prof.avatarPhoto&&!prof.avatarColor)return;/* nothing public yet */const doc=cfPubSanitize({name:name||undefined,avatar:cfPubAvatarRef(prof,uid),lang:window.I18n&&I18n.lang||undefined,updatedAt:Date.now()});if(!doc)return;const mirror=cfPubLoad(CF_PUB_MIRROR_KEY);const prev=mirror[uid];if(prev&&prev.name===doc.name&&prev.avatar===doc.avatar&&prev.lang===doc.lang)return;mirror[uid]=doc;try{localStorage.setItem(CF_PUB_MIRROR_KEY,JSON.stringify(mirror));}catch(e){}/* live backend: EXACTLY the contract fields — anything else is rejected */try{if(window.CFStore&&typeof CFStore.set==='function'){const fu=cfPubFirebaseUid();if(fu&&fu!=='anon')CFStore.set('users/'+fu+'/public/profile',doc);}}catch(e){}}catch(e){}}/* One-time-per-load seed: accounts that existed before this module (or that
   last ran on an older build) get their mirror entry created from their own
   stored profile — simulating that their device already synced. Fills MISSING
   entries only; each account's own session keeps its entry fresh. */function cfPubBootstrap(){try{const mirror=cfPubLoad(CF_PUB_MIRROR_KEY);let dirty=false;const suffix=':cf_profile_v1';for(let i=0;i<localStorage.length;i++){const k=localStorage.key(i);if(!k||k.indexOf('cfns:')!==0)continue;if(k.lastIndexOf(suffix)!==k.length-suffix.length)continue;const uid=k.slice(5,k.length-suffix.length);if(mirror[uid])continue;let prof=null;try{prof=JSON.parse(localStorage.getItem(k));}catch(e){}/* cfns: keys pass the shim untouched */if(!prof||typeof prof!=='object')continue;const name=(prof.name||'').trim();if(!name&&!prof.avatarPhoto&&!prof.avatarColor)continue;const doc=cfPubSanitize({name:name||undefined,avatar:cfPubAvatarRef(prof,uid),updatedAt:Date.now()});if(doc){mirror[uid]=doc;dirty=true;}}if(dirty)localStorage.setItem(CF_PUB_MIRROR_KEY,JSON.stringify(mirror));}catch(e){}}/* ---- readers: the ONLY way the app learns about OTHER users ---------- */function cfPublicProfileFor(uid){if(!uid||uid==='anon')return null;try{return cfPubSanitize(cfPubLoad(CF_PUB_MIRROR_KEY)[uid])||null;}catch(e){return null;}}function cfPublicNameFor(uid,fallback){const p=uid?cfPublicProfileFor(uid):null;if(p&&p.name)return p.name;if(fallback)return fallback;return window.tr?tr('Community member'):'Community member';}/* Resolve the avatar reference into something renderable:
   {photo:url} | {color, initials} | null (→ default portrait) */function cfPublicAvatarInfo(uid){const p=uid?cfPublicProfileFor(uid):null;if(!p||!p.avatar||p.avatar==='default')return null;const a=p.avatar;if(/^https?:/i.test(a))return{photo:a};if(a.indexOf('cfavatar:')===0){const ph=cfPubLoad(CF_PUB_AVATARS_KEY)[a.slice(9)];return ph?{photo:ph}:null;}if(a.indexOf('color:')===0)return{color:a.slice(6),initials:window.cfInitialsFor?cfInitialsFor(p.name||'?'):'?'};return null;}/* display name for a shared post/comment: author's live public name, else the
   snapshot stored on the item, else the generic fallback */function cfCommAuthorName(item){if(!item)return window.tr?tr('Community member'):'Community member';return cfPublicNameFor(item.author,item.name);}/* display name for a chat row/header ({uid?, seed?, name}) */function cfChatDisplayName(c){if(!c)return'';const uid=c.uid||(typeof c.seed==='string'&&/^(pat|doc):/.test(c.seed)?c.seed:null);return cfPublicNameFor(uid,c.name);}cfPubBootstrap();cfPublicProfileSync();try{if(window.CFProfile&&CFProfile.subscribe)CFProfile.subscribe(cfPublicProfileSync);}catch(e){}Object.assign(window,{cfPublicProfileSync,cfPublicProfileFor,cfPublicNameFor,cfPublicAvatarInfo,cfCommAuthorName,cfChatDisplayName,cfPubSanitize});
})();