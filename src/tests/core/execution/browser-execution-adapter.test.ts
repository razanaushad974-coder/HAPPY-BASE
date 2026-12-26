import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";

import {
  BrowserExecutionAdapter,
} from "../../../core/execution/browser-execution-adapter";

import type {
  ExecutionRequest,
} from "../../../core/execution/types";

function assert(
  condition: boolean,
  message: string,
): void {
  if (!condition) {
    throw new Error(message);
  }
}

function startServer(): Promise<{
  server: ReturnType<typeof createServer>;
  port: number;
}> {
  return new Promise((resolve) => {
    const server =
      createServer(
        (
          _req: IncomingMessage,
          res: ServerResponse,
        ) => {
          if (_req.url === "/redirect") {
            res.writeHead(302, { location: "http://localhost:1/redirect-target" });
            res.end();
            return;
          }

          if (_req.url === "/same-host-redirect") {
            res.writeHead(302, { location: "/redirect-target" });
            res.end();
            return;
          }

          res.writeHead(
            200,
            {
              "content-type":
                "text/html",
            },
          );

          res.end(`
<!doctype html>
<html>
<head>
  <title>HAPPY Browser Test</title>
</head>
<body>
  <button id="hello">Hello</button>
  <input id="name" />
  <div id="output">ready</div>
</body>
</html>
          `);
        },
      );

    server.listen(
      0,
      "127.0.0.1",
      () => {
        const address =
          server.address();

        if (
          !address ||
          typeof address === "string"
        ) {
          throw new Error(
            "Could not resolve browser test server port.",
          );
        }

        resolve({
          server,
          port:
            address.port,
        });
      },
    );
  });
}

function makeRequest(
  action: string,
  url: string,
  input: Record<string, unknown>,
  overrides: Record<string, unknown> = {},
): ExecutionRequest {
  return {
    id:
      `browser-${action.toLowerCase()}`,
    taskId:
      "browser-task",
    missionId:
      "browser-mission",
    capability:
      "BROWSER",
    action,
    input: {
      action,
      url,
      allowedHosts: [
        "127.0.0.1",
      ],
      ...input,
    },
    requiresApproval:
      false,
    approved:
      true,
    risk:
      "LOW",
    createdAt:
      new Date().toISOString(),
    ...overrides,
  };
}

