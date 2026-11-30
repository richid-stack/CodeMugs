-- A scope for reading what an organisation has spent on model calls (ADR 0048, which adds to
-- ADR 0033). No existing key gets it: scopes are fixed when a key is issued, and the application
-- role cannot change them, so a key that should read spending is issued with it, on purpose.
--
-- The constraint that lists the scopes is replaced, and nothing else about the column changes.
ALTER TABLE api_keys DROP CONSTRAINT api_keys_scopes_check;
ALTER TABLE api_keys
  ADD CONSTRAINT api_keys_scopes_check
    CHECK (
      array_ndims(scopes) = 1
      AND cardinality(scopes) >= 1
      AND scopes <@ ARRAY['events:write', 'analysis:read', 'analysis:write', 'usage:read']::text[]
    );
