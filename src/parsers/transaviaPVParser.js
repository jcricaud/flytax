// Parser for Transavia France monthly activity tables
// (RELEVE D'ACTIVITE REMUNEREE / RELEVE D'ACTIVITE DECOMPTEE)
//
// Document layout (one PDF page per month):
//
//   RELEVE D'ACTIVITE REMUNEREE (PV)
//   <employee header>                                    <Month> <Year>   <-- English month name
//   <column headers>
//
//   01   <Affectation>      <Dpt prog> <Arr prog>  ...    <-- one line per day, day-of-month not required to be contiguous
//   02   ...
//   ...
//   31   ...
//                Total du mois: ...                       <-- end of PV section
//
//   <PV summary blocks>
//
//   Licensed to Transavia France                          <-- footer signature
//
//   <form feed>
//
//   RELEVE D'ACTIVITE DECOMPTEE (HC)
//   <same data, different columns>                        <-- HC section, IGNORED by this parser
//   ...
//
// Key implementation notes:
//
// - Times in the table are LOCAL PARIS time, not UTC. We convert via
//   localFR2isoUTC so that downstream buildRots (which assumes UTC
//   inputs) sees consistent timestamps regardless of DST.
//
// - For each flight day, we synthesize ONE flight per day:
//   dep = first IATA in the Affectation chain
//   arr = last IATA in the Affectation chain (including MEP suffix
//         like "*ORY" because the rotation actually ends when the PNT
//         reaches base, even if by ground positioning)
//   start = "Dpt prog" of the day, in UTC
//   end   = "Arr prog" of the day, in UTC
//
//   Intermediate stops within the same day (e.g. ORY-TNG-NTE has TNG
//   as an intermediate) are NOT emitted because the table does not
//   give us their times. This is acceptable because the SNPL method
//   computes indemnities on rotation start/end and overnight stays,
//   not on individual segment durations.
//
// - Multi-day rotations with overnight stays are reconstructed
//   automatically by buildRots using the standard "first IATA of day J
//   != base => continuation" rule, because flights from day J-1 end
//   at a non-base airport and flights from day J start at that same
//   non-base airport, with >7h between them.
//
// - The HC section is NOT parsed: it duplicates the same flight data
//   as PV with slightly different productivity columns. We stop reading
//   at the "Total du mois:" line that closes the PV section.
//
// - Days with non-flight activities (JOUR OFF, Conges Annuels, Simu,
//   Entrainement, Blanc..., Montée au terrain..., etc.) are skipped
//   via isFlightLine. This matches the upstream flytax convention
//   (see ep5Parser.js line ~567 "Ce pattern ne prend pas les simus").
//
// - The base is ALWAYS Orly (ORY) for Transavia France pilots in v1.
//   Future evolutions could detect base from the Affectation patterns
//   (most rotations start/end at the same airport) but this is out of
//   scope for the initial PR.

import { buildRots, addIndemnities, iata2country, iso2FR, numberOfDays } from "./ep5Parser";
import {
    TO_MONTHS_EN,
    localFR2isoUTC,
    parseAffectation,
    isFlightLine
} from "./transaviaUtils";

// Transavia France pilots are always based at Orly. The flytax data
// model accepts an array of base IATA codes; we hardcode ["ORY"] here.
// If the user customised the base in the UI to something else, the
// caller (router) will pass it through and we honour that.
const TO_DEFAULT_BASE = ["ORY"];

// Match a day-line in the PV section. Layout (variable-width spaces):
//   "01   ORY-TNG-NTE                            16:20   22:10    16:37   ..."
//   "08   NTE-TUN-NTE*GNT*GPY*ORY                06:00   17:03    06:01   ..."
//   "01   CP sur jour blanc                      00:00   23:59"
//   "10   BOD*BOD*GPM*ORY                        15:10   18:45    15:10   ..."
//
// Group 1: day of month (01-31)
// Group 2: Affectation (everything up to the first HH:MM)
// Group 3: Dpt prog (HH:MM)
// Group 4: Arr prog (HH:MM)
const DAY_LINE_RE = /^(\d{2})\s+(.+?)\s+(\d{2}:\d{2})\s+(\d{2}:\d{2})/gm;

// Match the header line that contains the month/year, in English:
//   "TEST PILOT-XXX (OPL/0000000)        August 2025"
// We match the month name only at the start of a word boundary, then
// a 4-digit year. Month names are matched case-insensitively because
// the document uses TitleCase but we are defensive.
const HEADER_DATE_RE = new RegExp(
    `\\b(${TO_MONTHS_EN.join("|")})\\s+(20\\d{2})\\b`,
    "i"
);

