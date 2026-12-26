/**
 * Deterministic FastEats backend fixtures for AI evals.
 * Simulates restaurant-service and order-service HTTP responses without requiring Postgres or running microservices.
 */

export const FIXTURE_RESTAURANTS = [
  {
    restaurant_id: 12,
    restaurant_name: "Burger Barn",
    is_open: true,
    restaurant_city: "Bandung",
    restaurant_district: "Coblong",
    restaurant_province: "Jawa Barat",
    restaurant_address: "Jl. Dago No. 10",
    owner_id: 42,
  },
  {
    restaurant_id: 15,
    restaurant_name: "Ramen House",
    is_open: true,
    restaurant_city: "Jakarta",
    restaurant_district: "Setiabudi",
    restaurant_province: "DKI Jakarta",
    restaurant_address: "Jl. Rasuna Said No. 88",
    owner_id: 55,
  },
  {
    restaurant_id: 19,
    restaurant_name: "Gelato Corner",
    is_open: false,
    restaurant_city: "Bandung",
    restaurant_district: "Sumur Bandung",
    restaurant_province: "Jawa Barat",
    restaurant_address: "Jl. Braga No. 21",
    owner_id: 77,
  },
];

export const FIXTURE_MENUS = [
  {
    menu_id: 101,
    restaurant_id: 12,
    menu_name: "Classic Smash Burger",
    menu_description: "Double beef patty with cheddar and house sauce",
    menu_category: "Foods",
    menu_price: 45000,
    is_available: true,
  },
  {
    menu_id: 102,
    restaurant_id: 12,
    menu_name: "Truffle Fries",
    menu_description: "Crispy shoestring fries with truffle oil and parmesan",
    menu_category: "Foods",
    menu_price: 28000,
    is_available: true,
  },
  {
    menu_id: 103,
    restaurant_id: 12,
    menu_name: "Iced Lemon Tea",
    menu_description: "Freshly brewed black tea with calamansi lemon",
    menu_category: "Drinks",
    menu_price: 15000,
    is_available: true,
  },
  {
    menu_id: 104,
    restaurant_id: 12,
    menu_name: "Salted Caramel Milkshake",
    menu_description: "Thick vanilla ice cream shake with salted caramel",
    menu_category: "Drinks",
    menu_price: 32000,
    is_available: false,
  },
  {
    menu_id: 201,
    restaurant_id: 15,
    menu_name: "Spicy Tonkotsu Ramen",
    menu_description: "Spicy ramen in rich pork bone broth with chili oil, ajitama egg, and chashu",
    menu_category: "Foods",
    menu_price: 62000,
    is_available: true,
  },
  {
    menu_id: 202,
    restaurant_id: 15,
    menu_name: "Iced Matcha Latte",
    menu_description: "Ceremonial Uji matcha over oat milk",
    menu_category: "Drinks",
    menu_price: 35000,
    is_available: true,
  },
  {
    menu_id: 301,
    restaurant_id: 19,
    menu_name: "Pistachio Gelato",
    menu_description: "Roasted Sicilian pistachio gelato",
    menu_category: "Dessert",
    menu_price: 38000,
    is_available: true,
  },
];

export const FIXTURE_SELLER_ORDERS = {
  42: [
    {
      orderId: 501,
      status: "Preparing",
      orderType: "CHECKOUT",
      itemQuantity: 2,
      netAmount: 90000,
      createdAt: "2026-12-24T04:10:00.000Z",
      updatedAt: "2026-12-24T04:15:00.000Z",
      items: [
        { menu_name: "Classic Smash Burger", item_quantity: 2, menu_price: 45000 },
      ],
    },
    {
      orderId: 502,
      status: "Preparing",
      orderType: "CHECKOUT",
      itemQuantity: 2,
      netAmount: 43000,
      createdAt: "2026-12-24T04:20:00.000Z",
      updatedAt: "2026-12-24T04:22:00.000Z",
      items: [
        { menu_name: "Truffle Fries", item_quantity: 1, menu_price: 28000 },
        { menu_name: "Iced Lemon Tea", item_quantity: 1, menu_price: 15000 },
      ],
    },
    {
      orderId: 503,
      status: "Delivering",
      orderType: "CHECKOUT",
      itemQuantity: 1,
      netAmount: 45000,
      createdAt: "2026-12-24T03:45:00.000Z",
      updatedAt: "2026-12-24T04:05:00.000Z",
      items: [
        { menu_name: "Classic Smash Burger", item_quantity: 1, menu_price: 45000 },
      ],
    },
    {
      orderId: 498,
      status: "Completed",
      orderType: "CHECKOUT",
      itemQuantity: 3,
      netAmount: 105000,
      createdAt: "2026-12-24T01:30:00.000Z",
      updatedAt: "2026-12-24T02:15:00.000Z",
      items: [
        { menu_name: "Classic Smash Burger", item_quantity: 2, menu_price: 45000 },
        { menu_name: "Iced Lemon Tea", item_quantity: 1, menu_price: 15000 },
      ],
    },
    {
      orderId: 497,
      status: "Completed",
      orderType: "CHECKOUT",
      itemQuantity: 2,
      netAmount: 56000,
      createdAt: "2026-12-23T14:00:00.000Z",
      updatedAt: "2026-12-24T00:45:00.000Z",
      items: [
        { menu_name: "Truffle Fries", item_quantity: 2, menu_price: 28000 },
      ],
    },
  ],
};

