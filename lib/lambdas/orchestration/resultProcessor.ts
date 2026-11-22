import {
  CloudWatchLogsClient,
  FilterLogEventsCommand,
  GetLogEventsCommand,
} from "@aws-sdk/client-cloudwatch-logs";
import { ResultProcessorInput, OrderResult } from "./constants/types";

const cwlClient = new CloudWatchLogsClient({});

// The final log line can lag the tail read, so re-read a few times before scanning the stream.
const TAIL_READ_ATTEMPTS = 3;
const TAIL_READ_DELAY_MS = 2000;

// Distinct name so the ProcessResult state can Retry on it without retrying other failures.
export class ResultNotFoundError extends Error {
  name = "ResultNotFoundError";
}

const extractTaskId = (taskArn: string): string => {
  const segments = taskArn.split("/");
  return segments[segments.length - 1];
};

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

const findResult = (events: { message?: string }[]): OrderResult | undefined => {
  for (let i = events.length - 1; i >= 0; i--) {
    const message = events[i].message?.trim();
    if (!message) continue;
    try {
      const parsed = JSON.parse(message) as OrderResult;
      if (parsed.orderId && parsed.status && parsed.timestamp) return parsed;
    } catch {
      // Not JSON — skip
    }
  }
  return undefined;
};

const filterStreamEvents = async (
  logGroupName: string,
  logStreamName: string,
): Promise<{ message?: string }[]> => {
  const events: { message?: string }[] = [];
  let nextToken: string | undefined;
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
  } while (nextToken);
  return events;
};

export const handler = async (event: ResultProcessorInput): Promise<OrderResult> => {
  const { taskArn, logGroupName, containerName } = event;
  const taskId = extractTaskId(taskArn);
  const logStream = `${containerName}/${containerName}/${taskId}`;

  for (let attempt = 1; attempt <= TAIL_READ_ATTEMPTS; attempt++) {
    const { events = [] } = await cwlClient.send(
      new GetLogEventsCommand({
        logGroupName,
        logStreamName: logStream,
        startFromHead: false,
        limit: 50,
      }),
    );
    const result = findResult(events);
    if (result) return result;
    if (attempt < TAIL_READ_ATTEMPTS) await sleep(TAIL_READ_DELAY_MS);
  }

  const result = findResult(await filterStreamEvents(logGroupName, logStream));
  if (result) return result;

  throw new ResultNotFoundError(
    `Could not find a valid OrderResult JSON in ${logGroupName}/${logStream} for task ${taskId}`,
  );
};
