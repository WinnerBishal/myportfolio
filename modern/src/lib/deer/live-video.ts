type Elements = {
  video: HTMLVideoElement; button: HTMLButtonElement;
  state: HTMLElement; detail: HTMLElement;
};
type Answer = { sdp: string; type: RTCSdpType; peer_id: string };

// mDNS hostnames are link-local and cannot be resolved across a tailnet.
// Keep ICE discovery open so authenticated browser checks can establish a
// peer-reflexive pair against the node's reachable candidates.
export function cameraOffer(description: RTCSessionDescriptionInit): RTCSessionDescriptionInit {
  const sdp = description.sdp ?? '';
  const lines = sdp.split(/\r?\n/);
  const candidates = lines.filter(line => line.startsWith('a=candidate:'));
  const concealedOnly = candidates.length > 0 && candidates.every(line => {
    const parts = line.trim().split(/\s+/);
    return parts[4]?.toLowerCase().endsWith('.local');
  });
  return {
    type: description.type,
    sdp: concealedOnly ? lines.filter(line => line !== 'a=end-of-candidates').join('\r\n') : sdp
  };
}

export class LiveVideoClient {
  elements: Elements;
  endpoint = '';
  enabled = false;
  wanted = false;
  peer: RTCPeerConnection | null = null;
  peerId: string | null = null;
  generation = 0;
  controller: AbortController | null = null;
  retryTimer: ReturnType<typeof setTimeout> | null = null;
  statsTimer: ReturnType<typeof setInterval> | null = null;
  connectTimer: ReturnType<typeof setTimeout> | null = null;
  retries = 0;
  lastFrames = 0;
  lastFrameAt = 0;
  checking = false;
  leaseTimer: ReturnType<typeof setInterval> | null = null;
  disconnectTimer: ReturnType<typeof setTimeout> | null = null;
  renewing = false;
  frameCallback: number | null = null;
  lastVideoTime = 0;
  lastIssue = '';

  constructor(elements: Elements) {
    this.elements = elements;
    elements.button.addEventListener('click', () => {
      this.wanted = !this.wanted;
      if (this.wanted) { this.retries = 0; void this.connect(); }
      else { this.close(); this.show('Stopped', 'Live viewing stopped.'); }
      this.controls();
    });
    this.controls();
  }

  show(state: string, detail: string) {
    this.elements.state.textContent = state;
    this.elements.detail.textContent = detail;
  }

  controls() {
    this.elements.button.textContent = this.wanted ? 'Stop viewing' : 'Watch live';
    this.elements.button.disabled = !this.enabled || !this.endpoint || typeof RTCPeerConnection === 'undefined';
    this.elements.button.setAttribute('aria-pressed', String(this.wanted));
  }

  context(endpoint: string, enabled: boolean) {
    if (endpoint === this.endpoint && enabled === this.enabled) return;
    this.close();
    this.endpoint = endpoint;
    this.enabled = enabled;
    this.controls();
    if (typeof RTCPeerConnection === 'undefined') {
      this.show('Unavailable', 'This browser does not support live video.');
    } else if (!enabled) {
      this.show('Not viewing', 'Live video is available in node diagnostics outside demo mode.');
    } else if (!endpoint) {
      this.show('Not configured', 'Configure the private node endpoint to watch live.');
    } else if (this.wanted) {
      void this.connect();
    } else {
      this.show('Ready to connect', 'Watch the camera without changing detection, recording, or the operating schedule.');
    }
  }

  async release(endpoint: string, id: string) {
    try {
      await fetch(endpoint + '/live/peers/' + encodeURIComponent(id), {
        method: 'DELETE', credentials: 'omit', keepalive: true, signal: AbortSignal.timeout(5000)
      });
    } catch {}
  }

  close() {
    this.generation++;
    this.controller?.abort(); this.controller = null;
    if (this.retryTimer !== null) clearTimeout(this.retryTimer);
    if (this.statsTimer !== null) clearInterval(this.statsTimer);
    if (this.connectTimer !== null) clearTimeout(this.connectTimer);
    if (this.leaseTimer !== null) clearInterval(this.leaseTimer);
    if (this.disconnectTimer !== null) clearTimeout(this.disconnectTimer);
    this.leaseTimer = this.disconnectTimer = null;
    if (this.frameCallback !== null) this.elements.video.cancelVideoFrameCallback?.(this.frameCallback);
    this.frameCallback = null;
    this.renewing = false;
    this.elements.video.onloadeddata = this.elements.video.ontimeupdate = null;
    this.retryTimer = this.statsTimer = this.connectTimer = null;
    const peer = this.peer; this.peer = null;
    const id = this.peerId; this.peerId = null;
    if (peer) { peer.onconnectionstatechange = null; peer.ontrack = null; peer.close(); }
    if (id) void this.release(this.endpoint, id);
    this.elements.video.srcObject = null;
    this.elements.video.hidden = true;
    this.lastFrames = 0; this.checking = false;
  }

