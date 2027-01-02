import {
    existsSync,
    rmSync,
} from "node:fs";

import {
    join,
} from "node:path";

import {
    PersistentMemoryService,
} from "../../../core/memory/persistent-service";

function assert(
    condition: boolean,
    message: string,
): void {
    if (!condition) {
        throw new Error(message);
    }
}

async function main(): Promise<void> {
    const testDirectory =
        join(
            process.cwd(),
            ".happy-step24-memory-test",
        );

    const stateFile =
        join(
            testDirectory,
            "memory-state.json",
        );

    if (existsSync(testDirectory)) {
        rmSync(
            testDirectory,
            {
                recursive: true,
                force: true,
            },
        );
    }

    // ==================================================
    // TENANT A
    // ==================================================

    const tenantA =
        new PersistentMemoryService(
            "org-a",
            "workspace-a",
            "user-a",
            stateFile,
        );

    for (const invalidInput of [
        null,
        [],
        new Date(),
        Object.assign(Object.create({ type: "FACT" }), {
            scope: "USER", key: "inherited", value: "blocked", source: "TEST",
        }),
        { type: "FACT", scope: "USER", key: "unknown", value: "blocked", source: "TEST", unexpected: true },
    ] as unknown[]) {
        let rejectedInvalidInput = false;
        try {
            await tenantA.remember(invalidInput as never);
        } catch (error) {
            rejectedInvalidInput = error instanceof Error && error.message.startsWith("Memory input");
        }
        assert(rejectedInvalidInput, "Persistent memory creation accepted malformed or unsupported runtime input.");
    }

    let accessorInputExecuted = false;
    const accessorInput = Object.defineProperty({}, "type", {
        enumerable: true,
        get() { accessorInputExecuted = true; return "FACT"; },
    });
    let rejectedAccessorInput = false;
    try { await tenantA.remember(accessorInput as never); }
    catch (error) {
        rejectedAccessorInput = error instanceof Error &&
            error.message === "Memory input cannot contain accessor properties.";
    }
    assert(rejectedAccessorInput && !accessorInputExecuted,
        "Persistent memory creation invoked or accepted a caller-supplied getter.");

    const created =
        await tenantA.remember({
            type:
                "FACT",

            scope:
                "USER",

            userId:
                "user-a",

            workspaceId:
                "workspace-forged",

            key:
                "project-name",

            value:
                "HAPPY AI",

            confidence:
                "HIGH",

            source:
                "STEP24_TEST",
        });

    assert(
        created.id.startsWith("mem_"),
        "Memory ID was not generated.",
    );

    assert(
        created.workspaceId === "workspace-a" && created.userId === "user-a",
        "Caller-supplied memory identity overrode the authenticated service scope.",
    );

    assert(
        (await tenantA.count()) === 1,
        "Memory count is incorrect.",
    );

    // ==================================================
    // RECALL
    // ==================================================

    const recalled =
        await tenantA.recall(
            created.id,
        );

    assert(
        recalled !== undefined,
        "Created memory could not be recalled.",
    );

    assert(
        recalled?.value ===
            "HAPPY AI",
        "Recalled value is incorrect.",
    );

    // ==================================================
    // SEARCH
    // ==================================================

    const searched =
        await tenantA.search({
            text:
                "HAPPY",
        });

    assert(
        searched.length === 1,
        "Persistent memory search failed.",
    );

    assert(
        (await tenantA.search({ limit: 0 })).length === 0,
        "A zero-limit local memory search must return no records.",
    );

    for (const invalidQuery of [
        null,
        [],
        { userId: "" },
        { workspaceId: " " },
        { type: "UNKNOWN" },
        { scope: "UNKNOWN" },
        { limit: -1 },
        { limit: 1.5 },
        { limit: Number.NaN },
        { limit: 1001 },
        new Date(),
        Object.assign(Object.create({ type: "FACT" }), { key: "inherited-query" }),
        { unsupported: true },
    ] as unknown[]) {
        let rejectedInvalidQuery = false;
        try {
            await tenantA.search(invalidQuery as never);
        } catch (error) {
            rejectedInvalidQuery = error instanceof Error && error.message.startsWith("Memory query");
        }
        assert(rejectedInvalidQuery, "Persistent memory search accepted a malformed query or unsafe limit.");
    }

    let accessorQueryExecuted = false;
    const accessorQuery = Object.defineProperty({}, "type", {
        enumerable: true,
        get() { accessorQueryExecuted = true; return "FACT"; },
    });
    let rejectedAccessorQuery = false;
    try { await tenantA.search(accessorQuery as never); }
    catch (error) {
        rejectedAccessorQuery = error instanceof Error &&
            error.message === "Memory query cannot contain accessor properties.";
    }
    assert(rejectedAccessorQuery && !accessorQueryExecuted,
        "Persistent memory query invoked or accepted a caller-supplied getter.");

    // ==================================================
    // UPDATE
    // ==================================================

    const updated =
        await tenantA.update(
            created.id,
            {
                value:
                    "HAPPY AI Persistent Memory",
                confidence:
                    "HIGH",
            },
        );

    assert(
        updated.value ===
            "HAPPY AI Persistent Memory",
        "Persistent memory update failed.",
    );

    for (const invalidPatch of [
        null,
        undefined,
        [],
        "invalid",
        new Date(),
        Object.assign(Object.create({ value: "inherited" }), {}),
    ] as unknown[]) {
        let rejectedInvalidPatch = false;
        try {
            await tenantA.update(created.id, invalidPatch as never);
        } catch (error) {
            rejectedInvalidPatch = error instanceof Error &&
                error.message === "Memory update patch must be a plain object.";
        }
        assert(rejectedInvalidPatch, "Persistent memory update accepted a malformed patch object.");
    }

    let accessorPatchExecuted = false;
    const accessorPatch = Object.defineProperty({}, "value", {
        enumerable: true,
        get() { accessorPatchExecuted = true; return "hostile"; },
    });
    let rejectedAccessorPatch = false;
    try { await tenantA.update(created.id, accessorPatch as never); }
    catch (error) {
        rejectedAccessorPatch = error instanceof Error &&
            error.message === "Memory update patch cannot contain accessor properties.";
    }
    assert(rejectedAccessorPatch && !accessorPatchExecuted,
        "Persistent memory update invoked or accepted a caller-supplied getter.");

    const hostilePatch = {
        value: "Tenant identity remains fixed",
        userId: "attacker-user",
        workspaceId: "attacker-workspace",
        id: "attacker-memory-id",
        type: "INSTRUCTION",
        scope: "WORKSPACE",
        projectId: "attacker-project",
    } as unknown as Parameters<typeof tenantA.update>[1];
    const safelyUpdated = await tenantA.update(created.id, hostilePatch);
    assert(
        safelyUpdated.id === created.id &&
            safelyUpdated.userId === "user-a" &&
            safelyUpdated.workspaceId === "workspace-a" &&
            safelyUpdated.type === "FACT" &&
            safelyUpdated.projectId === undefined,
        "Memory update accepted caller-supplied identity, tenant, or relationship fields.",
    );

    const expiredMemory = await tenantA.remember({
        type: "EPISODIC",
        scope: "SESSION",
        key: "expired-fallback-memory",
        value: "must not appear in search",
        source: "STEP24_TEST",
        expiresAt: "2000-01-01T00:00:00.000Z",
    });
    assert(
        (await tenantA.search({ key: "expired-fallback-memory" })).length === 0,
        "Expired memory appeared in fallback search results.",
    );
    assert(
        await tenantA.forget(expiredMemory.id),
        "Expired fallback memory could not be explicitly forgotten.",
    );

    // ==================================================
    // RESTART
    // ==================================================

    const tenantAAfterRestart =
        new PersistentMemoryService(
            "org-a",
            "workspace-a",
            "user-a",
            stateFile,
        );

    const restored =
        await tenantAAfterRestart.recall(
            created.id,
        );

    assert(
        restored !== undefined,
        "Memory was not restored after restart.",
    );

    assert(
        restored?.value ===
            "Tenant identity remains fixed",
        "Updated memory was not restored.",
    );

    // ==================================================
    // TENANT B
    // ==================================================

    const tenantB =
        new PersistentMemoryService(
            "org-b",
            "workspace-b",
            "user-b",
            stateFile,
        );

    const visibleToB =
        await tenantB.search();

    assert(
        visibleToB.length === 0,
        "Cross-tenant memory became visible.",
    );

    let crossTenantBlocked =
        false;

    try {
        await tenantB.recall(
            created.id,
        );
    } catch (error) {
        crossTenantBlocked =
            error instanceof Error &&
            error.message ===
                "TENANT_ISOLATION_VIOLATION";
    }

    assert(
        crossTenantBlocked,
        "Cross-tenant memory read was not blocked.",
    );

    // ==================================================
    // DELETE
    // ==================================================

    const deleted =
        await tenantAAfterRestart.forget(
            created.id,
        );

    assert(
        deleted,
        "Persistent memory delete failed.",
    );

    const afterDelete =
        await tenantAAfterRestart.recall(
            created.id,
        );

    assert(
        afterDelete === undefined,
        "Deleted memory still exists.",
    );

    // ==================================================
    // CLEANUP
    // ==================================================

    if (existsSync(testDirectory)) {
        rmSync(
            testDirectory,
            {
                recursive: true,
                force: true,
            },
        );
    }

    console.log(
        "STEP 24 persistent memory test: PASS",
    );

    console.log({
        memoryCreated: true,
        memoryRecalled: true,
        memorySearch: true,
        memoryUpdated: true,
        restartRecovery: true,
        tenantIsolation: true,
        crossTenantBlocked,
        memoryDeleted: true,
    });
}

main().catch(
    (error: unknown) => {
        console.error(error);
        process.exitCode = 1;
    },
);
