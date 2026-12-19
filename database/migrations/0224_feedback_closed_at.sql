-- Only newly submitted reports enter the retention schedule. No historical closure is inferred.
ALTER TABLE feedback ADD COLUMN closed_at timestamptz;
