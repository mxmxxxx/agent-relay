// Each event contains a full state snapshot. A slow dashboard only needs the newest one.
export function createStateStream(snapshot) {
  const clients = new Map();
  let latest;

  function frame() {
    return 'event: state\ndata: ' + JSON.stringify(snapshot()) + '\n\n';
  }

  function send(client, state, message) {
    state.pending = false;
    if (!client.write(message)) {
      state.blocked = true;
      client.once('drain', state.onDrain);
    }
  }

  return {
    connect(client) {
      const state = {blocked:false, pending:false};
      state.onDrain = () => {
        state.blocked = false;
        if (state.pending && clients.has(client)) send(client, state, latest ??= frame());
      };
      clients.set(client, state);
      const beat = setInterval(() => {
        if (!state.blocked) send(client, state, ': heartbeat\n\n');
      }, 15000);
      beat.unref();
      client.once('close', () => {
        clearInterval(beat);
        client.removeListener('drain', state.onDrain);
        clients.delete(client);
        if (!clients.size) latest = undefined;
      });
      send(client, state, 'retry: 1000\n' + frame());
    },
    publish() {
      latest = undefined;
      for (const [client, state] of clients) {
        if (state.blocked) state.pending = true;
        else send(client, state, latest ??= frame());
      }
    },
    close() {
      for (const client of clients.keys()) client.destroy();
      clients.clear();
      latest = undefined;
    }
  };
}
