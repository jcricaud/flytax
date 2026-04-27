#!/bin/bash
# Generate anonymised text fixtures from the original Transavia PDFs.
# This script is for reproducibility only; the .txt fixtures are
# committed and the .pdf originals are NOT.

set -e
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
FIXTURES="$SCRIPT_DIR/fixtures"

if [ -z "$1" ]; then
    echo "Usage: $0 <directory-with-original-pdfs>"
    exit 1
fi
SRC="$1"

mkdir -p "$FIXTURES"

for pdf in "$SRC"/tableau-mensuel-dactivite-*.pdf; do
    [ -f "$pdf" ] || continue
    base="$(basename "$pdf" .pdf)"
    # Determine type by first-line marker.
    text="$(pdftotext -layout "$pdf" - 2>/dev/null)"
    if echo "$text" | head -1 | grep -q "RELEVE D'ACTIVITE"; then
        type="pv"
    elif echo "$text" | head -1 | grep -q "RELEVE D'INDEMNITES"; then
        type="ir"
    else
        echo "Skip (unknown type): $base"
        continue
    fi
    # Anonymise: replace the employee header (matricule, name).
    # Pattern: "XXX TEST PILOT-XXX (OPL/0000000)" -> "XXX TEST PILOT-XXX (OPL/0000000)"
    out="$(echo "$text" | sed -E \
        -e 's/[A-Z]{3}[[:space:]]+[A-Z][a-zA-Z]+[[:space:]]+[A-Z][a-zA-Z]+([[:space:]]+[A-Z][a-zA-Z]+)?-[A-Z]{3}/XXX TEST PILOT-XXX/g' \
        -e 's/\(OPL\/[0-9]+\)/(OPL\/0000000)/g' \
        -e 's/\(CDB\/[0-9]+\)/(CDB\/0000000)/g')"
    # Determine output filename: <month>-<year>.<type>.txt
    case "$base" in
        *january*2025*)   month="2025-01" ;;
        *february*2025*)  month="2025-02" ;;
        *march*2025*)     month="2025-03" ;;
        *april*2025*)     month="2025-04" ;;
        *may*2025*)       month="2025-05" ;;
        *june*2025*)      month="2025-06" ;;
        *july*2025*)      month="2025-07" ;;
        *august*2025*)    month="2025-08" ;;
        *september*2025*) month="2025-09" ;;
        *october*2025*)   month="2025-10" ;;
        *november*2025*)  month="2025-11" ;;
        *december*2024*)  month="2024-12" ;;
        *) echo "Skip (unknown month): $base"; continue ;;
    esac
    target="$FIXTURES/${month}.${type}.txt"
    echo "$out" > "$target"
    echo "Wrote: $target"
done
