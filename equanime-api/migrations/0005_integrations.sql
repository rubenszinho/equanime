-- Systems that create analyses for their own users (e.g. a university's board registry).
-- Each holds a key (only its SHA-256 here) and acts for the person it names in
-- X-Equanime-Person, as long as that email is in `domains`. The analysis belongs to that email,
-- so the person sees it in their account, and is paid for like one made in the web app.
CREATE TABLE IF NOT EXISTS integrations (
	hash TEXT PRIMARY KEY,
	name TEXT NOT NULL,
	domains TEXT NOT NULL,
	created TEXT NOT NULL,
	revoked TEXT
);
