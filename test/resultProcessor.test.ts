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

const result = { orderId: "o-1", status: "success", timestamp: "2026-11-20T19:30:37Z" };
const withResult = { events: [{ message: "starting" }, { message: JSON.stringify(result) }] };
const withoutResult = { events: [{ message: "still running" }] };

const commandNames = () => mockSend.mock.calls.map(([command]) => command.constructor.name);

// Runs the handler to completion, advancing the retry sleeps between tail reads.
const runHandler = async () => {
  const promise = handler(input);
  const settled = promise.then(
    (value) => ({ value }),
    (error) => ({ error }),
  );
  await jest.runAllTimersAsync();
  const outcome = await settled;
  if ("error" in outcome) throw outcome.error;
  return outcome.value;
};

describe("resultProcessor handler", () => {
  beforeEach(() => {
    jest.useFakeTimers();
    mockSend.mockReset();
  });

  afterEach(() => {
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

  test("skips a malformed last line and returns the latest valid result", async () => {
    mockSend.mockResolvedValueOnce({
      events: [{ message: JSON.stringify(result) }, { message: '{"orderId":' }],
    });

    await expect(runHandler()).resolves.toEqual(result);
  });
});
