const test=require('node:test');
const assert=require('node:assert/strict');
const {randomBytes}=require('node:crypto');
const {createSender,SegmentReceiver,BLOCK_BYTES}=require('../src/segmented.cjs');
const {exportVerified}=require('../src/export.cjs');
const {TransferState}=require('../src/state.cjs');
const {UR,UREncoder}=require('@ngraveio/bc-ur');
test('未完整元信息不锁定会话，扫描新文件可完成',async()=>{
  const a=await createSender(new Blob(['a']),'中文'.repeat(90)+'.bin');
  const b=await createSender(new Blob(['b']),'b.bin');
  const r=new SegmentReceiver();
  assert.equal(r.receive(await a.next()),'manifest');assert.equal(r.session,null);assert.equal(r.candidate,a.session);
  r.receive(await b.next());assert.equal(r.session,b.session);assert.equal(r.receive(await b.next()),'complete');
  assert.equal(Buffer.concat(r.result.parts).toString(),'b');
});
test('独立分块摘要拒绝错误内容，保留其他完整分块并局部补传',async()=>{
  const data=Buffer.concat([Buffer.alloc(BLOCK_BYTES,9),Buffer.from('good')]);
  const s=await createSender(new Blob([data]),'a','file',()=>{},{integrity:true,fragment:850,compress:true});
  const r=new SegmentReceiver();
  for(let i=0;i<50;i++){
    const f=await s.next();
    if(f.startsWith('QRT2HASH:')&&f.split(':')[2]==='2'){r.receive(f);break}
    r.receive(f);
  }
  assert.equal(r.completedBlocks,1);
  const invalid=new UREncoder(UR.fromBuffer(Buffer.from([0,98,97,100,33])),850,0);
  assert.equal(r.receive(('QRT2:'+s.session+':2:'+invalid.nextPart()).toUpperCase()),'damaged');
  assert.equal(r.blockStatus(2).state,'damaged');assert.equal(r.completedBlocks,1);assert.equal(r.error,null);
  const plan=r.repairPlan();assert.match(plan.code,/:2\/\*$/);
  const repair=await s.createRepair(plan.code);
  for(let i=0;i<repair.count;i++)r.receive(repair.next());
  assert.deepEqual(Buffer.concat(r.result.parts),data);
});
test('大文件分块释放内存，磁盘读取时发现损坏，只修复对应块',async()=>{
  const bytes=randomBytes(BLOCK_BYTES*10+13);
  const s=await createSender(new Blob([bytes]),'disk.bin','file',()=>{},{integrity:true,fragment:1450,compress:true});
  const r=new SegmentReceiver({external:true}),saved=new Map();
  const commit=()=>{
    for(const [i,b] of r.parts)if(b){saved.set(i,{data:new Uint8Array(b)});r.releaseBlock(i,b)}
  };
  for(let i=0;i<2000&&!r.ready;i++){r.receive(await s.next());commit()}
  assert.ok(r.ready);assert.equal(r.parts.size,11);assert.ok([...r.parts.values()].every(v=>v===null));
  saved.get(3).data[0]^=255;
  const store={readBlock:async i=>saved.get(i),discardBlock:async i=>saved.delete(i)};
  const invalid=await exportVerified(r,store,{storage:{}});assert.deepEqual(invalid.bad,[3]);assert.equal(r.completedBlocks,10);
  const repair=await s.createRepair(r.repairPlan().code);
  for(let i=0;i<repair.count;i++){r.receive(repair.next());commit()}
  assert.ok(r.ready);const verified=await exportVerified(r,store,{storage:{}});
  assert.deepEqual(Buffer.from(await verified.blob.arrayBuffer()),bytes);
});
test('OPFS 逐块写入并校验导出，不生成整文件数组',async()=>{
  const bytes=randomBytes(BLOCK_BYTES*2+99),s=await createSender(new Blob([bytes]),'out.bin','file',()=>{},{integrity:true,fragment:1450});
  const r=new SegmentReceiver({external:true}),saved=new Map(),writes=[];
  while(!r.ready){r.receive(await s.next());for(const [i,b] of r.parts)if(b){saved.set(i,{data:b});r.releaseBlock(i,b)}}
  const writer={write:async b=>{assert.ok(b.length<=BLOCK_BYTES);writes.push(b)},close:async()=>{},abort:async()=>{}};
  const storage={getDirectory:async()=>({getFileHandle:async()=>({createWritable:async()=>writer,getFile:async()=>new Blob(writes)})})};
  const result=await exportVerified(r,{readBlock:async i=>saved.get(i)},{storage});
  assert.equal(result.method,'opfs');assert.equal(writes.length,3);assert.deepEqual(Buffer.from(await result.blob.arrayBuffer()),bytes);
});
test('状态机禁止无任务播放和校验期间重置，允许异常块回到补帧',()=>{
  const s=new TransferState('sender');assert.equal(s.move('playing'),false);assert.ok(s.move('preparing'));assert.ok(s.move('playing'));assert.ok(s.move('paused'));assert.ok(s.move('repairing'));
  const r=new TransferState('receiver');assert.ok(r.move('idle'));assert.ok(r.move('starting'));assert.ok(r.move('scanning'));assert.ok(r.move('paused'));assert.ok(r.move('verifying'));assert.equal(r.move('resetting'),false);assert.ok(r.move('paused'));assert.ok(r.move('repair'));assert.ok(r.move('starting'));
});
test('超过活跃解码器上限时释放未完成块，可按原帧恢复缺帧信息',async()=>{
  const data=randomBytes(BLOCK_BYTES*20);
  const s=await createSender(new Blob([data]),'many.bin','file',()=>{},{integrity:true,fragment:1450});
  const r=new SegmentReceiver({external:true}),kept=new Map(),seen=new Set();
  for(let i=0;i<2000&&seen.size<20;i++){
    const f=await s.next(),block=Number(f.split(':')[2]);
    if(!block||f.startsWith('QRT2HASH:')){r.receive(f);continue}
    if(seen.has(block))continue;
    seen.add(block);kept.set(block,[f]);r.receive(f);r.evictDecoders();
  }
  assert.equal(r.blocks.size,16);assert.equal(r.evicted.size,4);
  const snapshot=r.blockStatus(1),progress=r.recoveredBytes;
  assert.equal(r.receive(kept.get(1)[0]),'rehydrate');
  assert.ok(r.beginHydrate(1));for(const f of kept.get(1))r.receive(f);
  assert.deepEqual(r.blockStatus(1),snapshot);assert.equal(r.recoveredBytes,progress);
  r.evictDecoders();assert.equal(r.blocks.size,16);
});
