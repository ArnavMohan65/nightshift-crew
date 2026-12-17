import { abortableSleep } from "../runner/night-shift.js";

export interface ParsedCronExpression {
  raw: string;
  minutes: Set<number>;
  hours: Set<number>;
  daysOfMonth: Set<number>;
  months: Set<number>;
  daysOfWeek: Set<number>;
}

function parseFieldPart(part: string, min: number, max: number, target: Set<number>): void {
  const [rangePart, stepRaw] = part.split("/");
  const step = stepRaw === undefined ? 1 : Number.parseInt(stepRaw, 10);
  if (!Number.isInteger(step) || step <= 0) {
    throw new Error(`Invalid cron step '${part}'`);
  }

  let start = min;
  let end = max;
  if (rangePart && rangePart !== "*") {
    if (rangePart.includes("-")) {
      const [rawStart, rawEnd] = rangePart.split("-");
      start = Number.parseInt(rawStart ?? "", 10);
      end = Number.parseInt(rawEnd ?? "", 10);
    } else {
      start = Number.parseInt(rangePart, 10);
      end = stepRaw === undefined ? start : max;
    }
  }

  if (!Number.isInteger(start) || !Number.isInteger(end) || start < min || end > max || start > end) {
    throw new Error(`Cron value out of bounds (${min}-${max}): '${part}'`);
  }

  for (let value = start; value <= end; value += step) {
    target.add(value);
  }
}

function parseCronField(field: string, min: number, max: number): Set<number> {
  const values = new Set<number>();
  for (const part of field.split(",")) {
    const trimmed = part.trim();
    if (trimmed.length === 0) {
      throw new Error(`Empty cron segment in '${field}'`);
    }
    parseFieldPart(trimmed, min, max, values);
  }
  return values;
}

export function parseCronExpression(expression: string): ParsedCronExpression {
  const parts = expression.trim().split(/\s+/);
  if (parts.length !== 5) {
    throw new Error(
      `Expected 5-field cron expression (min hour dom month dow), got '${expression}'`
    );
  }
  const [minField, hourField, domField, monthField, dowField] = parts as [
    string,
    string,
    string,
    string,
    string
  ];

  return {
    raw: expression.trim(),
    minutes: parseCronField(minField, 0, 59),
    hours: parseCronField(hourField, 0, 23),
    daysOfMonth: parseCronField(domField, 1, 31),
    months: parseCronField(monthField, 1, 12),
    daysOfWeek: parseCronField(dowField, 0, 6)
  };
}

export function matchesCronDate(parsed: ParsedCronExpression, date: Date): boolean {
  return (
    parsed.minutes.has(date.getUTCMinutes()) &&
    parsed.hours.has(date.getUTCHours()) &&
    parsed.daysOfMonth.has(date.getUTCDate()) &&
    parsed.months.has(date.getUTCMonth() + 1) &&
    parsed.daysOfWeek.has(date.getUTCDay())
  );
}

export function getNextCronDate(
  expression: string | ParsedCronExpression,
  fromDate: Date = new Date()
): Date {
  const parsed = typeof expression === "string" ? parseCronExpression(expression) : expression;
  const cursor = new Date(fromDate.getTime());
  cursor.setUTCSeconds(0, 0);
  cursor.setUTCMinutes(cursor.getUTCMinutes() + 1);

  const maxMinutes = 366 * 24 * 60;
  for (let i = 0; i < maxMinutes; i += 1) {
    if (matchesCronDate(parsed, cursor)) {
      return cursor;
    }
    cursor.setUTCMinutes(cursor.getUTCMinutes() + 1);
  }

  throw new Error(`No matching cron timestamp found within 1 year for '${parsed.raw}'`);
}

export interface NightlyScheduleOptions {
  cronExpression: string;
  maxRuns?: number;
  runImmediately?: boolean;
  signal?: AbortSignal;
  nowFn?: () => Date;
  sleepFn?: (ms: number, signal?: AbortSignal) => Promise<void>;
  onScheduledWait?: (nextRunAt: Date, waitMs: number) => void;
  onExecute: (runNumber: number, scheduledFor: Date) => Promise<void>;
}

export async function runNightlySchedule(options: NightlyScheduleOptions): Promise<number> {
  const parsed = parseCronExpression(options.cronExpression);
  const nowFn = options.nowFn ?? (() => new Date());
  const sleep = options.sleepFn ?? abortableSleep;
  const maxRuns = options.maxRuns ?? Number.POSITIVE_INFINITY;

  let executed = 0;

  while (!options.signal?.aborted && executed < maxRuns) {
    const now = nowFn();
    let scheduledFor = now;

    if (!options.runImmediately || executed > 0) {
      scheduledFor = getNextCronDate(parsed, now);
      const waitMs = Math.max(0, scheduledFor.getTime() - now.getTime());
      options.onScheduledWait?.(scheduledFor, waitMs);
      await sleep(waitMs, options.signal);
      if (options.signal?.aborted) {
        break;
      }
    }

    executed += 1;
    await options.onExecute(executed, scheduledFor);
  }

  return executed;
}
