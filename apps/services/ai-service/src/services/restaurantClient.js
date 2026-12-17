const DEFAULT_TIMEOUT_MS = 4000;
const DEFAULT_LIMIT = 10;
const MAX_LIMIT = 25;
const DEFAULT_CACHE_TTL_MS = 30000;
const DEFAULT_CACHE_MAX_ENTRIES = 100;

const responseCache = new Map();
const inFlightRequests = new Map();

const parseNonNegativeInt = (raw, fallback) => {
  if (raw === undefined || raw === null || raw === "") {
    return fallback;
  }
  const parsed = Number.parseInt(String(raw), 10);
  return Number.isInteger(parsed) && parsed >= 0 ? parsed : fallback;
};

const getConfig = () => ({
  baseUrl: (process.env.RESTAURANT_SERVICE_URL || "http://localhost:5003").replace(/\/+$/, ""),
  internalApiKey: process.env.INTERNAL_API_KEY || "",
  timeoutMs: Number.parseInt(process.env.AI_TOOL_TIMEOUT_MS || "", 10) || DEFAULT_TIMEOUT_MS,
  cacheTtlMs: parseNonNegativeInt(process.env.AI_CACHE_TTL_MS, DEFAULT_CACHE_TTL_MS),
  cacheMaxEntries: parseNonNegativeInt(
    process.env.AI_CACHE_MAX_ENTRIES,
    DEFAULT_CACHE_MAX_ENTRIES
  ),
});

export const clearRestaurantCache = () => {
  responseCache.clear();
  inFlightRequests.clear();
};

const getCachedEntry = (key) => {
  const entry = responseCache.get(key);
  if (!entry) {
    return null;
  }
  if (Date.now() >= entry.expiresAt) {
    responseCache.delete(key);
    return null;
  }
  // Touch key to keep recently used entries warm on bounded eviction.
  responseCache.delete(key);
  responseCache.set(key, entry);
  return entry.value;
};

const setCachedEntry = (key, value, ttlMs, maxEntries) => {
  if (ttlMs <= 0 || maxEntries <= 0) {
    return;
  }
  if (responseCache.has(key)) {
    responseCache.delete(key);
  } else if (responseCache.size >= maxEntries) {
    const oldestKey = responseCache.keys().next().value;
    if (oldestKey !== undefined) {
      responseCache.delete(oldestKey);
    }
  }
  responseCache.set(key, {
    value,
    expiresAt: Date.now() + ttlMs,
  });
};

const toRestaurantSummary = (restaurant) => ({
  restaurantId: restaurant.restaurant_id,
  name: restaurant.restaurant_name,
  isOpen: Boolean(restaurant.is_open),
  city: restaurant.restaurant_city || null,
  district: restaurant.restaurant_district || null,
  province: restaurant.restaurant_province || null,
  address: restaurant.restaurant_address || null,
});

const toMenuSummary = (item) => ({
  menuId: item.menu_id,
  name: item.menu_name,
  description: item.menu_description || null,
  category: item.menu_category || null,
  price: Number(item.menu_price),
  isAvailable: Boolean(item.is_available),
  restaurantId: item.restaurant_id,
  restaurantName: item.restaurant_name || null,
  restaurantIsOpen:
    item.is_open !== undefined ? Boolean(item.is_open) : undefined,
  restaurantCity: item.restaurant_city || undefined,
});

const fetchJson = async (urlPath, { bypassCache = false } = {}) => {
  const { baseUrl, internalApiKey, timeoutMs, cacheTtlMs, cacheMaxEntries } = getConfig();
  if (!internalApiKey) {
    return {
      ok: false,
      status: 500,
      error: "Restaurant lookup is not configured (missing INTERNAL_API_KEY).",
    };
  }

  const fullUrl = `${baseUrl}${urlPath}`;
  if (!bypassCache && cacheTtlMs > 0) {
    const cached = getCachedEntry(fullUrl);
    if (cached) {
      return cached;
    }
  }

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
          error: data?.message || data?.error || `Request failed with status ${response.status}`,
        };
      }

      const result = { ok: true, status: response.status, data };
      if (!bypassCache) {
        setCachedEntry(fullUrl, result, cacheTtlMs, cacheMaxEntries);
      }
      return result;
    } catch (error) {
      const message =
        error?.name === "AbortError"
          ? "Restaurant service request timed out."
          : "Unable to reach restaurant service.";
      return { ok: false, status: 503, error: message };
    } finally {
      clearTimeout(timer);
      inFlightRequests.delete(fullUrl);
    }
  })();

  inFlightRequests.set(fullUrl, requestPromise);
  return requestPromise;
};

