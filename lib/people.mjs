/**
 * The pool of invented people, shared by everything here that needs one.
 *
 * Two places make up customers — `simulate.mjs`, filling in a document's subject, and
 * `customers.mjs`, filling in the fields a create request left blank — and they must draw from the
 * same well: a name that looks like it came from somewhere else is a name you have to think about,
 * and the whole point of a generated customer is that you do not.
 *
 * Its own file rather than one importing the other, because `simulate.mjs` already imports
 * `customers.mjs` to create them; the pool sitting in either would make that a cycle.
 */

export const FIRST_NAMES = ['Erika', 'Bernd', 'Lukas', 'Julia', 'Felix', 'Laura', 'Max', 'Sarah', 'Nadine', 'Jonas'];
export const LAST_NAMES = ['Mustermann', 'Schmidt', 'Muller', 'Weber', 'Meyer', 'Wagner', 'Becker', 'Hoffmann'];
export const DE_CITIES = [['Berlin', '14193'], ['Hamburg', '20095'], ['Munich', '80331'], ['Cologne', '50667'], ['Frankfurt', '60311'], ['Stuttgart', '70173']];
export const FR_CITIES = [['Paris', '75008'], ['Lyon', '69003'], ['Marseille', '13006'], ['Toulouse', '31000'], ['Nantes', '44000']];

/**
 * A whole person, all fields filled.
 *
 * `rng` takes a seeded generator when the caller has one (a simulated run replays exactly), and
 * defaults to `Math.random` when it does not — pressing Create in the console has nothing to replay.
 *
 * The date of birth and the city+zip are both filled deliberately: either one is enough for Directory
 * to match on (a tracked decision), and a customer who cannot be matched is a customer no document can reach.
 */
export function randomPerson({ french = false, rng = Math.random } = {}) {
  const pick = (list) => list[Math.floor(rng() * list.length)];
  const [city, zipCode] = pick(french ? FR_CITIES : DE_CITIES);
  const year = 1955 + Math.floor(rng() * 45);
  const month = 1 + Math.floor(rng() * 12);
  const day = 1 + Math.floor(rng() * 28);
  return {
    firstName: pick(FIRST_NAMES),
    lastName: pick(LAST_NAMES),
    dateOfBirth: `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`,
    city,
    zipCode,
  };
}
