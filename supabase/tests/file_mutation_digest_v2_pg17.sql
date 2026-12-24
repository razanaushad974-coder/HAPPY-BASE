-- Test-only cross-language golden vectors for HAPPY_FILE_MUTATION_OPERATION_V2.
-- Run against isolated PostgreSQL 17 with pgcrypto in schema extensions.
-- No persistent objects are created; the transaction is rolled back.
begin;

do $happy_digest_test$
declare
  v_labels text[] := array[
    'requestId', 'requestAction', 'taskId', 'missionId', 'capability',
    'action', 'sourcePath', 'destinationPath', 'content',
    'expectedPreviousContentHash', 'targetEntityType', 'targetEntityId'
  ];
  v_values text[];
  v_serialized text;
  v_digest text;
  v_i integer;
begin
  if to_regprocedure('extensions.digest(bytea,text)') is null then
    raise exception 'pgcrypto extensions.digest(bytea,text) is required';
  end if;

  v_values := array[
    'request-1', 'CREATE', 'task-1', 'mission-1', 'FILE', 'CREATE',
    'notes/a.txt', null, 'approved', null, 'FILE', 'file-1'
  ]::text[];
  v_serialized := 'HAPPY_FILE_MUTATION_OPERATION_V2' || E'\n';
  for v_i in 1..array_length(v_labels, 1) loop
    if v_values[v_i] is null then
      v_serialized := v_serialized || v_labels[v_i] || '=-1:' || E'\n';
    else
      v_serialized := v_serialized || v_labels[v_i] || '=' ||
        octet_length(convert_to(v_values[v_i], 'UTF8'))::text || ':' ||
        v_values[v_i] || E'\n';
    end if;
  end loop;
  v_digest := encode(extensions.digest(convert_to(v_serialized, 'UTF8'), 'sha256'), 'hex');
  if v_digest <> '07d4df3a5c329fd4528db34b0ea0d9cd8a2c9816631479ba6b372b3881159e25' then
    raise exception 'ASCII V2 digest mismatch: %', v_digest;
  end if;

  -- Leading/trailing spaces are intentional; UTF-8 byte length is 24.
  v_values := array[
    'request-1', 'CREATE', 'task-1', 'mission-1', 'FILE', 'CREATE',
    'notes/a.txt', null, ' मसाला🌶️ ', null, 'FILE', 'file-1'
  ]::text[];
  v_serialized := 'HAPPY_FILE_MUTATION_OPERATION_V2' || E'\n';
  for v_i in 1..array_length(v_labels, 1) loop
    if v_values[v_i] is null then
      v_serialized := v_serialized || v_labels[v_i] || '=-1:' || E'\n';
    else
      v_serialized := v_serialized || v_labels[v_i] || '=' ||
        octet_length(convert_to(v_values[v_i], 'UTF8'))::text || ':' ||
        v_values[v_i] || E'\n';
    end if;
  end loop;
  v_digest := encode(extensions.digest(convert_to(v_serialized, 'UTF8'), 'sha256'), 'hex');
  if v_digest <> '5a93c7aa7d23aaf4c6325769753d4ae9a6b3cf673b91df4bab899a500ac52b80' then
    raise exception 'UTF-8 V2 digest mismatch: %', v_digest;
  end if;
end;
$happy_digest_test$;

rollback;
