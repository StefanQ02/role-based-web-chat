import { $, api, setupForm } from './common.js';

setupForm($('#login-form'), async (credentials) => {
  const { redirect } = await api('/api/login', credentials);
  location.replace(redirect);
});
