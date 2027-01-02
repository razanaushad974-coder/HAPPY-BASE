import {
  chromium,
  type Browser,
  type BrowserContext,
  type Page,
} from "playwright";

import type {
  AdapterStatus,
  ExecutionAdapter,
  ExecutionRequest,
  ExecutionResult,
} from "./types";

type BrowserAction =
  | "NAVIGATE"
  | "CLICK"
  | "FILL"
  | "EXTRACT"
  | "SCREENSHOT";

interface BrowserInput {
  action?: unknown;
  url?: unknown;
  selector?: unknown;
  value?: unknown;
  timeoutMs?: unknown;
  fullPage?: unknown;
}

interface BrowserOutput {
  mode: "SAFE_BROWSER_EXECUTION";
  action: BrowserAction;
  url?: string;
  title?: string;
  text?: string;
  screenshotPath?: string;
  shellExecuted: false;
}

function baseResult(
  request: ExecutionRequest,
  status: ExecutionResult["status"],
  startedAt: string,
): ExecutionResult {
  return {
    id: crypto.randomUUID(),
    requestId: request.id,
    capability: request.capability,
    status,
    evidenceIds: [],
    startedAt,
    completedAt: new Date().toISOString(),
  };
}

function parseInput(
  input: unknown,
): {
  action: BrowserAction;
  url?: string;
  selector?: string;
  value?: string;
  timeoutMs: number;
  fullPage: boolean;
} | null {
  if (
    typeof input !== "object" ||
    input === null
  ) {
    return null;
  }

  const value = input as BrowserInput;

  const action =
    typeof value.action === "string" &&
    [
      "NAVIGATE",
      "CLICK",
      "FILL",
      "EXTRACT",
      "SCREENSHOT",
    ].includes(value.action)
      ? value.action as BrowserAction
      : null;

  if (!action) {
    return null;
  }

  const url =
    typeof value.url === "string"
      ? value.url.trim()
      : undefined;

  const selector =
    typeof value.selector === "string"
      ? value.selector
      : undefined;

  const parsedValue =
    typeof value.value === "string"
      ? value.value
      : undefined;

  const timeoutMs =
    typeof value.timeoutMs === "number" &&
    Number.isFinite(value.timeoutMs) &&
    value.timeoutMs > 0
      ? Math.min(value.timeoutMs, 30000)
      : 15000;

  return {
    action,
    url,
    selector,
    value: parsedValue,
    timeoutMs,
    fullPage:
      value.fullPage === true,
  };
}

function validateUrl(
  url: string | undefined,
  allowedHosts: readonly string[],
): {
  ok: boolean;
  parsed?: URL;
  error?: string;
} {
  if (!url) {
    return {
      ok: false,
      error: "Browser action requires a URL.",
    };
  }

  let parsed: URL;

  try {
    parsed = new URL(url);
  } catch {
    return {
      ok: false,
      error: "Browser URL must be valid.",
    };
  }

  if (
    parsed.protocol !== "http:" &&
    parsed.protocol !== "https:"
  ) {
    return {
      ok: false,
      error:
        "Only HTTP and HTTPS browser URLs are allowed.",
    };
  }

  if (allowedHosts.length === 0) {
    return {
      ok: false,
      error:
        "Browser execution requires an explicit host allowlist.",
    };
  }

  if (!allowedHosts.includes(parsed.hostname)) {
    return {
      ok: false,
      error:
        `Browser host is not allowlisted: ${parsed.hostname}`,
    };
  }

  return {
    ok: true,
    parsed,
  };
}

/**
 * Server-owned approval boundary for browser actions that mutate a page.
 * Implementations must validate the persisted approval against the
 * authenticated actor, tenant, exact request, URL, selector and action.
 * ExecutionRequest.approved is caller data, not authorization evidence.
 */
export interface BrowserMutationAuthorizer {
  authorizeMutation(
    request: ExecutionRequest,
    input: { action: "CLICK" | "FILL"; url: string; selector: string; value?: string },
  ): Promise<boolean>;
}

