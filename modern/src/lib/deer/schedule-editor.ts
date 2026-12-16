
import type { MaintenanceClient } from './maintenance';
import { centralBoundary } from './schedule.ts';
export type Recording = {mode:'deer'|'all'|'highlights';pre_seconds:number;post_seconds:number};
export const modeName = (mode?:string) => ({deer:'Deer clips',all:'Everything',highlights:'Everything + highlights'}[mode??'deer']??'Unknown');
type Plan = { id: string; revision: number; timing: 'once' | 'daily'; duration_seconds: number; timezone?: string; reserve_mb?:number; active_windows: { start_seconds: number; end_seconds: number; recording?:Recording }[] };
export function makePlan(id: string, revision: number, daily: boolean, minutes: number, rows: [number, number, Recording?][], reserveMB?:number): Plan {
  if (!/^[A-Za-z0-9_-]{1,24}$/.test(id)) throw new Error('Use 1–24 letters, numbers, underscores or hyphens for the name.');
  if (!Number.isSafeInteger(revision) || revision < 1 || revision > 2147483647) throw new Error('Schedule revision is out of range.');
  const duration = daily ? 86400 : minutes * 60;
  if (!Number.isSafeInteger(duration) || duration < 1 || duration > 86400) throw new Error('Choose a test duration from 1 to 1,440 minutes.');
  if(reserveMB!==undefined && (!Number.isSafeInteger(reserveMB)||reserveMB<1024||reserveMB>1000000))throw new Error('Reserve between 1.024 GB and 1,000 GB for the system.');
  const split = rows.flatMap(([a,b,policy]) => {
    const recording=reserveMB===undefined?{}:{recording:policy??{mode:'deer',pre_seconds:10,post_seconds:15}};
    if(recording.recording && (!['deer','all','highlights'].includes(recording.recording.mode)||![recording.recording.pre_seconds,recording.recording.post_seconds].every(n=>Number.isInteger(n)&&n>=0&&n<=60)))throw new Error('Clip buffers must be 0–60 seconds.');
    if (![a,b].every(Number.isSafeInteger) || a < 0 || b < 0 || a >= duration || b > duration || (a === b && !(daily&&reserveMB!==undefined))) throw new Error('Each window needs different start and end times inside the plan.');
    if(daily&&a===b&&reserveMB!==undefined)return [{start_seconds:0,end_seconds:duration,...recording}];
    if (b < a) {
      if (!daily) throw new Error('Test windows must end after they start.');
      return [{ start_seconds: a, end_seconds: duration, ...recording }, ...(b ? [{ start_seconds: 0, end_seconds: b, ...recording }] : [])];
    }
    return [{ start_seconds: a, end_seconds: b, ...recording }];
  }).sort((a,b) => a.start_seconds-b.start_seconds);
  const windows: Plan['active_windows'] = [];
  for (const w of split) {
    const last = windows.at(-1);
    if (last && w.start_seconds < last.end_seconds) throw new Error('Active windows overlap. Adjust or remove a window.');
    if (last && w.start_seconds === last.end_seconds && JSON.stringify(last.recording)===JSON.stringify(w.recording)) last.end_seconds = w.end_seconds; else windows.push({...w});
  }
  if (!windows.length || windows.length > 8) throw new Error('Use up to eight windows, including any split at midnight.');
  if (!daily && (windows[0].start_seconds !== 0 || windows.at(-1)!.end_seconds !== duration)) throw new Error('A one-time test must begin and finish active.');
  return { id, revision, timing: daily ? 'daily' : 'once', duration_seconds: duration, ...(daily ? {timezone:'America/Chicago'} : {}), active_windows: windows, ...(reserveMB===undefined?{}:{reserve_mb:reserveMB}) };
}

