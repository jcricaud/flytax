// Utilities shared between the Transavia France parsers
// (transaviaPVParser.js and transaviaIRParser.js)

// English month names → 2-digit month index, used to read the header
// "TEST PILOT-XXX (...)                              August 2025"
export const TO_MONTHS_EN = [
    "january", "february", "march", "april", "may", "june",
    "july", "august", "september", "october", "november", "december"
];

// Convert local Paris HH:MM time on a given calendar day to ISO UTC.
// Transavia France monthly tables show times in local Paris time
// (DST sensitive: UTC+2 in summer, UTC+1 in winter).
//
// We rely on a known property of "Europe/Paris": the offset switches
// between +01:00 and +02:00 only at well-defined boundaries (last
// Sunday of March / October, 01:00 UTC). For a given (year, month, day,
// hour, minute) tuple expressed in local Paris time, the corresponding
// UTC instant can be computed by trying both offsets and picking the
// one whose round-trip to local Paris matches the input.
//
// This avoids pulling in a full timezone library: the existing flytax
// runtime already uses Date.toLocaleString("en-GB", {timeZone: ...})
// for the reverse direction (UTC → local) in iso2TZ. Here we do the
// inverse, in pure ECMAScript with no extra dependency.
//
// Returns: ISO 8601 string ending in "Z", suitable for new Date(Date.parse()).
//
// Example: localFR2isoUTC("2025-08-04", "16:20") -> "2025-08-04T14:20Z"
//          localFR2isoUTC("2025-01-15", "07:30") -> "2025-01-15T06:30Z"
export const localFR2isoUTC = (isoDate, hhmm) => {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(isoDate)) {
        throw new Error(`localFR2isoUTC: invalid date "${isoDate}"`);
    }
    if (!/^\d{1,2}:\d{2}$/.test(hhmm)) {
        throw new Error(`localFR2isoUTC: invalid time "${hhmm}"`);
    }
    const [hh, mm] = hhmm.split(":");
    const hourPad = hh.padStart(2, "0");
    // Try both offsets and pick the one that round-trips correctly.
    for (const offset of ["+02:00", "+01:00"]) {
        const candidate = `${isoDate}T${hourPad}:${mm}:00${offset}`;
        const utc = new Date(candidate);
        // Read back the wall-clock time in Europe/Paris from this instant
        const back = utc.toLocaleString("en-GB", {
            timeZone: "Europe/Paris",
            hour12: false,
            year: "numeric", month: "2-digit", day: "2-digit",
            hour: "2-digit", minute: "2-digit"
        });
        const m = /(\d{2})\/(\d{2})\/(\d{4}),?\s+(\d{2}):(\d{2})/.exec(back);
        if (m) {
            const [, d, mo, y, h, mi] = m;
            if (`${y}-${mo}-${d}` === isoDate && `${h}:${mi}` === `${hourPad}:${mm}`) {
                // Round-trip OK → this offset is the correct one
                const isoUtc = utc.toISOString();
                // Trim seconds and milliseconds: "2025-08-04T14:20:00.000Z" -> "2025-08-04T14:20Z"
                return isoUtc.substring(0, 16) + "Z";
            }
        }
    }
    // Should never happen for a valid local Paris timestamp; we throw
    // rather than silently returning a wrong value.
    throw new Error(`localFR2isoUTC: cannot resolve "${isoDate} ${hhmm}" in Europe/Paris`);
};

// Parse a Transavia "Affectation" string into an ordered list of segments.
//
// Convention observed in the monthly activity tables:
//   - The first code is the starting airport of the day (no prefix).
//   - Subsequent codes are preceded by either "-" (commercial flight)
//     or "*" (positioning / MEP).
//
// Examples:
//   "ORY-TNG-NTE"              -> [ORY, TNG flight, NTE flight]
//   "NTE-TUN-NTE*GNT*GPY*ORY"  -> [NTE, TUN flight, NTE flight, GNT mep, GPY mep, ORY mep]
//   "BOD*BOD*GPM*ORY"          -> [BOD, BOD mep, GPM mep, ORY mep]
//
// Internal codes for ground positioning are MOSTLY French SNCF train
// stations used for TGV repositioning between regional bases (NTE,
// BOD, TLS, RNS, SXB) and the Paris area (ORY). The "G*" prefix is
// reserved for stations:
//
//   GPL = Gare de Paris-Lyon         GST = Gare de Strasbourg
//   GPM = Gare de Paris-Montparnasse GNT = Gare de Nantes
//   GPE = Gare de Paris-Est          GPY = Paris area station (exact ID TBC)
//   GPN = Gare de Paris-Nord
//
// To extend this mapping, just add an entry to TO_STATION_NAMES below.
// Codes not present in the mapping are still recognised as stations
// via the "G**" prefix heuristic — they get a generic label and an
// "unknown_station" warning hint, but the parser keeps working.
//
// Returns: array of segments, each with:
//   { iata, mep, kind, label }
//   - iata: the 3-letter code as found in the document
//   - mep:  true if positioning (preceded by "*"), false if flight or
//           starting airport
//   - kind: "flight"        -> commercial flight segment
//           "train"         -> SNCF station (G** prefix recognised)
//           "unknown_mep"   -> MEP segment but not a recognised station
//                              and not a known IATA airport
//   - label: human-readable name when known, otherwise the bare code
//
// IMPORTANT: The very first segment of a day (the starting point) is
// emitted with mep=false even if it is in fact a station code. This is
// the convention used by the Transavia document and matches the way
// rotations are reconstructed: we only care that the PNT was physically
// at that location at the start of the day, regardless of how they
// arrived there (the previous day already accounted for the trip in).

