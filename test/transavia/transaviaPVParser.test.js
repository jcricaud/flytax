// Tests for transaviaPVParser.
//
// Strategy:
// 1. Smoke test: parse every monthly fixture in the tax year 2025
//    and verify that no exception is thrown, that the structure
//    returned matches the expected ep5 contract, and that rotation
//    counts are sensible.
// 2. Detailed test: lock in the August 2025 reference month with
//    explicit expectations on rotation count, dates, and segments.
//    August 2025 is the "pivot" month around which we developed the
//    parser, so it gets the most thorough verification.
// 3. Cross-month tests: April and June 2025 cover overnight stay
//    rotations (4 days BOD, multi-day chains FAO, LIS, MAD).

import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { transaviaPVParser } from "../../src/parsers/transaviaPVParser";
import taxData from "../data/dataTest.json";
import { jest } from "@jest/globals";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const FIXTURES_DIR = path.join(__dirname, "fixtures");

const readFixture = (name) => fs.readFileSync(
    path.join(FIXTURES_DIR, name),
    "utf8"
);

// --- Smoke test: every PV fixture parses without error -----------------

test("parses every 2025 PV fixture without throwing", () => {
    const fixtures = fs.readdirSync(FIXTURES_DIR)
        .filter((f) => /^2025-\d{2}\.pv\.txt$/.test(f));
    expect(fixtures.length).toBeGreaterThanOrEqual(9);

    for (const file of fixtures) {
        const text = readFixture(file);
        const result = transaviaPVParser(
            text,
            file,
            0,
            "2025",
            taxData,
            ["ORY"],
            null
        );
        // Each result must conform to the ep5 contract.
        expect(result.type).toBe("ep5");
        expect(result.fileName).toBe(file);
        expect(result.date).toMatch(/^2025-(0[1-9]|1[0-3])$/);
        expect(Array.isArray(result.rots)).toBe(true);
        // Inside the tax year, we expect at least one rotation in any
        // month where the pilot flew at all. Our test pilot was active
        // every month of 2025, so this should hold.
        expect(result.rots.length).toBeGreaterThan(0);
        // Each rotation must have the standard shape produced by buildRots.
        for (const rot of result.rots) {
            expect(typeof rot.summary).toBe("string");
            expect(typeof rot.start).toBe("string");
            expect(typeof rot.end).toBe("string");
            expect(rot.isComplete).toMatch(/^[<>]*$|^<>$/);
            expect(Array.isArray(rot.nights)).toBe(true);
        }
    }
});

// --- December 2024 carries over as date "2025-00" ----------------------

test("December 2024 fixture is recognised as carry-over for tax year 2025", () => {
    const text = readFixture("2024-12.pv.txt");
    const result = transaviaPVParser(
        text,
        "2024-12.pv.txt",
        0,
        "2025",
        taxData,
        ["ORY"],
        null
    );
    expect(result.date).toBe("2025-00");
});

// --- Detailed reference month: August 2025 -----------------------------
// Activity for August 2025 (from the source PDF):
//   01 CP sur jour blanc          (no flight)
//   02 JOUR OFF                   (no flight)
//   03 JOUR OFF                   (no flight)
//   04 ORY-TNG-NTE                (flight, ends NTE -> overnight NTE)
//   05 NTE-ALG-NTE                (flight, ends NTE -> overnight NTE)
//   06 NTE-BIA-OUD-NTE            (flight, ends NTE -> overnight NTE)
//   07 NTE-DJE-NTE                (flight, ends NTE -> overnight NTE)
//   08 NTE-TUN-NTE*GNT*GPY*ORY    (flight + MEP TGV back, ends ORY)
//   09 JOUR OFF
//   ...
//   11 ORY-BIQ                    (flight, ends BIQ -> overnight BIQ)
//   12 BIQ-ORY-PGF                (flight, ends PGF -> overnight PGF)
//   13 PGF-ORY-PMO                (flight, ends PMO -> overnight PMO)
//   14 PMO-ORY                    (flight, ends ORY)
//   15 ORY-EVN-ORY                (flight, single-day rotation)
//   16-31 various non-flight days
//
// Expected: 3 rotations.
//   Rot 1: 04..08, 4 nights NTE
//   Rot 2: 11..14, 1 night BIQ + 1 night PGF + 1 night PMO
//   Rot 3: 15, single-day Yerevan
test("August 2025 produces 3 rotations with expected structure", () => {
    const text = readFixture("2025-08.pv.txt");
    const result = transaviaPVParser(
        text,
        "2025-08.pv.txt",
        0,
        "2025",
        taxData,
        ["ORY"],
        null
    );
    expect(result.date).toBe("2025-08");
    expect(result.rots.length).toBe(3);

    // Rotation 1: NTE base for 4 actual overnights, returns ORY via
    // TGV on day 8. The nights array carries one entry per civil day
    // of the rotation (the last entry represents the half-day return
    // morning, per SNPL Mémento Fiscal Exemple 3 — "1.5 x DE" for a
    // 1-night rotation = 1 full overnight day + 0.5 return day).
    // For 04→08 spanning 5 calendar days, that gives 5 entries; the
    // formula resolves to 5 - 0.5 = 4.5 x FR.
    const r1 = result.rots[0];
    expect(r1.start.startsWith("2025-08-04")).toBe(true);
    expect(r1.end.startsWith("2025-08-08")).toBe(true);
    expect(r1.nights).toEqual(["NTE", "NTE", "NTE", "NTE", "NTE"]);
    expect(r1.isComplete).toBe("<>");

    // Rotation 2: overnight stays in BIQ, PGF, PMO (one each), with
    // the trailing PMO doubled to represent the half-day return.
    const r2 = result.rots[1];
    expect(r2.start.startsWith("2025-08-11")).toBe(true);
    expect(r2.end.startsWith("2025-08-14")).toBe(true);
    expect(r2.nights).toEqual(["BIQ", "PGF", "PMO", "PMO"]);

    // Rotation 3: single-day Yerevan return.
    // The pilot leaves base ORY in the morning, lands at EVN
    // (Armenia), and returns to base the same evening. Because the
    // chain is purely commercial (no MEP), the parser emits two
    // synthetic legs (ORY-EVN and EVN-ORY); buildRots then fills the
    // missing day with one base-night because at least one flight
    // touched a non-base airport (outOfBase > 0). This produces a
    // 0.5 x FR indemnity (1 night - MC_REMOVAL) and matches the
    // behaviour of an equivalent AF same-day rotation.
    //
    // For the summary, buildRots' rotSummary collapses single-day
    // rotations to "ORY-ORY" because nights are filled AFTER the
    // summary is computed; we override that with the raw Affectation
    // string so the foreign touchdown stays visible to the user.
    const r3 = result.rots[2];
    expect(r3.start.startsWith("2025-08-15")).toBe(true);
    expect(r3.end.startsWith("2025-08-15")).toBe(true);
    expect(r3.nights).toEqual(["ORY"]);
    expect(r3.summary).toBe("ORY-EVN-ORY");
});

