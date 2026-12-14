import { SchemaType } from "@google/generative-ai";
import {
  getRestaurantById,
  getRestaurantMenu,
  getSellerMenuStats,
  searchMenuItems,
  searchRestaurants,
  searchSellerMenus,
} from "../services/restaurantClient.js";
import {
  getSellerOrderStats,
  listSellerOrders,
} from "../services/orderClient.js";

export const RESTAURANT_TOOLS = [
  {
    functionDeclarations: [
      {
        name: "search_restaurants",
        description:
          "Search and list FastEats restaurants by name, location (city, province, district), and open status.",
        parameters: {
          type: SchemaType.OBJECT,
          properties: {
            query: {
              type: SchemaType.STRING,
              description: "Optional partial restaurant name to search for.",
            },
            city: {
              type: SchemaType.STRING,
              description: "Optional city name filter.",
            },
            province: {
              type: SchemaType.STRING,
              description: "Optional province name filter.",
            },
            district: {
              type: SchemaType.STRING,
              description: "Optional district name filter.",
            },
            isOpen: {
              type: SchemaType.BOOLEAN,
              description: "Optional filter for open (true) or closed (false) restaurants.",
            },
            limit: {
              type: SchemaType.INTEGER,
              description: "Maximum number of restaurants to return (default 10, max 25).",
            },
          },
        },
      },
      {
        name: "get_restaurant",
        description: "Get details for a specific restaurant by its numeric restaurantId.",
        parameters: {
          type: SchemaType.OBJECT,
          properties: {
            restaurantId: {
              type: SchemaType.INTEGER,
              description: "The numeric ID of the restaurant.",
            },
          },
          required: ["restaurantId"],
        },
      },
      {
        name: "search_menu_items",
        description:
          "Search dishes and menu items across FastEats restaurants by keyword/craving (e.g. 'burger', 'ramen', 'coffee'), category, maxPrice, or city. Returns matching dishes with their restaurant name, open status, and price.",
        parameters: {
          type: SchemaType.OBJECT,
          properties: {
            query: {
              type: SchemaType.STRING,
              description: "Food keyword or craving (e.g. 'burger', 'spicy chicken', 'iced tea').",
            },
            category: {
              type: SchemaType.STRING,
              description: "Optional menu category filter (e.g. 'Foods', 'Drinks', 'Dessert').",
            },
            maxPrice: {
              type: SchemaType.NUMBER,
              description: "Optional maximum dish price filter.",
            },
            city: {
              type: SchemaType.STRING,
              description: "Optional restaurant city filter.",
            },
            province: {
              type: SchemaType.STRING,
              description: "Optional restaurant province filter.",
            },
            onlyAvailable: {
              type: SchemaType.BOOLEAN,
              description: "Whether to only include available dishes (default true).",
            },
            onlyOpenRestaurants: {
              type: SchemaType.BOOLEAN,
              description: "Whether to only include dishes from currently open restaurants (default true).",
            },
            limit: {
              type: SchemaType.INTEGER,
              description: "Maximum number of dishes to return (default 10, max 25).",
            },
          },
        },
      },
      {
        name: "get_restaurant_menu",
        description:
          "Get the menu items served by a specific restaurant using its numeric restaurantId.",
        parameters: {
          type: SchemaType.OBJECT,
          properties: {
            restaurantId: {
              type: SchemaType.INTEGER,
              description: "The numeric ID of the restaurant.",
            },
            availableOnly: {
              type: SchemaType.BOOLEAN,
              description: "Whether to only include available menu items (default true).",
            },
          },
          required: ["restaurantId"],
        },
      },
    ],
  },
];

const TOOL_HANDLERS = {
  search_restaurants: searchRestaurants,
  get_restaurant: getRestaurantById,
  search_menu_items: searchMenuItems,
  get_restaurant_menu: getRestaurantMenu,
};

export const executeRestaurantTool = async (name, args = {}) => {
  const handler = TOOL_HANDLERS[name];
  if (!handler) {
    return { error: `Unknown tool: ${name}` };
  }

  try {
    return await handler(args || {});
  } catch (error) {
    console.error(`Tool execution failed (${name})`, error);
    return { error: `Failed to execute ${name}.` };
  }
};

