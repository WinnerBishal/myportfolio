import { ScheduleEditor } from './schedule-editor.ts';
type Data = Record<string, any>;
type Controls = {
  editor?: HTMLElement;
  key: HTMLInputElement; unlock: HTMLButtonElement; lock: HTMLButtonElement;
  notice: HTMLElement; irReason: HTMLElement; detectionReason: HTMLElement; ir: HTMLElement; detection: HTMLElement; lease: HTMLElement;
  irOn: HTMLButtonElement; irOff: HTMLButtonElement; detectionOn: HTMLButtonElement; detectionOff: HTMLButtonElement;
};
export class MaintenanceClient {
  storageStatus: Data | null = null;
  elements: Controls; editor?: ScheduleEditor;
  endpoint = ''; available = false; visible = false; key = '';
  clientId = crypto.randomUUID().replaceAll('-', '');
  sequence = 0; generation = 0; busy = false; current: Data | null = null;
  poll: ReturnType<typeof setInterval>; renewal: ReturnType<typeof setInterval>;
  abort: AbortController | null = null;
  constructor(elements: Controls) {
    this.elements = elements;
    elements.unlock.addEventListener('click', () => {
      this.key = elements.key.value.trim(); elements.key.value = '';
      if (this.key) void this.refresh();
    });
    elements.lock.addEventListener('click', () => { this.release(true); this.generation++; this.abort?.abort(); this.busy = false; this.key = ''; this.elements.key.value = ''; this.current = null; this.paint(); this.message('Locked'); });
    elements.irOn.addEventListener('click', () => void this.command('maintenance-ir', true));
    elements.irOff.addEventListener('click', () => void this.command('maintenance-ir', false));
    elements.detectionOn.addEventListener('click', () => void this.command('maintenance-detection', true));
    elements.detectionOff.addEventListener('click', () => void this.command('maintenance-detection', false));
    this.poll = setInterval(() => void this.refresh(), 5000);
    this.renewal = setInterval(() => {
      if (this.current?.lease_owner === this.clientId && this.current.detection_enabled)
        void this.command('maintenance-renew');
    }, 10000);
    if(elements.editor)this.editor=new ScheduleEditor(elements.editor,this);
    this.paint();
  }
  message(text: string) { this.elements.notice.textContent = text; }
  context(endpoint: string, available: boolean, visible: boolean) {
    if (endpoint === this.endpoint && available === this.available && visible === this.visible) return;
    this.release(true);
    this.generation++; this.abort?.abort(); this.busy = false;
    if (endpoint !== this.endpoint || !available) { this.key = ''; this.elements.key.value = ''; this.current = null; }
    this.endpoint = endpoint; this.available = available; this.visible = visible;
    this.paint();
    if (available && visible && this.key) void this.refresh();
  }
  body(command: string, enabled?: boolean) {
    return { command, context_id: this.current?.context_id, client_id: this.clientId,
      request_id: crypto.randomUUID().replaceAll('-', ''), sequence: ++this.sequence,
      ...(enabled === undefined ? {} : { enabled }) };
  }
  release(pending = false) {
    if (this.key && this.current?.context_id && (this.current.lease_owner === this.clientId || (pending && !this.current.lease_owner))) {
      void fetch(this.endpoint + '/maintenance/commands', {
        method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + this.key },
        credentials: 'omit', body: JSON.stringify(this.body('maintenance-release')), keepalive: true,
        signal: AbortSignal.timeout(10000)
      }).catch(() => {});
    }
  }
  async request(path: string, body?: Data) {
    const controller = new AbortController(); this.abort = controller;
    const timer = setTimeout(() => controller.abort(), 30000);
    try {
      const response = await fetch(this.endpoint + '/maintenance/' + path, {
        method: body ? 'POST' : 'GET', headers: { Accept: 'application/json', 'Content-Type': 'application/json', Authorization: 'Bearer ' + this.key },
        credentials: 'omit', cache: 'no-store', body: body ? JSON.stringify(body) : undefined, signal: controller.signal
      });
      const data = await response.json();
      if (response.status === 401) this.key = '';
      if (!response.ok || data.ok === false) {
        const reason = typeof data.error === 'string' ? data.error : data.error?.message || 'Control unavailable';
        throw new Error(reason);
      }
      return data;
    } finally { clearTimeout(timer); if (this.abort === controller) this.abort = null; }
  }
  async refresh() {
    if (!this.available || !this.visible || !this.key || !this.endpoint || this.busy) return;
    this.busy = true; this.paint(); const generation = this.generation;
    try {
      const data = await this.request('status');
      if (generation !== this.generation) return;
      this.current = data.maintenance ?? null;
      if (!this.current?.available) this.message('Maintenance is no longer available. Controls are locked.');
      else if (!this.elements.notice.textContent || this.elements.notice.textContent === 'Locked') this.message('Operator connected. Commands require confirmed node acknowledgements.');
    } catch (error) {
      if (generation === this.generation) {
        this.current = null;
        this.message(error instanceof Error ? error.message : 'Control status unavailable');
      }
    } finally { if (generation === this.generation) { this.busy = false; this.paint(); } }
  }
  async command(command: string, enabled?: boolean, extra: Data = {}) {
    if (!this.available || !this.visible || !this.key || !this.current?.available || this.busy) return;
    this.busy = true; this.paint(); const generation = this.generation;
    this.message(command === 'maintenance-renew' ? 'Renewing diagnostic permissions…' : 'Pending acknowledgement…');
    try {
      const data = await this.request('commands', {...this.body(command, enabled), ...extra});
      if (generation !== this.generation) return;
      this.current = data.maintenance;
      this.message(command === 'maintenance-renew' ? 'Diagnostic permissions renewed.' : 'Confirmed by the node.');
    } catch (error) {
      if (generation === this.generation) this.message('Command unconfirmed: ' +
        (error instanceof Error ? error.message : 'Outcome unknown') + '. Refreshing actual state; command will not be retried.');
    } finally {
      if (generation === this.generation) { this.busy = false; this.paint(); void this.refresh(); }
    }
  }
  paint() {
    const c = this.current, e = this.elements;
    const other = !!c?.lease_owner && c.lease_owner !== this.clientId;
    const base = this.available && this.visible && !!this.key && !!c?.available && !this.busy && !other;
    e.ir.textContent = typeof c?.ir_enabled === 'boolean' ? c.ir_enabled ? 'ON · ESP confirmed' + (typeof c.ir_remaining_s === 'number' ? ' · ' + Math.ceil(c.ir_remaining_s) + ' s left' : '') : 'OFF · ESP confirmed' : 'UNKNOWN';
    e.detection.textContent = typeof c?.detection_enabled === 'boolean' ? c.detection_enabled ? 'ON · diagnostic only' : 'OFF' : 'UNKNOWN';
    e.lease.textContent = other ? 'Another operator controls the current session' :
      c?.lease_owner === this.clientId ? 'Detection permissions expire without renewal · ' + c.lease_remaining_s + ' s reported' : 'No diagnostic permissions active';
    e.irOn.disabled = !base || c?.ir_timeout_seconds !== 20 || !c?.capabilities?.ir?.can_enable || c?.ir_enabled === true;
    e.irOff.disabled = !base || !c?.capabilities?.ir?.can_disable || c?.ir_enabled === false;
    e.detectionOn.disabled = !base || !c?.capabilities?.detection?.can_enable || c?.detection_enabled === true;
    e.detectionOff.disabled = !base || !c?.capabilities?.detection?.can_disable || c?.detection_enabled === false;
    e.irReason.textContent = c?.capabilities?.ir?.reason || (c && c.ir_timeout_seconds !== 20 ? 'Update the node for the fixed 20-second IR test.' : '');
    e.detectionReason.textContent = c?.capabilities?.detection?.reason || '';
    e.irOn.title = c?.capabilities?.ir?.reason || '';
    e.detectionOn.title = c?.capabilities?.detection?.reason || '';
    e.unlock.disabled = !this.available || !this.visible || this.busy;
    e.lock.disabled = !this.key;
    this.editor?.paint();
  }
  close() {
    this.release(true); this.generation++; this.abort?.abort();
    clearInterval(this.poll); clearInterval(this.renewal); this.key = ''; this.elements.key.value = '';
  }
}
