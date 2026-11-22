import {
  CloudWatchLogsClient,
  FilterLogEventsCommand,
  GetLogEventsCommand,
  OutputLogEvent,
} from "@aws-sdk/client-cloudwatch-logs";
import { ResultProcessorInput, OrderResult, OrderResultStatus } from "./constants/types";

const cwlClient = new CloudWatchLogsClient({});

// The final log line can lag the tail read, so re-read a few times before scanning the stream.
const TAIL_READ_ATTEMPTS = 3;
const TAIL_READ_DELAY_MS = 2000;
// Stop reading this long before the Lambda timeout so we throw a retryable error, not Sandbox.Timedout.
const TIME_SAFETY_MARGIN_MS = 8000;
const MAX_FILTER_PAGES = 20;

type LogEvent = Pick<OutputLogEvent, "message">;
type LambdaTimeContext = { getRemainingTimeInMillis: () => number };
type ResultPath = "tail" | "filter_fallback" | "not_found";

// The bot's final line is the only one carrying a valid status plus both item arrays; its
// progress lines (src/utils/logger.ts) may include orderId and timestamp but not these.
const RESULT_STATUSES: ReadonlySet<string> = new Set<OrderResultStatus>([
  "success",
  "partial_success",
  "failure",
  "auth_failure",
  "connection_failure",
  "credential_failure",
  "browser_failure",
  "timeout",
  "delivery_unavailable",
]);

// Distinct name so the ProcessResult state can Retry on it without retrying other failures.
export class ResultNotFoundError extends Error {
  // Step Functions matches ErrorEquals against errorType, which Lambda derives from error.name.
  // Set explicitly so it does not depend on the constructor name surviving bundling.
  name = "ResultNotFoundError";
}

const logPath = (path: ResultPath, details: Record<string, unknown>): void => {
  // Never log payload contents (order items), only which path produced the result.
  console.log(JSON.stringify({ message: "ResultProcessor read", path, ...details }));
};

const extractTaskId = (taskArn: string): string => {
  const segments = taskArn.split("/");
  return segments[segments.length - 1];
};

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

const isOrderResult = (value: unknown): value is OrderResult => {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.orderId === "string" &&
    v.orderId !== "" &&
    typeof v.status === "string" &&
    RESULT_STATUSES.has(v.status) &&
    typeof v.timestamp === "string" &&
    v.timestamp !== "" &&
    Array.isArray(v.itemsAdded) &&
    Array.isArray(v.itemsNotAdded)
  );
};

const findResult = (events: LogEvent[]): OrderResult | undefined => {
  for (let i = events.length - 1; i >= 0; i--) {
    const message = events[i].message?.trim();
    if (!message) continue;
    try {
      const parsed: unknown = JSON.parse(message);
      if (isOrderResult(parsed)) return parsed;
    } catch {
      // Not JSON — skip
    }
  }
  return undefined;
};

const filterStreamEvents = async (
  logGroupName: string,
  logStreamName: string,
  context: LambdaTimeContext,
): Promise<LogEvent[]> => {
  const events: LogEvent[] = [];
  let nextToken: string | undefined;
  let pages = 0;
  do {
    const page = await cwlClient.send(
      new FilterLogEventsCommand({
        logGroupName,
        logStreamNames: [logStreamName],
        filterPattern: "{ $.orderId = * && $.status = * }",
        nextToken,
      }),
    );
    events.push(...(page.events ?? []));
    nextToken = page.nextToken;
    pages++;
  } while (
    nextToken &&
    pages < MAX_FILTER_PAGES &&
    context.getRemainingTimeInMillis() > TIME_SAFETY_MARGIN_MS
  );
  return events;
};

export const handler = async (
  event: ResultProcessorInput,
  context: LambdaTimeContext,
): Promise<OrderResult> => {
  const { taskArn, logGroupName, containerName } = event;
  const taskId = extractTaskId(taskArn);
  const logStream = `${containerName}/${containerName}/${taskId}`;

  let attempts = 0;
  for (let attempt = 1; attempt <= TAIL_READ_ATTEMPTS; attempt++) {
    attempts = attempt;
    const { events = [] } = await cwlClient.send(
      new GetLogEventsCommand({
        logGroupName,
        logStreamName: logStream,
        startFromHead: false,
        limit: 50,
      }),
    );
    const result = findResult(events);
    if (result) {
      logPath("tail", { attempt, eventCount: events.length });
      return result;
    }
    if (attempt === TAIL_READ_ATTEMPTS) break;
    if (context.getRemainingTimeInMillis() <= TAIL_READ_DELAY_MS + TIME_SAFETY_MARGIN_MS) break;
    await sleep(TAIL_READ_DELAY_MS);
  }

  const filtered = await filterStreamEvents(logGroupName, logStream, context);
  const result = findResult(filtered);
  if (result) {
    logPath("filter_fallback", { tailAttempts: attempts, eventCount: filtered.length });
    return result;
  }

  logPath("not_found", { tailAttempts: attempts, eventCount: filtered.length });
  throw new ResultNotFoundError(
    `Could not find a valid OrderResult JSON in ${logGroupName}/${logStream} for task ${taskId}`,
  );
};
