
import type { MaintenanceClient } from './maintenance';
type Plan = { id: string; revision: number; timing: 'once' | 'daily'; duration_seconds: number; timezone?: string; active_windows: { start_seconds: number; end_seconds: number }[] };
export function makePlan(id: string, revision: number, daily: boolean, minutes: number, rows: [number, number][]): Plan {
  if (!/^[A-Za-z0-9_-]{1,24}$/.test(id)) throw new Error('Use 1–24 letters, numbers, underscores or hyphens for the name.');
  if (!Number.isSafeInteger(revision) || revision < 1 || revision > 2147483647) throw new Error('Schedule revision is out of range.');
  const duration = daily ? 86400 : minutes * 60;
  if (!Number.isSafeInteger(duration) || duration < 1 || duration > 86400) throw new Error('Choose a test duration from 1 to 1,440 minutes.');
  const split = rows.flatMap(([a,b]) => {
    if (![a,b].every(Number.isSafeInteger) || a < 0 || b < 0 || a >= duration || b > duration || a === b) throw new Error('Each window needs different start and end times inside the plan.');
    if (b < a) {
      if (!daily) throw new Error('Test windows must end after they start.');
      return [{ start_seconds: a, end_seconds: duration }, ...(b ? [{ start_seconds: 0, end_seconds: b }] : [])];
    }
    return [{ start_seconds: a, end_seconds: b }];
  }).sort((a,b) => a.start_seconds-b.start_seconds);
  const windows: Plan['active_windows'] = [];
  for (const w of split) {
    const last = windows.at(-1);
    if (last && w.start_seconds < last.end_seconds) throw new Error('Active windows overlap. Adjust or remove a window.');
    if (last && w.start_seconds === last.end_seconds) last.end_seconds = w.end_seconds; else windows.push({...w});
  }
  if (!windows.length || windows.length > 8) throw new Error('Use up to eight windows, including any split at midnight.');
  if (!daily && (windows[0].start_seconds !== 0 || windows.at(-1)!.end_seconds !== duration)) throw new Error('A one-time test must begin and finish active.');
  return { id, revision, timing: daily ? 'daily' : 'once', duration_seconds: duration, ...(daily ? {timezone:'America/Chicago'} : {}), active_windows: windows };
}
export const clockInput = (seconds: number) => seconds === 86400 ? '24:00' : String(Math.floor(seconds/3600)).padStart(2,'0') + ':' + String(Math.floor(seconds%3600/60)).padStart(2,'0');
export function parseClock(text: string): number {
  if (!/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(text) && text !== '24:00') throw new Error('Enter a time as HH:MM; use 24:00 for the end of the day.');
  const [h,m] = text.split(':').map(Number); return h*3600+m*60;
}
export class ScheduleEditor {
  startSnapshot: Record<string, any> | null = null;
  root: HTMLElement; client: MaintenanceClient; signature = ''; draft = true; review: Plan | null = null;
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
    this.defaults();
  }
  el<T extends HTMLElement = HTMLElement>(id: string): T { return this.root.querySelector<T>('#'+id)!; }
  get daily() { return this.el<HTMLSelectElement>('plan-kind').value === 'daily'; }
  row(a: number, b: number) {
    const row=document.createElement('div'); row.className='deer-window-row';
    const label=document.createElement('span'); label.className='deer-window-number'; label.textContent=String(this.el('plan-rows').children.length+1).padStart(2,'0'); row.append(label);
    for(const [name,value] of [['Active from',a],['Until',b]] as const) {
      const l=document.createElement('label'); l.textContent=name;
      const input=document.createElement('input'); input.required=true;
      input.type=this.daily?'text':'number'; input.inputMode=this.daily?'text':'decimal';
      input.value=this.daily?clockInput(value):String(value/60);
      if(this.daily) {input.placeholder='HH:MM'; input.pattern='(?:[01][0-9]|2[0-3]):[0-5][0-9]|24:00';}
      else {input.min='0';input.max='1440';input.step='1';}
      input.setAttribute('aria-label', name+(this.daily?' local time':' minutes after start'));
      l.append(input); row.append(l);
    }
    const remove=document.createElement('button'); remove.type='button'; remove.textContent='Remove'; remove.setAttribute('aria-label','Remove active window');
    remove.addEventListener('click',()=>{row.remove();this.changed();});row.append(remove);this.el('plan-rows').append(row);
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
      return (this.daily?[parseClock(inputs[0].value),parseClock(inputs[1].value)]:[Number(inputs[0].value)*60,Number(inputs[1].value)*60]) as [number,number];
    });
    return makePlan(this.el<HTMLInputElement>('plan-name').value.trim(),revision,this.daily,Number(this.el<HTMLInputElement>('plan-duration').value),rows);
  }
  preview() {
    const strip=this.el('plan-preview'); strip.replaceChildren();
    try {
      const p=this.build();let cursor=0,total=0;
      const segment=(a:number,b:number,active:boolean)=>{
        if(a===b)return;
        const item=document.createElement('span');item.className=active?'is-active':'is-sleep';
        item.style.width=((b-a)/p.duration_seconds*100)+'%';
        item.title=(active?'Active':'Sleep')+' · '+(this.daily?clockInput(a)+'–'+clockInput(b):a/60+'–'+b/60+' min');strip.append(item);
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
    for(const w of p.active_windows)this.row(w.start_seconds,w.end_seconds);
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
    this.el('plan-connection').textContent=!this.client.key?'Connect your operator key to save schedules.':!supported?'The node needs the schedule-control update before changes can be saved.':this.daily&&!local?'Chicago schedules need a one-time ESP scheduler upgrade. One-time tests are available now.':'Connected · changes require ESP acknowledgement';
    const p=c?.schedule;
    this.el('plan-installed').textContent=p?p.id+' · revision '+p.revision+' · '+(p.timezone??(p.timing==='daily'?'UTC':'one-time')):'Connect to read the saved ESP schedule';
    this.el('plan-saved-windows').replaceChildren();
    if(p)for(const w of p.active_windows){const li=document.createElement('li');li.textContent=p.timing==='daily'?clockInput(w.start_seconds)+' – '+clockInput(w.end_seconds):w.start_seconds/60+' – '+w.end_seconds/60+' minutes after start';this.el('plan-saved-windows').append(li);}
    const pending=c?.pending as Plan|undefined;
    this.el('plan-review').hidden=!pending;
    this.el('plan-review-title').textContent=pending?'Staged on ESP · '+pending.id+' · revision '+pending.revision:'';
    this.el('plan-review-windows').replaceChildren();
    if(pending)for(const w of pending.active_windows){const li=document.createElement('li');li.textContent=pending.timing==='daily'?clockInput(w.start_seconds)+' – '+clockInput(w.end_seconds)+' '+(pending.timezone??'UTC'):w.start_seconds/60+' – '+w.end_seconds/60+' minutes after start';this.el('plan-review-windows').append(li);}
    for(const id of ['plan-stage','plan-save','plan-discard','plan-start'])this.el<HTMLButtonElement>(id).disabled=true;
    this.el<HTMLButtonElement>('plan-stage').disabled=!enabled||!supported||!c?.capabilities?.schedule?.can_edit||(this.daily&&!local)||!!this.el('plan-error').textContent;
    this.el<HTMLButtonElement>('plan-save').disabled=!enabled||!pending||!c?.capabilities?.schedule?.can_edit;
    this.el<HTMLButtonElement>('plan-discard').disabled=!enabled||!pending||!c?.capabilities?.schedule?.can_edit;
    this.el<HTMLButtonElement>('plan-start').disabled=!enabled||!!pending||!c?.capabilities?.schedule?.can_start;
    this.el<HTMLButtonElement>('plan-start-confirm').disabled=this.el<HTMLButtonElement>('plan-start').disabled;
    if(!this.el<HTMLDialogElement>('plan-start-dialog').open)this.el('plan-start-plan').textContent=p?p.id+' · revision '+p.revision:'No confirmed schedule';
    if(this.el<HTMLDialogElement>('plan-start-dialog').open && JSON.stringify(this.startSnapshot)!==JSON.stringify({expected_schedule:p,expected_pending:pending??null}))this.el<HTMLButtonElement>('plan-start-confirm').disabled=true;
    const fresh=JSON.stringify([c?.context_id,p,pending]);
    if(fresh!==this.signature){this.signature=fresh;this.preview();}
  }
}
