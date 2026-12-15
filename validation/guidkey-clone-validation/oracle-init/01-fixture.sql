-- guidkey-clone-validation — the Oracle source.
--
-- Run by the gvenzl/oracle-free entrypoint as `/ as sysdba` in the CDB root on
-- the container's first start. Every table is keyed only by its natural
-- (often composite) key: no identity column and no GUID, which is the case
-- OperationConfiguration.GUIDKey exists for.
--
-- Each table isolates one way the text of a key can vary between what Oracle
-- stores and what reaches the hash. The expected GUID of every row is pinned in
-- expected-guids.json; see the README for what each table proves.

WHENEVER SQLERROR EXIT FAILURE
ALTER SESSION SET CONTAINER = FREEPDB1;

CREATE USER LABSRC IDENTIFIED BY "LabSrc1234" QUOTA UNLIMITED ON USERS;
GRANT CREATE SESSION, CREATE TABLE TO LABSRC;
ALTER SESSION SET CURRENT_SCHEMA = LABSRC;

-- Fixed-width CHAR keys arrive blank-padded; VARCHAR2 keys arrive as stored.
-- The key order (ISBN, LOCATION, EDITION) puts two free-text columns side by
-- side, so rows 'S-1|2'+'3' and 'S-1'+'2|3' would compose to the same tuple
-- without escaping.
CREATE TABLE SHELF_COPY
(
	ISBN     CHAR(17)      NOT NULL,
	LOCATION VARCHAR2(40)  NOT NULL,
	EDITION  NUMBER(4)     NOT NULL,
	TITLE    VARCHAR2(200),
	PRICE    NUMBER(8,2),
	CONSTRAINT PK_SHELF_COPY PRIMARY KEY (ISBN, LOCATION, EDITION)
);
INSERT INTO SHELF_COPY VALUES ('0-441-17271-7',      'Aisle 3',                     1, 'Dune',                         9.99);
INSERT INTO SHELF_COPY VALUES ('0-441-17271-7',      'Aisle 3',                     2, 'Dune',                         12.5);
INSERT INTO SHELF_COPY VALUES ('  0-14-118776-1',    'Back room',                   1, 'Leading blanks are kept',      7.9);
INSERT INTO SHELF_COPY VALUES ('978-0|pipe',         'Shelf 10% off',               1, 'Pipe and percent',             0.5);
INSERT INTO SHELF_COPY VALUES ('978-1/slash#hash',   'Bin\back:colon?q~t',          1, 'Path-like punctuation',        NULL);
INSERT INTO SHELF_COPY VALUES ('978-2',              'Tab' || CHR(9) || 'inside',   1, 'Control character in a key',   3);
INSERT INTO SHELF_COPY VALUES ('978-3',              '  both ends  ',               1, 'Leading kept, trailing gone',  4.25);
INSERT INTO SHELF_COPY VALUES ('978-4',              '|',                           1, 'A bare pipe',                  1);
INSERT INTO SHELF_COPY VALUES ('978-4',              '%7C',                         1, 'The escape of a pipe, literally', 1);
INSERT INTO SHELF_COPY VALUES ('S-1|2',              '3',                           1, 'Separator in the first column', 2);
INSERT INTO SHELF_COPY VALUES ('S-1',                '2|3',                         1, 'Separator in the second column', 2);

-- Two VARCHAR2 keys Oracle holds apart that differ only by a trailing blank.
-- The canonical rule trims trailing blanks, so both hash to one GUID.
CREATE TABLE SHELF_LABEL
(
	LABEL VARCHAR2(40) NOT NULL,
	NOTE  VARCHAR2(80),
	CONSTRAINT PK_SHELF_LABEL PRIMARY KEY (LABEL)
);
INSERT INTO SHELF_LABEL VALUES ('A1',  'no trailing blank');
INSERT INTO SHELF_LABEL VALUES ('A1 ', 'one trailing blank');
INSERT INTO SHELF_LABEL VALUES ('B2',  'unrelated');

