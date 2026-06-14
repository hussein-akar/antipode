/**
 * Running SQL against the app's database, in ~200 lines of `node:net` — the same bargain
 * `lib/kafka.mjs` strikes, and for the same reason.
 *
 * This server has no dependencies on purpose (stock `node:22-alpine`, source mounted, no install
 * step), and `rewind.sh` is the one piece of local tooling that cannot be driven from the console
 * without one: it ages the world by rewinding timestamps in Postgres, and it does that by shelling
 * out to `docker exec … psql`, which exists on the host and not in this container. Pulling in `pg`
 * to run six UPDATEs would cost a lockfile, an install step and a rebuild on every edit.
 *
 * So this speaks the frontend/backend protocol directly, and only the part that is needed:
 *
 *   - **Startup** (protocol 3.0) with user and database.
 *   - **Authentication**: SCRAM-SHA-256 (what `postgres:latest` asks for), plus cleartext and MD5,
 *     which are two lines each and make this work against a differently-configured local database.
 *   - **Simple query** ('Q'), which runs several statements in one round trip and is exactly what a
 *     script full of UPDATEs wants. No extended protocol, no parameter binding — and therefore no
 *     interpolation of anything a caller supplies: [rewind] takes an integer and formats it itself.
 *
 * Local dev tooling only. It has no pooling, no TLS, no reconnection, and no ambition to grow any.
 */

import { connect as tcpConnect } from 'node:net';
import { createHash, createHmac, pbkdf2Sync, randomBytes } from 'node:crypto';

const PROTOCOL_3_0 = 196608;

/**
 * Run `sql` and return one result per statement: `{ command, rows }`, where `rows` are plain objects
 * keyed by column name. Throws on an ErrorResponse, carrying the server's own message.
 */
export async function query(sql, options = {}) {
  const {
    host = process.env.ANTIPODE_PG_HOST || 'postgres',
    port = Number(process.env.ANTIPODE_PG_PORT || 5432),
    user = process.env.ANTIPODE_PG_USER || 'myuser',
    password = process.env.ANTIPODE_PG_PASSWORD || 'secret',
    database = process.env.ANTIPODE_PG_DATABASE || 'mydatabase',
    timeoutMs = 15000,
  } = options;

  const connection = await open(host, port, timeoutMs);
  try {
    await connection.startup({ user, database, password });
    return await connection.simpleQuery(sql);
  } finally {
    connection.close();
  }
}

// ---------------------------------------------------------------------------------------------
// Message plumbing
// ---------------------------------------------------------------------------------------------

/** A backend message: a one-byte tag and its payload (the length prefix already consumed). */
function frame(tag, payload) {
  const body = Buffer.concat([Buffer.alloc(4), payload]);
  body.writeInt32BE(body.length, 0);
  return tag ? Buffer.concat([Buffer.from(tag, 'ascii'), body]) : body;
}

const cstring = (value) => Buffer.concat([Buffer.from(value, 'utf8'), Buffer.from([0])]);

function open(host, port, timeoutMs) {
  return new Promise((resolve, reject) => {
    const socket = tcpConnect({ host, port });
    socket.setTimeout(timeoutMs);

    let buffer = Buffer.alloc(0);
    const waiters = [];

    const drain = () => {
      while (buffer.length >= 5) {
        const length = buffer.readInt32BE(1);
        if (buffer.length < length + 1) return;
        const message = { tag: String.fromCharCode(buffer[0]), body: buffer.subarray(5, length + 1) };
        buffer = buffer.subarray(length + 1);
        const waiter = waiters.shift();
        if (waiter) waiter.resolve(message);
        else pending.push(message);
      }
    };
    const pending = [];

    socket.on('data', (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      drain();
    });
    const fail = (e) => {
      while (waiters.length) waiters.shift().reject(e);
      reject(e);
    };
    socket.on('error', (e) => fail(new Error(`postgres ${host}:${port}: ${e.message}`)));
    socket.on('timeout', () => {
      socket.destroy();
      fail(new Error(`postgres ${host}:${port} timed out after ${timeoutMs}ms`));
    });

    const next = () =>
      pending.length ? Promise.resolve(pending.shift()) : new Promise((res, rej) => waiters.push({ resolve: res, reject: rej }));

    socket.on('connect', () => resolve(connection(socket, next)));
  });
}