// --- January 2025: 2-day rotation J→J+1 keeps the découcher summary ---
//
// Day 07 is "ORY-LIS-ORY-PGF" (an out-and-back via Lisbon followed
// by a second leg out to Perpignan), and day 08 is "PGF-ORY" (the
// return). The rotation spans two civil days with one night at PGF.
//
// The parser MUST keep buildRots' default summary "ORY-PGF-ORY" for
// this rotation: the single-day Affectation override only fires when
// the rotation starts and ends on the same calendar day. Replacing
// the multi-day summary with a per-day-concatenated chain would hide
// the découcher structure (the "1 ON" + night-airport pair is what
// makes the overnight visible in the UI).
test("January 2025: J->J+1 rotation keeps the multi-day summary", () => {
    const text = readFixture("2025-01.pv.txt");
    const result = transaviaPVParser(
        text,
        "2025-01.pv.txt",
        0,
        "2025",
        taxData,
        ["ORY"],
        null
    );
    expect(result.date).toBe("2025-01");

    // 2-day rotations: nights array has one entry per civil day, with
    // the last entry doubling the night-airport to represent the
    // half-day return (SNPL Mémento Fiscal Exemple 3). The formula
    // resolves to 2 - 0.5 = 1.5 x FR. The summary uses the rich
    // per-day chain so the daytime touchdowns (LIS, ALG, VLC) stay
    // visible — the découcher is communicated by the "1 ON" UI label
    // and the formula, not by truncating the chain.
    const rot07 = result.rots.find((r) => r.start.startsWith("2025-01-07"));
    expect(rot07).toBeDefined();
    expect(rot07.end.startsWith("2025-01-08")).toBe(true);
    expect(rot07.nights).toEqual(["PGF", "PGF"]);
    expect(rot07.summary).toBe("ORY-LIS-ORY-[PGF]-ORY");
    expect(rot07.formula).toBe("1.5 x FR");

    const rot30 = result.rots.find((r) => r.start.startsWith("2025-01-30"));
    expect(rot30).toBeDefined();
    expect(rot30.end.startsWith("2025-01-31")).toBe(true);
    expect(rot30.nights).toEqual(["PGF", "PGF"]);
    expect(rot30.summary).toBe("ORY-ALG-ORY-[PGF]-ORY-VLC-ORY");
    expect(rot30.formula).toBe("1.5 x FR");
});

// --- April 2025: long Bordeaux base rotation ---------------------------
// April 2025 includes a 4-day rotation 02-05 with the pilot using
// Bordeaux as a temporary base, doing AGA, IST, RAK day trips and
// overnighting at BOD each night.
test("April 2025 detects the BOD multi-day base rotation", () => {
    const text = readFixture("2025-04.pv.txt");
    const result = transaviaPVParser(
        text,
        "2025-04.pv.txt",
        0,
        "2025",
        taxData,
        ["ORY"],
        null
    );
    expect(result.date).toBe("2025-04");

    // Find the 02-05 BOD-base rotation among all rotations.
    const bodRot = result.rots.find((r) =>
        r.start.startsWith("2025-04-02") && r.nights.every((n) => n === "BOD")
    );
    expect(bodRot).toBeDefined();
    // 4 entries in nights: 3 actual overnights (02→03, 03→04, 04→05)
    // plus one filling entry for the half-day return (per SNPL).
    expect(bodRot.nights.length).toBe(4);
    expect(bodRot.end.startsWith("2025-04-05")).toBe(true);
});
