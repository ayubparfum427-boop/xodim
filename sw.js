const C='davomat-v11';
self.addEventListener('install',e=>{self.skipWaiting();e.waitUntil(caches.open(C).then(c=>c.addAll(['/','/manifest.json','/icon-192.png'])))});
self.addEventListener('activate',e=>e.waitUntil(caches.keys().then(ks=>Promise.all(ks.filter(k=>k!==C).map(k=>caches.delete(k)))).then(()=>self.clients.claim())));
// Tez ochilish: avval keshdan ko'rsatadi, fonda yangisini yuklab oladi
self.addEventListener('fetch',e=>{const u=new URL(e.request.url);if(e.request.method!=='GET')return;
const same=u.origin===location.origin, cdn=/fonts\.(googleapis|gstatic)\.com|cdn\.jsdelivr\.net/.test(u.host);if(!same&&!cdn)return;
e.respondWith(caches.open(C).then(async c=>{const hit=await c.match(e.request,{ignoreSearch:same});const net=fetch(e.request).then(r=>{if(r&&(r.ok||r.type==='opaque'))c.put(e.request,r.clone());return r}).catch(()=>hit||caches.match('/'));if(hit){e.waitUntil(net);return hit}return net}))});