  failed(message: string) {
    this.close();
    if (!this.wanted || !this.enabled) return;
    this.lastIssue = message;
    this.show('Reconnecting', message + ' Retrying automatically.');
    const delay = Math.min(30000, 3000 * 2 ** Math.min(this.retries++, 4));
    this.retryTimer = setTimeout(() => { this.retryTimer = null; void this.connect(); }, delay);
  }

  async gather(peer: RTCPeerConnection, signal: AbortSignal) {
    if (peer.iceGatheringState === 'complete') return;
    await new Promise<void>((resolve, reject) => {
      const finish = (error?: Error) => {
        clearTimeout(timer);
        peer.removeEventListener('icegatheringstatechange', changed);
        signal.removeEventListener('abort', aborted);
        error ? reject(error) : resolve();
      };
      const changed = () => { if (peer.iceGatheringState === 'complete') finish(); };
      const aborted = () => finish(new Error('Viewing cancelled'));
      const timer = setTimeout(() => finish(new Error('Video connection setup timed out')), 8000);
      peer.addEventListener('icegatheringstatechange', changed);
      signal.addEventListener('abort', aborted, { once: true });
      if (signal.aborted) aborted();
      else changed();
    });
  }

  async connect() {
    if (!this.enabled || !this.endpoint || !this.wanted || this.peer) return;
    const generation = this.generation;
    this.lastLeaseAt = 0;
    const endpoint = this.endpoint;
    const controller = new AbortController(); this.controller = controller;
    const peer = new RTCPeerConnection({ iceServers: [] }); this.peer = peer;
    this.show('Connecting', 'Opening the private camera feed…');
    this.connectTimer = setTimeout(() => {
      if (generation === this.generation) this.failed('Video connection timed out. Check Tailscale access.');
    }, 25000);
    peer.addTransceiver('video', { direction: 'recvonly' });
    peer.ontrack = (event) => {
      if (generation !== this.generation) return;
      this.elements.video.srcObject = event.streams[0] ?? new MediaStream([event.track]);
      // A display:none video can suspend browser decoding. Keep its renderer active
      // while the status text distinguishes connection from actual frame progress.
      this.elements.video.hidden = false;
      this.lastVideoTime = this.elements.video.currentTime;
      const progress = () => {
        if (generation !== this.generation) return;
        if (this.elements.video.readyState >= 2 && this.elements.video.currentTime !== this.lastVideoTime) {
          this.lastVideoTime = this.elements.video.currentTime;
          this.markLive();
        }
      };
      this.elements.video.onloadeddata = this.elements.video.ontimeupdate = progress;
      this.watchFrames(generation);
      void this.elements.video.play().catch(() => {
        if (generation !== this.generation) return;
        this.elements.video.hidden = false;
        this.elements.detail.textContent = 'Use the video play control to start playback.';
      });
    };
    peer.onconnectionstatechange = () => {
      if (generation !== this.generation) return;
      if (peer.connectionState === 'connected') {
        if (this.disconnectTimer !== null) clearTimeout(this.disconnectTimer);
        this.disconnectTimer = null;
        this.lastFrameAt = performance.now();
        if (this.statsTimer !== null) clearInterval(this.statsTimer);
        this.statsTimer = setInterval(() => void this.stats(generation), 2000);
        if (this.elements.state.textContent !== 'Live') {
          this.show('Receiving', 'Waiting for the first camera frame…' +
            (this.lastIssue ? ' Previous interruption: ' + this.lastIssue : ''));
        }
      } else if (peer.connectionState === 'disconnected') {
        // ICE disconnection can recover on its own; do not tear down immediately.
        if (this.disconnectTimer === null) this.disconnectTimer = setTimeout(() => {
          this.disconnectTimer = null;
          if (generation === this.generation && peer.connectionState === 'disconnected')
            this.failed('Camera connection did not recover.');
        }, 12000);
      } else if (['failed', 'closed'].includes(peer.connectionState)) {
        this.failed('Camera connection interrupted.');
      }
    };
    try {
      await peer.setLocalDescription(await peer.createOffer());
      await this.gather(peer, controller.signal);
      const response = await fetch(endpoint + '/live/offer', {
        method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        credentials: 'omit', cache: 'no-store', body: JSON.stringify(cameraOffer(peer.localDescription!)),
        signal: controller.signal
      });
      const answer = await response.json();
      if (!response.ok) throw new Error(answer.error?.message || 'Camera service unavailable');
      if (answer.type !== 'answer' || typeof answer.sdp !== 'string' || !/^[a-f0-9]{32}$/.test(answer.peer_id))
        throw new Error('Invalid camera connection response');
      if (generation !== this.generation) { void this.release(endpoint, answer.peer_id); return; }
      this.peerId = (answer as Answer).peer_id;
      await peer.setRemoteDescription({ type: answer.type, sdp: answer.sdp });
      if (generation !== this.generation) return;
      // Renew independently of getStats(), decoding counters and media playback.
      this.lastLeaseAt = performance.now();
      this.leaseTimer = setInterval(() => void this.renewLease(generation), 10000);
    } catch (error) {
      if (generation === this.generation) this.failed(error instanceof Error ? error.message : 'Camera unavailable.');
    }
  }

