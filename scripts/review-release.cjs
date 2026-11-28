// Cross-engine release gate: actual application smoke + generated SW update faults.
const fs=require('node:fs'),http=require('node:http'),path=require('node:path'),crypto=require('node:crypto'),assert=require('node:assert/strict');
const {serviceWorker}=require('./sw.cjs');
const browserName=process.env.BROWSER||'chromium';
const engine=require('playwright')[browserName];
const root=path.resolve(__dirname,'../dist');
const hash=value=>crypto.createHash('sha256').update(value).digest('hex');
function release(id){
  const asset='scan-'+id+'.js';
  const files={'index.html':'<!doctype html><title>'+id+'</title><body>'+id+'</body>',[asset]:'// '+id};
  return {asset,files,sw:serviceWorker(id,Object.fromEntries(Object.entries(files).map(([p,v])=>[p,hash(v)])))};
}
async function main(){
  const a=release('aaaaaaaaaaaaaaaa'),b=release('bbbbbbbbbbbbbbbb'),c=release('cccccccccccccccc');
  let current=a,broken=false,networkDown=false;
  const server=http.createServer((req,res)=>{
    if(networkDown){req.socket.destroy();return}
    const name=new URL(req.url,'http://localhost').pathname;
    const contentType=name.endsWith('.js')?'application/javascript':name.endsWith('.png')?'image/png':name.endsWith('.webmanifest')?'application/manifest+json':'text/html; charset=utf-8';
    res.setHeader('Content-Type',contentType);res.setHeader('Cache-Control','no-store');
    if(name.startsWith('/fixture/')){
      const key=name.slice(9)||'index.html';
      if(key==='sw.js')return res.end(current.sw);
      if(Object.hasOwn(current.files,key))return res.end(broken&&key===current.asset?'corrupted release':current.files[key]);
      res.writeHead(404);return res.end();
    }
    try{res.end(fs.readFileSync(path.join(root,name==='/'?'index.html':name.slice(1))))}catch{res.writeHead(404);res.end()}
  });
  await new Promise(r=>server.listen(0,'127.0.0.1',r));
  const base='http://127.0.0.1:'+server.address().port;
  let browser;
  try{
    browser=await engine.launch({headless:true,...(process.env.CHROME_PATH&&browserName==='chromium'?{executablePath:process.env.CHROME_PATH}:{})});
    const ctx=await browser.newContext({viewport:{width:390,height:844}}),page=await ctx.newPage(),errors=[];
    page.on('pageerror',e=>errors.push(e.message));
    await page.goto(base+'/sender.html');await page.locator('#text').fill('cross engine release');
    await page.locator('#start').click();await page.locator('#qr').waitFor({state:'visible'});
    assert.equal(await page.locator('body').getAttribute('data-phase'),'playing');
    await page.locator('#pause').click();assert.equal(await page.locator('body').getAttribute('data-phase'),'paused');
    await page.goto(base+'/');
    await page.waitForFunction(()=>document.querySelector('#resume-state').textContent.includes('已就绪'));
    await page.waitForFunction(()=>navigator.serviceWorker.controller);
    // Playwright WebKit's offline emulation can reject a top-level navigation
    // before the service worker handles it; cut the test HTTP server instead.
    networkDown=true;await page.reload();
    await page.waitForFunction(()=>document.querySelector('#resume-state').textContent.includes('已就绪'));
    assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1));
    networkDown=false;await page.goto(base+'/fixture/');
    await page.evaluate(async()=>{await navigator.serviceWorker.register('./sw.js',{updateViaCache:'none'});await navigator.serviceWorker.ready});
    await page.waitForFunction(()=>navigator.serviceWorker.controller?.scriptURL.includes('/fixture/'));
    assert.equal(await page.title(),'aaaaaaaaaaaaaaaa');
    // Broken v2 must fail installation and must not displace the old worker.
    current=b;broken=true;
    const failed=await page.evaluate(async()=>{
      const r=await navigator.serviceWorker.getRegistration();
      const changed=new Promise(resolve=>{
        r.addEventListener('updatefound',()=>{
          const w=r.installing;w.addEventListener('statechange',()=>{if(['redundant','installed'].includes(w.state))resolve(w.state)});
        },{once:true});
      });
      await r.update();return changed;
    });
    assert.equal(failed,'redundant');
    await page.reload();assert.equal(await page.title(),'aaaaaaaaaaaaaaaa');
    // Correct v3 waits for explicit activation. Old release stays intact.
    current=c;broken=false;
    await page.evaluate(async()=>{const r=await navigator.serviceWorker.getRegistration();await r.update()});
    await page.waitForFunction(async()=>!!(await navigator.serviceWorker.getRegistration()).waiting);
    await page.reload();assert.equal(await page.title(),'aaaaaaaaaaaaaaaa');
    await page.evaluate(async()=>{
      const reg=await navigator.serviceWorker.getRegistration(),changed=new Promise(resolve=>navigator.serviceWorker.addEventListener('controllerchange',resolve,{once:true}));
      reg.waiting.postMessage({type:'ACTIVATE_RELEASE'});await changed;
    });
    networkDown=true;await page.reload();assert.equal(await page.title(),'cccccccccccccccc');
    const old=await page.evaluate(async asset=>(await fetch('./'+asset)).text(),a.asset);
    assert.equal(old,'// aaaaaaaaaaaaaaaa');
    assert.deepEqual(errors,[]);
    console.log('PASS '+browserName+' application smoke, offline recovery, reject corrupted release, explicit activation, old version asset retention');
  }finally{if(browser)await browser.close();server.close()}
}
main().catch(e=>{console.error(e);process.exitCode=1});
