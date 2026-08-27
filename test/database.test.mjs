/**
 * A database transport: the rename that has to keep working, and the string it adds up to.
 *
 * Two things are worth a test here and the rest is a table. The first is that a config written when
 * this kind was called `postgres` still loads as the same database — an unknown kind falls back to
 * `http`, so getting the rename wrong would not break loudly, it would turn somebody's database into
 * an HTTP transport and wait for a pack to ask why its query went to a URL.
 *
 * The second is `connectionUrl`, because it is the one piece of this that a driver reads rather than
 * a person: every engine spells encryption differently, `p@ss:word` is a password somebody has, and
 * a URL that splits in the wrong place is a connection failure three layers from anything legible.
 */

import { deepStrictEqual, strictEqual } from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';

const configDir = mkdtempSync(join(tmpdir(), 'antipode-database-'));
process.env.ANTIPODE_CONFIG_DIR = configDir;
process.env.ANTIPODE_DATA_DIR = join(configDir, 'data');

const { DATABASE_ENGINES, SSL_MODES, connectionUrl, databaseFor, defaultPort } = await import('../lib/database.mjs');
const { normalise, validate } = await import('../lib/config.mjs');

after(() => rmSync(configDir, { recursive: true, force: true }));

/** One transport, through the same normalisation a saved config gets. */
const only = (transport) => normalise({ transports: [transport] }).transports[0];
const warnings = (transport) => validate(normalise({ transports: [transport] })).warnings.map((entry) => entry.message);

describe('the rename', () => {
  it('reads a postgres transport as a postgres database, field for field', () => {
    const transport = only({ key: 'db', kind: 'postgres', host: 'pg', port: 5432, username: 'me', password: 'secret', database: 'orders' });
    strictEqual(transport.kind, 'database');
    strictEqual(transport.engine, 'postgres');
    deepStrictEqual(
      { host: transport.host, port: transport.port, username: transport.username, password: transport.password, database: transport.database },
      { host: 'pg', port: 5432, username: 'me', password: 'secret', database: 'orders' },
    );
  });

  it('does not let the old spelling fall through to http', () => {
    strictEqual(only({ key: 'db', kind: 'postgres' }).kind, 'database');
    // The fallback itself still has to work, or a typo becomes a database.
    strictEqual(only({ key: 'x', kind: 'postgrez' }).kind, 'http');
  });

  it('takes the port from the engine when nobody said, and a number from whoever did', () => {
    strictEqual(only({ key: 'db', kind: 'database', engine: 'mysql' }).port, 3306);
    strictEqual(only({ key: 'db', kind: 'database', engine: 'mongodb' }).port, 27017);
    strictEqual(only({ key: 'db', kind: 'database', engine: 'mysql', port: 13306 }).port, 13306);
    // A hand-edited file says "5432" as often as 5432, and a string reaches the driver as a string.
    strictEqual(only({ key: 'db', kind: 'database', engine: 'postgres', port: '5432' }).port, 5432);
  });

  it('keeps an engine it has never heard of rather than coercing it', () => {
    strictEqual(only({ key: 'db', kind: 'database', engine: 'db2' }).engine, 'db2');
  });

  it('makes options an object whatever was written there', () => {
    deepStrictEqual(only({ key: 'db', kind: 'database', options: ['nonsense'] }).options, {});
    deepStrictEqual(only({ key: 'db', kind: 'database', options: { applicationName: 'antipode' } }).options, { applicationName: 'antipode' });
  });
});

