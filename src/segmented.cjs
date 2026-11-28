const {UR,UREncoder,URDecoder}=require('@ngraveio/bc-ur');
const {Buffer}=require('buffer');
const SHA=require('sha.js');
const {deflateSync,inflateSync}=require('fflate');
const {hash,Receiver:LegacyReceiver}=require('./protocol.cjs');
const BLOCK_BYTES=32*1024, FRAGMENT=450, HASH_CHUNK=1024*1024;
const safeName=n=>String(n||'download.bin').replace(/[\\/\x00-\x1f\x7f]/g,'_').slice(0,180)||'download.bin';
const countFor=size=>Math.ceil(size/BLOCK_BYTES);
const blockSize=(meta,i)=>Math.min(BLOCK_BYTES,meta.size-(i-1)*BLOCK_BYTES);
const encoder=(bytes,fragment=FRAGMENT,seq=0)=>new UREncoder(UR.fromBuffer(bytes),fragment,seq);
const PROFILES={
  slow:{fragment:350,fps:2,label:'超稳'},
  stable:{fragment:450,fps:6,label:'兼容'},
  balanced:{fragment:850,fps:12,label:'均衡'},
  fast:{fragment:1200,fps:18,label:'高速'},
  max:{fragment:1450,fps:24,label:'极速'}
};
function packBlock(bytes){
  const compressed=deflateSync(bytes,{level:3});
  return compressed.length<bytes.length?Buffer.concat([Buffer.from([1]),Buffer.from(compressed)]):Buffer.concat([Buffer.from([0]),bytes]);
}
function unpackBlock(bytes,size){
  if(bytes[0]===0)return bytes.subarray(1);
  if(bytes[0]!==1)throw Error('不支持的压缩格式');
  return Buffer.from(inflateSync(bytes.subarray(1),{out:new Uint8Array(size+1)}));
}
const wrap=(id,i,p)=>('QRT2:'+id+':'+i+':'+p).toUpperCase();
const blockHash=(id,i,bytes)=>('QRT2HASH:'+id+':'+i+':'+hash(bytes)).toUpperCase();
const REPAIR_BATCH=12;
function ranges(numbers){
  const out=[];
  for(let i=0;i<numbers.length;){
    const first=numbers[i];let last=first;
    while(++i<numbers.length&&numbers[i]===last+1)last=numbers[i];
    out.push(first===last?String(first):first+'-'+last);
  }
  return out.join(',');
}
function parseRepair(code,session,total){
  const m=/^QRF1:([0-9a-f]{8}|[0-9a-f]{24}):(.+)$/i.exec(String(code).trim().replace(/\s/g,''));
  if(!m||m[2].length>4096)throw Error('补帧码格式无效');
  if(!session.startsWith(m[1].toLowerCase()))throw Error('补帧码与当前文件会话不匹配');
  const entries=m[2].split(';');
  if(entries.length>REPAIR_BATCH)throw Error('每次最多补传 '+REPAIR_BATCH+' 个分块，请分批操作');
  const result=new Map();
  for(const item of entries){
    const entry=/^([1-9]\d{0,15})\/(\*|[1-9]\d{0,2}(?:-[1-9]\d{0,2})?(?:,[1-9]\d{0,2}(?:-[1-9]\d{0,2})?)*)$/.exec(item);
    if(!entry)throw Error('补帧码格式无效');
    const block=Number(entry[1]);
    if(!Number.isSafeInteger(block)||block>total||result.has(block))throw Error('分块编号无效或重复');
    if(entry[2]==='*'){result.set(block,null);continue}
    const frames=new Set();
    for(const part of entry[2].split(',')){
      const [a,b=a]=part.split('-').map(Number);
      if(a>b||b>100)throw Error('补帧码格式或帧编号无效');
      for(let n=a;n<=b;n++)frames.add(n);
    }
    result.set(block,frames);
  }
  return result;
}
async function createSender(blob,name,kind='file',onHash=()=>{},options={}){
  const fragment=options.fragment||FRAGMENT;
  if(!Number.isInteger(fragment)||fragment<350||fragment>1450)throw Error('二维码密度无效');
  if(!Number.isSafeInteger(blob.size)||blob.size<0||!['file','text'].includes(kind))throw Error('文件或类型无效');
  const digest=SHA('sha256');
  for(let pos=0;pos<blob.size;pos+=HASH_CHUNK){
    digest.update(Buffer.from(await blob.slice(pos,pos+HASH_CHUNK).arrayBuffer()));
    onHash(Math.min(blob.size,pos+HASH_CHUNK),blob.size);
  }
  const meta={v:2,name:safeName(name),kind,size:blob.size,block:BLOCK_BYTES,sha256:digest.digest('hex')};
  if(options.compress)meta.codec='deflate-block-v1';
  if(options.integrity)meta.integrity='sha256-block-v1';
  if(fragment!==FRAGMENT)meta.fragment=fragment;
  const manifest=Buffer.from(JSON.stringify(meta),'utf8'), id=hash(manifest).slice(0,24);
  let index=1,cycle=0,manifestQueue=[],current=null,sent=0,parity=null,limit=0,roundSignals=0,currentHash=null;
  function manifestFrames(){
    const enc=encoder(manifest);
    return Array.from({length:enc.fragmentsLength===1?1:enc.fragmentsLength+2},()=>wrap(id,0,enc.nextPart()));
  }
  async function createRepair(code){
    const plan=parseRepair(code,id,countFor(meta.size)),frames=[];
    for(const [block,wanted] of plan){
      const offset=(block-1)*BLOCK_BYTES;
      const raw=Buffer.from(await blob.slice(offset,offset+BLOCK_BYTES).arrayBuffer());
      const enc=encoder(options.compress?packBlock(raw):raw,fragment);
      const count=enc.fragmentsLength;
      if(wanted&&[...wanted].some(n=>n>count))throw Error('分块 '+block+' 的帧编号越界');
      if(meta.integrity)frames.push(blockHash(id,block,raw));
      for(let n=1;n<=count;n++){
        const frame=enc.nextPart();
        if(!wanted||wanted.has(n))frames.push(wrap(id,block,frame));
      }
    }
    if(!frames.length)throw Error('没有需要补传的帧');
    let position=0;
    return {count:frames.length,blocks:plan.size,get position(){return position%frames.length},next(){return frames[position++%frames.length]}};
  }
  return {session:id,meta,createRepair,get cycle(){return cycle+1},get block(){return Math.min(index,countFor(meta.size))},get firstProgress(){return !meta.size||cycle>0?1:Math.min(1,((index-1)+(current&&limit?sent/limit:0))/countFor(meta.size))},async next(){
    if(roundSignals){roundSignals--;return 'QRT2END:'+id.toUpperCase()+':'+cycle}
    if(manifestQueue.length)return manifestQueue.shift();
    if(!current){
      manifestQueue=manifestFrames();
      if(!meta.size)return manifestQueue.shift();
      const start=(index-1)*BLOCK_BYTES;
      const raw=Buffer.from(await blob.slice(start,start+BLOCK_BYTES).arrayBuffer());
      currentHash=meta.integrity?blockHash(id,index,raw):null;
      if(currentHash)manifestQueue.push(currentHash);
      const bytes=options.compress?packBlock(raw):raw;
      current=encoder(bytes,fragment);sent=0;
      const n=current.fragmentsLength;
      const extra=Math.max(2,Math.ceil(n*.35));
      parity=encoder(bytes,fragment,(n+cycle*extra)%4294967294);
      limit=n+extra;
      return manifestQueue.shift();
    }
    const frame=wrap(id,index,(sent<current.fragmentsLength?current:parity).nextPart());
    if(++sent>=limit){
      current=null;parity=null;
      if(++index>countFor(meta.size)){index=1;cycle++;if(options.roundSignals)roundSignals=3}
    }else if(sent%16===0){manifestQueue=manifestFrames();if(currentHash)manifestQueue.push(currentHash)}
    return frame;
  }};
}
class SegmentReceiver{
  constructor({external=false}={}){this.external=external;this.reset()}
  reset(){this.session=null;this.candidate=null;this.meta=null;this.manifest=new URDecoder();this.manifestFrames=[];this.blocks=new Map();this.evicted=new Map();this.seen=new Map();this.parts=new Map();this.partial=new Map();this.hashes=new Map();this.damaged=new Set();this.recoveredBytes=0;this.result=null;this.error=null;this.frames=0;this.legacy=null;this.lastBlock=0;this.round=0;this.ready=false}
  get totalBytes(){return this.meta?.size??this.result?.size??null}
  get completedBlocks(){return this.parts.size}
  get totalBlocks(){return this.meta?countFor(this.meta.size):null}
  blockStatus(block){
    if(!this.meta||!Number.isSafeInteger(block)||block<1||block>this.totalBlocks)return {state:'invalid'};
    if(this.parts.has(block))return {state:'complete',missing:[]};
    if(this.damaged.has(block))return {state:'damaged',missing:null};
    if(this.evicted.has(block))return this.evicted.get(block);
    const decoder=this.blocks.get(block);
    if(!decoder||!decoder.expectedPartCount())return {state:'unseen',missing:null};
    const count=decoder.expectedPartCount(), recovered=new Set(decoder.receivedPartIndexes().map(i=>i+1)),direct=this.seen.get(block);
    const frames=Array.from({length:count},(_,i)=>direct.has(String(i+1))?'direct':recovered.has(i+1)?'recovered':'missing');
    return {state:'partial',count,frames,missing:frames.flatMap((state,i)=>state==='missing'?[i+1]:[])};
  }
  repairPlan(onlyBlock){
    if(!this.meta||this.error||this.result)return null;
    const entries=[];
    const add=i=>{
      const state=this.blockStatus(i);
      if(state.state==='unseen'||state.state==='damaged')entries.push([i,'*']);
      else if(state.state==='partial'&&state.missing.length)entries.push([i,ranges(state.missing)]);
    };
    if(onlyBlock!=null)add(onlyBlock);
    else{
      for(const i of this.damaged){add(i);if(entries.length>=REPAIR_BATCH)break}
      for(const i of this.blocks.keys()){
        if(entries.length>=REPAIR_BATCH)break;
        if(this.damaged.has(i))continue;
        add(i);if(entries.length>=REPAIR_BATCH)break;
      }
      for(const i of this.evicted.keys()){if(entries.length>=REPAIR_BATCH)break;add(i)}
      for(let i=1;i<=this.totalBlocks&&entries.length<REPAIR_BATCH;i++){
        if(!this.parts.has(i)&&!this.blocks.has(i)&&!this.damaged.has(i)&&!this.evicted.has(i))add(i);
      }
    }
    if(!entries.length)return null;
    return {code:'QRF1:'+this.session.slice(0,8).toUpperCase()+':'+entries.map(([i,missing])=>i+'/'+missing).join(';'),entries};
  }
  progress(){return this.result?1:this.legacy?this.legacy.progress():this.totalBytes?Math.min(.999,this.recoveredBytes/this.totalBytes):0}
  invalidateBlock(i){
    if(this.parts.has(i))this.recoveredBytes-=blockSize(this.meta,i);
    else this.recoveredBytes-=this.partial.get(i)||0;
    this.parts.delete(i);this.blocks.delete(i);this.evicted.delete(i);this.seen.delete(i);this.partial.delete(i);
    this.damaged.add(i);this.ready=false;this.result=null;this.lastBlock=i;
    return 'damaged';
  }
  releaseBlock(i,bytes){
    if(this.external&&bytes&&this.parts.get(i)===bytes)this.parts.set(i,null);
  }
  evictDecoders(max=16,keep=this.lastBlock){
    if(!this.external)return;
    for(const i of this.blocks.keys()){
      if(this.blocks.size<=max)break;
      if(i===keep)continue;
      const snapshot=this.blockStatus(i);
      if(snapshot.state==='partial')this.evicted.set(i,snapshot);
      this.blocks.delete(i);this.seen.delete(i);
    }
  }
  beginHydrate(i){
    if(!this.evicted.delete(i))return false;
    this.recoveredBytes-=this.partial.get(i)||0;this.partial.delete(i);return true;
  }
  restoreBlock(i,data,expected){
    if(!this.meta||this.parts.has(i)||!Number.isSafeInteger(i)||i<1||i>this.totalBlocks)throw Error('缓存分块无效');
    const bytes=Buffer.from(data);
    if(expected)this.hashes.set(i,expected);
    if(bytes.length!==blockSize(this.meta,i)){
      if(this.meta.integrity)return this.invalidateBlock(i);
      throw Error('缓存分块长度错误');
    }
    if(this.meta.integrity&&(!expected||hash(bytes)!==expected))return this.invalidateBlock(i);
    this.parts.set(i,bytes);this.recoveredBytes+=bytes.length-(this.partial.get(i)||0);
    this.partial.delete(i);this.blocks.delete(i);this.evicted.delete(i);this.seen.delete(i);this.lastBlock=i;
    if(this.parts.size===this.totalBlocks)return this.finish();
    return 'accepted';
  }
  fail(e){this.error=e.message||String(e);return 'error'}
  finish(){
    if(this.external){this.ready=true;return 'ready'}
    const digest=SHA('sha256'),parts=[];
    for(let i=1;i<=this.totalBlocks;i++){
      const p=this.parts.get(i);if(!p)throw Error('文件分块不完整');
      digest.update(p);parts.push(p);
    }
    if(this.recoveredBytes!==this.meta.size||digest.digest('hex')!==this.meta.sha256)throw Error('整文件 SHA-256 或长度校验失败');
    this.result={...this.meta,parts};return 'complete';
  }
  receive(frame){
    if(this.result||this.error||this.ready)return 'finished';
    if(typeof frame!=='string'||frame.length>3500)return 'invalid';
    const h=/^QRT2HASH:([0-9A-F]{24}):([1-9]\d{0,15}):([0-9A-F]{64})$/i.exec(frame);
    if(h){
      const i=Number(h[2]),digest=h[3].toLowerCase();
      if(!this.meta?.integrity||h[1].toLowerCase()!==this.session||!Number.isSafeInteger(i)||i>this.totalBlocks||this.parts.has(i))return 'ignored';
      if(this.hashes.get(i)===digest)return 'ignored';
      if(this.hashes.has(i)){this.hashes.delete(i);return this.invalidateBlock(i)}
      this.hashes.set(i,digest);return 'hash';
    }
    const end=/^QRT2END:([0-9A-F]{24}):([1-9]\d{0,9})$/i.exec(frame);
    if(end){
      if(!this.meta||end[1].toLowerCase()!==this.session)return 'ignored';
      if(+end[2]<=this.round)return 'ignored';
      this.round=+end[2];return 'round';
    }
    if(/^QRT1:/i.test(frame)){
      if(this.session)return 'other';
      if(!this.legacy)this.legacy=new LegacyReceiver();
      const state=this.legacy.receive(frame);this.frames=this.legacy.frames;
      if(state==='complete'){
        const {data,...meta}=this.legacy.result;
        this.result={...meta,parts:[data]};this.recoveredBytes=data.length;
      }else if(state==='error')this.error=this.legacy.error;
      return state;
    }
    if(this.legacy?.session)return 'other';
    const m=/^QRT2:([0-9A-F]{24}):(0|[1-9]\d{0,15}):(UR:BYTES\/(?:([1-9]\d{0,9})-([1-9]\d{0,2})\/)?[A-Z]+)$/i.exec(frame);
    if(!m||!Number.isSafeInteger(+m[2])||(m[5]&&(+m[5]>100||+m[4]>4294967295)))return 'invalid';
    const id=m[1].toLowerCase(),i=Number(m[2]),ur=m[3].toLowerCase();
    if(this.session&&id!==this.session)return 'other';
    if(!this.meta&&i!==0)return 'waiting';
    if(i===0){
      if(this.meta)return 'ignored';
      try{
        if(this.candidate!==id){this.candidate=id;this.manifest=new URDecoder();this.manifestFrames=[]}
        if(!this.manifest.receivePart(ur))return 'ignored';
        this.manifestFrames.push(frame);this.frames++;
        if(!this.manifest.isComplete())return 'manifest';
        if(!this.manifest.isSuccess())throw Error('文件信息损坏');
        const bytes=this.manifest.resultUR().decodeCBOR();
        if(bytes.length>4096||hash(bytes).slice(0,24)!==id)throw Error('文件信息校验失败');
        const meta=JSON.parse(bytes.toString('utf8'));
        if(meta.v!==2||meta.block!==BLOCK_BYTES||!Number.isSafeInteger(meta.size)||meta.size<0||typeof meta.name!=='string'||!['file','text'].includes(meta.kind)||typeof meta.sha256!=='string'||!/^[a-f0-9]{64}$/.test(meta.sha256))throw Error('文件信息不合法');
        if(meta.codec!==undefined&&meta.codec!=='deflate-block-v1')throw Error('不支持的压缩协议');
        if(meta.integrity!==undefined&&meta.integrity!=='sha256-block-v1')throw Error('不支持的分块校验协议');
        this.session=id;this.candidate=null;
        this.meta={...meta,name:safeName(meta.name)};
        return meta.size===0?this.finish():'accepted';
      }catch(e){if(this.meta)return this.fail(e);if(this.manifest.isComplete()){this.candidate=null;this.manifest=new URDecoder();this.manifestFrames=[]}return 'invalid'}
    }
    if(i>this.totalBlocks)return 'invalid';
    if(this.parts.has(i))return 'ignored';
    if(this.meta.integrity&&!this.hashes.has(i))return 'waiting';
    if(this.evicted.has(i))return 'rehydrate';
    let decoder=this.blocks.get(i);
    if(!decoder){decoder=new URDecoder();this.blocks.set(i,decoder);this.seen.set(i,new Set())}
    const seen=this.seen.get(i),seq=m[4]||'single';
    if(seen.has(seq))return 'ignored';
    try{
      if(!decoder.receivePart(ur))return 'ignored';
      this.damaged.delete(i);
      seen.add(seq);
      this.lastBlock=i;
      this.frames++;
      const size=blockSize(this.meta,i);
      const old=this.partial.get(i)||0;
      if(decoder.isComplete()){
        if(!decoder.isSuccess())throw Error('数据块校验失败');
        const encoded=decoder.resultUR().decodeCBOR();
        if(encoded.length>size+1)throw Error('数据块长度不正确');
        const bytes=this.meta.codec?unpackBlock(encoded,size):encoded;
        if(bytes.length!==size)throw Error('数据块长度不正确');
        if(this.meta.integrity&&hash(bytes)!==this.hashes.get(i))return this.invalidateBlock(i);
        this.parts.set(i,bytes);this.blocks.delete(i);this.seen.delete(i);this.partial.delete(i);
        this.recoveredBytes+=size-old;
        if(this.parts.size!==this.totalBlocks)return 'accepted';
        try{return this.finish()}catch(e){return this.fail(e)}
      }
      const next=Math.max(old,Math.min(size-1,Math.floor(size*decoder.receivedPartIndexes().length/Math.max(1,decoder.expectedPartCount()))));
      this.partial.set(i,next);this.recoveredBytes+=next-old;
      return 'accepted';
    }catch(e){return decoder.isComplete()?(this.meta.integrity?this.invalidateBlock(i):this.fail(e)):'invalid'}
  }
}
class RateMeter{
  constructor(windowMs=5000){this.window=windowMs;this.reset()}
  reset(){this.samples=[]}
  sample(bytes,now=Date.now()){
    const last=this.samples[this.samples.length-1];
    if(last&&now<last.t)this.reset();
    this.samples.push({t:now,b:bytes});
    while(this.samples.length>1&&this.samples[0].t<now-this.window)this.samples.shift();
    const first=this.samples[0],dt=now-first.t;
    return dt>0?Math.max(0,(bytes-first.b)*1000/dt):0;
  }
}
module.exports={createSender,SegmentReceiver,RateMeter,BLOCK_BYTES,PROFILES};
