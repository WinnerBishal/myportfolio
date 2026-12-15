import test from 'node:test';
import assert from 'node:assert/strict';
import { LiveVideoClient, cameraOffer } from '../src/lib/deer/live-video.ts';

class Element {
  textContent = ''; disabled = false; hidden = true; srcObject = null; listeners = {}; currentTime = 0; readyState = 0;
  setAttribute() {}
  addEventListener(name, fn) { this.listeners[name] = fn; }
  play() { return Promise.resolve(); }
}
class Peer {
  static instances = [];
  connectionState = 'new'; iceGatheringState = 'complete'; directions = []; closed = false;
  constructor(config) { this.config = config; Peer.instances.push(this); }
  addTransceiver(kind, options) { this.directions.push([kind, options.direction]); }
  createOffer() { return Promise.resolve({ type: 'offer', sdp: 'test-video' }); }
  setLocalDescription(description) { this.localDescription = description; return Promise.resolve(); }
  setRemoteDescription(description) { this.remoteDescription = description; return Promise.resolve(); }
  addEventListener() {}
  removeEventListener() {}
  close() { this.closed = true; }
}
function elements() { return { video: new Element(), button: new Element(), state: new Element(), detail: new Element() }; }
const flush = () => new Promise(resolve => setImmediate(resolve));

test('viewer negotiates receive-only video without operation commands and releases on stop', async () => {
  const originalFetch = globalThis.fetch, originalPeer = globalThis.RTCPeerConnection;
  const calls = [];
  globalThis.RTCPeerConnection = Peer;
  globalThis.fetch = async (url, options) => {
    calls.push([url, options]);
    return { ok: true, json: async () => ({ type: 'answer', sdp: 'test-answer', peer_id: 'a'.repeat(32) }) };
  };
  const el = elements(), client = new LiveVideoClient(el);
  try {
    client.context('https://node.example/api/v1', true);
    client.wanted = true;
    await client.connect();
    const peer = client.peer;
    assert.deepEqual(peer.directions, [['video', 'recvonly']]);
    assert.deepEqual(peer.config, { iceServers: [] });
    assert.equal(calls[0][0], 'https://node.example/api/v1/live/offer');
    assert.equal(calls[0][1].credentials, 'omit');
    assert.equal(client.peerId, 'a'.repeat(32));
    client.context('https://node.example/api/v1', false);
    await flush();
    assert.equal(peer.closed, true);
    assert.equal(el.video.srcObject, null);
    assert.equal(el.video.hidden, true);
    assert.equal(client.wanted, true, 'visibility pause preserves viewing intent');
    assert.equal(calls[1][1].method, 'DELETE');
    assert.ok(calls.every(([url]) => url.includes('/live/')));
    assert.ok(!calls.some(([url]) => /schedule|control|maintenance/.test(url)));
  } finally {
    client.wanted = false; client.close();
    globalThis.fetch = originalFetch; globalThis.RTCPeerConnection = originalPeer;
  }
});

test('offline video retries and hiding cancels retry without retaining stale frames', async () => {
  const originalFetch = globalThis.fetch, originalPeer = globalThis.RTCPeerConnection;
  globalThis.RTCPeerConnection = Peer;
  globalThis.fetch = async () => { throw new Error('Node offline'); };
  const el = elements(), client = new LiveVideoClient(el);
  try {
    client.context('https://node.example/api/v1', true);
    client.wanted = true;
    await client.connect();
    assert.equal(el.state.textContent, 'Reconnecting');
    assert.notEqual(client.retryTimer, null);
    assert.equal(el.video.hidden, true);
    client.context('https://node.example/api/v1', false);
    assert.equal(client.retryTimer, null);
    assert.equal(client.peer, null);
    assert.equal(el.button.disabled, true);
  } finally {
    client.wanted = false; client.close();
    globalThis.fetch = originalFetch; globalThis.RTCPeerConnection = originalPeer;
  }
});

test('mDNS-only browser offers keep discovery open for peer-reflexive connectivity', () => {
  const sdp = 'v=0\r\na=ice-ufrag:secret\r\na=candidate:1 1 udp 123 browser-private.local 5000 typ host\r\na=end-of-candidates\r\n';
  const offer = cameraOffer({ type: 'offer', sdp });
  assert.equal(offer.type, 'offer');
  assert.ok(!offer.sdp.includes('a=end-of-candidates'));
  assert.ok(offer.sdp.includes('browser-private.local'));
  assert.ok(offer.sdp.includes('a=ice-ufrag:secret'));
  const numeric = sdp.replace('browser-private.local', '100.100.100.1');
  assert.equal(cameraOffer({ type: 'offer', sdp: numeric }).sdp, numeric);
  const mixed = sdp.replace('a=end-of-candidates', 'a=candidate:2 1 udp 123 203.0.113.1 5001 typ srflx\r\na=end-of-candidates');
  assert.equal(cameraOffer({ type: 'offer', sdp: mixed }).sdp, mixed);
});

