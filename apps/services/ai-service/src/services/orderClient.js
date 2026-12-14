const DEFAULT_TIMEOUT_MS = 4000;
const DEFAULT_LIMIT = 10;
const MAX_LIMIT = 25;
const DEFAULT_TIMEZONE = "Asia/Jakarta";

const inFlightRequests = new Map();

const getConfig = () => ({
  baseUrl: (process.env.ORDER_SERVICE_URL || "http://localhost:5004").replace(
    /\/+$/,
    ""
  ),
  internalApiKey: process.env.INTERNAL_API_KEY || "",
  timeoutMs:
    Number.parseInt(process.env.AI_TOOL_TIMEOUT_MS || "", 10) ||
    DEFAULT_TIMEOUT_MS,
  timeZone: process.env.AI_DEFAULT_TIMEZONE || DEFAULT_TIMEZONE,
});

const getLocalDateParts = (date, timeZone) => {
  const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  });

  const parts = {};
  for (const part of formatter.formatToParts(date)) {
    if (part.type !== "literal") {
      parts[part.type] = Number.parseInt(part.value, 10);
    }
  }

  // Some engines emit hour 24 at midnight; normalize to 0.
  const hour = parts.hour === 24 ? 0 : parts.hour;
  return {
    year: parts.year,
    month: parts.month,
    day: parts.day,
    hour,
    minute: parts.minute,
    second: parts.second,
  };
};

/**
 * Convert a wall-clock midnight (YYYY-MM-DD 00:00:00) in `timeZone` to a UTC ISO string.
 */
const zonedMidnightToUtcIso = (year, month, day, timeZone) => {
  const targetUtcMs = Date.UTC(year, month - 1, day, 0, 0, 0);
  let guess = new Date(targetUtcMs);

  for (let i = 0; i < 2; i += 1) {
    const local = getLocalDateParts(guess, timeZone);
    const localAsUtcMs = Date.UTC(
      local.year,
      local.month - 1,
      local.day,
      local.hour,
      local.minute,
      local.second
    );
    const diffMs = targetUtcMs - localAsUtcMs;
    if (diffMs === 0) break;
    guess = new Date(guess.getTime() + diffMs);
  }

  return guess.toISOString();
};

const addCalendarDays = (year, month, day, deltaDays) => {
  const d = new Date(Date.UTC(year, month - 1, day + deltaDays));
  return {
    year: d.getUTCFullYear(),
    month: d.getUTCMonth() + 1,
    day: d.getUTCDate(),
  };
};

const parseYyyyMmDd = (raw) => {
  const match =
    typeof raw === "string" && raw.trim().match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) return null;
  const year = Number.parseInt(match[1], 10);
  const month = Number.parseInt(match[2], 10);
  const day = Number.parseInt(match[3], 10);
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  const check = new Date(Date.UTC(year, month - 1, day));
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() + 1 !== month ||
    check.getUTCDate() !== day
  ) {
    return null;
  }
  return { year, month, day };
};

