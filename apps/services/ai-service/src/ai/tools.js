import { SchemaType } from "@google/generative-ai";
import {
  getRestaurantById,
  searchRestaurants,
} from "../services/restaurantClient.js";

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
    ],
  },
];

const TOOL_HANDLERS = {
  search_restaurants: searchRestaurants,
  get_restaurant: getRestaurantById,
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
