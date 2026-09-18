/**
 * Invented people, places and papers — the corpus a mock world is furnished from.
 *
 * A mock server spends most of its life needing somebody who does not exist. This used to be
 * `lib/people.mjs`: ten German first names and six cities, hard-wired for one product, reachable
 * only from JavaScript. Two modules imported it and a config could not touch it, so a world built in
 * the designer had to be typed out by hand while the one built in code invented itself.
 *
 * This is the same idea made general and made reachable: locales rather than a `french` flag, whole
 * coherent people rather than loose fields, and every generator exposed to `config/antipode.json` as
 * an expression function. `{{ fullName('DE') }}` in a response body works, and so does
 * `{{ person('FR') }}` in a channel's payload.
 *
 * # Why not faker
 *
 * Because the price is the shape of the project. Antipode is bind-mounted into a stock `node:22`
 * image with no install step, no lockfile and nothing to rebuild after an edit — an npm dependency
 * ends all three, and `lib/kafka.mjs` already speaks a wire protocol by hand to keep that bargain.
 * The corpus below is smaller than faker's and that is the whole of what is lost: what a mock world
 * needs is a name that does not make you think, not four thousand of them.
 *
 * # Seeded, so a world can be the same world twice
 *
 * Every generator takes an optional **last** argument, a seed. Without one it invents freely, which
 * is what a generated document wants. With one it is a pure function of that seed:
 *
 *     "firstName": "{{ firstName('DE') }}"                  // somebody, any body
 *     "firstName": "{{ firstName('DE', params.customerId) }}"  // the same somebody, always
 *
 * The second form is the one that matters for a mocked lookup. An endpoint that invents a customer
 * per request is a customer whose name changes while you are reading it; keyed off the id in the
 * path, the same id returns the same person across calls, restarts and resets — the same promise
 * `derived()` makes for identifiers, extended to everything hanging off them.
 */

// ---------------------------------------------------------------------------------------------
// Randomness
// ---------------------------------------------------------------------------------------------

/**
 * A seeded generator — mulberry32 over an xfnv1a hash of the seed.
 *
 * Small, deterministic and dependency-free. `simulate.mjs` threads one of these through a whole run
 * so a replay produces the identical cast, and the fake functions build one per call when they are
 * given a seed.
 */
