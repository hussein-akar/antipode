/**
 * PUT bytes at a presigned URL — the one step of the manual-upload flow that does not touch the app.
 *
 * Two things make this more than `fetch(url, { method: 'PUT' })`:
 *
 * - **The URL is signed for an authority we cannot reach.** The app mints it against its own S3
 *   endpoint (`localhost:9000` for a `bootRun` on the host), and inside this container `localhost`
 *   is this container. Rewriting the host into the URL does not work either: SigV4 signs the `host`
 *   header, so a swapped host is a broken signature. What does work is connecting somewhere else
 *   while sending the *signed* Host — exactly what a reverse proxy does, and what the signature is
 *   happy with. `ANTIPODE_S3_CONNECT` is that somewhere else (`host.docker.internal:9000` in compose).
 * - **node:http, not fetch**, because fetch owns the Host header and will not let us do that.
 */

import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';

/**
 * PUT `body` at `url`, returning `{ status, body }`. Never throws for an HTTP status — a 403 from a
 * signature that expired is a result the caller reports, not an exception.
 */
export function putSigned(url, body, contentType) {
  const target = new URL(url);
  const secure = target.protocol === 'https:';
  const [host, port] = splitHostPort(process.env.ANTIPODE_S3_CONNECT || target.host, secure ? 443 : 80);

  return new Promise((resolve, reject) => {
    const req = (secure ? httpsRequest : httpRequest)(
      {
        host,
        port,
        method: 'PUT',
        path: target.pathname + target.search,
        headers: {
          // The authority the URL was signed for, whatever we are actually connected to.
          host: target.host,
          'content-type': contentType,
          'content-length': body.length,
        },
      },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
      },
    );
    // `e.message` alone is empty for the AggregateError Node raises when every address of a
    // happy-eyeballs connect fails — the reason is in `errors`, which is exactly the case that
    // matters here (this container's own localhost has no object storage on it).
    req.on('error', (e) =>
      reject(
        new Error(
          `PUT ${target.host}${target.pathname} via ${host}:${port} failed: ` +
            (e.message || e.errors?.map((cause) => cause.message).join('; ') || e.code || String(e)),
        ),
      ),
    );
    req.end(body);
  });
}

function splitHostPort(authority, fallbackPort) {
  const index = authority.lastIndexOf(':');
  if (index < 0) return [authority, fallbackPort];
  return [authority.slice(0, index), Number(authority.slice(index + 1))];
}