test('video renderer stays active while live status waits for decoded frames', async () => {
  const originalFetch = globalThis.fetch, originalPeer = globalThis.RTCPeerConnection, originalStream = globalThis.MediaStream;
  globalThis.RTCPeerConnection = Peer;
  globalThis.MediaStream = class { constructor(tracks) { this.tracks = tracks; } };
  globalThis.fetch = async () => ({ ok: true, json: async () => ({ type: 'answer', sdp: 'answer', peer_id: 'b'.repeat(32) }) });
  const el = elements(), client = new LiveVideoClient(el);
  try {
    client.context('https://node.example/api/v1', true);
    client.wanted = true;
    await client.connect();
    client.peer.ontrack({ streams: [], track: {} });
    await flush();
    assert.equal(el.video.hidden, false, 'the renderer must be visible to avoid decoder suspension');
    assert.notEqual(el.state.textContent, 'Live', 'a signaled track alone is not live video');
    client.peer.getStats = async () => new Map([['video', {
      type: 'inbound-rtp', mediaType: 'video', framesDecoded: 2, framesPerSecond: 10
    }]]);
    client.lastFrameAt = performance.now();
    await client.stats(client.generation);
    assert.equal(el.video.hidden, false);
    assert.equal(el.state.textContent, 'Live');
  } finally {
    client.wanted = false; client.close();
    globalThis.fetch = originalFetch; globalThis.RTCPeerConnection = originalPeer; globalThis.MediaStream = originalStream;
  }
});

test('temporary stats and lease errors preserve a healthy media peer', async () => {
  const originalFetch = globalThis.fetch, originalPeer = globalThis.RTCPeerConnection;
  globalThis.RTCPeerConnection = Peer;
  globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => ({ type: 'answer', sdp: 'answer', peer_id: 'c'.repeat(32) }) });
  const el = elements(), client = new LiveVideoClient(el);
  try {
    client.context('https://node.example/api/v1', true); client.wanted = true;
    await client.connect();
    const peer = client.peer, generation = client.generation;
    peer.getStats = async () => { throw new Error('Temporary browser stats failure'); };
    client.lastFrameAt = performance.now();
    el.video.readyState = 4; el.video.currentTime = 1;
    await client.stats(generation);
    assert.equal(client.peer, peer); assert.equal(el.state.textContent, 'Live');
    globalThis.fetch = async () => { throw new Error('Temporary HTTP failure'); };
    await client.renewLease(generation);
    assert.equal(client.peer, peer); assert.equal(peer.closed, false);
    assert.notEqual(client.leaseTimer, null, 'renewal retries remain scheduled independently');
    globalThis.fetch = async () => ({ ok: true, status: 200 });
    await client.renewLease(generation);
    assert.ok(client.lastLeaseAt > 0);
  } finally {
    client.wanted = false; client.close();
    globalThis.fetch = originalFetch; globalThis.RTCPeerConnection = originalPeer;
  }
});

test('brief disconnected state gets recovery time and an expired session still reconnects', async () => {
  const originalFetch = globalThis.fetch, originalPeer = globalThis.RTCPeerConnection;
  globalThis.RTCPeerConnection = Peer;
  globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => ({ type: 'answer', sdp: 'answer', peer_id: 'd'.repeat(32) }) });
  const el = elements(), client = new LiveVideoClient(el);
  try {
    client.context('https://node.example/api/v1', true); client.wanted = true;
    await client.connect();
    const peer = client.peer;
    peer.connectionState = 'disconnected'; peer.onconnectionstatechange();
    assert.equal(client.peer, peer); assert.equal(peer.closed, false);
    assert.notEqual(client.disconnectTimer, null);
    peer.connectionState = 'connected'; peer.onconnectionstatechange();
    assert.equal(client.disconnectTimer, null);
    globalThis.fetch = async () => ({ ok: false, status: 404 });
    await client.renewLease(client.generation);
    assert.equal(client.peer, null); assert.equal(peer.closed, true);
    assert.equal(el.state.textContent, 'Reconnecting');
  } finally {
    client.wanted = false; client.close();
    globalThis.fetch = originalFetch; globalThis.RTCPeerConnection = originalPeer;
  }
});
