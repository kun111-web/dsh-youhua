// Each synthetic host owns its own login URL and cookie, including after restart.
export function sandboxWeb(child, base) {
  let output = '', login;
  for (const stream of [child.stdout, child.stderr]) {
    stream.setEncoding('utf8');
    stream.on('data', chunk => {
      output = (output + chunk).slice(-12000);
      login ??= output.match(/dsh web: (\S+)[\r\n]/)?.[1];
    });
  }
  let cookie;
  return {
    get diagnostics() { return output.replace(/token=[^\s]+/g, 'token=[redacted]'); },
    get url() { return login; },
    async request(route, options = {}) {
      const url = new URL(route, base);
      if (url.origin !== base || !login || new URL(login).origin !== base) {
        throw new Error('Waiting for the synthetic host on ' + base);
      }
      if (cookie === undefined) {
        const response = await fetch(login, { redirect: 'manual', signal: AbortSignal.timeout(3000) });
        await response.body?.cancel();
        cookie = response.headers.getSetCookie()[0]?.split(';')[0] ?? '';
      }
      const headers = new Headers(options.headers);
      if (cookie) headers.set('cookie', cookie);
      return fetch(url, { ...options, headers, redirect: 'error' });
    },
  };
}