// Maintainer note: SNCF station codes used by Transavia France for
// crew TGV positioning. Add new entries as they appear in the tables.
// The naming convention is "G" + 2-3 letter city/station hint.
const TO_STATION_NAMES = {
    "GPL": "Gare de Paris-Lyon",
    "GPM": "Gare de Paris-Montparnasse",
    "GPE": "Gare de Paris-Est",
    "GPN": "Gare de Paris-Nord",
    "GST": "Gare de Strasbourg",
    "GNT": "Gare de Nantes",
    "GBO": "Gare de Bordeaux Saint-Jean",
    "GLI": "Gare de Lille Europe",
    "GLY": "Gare de Lyon Part-Dieu",
    "GMA": "Gare de Marseille Saint-Charles",
    "GRN": "Gare de Rennes",
    "GTL": "Gare de Toulouse Matabiau"
    // GPY: present in the wild (e.g. NTE-TUN-NTE*GNT*GPY*ORY) but
    // exact station not yet confirmed. Falls through to the "G**"
    // heuristic below and is labelled "Gare (GPY)".
};

// Detect a station code: any 3-letter all-caps code starting with "G"
// that is not a known IATA airport. We deliberately do NOT consult
// airports.json here to avoid coupling — the caller can pass an
// optional iataMap/iata2country function for airport disambiguation.
const STATION_CODE_RE = /^G[A-Z]{2}$/;

// Classify a segment code given whether it appears in MEP context
// (after "*"). Returns { kind, label }.
//
// Possible kinds:
//   "flight" — non-MEP segment (commercial flight or starting point)
//   "train"  — MEP via a known SNCF station (or G** heuristic)
//   "mep"    — MEP via any other means (typically an airport reached
//              by ground transport, e.g. "*ORY" at end of a TGV chain)
//
// We deliberately do NOT consult airports.json: that's the rotation
// builder's job (via iata2country). Here we only enrich with a
// human-readable label for UI display, and "mep" is a safe default
// for codes we cannot positively identify as stations.
const classifyCode = (iata, isMep) => {
    if (!isMep) {
        return { kind: "flight", label: iata };
    }
    if (Object.prototype.hasOwnProperty.call(TO_STATION_NAMES, iata)) {
        return { kind: "train", label: TO_STATION_NAMES[iata] };
    }
    if (STATION_CODE_RE.test(iata)) {
        // Looks like a station but unknown: keep going, just label it.
        return { kind: "train", label: `Gare (${iata})` };
    }
    // MEP via airport (or other means). The label stays as the bare
    // code; the rotation builder will resolve it to a country if needed.
    return { kind: "mep", label: iata };
};

export const parseAffectation = (str) => {
    if (!str || typeof str !== "string") return [];
    const trimmed = str.trim();
    // Split on - or * while keeping the separator
    // We tokenize by walking the string.
    const segments = [];
    let i = 0;
    // First token has no separator
    const firstMatch = /^([A-Z]{3})/.exec(trimmed);
    if (!firstMatch) return [];
    {
        const iata = firstMatch[1];
        const cls = classifyCode(iata, false);
        segments.push({ iata, mep: false, kind: cls.kind, label: cls.label });
    }
    i = firstMatch[1].length;
    while (i < trimmed.length) {
        const sep = trimmed[i];
        const codeMatch = /^([A-Z]{3})/.exec(trimmed.substring(i + 1));
        if (!codeMatch) break;
        const iata = codeMatch[1];
        if (sep === "-") {
            const cls = classifyCode(iata, false);
            segments.push({ iata, mep: false, kind: cls.kind, label: cls.label });
        } else if (sep === "*") {
            const cls = classifyCode(iata, true);
            segments.push({ iata, mep: true, kind: cls.kind, label: cls.label });
        } else {
            // Unknown separator → stop parsing rather than guessing
            break;
        }
        i += 1 + iata.length;
    }
    return segments;
};

// Public read-only accessor for the station mapping. Useful for tests
// and for UI components that want to display a list of recognised codes.
export const getStationNames = () => Object.assign({}, TO_STATION_NAMES);

// Non-flight activity keywords seen in the "Affectation" column.
// These trigger lines that LOOK like a 3-letter code but are actually
// status keywords (OFF RECUP, CP sur jour blanc, Conges Annuels,
// JOUR OFF, JOUR OFF DESIDERATA, Simu 1/7, Entrainement FT2, Blanc...).
// We list the leading words rather than full strings to be robust to
// suffixes/whitespace.
const TO_NON_FLIGHT_PREFIXES = [
    "OFF", "JOUR", "CP", "CONGES", "SIMU", "ENTRAINEMENT",
    "BLANC", "STAGE", "RECUP", "FORMATION", "MED", "VISITE"
];

// Detect whether an "Affectation" string represents a flight day
// (i.e. starts with a real 3-letter IATA code followed by either
// end-of-string, "-" or "*", as opposed to "JOUR OFF",
// "Conges Annuels", "Simu 1/7", "Entrainement FT2", "OFF RECUP", etc.).
//
// A flight line MUST contain at least one segment separator ("-" or "*"),
// because a single isolated 3-letter code in this column has never been
// observed as a real flight day (TO France pilots always fly point to
// point, never just "stand at an airport"). Days like "BOD*BOD*GPM*ORY"
// (whole-day MEP repositioning) match because they contain "*".
export const isFlightLine = (affectation) => {
    if (!affectation || typeof affectation !== "string") return false;
    const trimmed = affectation.trim();
    // Reject explicit non-flight keywords (case-insensitive).
    const upperFirst = trimmed.split(/[\s_]/)[0].toUpperCase();
    if (TO_NON_FLIGHT_PREFIXES.indexOf(upperFirst) !== -1) return false;
    // Must start with a 3-letter IATA code followed by "-" or "*".
    return /^[A-Z]{3}[-*][A-Z]{3}/.test(trimmed);
};
