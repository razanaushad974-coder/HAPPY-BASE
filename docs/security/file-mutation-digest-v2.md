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

## PostgreSQL 17 parity — verified

The PostgreSQL implementation constructs the same ordered text explicitly.
For each non-null value, its length is
`octet_length(convert_to(value, 'UTF8'))`; null uses `-1:`. The resulting
UTF-8 bytes are hashed with pgcrypto `digest(payload, 'sha256')`. The
implementation does not hash `jsonb::text`, rely on object key order, or
substitute character length for byte length.

The test-only fixture
`supabase/tests/file_mutation_digest_v2_pg17.sql` is run in the PostgreSQL
security integration workflow with pgcrypto installed in the `extensions`
schema. On PR #54 exact head
`c91d5230bb97511035f20c528a19baa20a36e902`, workflow run `49730425932`
completed successfully, including the PostgreSQL 17 digest V2 ASCII and
multilingual parity step.

The multilingual vector uses the exact content string ` मसाला🌶️ `
(including leading/trailing spaces); its UTF-8 byte length is 24 and its
expected SHA-256 is
`5a93c7aa7d23aaf4c6325769753d4ae9a6b3cf673b91df4bab899a500ac52b80`.
The TypeScript security test asserts the same serialization and both digest
vectors. The TypeScript contract test also covers embedded LF content so
length-aware framing is required.

This fixture proves cross-language digest parity for the golden vectors. It
does not prove that a persisted canonical execution-request row contains the
full operation envelope or that a grant-creation transaction binds that row
to the digest. That must be implemented and tested separately before enabling
the canonical FILE grant lifecycle.

## Security boundary

The digest binds a grant to the operation envelope; it does not replace
tenant membership, approver-role, expiry, revocation, atomic one-time
consumption, audit, or storage isolation checks. Generic execution-request
approval is not a FILE mutation grant. Keep FILE mutation execution fail-closed
until all lifecycle RPCs and database concurrency/JWT tests are implemented
against the canonical durable execution-request schema.
