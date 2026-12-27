-- One saved copy per detail page, whatever listing entry led to it. Copies saved under the earlier
-- key are kept, so upgrading causes no request.
UPDATE pages SET key = 'detail|' || url WHERE key LIKE 'http%' AND key <> url;

ALTER TABLE pages ADD COLUMN http_status INTEGER NOT NULL DEFAULT 200;
ALTER TABLE pages ADD COLUMN parser_version INTEGER NOT NULL DEFAULT 0;
-- PARSED or PARSER_FAILED.
ALTER TABLE pages ADD COLUMN status TEXT NOT NULL DEFAULT 'PARSED';
-- Its listing has announced something newer than this copy.
ALTER TABLE pages ADD COLUMN outdated BOOLEAN NOT NULL DEFAULT false;
-- Hash of the entries last processed; adverts, menus and clocks are not part of it.
ALTER TABLE pages ADD COLUMN listing_hash TEXT;

ALTER TABLE records ADD COLUMN detail_url TEXT;
-- The recruitment a title names, for comparison across sources and stages. '' when it names none.
ALTER TABLE records ADD COLUMN match_key TEXT;
-- When an unchanged listing last still showed this entry.
ALTER TABLE records ADD COLUMN listed_at BIGINT;
CREATE INDEX records_detail_url ON records (detail_url);
CREATE INDEX records_match_key ON records (match_key);

-- HOMEPAGE, CATEGORY, DETAIL or DOCUMENT.
ALTER TABLE requests ADD COLUMN page_type TEXT;
