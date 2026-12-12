const DEFAULT_TIMEOUT_MS = 4000;
const DEFAULT_LIMIT = 10;
const MAX_LIMIT = 25;

const getConfig = () => ({
  baseUrl: (process.env.RESTAURANT_SERVICE_URL || "http://localhost:5003").replace(/\/+$/, ""),
  internalApiKey: process.env.INTERNAL_API_KEY || "",
  timeoutMs: Number.parseInt(process.env.AI_TOOL_TIMEOUT_MS || "", 10) || DEFAULT_TIMEOUT_MS,
});

const toRestaurantSummary = (restaurant) => ({
  restaurantId: restaurant.restaurant_id,
  name: restaurant.restaurant_name,
  isOpen: Boolean(restaurant.is_open),
  city: restaurant.restaurant_city || null,
  district: restaurant.restaurant_district || null,
  province: restaurant.restaurant_province || null,
  address: restaurant.restaurant_address || null,
});

const fetchJson = async (urlPath) => {
  const { baseUrl, internalApiKey, timeoutMs } = getConfig();
  if (!internalApiKey) {
    return {
      ok: false,
      status: 500,
      error: "Restaurant lookup is not configured (missing INTERNAL_API_KEY).",
    };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const response = await fetch(`${baseUrl}${urlPath}`, {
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
        error: data?.message || data?.error || `Request failed with status ${response.status}`,
      };
    }

    return { ok: true, status: response.status, data };
  } catch (error) {
    const message =
      error?.name === "AbortError"
        ? "Restaurant service request timed out."
        : "Unable to reach restaurant service.";
    return { ok: false, status: 503, error: message };
  } finally {
    clearTimeout(timer);
  }
};

export const searchRestaurants = async ({
  query,
  province,
  city,
  district,
  isOpen,
  limit,
} = {}) => {
  const params = new URLSearchParams();
  if (typeof query === "string" && query.trim()) params.set("q", query.trim());
  if (typeof province === "string" && province.trim()) params.set("province", province.trim());
  if (typeof city === "string" && city.trim()) params.set("city", city.trim());
  if (typeof district === "string" && district.trim()) params.set("district", district.trim());
  if (typeof isOpen === "boolean") params.set("isOpen", String(isOpen));

  const parsedLimit = Number.parseInt(limit, 10);
  const boundedLimit =
    Number.isInteger(parsedLimit) && parsedLimit > 0
      ? Math.min(parsedLimit, MAX_LIMIT)
      : DEFAULT_LIMIT;
  params.set("limit", String(boundedLimit));

  const result = await fetchJson(`/restaurants?${params.toString()}`);
  if (!result.ok) {
    return { error: result.error, restaurants: [] };
  }

  const rows = Array.isArray(result.data?.restaurants) ? result.data.restaurants : [];
  const restaurants = rows.slice(0, boundedLimit).map(toRestaurantSummary);
  return {
    count: restaurants.length,
    restaurants,
  };
};

export const getRestaurantById = async ({ restaurantId } = {}) => {
  const id = Number.parseInt(restaurantId, 10);
  if (!Number.isInteger(id) || id <= 0) {
    return { error: "restaurantId must be a positive integer." };
  }

  const result = await fetchJson(`/restaurant/${id}`);
  if (!result.ok) {
    return { error: result.error };
  }

  if (!result.data?.restaurant) {
    return { error: "Restaurant not found." };
  }

  return {
    restaurant: toRestaurantSummary(result.data.restaurant),
  };
};