// Signature that uniquely identifies a Transavia France PV document.
// We also check that it is the PV variant (not the IR relevé).
const TO_PV_SIGNATURE = /Licensed to Transavia France/;
const TO_PV_HEADER = /RELEVE D'ACTIVITE REMUNEREE/;

// End-of-PV-section markers. We stop reading day lines when we hit
// either the monthly total, the HC section header, or the page footer.
const PV_SECTION_END = /Total du mois:|RELEVE D'ACTIVITE DECOMPTEE|Licensed to Transavia France/;

// Internal helper: given a year (string "2025"), month (string "08")
// and a day-of-month (string "04") plus an HH:MM time, produce an
// ISO 8601 UTC string. Handles wrap-around when the arrival time
// is earlier than the departure time on the same day, which means
// the flight crossed midnight.
const toIsoUTC = (year, month, day, hhmm) => {
    return localFR2isoUTC(`${year}-${month}-${day}`, hhmm);
};

// Add one calendar day to an ISO date "YYYY-MM-DD" and return the
// new "YYYY-MM-DD". Uses Date.UTC to avoid local timezone surprises.
const addOneDay = (year, month, day) => {
    const d = new Date(Date.UTC(
        parseInt(year, 10),
        parseInt(month, 10) - 1,
        parseInt(day, 10)
    ));
    d.setUTCDate(d.getUTCDate() + 1);
    return {
        year: d.getUTCFullYear().toString(),
        month: (d.getUTCMonth() + 1).toString().padStart(2, "0"),
        day: d.getUTCDate().toString().padStart(2, "0")
    };
};

// Compare two HH:MM strings. Returns -1, 0, or 1.
const cmpHHMM = (a, b) => {
    const [ah, am] = a.split(":").map((s) => parseInt(s, 10));
    const [bh, bm] = b.split(":").map((s) => parseInt(s, 10));
    if (ah !== bh) return ah < bh ? -1 : 1;
    if (am !== bm) return am < bm ? -1 : 1;
    return 0;
};

// Parse the header to extract month and year.
// Returns { month: "08", year: "2025" } or throws.
const parseHeader = (text, fileName) => {
    const match = HEADER_DATE_RE.exec(text);
    if (!match) {
        throw new Error(`Transavia PV parser: month/year not found in ${fileName}`);
    }
    const monthIndex = TO_MONTHS_EN.indexOf(match[1].toLowerCase());
    return {
        month: (monthIndex + 1).toString().padStart(2, "0"),
        year: match[2]
    };
};

// Extract the PV section text only, dropping anything from the first
// section-end marker onwards. This prevents day lines from the HC
// section being read twice.
const extractPVSection = (text) => {
    const endMatch = PV_SECTION_END.exec(text);
    if (endMatch) {
        return text.substring(0, endMatch.index);
    }
    return text;
};

// Post-process rotations to fix the night-count overflow that
// buildRots produces for short-haul rotations where no flight
// crosses midnight.
//
// Background: buildRots was designed for AF EP5 long-haul rotations
// where individual flights routinely cross civil-day boundaries
// (e.g. CDG-NRT departing 23:00 and landing 11:00 next day). The
// "filling" loop in buildRots (around line 234 of ep5Parser.js)
// pads the nights array to length `days = numberOfDays + 1`,
// which assumes the last day of the rotation has at least one
// counted night.
//
// For TO France court-courrier, no flight crosses midnight: each
// flight stays inside a single civil day, and the "last day" of
// a multi-day rotation is just the morning return to base — no
// counted night. Without correction, a 11→14 rotation with 3
// real nights gets padded to 4 nights ([BIQ, PGF, PMO, PMO]),
// which would cause addIndemnities to over-pay one night.
//
// Fix: for complete rotations ('<>'), recompute the night count
// as numberOfDays(rot.start, rot.end). If the current nights
// array exceeds this count AND the trailing duplicates are all
// equal to the same airport (the filling marker), trim them.
//
// We also align rot.days to match, so addIndemnities sees a
// consistent (days, nights) pair.
//
// We do NOT alter rotations that have nights.length === 0 (within-
// base rotations), nor incomplete rotations '<' or '>' which span
// multiple files — those are merged across months by mergeRots and
// recompute their nights at merge time.
const adjustNightsForShortHaul = (rots) => {
    for (const rot of rots) {
        if (rot.isComplete !== "<>") continue;
        if (!rot.nights || rot.nights.length === 0) continue;
        // Expected nights = number of civil-day boundaries crossed
        // between the rot start and the rot end (in local FR time,
        // which is what rot.start / rot.end already are after the
        // tzConverter pass).
        const expected = numberOfDays(rot.start, rot.end);
        if (expected === 0) continue; // single-day, leave as-is
        if (rot.nights.length <= expected) continue; // nothing to trim
        // Trim trailing duplicates of the last airport. We only trim
        // contiguous duplicates of nights[expected-1] from the tail,
        // which is what buildRots' filling loop produces.
        const lastReal = rot.nights[expected - 1];
        while (rot.nights.length > expected
               && rot.nights[rot.nights.length - 1] === lastReal) {
            rot.nights.pop();
        }
        // Re-align rot.days. We use expected (number of nights),
        // matching what addIndemnities uses to validate the rotation
        // (it expects nights.length <= days).
        rot.days = expected;
        // Re-align rot.countries if it has been padded the same way.
        if (Array.isArray(rot.countries) && rot.countries.length > expected) {
            const lastCountry = rot.countries[expected - 1];
            while (rot.countries.length > expected
                   && rot.countries[rot.countries.length - 1] === lastCountry) {
                rot.countries.pop();
            }
        }
    }
    return rots;
};


