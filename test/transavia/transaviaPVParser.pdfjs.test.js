// Production-format integration test for transaviaPVParser.
//
// The pdftotext-layout fixtures committed under fixtures/*.pv.txt are
// space-and-newline aligned, but the production app uses pdf.js to
// extract text, which joins tokens with the "_" separator. The parser
// must handle BOTH; this test locks in the pdf.js path so a future
// regex tweak cannot silently break production while keeping the
// layout fixtures green.
//
// The string below was captured live by the dropzone debug log on a
// real Transavia France PV PDF (September 2025), then truncated and
// shaped into a self-contained snippet that exercises:
//   - the "Licensed_to_Transavia_France" / "RELEVE D'ACTIVITE
//     REMUNEREE" signatures (router uses these elsewhere — here we
//     only check that the parser handles the body),
//   - flight-line detection on a multi-IATA chain (ORY-MPL),
//   - flight + MEP train chain (SXB*GST*GPE*ORY),
//   - non-flight day filtering (JOUR OFF),
//   - a multi-day rotation that ends at base via a TGV positioning
//     leg the next day.

import { transaviaPVParser } from "../../src/parsers/transaviaPVParser";
import taxData from "../data/dataTest.json";

// Minimal pdf.js-style snippet: tokens joined by "_", one chunk per
// PDF text run. The header marker "_RELEVE D'ACTIVITE REMUNEREE (PV)_"
// keeps its internal space because pdf.js renders the whole title as
// one text span. The "Licensed to Transavia France" footer at the end
// is required by the router (this test bypasses the router but we
// keep the marker for realism).
const PDFJS_SAMPLE = (
    "_RELEVE D'ACTIVITE REMUNEREE (PV)_" +
    "XXX_TEST PILOT-XXX (OPL/0000000)_September 2025_" +
    "Jour_Affectation_Dpt_prog_Arr_prog_Dpt_réel_Arr_réel_HV_réalisé_HV100_" +
    "% (r)_Cmt_MEP_HCv(r)_Dpt_TSV(r)_Arr_TSV(r)_TSV(r)_HCt_NJ_HCa_Prorata_PV_" +
    "PV_synd._HCs_H1(r)_H2(r)_PV_inst._PV_Nuit_PV_rm_" +
    "01_ORY-MPL_10:55_12:15_10:52_12:14_1.37_1.67_1.19_1.99_09:52_12:44_2.87_3.5_1_12_3.5_13.9_15.7_" +
    "02_MPL-IST-SXB_06:35_14:05_06:23_13:54_6.12_7.08_1_7.08_05:23_14:24_9.02_5.5_1_7.08_1.81_" +
    "03_SXB*GST*GPE*ORY_07:19_11:15_07:19_11:15_3.52_1.76_06:19_11:45_5.43_3.31_1_3.31_" +
    "04_ORY-HER_13:35_17:05_14:08_17:35_3.45_3.83_1_3.83_12:35_18:05_5.5_3.5_1_8_3.83_9.92_11.21_" +
    "05_HER-ORY-Réunion Compagnie_06:00_12:45_05:59_12:45_3.7_4.08_1_4.08_04:59_10:11_5.2_3.5_1_2_6.08_2.01_" +
    "06_JOUR OFF_00:00_23:59_" +
    "07_JOUR OFF_00:00_23:59_" +
    "Total du mois: ..._" +
    "Licensed to Transavia France"
);

test("transaviaPVParser handles pdf.js-extracted text (underscored tokens)", () => {
    const result = transaviaPVParser(
        PDFJS_SAMPLE,
        "live-2025-09.pdf",
        0,
        "2025",
        taxData,
        ["ORY"],
        null
    );
    expect(result.type).toBe("ep5");
    expect(result.date).toBe("2025-09");
    expect(Array.isArray(result.rots)).toBe(true);
    expect(result.rots.length).toBeGreaterThan(0);

    // Day 01 ORY-MPL is a single-day out-and-back: starts at base ORY
    // and ends in MPL. The next day (02 MPL-IST-SXB) continues from
    // MPL, so days 01-03 form one multi-day rotation that returns to
    // base via the TGV chain on day 03 (SXB*GST*GPE*ORY).
    //
    // The rotation spans 3 calendar days with 2 actual overnights
    // (MPL on the 1st, SXB on the 2nd). buildRots fills the trailing
    // half-day return with one extra entry duplicating the last
    // night-airport, so nights ends up at length 3 — this matches
    // the SNPL Mémento Fiscal accounting (overnights + half-day
    // return).
    const r1 = result.rots[0];
    expect(r1.start.startsWith("2025-09-01")).toBe(true);
    expect(r1.end.startsWith("2025-09-03")).toBe(true);
    expect(r1.isComplete).toBe("<>");
    expect(r1.nights).toEqual(["MPL", "SXB", "SXB"]);

    // Day 04 ORY-HER continues the next day with HER-ORY (day 05),
    // forming a 2-day rotation with one night at HER (plus the
    // half-day return entry, so nights has length 2).
    const r2 = result.rots[1];
    expect(r2.start.startsWith("2025-09-04")).toBe(true);
    expect(r2.end.startsWith("2025-09-05")).toBe(true);
    expect(r2.nights).toEqual(["HER", "HER"]);

    // No more flights after day 05 in our snippet.
    expect(result.rots.length).toBe(2);
});
