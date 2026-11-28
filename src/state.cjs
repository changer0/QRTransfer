const graph={
  sender:{idle:['preparing'],preparing:['idle','playing','error'],playing:['paused','repairing','idle','error'],paused:['playing','repairing','idle','error'],repairing:['paused','playing','idle','error'],error:['idle','preparing']},
  receiver:{restoring:['idle','paused','verifying','complete','error','blocked'],idle:['starting','resetting','error'],starting:['scanning','paused','idle','error'],scanning:['paused','verifying','complete','error'],paused:['starting','repair','resetting','verifying','complete','error'],repair:['starting','paused','resetting','error'],verifying:['complete','paused','error'],complete:['resetting','error'],error:['resetting','paused'],resetting:['idle','error'],blocked:[]}
};
class TransferState{
  constructor(mode,onChange=()=>{}){this.mode=mode;this.value=mode==='sender'?'idle':'restoring';this.onChange=onChange}
  is(...states){return states.includes(this.value)}
  move(next){
    if(next===this.value)return true;
    if(!graph[this.mode][this.value]?.includes(next))return false;
    const previous=this.value;this.value=next;this.onChange(next,previous);return true;
  }
}
module.exports={TransferState};
