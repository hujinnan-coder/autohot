CREATE TRIGGER receipt_cost_changes
AFTER INSERT OR UPDATE OF started_at, origin, reserved_cny, settled_cny OR DELETE ON receipt_attempts
FOR EACH ROW EXECUTE FUNCTION record_receipt_cost_change();