  markLive(fps?: number) {
    this.lastFrameAt = performance.now();
    this.retries = 0;
    if (this.connectTimer !== null) clearTimeout(this.connectTimer);
    this.connectTimer = null;
    this.elements.video.hidden = false;
    const detail = 'Private camera feed' + (typeof fps === 'number' ? ' · ' + fps.toFixed(1) + ' FPS' : '');
    if (this.elements.state.textContent !== 'Live' || typeof fps === 'number') this.show('Live', detail);
  }

  watchFrames(generation: number) {
    const video = this.elements.video;
    if (!video.requestVideoFrameCallback) return;
    this.frameCallback = video.requestVideoFrameCallback(() => {
      if (generation !== this.generation) return;
      this.frameCallback = null;
      this.markLive();
      this.watchFrames(generation);
    });
  }

  async renewLease(generation: number) {
    if (this.renewing || !this.peerId || !this.peer || generation !== this.generation) return;
    this.renewing = true;
    try {
      const response = await fetch(this.endpoint + '/live/peers/' + this.peerId, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        credentials: 'omit', body: '{}', signal: AbortSignal.timeout(5000)
      });
      if (generation !== this.generation) return;
      if (response.status === 404) { this.failed('Viewer session expired.'); return; }
      if (!response.ok) throw new Error('Viewer renewal unavailable');
      this.lastLeaseAt = performance.now();
    } catch {
      // A temporary HTTP problem is not evidence that the media path failed.
      // Retry on the next independent tick; a real expiry returns 404 or ends media.
      if (generation === this.generation) this.lastIssue = 'Viewer renewal temporarily unavailable.';
    } finally { if (generation === this.generation) this.renewing = false; }
  }

  async stats(generation: number) {
    if (this.checking || !this.peer || generation !== this.generation) return;
    this.checking = true;
    try {
      let frames = 0, fps: number | undefined;
      try {
        const report = await this.peer.getStats();
        if (generation !== this.generation) return;
        report.forEach((item) => {
          if (item.type === 'inbound-rtp' && (item.kind ?? item.mediaType) === 'video') {
            frames += item.framesDecoded ?? 0;
            fps = item.framesPerSecond;
          }
        });
      } catch {
        if (generation !== this.generation) return;
        // Playback events and presented-frame callbacks still measure progress.
      }
      try {
        const quality = this.elements.video.getVideoPlaybackQuality?.();
        if (quality) frames = Math.max(frames, quality.totalVideoFrames);
      } catch {}
      const currentTime = this.elements.video.currentTime;
      if (frames > this.lastFrames ||
          (this.elements.video.readyState >= 2 && currentTime !== this.lastVideoTime)) {
        this.lastFrames = frames;
        this.lastVideoTime = currentTime;
        this.markLive(fps);
      } else if (performance.now() - this.lastFrameAt > 12000) {
        this.failed('Camera frames stopped arriving.');
      }
    } finally { if (generation === this.generation) this.checking = false; }
  }
  lastLeaseAt = 0;
}
