#!/bin/bash
# Pins expected-guids.json: the GUID every source row must land under.
#
# The digests come from sha256sum, not from node, so nothing here shares code
# with the implementation under test. Each tuple is written by hand from the
# rule (sha256-rtrim-v1: trailing blanks trimmed, '%' -> %25 then '|' -> %7C,
# columns joined with '|') applied to the text the beacon delivers:
#
#   - CHAR keys arrive blank-padded; VARCHAR2 keys as stored.
#   - With NumberAsString on, NUMBER arrives as Oracle's text (.5, -.25); off,
#     as a JavaScript number, which the rule renders with String() (0.5, -0.25).
#   - DATE and TIMESTAMP arrive as ISO-8601 at millisecond precision, read as
#     local time in the beacon process: TZ=UTC gives the stored wall clock with
#     a Z, TZ=America/Chicago shifts it by five or six hours.
#
# The tuples are in printf %b notation: \t is a tab, \\ a backslash, \0000 a
# NUL. Re-run this after editing a tuple; commit the JSON it writes.

set -euo pipefail
cd "$(dirname "$0")"

PREFIX='BK_'

# Target table <TAB> phase <TAB> tuple. Phase 'initial' rows exist from the
# fixture; 'added' rows are inserted by the runner between clone runs;
# 'unstorable' rows hash fine but cannot be written to the lake (a NUL byte in
# Postgres text), so no table is expected to hold them.
read -r -d '' TUPLES <<'TUPLES_END' || true
Mirror_SHELF_COPY	initial	0-441-17271-7|Aisle 3|1
Mirror_SHELF_COPY	initial	0-441-17271-7|Aisle 3|2
Mirror_SHELF_COPY	initial	  0-14-118776-1|Back room|1
Mirror_SHELF_COPY	initial	978-0%7Cpipe|Shelf 10%25 off|1
Mirror_SHELF_COPY	initial	978-1/slash#hash|Bin\\back:colon?q~t|1
Mirror_SHELF_COPY	initial	978-2|Tab\tinside|1
Mirror_SHELF_COPY	initial	978-3|  both ends|1
Mirror_SHELF_COPY	initial	978-4|%7C|1
Mirror_SHELF_COPY	initial	978-4|%257C|1
Mirror_SHELF_COPY	initial	S-1%7C2|3|1
Mirror_SHELF_COPY	initial	S-1|2%7C3|1
Mirror_SHELF_COPY	added	978-5|Aisle 3|1
Mirror_SHELF_LABEL	initial	A1
Mirror_SHELF_LABEL	initial	B2
Mirror_BOOK_EVENT	initial	0-441-17271-7|2024-01-15T00:00:00.000Z
Mirror_BOOK_EVENT	initial	0-441-17271-7|2024-07-04T13:45:10.000Z
Mirror_BOOK_EVENT	initial	0-441-17271-7|2024-03-10T02:30:00.000Z
Mirror_BOOK_EVENT	initial	0-441-17271-7|2024-03-10T03:30:00.000Z
Mirror_BOOK_EVENT	initial	0-441-17271-7|2024-11-03T01:30:00.000Z
Mirror_BOOK_SCAN	initial	2024-05-01T10:00:00.123Z|N1
Mirror_BOOK_SCAN	initial	2024-05-01T10:00:01.000Z|N1
Mirror_LEDGER_LINE	initial	1|.5
Mirror_LEDGER_LINE	initial	1|12.5
Mirror_LEDGER_LINE	initial	2|-.25
Mirror_LEDGER_LINE	initial	-42|100
Mirror_LEDGER_BIG	initial	1
Mirror_LEDGER_BIG	initial	9007199254740992
Mirror_LEDGER_BIG	initial	9007199254740993
Mirror_BOOK_NOTE	initial	n1
Mirror_BOOK_NOTE	unstorable	n\00002
Mirror_BOOK_NOTE	initial	n3
Mirror_SHELF_COPY_NUM	initial	0-441-17271-7|Aisle 3|1
Mirror_SHELF_COPY_NUM	initial	0-441-17271-7|Aisle 3|2
Mirror_SHELF_COPY_NUM	initial	  0-14-118776-1|Back room|1
Mirror_SHELF_COPY_NUM	initial	978-0%7Cpipe|Shelf 10%25 off|1
Mirror_SHELF_COPY_NUM	initial	978-1/slash#hash|Bin\\back:colon?q~t|1
Mirror_SHELF_COPY_NUM	initial	978-2|Tab\tinside|1
Mirror_SHELF_COPY_NUM	initial	978-3|  both ends|1
Mirror_SHELF_COPY_NUM	initial	978-4|%7C|1
Mirror_SHELF_COPY_NUM	initial	978-4|%257C|1
Mirror_SHELF_COPY_NUM	initial	S-1%7C2|3|1
Mirror_SHELF_COPY_NUM	initial	S-1|2%7C3|1
Mirror_BOOK_EVENT_NUM	initial	0-441-17271-7|2024-01-15T00:00:00.000Z
Mirror_BOOK_EVENT_NUM	initial	0-441-17271-7|2024-07-04T13:45:10.000Z
Mirror_BOOK_EVENT_NUM	initial	0-441-17271-7|2024-03-10T02:30:00.000Z
Mirror_BOOK_EVENT_NUM	initial	0-441-17271-7|2024-03-10T03:30:00.000Z
Mirror_BOOK_EVENT_NUM	initial	0-441-17271-7|2024-11-03T01:30:00.000Z
Mirror_LEDGER_LINE_NUM	initial	1|0.5
Mirror_LEDGER_LINE_NUM	initial	1|12.5
Mirror_LEDGER_LINE_NUM	initial	2|-0.25
Mirror_LEDGER_LINE_NUM	initial	-42|100
Mirror_SHELF_COPY_CHI	initial	0-441-17271-7|Aisle 3|1
Mirror_SHELF_COPY_CHI	initial	0-441-17271-7|Aisle 3|2
Mirror_SHELF_COPY_CHI	initial	  0-14-118776-1|Back room|1
Mirror_SHELF_COPY_CHI	initial	978-0%7Cpipe|Shelf 10%25 off|1
Mirror_SHELF_COPY_CHI	initial	978-1/slash#hash|Bin\\back:colon?q~t|1
Mirror_SHELF_COPY_CHI	initial	978-2|Tab\tinside|1
Mirror_SHELF_COPY_CHI	initial	978-3|  both ends|1
Mirror_SHELF_COPY_CHI	initial	978-4|%7C|1
Mirror_SHELF_COPY_CHI	initial	978-4|%257C|1
Mirror_SHELF_COPY_CHI	initial	S-1%7C2|3|1
Mirror_SHELF_COPY_CHI	initial	S-1|2%7C3|1
Mirror_BOOK_EVENT_CHI	initial	0-441-17271-7|2024-01-15T06:00:00.000Z
Mirror_BOOK_EVENT_CHI	initial	0-441-17271-7|2024-07-04T18:45:10.000Z
Mirror_BOOK_EVENT_CHI	initial	0-441-17271-7|2024-03-10T08:30:00.000Z
Mirror_BOOK_EVENT_CHI	initial	0-441-17271-7|2024-11-03T06:30:00.000Z
Mirror_BOOK_SCAN_CHI	initial	2024-05-01T15:00:00.123Z|N1
Mirror_BOOK_SCAN_CHI	initial	2024-05-01T15:00:01.000Z|N1
TUPLES_END

{
	echo '['
	tmpFirst=1
	while IFS=$'\t' read -r tmpTarget tmpPhase tmpTuple
	do
		tmpDigest=$(printf '%b' "$tmpTuple" | sha256sum | cut -c1-32)
		if [ $tmpFirst -eq 0 ]
		then
			echo ','
		fi
		tmpFirst=0
		jq -cn --arg t "$tmpTarget" --arg p "$tmpPhase" --arg k "$tmpTuple" --arg g "${PREFIX}${tmpDigest}" \
			'{ Target: $t, Phase: $p, Tuple: $k, GUID: $g }' | tr -d '\n'
	done <<< "$TUPLES"
	echo
	echo ']'
} > expected-guids.json

jq -r 'group_by(.Target)[] | "\(.[0].Target)\t\(length) GUID(s), \(map(.GUID) | unique | length) distinct"' expected-guids.json