//
// Signature matches the existing ep5Parser / ep5Parserf2 contract so
// the router can dispatch uniformly:
//   parser(text, fileName, fileOrder, taxYear, taxData, base, tzConverter)
// Returns: { type: "ep5", fileName, fileOrder, date: "YYYY-MM", rots }
//
// taxYear is a string like "2025". Files outside the tax year (e.g.
// a December 2024 file uploaded for a 2025 declaration) are returned
// with date set to "2025-00" (carry-over from previous year) following
// the convention used by ep5Parser.
export const transaviaPVParser = (text, fileName, fileOrder, taxYear, taxData, base, tzConverter) => {
    const result = { type: "ep5", fileName, fileOrder };
    const previousTaxYear = (parseInt(taxYear, 10) - 1).toString();
    const nextTaxYear = (parseInt(taxYear, 10) + 1).toString();

    const { month, year } = parseHeader(text, fileName);

    // Apply the same cross-year handling as ep5Parser:
    if (month === "01" && year === nextTaxYear) {
        result.date = `${taxYear}-13`;
    } else if (month === "12" && year === previousTaxYear) {
        result.date = `${taxYear}-00`;
    } else {
        result.date = `${year}-${month}`;
        if (year !== taxYear) {
            // Out-of-scope file: return early with no rots.
            return result;
        }
    }

    // Default to ORY base if caller passed nothing usable.
    const effectiveBase = (Array.isArray(base) && base.length) ? base : TO_DEFAULT_BASE;
    const effectiveTzConverter = tzConverter || iso2FR;

    // Restrict the search to the PV section to avoid reading HC duplicates.
    const pvText = extractPVSection(text);

    const flights = [];
    let match;
    DAY_LINE_RE.lastIndex = 0;
    while ((match = DAY_LINE_RE.exec(pvText)) !== null) {
        const [, dayStr, affectationRaw, dptProg, arrProg] = match;
        const affectation = affectationRaw.trim();

        if (!isFlightLine(affectation)) continue;

        const segments = parseAffectation(affectation);
        if (segments.length < 2) continue;

        // Synthetic flight for the day:
        // dep = first IATA, arr = last IATA (regardless of MEP flag).
        // The MEP flag only matters for understanding the chain; for
        // rotation building we care about where the PNT physically is
        // at the start and end of the day.
        const dep = segments[0].iata;
        const arr = segments[segments.length - 1].iata;

        // Determine arrival date: if arrival HH:MM < departure HH:MM,
        // the flight crossed midnight (rare but possible for late
        // returns, e.g. ORY*GPM*RNS finishing at 00:05).
        let arrDate = { year, month, day: dayStr };
        if (cmpHHMM(arrProg, dptProg) < 0) {
            arrDate = addOneDay(year, month, dayStr);
        }

        flights.push({
            stop: "",
            dep,
            start: toIsoUTC(year, month, dayStr, dptProg),
            arr,
            end: toIsoUTC(arrDate.year, arrDate.month, arrDate.day, arrProg)
        });
    }

    // Sort by start, then by end. Should be already in order, but
    // defensive sort matches what ep5Parser does.
    const sortedFlights = flights.sort((a, b) => {
        const c = a.start.localeCompare(b.start);
        if (c === 0) return a.end.localeCompare(b.end);
        return c;
    });

    let rots = buildRots(sortedFlights, {
        base: effectiveBase,
        tzConverter: effectiveTzConverter,
        iataMap: iata2country
    });
    rots = adjustNightsForShortHaul(rots);
    rots = addIndemnities(taxYear, rots, taxData, effectiveTzConverter, fileName);
    result.rots = rots;
    return result;
};
