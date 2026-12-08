async function joinVirtualBrowser(videoEl) {
  const pc = new RTCPeerConnection();
  const controlChannel = pc.createDataChannel('remote-control');

  pc.addTransceiver('video', { direction: 'recvonly' });
  pc.addTransceiver('audio', { direction: 'recvonly' });

  pc.ontrack = (e) => {
    if (e.track.kind === 'video') videoEl.srcObject = e.streams[0];
  };

  // Forward mouse & keyboard events to the cloud browser
  videoEl.addEventListener('mousemove', (e) => {
    if (controlChannel.readyState !== 'open') return;
    const rect = videoEl.getBoundingClientRect();
    const x = ((e.clientX - rect.left) / rect.width) * 1280;
    const y = ((e.clientY - rect.top) / rect.height) * 720;
    controlChannel.send(JSON.stringify({ type: 'mousemove', x, y }));
  });

  videoEl.addEventListener('click', () => {
    if (controlChannel.readyState === 'open') {
      controlChannel.send(JSON.stringify({ type: 'click' }));
    }
  });

  window.addEventListener('keydown', (e) => {
    if (document.activeElement.tagName === 'INPUT') return;
    if (controlChannel.readyState === 'open') {
      controlChannel.send(JSON.stringify({ type: 'type', text: e.key }));
    }
  });

  const offer = await pc.createOffer();
  await pc.setLocalDescription(offer);

  const res = await fetch('/api/virtual-browser/offer', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ sdp: pc.localDescription.sdp, type: pc.localDescription.type })
  });
  const answer = await res.json();
  await pc.setRemoteDescription(answer);
}
