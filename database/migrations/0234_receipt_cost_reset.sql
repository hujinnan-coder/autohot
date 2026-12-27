CREATE TRIGGER receipt_cost_reset AFTER TRUNCATE ON receipt_attempts
FOR EACH STATEMENT EXECUTE FUNCTION record_receipt_cost_change();