const resolveLimit = (limit) => {
  const parsedLimit = Number.parseInt(limit, 10);
  return Number.isInteger(parsedLimit) && parsedLimit > 0
    ? Math.min(parsedLimit, MAX_LIMIT)
    : DEFAULT_LIMIT;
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

  const boundedLimit = resolveLimit(limit);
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

export const searchMenuItems = async ({
  query,
  category,
  maxPrice,
  city,
  province,
  restaurantId,
  onlyAvailable = true,
  onlyOpenRestaurants = true,
  limit,
} = {}) => {
  const params = new URLSearchParams();
  if (typeof query === "string" && query.trim()) params.set("q", query.trim());
  if (typeof category === "string" && category.trim()) params.set("category", category.trim());
  if (typeof city === "string" && city.trim()) params.set("city", city.trim());
  if (typeof province === "string" && province.trim()) params.set("province", province.trim());

  if (maxPrice !== undefined && maxPrice !== null) {
    const parsedPrice = Number(maxPrice);
    if (Number.isFinite(parsedPrice) && parsedPrice > 0) {
      params.set("maxPrice", String(parsedPrice));
    }
  }

  if (restaurantId !== undefined && restaurantId !== null) {
    const parsedId = Number.parseInt(restaurantId, 10);
    if (Number.isInteger(parsedId) && parsedId > 0) {
      params.set("restaurantId", String(parsedId));
    }
  }

  if (typeof onlyAvailable === "boolean") {
    params.set("onlyAvailable", String(onlyAvailable));
  }
  if (typeof onlyOpenRestaurants === "boolean") {
    params.set("onlyOpenRestaurants", String(onlyOpenRestaurants));
  }

  const boundedLimit = resolveLimit(limit);
  params.set("limit", String(boundedLimit));

  const result = await fetchJson(`/menus/search?${params.toString()}`);
  if (!result.ok) {
    return { error: result.error, items: [] };
  }

  const rows = Array.isArray(result.data?.menus) ? result.data.menus : [];
  const items = rows.slice(0, boundedLimit).map(toMenuSummary);
  return {
    count: items.length,
    items,
  };
};

export const getRestaurantMenu = async ({
  restaurantId,
  availableOnly = true,
} = {}) => {
  const id = Number.parseInt(restaurantId, 10);
  if (!Number.isInteger(id) || id <= 0) {
    return { error: "restaurantId must be a positive integer." };
  }

  const [restaurantResult, menuResult] = await Promise.all([
    fetchJson(`/restaurant/${id}`),
    fetchJson(`/menu/${id}`),
  ]);

  if (!restaurantResult.ok) {
    return { error: restaurantResult.error };
  }
  if (!restaurantResult.data?.restaurant) {
    return { error: "Restaurant not found." };
  }
  if (!menuResult.ok) {
    return { error: menuResult.error };
  }

  const rawMenus = Array.isArray(menuResult.data?.menus) ? menuResult.data.menus : [];
  const filteredMenus =
    availableOnly === false
      ? rawMenus
      : rawMenus.filter((item) => Boolean(item.is_available));

  const items = filteredMenus.slice(0, MAX_LIMIT).map((item) => ({
    menuId: item.menu_id,
    name: item.menu_name,
    description: item.menu_description || null,
    category: item.menu_category || null,
    price: Number(item.menu_price),
    isAvailable: Boolean(item.is_available),
  }));

  return {
    restaurant: toRestaurantSummary(restaurantResult.data.restaurant),
    count: items.length,
    items,
  };
};

const fetchSellerRestaurantAndMenus = async (ownerId) => {
  const id = Number.parseInt(ownerId, 10);
  if (!Number.isInteger(id) || id <= 0) {
    return { error: "Verified sellerId is required." };
  }

  const restaurantResult = await fetchJson(`/restaurant-owner/${id}`, {
    bypassCache: true,
  });
  if (!restaurantResult.ok) {
    if (restaurantResult.status === 404) {
      return {
        error:
          "No restaurant found for this seller account. Set up your restaurant at /manage-restaurant.",
      };
    }
    return { error: restaurantResult.error };
  }

  const restaurant = restaurantResult.data?.restaurant;
  if (!restaurant?.restaurant_id) {
    return { error: "Restaurant not found for this seller." };
  }

  const menuResult = await fetchJson(`/menu/${restaurant.restaurant_id}`, {
    bypassCache: true,
  });
  if (!menuResult.ok) {
    return { error: menuResult.error };
  }

  const rawMenus = Array.isArray(menuResult.data?.menus)
    ? menuResult.data.menus
    : [];

  return {
    restaurant: toRestaurantSummary(restaurant),
    menus: rawMenus.map((item) => ({
      menuId: item.menu_id,
      name: item.menu_name,
      description: item.menu_description || null,
      category: item.menu_category || "Uncategorized",
      price: Number(item.menu_price),
      isAvailable: Boolean(item.is_available),
    })),
  };
};

export const getSellerMenuStats = async ({ ownerId } = {}) => {
  const loaded = await fetchSellerRestaurantAndMenus(ownerId);
  if (loaded.error) {
    return { error: loaded.error };
  }

  const { restaurant, menus } = loaded;
  const availableCount = menus.filter((m) => m.isAvailable).length;
  const unavailableItems = menus.filter((m) => !m.isAvailable);

  const categoryMap = new Map();
  for (const item of menus) {
    const key = item.category || "Uncategorized";
    const entry = categoryMap.get(key) || {
      category: key,
      total: 0,
      available: 0,
      unavailable: 0,
    };
    entry.total += 1;
    if (item.isAvailable) {
      entry.available += 1;
    } else {
      entry.unavailable += 1;
    }
    categoryMap.set(key, entry);
  }

  const prices = menus
    .map((m) => m.price)
    .filter((p) => Number.isFinite(p) && p >= 0);

  const priceSummary = prices.length
    ? {
        minPrice: Math.min(...prices),
        maxPrice: Math.max(...prices),
        averagePrice: Math.round(
          prices.reduce((sum, p) => sum + p, 0) / prices.length
        ),
      }
    : null;

  return {
    restaurant,
    totalMenus: menus.length,
    availableCount,
    unavailableCount: unavailableItems.length,
    categoryBreakdown: [...categoryMap.values()],
    priceSummary,
    unavailableItems: unavailableItems.slice(0, 10).map((m) => ({
      menuId: m.menuId,
      name: m.name,
      category: m.category,
      price: m.price,
    })),
  };
};

export const searchSellerMenus = async ({
  ownerId,
  query,
  category,
  available,
  minPrice,
  maxPrice,
  limit,
} = {}) => {
  const loaded = await fetchSellerRestaurantAndMenus(ownerId);
  if (loaded.error) {
    return { error: loaded.error, items: [] };
  }

  const { restaurant, menus } = loaded;
  const normalizedQuery =
    typeof query === "string" && query.trim() ? query.trim().toLowerCase() : "";
  const normalizedCategory =
    typeof category === "string" && category.trim()
      ? category.trim().toLowerCase()
      : "";
  const parsedMin =
    minPrice !== undefined && minPrice !== null && Number.isFinite(Number(minPrice))
      ? Number(minPrice)
      : null;
  const parsedMax =
    maxPrice !== undefined && maxPrice !== null && Number.isFinite(Number(maxPrice))
      ? Number(maxPrice)
      : null;

  const filtered = menus.filter((item) => {
    if (normalizedQuery) {
      const haystack = `${item.name || ""} ${item.description || ""}`.toLowerCase();
      if (!haystack.includes(normalizedQuery)) return false;
    }
    if (normalizedCategory) {
      if (!(item.category || "").toLowerCase().includes(normalizedCategory)) {
        return false;
      }
    }
    if (typeof available === "boolean" && item.isAvailable !== available) {
      return false;
    }
    if (parsedMin !== null && item.price < parsedMin) {
      return false;
    }
    if (parsedMax !== null && item.price > parsedMax) {
      return false;
    }
    return true;
  });

  const parsedLimit = Number.parseInt(limit, 10);
  const boundedLimit =
    Number.isInteger(parsedLimit) && parsedLimit > 0
      ? Math.min(parsedLimit, 50)
      : 15;

  const items = filtered.slice(0, boundedLimit);
  return {
    restaurant,
    totalMatched: filtered.length,
    count: items.length,
    items,
  };
};
