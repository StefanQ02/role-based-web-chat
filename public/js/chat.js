import { $ } from './common.js';
import { startSession } from './session.js';
import { createThread } from './thread.js';

const { me, socket } = startSession();
const thread = createThread({ socket, meId: me.id });
$('#admin-name').textContent = me.admin.fullName;

// Runs on the first connection and after every reconnect.
socket.on('connect', () => {
  if (thread.peerId === null) thread.open(me.admin.id, '/api/messages');
  else thread.refresh();
});
socket.on('message:new', thread.receive);