const formatYyyyMmDd = ({ year, month, day }) =>
  `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;

/**
 * Resolve a seller's requested period/month/date range into UTC ISO [startDate, endDate) bounds.
 */
export const resolvePeriodBounds = ({
  period,
  month,
  startDate,
  endDate,
  timeZone = getConfig().timeZone,
  now = new Date(),
} = {}) => {
  const effectiveTz = (() => {
    try {
      Intl.DateTimeFormat("en-US", { timeZone }).format(now);
      return timeZone;
    } catch {
      return DEFAULT_TIMEZONE;
    }
  })();

  if (typeof month === "string" && month.trim()) {
    const match = month.trim().match(/^(\d{4})-(\d{2})$/);
    if (!match) {
      return { error: "month must be in YYYY-MM format (e.g. 2026-12)." };
    }
    const year = Number.parseInt(match[1], 10);
    const m = Number.parseInt(match[2], 10);
    if (m < 1 || m > 12) {
      return { error: "month must be between 01 and 12." };
    }
    const nextMonthYear = m === 12 ? year + 1 : year;
    const nextMonth = m === 12 ? 1 : m + 1;
    return {
      timeZone: effectiveTz,
      periodLabel: `${year}-${String(m).padStart(2, "0")}`,
      startDate: zonedMidnightToUtcIso(year, m, 1, effectiveTz),
      endDate: zonedMidnightToUtcIso(nextMonthYear, nextMonth, 1, effectiveTz),
    };
  }

  if (startDate || endDate) {
    const parsedStart = startDate ? parseYyyyMmDd(startDate) : null;
    const parsedEnd = endDate ? parseYyyyMmDd(endDate) : parsedStart;
    if (startDate && !parsedStart) {
      return { error: "startDate must be in YYYY-MM-DD format." };
    }
    if (endDate && !parsedEnd) {
      return { error: "endDate must be in YYYY-MM-DD format." };
    }
    const startBounds = parsedStart || parsedEnd;
    const endPlusOne = addCalendarDays(
      parsedEnd.year,
      parsedEnd.month,
      parsedEnd.day,
      1
    );
    const startIso = zonedMidnightToUtcIso(
      startBounds.year,
      startBounds.month,
      startBounds.day,
      effectiveTz
    );
    const endIso = zonedMidnightToUtcIso(
      endPlusOne.year,
      endPlusOne.month,
      endPlusOne.day,
      effectiveTz
    );
    if (startIso >= endIso) {
      return { error: "startDate must be on or before endDate." };
    }
    return {
      timeZone: effectiveTz,
      periodLabel:
        formatYyyyMmDd(startBounds) === formatYyyyMmDd(parsedEnd)
          ? formatYyyyMmDd(startBounds)
          : `${formatYyyyMmDd(startBounds)} to ${formatYyyyMmDd(parsedEnd)}`,
      startDate: startIso,
      endDate: endIso,
    };
  }

  const today = getLocalDateParts(now, effectiveTz);
  const normalizedPeriod =
    typeof period === "string" ? period.trim().toLowerCase() : "";

  if (!normalizedPeriod || normalizedPeriod === "all_time") {
    return {
      timeZone: effectiveTz,
      periodLabel: "all_time",
      startDate: null,
      endDate: null,
    };
  }

  if (normalizedPeriod === "today") {
    const tomorrow = addCalendarDays(today.year, today.month, today.day, 1);
    return {
      timeZone: effectiveTz,
      periodLabel: `today (${formatYyyyMmDd(today)})`,
      startDate: zonedMidnightToUtcIso(
        today.year,
        today.month,
        today.day,
        effectiveTz
      ),
      endDate: zonedMidnightToUtcIso(
        tomorrow.year,
        tomorrow.month,
        tomorrow.day,
        effectiveTz
      ),
    };
  }

  if (normalizedPeriod === "yesterday") {
    const yesterday = addCalendarDays(today.year, today.month, today.day, -1);
    return {
      timeZone: effectiveTz,
      periodLabel: `yesterday (${formatYyyyMmDd(yesterday)})`,
      startDate: zonedMidnightToUtcIso(
        yesterday.year,
        yesterday.month,
        yesterday.day,
        effectiveTz
      ),
      endDate: zonedMidnightToUtcIso(
        today.year,
        today.month,
        today.day,
        effectiveTz
      ),
    };
  }

  if (normalizedPeriod === "this_week") {
    // Monday-based week
    const weekday = new Date(
      Date.UTC(today.year, today.month - 1, today.day)
    ).getUTCDay();
    const daysSinceMonday = (weekday + 6) % 7;
    const monday = addCalendarDays(
      today.year,
      today.month,
      today.day,
      -daysSinceMonday
    );
    const tomorrow = addCalendarDays(today.year, today.month, today.day, 1);
    return {
      timeZone: effectiveTz,
      periodLabel: `this_week (${formatYyyyMmDd(monday)} to ${formatYyyyMmDd(today)})`,
      startDate: zonedMidnightToUtcIso(
        monday.year,
        monday.month,
        monday.day,
        effectiveTz
      ),
      endDate: zonedMidnightToUtcIso(
        tomorrow.year,
        tomorrow.month,
        tomorrow.day,
        effectiveTz
      ),
    };
  }

  if (normalizedPeriod === "this_month") {
    const nextMonthYear = today.month === 12 ? today.year + 1 : today.year;
    const nextMonth = today.month === 12 ? 1 : today.month + 1;
    return {
      timeZone: effectiveTz,
      periodLabel: `${today.year}-${String(today.month).padStart(2, "0")}`,
      startDate: zonedMidnightToUtcIso(today.year, today.month, 1, effectiveTz),
      endDate: zonedMidnightToUtcIso(nextMonthYear, nextMonth, 1, effectiveTz),
    };
  }

  if (normalizedPeriod === "last_month") {
    const lastMonthYear = today.month === 1 ? today.year - 1 : today.year;
    const lastMonth = today.month === 1 ? 12 : today.month - 1;
    return {
      timeZone: effectiveTz,
      periodLabel: `${lastMonthYear}-${String(lastMonth).padStart(2, "0")}`,
      startDate: zonedMidnightToUtcIso(lastMonthYear, lastMonth, 1, effectiveTz),
      endDate: zonedMidnightToUtcIso(today.year, today.month, 1, effectiveTz),
    };
  }

  return { error: `Unsupported period: ${period}` };
};

const fetchOrderJson = async (urlPath) => {
  const { baseUrl, internalApiKey, timeoutMs } = getConfig();
  if (!internalApiKey) {
    return {
      ok: false,
      status: 500,
      error: "Order lookup is not configured (missing INTERNAL_API_KEY).",
    };
  }

  const fullUrl = `${baseUrl}${urlPath}`;
  const existingInFlight = inFlightRequests.get(fullUrl);
  if (existingInFlight) {
    return existingInFlight;
  }

  const requestPromise = (async () => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    try {
      const response = await fetch(fullUrl, {
        method: "GET",
        headers: {
          Authorization: `Bearer ${internalApiKey}`,
          "Content-Type": "application/json",
        },
        signal: controller.signal,
      });

      const data = await response.json().catch(() => null);
      if (!response.ok) {
        return {
          ok: false,
          status: response.status,
          error:
            data?.message ||
            data?.error ||
            `Request failed with status ${response.status}`,
        };
      }

      return { ok: true, status: response.status, data };
    } catch (error) {
      const message =
        error?.name === "AbortError"
          ? "Order service request timed out."
          : "Unable to reach order service.";
      return { ok: false, status: 503, error: message };
    } finally {
      clearTimeout(timer);
      inFlightRequests.delete(fullUrl);
    }
  })();

  inFlightRequests.set(fullUrl, requestPromise);
  return requestPromise;
};

const resolveSellerId = (sellerId) => {
  const id = Number.parseInt(sellerId, 10);
  return Number.isInteger(id) && id > 0 ? id : null;
};

export const getSellerOrderStats = async ({
  sellerId,
  period,
  month,
  startDate,
  endDate,
  dateField,
} = {}) => {
  const validSellerId = resolveSellerId(sellerId);
  if (!validSellerId) {
    return { error: "Verified sellerId is required." };
  }

  const bounds = resolvePeriodBounds({ period, month, startDate, endDate });
  if (bounds.error) {
    return { error: bounds.error };
  }

  const params = new URLSearchParams();
  if (bounds.startDate) params.set("startDate", bounds.startDate);
  if (bounds.endDate) params.set("endDate", bounds.endDate);
  if (dateField === "updated_at") params.set("dateField", "updated_at");

  const query = params.toString();
  const path = `/internal/seller/${validSellerId}/order-stats${query ? `?${query}` : ""}`;
  const result = await fetchOrderJson(path);

  if (!result.ok) {
    return { error: result.error };
  }

  const stats = result.data?.stats || {};
  return {
    period: bounds.periodLabel,
    timeZone: bounds.timeZone,
    dateField: dateField === "updated_at" ? "updated_at" : "created_at",
    totalOrders: stats.totalOrders ?? 0,
    activeOrders: stats.activeOrders ?? 0,
    paidOrders: stats.paidOrders ?? 0,
    totalItemsSold: stats.totalItemsSold ?? 0,
    netRevenue: stats.netRevenue ?? 0,
    statusBreakdown: stats.statusBreakdown || {
      waiting: 0,
      pending: 0,
      preparing: 0,
      delivering: 0,
      completed: 0,
      cancelled: 0,
    },
    liveQueue: stats.liveQueue || {
      waiting: 0,
      pending: 0,
      preparing: 0,
      delivering: 0,
      activeTotal: 0,
    },
  };
};

export const listSellerOrders = async ({
  sellerId,
  status,
  period,
  month,
  startDate,
  endDate,
  dateField,
  limit,
} = {}) => {
  const validSellerId = resolveSellerId(sellerId);
  if (!validSellerId) {
    return { error: "Verified sellerId is required." };
  }

  const bounds = resolvePeriodBounds({ period, month, startDate, endDate });
  if (bounds.error) {
    return { error: bounds.error };
  }

  const parsedLimit = Number.parseInt(limit, 10);
  const boundedLimit =
    Number.isInteger(parsedLimit) && parsedLimit > 0
      ? Math.min(parsedLimit, MAX_LIMIT)
      : DEFAULT_LIMIT;

  const params = new URLSearchParams();
  if (typeof status === "string" && status.trim()) {
    params.set("status", status.trim());
  }
  if (bounds.startDate) params.set("startDate", bounds.startDate);
  if (bounds.endDate) params.set("endDate", bounds.endDate);
  if (dateField === "updated_at") params.set("dateField", "updated_at");
  params.set("limit", String(boundedLimit));

  const result = await fetchOrderJson(
    `/internal/seller/${validSellerId}/orders?${params.toString()}`
  );

  if (!result.ok) {
    return { error: result.error, orders: [] };
  }

  const orders = Array.isArray(result.data?.orders) ? result.data.orders : [];
  return {
    period: bounds.periodLabel,
    timeZone: bounds.timeZone,
    count: orders.length,
    orders: orders.slice(0, boundedLimit).map((order) => ({
      orderId: order.orderId ?? order.order_id,
      status: order.status,
      orderType: order.orderType ?? order.order_type,
      itemQuantity: Number(order.itemQuantity ?? order.item_quantity ?? 0),
      netAmount: Number(order.netAmount ?? order.net_amount ?? 0),
      createdAt: order.createdAt ?? order.created_at,
      updatedAt: order.updatedAt ?? order.updated_at,
      items: Array.isArray(order.items)
        ? order.items.map((item) => ({
            name: item.menu_name || item.name || "Unknown item",
            quantity: Number(item.item_quantity ?? item.quantity ?? 1),
            price: Number(item.menu_price ?? item.price ?? 0),
          }))
        : [],
    })),
  };
};

export const getCurrentLocalDateContext = (now = new Date()) => {
  const { timeZone } = getConfig();
  const effectiveTz = (() => {
    try {
      Intl.DateTimeFormat("en-US", { timeZone }).format(now);
      return timeZone;
    } catch {
      return DEFAULT_TIMEZONE;
    }
  })();

  const parts = getLocalDateParts(now, effectiveTz);
  const dateStr = formatYyyyMmDd(parts);
  const timeStr = `${String(parts.hour).padStart(2, "0")}:${String(parts.minute).padStart(2, "0")}`;
  return { dateStr, timeStr, timeZone: effectiveTz };
};
