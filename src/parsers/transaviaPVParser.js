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

import { buildRots, addIndemnities, iata2country, iso2FR } from "./ep5Parser";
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

// Match a day-line in the PV section. The parser must handle TWO text
// formats because the production app extracts PDF text with pdf.js
// (which joins tokens with "_"), whereas our reference fixtures come
// from `pdftotext -layout` (spaces + newlines).
//
// We normalise both formats at parser entry by replacing every "_"
// with "\n" (the underscores in pdf.js output mark token boundaries
// the same way newlines do in layout output, and the layout fixtures
// contain no underscore at all). After normalisation each token sits
// on its own line, so the regex below works uniformly.
//
// Constraints baked into the pattern:
//   - day must be a real 01-31 (rules out HCa/PV column digits like
//     "12" being read as a day-of-month);
//   - affectation must START with an uppercase letter (rules out
//     decimal column values like "3.5" being mistaken for an
//     affectation token).
//
// Group 1: day of month (01-31)
// Group 2: Affectation (flight chain like "ORY-TNG-NTE" /
//          "BOD*GPM*ORY", or non-flight keyword like "JOUR OFF" /
//          "Conges Annuels"; may contain ASCII or accented letters,
//          internal single spaces, dashes, asterisks, slashes;
//          never crosses a newline)
// Group 3: Dpt prog (HH:MM)
// Group 4: Arr prog (HH:MM)
const DAY_LINE_RE = /(0[1-9]|[12]\d|3[01])\s+([A-Z][^\n]*?)\s+(\d{2}:\d{2})\s+(\d{2}:\d{2})/g;

// Match the header line that contains the month/year, in English:
//   "TEST PILOT-XXX (OPL/0000000)        August 2025"
// We match the month name only at a word boundary, then a 4-digit
// year. Month names are matched case-insensitively because the
// document uses TitleCase but we are defensive.
const HEADER_DATE_RE = new RegExp(
    `\\b(${TO_MONTHS_EN.join("|")})\\s+(20\\d{2})\\b`,
    "i"
);

// End-of-PV-section markers. We stop reading day lines when we hit
// either the monthly total, the HC section header, or the page footer.
const PV_SECTION_END = /Total\s+du\s+mois|RELEVE\s+D'ACTIVITE\s+DECOMPTEE|Licensed\s+to\s+Transavia\s+France/;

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

// HH:MM <-> minutes-since-midnight helpers, used to distribute time
// across the legs of a same-day multi-stop chain.
const hhmmToMin = (hhmm) => {
    const [h, m] = hhmm.split(":").map((s) => parseInt(s, 10));
    return h * 60 + m;
};
const minToHHMM = (mins) => {
    const h = Math.floor(mins / 60).toString().padStart(2, "0");
    const m = (mins % 60).toString().padStart(2, "0");
    return `${h}:${m}`;
};

