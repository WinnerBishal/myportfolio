
import test from 'node:test';
import assert from 'node:assert/strict';
import {makePlan,parseClock} from '../src/lib/deer/schedule-editor.ts';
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