async function main(): Promise<void> {
  const {
    server,
    port,
  } = await startServer();

  const url =
    `http://127.0.0.1:${port}/`;

  try {
    const disconnectedAdapter = new BrowserExecutionAdapter();
    assert(
      disconnectedAdapter.status() === "NOT_YET_CONNECTED",
      "Browser adapter without server-owned network policy must remain disconnected.",
    );

    let mutationAuthorizationCalls = 0;
    const adapter =
      new BrowserExecutionAdapter(["127.0.0.1"], {
        async authorizeMutation(request, input) {
          mutationAuthorizationCalls += 1;
          return request.requiresApproval === true &&
            request.approved === true &&
            request.risk === "HIGH" &&
            (input.action === "CLICK" || input.action === "FILL") &&
            input.url === url;
        },
      });

    assert(
      adapter.status() ===
        "AVAILABLE",
      "Browser adapter unavailable.",
    );

    const navigate =
      await adapter.execute(
        makeRequest(
          "NAVIGATE",
          url,
          {},
        ),
      );

    assert(
      navigate.status ===
        "COMPLETED",
      "NAVIGATE failed.",
    );

    const navigateOutput =
      navigate.output as {
        title?: string;
        shellExecuted?: boolean;
      };

    assert(
      navigateOutput.title ===
        "HAPPY Browser Test",
      "Wrong page title.",
    );

    assert(
      navigateOutput.shellExecuted ===
        false,
      "NAVIGATE reported shell execution.",
    );

    const extract =
      await adapter.execute(
        makeRequest(
          "EXTRACT",
          url,
          {},
        ),
      );

    assert(
      extract.status ===
        "COMPLETED",
      "EXTRACT failed.",
    );

    const extractOutput =
      extract.output as {
        text?: string;
      };

    assert(
      extractOutput.text?.includes(
        "ready",
      ) === true,
      "Expected page text missing.",
    );

    const fill =
      await adapter.execute(
        makeRequest(
          "FILL",
          url,
          {
            selector:
              "#name",
            value:
              "HAPPY",
          },
          {
            requiresApproval: true,
            approved: true,
            risk: "HIGH",
          },
        ),
      );

    assert(
      fill.status ===
        "COMPLETED",
      "FILL failed.",
    );

    const click =
      await adapter.execute(
        makeRequest(
          "CLICK",
          url,
          {
            selector:
              "#hello",
          },
          {
            requiresApproval: true,
            approved: true,
            risk: "HIGH",
          },
        ),
      );

    assert(
      click.status ===
        "COMPLETED",
      "CLICK failed.",
    );

    const unapprovedClick =
      await adapter.execute(
        makeRequest(
          "CLICK",
          url,
          { selector: "#hello" },
          {
            requiresApproval: false,
            approved: false,
            risk: "HIGH",
          },
        ),
      );

    assert(
      unapprovedClick.status === "WAITING_APPROVAL",
      "Browser CLICK must be denied when the server-side persisted approval authorizer rejects it.",
    );

    const forgedApprovalAdapter = new BrowserExecutionAdapter(["127.0.0.1"]);
    const forgedApproval = await forgedApprovalAdapter.execute(
      makeRequest("CLICK", url, { selector: "#hello" }, {
        requiresApproval: true, approved: true, risk: "HIGH",
      }),
    );
    assert(
      forgedApproval.status === "WAITING_APPROVAL",
      "Caller-controlled approved=true must not authorize a browser mutation without a server authorizer.",
    );

    const mismatchedAction = await adapter.execute(
      makeRequest("CLICK", url, { action: "FILL", selector: "#name", value: "forged" }, {
        requiresApproval: true, approved: true, risk: "HIGH",
      }),
    );
    assert(
      mismatchedAction.status === "BLOCKED",
      "Input action must match the persisted execution request action.",
    );
    assert(mutationAuthorizationCalls === 3,
      "Only the two approved browser mutations should reach the server authorizer.");

    const disallowedMutationHost = await adapter.execute(
      makeRequest("CLICK", `http://localhost:${port}/`, { selector: "#hello" }, {
        requiresApproval: true, approved: true, risk: "HIGH",
      }),
    );
    assert(disallowedMutationHost.status === "BLOCKED",
      "A disallowed mutation destination must be rejected before approval lookup.");

    const missingClickSelector = await adapter.execute(
      makeRequest("CLICK", url, {}, {
        requiresApproval: true, approved: true, risk: "HIGH",
      }),
    );
    assert(missingClickSelector.status === "BLOCKED",
      "A CLICK without a selector must be rejected before approval lookup.");

    const missingFillValue = await adapter.execute(
      makeRequest("FILL", url, { selector: "#name" }, {
        requiresApproval: true, approved: true, risk: "HIGH",
      }),
    );
    assert(missingFillValue.status === "BLOCKED",
      "A FILL without a value must be rejected before approval lookup.");

    assert(mutationAuthorizationCalls === 3,
      "Malformed or disallowed browser mutations must never reach the approval authorizer.");

    const screenshot =
      await adapter.execute(
        makeRequest(
          "SCREENSHOT",
          url,
          {
            fullPage:
              true,
          },
        ),
      );

    assert(
      screenshot.status ===
        "COMPLETED",
      "SCREENSHOT failed.",
    );

    const screenshotOutput =
      screenshot.output as {
        screenshotPath?: string;
        shellExecuted?: boolean;
      };

    assert(
      typeof screenshotOutput.screenshotPath ===
        "string",
      "Screenshot path missing.",
    );

    assert(
      screenshotOutput.shellExecuted ===
        false,
      "SCREENSHOT reported shell execution.",
    );

    const blocked =
      await adapter.execute(
        makeRequest(
          "NAVIGATE",
          `http://localhost:${port}/`,
          { allowedHosts: ["localhost"] },
        ),
      );

    assert(
      blocked.status ===
        "BLOCKED",
      "Host allowlist bypassed.",
    );

    const redirectedToDisallowedHost = await adapter.execute(
      makeRequest("NAVIGATE", `${url}redirect`, {}),
    );
    assert(
      redirectedToDisallowedHost.status === "BLOCKED",
      "A redirect to a non-allowlisted host must return BLOCKED from the per-request network guard.",
    );

    const redirectedWithinAllowedHost = await adapter.execute(
      makeRequest("NAVIGATE", `${url}same-host-redirect`, {}),
    );
    assert(
      redirectedWithinAllowedHost.status === "BLOCKED",
      "A top-level redirect to a different path on an allowlisted host must be blocked because it changes the approval-bound destination.",
    );

    const approval =
      await adapter.execute(
        makeRequest(
          "NAVIGATE",
          url,
          {},
          {
            requiresApproval:
              true,
            approved:
              false,
            risk:
              "HIGH",
          },
        ),
      );

    assert(
      approval.status ===
        "WAITING_APPROVAL",
      "Approval gate bypassed.",
    );

    console.log(
      "STEP 39 BROWSER execution adapter test: PASS",
    );

    console.log({
      browserCapabilityAvailable:
        true,
      navigate:
        true,
      click:
        true,
      fill:
        true,
      extract:
        true,
      screenshot:
        true,
      hostAllowlist:
        true,
      approvalGate:
        true,
      mutationApprovalRequired:
        true,
      noShellExecution:
        true,
    });
  } finally {
    await new Promise<void>(
      (resolve) =>
        server.close(() =>
          resolve(),
        ),
    );
  }
}

main().catch(
  (error) => {
    console.error(error);
    process.exit(1);
  },
);