export const SELLER_ORDER_TOOLS = [
  {
    functionDeclarations: [
      {
        name: "get_seller_order_stats",
        description:
          "Get order counts, status breakdown (Waiting, Pending, Preparing, Delivering, Completed, Cancelled), live kitchen queue counts, items sold, and net revenue for the signed-in seller's restaurant over a time period.",
        parameters: {
          type: SchemaType.OBJECT,
          properties: {
            period: {
              type: SchemaType.STRING,
              description:
                "Time period preset: 'today', 'yesterday', 'this_week', 'this_month', 'last_month', or 'all_time'.",
            },
            month: {
              type: SchemaType.STRING,
              description:
                "Specific calendar month in YYYY-MM format (e.g. '2026-12'). Overrides period if provided.",
            },
            startDate: {
              type: SchemaType.STRING,
              description:
                "Optional custom start date in YYYY-MM-DD format (inclusive).",
            },
            endDate: {
              type: SchemaType.STRING,
              description:
                "Optional custom end date in YYYY-MM-DD format (inclusive).",
            },
            dateField: {
              type: SchemaType.STRING,
              description:
                "Which timestamp to filter by: 'created_at' (default, when order was placed) or 'updated_at' (use for orders completed/finished in a period).",
            },
          },
        },
      },
      {
        name: "list_seller_orders",
        description:
          "List the signed-in seller's orders with orderId, status, item summary, quantity, timestamps, and net amount. Use when the seller asks which specific orders are preparing, recent orders, or details for orders in a status/period.",
        parameters: {
          type: SchemaType.OBJECT,
          properties: {
            status: {
              type: SchemaType.STRING,
              description:
                "Optional status filter: 'Waiting', 'Pending', 'Preparing', 'Delivering', 'Completed', 'Cancelled', 'active' (Preparing + Delivering), or 'paid' (Preparing + Delivering + Completed).",
            },
            period: {
              type: SchemaType.STRING,
              description:
                "Optional time period preset: 'today', 'yesterday', 'this_week', 'this_month', 'last_month', or 'all_time'.",
            },
            month: {
              type: SchemaType.STRING,
              description: "Optional calendar month in YYYY-MM format.",
            },
            startDate: {
              type: SchemaType.STRING,
              description: "Optional custom start date (YYYY-MM-DD).",
            },
            endDate: {
              type: SchemaType.STRING,
              description: "Optional custom end date (YYYY-MM-DD).",
            },
            dateField: {
              type: SchemaType.STRING,
              description:
                "Timestamp to filter by: 'created_at' (default) or 'updated_at'.",
            },
            limit: {
              type: SchemaType.INTEGER,
              description: "Maximum orders to return (default 10, max 25).",
            },
          },
        },
      },
      {
        name: "get_seller_menu_stats",
        description:
          "Get summary statistics for the signed-in seller's own restaurant menu: total menu count, available vs unavailable count, breakdown by category (e.g. Foods vs Drinks), price range/average, and out-of-stock items.",
        parameters: {
          type: SchemaType.OBJECT,
          properties: {},
        },
      },
      {
        name: "search_seller_menus",
        description:
          "Search and list dishes on the signed-in seller's own restaurant menu by keyword (e.g. 'chicken', 'coffee'), category (e.g. 'Foods', 'Drinks', 'Dessert'), availability, or price range.",
        parameters: {
          type: SchemaType.OBJECT,
          properties: {
            query: {
              type: SchemaType.STRING,
              description:
                "Optional keyword to match in menu item name or description (e.g. 'chicken', 'iced').",
            },
            category: {
              type: SchemaType.STRING,
              description:
                "Optional category filter (e.g. 'Foods', 'Drinks', 'Dessert').",
            },
            available: {
              type: SchemaType.BOOLEAN,
              description:
                "Optional availability filter: true for available only, false for unavailable/out-of-stock only. Omit to include all.",
            },
            minPrice: {
              type: SchemaType.NUMBER,
              description: "Optional minimum price filter.",
            },
            maxPrice: {
              type: SchemaType.NUMBER,
              description: "Optional maximum price filter.",
            },
            limit: {
              type: SchemaType.INTEGER,
              description: "Maximum items to return (default 15, max 50).",
            },
          },
        },
      },
    ],
  },
];

const SELLER_TOOL_HANDLERS = {
  get_seller_order_stats: (args, callerContext) =>
    getSellerOrderStats({ ...args, sellerId: callerContext.userId }),
  list_seller_orders: (args, callerContext) =>
    listSellerOrders({ ...args, sellerId: callerContext.userId }),
  get_seller_menu_stats: (_args, callerContext) =>
    getSellerMenuStats({ ownerId: callerContext.userId }),
  search_seller_menus: (args, callerContext) =>
    searchSellerMenus({ ...args, ownerId: callerContext.userId }),
};

export const executeSellerOrderTool = async (name, args = {}, callerContext = {}) => {
  if (!callerContext?.canAccessSellerOrders || !callerContext?.userId) {
    return { error: "Seller authentication required to access seller data." };
  }

  const handler = SELLER_TOOL_HANDLERS[name];
  if (!handler) {
    return { error: `Unknown seller tool: ${name}` };
  }

  try {
    // Always inject sellerId/ownerId from verified JWT; never trust model-supplied IDs.
    return await handler(args || {}, callerContext);
  } catch (error) {
    console.error(`Seller tool execution failed (${name})`, error);
    return { error: `Failed to execute ${name}.` };
  }
};
