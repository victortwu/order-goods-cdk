import { ResultProcessorInput } from "../lib/lambdas/orchestration/constants/types";

const mockSend = jest.fn();
jest.mock("@aws-sdk/client-cloudwatch-logs", () => {
  const actual = jest.requireActual("@aws-sdk/client-cloudwatch-logs");
  return { ...actual, CloudWatchLogsClient: jest.fn(() => ({ send: mockSend })) };
});

import { handler, ResultNotFoundError } from "../lib/lambdas/orchestration/resultProcessor";

const input: ResultProcessorInput = {
  taskArn: "arn:aws:ecs:us-west-2:123456789012:task/cluster/abc123",
  logGroupName: "/ecs/order-goods-test",
  containerName: "bot",
};

// Shape of the bot's final stdout line (order-goods-rd-order-bot src/cli.ts).
const result = {
  orderId: "o-1",
  status: "success",
  timestamp: "2026-11-20T19:30:37Z",
  itemsAdded: [{ productName: "Secret Item", qty: 2, unitType: "case" }],
  itemsNotAdded: [],
};
// Progress line from the bot logger: has orderId and timestamp, but is not the final result.
const progress = {
  timestamp: "2026-11-20T19:30:01Z",
  level: "info",
  orderId: "o-1",
  status: "running",
};
const withResult = { events: [{ message: "starting" }, { message: JSON.stringify(result) }] };
const withoutResult = { events: [{ message: "still running" }] };

const commandNames = () => mockSend.mock.calls.map(([command]) => command.constructor.name);

let remainingMs = 60000;
const lambdaContext = { getRemainingTimeInMillis: () => remainingMs };

// Runs the handler to completion, advancing the retry sleeps between tail reads.
const runHandler = async () => {
  const promise = handler(input, lambdaContext);
  const settled = promise.then(
    (value) => ({ value }),
    (error) => ({ error }),
  );
  await jest.runAllTimersAsync();
  const outcome = await settled;
  if ("error" in outcome) throw outcome.error;
  return outcome.value;
};

let logSpy: jest.SpyInstance;
const loggedPaths = () => logSpy.mock.calls.map(([line]) => JSON.parse(line).path);

