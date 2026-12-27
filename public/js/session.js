import { $, api } from './common.js';
import { io } from './socket.io.js';

/** Sets up what both chat pages share: who is logged in, live connection, logout. */
export function startSession() {
  const me = JSON.parse($('#me-data').textContent);
  $('#me').textContent = me.fullName;

  const status = $('#connection');
  const socket = io({ transports: ['websocket', 'polling'], tryAllTransports: true });

  socket.on('connect', () => { status.textContent = ''; });
  socket.on('disconnect', (reason) => {
    // The server only does this when the session has ended.
    if (reason === 'io server disconnect') location.replace('/');
    else status.textContent = 'Reconnecting…';
  });
  socket.on('connect_error', (error) => {
    if (error.message === 'unauthorized') location.replace('/');
    else status.textContent = 'Reconnecting…';
  });

  $('#logout').addEventListener('click', async () => {
    try {
      await api('/api/logout', {});
      location.replace('/');
    } catch (error) {
      status.textContent = error.message;
    }
  });

  return { me, socket };
}