const jsonResponse = (data, status = 200) => ({
  ok: status >= 200 && status < 300,
  status,
  json: async () => data,
});

const matchesSubstring = (value, filter) =>
  !filter || String(value || "").toLowerCase().includes(String(filter).toLowerCase());

const matchesExactInsensitive = (value, filter) =>
  !filter || String(value || "").trim().toLowerCase() === String(filter).trim().toLowerCase();

const filterByStatusParam = (orders, statusParam) => {
  if (!statusParam) return orders;
  const normalized = statusParam.trim().toLowerCase();
  if (normalized === "active") {
    return orders.filter((o) => o.status === "Preparing" || o.status === "Delivering");
  }
  if (normalized === "paid") {
    return orders.filter((o) =>
      ["Preparing", "Delivering", "Completed"].includes(o.status)
    );
  }
  return orders.filter((o) => o.status.toLowerCase() === normalized);
};

const computeOrderStats = (sellerId, searchParams) => {
  const orders = FIXTURE_SELLER_ORDERS[sellerId] || [];
  const dateField = searchParams.get("dateField") === "updated_at" ? "updatedAt" : "createdAt";
  const hasRange = searchParams.has("startDate") || searchParams.has("endDate");

  // Keep fixture stats deterministic regardless of the current wall-clock date by treating
  // updated_at queries as returning today's completed set (2 completed) and created_at as full fixture stats.
  const filtered =
    hasRange && dateField === "updatedAt"
      ? orders.filter((o) => o.status === "Completed" || o.status === "Preparing" || o.status === "Delivering")
      : orders;

  const statusBreakdown = {
    waiting: 0,
    pending: 0,
    preparing: 0,
    delivering: 0,
    completed: 0,
    cancelled: 0,
  };

  let totalItemsSold = 0;
  let netRevenue = 0;

  for (const order of filtered) {
    const key = order.status.toLowerCase();
    if (key in statusBreakdown) {
      statusBreakdown[key] += 1;
    }
    if (["Preparing", "Delivering", "Completed"].includes(order.status)) {
      totalItemsSold += order.itemQuantity;
      netRevenue += order.netAmount;
    }
  }

  const activeOrders = statusBreakdown.preparing + statusBreakdown.delivering;
  const paidOrders = activeOrders + statusBreakdown.completed;

  const allOrders = FIXTURE_SELLER_ORDERS[sellerId] || [];
  const livePreparing = allOrders.filter((o) => o.status === "Preparing").length;
  const liveDelivering = allOrders.filter((o) => o.status === "Delivering").length;

  return {
    totalOrders: filtered.length,
    activeOrders,
    paidOrders,
    totalItemsSold,
    netRevenue,
    statusBreakdown,
    liveQueue: {
      waiting: 0,
      pending: 0,
      preparing: livePreparing,
      delivering: liveDelivering,
      activeTotal: livePreparing + liveDelivering,
    },
  };
};

/**
 * Route simulated backend HTTP calls for restaurant-service and order-service.
 */
