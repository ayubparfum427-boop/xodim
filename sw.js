const C='davomat-v13';
self.addEventListener('install',e=>{self.skipWaiting();e.waitUntil(caches.open(C).then(c=>c.addAll(['/','/manifest.json','/icon-192.png'])))});
self.addEventListener('activate',e=>e.waitUntil(caches.keys().then(ks=>Promise.all(ks.filter(k=>k!==C).map(k=>caches.delete(k)))).then(()=>self.clients.claim())));
self.addEventListener('fetch',e=>{const u=new URL(e.request.url);if(e.request.method!=='GET')return;
const same=u.origin===location.origin, cdn=/fonts\.(googleapis|gstatic)\.com|cdn\.jsdelivr\.net/.test(u.host);if(!same&&!cdn)return;
// Sahifaning o'zi: doim eng yangi versiya (internet sekin bo'lsa 3 soniyadan keyin keshdagisi)
if(e.request.mode==='navigate'){e.respondWith(caches.open(C).then(async c=>{const net=fetch(e.request,{cache:'no-store'}).then(r=>{if(r&&r.ok)c.put('/',r.clone());return r});const hit=await c.match('/');if(!hit)return net.catch(()=>Response.error());return Promise.race([net,new Promise(r=>setTimeout(()=>r(hit),3000))]).catch(()=>hit)}));return}
// Boshqa fayllar: tez ochilish uchun keshdan, fonda yangilanadi
e.respondWith(caches.open(C).then(async c=>{const hit=await c.match(e.request,{ignoreSearch:same});const net=fetch(e.request).then(r=>{if(r&&(r.ok||r.type==='opaque'))c.put(e.request,r.clone());return r}).catch(()=>hit||caches.match('/'));if(hit){e.waitUntil(net);return hit}return net}))});
