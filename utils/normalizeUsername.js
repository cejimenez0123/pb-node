
const RESERVED_USERNAME_BRANDS = [
  {
    name: "plumbum",
    aliases: [
      "plumbum",
      "plumbumm",
    ],
    allow: ["plumber"],
  },
  {
    name: "solbao",
    aliases: [
      "solbao",
      "solbaosounds",
      "solbaosound",
      "soulbao",
    ],
  },
  {
    name: "decibao",
    aliases: [
      "decibao",
      "cibao",
      "desibao",
      "dezibao",
    ],
  },
];

const RESERVED_USERNAME_SUFFIXES = [
  "official",
  "really",
  "real",
  "team",
  "app",
  "hq",
  "inc",
  "co",
  "community",
  "writers",
  "writer",
  "sounds",
  "sound",
  "music",
  "records",
  "studio",
  "media",
  "the",
];

const USERNAME_CONFUSABLES = {
  // Cyrillic lookalikes
  "а": "a",
  "е": "e",
  "о": "o",
  "р": "p",
  "с": "c",
  "х": "x",
  "у": "y",
  "і": "i",
  "ј": "j",
  "к": "k",
  "м": "m",
  "т": "t",
  "в": "b",
  "н": "h",
  "ѕ": "s",
  "ԁ": "d",

  // Greek lookalikes
  "α": "a",
  "ο": "o",
  "ρ": "p",
  "ι": "i",
  "κ": "k",
  "μ": "m",
  "τ": "t",
  "ν": "v",
  "χ": "x",
  "ε": "e",

  // Common numeric substitutions
  "0": "o",
  "1": "l",
  "3": "e",
  "4": "a",
  "5": "s",
  "7": "t",
  "8": "b",
};

const normalizeUsername = (value = "") => {
  return String(value)
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(
      /[\u0430-\u044f\u0450-\u045f\u03b1-\u03c9]/g,
      (char) => USERNAME_CONFUSABLES[char] || char
    )
    .replace(
      /[а-яёα-ω]/g,
      (char) => USERNAME_CONFUSABLES[char] || char
    )
    .replace(/[^a-z0-9]/g, "")
    // Common visual trick: rn can resemble m.
    .replace(/rn/g, "m");
};

const isWithinEditDistance = (a, b, maxDistance = 1) => {
  if (Math.abs(a.length - b.length) > maxDistance) {
    return false;
  }

  const previous = Array.from(
    { length: b.length + 1 },
    (_, i) => i
  );

  for (let i = 1; i <= a.length; i++) {
    const current = [i];

    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;

      current[j] = Math.min(
        current[j - 1] + 1,
        previous[j] + 1,
        previous[j - 1] + cost
      );
    }

    previous.splice(0, previous.length, ...current);
  }

  return previous[b.length] <= maxDistance;
};

const isReservedUsername = (username) => {
  const normalized = normalizeUsername(username);

  if (!normalized) return false;

  for (const brand of RESERVED_USERNAME_BRANDS) {
    const protectedNames = brand.aliases.map(normalizeUsername);

    // Explicit exceptions.
    if (
      brand.allow?.some(
        (allowed) => normalizeUsername(allowed) === normalized
      )
    ) {
      return false;
    }

    for (const protectedName of protectedNames) {
      // Exact match or embedded brand name.
      if (normalized.includes(protectedName)) {
        return true;
      }

      // Known brand prefixes and suffixes.
      for (const suffix of RESERVED_USERNAME_SUFFIXES) {
        const normalizedSuffix = normalizeUsername(suffix);

        if (
          normalized === protectedName + normalizedSuffix ||
          normalized === normalizedSuffix + protectedName
        ) {
          return true;
        }
      }

      // Catch small misspellings of the complete handle.
      if (
        normalized.length >= 4 &&
        isWithinEditDistance(normalized, protectedName, 1)
      ) {
        return true;
      }
    }
  }

  return false;
};


module.exports = {isReservedUsername,normalizeUsername}