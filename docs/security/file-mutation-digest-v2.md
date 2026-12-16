# HAPPY FILE mutation digest V2

## Contract

The FILE mutation grant digest is SHA-256 over UTF-8 bytes of a canonical,
line-delimited record. It is intentionally not JSON: JavaScript
`JSON.stringify` and PostgreSQL `jsonb::text` do not share a byte-for-byte
serialization contract.

The exact field order is fixed:

1. `requestId`
2. `requestAction`
3. `taskId`
4. `missionId`
5. `capability`
6. `action`
7. `sourcePath`
8. `destinationPath`
9. `content`
10. `expectedPreviousContentHash`
11. `targetEntityType`
12. `targetEntityId`

The first line is the domain/version marker
`HAPPY_FILE_MUTATION_OPERATION_V2`. Each subsequent line is
`key=byte_length:value`. Length is the number of UTF-8 bytes, not Unicode
code points or UTF-16 code units. A null value is `key=-1:`; an empty string
is `key=0:`. Every field record ends with LF (U+000A). The parser must read
the declared UTF-8 byte count and then require the record-ending LF; it must
not parse by naively splitting the payload on LF, because content or paths may
contain embedded newline bytes. Values must be the exact validated
operation-envelope strings; normalization must happen before the request is
persisted and must not differ between approval and execution.

TypeScript implementation:
`serializeFileMutationOperationDigestV2` and
`createFileMutationOperationDigest` in
`src/core/approval/named-executor-file-mutation-authorizer.ts`.

## Golden vector

For request `request-1`, action `CREATE`, task `task-1`, mission
`mission-1`, capability `FILE`, source `notes/a.txt`, content
`approved`, FILE target `file-1`, and null destination/previous-content
hash, the canonical UTF-8 text is:

```text
HAPPY_FILE_MUTATION_OPERATION_V2
requestId=9:request-1
requestAction=6:CREATE
taskId=6:task-1
missionId=9:mission-1
capability=4:FILE
action=6:CREATE
sourcePath=11:notes/a.txt
destinationPath=-1:
content=8:approved
expectedPreviousContentHash=-1:
targetEntityType=4:FILE
targetEntityId=6:file-1
```

SHA-256 (lowercase hexadecimal):

```text
07d4df3a5c329fd4528db34b0ea0d9cd8a2c9816631479ba6b372b3881159e25
```

## PostgreSQL parity requirements

A PostgreSQL implementation must construct the same ordered text explicitly.
For each non-null value, its length must be
`octet_length(convert_to(value, 'UTF8'))`; null must use `-1:`.
Hash the resulting UTF-8 bytes with pgcrypto `digest(payload, 'sha256')`.
Do not hash `jsonb::text`, do not rely on object key order, and do not
substitute character length for byte length.

Before a canonical grant lifecycle migration is approved, run
`supabase/tests/file_mutation_digest_v2_pg17.sql` against PostgreSQL 17 with
pgcrypto installed in the `extensions` schema. The test reproduces both the
ASCII vector above and a multilingual vector whose `content` is exactly
` मसाला🌶️ ` (including leading/trailing spaces); its UTF-8 byte length is 24
and its expected SHA-256 is
`5a93c7aa7d23aaf4c6325769753d4ae9a6b3cf673b91df4bab899a500ac52b80`.
The TypeScript security test asserts the same serialization and both digest
vectors. A successful SQL fixture run is still required before claiming
PostgreSQL parity. Then test the persisted request envelope against this digest
inside the grant-creation transaction. This document and TypeScript vectors
do not themselves prove PostgreSQL parity or authorize a migration.

## Security boundary

The digest binds a grant to the operation envelope; it does not replace
tenant membership, approver-role, expiry, revocation, atomic one-time
consumption, audit, or storage isolation checks. Generic execution-request
approval is not a FILE mutation grant. Keep FILE mutation execution fail-closed
until all lifecycle RPCs and database concurrency/JWT tests are implemented
against the canonical durable execution-request schema.
