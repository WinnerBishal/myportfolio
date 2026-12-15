import test from 'node:test';
import assert from 'node:assert/strict';
import { LiveVideoClient, cameraOffer } from '../src/lib/deer/live-video.ts';

class Element {
  textContent = ''; disabled = false; hidden = true; srcObject = null; listeners = {};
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

test('video stays hidden until decoded frames arrive', async () => {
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
    assert.equal(el.video.hidden, true, 'a signaled track alone is not live video');
    client.peer.getStats = async () => new Map([['video', {
      type: 'inbound-rtp', mediaType: 'video', framesDecoded: 2, framesPerSecond: 10
    }]]);
    client.lastFrameAt = Date.now();
    await client.stats(client.generation);
    assert.equal(el.video.hidden, false);
    assert.equal(el.state.textContent, 'Live');
  } finally {
    client.wanted = false; client.close();
    globalThis.fetch = originalFetch; globalThis.RTCPeerConnection = originalPeer; globalThis.MediaStream = originalStream;
  }
});
