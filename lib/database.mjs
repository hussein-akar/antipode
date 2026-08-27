/**
 * The database a behaviour pack dials — named by engine rather than by product.
 *
 * This kind used to be `postgres`, carrying `host`, `port`, `username`, `password` and `database`,
 * and the five fields were right while the name was not: not one of them is about PostgreSQL. A
 * world whose service reads MySQL had the choice of declaring a transport called `postgres` and
 * ignoring what it said on the tin, or of going without and putting the connection details in the
 * pack's own environment — which is the thing transports exist to stop. So the kind is `database`,
 * the product is a field, and the settings are the same five they always were plus the ones a
 * database outside a compose network actually needs: how it is encrypted, and which certificates
 * say so.
 *
 * A `postgres` transport written before this still loads. `normalise` in lib/config.mjs rewrites it
 * to `{"kind": "database", "engine": "postgres"}` on the way in — a rename rather than a migration,
 * since every field keeps its name and its value, and the first save afterwards writes the new
 * spelling.
 *
 * ## Nothing in this process connects to any of them
 *
 * Antipode has no database driver and is not going to grow one; the dependency list is empty on
 * purpose. A `database` transport is an **address rather than a destination** — written down in the
 * same document as the rest of the world so that a pack reads its settings out of the config like
 * everything else, instead of out of five environment variables nobody can see from the map.
 *
 * What this file adds to holding the fields is the one line every pack would otherwise write for
 * itself, slightly differently each time: `connectionUrl`, which turns a transport into the string
 * its driver takes. Three rules, in order —
 *
 *   1. A `url` written on the transport wins. Some DSNs are not URLs (Oracle's, most JDBC ones) and
 *      some carry a failover list or a socket path these fields have no room for. Saying so
 *      explicitly beats a builder that gets it nearly right.
 *   2. Otherwise the parts are assembled, with the TLS settings spelled the way *that* engine spells
 *      them — which is the whole reason this table exists, because they all disagree.
 *   3. `options` is merged last and overrides anything worked out above, so a driver this file has
 *      never heard of is a JSON object away rather than a patch away.
 *
 * ```js
 * import { databaseFor } from '../../lib/database.mjs';
 * const db = databaseFor(config, 'orders-db');   // { engine, host, port, database, …, url }
 * ```
 *
 * Imports nothing, like lib/expr.mjs, and for the same reason: the designer loads this very file
 * over `/__admin/database.mjs` to show what a pack will read. A second copy in the browser would
 * agree with this one until the day it did not.
 */

/**
 * Every engine a transport may name, and the one thing they all disagree about.
 *
 * `scheme` and `port` are what that engine's own documentation calls them. `tls` is where the five
 * modes below land in *its* vocabulary: the modes are libpq's, because somebody's had to be, and
 * every other engine's names are a translation of those five rather than a sixth set to learn.
 */
const ENGINES = {
  postgres: {
    label: 'PostgreSQL',
    scheme: 'postgresql',
    port: 5432,
    // libpq's own parameter names, which is also what psycopg, node-postgres and the JDBC driver read.
    tls: (transport) => ({
      sslmode: transport.ssl,
      sslrootcert: transport.sslRootCert,
      sslcert: transport.sslCert,
      sslkey: transport.sslKey,
    }),
  },
  mysql: {
    label: 'MySQL',
    scheme: 'mysql',
    port: 3306,
    // Connector/J spells the mode in capitals and has no URL parameter for a CA file at all — it
    // wants a keystore. The certificate paths stay on the transport for the pack to hand its driver
    // however that driver wants them; they are settings whether or not they fit in a query string.
    tls: (transport) => ({
      sslMode: { disable: 'DISABLED', prefer: 'PREFERRED', require: 'REQUIRED', 'verify-ca': 'VERIFY_CA', 'verify-full': 'VERIFY_IDENTITY' }[transport.ssl],
    }),
  },
  mariadb: {
    label: 'MariaDB',
    scheme: 'mariadb',
    port: 3306,
    // The MariaDB connector spells the same idea differently again, and has four names for five
    // modes: there is no "encrypted but I have not decided", so `prefer` lands on `trust` with
    // `require`.
    tls: (transport) => ({
      sslMode: { disable: 'disable', prefer: 'trust', require: 'trust', 'verify-ca': 'verify-ca', 'verify-full': 'verify-full' }[transport.ssl],
    }),
  },
  mssql: {
    label: 'SQL Server',
    scheme: 'mssql',
    port: 1433,
    // Two booleans rather than a mode. `require` is exactly "encrypt it and do not ask who it is",
    // which is what `trustServerCertificate` says; the verifying modes turn it back off.
    tls: (transport) =>
      transport.ssl
        ? { encrypt: transport.ssl !== 'disable', trustServerCertificate: transport.ssl === 'require' || transport.ssl === 'prefer' }
        : {},
  },
  mongodb: {
    label: 'MongoDB',
    scheme: 'mongodb',
    port: 27017,
    // One file holds certificate and key together here, so `sslKey` has nowhere to go and is left
    // for the pack — the same honesty as MySQL's keystore.
    tls: (transport) =>
      transport.ssl
        ? {
            tls: transport.ssl !== 'disable',
            tlsCAFile: transport.sslRootCert,
            tlsCertificateKeyFile: transport.sslCert,
            tlsAllowInvalidCertificates: transport.ssl === 'require' || transport.ssl === 'prefer' ? true : undefined,
          }
        : {},
  },
  // The escape hatch, and the reason this list does not have to be complete. An engine nothing here
  // names — Oracle, DB2, SQLite, whatever the product actually runs — is `other` plus a `url` that
  // says the whole thing. The transport still holds the parts, so the map and the pack still know
  // which database this is; only the string stops being worked out.
  other: {
    label: 'Something else',
    scheme: '',
    port: 0,
    tls: () => ({}),
  },
};

