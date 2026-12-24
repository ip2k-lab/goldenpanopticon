-- Run as owner with psql -v reader=ROLE.
REVOKE ALL ON ALL TABLES IN SCHEMA serve FROM :"reader";
REVOKE ALL ON SCHEMA serve FROM :"reader";
