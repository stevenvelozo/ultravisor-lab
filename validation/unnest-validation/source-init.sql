-- Unnest validation — one MySQL backs BOTH the source Document table and the
-- target MoistureReading table (a single databeacon connection 'main').
-- Loaded on first boot via /docker-entrypoint-initdb.d.

CREATE DATABASE IF NOT EXISTS unnest CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
USE unnest;

-- SOURCE: one Document per row. MoistureTable is a JSON array-of-objects stored
-- as TEXT; the UnnestRecords op's ArrayPath parses it inline.
CREATE TABLE Document
(
	IDDocument    INT PRIMARY KEY,
	GUIDDocument  VARCHAR(36),
	SampleID      VARCHAR(64),
	MoistureTable TEXT
) ENGINE=InnoDB;

INSERT INTO Document (IDDocument, GUIDDocument, SampleID, MoistureTable) VALUES
	(1, 'DOC-0001', 'S-100', '[{"Layer":"A","MoisturePct":12.4,"Pass":true},{"Layer":"B","MoisturePct":18.7,"Pass":false}]'),
	(2, 'DOC-0002', 'S-101', '[{"Layer":"A","MoisturePct":7.7,"Pass":true}]'),
	(3, 'DOC-0003', 'S-102', '[]'),
	(4, 'DOC-0004', 'S-103', NULL);
-- Expected explode: 2 (doc1) + 1 (doc2) + 0 (doc3 empty array) + skipped (doc4 NULL) = 3 element rows.

-- TARGET: one row per exploded MoistureTable element (filled by the Unnest op).
-- meadow-style audit columns so the databeacon introspects it cleanly and the
-- WriteRecords upsert keys on GUIDMoistureReading.
CREATE TABLE MoistureReading
(
	IDMoistureReading   INT AUTO_INCREMENT PRIMARY KEY,
	GUIDMoistureReading VARCHAR(36),
	CreateDate          DATETIME NULL,
	UpdateDate          DATETIME NULL,
	Deleted             TINYINT NOT NULL DEFAULT 0,
	SampleID            VARCHAR(64),
	ElementIndex        INT,
	Layer               VARCHAR(32),
	MoisturePct         FLOAT,
	Pass                VARCHAR(8),
	UNIQUE KEY UX_MoistureReading_GUID (GUIDMoistureReading)
) ENGINE=InnoDB;

-- STAGE-2 TARGET: per-sample aggregate (filled by the Aggregation op in the
-- two-stage pipeline validation: Unnest -> Aggregation).
CREATE TABLE MoistureStats
(
	IDMoistureStats   INT AUTO_INCREMENT PRIMARY KEY,
	GUIDMoistureStats VARCHAR(36),
	CreateDate        DATETIME NULL,
	UpdateDate        DATETIME NULL,
	Deleted           TINYINT NOT NULL DEFAULT 0,
	SampleID          VARCHAR(64),
	MoistureSum       FLOAT,
	SampleCount       INT,
	UNIQUE KEY UX_MoistureStats_GUID (GUIDMoistureStats)
) ENGINE=InnoDB;