export const clockInput = (seconds:number) => {
  const h=Math.floor(seconds/3600)%24,m=Math.floor(seconds%3600/60);
  return String(h%12||12)+':'+String(m).padStart(2,'0')+' '+(h<12?'AM':'PM');
};
export const clockLabel = (seconds:number) => clockInput(seconds)+(seconds===86400?' (next day)':'');
export function parseClock(text:string):number {
  const normalized=text.trim().toUpperCase();
  const match=/^(0?[1-9]|1[0-2]):([0-5]\d)\s*(AM|PM)$/.exec(normalized);
  if(match)return (Number(match[1])%12+(match[3]==='PM'?12:0))*3600+Number(match[2])*60;
  if(/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(text)||text==='24:00'){
    const [h,m]=text.split(':').map(Number);return h*3600+m*60;
  }
  throw new Error('Use H:MM AM/PM, such as 6:00 AM or 9:30 PM.');
}
export function forecastStorage(plan:Plan, bytesPerSecond:number, activity:number, eventsPerHour:number, date:string) {
  if(!Number.isFinite(bytesPerSecond)||bytesPerSecond<=0||activity<0||activity>1||!Number.isFinite(activity)||!Number.isFinite(eventsPerHour)||eventsPerHour<0||eventsPerHour>3600)throw new Error('Check bitrate, deer activity and events per hour.');
  const base=Date.parse(date+'T00:00:00Z');
  if(!Number.isFinite(base))throw new Error('Choose a forecast date.');
  const occupied:{start:number;end:number}[]=[];
  const windows=plan.active_windows.map(w=>{
    const start=plan.timing==='daily'&&plan.timezone==='America/Chicago'?centralBoundary(base+w.start_seconds*1000)/1000:w.start_seconds;
    const end=plan.timing==='daily'&&plan.timezone==='America/Chicago'?centralBoundary(base+w.end_seconds*1000)/1000:w.end_seconds;
    let pieces=end>start?[{start,end}]:[];
    for(const previous of occupied)pieces=pieces.flatMap(p=>{
      if(p.end<=previous.start||p.start>=previous.end)return [p];
      return [...(p.start<previous.start?[{start:p.start,end:previous.start}]:[]),...(p.end>previous.end?[{start:previous.end,end:p.end}]:[])];
    });
    if(end>start)occupied.push({start,end});
    const seconds=pieces.reduce((n,p)=>n+p.end-p.start,0);
    const policy=w.recording??{mode:'deer',pre_seconds:0,post_seconds:30};
    const retained=policy.mode==='deer'?Math.min(seconds,seconds*activity+seconds/3600*eventsPerHour*(policy.pre_seconds+policy.post_seconds)):seconds;
    return {seconds,expected:retained*bytesPerSecond*1.1,full:seconds*bytesPerSecond*1.1,mode:policy.mode,start:w.start_seconds,end:w.end_seconds};
  });
  return {windows,expected:windows.reduce((n,w)=>n+w.expected,0),full:windows.reduce((n,w)=>n+w.full,0)};
}
const gb=(n:number)=>n===0?'0 GB':n/1e9<.01?'<0.01 GB':(n/1e9).toFixed(2)+' GB';
const todayCentral=()=>new Intl.DateTimeFormat('en-CA',{timeZone:'America/Chicago',year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date());
export class ScheduleEditor {
  startSnapshot: Record<string, any> | null = null;
  root: HTMLElement; client: MaintenanceClient; signature = ''; lastStorage:Record<string,any>|null=null; lastEndpoint=''; draft = true; review: Plan | null = null;
  constructor(root: HTMLElement, client: MaintenanceClient) {
    this.root=root; this.client=client;
    this.el<HTMLSelectElement>('plan-kind').addEventListener('change', () => {this.review=null; this.defaults();});
    this.el('plan-add').addEventListener('click', () => { this.row(this.daily ? 18*3600 : 0, this.daily ? 21*3600 : 60); this.changed(); });
    this.el('plan-load').addEventListener('click', () => this.load());
    this.el('plan-form').addEventListener('input', () => this.changed());
    this.el('plan-form').addEventListener('submit', e => { e.preventDefault(); void this.stage(); });
    this.el('plan-save').addEventListener('click', () => void this.save());
    this.el('plan-discard').addEventListener('click', () => void this.act('cancel'));
    this.el('plan-start').addEventListener('click', () => {const c=this.client.current;this.startSnapshot={expected_schedule:c?.schedule,expected_pending:c?.pending??null};this.el<HTMLDialogElement>('plan-start-dialog').showModal();});
    this.el('plan-start-confirm').addEventListener('click', () => {this.el<HTMLDialogElement>('plan-start-dialog').close(); void this.act('start',undefined,this.startSnapshot??undefined);});
    this.el('plan-start-cancel').addEventListener('click', () => this.el<HTMLDialogElement>('plan-start-dialog').close());
    this.el<HTMLInputElement>('plan-forecast-date').value=todayCentral();
    for(const id of ['plan-activity','plan-events','plan-bitrate','plan-forecast-date'])this.el(id).addEventListener('input',()=>this.forecast());
    this.el('plan-reserve').addEventListener('input',()=>this.changed());
    this.defaults();
  }
  el<T extends HTMLElement = HTMLElement>(id: string): T { return this.root.querySelector<T>('#'+id)!; }
  get daily() { return this.el<HTMLSelectElement>('plan-kind').value === 'daily'; }
  row(a: number, b: number, recording:Recording={mode:'deer',pre_seconds:10,post_seconds:15}) {
    const row=document.createElement('div'); row.className='deer-window-row';
    const label=document.createElement('span'); label.className='deer-window-number'; label.textContent=String(this.el('plan-rows').children.length+1).padStart(2,'0'); row.append(label);
    for(const [name,value] of [['Active from',a],['Until',b]] as const) {
      const l=document.createElement('label'); l.textContent=name;
      const input=document.createElement('input'); input.required=true;
      input.type=this.daily?'text':'number'; input.inputMode=this.daily?'text':'decimal';
      input.value=this.daily?clockInput(value):String(value/60);
      if(this.daily) {input.placeholder='6:00 AM';}
      else {input.min='0';input.max='1440';input.step='1';}
      input.setAttribute('aria-label', name+(this.daily?' local time':' minutes after start'));
      l.append(input); row.append(l);
    }
    const remove=document.createElement('button'); remove.type='button'; remove.textContent='Remove'; remove.setAttribute('aria-label','Remove active window');
    remove.addEventListener('click',()=>{row.remove();this.changed();});row.append(remove);
    const settings=document.createElement('div');settings.className='deer-window-recording';
    const l=document.createElement('label');l.textContent='Keep video';
    const mode=document.createElement('select');mode.dataset.recordingMode='true';
    for(const key of ['deer','all','highlights']){const option=document.createElement('option');option.value=key;option.textContent=modeName(key);mode.append(option);}
    mode.value=recording.mode;l.append(mode);settings.append(l);
    const buffers=document.createElement('div');buffers.className='deer-window-buffers';
    for(const [label,value,key] of [['Before deer (sec)',recording.pre_seconds,'pre'],['After last deer (sec)',recording.post_seconds,'post']] as const){
      const l=document.createElement('label');l.textContent=label;const input=document.createElement('input');input.type='number';input.min='0';input.max='60';input.step='1';input.value=String(value);input.dataset.buffer=key;l.append(input);buffers.append(l);
    }
    const toggle=()=>{buffers.hidden=mode.value!=='deer';this.changed();};
    mode.addEventListener('change',toggle);buffers.hidden=mode.value!=='deer';settings.append(buffers);row.append(settings);
    this.el('plan-rows').append(row);
  }
  defaults() {
    this.el('plan-rows').replaceChildren();
    this.row(this.daily?6*3600:0,this.daily?9*3600:300);
    if(!this.daily)this.row(420,600);
    this.el('plan-duration-label').hidden=this.daily;
    this.el('plan-unit').textContent=this.daily?'America/Chicago · automatic CST/CDT':'Minutes after you start the test';
    this.changed();
  }
  changed() {this.draft=true;this.review=null;this.preview();this.paint();}
  build(): Plan {
    const current=this.client.current;
    const revision=Math.max(current?.schedule?.revision??0,current?.pending?.revision??0)+1;
    const rows=Array.from(this.el('plan-rows').children).map(row=>{
      const inputs=row.querySelectorAll('input');
      const times=this.daily?[parseClock(inputs[0].value),parseClock(inputs[1].value)]:[Number(inputs[0].value)*60,Number(inputs[1].value)*60];
      return [times[0],times[1],{mode:(row.querySelector('select') as HTMLSelectElement).value,pre_seconds:Number(inputs[2].value),post_seconds:Number(inputs[3].value)}] as [number,number,Recording];
    });
    return makePlan(this.el<HTMLInputElement>('plan-name').value.trim(),revision,this.daily,Number(this.el<HTMLInputElement>('plan-duration').value),rows,Math.round(Number(this.el<HTMLInputElement>('plan-reserve').value)*1000));
  }
  preview() {
    const strip=this.el('plan-preview'); strip.replaceChildren();
    try {
      const p=this.build();let cursor=0,total=0;
      const segment=(a:number,b:number,active:boolean)=>{
        if(a===b)return;
        const item=document.createElement('span');item.className=active?'is-active':'is-sleep';
        item.style.width=((b-a)/p.duration_seconds*100)+'%';
        item.title=(active?'Active':'Sleep')+' · '+(this.daily?clockLabel(a)+'–'+clockLabel(b):a/60+'–'+b/60+' min');strip.append(item);
      };
      for(const w of p.active_windows){segment(cursor,w.start_seconds,false);segment(w.start_seconds,w.end_seconds,true);total+=w.end_seconds-w.start_seconds;cursor=w.end_seconds;}
      segment(cursor,p.duration_seconds,false);
      this.el('plan-summary').textContent=p.active_windows.length+' active window'+(p.active_windows.length===1?'':'s')+' · '+Math.round(total/60)+' active minutes · '+Math.round((p.duration_seconds-total)/60)+' sleep minutes';
      this.el('plan-error').textContent='';
    }catch(e){this.el('plan-error').textContent=e instanceof Error?e.message:'Check the active windows.';this.el('plan-summary').textContent='Adjust the draft to preview it.';}
  }
  load() {
    const p=this.client.current?.schedule as Plan|undefined;if(!p)return;
    if(p.timing==='daily' && p.timezone!=='America/Chicago') {this.el('plan-error').textContent='The saved plan uses UTC. Enter the local hours you want in this new draft; saving will replace the UTC plan.';return;}
    this.el<HTMLInputElement>('plan-name').value=p.id;
    this.el<HTMLSelectElement>('plan-kind').value=p.timing;
    this.el<HTMLInputElement>('plan-duration').value=String(p.duration_seconds/60);
    this.el('plan-rows').replaceChildren();
    for(const w of p.active_windows)this.row(w.start_seconds,w.end_seconds,w.recording);
    this.el<HTMLInputElement>('plan-reserve').value=String((p.reserve_mb??10000)/1000);
    this.el('plan-duration-label').hidden=this.daily;
    this.el('plan-unit').textContent=this.daily?'America/Chicago · automatic CST/CDT':'Minutes after you start the test';
    this.changed();
  }
  async stage() {
    try {this.review=this.build();await this.act('stage',this.review);}
    catch(e){this.el('plan-error').textContent=e instanceof Error?e.message:'Check your draft.';}
  }
  async save() {await this.act('commit');}
  async act(action: string, plan?: Plan, snapshot?: Record<string,any>) {
    const c=this.client.current;
    if(!c?.available || this.client.busy)return;
    const data={...(snapshot??{expected_schedule:c.schedule,expected_pending:c.pending??null}),...(plan?{schedule:plan}:{})};
    await this.client.command('maintenance-schedule-'+action,undefined,data);
    this.paint();
  }
  paint() {
    const c=this.client.current;
    const enabled=!!c?.available && !!this.client.key && !this.client.busy && (!c.lease_owner || c.lease_owner===this.client.clientId);
    const supported=!!c?.capabilities?.schedule;
    const local=c?.schedule_local_time_version===1;
    const recordingSupported=c?.recording_policy_version===1&&c?.recording_worker_ready===true;
    this.el('plan-connection').textContent=!this.client.key?'Connect your operator key to save schedules.':!supported?'The node needs the schedule-control update before changes can be saved.':!recordingSupported?'Matching ESP and vision updates are needed for per-window recording.':this.daily&&!local?'Chicago schedules need a one-time ESP scheduler upgrade. One-time tests are available now.':'Connected · changes require ESP acknowledgement';
    const p=c?.schedule;
    this.el('plan-installed').textContent=p?p.id+' · revision '+p.revision+' · '+(p.timezone??(p.timing==='daily'?'UTC':'one-time')):'Connect to read the saved ESP schedule';
    this.el('plan-saved-windows').replaceChildren();
    if(p)for(const w of p.active_windows){const li=document.createElement('li');li.textContent=p.timing==='daily'?clockLabel(w.start_seconds)+' – '+clockLabel(w.end_seconds):w.start_seconds/60+' – '+w.end_seconds/60+' minutes after start';li.textContent+=' · '+modeName(w.recording?.mode)+(w.recording?.mode==='deer'?' · '+w.recording.pre_seconds+'s before / '+w.recording.post_seconds+'s after':'');this.el('plan-saved-windows').append(li);}
    const pending=c?.pending as Plan|undefined;
    this.el('plan-review').hidden=!pending;
    this.el('plan-review-title').textContent=pending?'Staged on ESP · '+pending.id+' · revision '+pending.revision:'';
    this.el('plan-review-windows').replaceChildren();
    if(pending)for(const w of pending.active_windows){const li=document.createElement('li');li.textContent=pending.timing==='daily'?clockInput(w.start_seconds)+' – '+clockInput(w.end_seconds)+' '+(pending.timezone??'UTC'):w.start_seconds/60+' – '+w.end_seconds/60+' minutes after start';li.textContent+=' · '+modeName(w.recording?.mode)+(w.recording?.mode==='deer'?' · '+w.recording.pre_seconds+'s before / '+w.recording.post_seconds+'s after':'');this.el('plan-review-windows').append(li);}
    for(const id of ['plan-stage','plan-save','plan-discard','plan-start'])this.el<HTMLButtonElement>(id).disabled=true;
    this.el<HTMLButtonElement>('plan-stage').disabled=!enabled||!supported||!recordingSupported||!c?.capabilities?.schedule?.can_edit||(this.daily&&!local)||!!this.el('plan-error').textContent;
    this.el<HTMLButtonElement>('plan-save').disabled=!enabled||!pending||!c?.capabilities?.schedule?.can_edit;
    this.el<HTMLButtonElement>('plan-discard').disabled=!enabled||!pending||!c?.capabilities?.schedule?.can_edit;
    this.el<HTMLButtonElement>('plan-start').disabled=!enabled||!!pending||!c?.capabilities?.schedule?.can_start;
    this.el<HTMLButtonElement>('plan-start-confirm').disabled=this.el<HTMLButtonElement>('plan-start').disabled;
    if(!this.el<HTMLDialogElement>('plan-start-dialog').open)this.el('plan-start-plan').textContent=p?p.id+' · revision '+p.revision:'No confirmed schedule';
    if(this.el<HTMLDialogElement>('plan-start-dialog').open && JSON.stringify(this.startSnapshot)!==JSON.stringify({expected_schedule:p,expected_pending:pending??null}))this.el<HTMLButtonElement>('plan-start-confirm').disabled=true;
    const fresh=JSON.stringify([c?.context_id,p,pending]);
    if(fresh!==this.signature){this.signature=fresh;this.preview();}
    this.forecast();
  }
  forecast() {
    if(this.lastEndpoint!==this.client.endpoint){this.lastStorage=null;this.lastEndpoint=this.client.endpoint;}
    const current=this.client.current?.recording_status??this.client.storageStatus;
    if(current)this.lastStorage=current;
    const storage=this.lastStorage;
    this.el('plan-storage-free').textContent=typeof storage?.disk?.free_bytes==='number'?gb(storage.disk.free_bytes):'Connect to read disk space';
    this.el('plan-storage-stamp').textContent=storage?.disk?.checked_at_utc?(this.client.current?'Disk checked ':'Last known disk check ')+new Date(storage.disk.checked_at_utc).toLocaleString():'No disk measurement yet';
    try{
      const plan=this.build(),sample=storage?.bytes_per_second;
      this.el<HTMLInputElement>('plan-bitrate').disabled=typeof sample==='number'&&sample>0;
      const rate=typeof sample==='number'&&sample>0?sample:Number(this.el<HTMLInputElement>('plan-bitrate').value)*1e6/8;
      const result=forecastStorage(plan,rate,Number(this.el<HTMLInputElement>('plan-activity').value)/100,Number(this.el<HTMLInputElement>('plan-events').value),this.el<HTMLInputElement>('plan-forecast-date').value);
      this.el('plan-storage-rate').textContent=typeof sample==='number'&&sample>0?'Measured from recent clips · '+(rate*8/1e6).toFixed(2)+' Mb/s':'Assumed bitrate · record a sample to calibrate';
      const units=plan.timing==='daily'?'/day':'/test';
      this.el('plan-storage-expected').textContent=gb(result.expected)+units;
      this.el('plan-storage-full').textContent=gb(result.full)+units;
      const available=typeof storage?.disk?.free_bytes==='number'?Math.max(0,storage.disk.free_bytes-plan.reserve_mb!*1e6-128*1024*1024):null;
      this.el('plan-storage-days').textContent=available===null?'Awaiting disk measurement':result.expected===0?'No footage expected under these assumptions':(available/result.expected).toFixed(1)+(plan.timing==='daily'?' days expected':' tests expected');
      this.el('plan-storage-windows').replaceChildren();
      for(const w of result.windows){const li=document.createElement('li');li.textContent=(this.daily?clockLabel(w.start)+' – '+clockLabel(w.end):w.start/60+' – '+w.end/60+' min')+' · '+modeName(w.mode)+' · '+gb(w.expected)+' expected / '+gb(w.full)+' full-window';this.el('plan-storage-windows').append(li);}
      const blocked=storage?.fresh&&storage?.blocked;
      this.el('plan-storage-warning').textContent=blocked?'Recording has stopped. Review the alerts and resolve the cause, then enter maintenance and explicitly start a new schedule execution.':
        available!==null&&result.full>available?'The full-window scenario exceeds available recording space. Recording will stop and alert before the reserve is reached.':'Estimates include 10% margin. Actual size depends on the scene. Files are never deleted automatically.';
      this.el('plan-storage-alerts').replaceChildren();
      for(const alert of (storage?.alerts??[]).slice(-4)){const li=document.createElement('li');li.textContent=alert.message+' · '+new Date(alert.at_utc).toLocaleString();this.el('plan-storage-alerts').append(li);}
    }catch(error){for(const id of ['plan-storage-expected','plan-storage-full','plan-storage-days'])this.el(id).textContent='—';this.el('plan-storage-warning').textContent=error instanceof Error?error.message:'Complete the draft to forecast storage.';}
  }

}