export class BrowserExecutionAdapter
  implements ExecutionAdapter
{
  public readonly capability =
    "BROWSER" as const;
  private readonly allowedHosts: readonly string[];

  /**
   * The allowlist is trusted server configuration, never request input.
   * Production callers must additionally enforce egress isolation and
   * DNS/IP destination checks in the browser worker/network boundary.
   */
  constructor(
    allowedHosts: readonly string[] = [],
    private readonly mutationAuthorizer?: BrowserMutationAuthorizer,
  ) {
    this.allowedHosts = allowedHosts
      .map((host) => host.trim().toLowerCase())
      .filter(Boolean);
  }

  status(): AdapterStatus {
    return this.allowedHosts.length > 0
      ? "AVAILABLE"
      : "NOT_YET_CONNECTED";
  }

  canExecute(
    request: ExecutionRequest,
  ): boolean {
    return (
      request.capability === "BROWSER" &&
      [
        "NAVIGATE",
        "CLICK",
        "FILL",
        "EXTRACT",
        "SCREENSHOT",
      ].includes(request.action)
    );
  }

  async execute(
    request: ExecutionRequest,
  ): Promise<ExecutionResult> {
    const startedAt =
      new Date().toISOString();

    const input = parseInput(
      request.input,
    );

    if (!input) {
      return {
        ...baseResult(
          request,
          "BLOCKED",
          startedAt,
        ),
        error:
          "Invalid browser execution input.",
      };
    }

    const mutatingAction =
      input.action === "CLICK" ||
      input.action === "FILL";

    if (!this.canExecute(request) || request.action !== input.action) {
      return {
        ...baseResult(request, "BLOCKED", startedAt),
        error: "BROWSER capability or action does not match the persisted request.",
      };
    }

    if (!mutatingAction && request.requiresApproval && !request.approved) {
      return {
        ...baseResult(request, "WAITING_APPROVAL", startedAt),
        error: "This browser action is waiting for its required approval decision.",
      };
    }

    if (mutatingAction) {
      const selector = input.selector;
      const mutationUrl = validateUrl(input.url, this.allowedHosts);
      const hasRequiredMutationInput =
        typeof selector === "string" &&
        selector.trim().length > 0 &&
        (input.action !== "FILL" || input.value !== undefined);

      // Validate the exact destination and complete mutation payload before
      // consulting approval. This prevents malformed or disallowed requests
      // from reaching the persisted-approval boundary.
      if (!mutationUrl.ok || !mutationUrl.parsed || !hasRequiredMutationInput) {
        return {
          ...baseResult(request, "BLOCKED", startedAt),
          error: mutationUrl.error ?? (
            input.action === "FILL"
              ? "FILL requires a non-empty selector and value."
              : "CLICK requires a non-empty selector."
          ),
        };
      }

      if (!this.mutationAuthorizer) {
        return {
          ...baseResult(request, "WAITING_APPROVAL", startedAt),
          error: "Browser CLICK and FILL require a server-verified persisted approval.",
        };
      }
      let authorized = false;
      try {
        authorized = await this.mutationAuthorizer.authorizeMutation(request, {
          action: input.action as "CLICK" | "FILL",
          url: mutationUrl.parsed.toString(),
          selector: selector as string,
          ...(input.action === "FILL" ? { value: input.value as string } : {}),
        });
      } catch {
        authorized = false;
      }
      if (!authorized) {
        return {
          ...baseResult(request, "WAITING_APPROVAL", startedAt),
          error: "Browser CLICK and FILL require a server-verified persisted approval.",
        };
      }
    }

    if (!this.canExecute(request)) {
      return {
        ...baseResult(
          request,
          "BLOCKED",
          startedAt,
        ),
        error:
          `BROWSER capability does not support action ${request.action}.`,
      };
    }

    const validation =
      validateUrl(
        input.url,
        this.allowedHosts,
      );

    if (!validation.ok) {
      return {
        ...baseResult(
          request,
          "BLOCKED",
          startedAt,
        ),
        error: validation.error,
      };
    }

    const parsedUrl =
      validation.parsed as URL;

    let browser:
      Browser | undefined;

    let context:
      BrowserContext | undefined;

    let page:
      Page | undefined;
    let blockedNetworkRequest = false;

    try {
      browser =
        await chromium.launch({
          headless: true,
        });

      context =
        await browser.newContext();

      page =
        await context.newPage();

      page.setDefaultTimeout(
        input.timeoutMs,
      );

      await page.route("**/*", async (route) => {
        const browserRequest = route.request();
        const destination = validateUrl(
          browserRequest.url(),
          [...this.allowedHosts],
        );

        // The allowlist alone is not sufficient for an approval-bound
        // navigation: a redirect to a different path on the same allowed
        // host could otherwise change the page after the exact URL was
        // approved. Keep the top-level document on the exact approved
        // origin/path/query; a new destination must be a separate request.
        const isTopLevelNavigation =
          browserRequest.isNavigationRequest() &&
          browserRequest.frame() === page?.mainFrame();
        let matchesApprovedDocument = true;
        if (isTopLevelNavigation) {
          try {
            const requestedDocument = new URL(browserRequest.url());
            matchesApprovedDocument =
              requestedDocument.origin === parsedUrl.origin &&
              requestedDocument.pathname === parsedUrl.pathname &&
              requestedDocument.search === parsedUrl.search;
          } catch {
            matchesApprovedDocument = false;
          }
        }

        if (!destination.ok || !matchesApprovedDocument) {
          blockedNetworkRequest = true;
          await route.abort("blockedbyclient");
          return;
        }

        await route.continue();
      });

      await page.goto(
        parsedUrl.toString(),
        {
          waitUntil:
            "domcontentloaded",
          timeout:
            input.timeoutMs,
        },
      );

      let output:
        BrowserOutput;

      switch (input.action) {
        case "NAVIGATE":
          output = {
            mode:
              "SAFE_BROWSER_EXECUTION",
            action:
              input.action,
            url:
              page.url(),
            title:
              await page.title(),
            shellExecuted:
              false,
          };
          break;

        case "CLICK":
          if (!input.selector) {
            return {
              ...baseResult(
                request,
                "BLOCKED",
                startedAt,
              ),
              error:
                "CLICK requires a selector.",
            };
          }

          await page.click(
            input.selector,
          );

          output = {
            mode:
              "SAFE_BROWSER_EXECUTION",
            action:
              input.action,
            url:
              page.url(),
            title:
              await page.title(),
            shellExecuted:
              false,
          };
          break;

        case "FILL":
          if (
            !input.selector ||
            input.value === undefined
          ) {
            return {
              ...baseResult(
                request,
                "BLOCKED",
                startedAt,
              ),
              error:
                "FILL requires selector and value.",
            };
          }

          await page.fill(
            input.selector,
            input.value,
          );

          output = {
            mode:
              "SAFE_BROWSER_EXECUTION",
            action:
              input.action,
            url:
              page.url(),
            title:
              await page.title(),
            shellExecuted:
              false,
          };
          break;

        case "EXTRACT":
          output = {
            mode:
              "SAFE_BROWSER_EXECUTION",
            action:
              input.action,
            url:
              page.url(),
            title:
              await page.title(),
            text:
              await page
                .locator("body")
                .innerText(),
            shellExecuted:
              false,
          };
          break;

        case "SCREENSHOT": {
          const screenshotPath =
            `browser-evidence-${crypto.randomUUID()}.png`;

          await page.screenshot({
            path:
              screenshotPath,
            fullPage:
              input.fullPage,
          });

          output = {
            mode:
              "SAFE_BROWSER_EXECUTION",
            action:
              input.action,
            url:
              page.url(),
            title:
              await page.title(),
            screenshotPath,
            shellExecuted:
              false,
          };

          break;
        }
      }

      return {
        ...baseResult(
          request,
          "COMPLETED",
          startedAt,
        ),
        output,
      };
    } catch (error) {
      return {
        ...baseResult(
          request,
          blockedNetworkRequest ? "BLOCKED" : "FAILED",
          startedAt,
        ),
        error: blockedNetworkRequest
          ? "Browser navigation was blocked because a request targeted a non-allowlisted host."
          : error instanceof Error
            ? error.message
            : String(error),
      };
    } finally {
      await page
        ?.close()
        .catch(() => undefined);

      await context
        ?.close()
        .catch(() => undefined);

      await browser
        ?.close()
        .catch(() => undefined);
    }
  }
}
