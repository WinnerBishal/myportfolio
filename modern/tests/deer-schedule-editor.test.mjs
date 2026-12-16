
import test from 'node:test';
import assert from 'node:assert/strict';
import {makePlan,parseClock,clockInput,forecastStorage} from '../src/lib/deer/schedule-editor.ts';
import {predict,scheduleTimeline,centralBoundary} from '../src/lib/deer/schedule.ts';
test('local editor splits midnight, merges adjacent spans and rejects overlapping windows',()=>{
  const p=makePlan('field',2,true,0,[[23*3600,2*3600],[6*3600,9*3600]]);
  assert.equal(p.timezone,'America/Chicago');
  assert.deepEqual(p.active_windows,[{start_seconds:0,end_seconds:7200},{start_seconds:21600,end_seconds:32400},{start_seconds:82800,end_seconds:86400}]);
  assert.throws(()=>makePlan('field',2,true,0,[[0,500],[400,600]]),/overlap/);
  assert.equal(makePlan('field',2,true,0,[[0,500],[500,600]]).active_windows.length,1);
  assert.equal(parseClock('24:00'),86400);assert.throws(()=>parseClock('24:01'));
  assert.throws(()=>makePlan('bad name',2,true,0,[[0,600]]));
});
test('one-time tests begin and finish active and preserve elapsed timing',()=>{
  const p=makePlan('test',3,false,10,[[0,300],[420,600]]);
  assert.equal(p.timezone,undefined);assert.equal(p.duration_seconds,600);
  assert.throws(()=>makePlan('test',3,false,10,[[60,600]]),/begin/);
  assert.throws(()=>makePlan('test',3,false,10,[[0,300]]),/finish/);
});
const report=(plan)=>({schema_version:2,schedule:plan,control_mode:'RUNNING',time_trusted:true,storage_ok:true,execution:{id:'a'.repeat(16),start_epoch_utc:1767225600}});
test('Chicago schedule predicts the same wall hours in winter and summer',()=>{
  const r=report(makePlan('field',2,true,0,[[21600,32400]]));
  for(const [now,next] of [['2026-01-15T13:00:00Z','2026-01-15T15:00:00Z'],['2026-07-15T12:00:00Z','2026-07-15T14:00:00Z']]){
    const p=predict(r,Date.parse(now));assert.equal(p.state,'SCHEDULED_ACTIVE');assert.equal(p.nextAt,Date.parse(next));
  }
});
test('DST days have 23/25 hour timelines; missing/repeated times have explicit policies',()=>{
  const r=report(makePlan('field',2,true,0,[[21600,32400]]));
  assert.equal(scheduleTimeline(r,Date.parse('2026-03-08T18:00Z')).end-scheduleTimeline(r,Date.parse('2026-03-08T18:00Z')).start,23*3600000);
  assert.equal(scheduleTimeline(r,Date.parse('2026-11-01T18:00Z')).end-scheduleTimeline(r,Date.parse('2026-11-01T18:00Z')).start,25*3600000);
  assert.equal(centralBoundary(Date.UTC(2026,2,8,2,30)),Date.parse('2026-03-08T08:30Z'));
  assert.equal(centralBoundary(Date.UTC(2026,10,1,1,30)),Date.parse('2026-11-01T06:30Z'));
});

test('AM/PM inputs distinguish noon, midnight and evening',()=>{
  assert.equal(parseClock('12:00 AM'),0);assert.equal(parseClock('12:00 PM'),43200);
  assert.equal(parseClock('6:30 pm'),66600);assert.equal(clockInput(21600),'6:00 AM');
  assert.equal(clockInput(64800),'6:00 PM');assert.throws(()=>parseClock('13:00 PM'));
});
const deer={mode:'deer',pre_seconds:10,post_seconds:15},all={mode:'all',pre_seconds:0,post_seconds:0};
test('per-window settings survive midnight splitting and adjacent mode changes',()=>{
  const plan=makePlan('field',4,true,0,[[82800,7200,deer],[21600,32400,all]],10000);
  assert.equal(plan.reserve_mb,10000);assert.equal(plan.active_windows[0].recording.mode,'deer');
  assert.equal(plan.active_windows.at(-1).recording.mode,'deer');
  const adjacent=makePlan('field',4,false,10,[[0,300,deer],[300,600,all]],10000);
  assert.equal(adjacent.active_windows.length,2);
  assert.equal(predict(report(adjacent),1767225600000).state,'SCHEDULED_ACTIVE');
  assert.throws(()=>makePlan('field',4,true,0,[[0,3600,{...deer,pre_seconds:61}]],10000));
});
test('storage forecast includes deer buffers, full recording and DST duration',()=>{
  const plan=makePlan('field',4,true,0,[[0,3600,deer],[3600,7200,all]],10000);
  const result=forecastStorage(plan,1000000,.1,6,'2026-12-16');
  assert.equal(result.windows[0].expected,(360+6*25)*1000000*1.1);
  assert.equal(result.windows[1].expected,3600*1000000*1.1);
  assert.ok(result.expected<=result.full);
  const day=makePlan('day',4,true,0,[[0,86400,all]],10000);
  assert.equal(forecastStorage(day,1,0,0,'2026-03-08').windows[0].seconds,23*3600);
  assert.equal(forecastStorage(day,1,0,0,'2026-11-01').windows[0].seconds,25*3600);
  assert.throws(()=>forecastStorage(day,0,.1,6,'2026-01-01'));
});

test('storage forecast does not double-count spring-shifted overlapping windows',()=>{
  const p=makePlan('spring',4,true,0,[[5400,9000,deer],[10800,14400,all]],10000);
  const f=forecastStorage(p,1,.1,0,'2026-03-08');
  assert.deepEqual(f.windows.map(w=>w.seconds),[3600,1800]);
});
