import test from 'node:test';
import assert from 'node:assert/strict';
import { isValidSchedule, predict, scheduleTimeline } from '../src/lib/deer/schedule.ts';

const epoch = Date.UTC(2026,11,4,0,0,0);
const plan = {id:'bench10',revision:1,timing:'once',duration_seconds:600,
  active_windows:[{start_seconds:0,end_seconds:300},{start_seconds:420,end_seconds:600}]};
const report = (extra={}) => ({schema_version:2,schedule:structuredClone(plan),pending:null,
  control_mode:'RUNNING',time_trusted:true,storage_ok:true,enabled:true,timezone:'UTC',
  version:'bench10:1',execution:{id:'0011223344556677',start_epoch_utc:epoch/1000},...extra});

test('one-shot windows have exact boundaries and completion is not shutdown',()=>{
  const r=report();
  assert.equal(predict(r,epoch).state,'SCHEDULED_ACTIVE');
  assert.equal(predict(r,epoch+300000).state,'SCHEDULED_SLEEP');
  assert.equal(predict(r,epoch+420000).nextAction,'complete');
  assert.equal(predict(r,epoch+600000).state,'COMPLETE');
  assert.equal(predict(r,epoch+600000).nextAt,null);
});
test('installed plans render before activation without inventing an execution',()=>{
  const r=report({control_mode:'HOLD',execution:{id:'',start_epoch_utc:0},enabled:false});
  assert.ok(isValidSchedule(r));
  assert.equal(predict(r,epoch).state,'HOLD');
  const timeline=scheduleTimeline(r,epoch);
  assert.equal(timeline.relative,true);
  assert.deepEqual(timeline.segments.map(s=>s.active),[true,false,true]);
});
test('maintenance, recovery and completed states have no automatic transitions',()=>{
  for(const mode of ['MAINTENANCE','RECOVERY_HOLD','COMPLETE']){
    assert.equal(predict(report({control_mode:mode}),epoch).state,mode);
    assert.equal(predict(report({control_mode:mode}),epoch).nextAt,null);
  }
});
test('daily plans repeat on UTC boundaries',()=>{
  const r=report({schedule:{...plan,timing:'daily',duration_seconds:86400,
    active_windows:[{start_seconds:0,end_seconds:3600},{start_seconds:82800,end_seconds:86400}]}});
  assert.equal(predict(r,epoch+3600000).state,'SCHEDULED_SLEEP');
  assert.equal(predict(r,epoch+82800000).nextAt,epoch+90000000);
  assert.equal(predict(r,epoch+86400000).state,'SCHEDULED_ACTIVE');
  const always=report({schedule:{...r.schedule,active_windows:[{start_seconds:0,end_seconds:86400}]}});
  assert.equal(predict(always,epoch+5000).nextAt,null);
});
test('invalid plans and untrusted running time cannot produce predictions',()=>{
  assert.equal(isValidSchedule(report({schedule:{...plan,revision:true}})),false);
  assert.equal(isValidSchedule(report({schedule:{...plan,active_windows:[{start_seconds:0,end_seconds:700}]}})),false);
  assert.equal(isValidSchedule(report({execution:{id:'',start_epoch_utc:0}})),false);
  assert.equal(predict(report({time_trusted:false}),epoch).state,'UNKNOWN_SCHEDULE');
});
test('legacy published UTC schedules still work',()=>{
  const legacy={timezone:'UTC',version:'legacy',enabled:true,boot_grace_s:0,
    windows:[{start_utc:'00:00',end_utc:'01:00'}]};
  assert.ok(isValidSchedule(legacy));
  assert.equal(predict(legacy,epoch+1000).state,'SCHEDULED_ACTIVE');
});