// Build a rich rotation summary by concatenating the Affectation
// strings of every civil day spanned by the rotation, merging at the
// shared boundary IATA so the chain reads naturally as a single
// route. Découcher (overnight) airports — i.e. the boundary IATAs
// between two flight days when that IATA is NOT a base — are wrapped
// in square brackets so the user can spot them at a glance.
//
// Examples:
//   day J  : "ORY-LIS-ORY-PGF"   (with PGF overnight)
//   day J+1: "PGF-ORY"           (return next day)
//   result : "ORY-LIS-ORY-[PGF]-ORY"
//
//   days 11-14: "ORY-BIQ" / "BIQ-ORY-PGF" / "PGF-ORY-PMO" / "PMO-ORY"
//   result : "ORY-[BIQ]-ORY-[PGF]-ORY-[PMO]-ORY"
//
// The default buildRots summary collapses to "ORY-<night>-ORY",
// which loses the daytime touchdowns that aren't overnighted at.
// The rich summary restores them while the brackets keep the
// découcher locations immediately visible — the "n ON" UI label and
// the formula (e.g. "1.5 x FR") still convey the same information
// quantitatively.
//
// Returns null when:
//   - the rotation crosses civil months (let mergeRots handle it),
//   - we have no Affectation for any day in the span,
//   - the chain ends up empty.
const buildRichSummary = (rot, dailyAffectation, base) => {
    const startDate = rot.start.substring(0, 10);
    const endDate = rot.end.substring(0, 10);
    if (startDate.substring(0, 7) !== endDate.substring(0, 7)) return null;
    const startDay = parseInt(startDate.substring(8, 10), 10);
    const endDay = parseInt(endDate.substring(8, 10), 10);
    const isBase = (iata) => base.indexOf(iata) !== -1;

    const all = [];
    for (let d = startDay; d <= endDay; d++) {
        const dayStr = d.toString().padStart(2, "0");
        const affect = dailyAffectation[dayStr];
        if (!affect) continue;
        const segs = parseAffectation(affect).map((s) => Object.assign({}, s));
        if (segs.length === 0) continue;
        // Drop the day's leading IATA when it duplicates the airport
        // we ended the previous day at (typical multi-day pattern:
        // day J ends at PGF, day J+1 affectation starts with PGF).
        // The shared IATA is a découcher if it isn't at a base — mark
        // the kept (previous-day) entry so the formatter wraps it in
        // brackets.
        if (all.length > 0 && all[all.length - 1].iata === segs[0].iata) {
            if (!isBase(all[all.length - 1].iata)) {
                all[all.length - 1].decoucher = true;
            }
            segs.shift();
        }
        all.push(...segs);
    }
    if (all.length === 0) return null;

    const fmt = (seg) => seg.decoucher ? `[${seg.iata}]` : seg.iata;
    let s = fmt(all[0]);
    for (let i = 1; i < all.length; i++) {
        s += (all[i].mep ? "*" : "-") + fmt(all[i]);
    }
    return s;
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

    // Normalise pdf.js output (tokens joined by "_") to the same shape
    // as `pdftotext -layout` output (tokens separated by whitespace).
    // The layout fixtures used in tests contain no "_" at all, so this
    // replacement is a no-op for them.
    text = text.replace(/_/g, "\n");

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
    // Map of "DD" -> Affectation string from the PV table. Used to
    // override the rotation summary for single-day rotations: the raw
    // Affectation already contains the full chain (e.g. "ORY-TUN-ORY"
    // or "ORY-MPL-ALG-ORY"), whereas buildRots' default summary for a
    // 1-day rot collapses to "ORY-ORY" because the night-filling pass
    // happens AFTER rotSummary is computed (see ep5Parser.js).
    const dailyAffectation = {};
    let match;
    DAY_LINE_RE.lastIndex = 0;
    while ((match = DAY_LINE_RE.exec(pvText)) !== null) {
        const [, dayStr, affectationRaw, dptProg, arrProg] = match;
        const affectation = affectationRaw.trim();

        if (!isFlightLine(affectation)) continue;
        dailyAffectation[dayStr] = affectation;

        const segments = parseAffectation(affectation);
        if (segments.length < 2) continue;

        // Two emission strategies:
        //
        // 1. Pure-commercial chain (no MEP segment after the start):
        //    emit ONE synthetic flight per leg, with times distributed
        //    evenly across the day's [Dpt prog, Arr prog] interval.
        //    This is what makes same-day round trips like ORY-TUN-ORY
        //    visible to buildRots — otherwise dep == arr would collapse
        //    them into a "rotation sur base" (outOfBase = 0).
        //
        // 2. Chain with MEP positioning (e.g. SXB*GST*GPE*ORY for a TGV
        //    return): emit a SINGLE synthetic flight from the first to
        //    the last IATA. Train stations like GPM/GST/GPE are not in
        //    airports.json, so we cannot pass them through buildRots
        //    without producing "Code IATA inconnu" errors. The legacy
        //    single-flight collapse keeps these chains usable while
        //    still recording the right destination at end-of-day.
        const isPureCommercial = segments.slice(1).every((s) => !s.mep);

        if (isPureCommercial && segments.length >= 3) {
            const N = segments.length - 1;       // number of legs
            const dptMin = hhmmToMin(dptProg);
            let arrMin = hhmmToMin(arrProg);
            if (arrMin <= dptMin) arrMin += 24 * 60; // crosses midnight
            const totalMin = arrMin - dptMin;

            for (let k = 0; k < N; k++) {
                const lsAbs = Math.round(dptMin + (k * totalMin) / N);
                const leAbs = Math.round(dptMin + ((k + 1) * totalMin) / N);
                const lsDayOff = Math.floor(lsAbs / (24 * 60));
                const leDayOff = Math.floor(leAbs / (24 * 60));
                const lsHHMM = minToHHMM(lsAbs % (24 * 60));
                const leHHMM = minToHHMM(leAbs % (24 * 60));

                let lsDate = { year, month, day: dayStr };
                for (let i = 0; i < lsDayOff; i++) {
                    lsDate = addOneDay(lsDate.year, lsDate.month, lsDate.day);
                }
                let leDate = { year, month, day: dayStr };
                for (let i = 0; i < leDayOff; i++) {
                    leDate = addOneDay(leDate.year, leDate.month, leDate.day);
                }

                flights.push({
                    stop: "",
                    dep: segments[k].iata,
                    arr: segments[k + 1].iata,
                    start: toIsoUTC(lsDate.year, lsDate.month, lsDate.day, lsHHMM),
                    end: toIsoUTC(leDate.year, leDate.month, leDate.day, leHHMM)
                });
            }
        } else {
            // Single-flight collapse for MEP-heavy or 2-segment chains.
            const dep = segments[0].iata;
            const arr = segments[segments.length - 1].iata;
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
    rots = addIndemnities(taxYear, rots, taxData, effectiveTzConverter, fileName);

    // Override the buildRots summary for complete rotations with the
    // rich per-day chain. Default rotSummary returns only
    // "[dep, ...nights distinct, arr]" which collapses daytime
    // touchdowns at base or other airports that the pilot does not
    // overnight at — e.g. an 11→14 rotation that hops back to ORY in
    // the middle of days 12 and 13 to ferry passengers reads as
    // "ORY-BIQ-PGF-PMO-ORY" instead of the actual
    // "ORY-BIQ-ORY-PGF-ORY-PMO-ORY". The night count and the formula
    // still communicate the découcher structure ("4 ON" / "3.5 x FR"
    // for that rotation).
    //
    // Incomplete '<' / '>' rotations are left untouched — mergeRots
    // recomputes their summary at cross-file merge time.
    for (const rot of rots) {
        if (rot.isComplete !== '<>') continue;
        const rich = buildRichSummary(rot, dailyAffectation, effectiveBase);
        if (rich) rot.summary = rich;
    }

    result.rots = rots;
    return result;
};
