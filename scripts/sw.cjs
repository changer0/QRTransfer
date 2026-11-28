function serviceWorker(version,files){
  return `const PREFIX='qrt-v2:'+self.registration.scope+':',NAME=PREFIX+'${version}',FILES=${JSON.stringify(files)};
const absolute=p=>new URL(p,self.registration.scope).href;
const hex=b=>Array.from(new Uint8Array(b),n=>n.toString(16).padStart(2,'0')).join('');
self.addEventListener('install',e=>e.waitUntil((async()=>{
  const cache=await caches.open(NAME);
  try{
    for(const [path,expected] of Object.entries(FILES)){
      const url=absolute(path),response=await fetch(url,{cache:'reload'});
      if(!response.ok||hex(await crypto.subtle.digest('SHA-256',await response.clone().arrayBuffer()))!==expected)throw Error('inconsistent release: '+path);
      await cache.put(url,response);
    }
  }catch(error){await caches.delete(NAME);throw error}
})()));
self.addEventListener('message',e=>{if(e.data?.type==='ACTIVATE_RELEASE')e.waitUntil(self.skipWaiting())});
self.addEventListener('activate',e=>e.waitUntil(self.clients.claim()));
// Keep prior release caches: an existing page may still request its old worker.
// Prune on a later explicit maintenance action, not during active transfers.
self.addEventListener('fetch',e=>{
  const url=new URL(e.request.url),base=new URL(self.registration.scope);
  if(e.request.method!=='GET'||url.origin!==base.origin||!url.pathname.startsWith(base.pathname))return;
  const path=url.pathname.slice(base.pathname.length);
  const canonical=path===''?'index.html':path;
  if(Object.hasOwn(FILES,canonical)){
    e.respondWith(caches.open(NAME).then(c=>c.match(absolute(canonical))).then(r=>r||fetch(e.request)));return;
  }
  if(/^(app|scan)-[a-f0-9]+\\.js$/.test(path)){
    e.respondWith((async()=>{
      for(const name of await caches.keys()){
        if(!name.startsWith(PREFIX)&&!/^qrt-[a-f0-9]{16}$/.test(name))continue;
        const r=await(await caches.open(name)).match(absolute(path));if(r)return r;
      }
      return fetch(e.request);
    })());
  }
});
`;
}
module.exports={serviceWorker};
