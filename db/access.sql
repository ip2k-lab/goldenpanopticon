-- Run as owner with psql -v reader=ROLE. Re-run after adding serving views.
REVOKE ALL ON SCHEMA catalog FROM :"reader";
REVOKE ALL ON ALL TABLES IN SCHEMA catalog FROM :"reader";
GRANT USAGE ON SCHEMA serve TO :"reader";
GRANT SELECT ON ALL TABLES IN SCHEMA serve TO :"reader";
