import { $, api, setupForm } from './common.js';
import { startSession } from './session.js';
import { createThread } from './thread.js';

const list = $('#user-list');
const search = $('#search');
const noUsers = $('#no-users');

const users = new Map(); // id -> { user, item, button, preview, badge }

const { me, socket } = startSession();
const thread = createThread({
  socket,
  meId: me.id,
  onRead(peerId) {
    socket.emit('message:read', { from: peerId });
    const entry = users.get(peerId);
    if (!entry) return;
    entry.user.unread = 0;
    updateEntry(entry);
  },
});

// ---- User list -----------------------------------------------------------

function createEntry(user) {
  const item = document.createElement('li');
  const button = document.createElement('button');
  const [name, badge, preview] = ['name', 'badge', 'muted'].map((className) => {
    const span = document.createElement('span');
    span.className = className;
    return span;
  });
  name.textContent = user.fullName;
  button.title = `${user.fullName} (${user.username})`;
  button.append(name, badge, preview);
  button.addEventListener('click', () => { location.hash = user.id; });
  item.append(button);
  return { user, item, button, preview, badge };
}

function updateEntry({ user, button, preview, badge }) {
  const prefix = user.lastSenderId === me.id ? 'You: ' : '';
  preview.textContent = user.lastMessage ? prefix + user.lastMessage : user.username;
  badge.textContent = user.unread > 99 ? '99+' : user.unread;
  badge.hidden = !user.unread;
  badge.setAttribute('aria-label', `${badge.textContent} unread`);
  button.setAttribute('aria-current', user.id === thread.peerId);
}

function filterList() {
  const term = search.value.trim().toLowerCase();
  let visible = 0;
  for (const { user, item } of users.values()) {
    const matches = `${user.fullName}\n${user.username}`.toLowerCase().includes(term);
    item.hidden = !matches;
    if (matches) visible++;
  }
  $('#user-count').textContent = `(${users.size})`;
  noUsers.textContent = users.size ? 'No matching users.' : 'No users yet. Create the first one.';
  noUsers.hidden = visible > 0;
}

async function loadUsers() {
  try {
    const rows = await api('/api/users');
    users.clear();
    for (const user of rows) users.set(user.id, createEntry(user));
    users.forEach(updateEntry);
    list.replaceChildren(...[...users.values()].map((entry) => entry.item));
    filterList();
    showSelected();
  } catch (error) {
    noUsers.textContent = error.message;
    noUsers.hidden = false;
  }
}

// ---- Conversations -------------------------------------------------------

/**
 * Shows the conversation named in the address (/admin#12). Keeping it there
 * makes the browser's Back, Forward and Refresh buttons work.
 */
function showSelected() {
  const entry = users.get(Number(location.hash.slice(1)));
  const previous = users.get(thread.peerId);

  // Browser Back must not leave a password reset open for the wrong person.
  if (entry !== previous) $('#password-dialog').close();
  $('#placeholder').hidden = Boolean(entry);
  $('#thread').hidden = !entry;
  $('.dashboard').classList.toggle('conversation-open', Boolean(entry));

  if (!entry) {
    thread.close();
  } else if (entry.user.id !== thread.peerId) {
    $('#peer-name').textContent = entry.user.fullName;
    $('#peer-username').textContent = entry.user.username;
    thread.open(entry.user.id, `/api/users/${entry.user.id}/messages`);
  }
  if (previous) updateEntry(previous);
  if (entry) updateEntry(entry);
}

function receive(message) {
  const isMine = message.senderId === me.id;
  const peerId = isMine ? message.receiverId : message.senderId;
  const entry = users.get(peerId);
  if (!entry) return loadUsers(); // created in another tab

  entry.user.lastMessage = message.content.slice(0, 80);
  entry.user.lastSenderId = message.senderId;
  if (!isMine) entry.user.unread++;
  // Moving only this row avoids redrawing the whole list.
  if (list.firstElementChild !== entry.item) list.prepend(entry.item);
  updateEntry(entry);
  if (peerId === thread.peerId) thread.receive(message);
}

// Runs on the first connection and after every reconnect.
socket.on('connect', () => {
  loadUsers();
  thread.refresh();
});
socket.on('message:new', receive);
addEventListener('hashchange', showSelected);
search.addEventListener('input', filterList);
$('#close-thread').addEventListener('click', () => { location.hash = ''; });

// ---- Dialogs -------------------------------------------------------------

function setupDialog(dialog, openButton, action) {
  const form = $('form', dialog);
  openButton.addEventListener('click', () => {
    form.reset();
    dialog.showModal();
  });
  $('.cancel', dialog).addEventListener('click', () => dialog.close());
  setupForm(form, async (input) => {
    await action(input);
    dialog.close();
  });
}

setupDialog($('#user-dialog'), $('#new-user'), async (input) => {
  const user = await api('/api/users', input);
  const entry = createEntry(user);
  users.set(user.id, entry);
  updateEntry(entry);
  list.prepend(entry.item);
  search.value = '';
  filterList();
  location.hash = user.id;
});

setupDialog($('#password-dialog'), $('#reset-password'), (input) =>
  api(`/api/users/${thread.peerId}/password`, input));
