const SHA=require('sha.js');
const {Buffer}=require('buffer');
const {hash}=require('./protocol.cjs');
const {BLOCK_BYTES}=require('./segmented.cjs');
// OPFS output is written in order, one block at a time. Fallback assembles
// Blob chunks, never a contiguous whole-file ArrayBuffer.
async function exportVerified(receiver,store,{storage=globalThis.navigator?.storage,onProgress=()=>{},cancelled=()=>false}={}){
  let dir,handle,writer;const chunks=[],bad=[],digest=SHA('sha256');
  let length=0,method='blob';
  try{
    if(storage?.getDirectory){
      try{dir=await storage.getDirectory();handle=await dir.getFileHandle('qrt-export.tmp',{create:true});writer=await handle.createWritable();method='opfs'}catch{writer=null;handle=null}
    }
    for(let i=1;i<=receiver.totalBlocks;i++){
      if(cancelled())throw Error('已取消导出');
      const item=await store.readBlock(i),bytes=item?.data?Buffer.from(item.data):null;
      const expected=receiver.hashes.get(i),size=Math.min(BLOCK_BYTES,receiver.meta.size-(i-1)*BLOCK_BYTES);
      if(!bytes||bytes.length!==size||(receiver.meta.integrity&&(!expected||hash(bytes)!==expected))){
        bad.push(i);continue;
      }
      digest.update(bytes);length+=bytes.length;
      if(writer)await writer.write(new Uint8Array(bytes));
      else chunks.push(new Blob([new Uint8Array(bytes)]));
      onProgress(i,receiver.totalBlocks);
    }
    if(cancelled())throw Error('已取消导出');
    if(bad.length){
      if(writer){await writer.abort();writer=null}
      for(const i of bad){receiver.invalidateBlock(i);await store.discardBlock(i,receiver)}
      return {bad,method};
    }
    if(length!==receiver.meta.size||digest.digest('hex')!==receiver.meta.sha256)throw Error('整文件 SHA-256 校验失败，无法定位异常块，请重新接收');
    if(writer){await writer.close();writer=null}
    const blob=handle?await handle.getFile():new Blob(chunks,{type:'application/octet-stream'});
    return {blob,method,bad:[]};
  }catch(e){
    if(writer)await writer.abort().catch(()=>{});
    throw e;
  }
}
module.exports={exportVerified};