-- DATE keys. A DATE carries no zone; the driver reads it as local time in the
-- beacon process, so the instant (and the hash) moves with the process's TZ.
-- 2024-03-10 02:30 does not exist in America/Chicago (spring forward) and
-- 2024-11-03 01:30 occurs there twice (fall back).
CREATE TABLE BOOK_EVENT
(
	ISBN     CHAR(17)     NOT NULL,
	EVENT_AT DATE         NOT NULL,
	NOTE     VARCHAR2(80),
	CONSTRAINT PK_BOOK_EVENT PRIMARY KEY (ISBN, EVENT_AT)
);
INSERT INTO BOOK_EVENT VALUES ('0-441-17271-7', TO_DATE('2024-01-15 00:00:00', 'YYYY-MM-DD HH24:MI:SS'), 'midnight');
INSERT INTO BOOK_EVENT VALUES ('0-441-17271-7', TO_DATE('2024-07-04 13:45:10', 'YYYY-MM-DD HH24:MI:SS'), 'afternoon');
INSERT INTO BOOK_EVENT VALUES ('0-441-17271-7', TO_DATE('2024-03-10 02:30:00', 'YYYY-MM-DD HH24:MI:SS'), 'inside a spring-forward gap');
INSERT INTO BOOK_EVENT VALUES ('0-441-17271-7', TO_DATE('2024-03-10 03:30:00', 'YYYY-MM-DD HH24:MI:SS'), 'an hour after the gap');
INSERT INTO BOOK_EVENT VALUES ('0-441-17271-7', TO_DATE('2024-11-03 01:30:00', 'YYYY-MM-DD HH24:MI:SS'), 'inside a fall-back repeat');

-- TIMESTAMP(6) keys reach the beacon's JSON at millisecond precision, so two
-- rows 7 microseconds apart arrive with the same key text.
CREATE TABLE BOOK_SCAN
(
	SCANNED_AT TIMESTAMP(6) NOT NULL,
	STATION    CHAR(4)      NOT NULL,
	NOTE       VARCHAR2(80),
	CONSTRAINT PK_BOOK_SCAN PRIMARY KEY (SCANNED_AT, STATION)
);
INSERT INTO BOOK_SCAN VALUES (TO_TIMESTAMP('2024-05-01 10:00:00.123450', 'YYYY-MM-DD HH24:MI:SS.FF6'), 'N1', 'first scan');
INSERT INTO BOOK_SCAN VALUES (TO_TIMESTAMP('2024-05-01 10:00:00.123457', 'YYYY-MM-DD HH24:MI:SS.FF6'), 'N1', 'rescan 7 microseconds later');
INSERT INTO BOOK_SCAN VALUES (TO_TIMESTAMP('2024-05-01 10:00:01.000000', 'YYYY-MM-DD HH24:MI:SS.FF6'), 'N1', 'a second later');

-- NUMBER keys with a fractional part. As JavaScript numbers they render as
-- 0.5 / -0.25; as Oracle's own text (NumberAsString) as .5 / -.25.
CREATE TABLE LEDGER_LINE
(
	BATCH_NO NUMBER(20)   NOT NULL,
	RATE     NUMBER(10,4) NOT NULL,
	MEMO     VARCHAR2(40),
	CONSTRAINT PK_LEDGER_LINE PRIMARY KEY (BATCH_NO, RATE)
);
INSERT INTO LEDGER_LINE VALUES (1,   0.5,   'below one');
INSERT INTO LEDGER_LINE VALUES (1,   12.5,  'above one');
INSERT INTO LEDGER_LINE VALUES (2,   -0.25, 'negative, below one');
INSERT INTO LEDGER_LINE VALUES (-42, 100,   'integers only');

-- Integer keys past 2^53. As JavaScript numbers 2^53 + 1 rounds onto 2^53.
CREATE TABLE LEDGER_BIG
(
	BATCH_NO NUMBER(20) NOT NULL,
	MEMO     VARCHAR2(40),
	CONSTRAINT PK_LEDGER_BIG PRIMARY KEY (BATCH_NO)
);
INSERT INTO LEDGER_BIG VALUES (1,                'small');
INSERT INTO LEDGER_BIG VALUES (9007199254740992, 'two to the 53rd');
INSERT INTO LEDGER_BIG VALUES (9007199254740993, 'one past it');

-- A NUL byte inside a key. Oracle stores it; Postgres text cannot.
CREATE TABLE BOOK_NOTE
(
	NOTE_KEY VARCHAR2(40) NOT NULL,
	BODY     VARCHAR2(80),
	CONSTRAINT PK_BOOK_NOTE PRIMARY KEY (NOTE_KEY)
);
INSERT INTO BOOK_NOTE VALUES ('n1',                   'plain');
INSERT INTO BOOK_NOTE VALUES ('n' || CHR(0) || '2',   'NUL inside the key');
INSERT INTO BOOK_NOTE VALUES ('n3',                   'plain');

COMMIT;

-- Last, so a healthcheck that can read it knows every table above is loaded.
CREATE TABLE FIXTURE_READY (LOADED_AT DATE);
INSERT INTO FIXTURE_READY VALUES (SYSDATE);
COMMIT;