describe('the connection string', () => {
  it('assembles the parts, with libpq spelling for postgres', () => {
    strictEqual(
      connectionUrl({ engine: 'postgres', host: 'pg', port: 5432, database: 'orders', username: 'me', password: 'secret', ssl: 'verify-full', sslRootCert: '/certs/ca.pem' }),
      'postgresql://me:secret@pg:5432/orders?sslmode=verify-full&sslrootcert=%2Fcerts%2Fca.pem',
    );
  });

  it('encodes a password rather than interpolating it', () => {
    strictEqual(
      connectionUrl({ engine: 'postgres', host: 'pg', port: 5432, database: 'orders', username: 'me', password: 'p@ss:word' }),
      'postgresql://me:p%40ss%3Aword@pg:5432/orders',
    );
  });

  it('spells the same five modes the way each engine does', () => {
    const at = (engine, ssl) => connectionUrl({ engine, host: 'db', database: 'orders', ssl }).split('?')[1];
    strictEqual(at('mysql', 'verify-full'), 'sslMode=VERIFY_IDENTITY');
    strictEqual(at('mariadb', 'verify-full'), 'sslMode=verify-full');
    strictEqual(at('mariadb', 'prefer'), 'sslMode=trust');
    strictEqual(at('mssql', 'require'), 'encrypt=true&trustServerCertificate=true');
    strictEqual(at('mssql', 'verify-ca'), 'encrypt=true&trustServerCertificate=false');
    strictEqual(at('mongodb', 'verify-full'), 'tls=true');
  });

  it('takes the port from the engine when the transport has none', () => {
    strictEqual(connectionUrl({ engine: 'mysql', host: 'db', database: 'orders' }), 'mysql://db:3306/orders');
  });

  it('lets options win over anything worked out', () => {
    strictEqual(
      connectionUrl({ engine: 'postgres', host: 'pg', database: 'orders', ssl: 'require', options: { sslmode: 'disable', application_name: 'pack' } }),
      'postgresql://pg:5432/orders?sslmode=disable&application_name=pack',
    );
  });

  it('hands back a url that was written down, whatever the parts say', () => {
    const jdbc = 'jdbc:oracle:thin:@//db:1521/orcl';
    strictEqual(connectionUrl({ engine: 'other', url: jdbc }), jdbc);
    strictEqual(connectionUrl({ engine: 'postgres', host: 'pg', database: 'orders', url: jdbc }), jdbc);
  });

  it('gives nothing rather than half a url for an engine with no form of its own', () => {
    strictEqual(connectionUrl({ engine: 'other', host: 'db', database: 'orders' }), '');
    strictEqual(connectionUrl({ engine: 'db2', host: 'db' }), '');
    strictEqual(connectionUrl(null), '');
  });

  it('is what databaseFor fills in, and only for a database', () => {
    const config = normalise({ transports: [{ key: 'db', kind: 'postgres', host: 'pg', database: 'orders', username: 'me' }, { key: 'bus', kind: 'kafka' }] });
    strictEqual(databaseFor(config, 'db').url, 'postgresql://me:postgres@pg:5432/orders?sslmode=disable');
    strictEqual(databaseFor(config, 'bus'), null);
    strictEqual(databaseFor(config, 'nothing'), null);
  });
});

describe('what validate says about one', () => {
  it('says nothing about a database that can be dialled', () => {
    deepStrictEqual(warnings({ key: 'db', kind: 'database', engine: 'postgres', host: 'pg', database: 'orders' }).filter((line) => line.includes("'db'")), []);
  });

  it('names an engine it does not know, and points at the field that rescues it', () => {
    const [said] = warnings({ key: 'db', kind: 'database', engine: 'db2', host: 'pg' });
    strictEqual(said.includes("'db2'"), true);
    strictEqual(said.includes("'url'"), true);
    // With a url written down, the same transport is a decision rather than a mistake.
    strictEqual(warnings({ key: 'db', kind: 'database', engine: 'db2', url: 'db2://pg/orders' })[0].includes('all a pack needs'), true);
  });

  it('catches the deliberate escape hatch left half open', () => {
    strictEqual(warnings({ key: 'db', kind: 'database', engine: 'other', host: 'pg' })[0].includes('nothing can be dialled'), true);
  });

  it('catches an SSL mode nothing means, and certificates nothing reads', () => {
    strictEqual(warnings({ key: 'db', kind: 'database', engine: 'postgres', ssl: 'yes' })[0].includes('yes'), true);
    strictEqual(
      warnings({ key: 'db', kind: 'database', engine: 'postgres', ssl: 'disable', sslRootCert: '/certs/ca.pem' })[0].includes('none of them is used'),
      true,
    );
  });
});

describe('the vocabulary the designer is served', () => {
  it('carries a port for every engine that has one', () => {
    for (const engine of DATABASE_ENGINES) strictEqual(engine.port, defaultPort(engine.value));
    strictEqual(defaultPort('other'), 0);
    strictEqual(defaultPort('db2'), 0);
  });

  it('offers the five modes lib/database.mjs translates', () => {
    deepStrictEqual(SSL_MODES.map((mode) => mode.value), ['disable', 'prefer', 'require', 'verify-ca', 'verify-full']);
  });
});