/** The engines, as the designer's picker wants them — served rather than duplicated. */
export const DATABASE_ENGINES = Object.entries(ENGINES).map(([value, engine]) => ({
  value,
  label: engine.label,
  port: engine.port,
}));

/**
 * How much of the connection is encrypted, and how much of that is checked.
 *
 * libpq's five, because a config has to pick one vocabulary and this is the one with a name for
 * every distinct thing: the two verifying modes differ only in whether the host name has to match
 * the certificate, and that is a real difference to anyone who has pointed a client at a database
 * through a tunnel.
 */
export const SSL_MODES = [
  { value: 'disable', label: 'disable — plain TCP' },
  { value: 'prefer', label: 'prefer — encrypted if the server offers it' },
  { value: 'require', label: 'require — encrypted, certificate unchecked' },
  { value: 'verify-ca', label: 'verify-ca — encrypted, certificate signed by the CA' },
  { value: 'verify-full', label: 'verify-full — that, and the host name matches' },
];

/** The port that engine listens on when nobody said — 0 for one this file does not know. */
export const defaultPort = (engine) => ENGINES[engine]?.port ?? 0;

/** Whether `engine` is one of the names above. */
export const knownEngine = (engine) => Object.hasOwn(ENGINES, String(engine ?? ''));

/**
 * The connection string a driver takes, worked out from the parts — or the one that was written
 * down, which always wins.
 *
 * Never throws and never returns half a URL: an `other` engine with nothing written down has no
 * string to give, and an empty answer is the honest one. The password is encoded rather than
 * interpolated, because `p@ss:word` is a thing people have and a URL that splits on it is a
 * connection failure nobody can read.
 */
export function connectionUrl(transport) {
  if (!transport) return '';
  if (transport.url) return String(transport.url);
  const engine = ENGINES[transport.engine];
  if (!engine?.scheme) return '';

  const user = String(transport.username ?? '');
  const secret = String(transport.password ?? '');
  const auth = user ? `${encodeURIComponent(user)}${secret ? ':' + encodeURIComponent(secret) : ''}@` : '';
  const host = String(transport.host ?? '').trim() || 'localhost';
  const port = Number(transport.port) || engine.port;
  const name = String(transport.database ?? '').trim();
  // Merged in this order on purpose: what the engine says, then what the config says over the top.
  const params = { ...engine.tls(transport), ...(transport.options ?? {}) };
  const query = Object.entries(params)
    .filter(([, value]) => value !== null && value !== undefined && value !== '')
    .map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(String(value))}`)
    .join('&');

  return `${engine.scheme}://${auth}${host}${port ? ':' + port : ''}${name ? '/' + encodeURIComponent(name) : ''}${query ? '?' + query : ''}`;
}

/**
 * The database transport `key` names, with its connection string filled in — what a pack asks for.
 *
 * Null rather than a throw when there is no such transport, or when the key names one of another
 * kind: a pack that has been pointed at the Kafka transport by a typo should say so in its own
 * words, and a 500 out of a helper is not those words.
 */
export function databaseFor(config, key) {
  const transport = (config?.transports ?? []).find((candidate) => candidate.key === key && candidate.kind === 'database');
  return transport ? { ...transport, url: connectionUrl(transport) } : null;
}
