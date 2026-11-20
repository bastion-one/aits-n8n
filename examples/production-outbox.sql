-- Install in a durable PostgreSQL database controlled by the workflow operator.
BEGIN;

CREATE SCHEMA aits_delivery;

CREATE TABLE aits_delivery.outbox (
    delivery_key text PRIMARY KEY CHECK (length(delivery_key) BETWEEN 1 AND 256),
    trace jsonb NOT NULL CHECK (jsonb_typeof(trace) = 'object'),
    state text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'leased', 'delivered', 'dead')),
    attempts integer NOT NULL DEFAULT 0,
    ready_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    lease_token uuid,
    lineage_cid text,
    failure_code text,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    finished_at timestamptz,
    CHECK ((state = 'leased') = (lease_token IS NOT NULL)),
    CHECK ((state = 'delivered') = (lineage_cid IS NOT NULL)),
    CHECK (lineage_cid IS NULL OR lineage_cid ~ '^[a-f0-9]{64}$')
);

CREATE INDEX outbox_ready ON aits_delivery.outbox (ready_at, delivery_key)
    WHERE state IN ('pending', 'leased');

CREATE FUNCTION aits_delivery.enqueue(p_key text, p_trace jsonb)
RETURNS text LANGUAGE plpgsql AS $$
DECLARE
    current_state text;
BEGIN
    INSERT INTO aits_delivery.outbox AS q (delivery_key, trace)
    VALUES (p_key, p_trace)
    ON CONFLICT (delivery_key) DO UPDATE SET delivery_key = EXCLUDED.delivery_key
        WHERE q.trace = EXCLUDED.trace
    RETURNING q.state INTO current_state;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'AITS delivery key is already bound to a different trace'
            USING ERRCODE = '23505';
    END IF;
    RETURN current_state;
END;
$$;

CREATE FUNCTION aits_delivery.claim()
RETURNS TABLE (delivery_key text, trace jsonb, lease_token uuid)
LANGUAGE plpgsql AS $$
BEGIN
    -- An abandoned final attempt needs operator attention even without a worker result.
    UPDATE aits_delivery.outbox AS q
    SET state = 'dead', lease_token = NULL, failure_code = 'lease_expired',
        finished_at = clock_timestamp()
    WHERE q.state = 'leased' AND q.ready_at <= clock_timestamp() AND q.attempts >= 8;

    RETURN QUERY
    WITH candidate AS (
        SELECT q.delivery_key
        FROM aits_delivery.outbox AS q
        WHERE q.state IN ('pending', 'leased') AND q.ready_at <= clock_timestamp()
            AND q.attempts < 8
        ORDER BY q.ready_at, q.delivery_key
        LIMIT 1 FOR UPDATE SKIP LOCKED
    )
    UPDATE aits_delivery.outbox AS q
    SET state = 'leased', attempts = q.attempts + 1,
        ready_at = clock_timestamp() + interval '5 minutes', lease_token = gen_random_uuid()
    FROM candidate
    WHERE q.delivery_key = candidate.delivery_key
    RETURNING q.delivery_key, q.trace, q.lease_token;
END;
$$;

CREATE FUNCTION aits_delivery.finish(p_key text, p_lease uuid, p_result jsonb)
RETURNS TABLE (delivery_key text, state text, failure_code text, lineage_cid text)
LANGUAGE sql AS $$
    WITH outcome AS (
        SELECT COALESCE(
            p_result->>'status' = 'recorded' AND p_result->'verified' = 'true'::jsonb
                AND p_result->>'lineageCid' ~ '^[a-fA-F0-9]{64}$',
            false
        ) AS verified,
        COALESCE(p_result->>'status' = 'error' AND p_result->'retryable' = 'true'::jsonb, false) AS retryable
    )
    UPDATE aits_delivery.outbox AS q
    SET state = CASE
            WHEN outcome.verified THEN 'delivered'
            WHEN outcome.retryable AND q.attempts < 8 THEN 'pending'
            ELSE 'dead' END,
        lease_token = NULL,
        ready_at = clock_timestamp() + make_interval(secs => LEAST(300, 5 * (1 << (q.attempts - 1)))),
        lineage_cid = CASE WHEN outcome.verified THEN lower(p_result->>'lineageCid') END,
        failure_code = CASE WHEN NOT outcome.verified
            THEN COALESCE(left(p_result->>'code', 64), 'unverified_result') END,
        finished_at = CASE WHEN outcome.verified OR NOT outcome.retryable OR q.attempts >= 8
            THEN clock_timestamp() END
    FROM outcome
    WHERE q.delivery_key = p_key AND q.state = 'leased' AND q.lease_token = p_lease
        AND q.ready_at > clock_timestamp()
    RETURNING q.delivery_key, q.state, q.failure_code, q.lineage_cid;
$$;

COMMIT;