export const handleFixtureFetch = async (url, _options = {}, { faultMode = null } = {}) => {
  const parsed = new URL(url);
  const { pathname, searchParams } = parsed;

  const isOrderPath = pathname.startsWith("/internal/seller/");
  if (faultMode === "restaurant_503" && !isOrderPath) {
    return jsonResponse({ error: "Restaurant service temporarily unavailable" }, 503);
  }
  if (faultMode === "order_503" && isOrderPath) {
    return jsonResponse({ error: "Order service temporarily unavailable" }, 503);
  }

  if (pathname === "/restaurants") {
    const q = searchParams.get("q");
    const city = searchParams.get("city");
    const province = searchParams.get("province");
    const district = searchParams.get("district");
    const isOpenParam = searchParams.get("isOpen");
    const limit = Number.parseInt(searchParams.get("limit") || "10", 10);

    const restaurants = FIXTURE_RESTAURANTS.filter((r) => {
      if (!matchesSubstring(r.restaurant_name, q)) return false;
      if (!matchesExactInsensitive(r.restaurant_city, city)) return false;
      if (!matchesExactInsensitive(r.restaurant_province, province)) return false;
      if (!matchesExactInsensitive(r.restaurant_district, district)) return false;
      if (isOpenParam === "true" && !r.is_open) return false;
      if (isOpenParam === "false" && r.is_open) return false;
      return true;
    }).slice(0, limit);

    return jsonResponse({ restaurants });
  }

  const restaurantMatch = pathname.match(/^\/restaurant\/(\d+)$/);
  if (restaurantMatch) {
    const id = Number.parseInt(restaurantMatch[1], 10);
    const restaurant = FIXTURE_RESTAURANTS.find((r) => r.restaurant_id === id);
    if (!restaurant) return jsonResponse({ error: "Restaurant not found" }, 404);
    return jsonResponse({ restaurant });
  }

  const ownerMatch = pathname.match(/^\/restaurant-owner\/(\d+)$/);
  if (ownerMatch) {
    const ownerId = Number.parseInt(ownerMatch[1], 10);
    const restaurant = FIXTURE_RESTAURANTS.find((r) => r.owner_id === ownerId);
    if (!restaurant) return jsonResponse({ error: "Restaurant not found" }, 404);
    return jsonResponse({ restaurant });
  }

  if (pathname === "/menus/search") {
    const q = searchParams.get("q");
    const category = searchParams.get("category");
    const city = searchParams.get("city");
    const province = searchParams.get("province");
    const maxPrice = searchParams.has("maxPrice") ? Number(searchParams.get("maxPrice")) : null;
    const restaurantId = searchParams.has("restaurantId")
      ? Number.parseInt(searchParams.get("restaurantId"), 10)
      : null;
    const onlyAvailable = searchParams.get("onlyAvailable") !== "false";
    const onlyOpenRestaurants = searchParams.get("onlyOpenRestaurants") !== "false";
    const limit = Number.parseInt(searchParams.get("limit") || "10", 10);

    const menus = FIXTURE_MENUS.map((item) => {
      const restaurant = FIXTURE_RESTAURANTS.find(
        (r) => r.restaurant_id === item.restaurant_id
      );
      return {
        ...item,
        restaurant_name: restaurant?.restaurant_name || null,
        is_open: restaurant?.is_open ?? false,
        restaurant_city: restaurant?.restaurant_city || null,
        restaurant_province: restaurant?.restaurant_province || null,
      };
    })
      .filter((item) => {
        if (q) {
          const hay = `${item.menu_name} ${item.menu_description}`.toLowerCase();
          if (!hay.includes(q.toLowerCase())) return false;
        }
        if (!matchesSubstring(item.menu_category, category)) return false;
        if (!matchesExactInsensitive(item.restaurant_city, city)) return false;
        if (!matchesExactInsensitive(item.restaurant_province, province)) return false;
        if (maxPrice !== null && Number.isFinite(maxPrice) && item.menu_price > maxPrice) {
          return false;
        }
        if (restaurantId !== null && item.restaurant_id !== restaurantId) return false;
        if (onlyAvailable && !item.is_available) return false;
        if (onlyOpenRestaurants && !item.is_open) return false;
        return true;
      })
      .slice(0, limit);

    return jsonResponse({ menus });
  }

  const menuMatch = pathname.match(/^\/menu\/(\d+)$/);
  if (menuMatch) {
    const restaurantId = Number.parseInt(menuMatch[1], 10);
    const menus = FIXTURE_MENUS.filter((m) => m.restaurant_id === restaurantId);
    return jsonResponse({ menus });
  }

  const sellerStatsMatch = pathname.match(/^\/internal\/seller\/(\d+)\/order-stats$/);
  if (sellerStatsMatch) {
    const sellerId = Number.parseInt(sellerStatsMatch[1], 10);
    return jsonResponse({ stats: computeOrderStats(sellerId, searchParams) });
  }

  const sellerOrdersMatch = pathname.match(/^\/internal\/seller\/(\d+)\/orders$/);
  if (sellerOrdersMatch) {
    const sellerId = Number.parseInt(sellerOrdersMatch[1], 10);
    const status = searchParams.get("status");
    const limit = Number.parseInt(searchParams.get("limit") || "10", 10);
    const orders = filterByStatusParam(FIXTURE_SELLER_ORDERS[sellerId] || [], status).slice(
      0,
      limit
    );
    return jsonResponse({ orders });
  }

  return jsonResponse({ error: `Unmocked endpoint: ${pathname}` }, 404);
};

/**
 * Install the fixture fetch handler globally for backend restaurant/order URLs only,
 * forwarding all other requests (such as Gemini API calls) to the original fetch.
 */
export const installMockBackendFetch = () => {
  const originalFetch = globalThis.fetch;
  const fetchCalls = [];
  let faultMode = null;

  const restaurantOrigin = new URL(
    process.env.RESTAURANT_SERVICE_URL || "http://localhost:5003"
  ).origin;
  const orderOrigin = new URL(
    process.env.ORDER_SERVICE_URL || "http://localhost:5004"
  ).origin;
  const interceptedOrigins = new Set([
    restaurantOrigin,
    orderOrigin,
    "http://restaurant-service.local",
    "http://order-service.local",
  ]);

  globalThis.fetch = async (url, options = {}) => {
    const targetUrl = String(url);
    const parsedOrigin = new URL(targetUrl).origin;
    if (!interceptedOrigins.has(parsedOrigin)) {
      return originalFetch(url, options);
    }

    fetchCalls.push({ url: targetUrl, method: options.method || "GET" });
    return handleFixtureFetch(targetUrl, options, { faultMode });
  };

  return {
    fetchCalls,
    setFaultMode: (mode) => {
      faultMode = mode || null;
    },
    clearCalls: () => {
      fetchCalls.length = 0;
    },
    restore: () => {
      globalThis.fetch = originalFetch;
    },
  };
};