function connection(socket, next) {
  const send = (buffer) => socket.write(buffer);

  return {
    close: () => socket.destroy(),

    async startup({ user, database, password }) {
      const params = Buffer.concat([cstring('user'), cstring(user), cstring('database'), cstring(database), Buffer.from([0])]);
      const startup = Buffer.alloc(8);
      startup.writeInt32BE(8 + params.length, 0);
      startup.writeInt32BE(PROTOCOL_3_0, 4);
      send(Buffer.concat([startup, params]));

      for (;;) {
        const message = await next();
        if (message.tag === 'E') throw errorFrom(message.body);
        if (message.tag === 'R') {
          const code = message.body.readInt32BE(0);
          if (code === 0) continue; // authentication ok
          if (code === 3) {
            send(frame('p', cstring(password)));
            continue;
          }
          if (code === 5) {
            const salt = message.body.subarray(4, 8);
            send(frame('p', cstring(md5Password(user, password, salt))));
            continue;
          }
          if (code === 10) {
            await this.scram(password, next, send);
            continue;
          }
          throw new Error(`unsupported postgres authentication request ${code}`);
        }
        if (message.tag === 'Z') return; // ready for query
        // 'S' ParameterStatus, 'K' BackendKeyData, 'N' NoticeResponse — nothing here needs them.
      }
    },

    /** RFC 5802 SCRAM-SHA-256, the mechanism `postgres:latest` asks for. */
    async scram(password, nextMessage, write) {
      const clientNonce = randomBytes(18).toString('base64');
      const clientFirstBare = `n=,r=${clientNonce}`;
      const clientFirst = Buffer.from(`n,,${clientFirstBare}`, 'utf8');
      const initial = Buffer.concat([cstring('SCRAM-SHA-256'), Buffer.alloc(4), clientFirst]);
      initial.writeInt32BE(clientFirst.length, initial.length - clientFirst.length - 4);
      write(frame('p', initial));

      const challenge = await nextMessage();
      if (challenge.tag === 'E') throw errorFrom(challenge.body);
      const serverFirst = challenge.body.subarray(4).toString('utf8');
      const attributes = Object.fromEntries(
        serverFirst.split(',').map((part) => [part.slice(0, part.indexOf('=')), part.slice(part.indexOf('=') + 1)]),
      );

      const salted = pbkdf2Sync(password, Buffer.from(attributes.s, 'base64'), Number(attributes.i), 32, 'sha256');
      const clientKey = createHmac('sha256', salted).update('Client Key').digest();
      const storedKey = createHash('sha256').update(clientKey).digest();
      const withoutProof = `c=biws,r=${attributes.r}`;
      const authMessage = `${clientFirstBare},${serverFirst},${withoutProof}`;
      const signature = createHmac('sha256', storedKey).update(authMessage).digest();
      const proof = Buffer.from(clientKey.map((byte, index) => byte ^ signature[index]));
      write(frame('p', Buffer.from(`${withoutProof},p=${proof.toString('base64')}`, 'utf8')));

      const final = await nextMessage();
      if (final.tag === 'E') throw errorFrom(final.body);
      // The server proves itself back; a mismatch means we are not talking to who we think we are.
      const serverKey = createHmac('sha256', salted).update('Server Key').digest();
      const expected = createHmac('sha256', serverKey).update(authMessage).digest().toString('base64');
      const got = final.body.subarray(4).toString('utf8').replace(/^v=/, '');
      if (got !== expected) throw new Error('postgres server signature did not verify');
    },

    async simpleQuery(sql) {
      send(frame('Q', cstring(sql)));
      const results = [];
      let columns = [];
      let rows = [];
      for (;;) {
        const message = await next();
        switch (message.tag) {
          case 'T':
            columns = readRowDescription(message.body);
            rows = [];
            break;
          case 'D':
            rows.push(readDataRow(message.body, columns));
            break;
          case 'C':
            results.push({ command: message.body.subarray(0, message.body.length - 1).toString('utf8'), rows });
            rows = [];
            columns = [];
            break;
          case 'E':
            throw errorFrom(message.body);
          case 'Z':
            return results;
          default:
            break; // 'N' notices, 'S' parameter status, 'I' empty query
        }
      }
    },
  };
}

function readRowDescription(body) {
  const count = body.readInt16BE(0);
  const columns = [];
  let offset = 2;
  for (let index = 0; index < count; index += 1) {
    const end = body.indexOf(0, offset);
    columns.push(body.subarray(offset, end).toString('utf8'));
    offset = end + 1 + 18; // table oid, column no, type oid, size, modifier, format
  }
  return columns;
}

function readDataRow(body, columns) {
  const row = {};
  let offset = 2;
  for (let index = 0; index < body.readInt16BE(0); index += 1) {
    const length = body.readInt32BE(offset);
    offset += 4;
    row[columns[index] ?? index] = length === -1 ? null : body.subarray(offset, offset + length).toString('utf8');
    if (length > 0) offset += length;
  }
  return row;
}

/** An ErrorResponse is a set of typed fields; 'M' is the human message, 'C' the SQLSTATE. */
function errorFrom(body) {
  const fields = {};
  let offset = 0;
  while (offset < body.length && body[offset] !== 0) {
    const type = String.fromCharCode(body[offset]);
    const end = body.indexOf(0, offset + 1);
    fields[type] = body.subarray(offset + 1, end).toString('utf8');
    offset = end + 1;
  }
  return new Error(`postgres: ${fields.M ?? 'error'}${fields.C ? ` (${fields.C})` : ''}`);
}

function md5Password(user, password, salt) {
  const inner = createHash('md5').update(password + user).digest('hex');
  return `md5${createHash('md5').update(Buffer.concat([Buffer.from(inner, 'utf8'), salt])).digest('hex')}`;
}
