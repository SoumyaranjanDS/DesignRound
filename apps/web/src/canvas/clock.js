/**
 * Synchronized client clock using serverOffset (in ms) so all client timestamps
 * follow: t = performance.now() - serverOffset.
 */
export function createSyncedClock() {
  let serverOffset = performance.now() - Date.now();
  let intervalId = null;

  function now() {
    return Math.round(performance.now() - serverOffset);
  }

  function getOffset() {
    return serverOffset;
  }

  function syncWithSocket(socket) {
    if (!socket || !socket.connected) return;
    const t0 = performance.now();
    socket.emit('ping:sync', (res) => {
      if (!res || typeof res.serverTime !== 'number') return;
      const t1 = performance.now();
      const localMid = (t0 + t1) / 2;
      serverOffset = localMid - res.serverTime;
    });
  }

  function attachSocket(socket) {
    if (!socket) return () => {};
    const onConnect = () => syncWithSocket(socket);
    socket.on('connect', onConnect);
    if (socket.connected) {
      syncWithSocket(socket);
    }
    intervalId = setInterval(() => syncWithSocket(socket), 60_000);

    return () => {
      socket.off('connect', onConnect);
      if (intervalId) {
        clearInterval(intervalId);
        intervalId = null;
      }
    };
  }

  return {
    now,
    getOffset,
    syncWithSocket,
    attachSocket,
  };
}
