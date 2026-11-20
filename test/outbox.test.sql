BEGIN;

DO $$
DECLARE
    payload constant jsonb := '{"root":{"step_id":"fixture"},"steps":[]}';
    cid constant text := repeat('a', 64);
    success jsonb := jsonb_build_object('status', 'recorded', 'verified', true, 'lineageCid', cid);
    transient constant jsonb := '{"status":"error","code":"service_unavailable","retryable":true}';
    first_claim record;
    reclaimed record;
    outcome record;
BEGIN
    ASSERT aits_delivery.enqueue('trace:1', payload) = 'pending';
    ASSERT aits_delivery.enqueue('trace:1', payload) = 'pending';
    ASSERT (SELECT count(*) FROM aits_delivery.outbox) = 1;
    BEGIN
        PERFORM aits_delivery.enqueue('trace:1', '{"root":{},"steps":[]}');
        RAISE EXCEPTION 'Expected a conflicting payload to be rejected';
    EXCEPTION WHEN unique_violation THEN
        NULL;
    END;

    SELECT * INTO STRICT first_claim FROM aits_delivery.claim();
    ASSERT first_claim.trace = payload;
    ASSERT NOT EXISTS (SELECT FROM aits_delivery.claim()), 'A live lease must not be claimed twice';
    SELECT * INTO STRICT outcome FROM aits_delivery.finish('trace:1', first_claim.lease_token, transient);
    ASSERT outcome.state = 'pending';
    ASSERT outcome.failure_code = 'service_unavailable';
    ASSERT NOT EXISTS (SELECT FROM aits_delivery.claim()), 'A retry must wait for backoff';

    UPDATE aits_delivery.outbox SET ready_at = clock_timestamp() WHERE delivery_key = 'trace:1';
    SELECT * INTO STRICT first_claim FROM aits_delivery.claim();
    UPDATE aits_delivery.outbox SET ready_at = clock_timestamp() WHERE delivery_key = 'trace:1';
    SELECT * INTO STRICT reclaimed FROM aits_delivery.claim();
    ASSERT reclaimed.trace = payload, 'Recovery must reuse the exact trace';
    ASSERT first_claim.lease_token <> reclaimed.lease_token;
    ASSERT NOT EXISTS (SELECT FROM aits_delivery.finish('trace:1', first_claim.lease_token, success));
    SELECT * INTO STRICT outcome FROM aits_delivery.finish('trace:1', reclaimed.lease_token, success);
    ASSERT outcome.state = 'delivered' AND outcome.lineage_cid = cid;
    ASSERT aits_delivery.enqueue('trace:1', payload) = 'delivered';
    ASSERT NOT EXISTS (SELECT FROM aits_delivery.claim());

    PERFORM aits_delivery.enqueue('trace:2', payload);
    SELECT * INTO STRICT first_claim FROM aits_delivery.claim();
    SELECT * INTO STRICT outcome FROM aits_delivery.finish(
        'trace:2', first_claim.lease_token, success - 'verified'
    );
    ASSERT outcome.state = 'dead' AND outcome.failure_code = 'unverified_result';

    PERFORM aits_delivery.enqueue('trace:3', payload);
    UPDATE aits_delivery.outbox SET attempts = 7 WHERE delivery_key = 'trace:3';
    SELECT * INTO STRICT first_claim FROM aits_delivery.claim();
    SELECT * INTO STRICT outcome FROM aits_delivery.finish('trace:3', first_claim.lease_token, transient);
    ASSERT outcome.state = 'dead' AND outcome.failure_code = 'service_unavailable';

    PERFORM aits_delivery.enqueue('trace:4', payload);
    UPDATE aits_delivery.outbox SET attempts = 7 WHERE delivery_key = 'trace:4';
    PERFORM aits_delivery.claim();
    UPDATE aits_delivery.outbox SET ready_at = clock_timestamp() WHERE delivery_key = 'trace:4';
    ASSERT NOT EXISTS (SELECT FROM aits_delivery.claim());
    ASSERT (SELECT failure_code FROM aits_delivery.outbox WHERE delivery_key = 'trace:4') = 'lease_expired';
END;
$$;

ROLLBACK;
