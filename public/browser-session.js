export async function ensureBrowserSession({ fetcher = fetch, locks = navigator.locks, signal } = {}) {
  const establish = async () => {
    const options = { credentials: 'same-origin', cache: 'no-store', signal };
    let response = await fetcher('/session', options);
    if (response.ok) return;
    if (response.status !== 401) throw new Error('Session service unavailable');
    response = await fetcher('/session', { ...options, method: 'POST' });
    if (!response.ok) throw new Error('Session initialization failed');
    response = await fetcher('/session', options);
    if (response.status === 401) {
      const error = new Error('Разрешите cookies для этого сайта, чтобы браузер узнавал вас между вкладками. Затем попробуйте войти снова.');
      error.code = 'COOKIES_DISABLED'; throw error;
    }
    if (!response.ok) throw new Error('Session verification failed');
  };
  // Serialize the first cookie creation across tabs and windows of this origin.
  return locks?.request ? locks.request('yeah-browser-session', { signal }, establish) : establish();
}
