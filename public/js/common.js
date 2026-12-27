export const $ = (selector, root = document) => root.querySelector(selector);

/** Calls the JSON API. Throws an Error with a readable message on failure. */
export async function api(url, body) {
  let response;
  try {
    response = await fetch(url, body && {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  } catch {
    throw new Error('Cannot reach the server. Check that it is running.');
  }
  if (response.status === 401 && url !== '/api/login') location.replace('/');
  const data = response.status === 204 ? null : await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data?.error ?? 'Something went wrong.');
  return data;
}

export function showError(element, message) {
  element.textContent = message ?? '';
  element.hidden = !message;
}

/**
 * Runs the action on submit, with the button disabled meanwhile, and shows its
 * error. Also makes the form's Show/Hide password button work.
 */
export function setupForm(form, action) {
  const submit = $('button.primary', form);
  const error = $('.error', form);
  const reveal = $('.reveal', form);
  const password = form.elements.password;

  const setRevealed = (revealed) => {
    password.type = revealed ? 'text' : 'password';
    reveal.textContent = revealed ? 'Hide' : 'Show';
    reveal.setAttribute('aria-label', `${reveal.textContent} password`);
  };
  reveal.addEventListener('click', () => setRevealed(password.type === 'password'));

  form.addEventListener('reset', () => {
    setRevealed(false);
    showError(error);
  });
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    showError(error);
    submit.disabled = true;
    try {
      await action(Object.fromEntries(new FormData(form)));
    } catch (problem) {
      showError(error, problem.message);
    } finally {
      submit.disabled = false;
    }
  });
}
