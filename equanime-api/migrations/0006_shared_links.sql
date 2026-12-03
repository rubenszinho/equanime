-- `via`: the integration that created the analysis (integrations.name), null for the web app and
-- the assistant. An integration key sees only the analyses it created, never the ones its users
-- made elsewhere. `share`: a random token for a read-only link that opens without signing in
-- (given to analyses created by integrations); it goes with the analysis when it is purged.
ALTER TABLE analyses ADD COLUMN via TEXT;
ALTER TABLE analyses ADD COLUMN share TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS analyses_share ON analyses(share);