describe("resultProcessor handler", () => {
  beforeEach(() => {
    jest.useFakeTimers();
    mockSend.mockReset();
    remainingMs = 60000;
    logSpy = jest.spyOn(console, "log").mockImplementation(() => undefined);
  });

  afterEach(() => {
    logSpy.mockRestore();
    jest.useRealTimers();
  });

  test("returns the result from the first tail read without retrying", async () => {
    mockSend.mockResolvedValueOnce(withResult);

    await expect(runHandler()).resolves.toEqual(result);
    expect(commandNames()).toEqual(["GetLogEventsCommand"]);
    expect(mockSend.mock.calls[0][0].input).toMatchObject({
      logStreamName: "bot/bot/abc123",
      startFromHead: false,
      limit: 50,
    });
  });

  test("retries the tail read when the result has not landed yet", async () => {
    mockSend
      .mockResolvedValueOnce({ events: [] })
      .mockResolvedValueOnce(withoutResult)
      .mockResolvedValueOnce(withResult);

    await expect(runHandler()).resolves.toEqual(result);
    expect(commandNames()).toEqual(Array(3).fill("GetLogEventsCommand"));
  });

  test("falls back to FilterLogEvents across pages after the tail reads miss", async () => {
    mockSend
      .mockResolvedValueOnce(withoutResult)
      .mockResolvedValueOnce(withoutResult)
      .mockResolvedValueOnce(withoutResult)
      .mockResolvedValueOnce({ events: [], nextToken: "page2" })
      .mockResolvedValueOnce({ events: [{ message: JSON.stringify(result) }] });

    await expect(runHandler()).resolves.toEqual(result);
    expect(commandNames()).toEqual([
      ...Array(3).fill("GetLogEventsCommand"),
      "FilterLogEventsCommand",
      "FilterLogEventsCommand",
    ]);
    expect(mockSend.mock.calls[3][0].input).toMatchObject({
      logGroupName: input.logGroupName,
      logStreamNames: ["bot/bot/abc123"],
      filterPattern: "{ $.orderId = * && $.status = * }",
    });
    expect(mockSend.mock.calls[4][0].input.nextToken).toBe("page2");
  });

  test("throws ResultNotFoundError when no read finds a valid result", async () => {
    mockSend.mockResolvedValue(withoutResult);

    const error = await runHandler().catch((e) => e);
    expect(error).toBeInstanceOf(ResultNotFoundError);
    expect(error).toMatchObject({
      name: "ResultNotFoundError",
      message: expect.stringContaining("abc123"),
    });
    expect(commandNames()).toEqual([
      ...Array(3).fill("GetLogEventsCommand"),
      "FilterLogEventsCommand",
    ]);
  });

  test("does not mask CloudWatch API errors as ResultNotFoundError", async () => {
    mockSend.mockRejectedValueOnce(new Error("ThrottlingException"));

    await expect(runHandler()).rejects.toThrow("ThrottlingException");
  });

  test("skips malformed and progress lines after the final result", async () => {
    mockSend.mockResolvedValueOnce({
      events: [
        { message: JSON.stringify(result) },
        { message: JSON.stringify(progress) },
        { message: '{"orderId":' },
      ],
    });

    await expect(runHandler()).resolves.toEqual(result);
  });

  test.each([
    ["a line missing timestamp", { ...result, timestamp: undefined }],
    ["an unknown status", { ...result, status: "running" }],
    ["a line without item arrays", { orderId: "o-1", status: "success", timestamp: "t" }],
  ])("rejects %s", async (_name, line) => {
    mockSend.mockResolvedValue({ events: [{ message: JSON.stringify(line) }] });

    await expect(runHandler()).rejects.toBeInstanceOf(ResultNotFoundError);
  });

  test("waits 2s between tail reads", async () => {
    mockSend.mockResolvedValueOnce(withoutResult).mockResolvedValueOnce(withResult);

    const promise = handler(input, lambdaContext);
    await jest.advanceTimersByTimeAsync(1999);
    expect(mockSend).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(1);
    await expect(promise).resolves.toEqual(result);
    expect(mockSend).toHaveBeenCalledTimes(2);
  });

  test("falls back to filter, pages through, and finds nothing", async () => {
    mockSend
      .mockResolvedValueOnce(withoutResult)
      .mockResolvedValueOnce(withoutResult)
      .mockResolvedValueOnce(withoutResult)
      .mockResolvedValueOnce({ events: [], nextToken: "p2" })
      .mockResolvedValueOnce({ events: [{ message: JSON.stringify(progress) }] });

    await expect(runHandler()).rejects.toBeInstanceOf(ResultNotFoundError);
    expect(commandNames().filter((n) => n === "FilterLogEventsCommand")).toHaveLength(2);
  });

  test("caps filter pagination by page count", async () => {
    mockSend.mockImplementation(async (command) =>
      command.constructor.name === "FilterLogEventsCommand"
        ? { events: [], nextToken: "more" }
        : withoutResult,
    );

    await expect(runHandler()).rejects.toBeInstanceOf(ResultNotFoundError);
    expect(commandNames().filter((n) => n === "FilterLogEventsCommand")).toHaveLength(20);
  });

  test("stops paging and skips sleeps when the Lambda time budget is nearly spent", async () => {
    remainingMs = 5000;
    mockSend.mockImplementation(async (command) =>
      command.constructor.name === "FilterLogEventsCommand"
        ? { events: [], nextToken: "more" }
        : withoutResult,
    );

    await expect(runHandler()).rejects.toBeInstanceOf(ResultNotFoundError);
    expect(commandNames()).toEqual(["GetLogEventsCommand", "FilterLogEventsCommand"]);
  });

  test("logs which path produced the result without payload contents", async () => {
    mockSend.mockResolvedValueOnce(withoutResult).mockResolvedValueOnce(withResult);
    await runHandler();
    expect(loggedPaths()).toEqual(["tail"]);
    expect(JSON.parse(logSpy.mock.calls[0][0])).toMatchObject({ attempt: 2 });

    logSpy.mockClear();
    mockSend.mockReset();
    mockSend.mockResolvedValue(withoutResult);
    await runHandler().catch(() => undefined);
    expect(loggedPaths()).toEqual(["not_found"]);

    const all = logSpy.mock.calls.map(([line]) => line).join("");
    expect(all).not.toContain("Secret Item");
    expect(all).not.toContain("o-1");
  });

  test("logs the filter fallback path", async () => {
    mockSend
      .mockResolvedValueOnce(withoutResult)
      .mockResolvedValueOnce(withoutResult)
      .mockResolvedValueOnce(withoutResult)
      .mockResolvedValueOnce(withResult);
    await runHandler();
    expect(loggedPaths()).toEqual(["filter_fallback"]);
  });
});
