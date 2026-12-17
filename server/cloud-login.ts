import { spawn } from 'node:child_process';
import { randomBytes, createHash } from 'node:crypto';
import { once } from 'node:events';
import { createServer, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { cloudOrigin } from './cloud-sync';
import { knownCredentials, saveGrants } from './cloud-workspaces';
import { LibraryError } from './library-query';
import type { SessionGraphStore } from './store';

function openBrowser(url: string) {
  const [file, ...args] = process.platform === 'darwin' ? ['open', url]
    : process.platform === 'win32' ? ['rundll32.exe', 'url.dll,FileProtocolHandler', url] : ['xdg-open', url];
  const child = spawn(file, args, { detached: true, stdio: 'ignore', windowsHide: true });
  child.on('error', () => { /* The same link is printed for manual opening. */ });
  child.unref();
}

export async function login(store: SessionGraphStore, options: {
  show(url: string, code: string): void; noBrowser?: boolean; signal?: AbortSignal;
}) {
  const generation = store.setting('cloudGeneration');
  const verifier = randomBytes(32).toString('base64url');
  const state = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('hex');
  const signal = AbortSignal.any([AbortSignal.timeout(300_000), ...(options.signal ? [options.signal] : [])]);
  const server = createServer({ maxHeaderSize: 8192, requestTimeout: 10_000 });
  const fail = (message: string) => new LibraryError('CLOUD_LOGIN', message);
  // Return to a clean browser URL. Keep the grant on loopback and report
  // success only after the exchange and local credential write have succeeded.
  let callback: ServerResponse | undefined;
  function finish(result: 'connected' | 'canceled' | 'failed') {
    callback?.writeHead(303, { Location: `${cloudOrigin}/login/cli/${result}` }).end();
    callback = undefined;
  }
  try {
    signal.throwIfAborted();
    server.listen(0, '127.0.0.1');
    await once(server, 'listening', { signal });
    const port = (server.address() as AddressInfo).port;
    const url = new URL('/login/cli', cloudOrigin);
    url.search = new URLSearchParams({ port: String(port), state, challenge }).toString();
    const code = await new Promise<string>((resolve, reject) => {
      const cancel = () => reject(fail('Sign-in canceled or timed out. Run ssg login to try again.'));
      signal.addEventListener('abort', cancel, { once: true });
      server.on('request', (req, res) => {
        res.setHeader('Cache-Control', 'no-store');
        res.setHeader('Referrer-Policy', 'no-referrer');
        res.setHeader('Content-Type', 'text/plain; charset=utf-8');
        res.setHeader('Connection', 'close');
        const params = new URLSearchParams(req.url?.split('?')[1]);
        const grant = params.get('code');
        if (callback || req.method !== 'GET' || req.headers.host !== `127.0.0.1:${port}` ||
            req.url?.split('?')[0] !== '/callback' || params.get('state') !== state ||
            (!grant?.match(/^cli_[\w-]+\.[\w-]{43}$/) && params.get('error') !== 'denied')) {
          res.writeHead(400).end('Invalid SessionGraph callback.');
          return;
        }
        signal.removeEventListener('abort', cancel);
        callback = res;
        server.close();
        if (params.get('error') === 'denied') {
          finish('canceled');
          cancel();
        } else {
          resolve(grant!);
        }
      });
      options.show(url.href, state.slice(0, 8));
      if (!options.noBrowser) openBrowser(url.href);
    });
    const response = await fetch(`${cloudOrigin}/api/v1/cli/exchange`, {
      method: 'POST', redirect: 'error', headers: { 'Content-Type': 'application/json' },
      signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
      body: JSON.stringify({ code, verifier, known: [...knownCredentials(store).keys()] }),
    });
    if (!response.ok) throw fail(`Sign-in failed (${response.status}). Run ssg login again.`);
    const workspaces = saveGrants(store, generation, (await response.json()).workspaces);
    finish('connected');
    return workspaces;
  } catch (error) {
    finish('failed');
    if (error instanceof LibraryError) throw error;
    throw fail('Could not complete sign-in. Check your connection and run ssg login again.');
  } finally {
    server.close();
    server.closeAllConnections();
  }
}
