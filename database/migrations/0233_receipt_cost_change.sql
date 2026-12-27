-- Append in the same transaction as the attempt. Settlements and releases must
-- never wait for an aggregate row held by a claimant waiting for their receipt.
CREATE FUNCTION record_receipt_cost_change() RETURNS trigger LANGUAGE plpgsql AS '
BEGIN
  IF TG_OP = ''TRUNCATE'' THEN
    DELETE FROM receipt_cost_cache;
    RETURN NULL;
  END IF;
  IF TG_OP <> ''INSERT'' AND OLD.origin = ''live'' AND OLD.reserved_cny IS NOT NULL
      AND coalesce(OLD.settled_cny, OLD.reserved_cny) <> 0 THEN
    INSERT INTO receipt_cost_cache (started_at, amount, settled)
    VALUES (OLD.started_at, -coalesce(OLD.settled_cny, OLD.reserved_cny), -coalesce(OLD.settled_cny, 0));
  END IF;
  IF TG_OP <> ''DELETE'' AND NEW.origin = ''live'' AND NEW.reserved_cny IS NOT NULL
      AND coalesce(NEW.settled_cny, NEW.reserved_cny) <> 0 THEN
    INSERT INTO receipt_cost_cache (started_at, amount, settled)
    VALUES (NEW.started_at, coalesce(NEW.settled_cny, NEW.reserved_cny), coalesce(NEW.settled_cny, 0));
  END IF;
  RETURN NULL;
END';