export function rngFor(seed) {
  let hash = 1779033703 ^ String(seed).length;
  for (const char of String(seed)) {
    hash = Math.imul(hash ^ char.charCodeAt(0), 3432918353);
    hash = (hash << 13) | (hash >>> 19);
  }
  let state = hash >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** A seed of `undefined` means "invent freely"; anything else, including `0` and `""`, is a key. */
const rngOf = (seed) => (seed === undefined || seed === null ? Math.random : rngFor(seed));

const pick = (rng, items) => items[Math.floor(rng() * items.length)];
const int = (rng, from, to) => from + Math.floor(rng() * (to - from + 1));
const digits = (rng, length) => Array.from({ length }, () => int(rng, 0, 9)).join('');
const letters = (rng, length) => Array.from({ length }, () => 'ABCDEFGHIJKLMNOPQRSTUVWXYZ'[int(rng, 0, 25)]).join('');
const alphaNumeric = (rng, length) => Array.from({ length }, () => 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'[int(rng, 0, 35)]).join('');

// ---------------------------------------------------------------------------------------------
// Locales
// ---------------------------------------------------------------------------------------------

/**
 * What a caller may write for a locale.
 *
 * Forgiving on purpose: a config says `'DE'`, a payload says `'GERMANY'`, a browser says
 * `'de-DE'`, and none of them is wrong. An unknown one falls back to `en` rather than throwing —
 * a response body with an English name in it is a smaller surprise than a 500.
 */
const ALIASES = {
  de: 'de', deu: 'de', ger: 'de', germany: 'de', deutschland: 'de', at: 'de', austria: 'de', ch: 'de',
  fr: 'fr', fra: 'fr', france: 'fr', be: 'fr', belgium: 'fr',
  it: 'it', ita: 'it', italy: 'it', italia: 'it',
  es: 'es', esp: 'es', spain: 'es', espana: 'es', 'españa': 'es',
  en: 'en', gb: 'en', uk: 'en', us: 'en', usa: 'en', ie: 'en',
  'united kingdom': 'en', 'united states': 'en', england: 'en',
};

export function localeOf(value) {
  const raw = String(value ?? '').trim().toLowerCase();
  if (!raw) return 'en';
  return ALIASES[raw] ?? ALIASES[raw.split(/[-_]/)[0]] ?? ALIASES[raw.slice(0, 2)] ?? 'en';
}

/**
 * The locale a value names outright, or `null` — the strict half of `localeOf`.
 *
 * `localeOf` is asked "which locale did you mean?" and guesses rather than refuse. This is asked
 * "is this a market at all?" of every answer in a record, where a guess is a wrong answer: the
 * two-letter fallback would read a customer called `Frank` as French. So only a whole alias counts,
 * or a tag like `de-DE` whose language is one.
 */
export function namedLocale(value) {
  if (typeof value !== 'string') return null;
  const raw = value.trim().toLowerCase();
  if (ALIASES[raw]) return ALIASES[raw];
  return /^[a-z]{2}[-_][a-z]{2}$/.test(raw) ? (ALIASES[raw.slice(0, 2)] ?? null) : null;
}

const CORPUS = {
  en: {
    country: 'GB',
    countryName: 'United Kingdom',
    firstNames: [
      'Alice', 'Oliver', 'Emily', 'Jack', 'Sophie', 'Harry', 'Grace', 'Thomas', 'Chloe', 'James',
      'Amelia', 'George', 'Isla', 'Charlie', 'Ella', 'Daniel', 'Freya', 'Samuel', 'Ruby', 'Henry',
      'Hannah', 'Alfie', 'Millie', 'Joseph', 'Poppy', 'Adam', 'Nora', 'Ethan', 'Alice', 'Leo',
    ],
    lastNames: [
      'Smith', 'Jones', 'Taylor', 'Brown', 'Williams', 'Wilson', 'Johnson', 'Davies', 'Robinson',
      'Wright', 'Thompson', 'Evans', 'Walker', 'White', 'Roberts', 'Green', 'Hall', 'Wood', 'Clarke',
      'Jackson', 'Harris', 'Turner', 'Cooper', 'Ward', 'Morris',
    ],
    // Real postcode districts, so an address looks like one to anybody who knows the country.
    cities: [
      ['London', 'EC1A 1BB'], ['Manchester', 'M1 4BT'], ['Birmingham', 'B1 1AA'], ['Leeds', 'LS1 4AP'],
      ['Glasgow', 'G1 1XW'], ['Bristol', 'BS1 4DJ'], ['Liverpool', 'L1 8JQ'], ['Edinburgh', 'EH1 1YZ'],
      ['Sheffield', 'S1 2HE'], ['Cardiff', 'CF10 1EP'],
    ],
    streets: [
      'Oakfield Road', 'High Street', 'Station Road', 'Church Lane', 'Victoria Avenue', 'Mill Lane',
      'Queens Road', 'Park View', 'Kings Way', 'Elm Grove', 'Bridge Street', 'Hillside Close',
    ],
    // `47 Oakfield Road` — number first.
    address: (rng, street) => `${int(rng, 1, 180)} ${street}`,
    companyHeads: ['Northgate', 'Brightwell', 'Kingsway', 'Ashcroft', 'Redlands', 'Meridian', 'Fairview', 'Cavendish'],
    companyTails: ['Ltd', 'Holdings Ltd', 'Group plc', 'Services Ltd', '& Partners LLP', 'Trading Ltd'],
    phone: (rng) => `+44 20 ${digits(rng, 4)} ${digits(rng, 4)}`,
    domains: ['example.co.uk', 'mailinator.co.uk', 'example.org'],
  },
  de: {
    country: 'DE',
    countryName: 'Deutschland',
    firstNames: [
      'Erika', 'Bernd', 'Lukas', 'Julia', 'Felix', 'Laura', 'Max', 'Sarah', 'Nadine', 'Jonas',
      'Anna', 'Stefan', 'Katrin', 'Michael', 'Lena', 'Thomas', 'Sabine', 'Christian', 'Marie',
      'Andreas', 'Nicole', 'Tobias', 'Petra', 'Sebastian', 'Claudia', 'Matthias', 'Franziska',
      'Daniel', 'Melanie', 'Florian',
    ],
    lastNames: [
      'Mustermann', 'Schmidt', 'Mueller', 'Weber', 'Meyer', 'Wagner', 'Becker', 'Hoffmann',
      'Schulz', 'Koch', 'Bauer', 'Richter', 'Klein', 'Wolf', 'Neumann', 'Schwarz', 'Zimmermann',
      'Braun', 'Krueger', 'Hartmann', 'Lange', 'Werner', 'Krause', 'Lehmann', 'Koehler',
    ],
    cities: [
      ['Berlin', '14193'], ['Hamburg', '20095'], ['Muenchen', '80331'], ['Koeln', '50667'],
      ['Frankfurt', '60311'], ['Stuttgart', '70173'], ['Duesseldorf', '40212'], ['Leipzig', '04109'],
      ['Dortmund', '44135'], ['Bremen', '28195'], ['Hannover', '30159'], ['Nuernberg', '90402'],
    ],
    streets: [
      'Hauptstrasse', 'Bahnhofstrasse', 'Ahornweg', 'Gartenweg', 'Lindenallee', 'Am Markt',
      'Schillerstrasse', 'Goethestrasse', 'Ringstrasse', 'Rosenweg', 'Kirchplatz', 'Deroystrasse',
    ],
    // `Hauptstrasse 59` — number last.
    address: (rng, street) => `${street} ${int(rng, 1, 180)}`,
    companyHeads: ['Nordlicht', 'Rheinland', 'Alpenblick', 'Hansa', 'Elbtal', 'Isartor', 'Weserberg', 'Schwarzwald'],
    companyTails: ['GmbH', 'GmbH & Co. KG', 'AG', 'Handels GmbH', 'Service GmbH', 'mbH'],
    phone: (rng) => `+49 ${pick(rng, ['30', '40', '69', '89', '221', '211', '351', '511'])} ${digits(rng, 8)}`,
    domains: ['example.de', 'beispiel.de', 'example.org'],
  },
  fr: {
    country: 'FR',
    countryName: 'France',
    firstNames: [
      'Camille', 'Lucas', 'Chloe', 'Hugo', 'Manon', 'Nathan', 'Emma', 'Louis', 'Sarah', 'Leo',
      'Julie', 'Antoine', 'Ines', 'Gabriel', 'Lea', 'Maxime', 'Clara', 'Theo', 'Alice', 'Paul',
      'Elise', 'Julien', 'Margaux', 'Pierre', 'Amelie', 'Nicolas', 'Sophie', 'Vincent', 'Celine',
      'Mathieu',
    ],
    lastNames: [
      'Martin', 'Bernard', 'Dubois', 'Thomas', 'Robert', 'Richard', 'Petit', 'Durand', 'Leroy',
      'Moreau', 'Simon', 'Laurent', 'Lefebvre', 'Michel', 'Garcia', 'David', 'Bertrand', 'Roux',
      'Vincent', 'Fournier', 'Morel', 'Girard', 'Andre', 'Mercier', 'Blanc',
    ],
    cities: [
      ['Paris', '75008'], ['Lyon', '69003'], ['Marseille', '13006'], ['Toulouse', '31000'],
      ['Nantes', '44000'], ['Bordeaux', '33000'], ['Lille', '59000'], ['Strasbourg', '67000'],
      ['Rennes', '35000'], ['Montpellier', '34000'],
    ],
    streets: [
      'rue de Bercy', 'avenue de la Republique', 'boulevard Saint-Germain', 'rue Nationale',
      'place du Marche', 'rue Victor Hugo', 'avenue Foch', 'rue des Lilas', 'quai de la Loire',
      'rue Charles Biennier', 'impasse des Roses', 'chemin du Moulin',
    ],
    // `12 rue de Bercy` — number first, street already carries its own type word.
    address: (rng, street) => `${int(rng, 1, 180)} ${street}`,
    companyHeads: ['Provence', 'Atlantique', 'Bellevue', 'Montmartre', 'Loire', 'Alsace', 'Riviera', 'Concorde'],
    companyTails: ['SARL', 'SAS', 'SA', 'et Associes', 'Services SARL', 'Groupe SAS'],
    phone: (rng) => `+33 ${int(rng, 1, 9)} ${digits(rng, 2)} ${digits(rng, 2)} ${digits(rng, 2)} ${digits(rng, 2)}`,
    domains: ['example.fr', 'exemple.fr', 'example.org'],
  },
  it: {
    country: 'IT',
    countryName: 'Italia',
    firstNames: [
      'Giulia', 'Marco', 'Francesca', 'Luca', 'Chiara', 'Matteo', 'Sara', 'Alessandro', 'Martina', 'Andrea',
      'Elena', 'Lorenzo', 'Valentina', 'Davide', 'Federica', 'Simone', 'Alessia', 'Giorgio', 'Silvia',
      'Riccardo', 'Paola', 'Stefano', 'Roberta', 'Fabio', 'Carla', 'Giovanni', 'Laura', 'Paolo', 'Anna',
      'Michele',
    ],
    lastNames: [
      'Rossi', 'Russo', 'Ferrari', 'Esposito', 'Bianchi', 'Romano', 'Colombo', 'Ricci', 'Marino',
      'Greco', 'Bruno', 'Gallo', 'Conti', 'De Luca', 'Mancini', 'Costa', 'Giordano', 'Rizzo',
      'Lombardi', 'Moretti', 'Barbieri', 'Fontana', 'Santoro', 'Mariani', 'Rinaldi',
    ],
    cities: [
      ['Roma', '00184'], ['Milano', '20121'], ['Napoli', '80133'], ['Torino', '10121'],
      ['Firenze', '50123'], ['Bologna', '40121'], ['Genova', '16121'], ['Palermo', '90133'],
      ['Venezia', '30121'], ['Verona', '37121'],
    ],
    streets: [
      'Via Roma', 'Via Garibaldi', 'Corso Vittorio Emanuele', 'Via Mazzini', 'Via Dante',
      'Viale Europa', 'Via Cavour', 'Via Verdi', 'Via dei Mille', 'Via Nazionale', 'Corso Italia',
      'Piazza della Liberta',
    ],
    // `Via Roma 12` — number last.
    address: (rng, street) => `${street} ${int(rng, 1, 180)}`,
    companyHeads: ['Adriatica', 'Tirrenia', 'Lombarda', 'Aurora', 'Vesuvio', 'Dolomiti', 'Fenice', 'Toscana'],
    companyTails: ['S.r.l.', 'S.p.A.', 'S.a.s.', '& C. S.n.c.', 'Servizi S.r.l.', 'Gruppo S.p.A.'],
    phone: (rng) => `+39 0${int(rng, 2, 9)} ${digits(rng, 4)} ${digits(rng, 4)}`,
    domains: ['example.it', 'esempio.it', 'example.org'],
  },
  es: {
    country: 'ES',
    countryName: 'Espana',
    firstNames: [
      'Lucia', 'Hugo', 'Maria', 'Pablo', 'Paula', 'Daniel', 'Carmen', 'Alejandro', 'Laura', 'Javier',
      'Marta', 'David', 'Sofia', 'Carlos', 'Elena', 'Sergio', 'Ana', 'Adrian', 'Cristina', 'Diego',
      'Irene', 'Manuel', 'Raquel', 'Alvaro', 'Nuria', 'Jorge', 'Silvia', 'Miguel', 'Rocio', 'Ivan',
    ],
    lastNames: [
      'Garcia', 'Fernandez', 'Gonzalez', 'Rodriguez', 'Lopez', 'Martinez', 'Sanchez', 'Perez',
      'Gomez', 'Martin', 'Jimenez', 'Ruiz', 'Hernandez', 'Diaz', 'Moreno', 'Munoz', 'Alvarez',
      'Romero', 'Alonso', 'Gutierrez', 'Navarro', 'Torres', 'Dominguez', 'Vazquez', 'Ramos',
    ],
    cities: [
      ['Madrid', '28013'], ['Barcelona', '08002'], ['Valencia', '46002'], ['Sevilla', '41004'],
      ['Zaragoza', '50001'], ['Malaga', '29015'], ['Bilbao', '48001'], ['Murcia', '30001'],
      ['Palma', '07001'], ['Valladolid', '47001'],
    ],
    streets: [
      'Calle Mayor', 'Gran Via', 'Calle de Alcala', 'Paseo de la Castellana', 'Calle Real',
      'Avenida de la Constitucion', 'Calle del Sol', 'Rambla de Catalunya', 'Calle Serrano',
      'Avenida de America', 'Calle San Vicente', 'Plaza Mayor',
    ],
    // `Calle Mayor, 12` — number last, after a comma.
    address: (rng, street) => `${street}, ${int(rng, 1, 180)}`,
    companyHeads: ['Iberica', 'Mediterraneo', 'Cantabria', 'Castilla', 'Levante', 'Atlantico', 'Andalucia', 'Montserrat'],
    companyTails: ['S.L.', 'S.A.', 'y Asociados S.L.', 'Servicios S.L.', 'Grupo S.A.', 'Hermanos S.L.'],
    phone: (rng) => `+34 9${digits(rng, 2)} ${digits(rng, 3)} ${digits(rng, 3)}`,
    domains: ['example.es', 'ejemplo.es', 'example.org'],
  },
};

const corpusOf = (locale) => CORPUS[localeOf(locale)];

/** The lists themselves, for code that draws from them with an rng of its own. */
export const firstNames = (locale) => corpusOf(locale).firstNames;
export const lastNames = (locale) => corpusOf(locale).lastNames;
/** `[[name, postcode], …]` — a pair, because a city with somebody else's postcode is a city that
 *  fails whatever matches on both. */
export const cities = (locale) => corpusOf(locale).cities;

// ---------------------------------------------------------------------------------------------
// The generators
// ---------------------------------------------------------------------------------------------

/**
 * A whole person, coherent.
 *
 * Coherent is the point: the city and the postcode belong together, the email is built from the
 * name, the country matches the locale. Assembling one out of `firstName()` and `city()` and
 * `email()` would give you a Berliner with a Marseille postcode and an address nobody would believe,
 * which is exactly the kind of detail that sends somebody debugging their own service.
 */
export function personWith(rng, locale) {
  const corpus = corpusOf(locale);
  const firstName = pick(rng, corpus.firstNames);
  const lastName = pick(rng, corpus.lastNames);
  const [city, zipCode] = pick(rng, corpus.cities);
  return {
    firstName,
    lastName,
    fullName: `${firstName} ${lastName}`,
    dateOfBirth: birthDateWith(rng, 18, 80),
    email: emailWith(rng, firstName, lastName, pick(rng, corpus.domains)),
    phone: corpus.phone(rng),
    street: corpus.address(rng, pick(rng, corpus.streets)),
    city,
    zipCode,
    country: corpus.country,
  };
}

/** An address whose parts agree, and a `line` for the places that want one string. */
export function addressWith(rng, locale) {
  const corpus = corpusOf(locale);
  const [city, zipCode] = pick(rng, corpus.cities);
  const street = corpus.address(rng, pick(rng, corpus.streets));
  return {
    street,
    city,
    zipCode,
    country: corpus.country,
    line: `${street}, ${zipCode} ${city}`,
  };
}

/** ASCII, lower case, no spaces — an address a mail server would accept and a regex will match. */
const foldable = { ä: 'ae', ö: 'oe', ü: 'ue', ß: 'ss', é: 'e', è: 'e', ê: 'e', ë: 'e', à: 'a', â: 'a', ç: 'c', î: 'i', ï: 'i', ô: 'o', û: 'u', ù: 'u' };
const fold = (value) =>
  String(value ?? '')
    .toLowerCase()
    .replace(/[äöüßéèêëàâçîïôûù]/g, (char) => foldable[char])
    .replace(/[^a-z0-9]+/g, '.')
    .replace(/^\.+|\.+$/g, '');

export function emailWith(rng, first, last, domain) {
  const local = [fold(first), fold(last)].filter(Boolean).join('.') || `user${digits(rng, 4)}`;
  return `${local}@${domain ?? pick(rng, CORPUS.en.domains)}`;
}

export function birthDateWith(rng, minAge = 18, maxAge = 80) {
  const now = new Date();
  const year = now.getFullYear() - int(rng, Number(minAge), Number(maxAge));
  const month = int(rng, 1, 12);
  // 28 rather than the month's real length: every year has a 28th, and a mock customer's birthday
  // is not the place to discover February.
  const day = int(rng, 1, 28);
  return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

// ---------------------------------------------------------------------------------------------
// Bank details
// ---------------------------------------------------------------------------------------------

/** How long each country's account part is, and of what. `n` digits, `a` letters, `c` either. */
const BBAN = {
  DE: 'nnnnnnnnnnnnnnnnnn',
  FR: 'nnnnnnnnnncccccccccccnn',
  GB: 'aaaannnnnnnnnnnnnn',
  NL: 'aaaannnnnnnnnn',
  ES: 'nnnnnnnnnnnnnnnnnnnn',
  IT: 'annnnnnnnnncccccccccccc',
  AT: 'nnnnnnnnnnnnnnnn',
  CH: 'nnnnncccccccccccc',
  BE: 'nnnnnnnnnnnn',
};

function mod97(value) {
  let remainder = 0;
  for (const char of value) {
    const digit = char >= '0' && char <= '9' ? char.charCodeAt(0) - 48 : char.charCodeAt(0) - 55;
    remainder = (remainder * (digit < 10 ? 10 : 100) + digit) % 97;
  }
  return remainder;
}

/**
 * A structurally valid IBAN, with real check digits.
 *
 * The digits are not decoration. Anything that parses an IBAN runs mod-97 — Java's `Iban.parse`
 * throws on a bad one — so an invented number without them fails inside the service under test and
 * looks like a *data* defect rather than the happy path you were trying to drive.
 */
export function ibanWith(rng, locale) {
  const country = String(locale ?? '').trim().toUpperCase();
  const code = BBAN[country] ? country : corpusOf(locale).country;
  const bban = [...BBAN[code]]
    .map((kind) => (kind === 'n' ? digits(rng, 1) : kind === 'a' ? letters(rng, 1) : alphaNumeric(rng, 1)))
    .join('');
  const check = 98 - mod97(`${bban}${code}00`);
  return `${code}${String(check).padStart(2, '0')}${bban}`;
}

/** `DEUTDEFFXXX` — eight or eleven characters, bank + country + location + branch. */
export function bicWith(rng, locale) {
  const country = String(locale ?? '').trim().toUpperCase();
  const code = BBAN[country] ? country : corpusOf(locale).country;
  return `${letters(rng, 4)}${code}${alphaNumeric(rng, 2)}${rng() < 0.5 ? '' : alphaNumeric(rng, 3)}`;
}

// ---------------------------------------------------------------------------------------------
// Filler
// ---------------------------------------------------------------------------------------------

/** Not lorem ipsum: real words, so a note that ends up in a screenshot reads as a note. */
const WORDS = [
  'account', 'balance', 'transfer', 'pending', 'review', 'attached', 'reference', 'statement',
  'received', 'processed', 'branch', 'notice', 'deadline', 'response', 'document', 'confirmed',
  'partial', 'remaining', 'quarterly', 'annual', 'internal', 'customer', 'request', 'approved',
  'declined', 'forwarded', 'archived', 'urgent', 'routine', 'follow', 'clarification', 'evidence',
];

export function wordsWith(rng, count = 6) {
  return Array.from({ length: Math.max(1, Number(count) || 1) }, () => pick(rng, WORDS)).join(' ');
}

export function sentenceWith(rng, count = 9) {
  const body = wordsWith(rng, count);
  return `${body[0].toUpperCase()}${body.slice(1)}.`;
}

/**
 * An organisation with money attached — a name, an address that agrees with it, and bank details.
 *
 * The counterpart to `personWith`, and coherent for the same reason: an organisation called
 * `Rheinland GmbH` sitting at a Marseille address with a French IBAN is the kind of detail that
 * sends somebody debugging their own service. One rng, one locale, one believable organisation.
 */
export function partyWith(rng, locale) {
  const corpus = corpusOf(locale);
  const address = addressWith(rng, locale);
  return {
    name: companyWith(rng, locale),
    address: address.line,
    street: address.street,
    city: address.city,
    zipCode: address.zipCode,
    country: address.country,
    iban: ibanWith(rng, corpus.country),
    bic: bicWith(rng, corpus.country),
    email: emailWith(rng, 'kontakt', null, pick(rng, corpus.domains)),
    phone: corpus.phone(rng),
  };
}

export function companyWith(rng, locale) {
  const corpus = corpusOf(locale);
  return `${pick(rng, corpus.companyHeads)} ${pick(rng, corpus.companyTails)}`;
}

// ---------------------------------------------------------------------------------------------
// What a config can call
// ---------------------------------------------------------------------------------------------

/**
 * The same generators, with the seed as an optional final argument.
 *
 * Folded into `standardFunctions`, so a config reaches them by name with nothing to import and
 * nothing to declare. The argument order is `(what varies…, locale, seed)` throughout: locale is the
 * thing you nearly always want to say, seed the thing you occasionally do.
 */
export const fakeFunctions = {
  /** A whole coherent person: names, birth date, email, phone, address, country. */
  person: (locale, seed) => personWith(rngOf(seed), locale),
  firstName: (locale, seed) => pick(rngOf(seed), corpusOf(locale).firstNames),
  lastName: (locale, seed) => pick(rngOf(seed), corpusOf(locale).lastNames),
  fullName: (locale, seed) => {
    const rng = rngOf(seed);
    const corpus = corpusOf(locale);
    return `${pick(rng, corpus.firstNames)} ${pick(rng, corpus.lastNames)}`;
  },
  /** With a first and last name, the address is built from them; with neither, from nobody. */
  email: (first, last, locale, seed) => {
    const rng = rngOf(seed);
    return emailWith(rng, first, last, pick(rng, corpusOf(locale).domains));
  },
  phone: (locale, seed) => corpusOf(locale).phone(rngOf(seed)),
  company: (locale, seed) => companyWith(rngOf(seed), locale),
  /** A whole coherent organisation: name, address, IBAN, BIC — the counterpart to a person. */
  party: (locale, seed) => partyWith(rngOf(seed), locale),

  /** `{ street, city, zipCode, country, line }` — the parts agree with each other. */
  address: (locale, seed) => addressWith(rngOf(seed), locale),
  street: (locale, seed) => addressWith(rngOf(seed), locale).street,
  city: (locale, seed) => addressWith(rngOf(seed), locale).city,
  postcode: (locale, seed) => addressWith(rngOf(seed), locale).zipCode,
  country: (locale) => corpusOf(locale).country,
  countryName: (locale) => corpusOf(locale).countryName,

  /** Valid check digits, so whatever parses it on the other side accepts it. */
  iban: (locale, seed) => ibanWith(rngOf(seed), locale),
  bic: (locale, seed) => bicWith(rngOf(seed), locale),

  birthDate: (minAge, maxAge, seed) => birthDateWith(rngOf(seed), minAge ?? 18, maxAge ?? 80),
  words: (count, seed) => wordsWith(rngOf(seed), count ?? 6),
  sentence: (count, seed) => sentenceWith(rngOf(seed), count ?? 9),

  /** The locale a value resolves to — `locale('GERMANY')` is `'de'`. Mostly for finding out why
   *  something came back English. */
  locale: (value) => localeOf(value),
};
