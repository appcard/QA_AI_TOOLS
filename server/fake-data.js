// Generators for fake/randomized run values (variables not drawn from a number
// pool). Kept separate from number-pools.js because these values are synthesized
// fresh each run rather than handed out from a saved, ever-incrementing cursor.

// A randomized, throwaway e-mail address. High entropy so enrolling many users in
// a row never collides. Only characters that survive `adb shell input text`
// unescaped are used (letters, digits, ".", "_", "@") — see adb.inputText.
// Domain defaults to the RFC-reserved example.com so nothing is ever delivered.
export function randomEmail({ domain = "example.com", prefix = "ntr" } = {}) {
  const rand = Math.random().toString(36).slice(2, 10); // up to 8 chars of [0-9a-z]
  const stamp = Date.now().toString(36).slice(-5); // time-based tail, also [0-9a-z]
  return `${prefix}.${stamp}${rand}@${domain}`.toLowerCase();
}

// Random person names. Small curated lists — plain ASCII letters so they type
// cleanly via `adb shell input text` and read as believable test users.
const FIRST_NAMES = [
  "James", "Mary", "John", "Patricia", "Robert", "Jennifer", "Michael", "Linda",
  "David", "Elizabeth", "William", "Barbara", "Richard", "Susan", "Joseph", "Jessica",
  "Thomas", "Sarah", "Charles", "Karen", "Daniel", "Emily", "Matthew", "Ashley",
  "Anthony", "Olivia", "Mark", "Emma", "Steven", "Sophia", "Andrew", "Grace",
];
const LAST_NAMES = [
  "Smith", "Johnson", "Williams", "Brown", "Jones", "Garcia", "Miller", "Davis",
  "Rodriguez", "Martinez", "Hernandez", "Lopez", "Gonzalez", "Wilson", "Anderson",
  "Taylor", "Moore", "Jackson", "Martin", "Lee", "Perez", "Thompson", "White",
  "Harris", "Sanchez", "Clark", "Ramirez", "Lewis", "Walker", "Young", "King",
];
const pick = (arr) => arr[Math.floor(Math.random() * arr.length)];

export function randomFirstName() { return pick(FIRST_NAMES); }
export function randomLastName() { return pick(LAST_NAMES); }

// Birthday parts for the account-setup screen's Month/Day spinners.
const MONTHS = [
  "January", "February", "March", "April", "May", "June",
  "July", "August", "September", "October", "November", "December",
];
// Spanish month names, as the terminal's month spinner shows them once the
// keypad's "Esp" button has switched the app to Spanish.
const MONTHS_ES = [
  "Enero", "Febrero", "Marzo", "Abril", "Mayo", "Junio",
  "Julio", "Agosto", "Septiembre", "Octubre", "Noviembre", "Diciembre",
];
export function randomMonth({ lang } = {}) { return pick(lang === "es" ? MONTHS_ES : MONTHS); }

// A random day-of-month as a plain string ("1".."31"). Defaults to 1–9: the day
// spinner is a scrollable dropdown and only the first ~10 items are on screen /
// in the UI dump, so higher days can't be tapped without scrolling. Widen the
// range via {min,max} on the variable once the flow can scroll the list.
export function randomDay({ min = 1, max = 9 } = {}) {
  const lo = Math.max(1, Math.floor(min));
  const hi = Math.max(lo, Math.min(31, Math.floor(max)));
  return String(lo + Math.floor(Math.random() * (hi - lo + 1)));
}

// Resolve a non-pool variable definition to a generated value. Returns undefined
// for an unknown/unsupported type so the caller can skip it.
export function generate(v) {
  switch (v && v.type) {
    case "email":
      return randomEmail(v);
    case "firstName":
      return randomFirstName();
    case "lastName":
      return randomLastName();
    case "month":
      return randomMonth(v);
    case "day":
      return randomDay(v);
    default:
      return undefined;
  }
}
